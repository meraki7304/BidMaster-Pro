from __future__ import annotations

import asyncio
import logging
import re
import uuid
from collections.abc import AsyncIterator, Coroutine
from typing import Any, TypeVar

from chromadb.errors import NotFoundError
from fastapi import APIRouter, Depends, File, HTTPException, Query, Request, UploadFile
from pydantic import BaseModel
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select

from core.task_manager import AsyncTask, TaskManager
from services.audit import record_audit
from services.database import async_session, get_db
from services.middleware.rbac_middleware import get_current_user, require_permission
from services.models import KnowledgeBase as KnowledgeBaseModel, User
from services.llm_factory import get_llm_gateway
from services.model_hub import resolve_capability
from core.rag_engine import (
    Embedder,
    HybridRetriever,
    IndexModelMismatchError,
    VectorStore,
    parse_chroma_dimension_error,
    validate_index_compatibility,
)
from core.rag_engine.embedder import EmbeddingError
from core.settings import get_settings, normalize_embedding_protocol

logger = logging.getLogger(__name__)

router = APIRouter(dependencies=[Depends(get_current_user)])

ALLOWED_EXTENSIONS = {".pdf", ".docx", ".doc", ".txt", ".md", ".html"}

KB_REINDEX_TASK_TYPE = "kb_reindex"
_REINDEX_ALT_SUFFIX = "_b"
_REINDEX_PAGE_SIZE = 200
# 大库逐批调用向量接口耗时较长，放宽到 4 小时（任务默认上限为 30 分钟）
_REINDEX_TIMEOUT_SECONDS = 4 * 3600

_embedder_instance: Embedder | None = None
_vector_store_instance: VectorStore | None = None
_vector_store_dir: str | None = None
_kb_write_requests: set[str] = set()
_T = TypeVar("_T")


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
            "provider_id": cfg.provider_id,
            "provider_name": cfg.provider_name,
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


def _explain_index_error(exc: Exception) -> str:
    """向量库报模型/维度不一致（更换过向量模型）时给出可操作的提示，其余错误原样返回。"""
    if isinstance(exc, IndexModelMismatchError):
        return str(exc)
    if parse_chroma_dimension_error(exc) is not None:
        return "该知识库的索引由其他向量模型建立，与当前向量模型的维度不一致，请先在知识库页面点击「重建索引」后再试"
    return str(exc)


async def _reserve_kb_write(kb_id: str) -> AsyncIterator[None]:
    """先预留再读取集合指向；保护同步请求和已提交的后台任务（包括取消收尾）。"""
    task_types = {KB_REINDEX_TASK_TYPE, "kb_upload"}
    for task in TaskManager.instance().list_tasks(
        task_types=task_types, active_only=True, include_cancelling=True
    ):
        if task.meta.get("kb_id") != kb_id:
            continue
        action = "重建索引" if task.task_type == KB_REINDEX_TASK_TYPE else "处理文档入库"
        raise HTTPException(status_code=409, detail=f"该知识库正在{action}，请等待任务处理结束后再操作")
    if kb_id in _kb_write_requests:
        raise HTTPException(status_code=409, detail="该知识库有写入操作正在进行，请稍后再试")
    _kb_write_requests.add(kb_id)
    try:
        yield
    finally:
        _kb_write_requests.remove(kb_id)


async def _settle_kb_write(write: Coroutine[Any, Any, _T], *, finish_on_cancel: bool = False) -> _T:
    """取消协程不会停止 Chroma 的写入线程；等写入结束才能安全回滚或释放写入保护。"""
    pending = asyncio.create_task(write)
    cancelled = False
    while True:
        try:
            result = await asyncio.shield(pending)
            break
        except asyncio.CancelledError:
            if pending.cancelled():
                raise
            cancelled = True
    if cancelled and not finish_on_cancel:
        raise asyncio.CancelledError
    return result


def _reindex_target_collection(current: str) -> str:
    """重建索引的目标集合名：在「原名」与「原名_b」之间交替。

    目标名固定而非随机，中断后遗留的半成品才能被下次重建或服务启动时准确清掉。
    """
    if current.endswith(_REINDEX_ALT_SUFFIX):
        return current[: -len(_REINDEX_ALT_SUFFIX)]
    return current + _REINDEX_ALT_SUFFIX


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
    vs = _get_vector_store()
    items: list[dict[str, Any]] = []
    for kb in kbs:
        embedding_dim: int | None = None
        if kb.collection_name:
            try:
                info = await vs.get_collection_index_info(kb.collection_name, probe_dim=True)
                embedding_dim = info.get("embedding_dim")
            except Exception:
                embedding_dim = None
        items.append(
            {
                "id": str(kb.id),
                "name": kb.name,
                "doc_count": kb.doc_count,
                "embedding_model": kb.embedding_model,
                "embedding_dim": embedding_dim,
                "collection_name": kb.collection_name,
                "created_at": kb.created_at.isoformat() if kb.created_at else None,
            }
        )
    return {"knowledge_bases": items}


