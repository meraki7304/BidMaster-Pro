from __future__ import annotations

import asyncio
import re
from collections import OrderedDict
from typing import Any, List

import chromadb
from chromadb.errors import InvalidArgumentError, NotFoundError

DEFAULT_CHROMA_ADD_BATCH_SIZE = 500
COLLECTION_META_EMBEDDING_MODEL = "embedding_model"
COLLECTION_META_EMBEDDING_DIM = "embedding_dim"

_DIMENSION_ERR_RE = re.compile(
    r"expecting embedding with dimension(?: of)?\s*(\d+)\s*,\s*got\s*(\d+)",
    re.IGNORECASE,
)


class IndexModelMismatchError(RuntimeError):
    """知识库向量索引与当前 Embedding 模型标识或输出维度不一致，必须重建索引后方可使用。"""

    def __init__(
        self,
        message: str,
        *,
        reason: str = "model_mismatch",
        collection_name: str = "",
        kb_id: str = "",
        kb_name: str = "",
        indexed_model: str = "",
        current_model: str = "",
        indexed_dim: int | None = None,
        current_dim: int | None = None,
    ):
        super().__init__(message)
        self.reason = reason
        self.collection_name = collection_name
        self.kb_id = kb_id
        self.kb_name = kb_name
        self.indexed_model = indexed_model
        self.current_model = current_model
        self.indexed_dim = indexed_dim
        self.current_dim = current_dim

    def to_skip_record(self) -> dict[str, Any]:
        return {
            "kb_id": self.kb_id,
            "kb_name": self.kb_name,
            "collection_name": self.collection_name,
            "reason": self.reason,
            "indexed_model": self.indexed_model,
            "current_model": self.current_model,
            "indexed_dim": self.indexed_dim,
            "current_dim": self.current_dim,
            "message": str(self),
        }


def _coerce_positive_dim(value: Any) -> int | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        dim = int(value)
    except (TypeError, ValueError):
        return None
    return dim if dim > 0 else None


def parse_chroma_dimension_error(exc: Exception) -> tuple[int | None, int | None] | None:
    """识别 Chroma 维度不一致异常；若匹配返回 (indexed_dim, current_dim)，否则返回 None。"""
    msg = str(exc or "")
    if "expecting embedding with dimension" not in msg.lower():
        return None
    match = _DIMENSION_ERR_RE.search(msg)
    if match:
        return int(match.group(1)), int(match.group(2))
    return None, None


def build_index_mismatch_error(
    *,
    reason: str,
    collection_name: str = "",
    kb_id: str = "",
    kb_name: str = "",
    indexed_model: str = "",
    current_model: str = "",
    indexed_dim: int | None = None,
    current_dim: int | None = None,
) -> IndexModelMismatchError:
    kb_label = f"「{kb_name}」" if kb_name else ""
    idx_model = (indexed_model or "").strip()
    cur_model = (current_model or "").strip()
    idx_dim = _coerce_positive_dim(indexed_dim)
    cur_dim = _coerce_positive_dim(current_dim)

    if reason == "model_and_dimension_mismatch":
        idx_desc = f"「{idx_model}」（{idx_dim} 维）" if idx_model and idx_dim else f"「{idx_model or '原模型'}」"
        cur_desc = f"「{cur_model}」（{cur_dim} 维）" if cur_model and cur_dim else f"「{cur_model or '当前模型'}」"
        msg = (
            f"知识库{kb_label}的索引由向量模型{idx_desc}建立，"
            f"与当前向量模型{cur_desc}的模型和维度均不一致，请先在知识库页面执行「重建索引」后再试"
        )
    elif reason == "dimension_mismatch":
        model_hint = f"（模型「{cur_model or idx_model}」）" if (cur_model or idx_model) else ""
        if idx_dim and cur_dim:
            msg = (
                f"知识库{kb_label}的索引向量维度为 {idx_dim} 维，"
                f"与当前向量输出维度（{cur_dim} 维）不一致{model_hint}，请先在知识库页面执行「重建索引」后再试"
            )
        else:
            msg = (
                f"知识库{kb_label}的索引向量维度与当前向量模型{model_hint}输出维度不一致，"
                "请先在知识库页面执行「重建索引」后再试"
            )
    else:
        idx_desc = f"「{idx_model}」" if idx_model else "其他向量模型"
        cur_desc = f"「{cur_model}」" if cur_model else "当前向量模型"
        msg = (
            f"知识库{kb_label}的索引由向量模型{idx_desc}建立，"
            f"与当前向量模型{cur_desc}不一致，请先在知识库页面执行「重建索引」后再试"
        )

    return IndexModelMismatchError(
        msg,
        reason=reason,
        collection_name=collection_name,
        kb_id=kb_id,
        kb_name=kb_name,
        indexed_model=idx_model,
        current_model=cur_model,
        indexed_dim=idx_dim,
        current_dim=cur_dim,
    )


