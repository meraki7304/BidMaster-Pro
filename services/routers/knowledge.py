from __future__ import annotations

import logging
import re
import uuid
from urllib.parse import urlparse

from fastapi import APIRouter, Depends, HTTPException, UploadFile, File
from pydantic import BaseModel
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select

from services.database import get_db
from services.middleware.rbac_middleware import get_current_user
from services.models import KnowledgeBase as KnowledgeBaseModel
from services.llm_factory import get_llm_gateway
from services.model_hub import resolve_capability
from core.rag_engine import Embedder, VectorStore, HybridRetriever
from core.settings import get_settings, normalize_embedding_protocol

logger = logging.getLogger(__name__)

router = APIRouter(dependencies=[Depends(get_current_user)])

ALLOWED_EXTENSIONS = {".pdf", ".docx", ".doc", ".txt", ".md", ".html"}

_embedder_instance: Embedder | None = None
_vector_store_instance: VectorStore | None = None
_vector_store_dir: str | None = None


def _is_local_url(url: str | None) -> bool:
    raw = (url or "").strip()
    if not raw:
        return False
    parsed = urlparse(raw if "://" in raw else f"http://{raw}")
    return (parsed.hostname or "").lower() in {"localhost", "127.0.0.1", "::1"}


def _normalize_api_base(api_base: str | None) -> str:
    base = (api_base or "").strip().rstrip("/")
    if not base:
        return ""
    if not re.search(r"/v\d+$", base):
        base = f"{base}/v1"
    return base


def _ensure_embedding_configured() -> None:
    cfg = resolve_capability("embedding")
    if (
        not _is_local_url(cfg.api_base)
        and not (cfg.api_key or "").strip()
    ):
        raise HTTPException(
            status_code=400,
            detail="尚未配置 Embedding 向量模型 API Key，请先前往「平台设置 → 模型配置」完成配置后再使用知识库",
        )


def reset_embedder() -> None:
    global _embedder_instance
    _embedder_instance = None


def reset_vector_store() -> None:
    global _vector_store_instance, _vector_store_dir
    _vector_store_instance = None
    _vector_store_dir = None


def _get_embedder() -> Embedder:
    global _embedder_instance
    if _embedder_instance is None:
        settings = get_settings()
        cfg = resolve_capability("embedding")
        protocol = normalize_embedding_protocol(
            cfg.binding_config.get("protocol") if isinstance(cfg.binding_config, dict) else settings.embedding_protocol
        )
        api_base = _normalize_api_base(cfg.api_base) if cfg.api_base else ""
        api_key = cfg.api_key
        if not (api_key or "").strip() and _is_local_url(api_base):
            api_key = "ollama"
        model = (cfg.model or "").strip() or settings.embedding_model or "text-embedding-v3"
        _embedder_instance = Embedder({
            "mode": "api",
            "protocol": protocol,
            "model": model,
            "api_key": api_key,
            "api_base": api_base,
        })
    return _embedder_instance


def _get_vector_store() -> VectorStore:
    global _vector_store_instance, _vector_store_dir
    settings = get_settings()
    target_dir = str(settings.get_chroma_dir())
    if _vector_store_instance is None or _vector_store_dir != target_dir:
        _vector_store_instance = VectorStore(persist_dir=target_dir)
        _vector_store_dir = target_dir
    return _vector_store_instance


def _get_retriever() -> HybridRetriever:
    return HybridRetriever(vector_store=_get_vector_store(), embedder=_get_embedder())


class KnowledgeBaseCreate(BaseModel):
    name: str
    embedding_model: str = ""


def _smart_chunk(text: str, chunk_size: int = 1000, overlap: int = 200) -> list[str]:
    if not text.strip():
        return []

    sentence_endings = re.compile(r"(?<=[。！？.!?])")

    paragraphs = [p.strip() for p in text.split("\n\n") if p.strip()]

    chunks: list[str] = []
    current_chunk = ""
    overlap_text = ""

    for para in paragraphs:
        if len(para) > chunk_size:
            if current_chunk:
                chunks.append(current_chunk)
                overlap_text = current_chunk[-overlap:] if len(current_chunk) >= overlap else current_chunk
                current_chunk = ""

            sentences = sentence_endings.split(para)
            sentences = [s for s in sentences if s.strip()]

            sub_chunk = overlap_text
            for sent in sentences:
                if len(sub_chunk) + len(sent) > chunk_size and len(sub_chunk) > len(overlap_text):
                    chunks.append(sub_chunk)
                    overlap_text = sub_chunk[-overlap:] if len(sub_chunk) >= overlap else sub_chunk
                    sub_chunk = overlap_text
                sub_chunk += sent

            if sub_chunk.strip():
                current_chunk = sub_chunk
                overlap_text = ""
        else:
            candidate = (current_chunk + "\n\n" + para).strip() if current_chunk else para
            if len(candidate) > chunk_size and current_chunk:
                chunks.append(current_chunk)
                overlap_text = current_chunk[-overlap:] if len(current_chunk) >= overlap else current_chunk
                current_chunk = overlap_text + "\n\n" + para if overlap_text else para
            else:
                current_chunk = candidate

    if current_chunk.strip():
        chunks.append(current_chunk)

    return [c for c in chunks if c.strip()]