@router.post("/")
async def create_knowledge_base(
    kb: KnowledgeBaseCreate,
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_permission("knowledge.create")),
):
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
    vs.get_or_create_collection(collection_name, embedding_model=effective_embedding_model)

    await record_audit(
        db,
        actor=current_user,
        request=request,
        category="knowledge",
        action="knowledge.create",
        target_type="knowledge_base",
        target_id=str(new_kb.id),
        target_name=new_kb.name or "",
        result="success",
        detail={
            "embedding_model": effective_embedding_model,
            "collection_name": collection_name,
        },
    )
    await db.commit()

    return {
        "id": str(new_kb.id),
        "name": new_kb.name,
        "collection_name": collection_name,
    }


@router.delete("/{kb_id}")
async def delete_knowledge_base(
    kb_id: str,
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_permission("knowledge.delete")),
    _write: None = Depends(_reserve_kb_write),
):
    result = await db.execute(
        select(KnowledgeBaseModel).where(KnowledgeBaseModel.id == kb_id)
    )
    kb = result.scalar_one_or_none()
    if not kb:
        raise HTTPException(status_code=404, detail="知识库不存在")

    kb_name = kb.name or ""
    doc_count = int(kb.doc_count or 0)
    collection_name = kb.collection_name or ""

    if kb.collection_name:
        vs = _get_vector_store()
        await vs.delete_collection(kb.collection_name)

    await db.delete(kb)
    await record_audit(
        db,
        actor=current_user,
        request=request,
        category="knowledge",
        action="knowledge.delete",
        target_type="knowledge_base",
        target_id=str(kb_id),
        target_name=kb_name,
        result="success",
        detail={"doc_count": doc_count, "collection_name": collection_name},
    )
    await db.commit()
    return {"success": True}


@router.get("/{kb_id}/documents")
async def list_knowledge_documents(
    kb_id: str,
    db: AsyncSession = Depends(get_db),
):
    """列出指定知识库内已入库的文档清单（按文件名聚合切片数，所有登录用户可读）。"""
    result = await db.execute(
        select(KnowledgeBaseModel).where(KnowledgeBaseModel.id == kb_id)
    )
    kb = result.scalar_one_or_none()
    if not kb:
        raise HTTPException(status_code=404, detail="知识库不存在")

    docs: list[dict] = []
    if kb.collection_name:
        vs = _get_vector_store()
        try:
            docs = await vs.list_document_summaries(kb.collection_name)
        except Exception as exc:
            logger.warning("读取知识库文档列表失败 [kb_id=%s]: %s", kb_id, exc)
            raise HTTPException(status_code=502, detail=f"读取知识库文档列表失败：{exc}") from exc

    total_chunks = sum(int(d.get("chunks_count") or 0) for d in docs)
    return {
        "kb_id": str(kb.id),
        "documents": docs,
        "total": len(docs),
        "doc_count": int(kb.doc_count or total_chunks),
        "total_chunks": total_chunks,
    }


@router.delete("/{kb_id}/documents")
async def delete_knowledge_document(
    kb_id: str,
    request: Request,
    doc_name: str = Query(..., description="要删除的文档名称（与上传文件名一致）"),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_permission("knowledge.delete")),
    _write: None = Depends(_reserve_kb_write),
):
    """删除知识库中单篇文档的全部向量切片（仅具备 knowledge.delete 权限的管理员可操作）。"""
    target_name = (doc_name or "").strip()
    if not target_name:
        raise HTTPException(status_code=400, detail="文档名称不能为空")

    result = await db.execute(
        select(KnowledgeBaseModel).where(KnowledgeBaseModel.id == kb_id)
    )
    kb = result.scalar_one_or_none()
    if not kb:
        raise HTTPException(status_code=404, detail="知识库不存在")

    vs = _get_vector_store()
    try:
        deleted_chunks, _remaining_chunks = await vs.delete_document_by_name(
            kb.collection_name,
            target_name,
            kb_id=str(kb.id),
        )
    except Exception as exc:
        logger.error("删除知识库文档失败 [kb_id=%s, doc=%s]: %s", kb_id, target_name, exc, exc_info=True)
        raise HTTPException(status_code=502, detail=f"删除知识库文档失败：{exc}") from exc

    if deleted_chunks <= 0:
        raise HTTPException(status_code=404, detail=f"知识库中未找到文档「{target_name}」")

    kb.doc_count = await _get_collection_chunk_count(vs, kb.collection_name)
    await record_audit(
        db,
        actor=current_user,
        request=request,
        category="knowledge",
        action="knowledge.document.delete",
        target_type="knowledge_document",
        target_id=f"{kb.id}:{target_name}",
        target_name=target_name,
        result="success",
        detail={
            "kb_id": str(kb.id),
            "kb_name": kb.name or "",
            "deleted_chunks": deleted_chunks,
            "remaining_chunks": kb.doc_count,
        },
    )
    await db.commit()
    return {
        "success": True,
        "kb_id": str(kb.id),
        "doc_name": target_name,
        "deleted_chunks": deleted_chunks,
        "doc_count": kb.doc_count,
        "total_docs": kb.doc_count,
    }