def validate_index_compatibility(
    *,
    collection_name: str,
    indexed_count: int = 0,
    db_doc_count: int | None = None,
    db_embedding_model: str | None = None,
    collection_embedding_model: str | None = None,
    collection_embedding_dim: int | None = None,
    current_model: str | None = None,
    current_dim: int | None = None,
    kb_id: str = "",
    kb_name: str = "",
) -> None:
    """校验非空知识库索引的模型标识与向量维度是否与当前向量模型兼容，不兼容则抛 IndexModelMismatchError。"""
    non_empty = int(indexed_count or 0) > 0 or int(db_doc_count or 0) > 0
    if not non_empty:
        return

    cur_model = (current_model or "").strip()
    col_model = (collection_embedding_model or "").strip()
    db_model = (db_embedding_model or "").strip()

    model_mismatch = False
    recorded_model = col_model or db_model
    if cur_model:
        if col_model and col_model != cur_model:
            model_mismatch = True
            recorded_model = col_model
        elif db_model and db_model != cur_model:
            model_mismatch = True
            recorded_model = db_model

    idx_dim = _coerce_positive_dim(collection_embedding_dim)
    cur_dim = _coerce_positive_dim(current_dim)
    dim_mismatch = idx_dim is not None and cur_dim is not None and idx_dim != cur_dim

    if model_mismatch or dim_mismatch:
        if model_mismatch and dim_mismatch:
            reason = "model_and_dimension_mismatch"
        elif dim_mismatch:
            reason = "dimension_mismatch"
        else:
            reason = "model_mismatch"
        raise build_index_mismatch_error(
            reason=reason,
            collection_name=collection_name,
            kb_id=kb_id,
            kb_name=kb_name,
            indexed_model=recorded_model,
            current_model=cur_model,
            indexed_dim=idx_dim,
            current_dim=cur_dim,
        )


def _extract_embedding_dim(embeddings: Any) -> int | None:
    if embeddings is None:
        return None
    try:
        if len(embeddings) == 0:
            return None
        first = embeddings[0]
        if first is None:
            return None
        return _coerce_positive_dim(len(first))
    except TypeError:
        return None