@router.get("/")
async def list_knowledge_bases(db: AsyncSession = Depends(get_db)):
    result = await db.execute(select(KnowledgeBaseModel).order_by(KnowledgeBaseModel.created_at.desc()))
    kbs = result.scalars().all()
    return {"knowledge_bases": [
        {
            "id": str(kb.id),
            "name": kb.name,
            "doc_count": kb.doc_count,
            "embedding_model": kb.embedding_model,
            "collection_name": kb.collection_name,
            "created_at": kb.created_at.isoformat() if kb.created_at else None,
        }
        for kb in kbs
    ]}


@router.post("/")
async def create_knowledge_base(kb: KnowledgeBaseCreate, db: AsyncSession = Depends(get_db)):
    collection_name = f"kb_{uuid.uuid4().hex[:12]}"
    resolved_emb = resolve_capability("embedding")
    effective_embedding_model = (
        (kb.embedding_model or "").strip()
        or (resolved_emb.model or "").strip()
        or get_settings().embedding_model
    )
    new_kb = KnowledgeBaseModel(
        name=kb.name,
        embedding_model=effective_embedding_model,
        collection_name=collection_name,
    )
    db.add(new_kb)
    await db.flush()

    vs = _get_vector_store()
    vs.get_or_create_collection(collection_name)

    return {
        "id": str(new_kb.id),
        "name": new_kb.name,
        "collection_name": collection_name,
    }


@router.delete("/{kb_id}")
async def delete_knowledge_base(kb_id: str, db: AsyncSession = Depends(get_db)):
    result = await db.execute(
        select(KnowledgeBaseModel).where(KnowledgeBaseModel.id == kb_id)
    )
    kb = result.scalar_one_or_none()
    if not kb:
        raise HTTPException(status_code=404, detail="知识库不存在")

    if kb.collection_name:
        vs = _get_vector_store()
        await vs.delete_collection(kb.collection_name)

    await db.delete(kb)
    await db.flush()
    return {"success": True}


@router.post("/{kb_id}/upload")
async def upload_documents(
    kb_id: str,
    file: UploadFile = File(...),
    db: AsyncSession = Depends(get_db),
):
    from pathlib import Path
    import tempfile

    file_ext = Path(file.filename).suffix.lower() if file.filename else ""
    if file_ext not in ALLOWED_EXTENSIONS:
        raise HTTPException(
            status_code=400,
            detail=f"不支持的文件类型: {file_ext}，仅支持: {', '.join(sorted(ALLOWED_EXTENSIONS))}",
        )

    result = await db.execute(
        select(KnowledgeBaseModel).where(KnowledgeBaseModel.id == kb_id)
    )
    kb = result.scalar_one_or_none()
    if not kb:
        raise HTTPException(status_code=404, detail="知识库不存在")

    _ensure_embedding_configured()

    content = await file.read()
    text = content.decode("utf-8", errors="ignore")

    parse_error = None
    with tempfile.NamedTemporaryFile(suffix=file_ext, delete=False) as tmp:
        tmp.write(content)
        tmp_path = tmp.name

    try:
        from core.doc_engine import get_parser
        parser = get_parser(file_ext)
        parsed = parser.parse(tmp_path)
        text = parsed.text
    except Exception as e:
        parse_error = str(e)
        logger.error(f"文档解析失败 [{file.filename}]: {e}", exc_info=True)
    finally:
        Path(tmp_path).unlink(missing_ok=True)

    if not text.strip():
        detail = "文档内容为空"
        if parse_error:
            detail += f"（解析错误: {parse_error}）"
        raise HTTPException(status_code=400, detail=detail)

    chunks = _smart_chunk(text, chunk_size=1000, overlap=200)
    if not chunks:
        raise HTTPException(status_code=400, detail="文档分块后无有效内容")

    chunk_ids = [f"{uuid.uuid4().hex}" for _ in chunks]
    chunk_metadatas = [{"source": file.filename, "kb_id": kb_id} for _ in chunks]

    try:
        retriever = _get_retriever()
        await retriever.add_documents(
            collection_name=kb.collection_name,
            texts=chunks,
            metadatas=chunk_metadatas,
            ids=chunk_ids,
        )
    except Exception as e:
        logger.error(f"向量入库失败 [{file.filename}]: {e}", exc_info=True)
        raise HTTPException(status_code=500, detail=f"向量入库失败: {e}")

    kb.doc_count += len(chunks)
    await db.flush()

    response = {
        "success": True,
        "chunks_added": len(chunks),
        "total_docs": kb.doc_count,
    }
    if parse_error:
        response["warnings"] = [f"文档解析部分失败: {parse_error}，已使用原始文本"]
    return response


@router.post("/{kb_id}/search")
async def search_knowledge_base(
    kb_id: str,
    query: str,
    top_k: int = 5,
    db: AsyncSession = Depends(get_db),
):
    result = await db.execute(
        select(KnowledgeBaseModel).where(KnowledgeBaseModel.id == kb_id)
    )
    kb = result.scalar_one_or_none()
    if not kb:
        raise HTTPException(status_code=404, detail="知识库不存在")

    _ensure_embedding_configured()

    retriever = _get_retriever()

    results = await retriever.retrieve(
        query=query,
        collection_name=kb.collection_name,
        top_k=top_k,
    )

    return {"results": results}