def _find_existing_source_chunk_ids(
    vector_store: VectorStore,
    collection_name: str,
    kb_id: str,
    source_name: str,
) -> list[str]:
    """查询指定知识库集合中同 source（文件名）已入库的旧切片 ID，用于重传幂等替换。"""
    if not source_name or not collection_name:
        return []
    get_col = getattr(vector_store, "get_or_create_collection", None)
    if not callable(get_col):
        return []
    try:
        collection = get_col(collection_name)
    except Exception:
        return []
    get_fn = getattr(collection, "get", None)
    if not callable(get_fn):
        return []
    try:
        res = get_fn(
            where={"$and": [{"kb_id": kb_id}, {"source": source_name}]},
            include=[],
        )
        ids = res.get("ids") if isinstance(res, dict) else None
        if isinstance(ids, list) and ids:
            return [str(i) for i in ids if i]
    except Exception:
        # 兼容极简集合或仅按 source 过滤的历史记录
        try:
            res = get_fn(where={"source": source_name}, include=[])
            ids = res.get("ids") if isinstance(res, dict) else None
            if isinstance(ids, list) and ids:
                return [str(i) for i in ids if i]
        except Exception:
            return []
    return []


async def _get_collection_chunk_count(
    vector_store: VectorStore,
    collection_name: str | None,
) -> int:
    """以向量集合真实切片数校准知识库 doc_count，消除差值推算漂移。"""
    if not collection_name:
        return 0
    try:
        return max(0, int(await vector_store.count(collection_name)))
    except NotFoundError:
        return 0


def _delete_chunk_ids_raw(
    vector_store: VectorStore,
    collection_name: str,
    chunk_ids: list[str],
) -> int:
    """按 ID 直接批量删除切片，发生异常时原样抛出供调用方决策或回滚。"""
    if not chunk_ids or not collection_name:
        return 0
    get_col = getattr(vector_store, "get_or_create_collection", None)
    if not callable(get_col):
        return 0
    collection = get_col(collection_name)
    del_fn = getattr(collection, "delete", None)
    if not callable(del_fn):
        return 0
    batch_size = 500
    for start in range(0, len(chunk_ids), batch_size):
        del_fn(ids=chunk_ids[start : start + batch_size])
    return len(chunk_ids)


def _delete_chunk_ids(
    vector_store: VectorStore,
    collection_name: str,
    chunk_ids: list[str],
    *,
    raise_on_error: bool = False,
) -> int:
    """按 ID 批量清理 ChromaDB 旧切片，返回实际请求删除条数。"""
    if not chunk_ids or not collection_name:
        return 0
    try:
        return _delete_chunk_ids_raw(vector_store, collection_name, chunk_ids)
    except Exception as exc:
        logger.warning(f"清理同名旧切片失败 [collection={collection_name}]: {exc}")
        if raise_on_error:
            raise
        return 0


def _parse_temp_document_with_meta_sync(tmp_path: str, file_ext: str) -> tuple[str, dict]:
    from core.doc_engine import get_parser, strip_page_anchors

    if file_ext == ".pdf":
        import pymupdf

        try:
            probe_doc = pymupdf.open(tmp_path)
        except Exception as exc:
            raise ValueError("无法打开 PDF 文件，文件可能已损坏或格式无效") from exc
        try:
            if getattr(probe_doc, "needs_pass", False):
                raise ValueError("该 PDF 文件已加密受保护，无法提取文字，请先解除密码保护后重新上传")
        finally:
            probe_doc.close()

    parser = get_parser(file_ext)
    parsed = parser.parse(tmp_path)
    meta = dict(parsed.metadata) if isinstance(getattr(parsed, "metadata", None), dict) else {}
    return strip_page_anchors(parsed.text), meta


def _parse_temp_document_sync(tmp_path: str, file_ext: str) -> str:
    text, _ = _parse_temp_document_with_meta_sync(tmp_path, file_ext)
    return text