class VectorStore:
    def __init__(self, persist_dir: str = "./chroma_db"):
        self.client = chromadb.PersistentClient(path=persist_dir)

    def get_or_create_collection(
        self,
        name: str,
        *,
        embedding_model: str | None = None,
        embedding_dim: int | None = None,
    ) -> chromadb.Collection:
        metadata: dict[str, Any] = {"hnsw:space": "cosine"}
        clean_model = (embedding_model or "").strip()
        if clean_model:
            metadata[COLLECTION_META_EMBEDDING_MODEL] = clean_model
        clean_dim = _coerce_positive_dim(embedding_dim)
        if clean_dim is not None:
            metadata[COLLECTION_META_EMBEDDING_DIM] = clean_dim
        return self.client.get_or_create_collection(
            name=name,
            metadata=metadata,
        )

    def _inspect_collection_sync(
        self,
        collection: chromadb.Collection,
        *,
        probe_dim: bool = True,
    ) -> dict[str, Any]:
        count = int(collection.count() or 0)
        meta = collection.metadata if isinstance(collection.metadata, dict) else {}
        embedding_model = str(meta.get(COLLECTION_META_EMBEDDING_MODEL) or "").strip()
        embedding_dim = _coerce_positive_dim(meta.get(COLLECTION_META_EMBEDDING_DIM))
        dim_source = "metadata" if embedding_dim is not None else "none"

        if embedding_dim is None and probe_dim and count > 0:
            try:
                raw = collection.get(limit=1, include=["embeddings"])
                embs = raw.get("embeddings") if isinstance(raw, dict) else None
                probed = _extract_embedding_dim(embs)
                if probed is not None:
                    embedding_dim = probed
                    dim_source = "probed"
            except Exception:
                pass

        return {
            "exists": True,
            "count": count,
            "embedding_model": embedding_model,
            "embedding_dim": embedding_dim,
            "dim_source": dim_source,
        }

    def _get_collection_index_info_sync(
        self,
        collection_name: str,
        *,
        probe_dim: bool = True,
    ) -> dict[str, Any]:
        if not collection_name:
            return {
                "exists": False,
                "count": 0,
                "embedding_model": "",
                "embedding_dim": None,
                "dim_source": "none",
            }
        try:
            collection = self.client.get_collection(collection_name)
        except NotFoundError:
            return {
                "exists": False,
                "count": 0,
                "embedding_model": "",
                "embedding_dim": None,
                "dim_source": "none",
            }
        return self._inspect_collection_sync(collection, probe_dim=probe_dim)

    async def get_collection_index_info(
        self,
        collection_name: str,
        *,
        probe_dim: bool = True,
    ) -> dict[str, Any]:
        """读取集合绑定的 embedding_model 与 embedding_dim（历史无元数据集合支持从首条向量探测）。"""
        return await asyncio.to_thread(
            self._get_collection_index_info_sync,
            collection_name,
            probe_dim=probe_dim,
        )

    def _set_collection_index_metadata_sync(
        self,
        collection_name: str,
        *,
        embedding_model: str | None = None,
        embedding_dim: int | None = None,
    ) -> dict[str, Any]:
        clean_model = (embedding_model or "").strip()
        clean_dim = _coerce_positive_dim(embedding_dim)
        collection = self.get_or_create_collection(
            collection_name,
            embedding_model=clean_model or None,
            embedding_dim=clean_dim,
        )
        existing = collection.metadata if isinstance(collection.metadata, dict) else {}
        # ChromaDB 1.5.x 禁止在 collection.modify(metadata=...) 中携带 hnsw:* 键（即使值未变也会报 ValueError）
        current_custom = {k: v for k, v in existing.items() if not str(k).startswith("hnsw:")}
        updated = dict(current_custom)
        if clean_model:
            updated[COLLECTION_META_EMBEDDING_MODEL] = clean_model
        if clean_dim is not None:
            updated[COLLECTION_META_EMBEDDING_DIM] = clean_dim
        if updated and updated != current_custom:
            collection.modify(metadata=updated)
        return updated

    async def set_collection_index_metadata(
        self,
        collection_name: str,
        *,
        embedding_model: str | None = None,
        embedding_dim: int | None = None,
    ) -> dict[str, Any]:
        return await asyncio.to_thread(
            self._set_collection_index_metadata_sync,
            collection_name,
            embedding_model=embedding_model,
            embedding_dim=embedding_dim,
        )

    def _add_documents_sync(
        self,
        collection_name: str,
        ids: List[str],
        texts: List[str],
        embeddings: List[List[float]],
        metadatas: list[dict | None] | None = None,
        *,
        embedding_model: str | None = None,
        embedding_dim: int | None = None,
    ) -> None:
        inferred_dim = _coerce_positive_dim(embedding_dim) or _extract_embedding_dim(embeddings)
        clean_model = (embedding_model or "").strip()

        existing_info = self._get_collection_index_info_sync(collection_name, probe_dim=True)
        if existing_info["exists"] and existing_info["count"] > 0:
            validate_index_compatibility(
                collection_name=collection_name,
                indexed_count=existing_info["count"],
                collection_embedding_model=existing_info["embedding_model"],
                collection_embedding_dim=existing_info["embedding_dim"],
                current_model=clean_model or None,
                current_dim=inferred_dim,
            )

        collection = self.get_or_create_collection(
            collection_name,
            embedding_model=clean_model or None,
            embedding_dim=inferred_dim,
        )
        batch_size = DEFAULT_CHROMA_ADD_BATCH_SIZE
        get_max_batch = getattr(self.client, "get_max_batch_size", None)
        if callable(get_max_batch):
            try:
                client_limit = int(get_max_batch())
                if client_limit > 0:
                    batch_size = min(batch_size, client_limit)
            except Exception:
                pass

        for start in range(0, len(ids), batch_size):
            end = start + batch_size
            try:
                collection.add(
                    ids=ids[start:end],
                    documents=texts[start:end],
                    embeddings=embeddings[start:end],
                    metadatas=metadatas[start:end] if metadatas is not None else None,
                )
            except InvalidArgumentError as exc:
                parsed = parse_chroma_dimension_error(exc)
                if parsed is not None:
                    raise build_index_mismatch_error(
                        reason="dimension_mismatch",
                        collection_name=collection_name,
                        indexed_model=existing_info["embedding_model"],
                        current_model=clean_model,
                        indexed_dim=parsed[0] or existing_info["embedding_dim"],
                        current_dim=parsed[1] or inferred_dim,
                    ) from exc
                raise

        if clean_model or inferred_dim is not None:
            self._set_collection_index_metadata_sync(
                collection_name,
                embedding_model=clean_model or None,
                embedding_dim=inferred_dim,
            )

    async def add_documents(
        self,
        collection_name: str,
        ids: List[str],
        texts: List[str],
        embeddings: List[List[float]],
        metadatas: list[dict | None] | None = None,
        *,
        embedding_model: str | None = None,
        embedding_dim: int | None = None,
    ):
        if not ids:
            return
        await asyncio.to_thread(
            self._add_documents_sync,
            collection_name,
            ids,
            texts,
            embeddings,
            metadatas,
            embedding_model=embedding_model,
            embedding_dim=embedding_dim,
        )

    def _query_sync(
        self,
        collection_name: str,
        query_embedding: List[float],
        top_k: int = 10,
        where: dict | None = None,
        *,
        expected_model: str | None = None,
        current_model: str | None = None,
        db_doc_count: int | None = None,
        kb_id: str = "",
        kb_name: str = "",
    ) -> dict:
        query_dim = _coerce_positive_dim(len(query_embedding)) if query_embedding is not None else None
        try:
            collection = self.client.get_collection(collection_name)
        except NotFoundError:
            validate_index_compatibility(
                collection_name=collection_name,
                indexed_count=0,
                db_doc_count=db_doc_count,
                db_embedding_model=expected_model,
                current_model=current_model,
                current_dim=query_dim,
                kb_id=kb_id,
                kb_name=kb_name,
            )
            # 查询途中索引可能已切换，不要重新创建刚废弃的集合。
            return {"ids": [[]], "documents": [[]], "metadatas": [[]], "distances": [[]]}

        info = self._inspect_collection_sync(collection, probe_dim=True)
        validate_index_compatibility(
            collection_name=collection_name,
            indexed_count=info["count"],
            db_doc_count=db_doc_count,
            db_embedding_model=expected_model,
            collection_embedding_model=info["embedding_model"],
            collection_embedding_dim=info["embedding_dim"],
            current_model=current_model,
            current_dim=query_dim,
            kb_id=kb_id,
            kb_name=kb_name,
        )

        count = info["count"]
        if count > 0:
            effective_n = max(1, min(int(top_k or 1), count))
            kwargs: dict[str, Any] = {"query_embeddings": [query_embedding], "n_results": effective_n}
            if where:
                kwargs["where"] = where
            try:
                return collection.query(**kwargs)
            except InvalidArgumentError as exc:
                parsed = parse_chroma_dimension_error(exc)
                if parsed is not None:
                    raise build_index_mismatch_error(
                        reason="dimension_mismatch",
                        collection_name=collection_name,
                        kb_id=kb_id,
                        kb_name=kb_name,
                        indexed_model=info["embedding_model"] or (expected_model or ""),
                        current_model=current_model or "",
                        indexed_dim=parsed[0] or info["embedding_dim"],
                        current_dim=parsed[1] or query_dim,
                    ) from exc
                raise
        return {"ids": [[]], "documents": [[]], "metadatas": [[]], "distances": [[]]}

    async def query(
        self,
        collection_name: str,
        query_embedding: List[float],
        top_k: int = 10,
        where: dict | None = None,
        *,
        expected_model: str | None = None,
        current_model: str | None = None,
        db_doc_count: int | None = None,
        kb_id: str = "",
        kb_name: str = "",
    ) -> dict:
        return await asyncio.to_thread(
            self._query_sync,
            collection_name,
            query_embedding,
            top_k,
            where,
            expected_model=expected_model,
            current_model=current_model,
            db_doc_count=db_doc_count,
            kb_id=kb_id,
            kb_name=kb_name,
        )

    def _count_sync(self, collection_name: str) -> int:
        return int(self.client.get_collection(collection_name).count() or 0)

    async def count(self, collection_name: str) -> int:
        return await asyncio.to_thread(self._count_sync, collection_name)

    def _read_chunks_page_sync(
        self,
        collection_name: str,
        limit: int,
        offset: int,
    ) -> tuple[list[str], list[str], list[dict | None]]:
        collection = self.client.get_collection(collection_name)
        raw = collection.get(include=["documents", "metadatas"], limit=limit, offset=offset)
        ids = [str(i) for i in (raw.get("ids") or [])]
        return ids, list(raw.get("documents") or []), list(raw.get("metadatas") or [])

    async def read_chunks_page(
        self,
        collection_name: str,
        limit: int,
        offset: int,
    ) -> tuple[list[str], list[str], list[dict | None]]:
        """分页读出切片的 ID、原文与元数据（不含向量），供重建索引时重新向量化。"""
        return await asyncio.to_thread(self._read_chunks_page_sync, collection_name, limit, offset)

    def _list_document_summaries_sync(self, collection_name: str) -> list[dict[str, Any]]:
        try:
            collection = self.client.get_collection(collection_name)
            raw = collection.get(include=["metadatas"])
        except NotFoundError:
            return []
        metadatas = (raw.get("metadatas") if isinstance(raw, dict) else None) or []
        counts: OrderedDict[str, int] = OrderedDict()
        for meta in metadatas:
            m = meta if isinstance(meta, dict) else {}
            doc_name = str(
                m.get("source") or m.get("filename") or m.get("doc_name") or "未命名文档"
            ).strip() or "未命名文档"
            counts[doc_name] = counts.get(doc_name, 0) + 1
        from pathlib import Path

        return [
            {
                "doc_name": name,
                "chunks_count": cnt,
                "file_type": Path(name).suffix.lower() or None,
            }
            for name, cnt in counts.items()
        ]

    async def list_document_summaries(self, collection_name: str) -> list[dict[str, Any]]:
        return await asyncio.to_thread(self._list_document_summaries_sync, collection_name)

    def _delete_document_by_name_sync(
        self,
        collection_name: str,
        doc_name: str,
        kb_id: str | None = None,
    ) -> tuple[int, int]:
        collection = self.get_or_create_collection(collection_name)
        if int(collection.count() or 0) <= 0:
            return 0, 0
        raw = collection.get(include=["metadatas"])
        ids = (raw.get("ids") if isinstance(raw, dict) else None) or []
        metadatas = (raw.get("metadatas") if isinstance(raw, dict) else None) or []
        target_ids: list[str] = []
        for idx, cid in enumerate(ids):
            meta = metadatas[idx] if idx < len(metadatas) and isinstance(metadatas[idx], dict) else {}
            name = str(
                meta.get("source") or meta.get("filename") or meta.get("doc_name") or "未命名文档"
            ).strip() or "未命名文档"
            if name != doc_name:
                continue
            if kb_id and meta.get("kb_id") and str(meta.get("kb_id")) != str(kb_id):
                continue
            target_ids.append(str(cid))

        if not target_ids:
            return 0, int(collection.count() or 0)

        for start in range(0, len(target_ids), DEFAULT_CHROMA_ADD_BATCH_SIZE):
            collection.delete(ids=target_ids[start : start + DEFAULT_CHROMA_ADD_BATCH_SIZE])

        remaining = int(collection.count() or 0)
        return len(target_ids), remaining

    async def delete_document_by_name(
        self,
        collection_name: str,
        doc_name: str,
        kb_id: str | None = None,
    ) -> tuple[int, int]:
        return await asyncio.to_thread(
            self._delete_document_by_name_sync,
            collection_name,
            doc_name,
            kb_id,
        )

    async def delete_collection(self, name: str) -> None:
        try:
            await asyncio.to_thread(self.client.delete_collection, name)
        except NotFoundError:
            pass

    def list_collections(self) -> list[str]:
        return [c.name for c in self.client.list_collections()]
