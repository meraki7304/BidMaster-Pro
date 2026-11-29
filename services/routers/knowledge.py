from __future__ import annotations

import logging
import re
import uuid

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


def _normalize_api_base(api_base: str | None) -> str:
    base = (api_base or "").strip().rstrip("/")
    if not base:
        return ""
    if not re.search(r"/v\d+$", base):
        base = f"{base}/v1"
    return base


def _ensure_embedding_configured() -> None:
    cfg = resolve_capability("embedding")
    if not cfg.configured:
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
        cfg = resolve_capability("embedding")
        protocol = normalize_embedding_protocol(
            cfg.binding_config.get("protocol") if isinstance(cfg.binding_config, dict) else "openai"
        )
        api_base = _normalize_api_base(cfg.api_base) if cfg.api_base else ""
        api_key = (cfg.api_key or "").strip()
        model = (cfg.model or "").strip() or "text-embedding-v3"
        _embedder_instance = Embedder({
            "protocol": protocol,
            "model": model,
            "api_key": api_key,
            "api_base": api_base,
            "custom_headers": cfg.custom_headers,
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


def _hard_split(text: str, chunk_size: int, overlap: int) -> list[str]:
    """对无标点/超长连续文本按固定步长硬切分，确保每块不超过 chunk_size。"""
    step = max(1, chunk_size - overlap)
    parts: list[str] = []
    start = 0
    total = len(text)
    while start < total:
        end = min(total, start + chunk_size)
        piece = text[start:end].strip()
        if piece:
            parts.append(piece)
        if end >= total:
            break
        start += step
    return parts


def _split_oversized_unit(text: str, chunk_size: int, overlap: int) -> list[tuple[str, bool]]:
    """将超过 chunk_size 的单个段落优先按句末/分号切分，超长单句再硬切分。

    返回 `(片段文本, 是否允许在块首补充前文 overlap)`。
    """
    sentence_endings = re.compile(r"(?<=[。！？.!?；;])")
    sentences = [s.strip() for s in sentence_endings.split(text) if s.strip()]
    pieces: list[tuple[str, bool]] = []
    for sent in sentences:
        if len(sent) > chunk_size:
            for idx, part in enumerate(_hard_split(sent, chunk_size, overlap)):
                pieces.append((part, idx == 0))
        else:
            pieces.append((sent, True))
    return pieces


def _smart_chunk(text: str, chunk_size: int = 1000, overlap: int = 200) -> list[str]:
    normalized = (text or "").replace("\r\n", "\n").replace("\r", "\n").strip()
    if not normalized:
        return []

    chunk_size = max(1, int(chunk_size))
    overlap = max(0, min(int(overlap), chunk_size - 1))

    # 1. 先按空行拆段；对单换行长文档（如 DocxParser 输出的段落与 Markdown 表格）继续按行展开
    raw_blocks = [b.strip() for b in re.split(r"\n{2,}", normalized) if b.strip()]
    units: list[tuple[str, str]] = []
    for block in raw_blocks:
        if len(block) > chunk_size and "\n" in block:
            for line in block.split("\n"):
                cleaned = line.strip()
                if cleaned:
                    units.append((cleaned, "\n"))
        else:
            units.append((block, "\n\n"))

    # 2. 拆分仍超过 chunk_size 的单元，确保所有原子单元均 <= chunk_size
    atomic_units: list[tuple[str, str, bool]] = []
    for unit_text, sep in units:
        if len(unit_text) > chunk_size:
            for sub_text, allow_overlap in _split_oversized_unit(unit_text, chunk_size, overlap):
                atomic_units.append((sub_text, "", allow_overlap))
        else:
            atomic_units.append((unit_text, sep, True))

    # 3. 贪心装桶并保留块间 overlap 上下文，严格保证任意分块长度 <= chunk_size
    chunks: list[str] = []
    current_chunk = ""

    def _carry_overlap(prev_chunk: str, next_text: str, sep: str, allow_overlap: bool) -> str:
        if not allow_overlap or overlap <= 0 or not prev_chunk:
            return next_text
        max_prefix = chunk_size - len(next_text) - len(sep)
        if max_prefix <= 0:
            return next_text
        prefix = prev_chunk[-min(overlap, max_prefix):].strip()
        if not prefix:
            return next_text
        candidate = f"{prefix}{sep}{next_text}" if sep else f"{prefix}{next_text}"
        return candidate if len(candidate) <= chunk_size else next_text

    for unit_text, sep, allow_overlap in atomic_units:
        if not current_chunk:
            current_chunk = unit_text
            continue
        candidate = f"{current_chunk}{sep}{unit_text}" if sep else f"{current_chunk}{unit_text}"
        if len(candidate) <= chunk_size:
            current_chunk = candidate
        else:
            chunks.append(current_chunk)
            current_chunk = _carry_overlap(current_chunk, unit_text, sep, allow_overlap)

    if current_chunk.strip():
        chunks.append(current_chunk.strip())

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
        or "text-embedding-v3"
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
        from core.doc_engine import get_parser, strip_page_anchors
        parser = get_parser(file_ext)
        parsed = parser.parse(tmp_path)
        text = strip_page_anchors(parsed.text)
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