def _build_empty_document_error(
    source_name: str,
    file_ext: str,
    parse_error: str | None,
    meta: dict,
) -> str:
    if parse_error and "已加密" in parse_error:
        return parse_error
    if file_ext == ".pdf" and not parse_error:
        page_count = int(meta.get("page_count") or 0)
        if meta.get("is_scanned") or page_count > 0:
            page_desc = f"共 {page_count} 页，" if page_count > 0 else ""
            return (
                f"文档「{source_name}」未能提取到可检索文字（{page_desc}疑似纯图片扫描版 PDF）。"
                "参考文档库仅支持可复制文字的 Word / 文字版 PDF / TXT 文档；"
                "若为营业执照、资质证书或财务审计报告等盖章扫描原件，请改传至「知识库 → 资质证照库」本地保密保存（不入向量库、不发外部 AI）。"
            )
    detail = "文档内容为空"
    if parse_error:
        detail += f"（解析错误: {parse_error}）"
    else:
        detail += "，请确认文件包含可读取的文字内容"
    return detail


def _collect_parse_warnings(
    source_name: str,
    file_ext: str,
    text: str,
    parse_error: str | None,
    meta: dict,
) -> list[str]:
    warnings: list[str] = []
    if parse_error:
        warnings.append(f"文档解析部分失败: {parse_error}，已使用原始文本")
    if file_ext == ".pdf" and meta.get("is_scanned"):
        page_count = int(meta.get("page_count") or 0)
        warnings.append(
            f"检测到「{source_name}」（共 {page_count} 页）大部分页面为扫描图片，仅提取到 {len(text.strip())} 字，检索召回可能不完整；如为证照或财务审计扫描件，请改存「资质证照库」。"
        )
    return warnings


async def _do_kb_upload_task(
    task: AsyncTask,
    *,
    kb_id: str,
    collection_name: str,
    source_name: str,
    file_ext: str,
    content: bytes,
    embedder: Embedder | None = None,
) -> dict:
    from pathlib import Path
    import tempfile

    if task.cancel_event.is_set():
        raise asyncio.CancelledError()
    if not content:
        raise RuntimeError("上传文件内容为空，请确认原文件有效后重新选择")

    task.progress = 0.08
    task.progress_message = f"正在解析文档「{source_name}」..."
    await asyncio.sleep(0)

    text = ""
    parse_meta: dict = {}
    parse_error = None
    with tempfile.NamedTemporaryFile(suffix=file_ext, delete=False) as tmp:
        tmp.write(content)
        tmp_path = tmp.name

    try:
        text, parse_meta = await asyncio.to_thread(_parse_temp_document_with_meta_sync, tmp_path, file_ext)
    except Exception as e:
        parse_error = str(e)
        logger.error(f"文档解析失败 [{source_name}]: {e}", exc_info=True)
        if file_ext in {".txt", ".md", ".html"}:
            text = content.decode("utf-8", errors="ignore")
    finally:
        Path(tmp_path).unlink(missing_ok=True)

    if not text.strip():
        raise RuntimeError(_build_empty_document_error(source_name, file_ext, parse_error, parse_meta))

    if task.cancel_event.is_set():
        raise asyncio.CancelledError()
    task.progress = 0.20
    task.progress_message = "正在进行语义智能分块..."
    await asyncio.sleep(0)

    chunks = _smart_chunk(text, chunk_size=1000, overlap=200)
    if not chunks:
        raise RuntimeError("文档分块后无有效内容")

    if embedder is None:
        embedder = _get_embedder()

    total_chunks = len(chunks)
    task.meta.update({"chunks_done": 0, "chunks_total": total_chunks})
    task.progress = 0.25
    task.progress_message = f"共整理 {total_chunks} 段资料，正在建立检索索引..."

    chunk_ids = [f"{uuid.uuid4().hex}" for _ in chunks]
    chunk_metadatas = [{"source": source_name, "kb_id": kb_id} for _ in chunks]

    vs = _get_vector_store()
    batch_size = max(1, int(getattr(embedder, "batch_size", 10) or 10))
    all_embeddings: list[list[float]] = []

    try:
        index_info = await vs.get_collection_index_info(collection_name, probe_dim=True)
        kb_db_model = ""
        kb_db_doc_count: int | None = None
        kb_db_name = ""
        async with async_session()() as check_db:
            kb_check = (
                await check_db.execute(select(KnowledgeBaseModel).where(KnowledgeBaseModel.id == kb_id))
            ).scalar_one_or_none()
            if kb_check is not None:
                kb_db_model = kb_check.embedding_model or ""
                kb_db_doc_count = kb_check.doc_count
                kb_db_name = kb_check.name or ""

        validate_index_compatibility(
            collection_name=collection_name,
            indexed_count=index_info["count"],
            db_doc_count=kb_db_doc_count,
            db_embedding_model=kb_db_model,
            collection_embedding_model=index_info["embedding_model"],
            collection_embedding_dim=index_info["embedding_dim"],
            current_model=embedder.model_name,
            current_dim=None,
            kb_id=kb_id,
            kb_name=kb_db_name,
        )

        for start in range(0, total_chunks, batch_size):
            if task.cancel_event.is_set():
                raise asyncio.CancelledError()
            end = min(total_chunks, start + batch_size)
            batch_vecs = await embedder.embed(chunks[start:end])
            all_embeddings.extend(batch_vecs)
            task.meta.update({"chunks_done": end, "chunks_total": total_chunks})
            task.progress = round(0.25 + 0.60 * (end / total_chunks), 3)
            task.progress_message = f"正在建立资料检索索引（{end}/{total_chunks} 段）..."

        if task.cancel_event.is_set():
            raise asyncio.CancelledError()

        embedding_dim = len(all_embeddings[0]) if all_embeddings and all_embeddings[0] else None
        validate_index_compatibility(
            collection_name=collection_name,
            indexed_count=index_info["count"],
            db_doc_count=kb_db_doc_count,
            db_embedding_model=kb_db_model,
            collection_embedding_model=index_info["embedding_model"],
            collection_embedding_dim=index_info["embedding_dim"],
            current_model=embedder.model_name,
            current_dim=embedding_dim,
            kb_id=kb_id,
            kb_name=kb_db_name,
        )

        task.progress = 0.88
        task.progress_message = "正在保存检索索引并更新同名文件..."
        await asyncio.sleep(0)

        existing_ids = await _settle_kb_write(
            asyncio.to_thread(_find_existing_source_chunk_ids, vs, collection_name, kb_id, source_name)
        )
        if task.cancel_event.is_set():
            raise asyncio.CancelledError()

        async def _commit_kb_upload() -> tuple[int, int]:
            added_to_vs = False
            removed_old = 0
            try:
                await vs.add_documents(
                    collection_name=collection_name,
                    ids=chunk_ids,
                    texts=chunks,
                    embeddings=all_embeddings,
                    metadatas=chunk_metadatas,
                    embedding_model=embedder.model_name,
                    embedding_dim=embedding_dim,
                )
                added_to_vs = True

                if existing_ids:
                    removed_old = await asyncio.to_thread(
                        _delete_chunk_ids,
                        vs,
                        collection_name,
                        existing_ids,
                        raise_on_error=True,
                    )

                actual_count = await _get_collection_chunk_count(vs, collection_name)
                task.progress = 0.95
                task.progress_message = "正在更新知识库资料统计..."
                async with async_session()() as bg_db:
                    kb_row = (
                        await bg_db.execute(
                            select(KnowledgeBaseModel).where(KnowledgeBaseModel.id == kb_id)
                        )
                    ).scalar_one_or_none()
                    if kb_row is None:
                        raise RuntimeError("知识库在入库提交期间已被删除")
                    other_chunks = max(0, actual_count - total_chunks)
                    if other_chunks == 0 or not (kb_row.embedding_model or "").strip():
                        # 库内没有其他资料时，索引完全由本次所用的模型建立，同步记录以便识别后续是否换过模型
                        kb_row.embedding_model = embedder.model_name
                    kb_row.doc_count = actual_count
                    await bg_db.commit()
                return removed_old, actual_count
            except Exception:
                if added_to_vs:
                    try:
                        await asyncio.to_thread(_delete_chunk_ids_raw, vs, collection_name, chunk_ids)
                    except Exception:
                        logger.exception(
                            "资料入库提交失败后回滚新增切片异常 [collection=%s, count=%d]",
                            collection_name,
                            len(chunk_ids),
                        )
                raise

        # 即将进入实际写库阶段：禁止迟到取消并将 add_documents -> 删旧 -> DB 提交按不可中断原子提交完成
        task.cancel_allowed = False
        removed_old_count, total_docs = await _settle_kb_write(
            _commit_kb_upload(),
            finish_on_cancel=True,
        )
    except asyncio.CancelledError:
        raise
    except IndexModelMismatchError as e:
        logger.warning(f"资料入库拦截（模型或维度不匹配）[{source_name}]: {e}")
        raise RuntimeError(str(e))
    except Exception as e:
        logger.error(f"资料建立索引失败 [{source_name}]: {e}", exc_info=True)
        raise RuntimeError(f"资料入库失败: {_explain_index_error(e)}")

    task.progress_message = f"资料入库完成（共 {total_chunks} 段内容）"
    response: dict = {
        "success": True,
        "kb_id": kb_id,
        "filename": source_name,
        "chunks_added": total_chunks,
        "replaced_chunks": removed_old_count,
        "total_docs": total_docs,
    }
    parse_warnings = _collect_parse_warnings(source_name, file_ext, text, parse_error, parse_meta)
    if parse_warnings:
        response["warnings"] = parse_warnings
    return response


@router.post("/{kb_id}/upload")
async def upload_documents(
    kb_id: str,
    file: UploadFile = File(...),
    async_mode: bool = Query(False),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_permission("knowledge.upload")),
    _write: None = Depends(_reserve_kb_write),
):
    from pathlib import Path
    import tempfile

    raw_filename = (file.filename or "").strip()
    clean_filename = Path(raw_filename).name if raw_filename else ""
    file_ext = Path(clean_filename).suffix.lower() if clean_filename else ""
    if file_ext not in ALLOWED_EXTENSIONS:
        raise HTTPException(
            status_code=400,
            detail=f"不支持的文件类型: {file_ext or '无扩展名'}，仅支持: {', '.join(sorted(ALLOWED_EXTENSIONS))}",
        )

    result = await db.execute(
        select(KnowledgeBaseModel).where(KnowledgeBaseModel.id == kb_id)
    )
    kb = result.scalar_one_or_none()
    if not kb:
        raise HTTPException(status_code=404, detail="知识库不存在")

    _ensure_embedding_configured()
    embedder = _get_embedder()
    vs = _get_vector_store()
    index_info = await vs.get_collection_index_info(kb.collection_name or "", probe_dim=True)
    try:
        validate_index_compatibility(
            collection_name=kb.collection_name or "",
            indexed_count=index_info["count"],
            db_doc_count=kb.doc_count,
            db_embedding_model=kb.embedding_model,
            collection_embedding_model=index_info["embedding_model"],
            collection_embedding_dim=index_info["embedding_dim"],
            current_model=embedder.model_name,
            current_dim=None,
            kb_id=str(kb.id),
            kb_name=kb.name or "",
        )
    except IndexModelMismatchError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc

    content = await file.read()
    if not content:
        raise HTTPException(status_code=400, detail="上传文件内容为空，请确认原文件有效后重新选择")
    source_name = clean_filename or ("document" + file_ext)

    if async_mode:
        tm = TaskManager.instance()
        bg_task = await tm.submit(
            "kb_upload",
            _do_kb_upload_task,
            kb_id=str(kb.id),
            collection_name=kb.collection_name,
            source_name=source_name,
            file_ext=file_ext,
            content=content,
            embedder=embedder,
            pass_task=True,
            owner_id=str(current_user.id),
            project_id=None,
            meta={
                "kb_id": str(kb.id),
                "filename": source_name,
                "chunks_done": 0,
                "chunks_total": 0,
            },
        )
        return {
            "task_id": bg_task.task_id,
            "task_type": bg_task.task_type,
            "status": bg_task.status.value,
            "already_running": False,
        }

    text = ""
    parse_meta: dict = {}
    parse_error = None
    with tempfile.NamedTemporaryFile(suffix=file_ext, delete=False) as tmp:
        tmp.write(content)
        tmp_path = tmp.name

    try:
        text, parse_meta = await asyncio.to_thread(_parse_temp_document_with_meta_sync, tmp_path, file_ext)
    except Exception as e:
        parse_error = str(e)
        logger.error(f"文档解析失败 [{source_name}]: {e}", exc_info=True)
        if file_ext in {".txt", ".md", ".html"}:
            text = content.decode("utf-8", errors="ignore")
    finally:
        Path(tmp_path).unlink(missing_ok=True)

    if not text.strip():
        raise HTTPException(
            status_code=400,
            detail=_build_empty_document_error(source_name, file_ext, parse_error, parse_meta),
        )

    chunks = _smart_chunk(text, chunk_size=1000, overlap=200)
    if not chunks:
        raise HTTPException(status_code=400, detail="文档分块后无有效内容")

    chunk_ids = [f"{uuid.uuid4().hex}" for _ in chunks]
    chunk_metadatas = [{"source": source_name, "kb_id": kb_id} for _ in chunks]

    removed_old_count = 0
    added_to_vs = False
    retriever = HybridRetriever(vector_store=_get_vector_store(), embedder=embedder)
    try:
        existing_ids = await asyncio.to_thread(
            _find_existing_source_chunk_ids,
            retriever.vector_store,
            kb.collection_name,
            kb_id,
            source_name,
        )
        await retriever.add_documents(
            collection_name=kb.collection_name,
            texts=chunks,
            metadatas=chunk_metadatas,
            ids=chunk_ids,
        )
        added_to_vs = True
        if existing_ids:
            removed_old_count = await asyncio.to_thread(
                _delete_chunk_ids,
                retriever.vector_store,
                kb.collection_name,
                existing_ids,
                raise_on_error=True,
            )

        actual_count = await _get_collection_chunk_count(retriever.vector_store, kb.collection_name)
        other_chunks = max(0, actual_count - len(chunks))
        if other_chunks == 0 or not (kb.embedding_model or "").strip():
            kb.embedding_model = retriever.embedder.model_name
        kb.doc_count = actual_count
        await db.commit()
    except IndexModelMismatchError as e:
        logger.warning(f"向量入库拦截（模型或维度不匹配）[{source_name}]: {e}")
        raise HTTPException(status_code=409, detail=str(e)) from e
    except EmbeddingError as e:
        logger.warning(f"向量化失败 [{source_name}]: {e}")
        raise HTTPException(status_code=e.http_status, detail=str(e)) from e
    except HTTPException:
        raise
    except Exception as e:
        if added_to_vs:
            try:
                await asyncio.to_thread(
                    _delete_chunk_ids_raw,
                    retriever.vector_store,
                    kb.collection_name,
                    chunk_ids,
                )
            except Exception:
                logger.exception(
                    "同步入库提交失败后回滚新增切片异常 [collection=%s, count=%d]",
                    kb.collection_name,
                    len(chunk_ids),
                )
        if parse_chroma_dimension_error(e) is not None:
            logger.warning(f"向量入库拦截（维度不匹配）[{source_name}]: {e}")
            raise HTTPException(status_code=409, detail=_explain_index_error(e)) from e
        logger.error(f"向量入库失败 [{source_name}]: {e}", exc_info=True)
        raise HTTPException(status_code=502, detail=f"向量入库失败: {_explain_index_error(e)}") from e

    response = {
        "success": True,
        "chunks_added": len(chunks),
        "replaced_chunks": removed_old_count,
        "total_docs": kb.doc_count,
    }
    parse_warnings = _collect_parse_warnings(source_name, file_ext, text, parse_error, parse_meta)
    if parse_warnings:
        response["warnings"] = parse_warnings
    return response


@router.post("/{kb_id}/search", dependencies=[Depends(require_permission("knowledge.search"))])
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

    if not kb.collection_name:
        try:
            validate_index_compatibility(
                collection_name="",
                indexed_count=0,
                db_doc_count=kb.doc_count,
                db_embedding_model=kb.embedding_model,
                current_model=getattr(retriever.embedder, "model_name", ""),
                kb_id=str(kb.id),
                kb_name=kb.name or "",
            )
        except IndexModelMismatchError as e:
            logger.warning("知识库检索拦截（模型不匹配）[kb_id=%s]: %s", kb_id, e)
            raise HTTPException(status_code=409, detail=str(e)) from e
        return {"results": []}

    try:
        results = await retriever.retrieve(
            query=query,
            collection_name=kb.collection_name,
            top_k=top_k,
            expected_model=kb.embedding_model,
            db_doc_count=kb.doc_count,
            kb_id=str(kb.id),
            kb_name=kb.name or "",
        )
    except IndexModelMismatchError as e:
        logger.warning("知识库检索拦截（模型或维度不匹配）[kb_id=%s]: %s", kb_id, e)
        raise HTTPException(status_code=409, detail=str(e)) from e
    except EmbeddingError as e:
        logger.warning("知识库检索向量化失败 [kb_id=%s]: %s", kb_id, e)
        raise HTTPException(status_code=e.http_status, detail=str(e)) from e
    except Exception as e:
        if parse_chroma_dimension_error(e) is not None:
            logger.warning("知识库检索拦截（维度不匹配）[kb_id=%s]: %s", kb_id, e)
            raise HTTPException(status_code=409, detail=_explain_index_error(e)) from e
        logger.error("知识库检索失败 [kb_id=%s]: %s", kb_id, e, exc_info=True)
        raise HTTPException(status_code=502, detail=f"知识库检索失败：{_explain_index_error(e)}") from e

    return {"results": results}


async def _publish_rebuilt_index(
    vs: VectorStore,
    kb_id: str,
    old_collection: str,
    new_collection: str,
    model: str,
    count: int,
    *,
    embedding_dim: int | None = None,
) -> None:
    await vs.set_collection_index_metadata(
        new_collection,
        embedding_model=model,
        embedding_dim=embedding_dim,
    )
    async with async_session()() as db:
        kb = await db.get(KnowledgeBaseModel, kb_id)
        if kb is None or kb.collection_name != old_collection:
            raise RuntimeError("知识库在重建期间被删除或变更，已放弃本次重建")
        kb.collection_name = new_collection
        kb.embedding_model = model
        kb.doc_count = count
        await db.commit()
    try:
        await vs.delete_collection(old_collection)
    except Exception:
        logger.exception("新索引已启用，暂未能清理旧集合 %s", old_collection)


async def _do_kb_reindex_task(
    task: AsyncTask, *, kb_id: str, old_collection: str, embedder: Embedder
) -> dict:
    """重算已保存切片的向量。校验完成前，不修改现有索引及其指向。"""
    vs = _get_vector_store()
    new_collection = _reindex_target_collection(old_collection)
    task.progress = 0.02
    task.progress_message = "正在读取已收录资料..."
    total = await vs.count(old_collection)
    task.meta.update({"chunks_done": 0, "chunks_total": total})
    rebuilt_dim: int | None = None

    try:
        # 目标集合名固定，先清掉上次中断可能遗留的半成品。
        await _settle_kb_write(vs.delete_collection(new_collection))
        await _settle_kb_write(
            asyncio.to_thread(
                vs.get_or_create_collection,
                new_collection,
                embedding_model=embedder.model_name,
            )
        )
        done = 0
        while done < total:
            ids, texts, metadatas = await vs.read_chunks_page(
                old_collection, limit=_REINDEX_PAGE_SIZE, offset=done
            )
            if not ids:
                break
            for start in range(0, len(ids), embedder.batch_size):
                end = min(start + embedder.batch_size, len(ids))
                vectors = await embedder.embed(texts[start:end])
                if vectors and vectors[0]:
                    batch_dim = len(vectors[0])
                    if rebuilt_dim is None:
                        rebuilt_dim = batch_dim
                    elif batch_dim != rebuilt_dim:
                        raise RuntimeError(
                            f"重建索引期间向量维度不一致（预期 {rebuilt_dim} 维，实际 {batch_dim} 维），已保留原索引"
                        )
                await _settle_kb_write(
                    vs.add_documents(
                        collection_name=new_collection,
                        ids=ids[start:end],
                        texts=texts[start:end],
                        embeddings=vectors,
                        metadatas=metadatas[start:end],
                        embedding_model=embedder.model_name,
                        embedding_dim=rebuilt_dim,
                    )
                )
                done += end - start
                task.meta["chunks_done"] = done
                task.progress = round(0.05 + 0.88 * min(1.0, done / max(total, 1)), 3)
                task.progress_message = f"正在用「{embedder.model_name}」重建索引（{done}/{total} 段）..."

        await _settle_kb_write(
            vs.set_collection_index_metadata(
                new_collection,
                embedding_model=embedder.model_name,
                embedding_dim=rebuilt_dim,
            )
        )
        if await vs.count(new_collection) != total or await vs.count(old_collection) != total:
            raise RuntimeError("索引切片数量校验失败，已保留原索引，请重新发起重建")
    except (Exception, asyncio.CancelledError):
        try:
            await _settle_kb_write(vs.delete_collection(new_collection))
        except Exception:
            logger.exception("未能清理重建索引的临时集合 %s", new_collection)
        raise

    task.progress = 0.95
    task.progress_message = "正在切换到新索引..."
    task.cancel_allowed = False
    # 开始提交后不能再删除新集合：即便提交结果未知，也必须以数据库中的指向为准。
    await _settle_kb_write(
        _publish_rebuilt_index(
            vs,
            kb_id,
            old_collection,
            new_collection,
            embedder.model_name,
            total,
            embedding_dim=rebuilt_dim,
        ),
        finish_on_cancel=True,
    )
    task.progress_message = f"索引重建完成（共 {total} 段资料）"
    return {
        "success": True,
        "kb_id": kb_id,
        "chunks_reindexed": total,
        "total_docs": total,
        "embedding_model": embedder.model_name,
        "embedding_dim": rebuilt_dim,
    }


@router.post("/{kb_id}/reindex")
async def reindex_knowledge_base(
    kb_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_permission("knowledge.upload")),
    _write: None = Depends(_reserve_kb_write),
):
    """用当前向量模型重建知识库索引（更换向量模型后无需重新上传文档），以后台任务执行。"""
    result = await db.execute(
        select(KnowledgeBaseModel).where(KnowledgeBaseModel.id == kb_id)
    )
    kb = result.scalar_one_or_none()
    if not kb:
        raise HTTPException(status_code=404, detail="知识库不存在")

    if not kb.collection_name:
        raise HTTPException(status_code=409, detail="该知识库缺少可重建的原索引")
    _ensure_embedding_configured()

    bg_task = await TaskManager.instance().submit(
        KB_REINDEX_TASK_TYPE,
        _do_kb_reindex_task,
        kb_id=str(kb.id),
        old_collection=kb.collection_name,
        embedder=_get_embedder(),
        pass_task=True,
        timeout=_REINDEX_TIMEOUT_SECONDS,
        owner_id=str(current_user.id),
        project_id=None,
        meta={
            "kb_id": str(kb.id),
            "kb_name": kb.name or "",
            "chunks_done": 0,
            "chunks_total": 0,
        },
    )
    return {
        "task_id": bg_task.task_id,
        "task_type": bg_task.task_type,
        "status": bg_task.status.value,
    }


async def cleanup_interrupted_reindex() -> None:
    """服务启动时清理上次进程中断遗留的重建半成品集合。

    服务启动时没有重建任务在运行，只清理数据库中未被知识库引用的备用集合。
    """
    async with async_session()() as db:
        rows = (await db.execute(select(KnowledgeBaseModel.collection_name))).scalars().all()
    current_names = {name for name in rows if name}
    if not current_names:
        return

    vs = _get_vector_store()
    existing = set(await asyncio.to_thread(vs.list_collections))
    for name in current_names:
        leftover = _reindex_target_collection(name)
        if leftover in existing and leftover not in current_names:
            await vs.delete_collection(leftover)
            logger.info("已清理中断的索引重建残留集合 %s（知识库集合 %s）", leftover, name)
