from __future__ import annotations

import asyncio
from collections import OrderedDict
from typing import Any, List

import chromadb
from chromadb.errors import NotFoundError

DEFAULT_CHROMA_ADD_BATCH_SIZE = 500


class VectorStore:
    def __init__(self, persist_dir: str = "./chroma_db"):
        self.client = chromadb.PersistentClient(path=persist_dir)

    def get_or_create_collection(self, name: str) -> chromadb.Collection:
        return self.client.get_or_create_collection(
            name=name,
            metadata={"hnsw:space": "cosine"},
        )

    def _add_documents_sync(
        self,
        collection_name: str,
        ids: List[str],
        texts: List[str],
        embeddings: List[List[float]],
        metadatas: list[dict | None] | None = None,
    ) -> None:
        collection = self.get_or_create_collection(collection_name)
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
            collection.add(
                ids=ids[start:end],
                documents=texts[start:end],
                embeddings=embeddings[start:end],
                metadatas=metadatas[start:end] if metadatas is not None else None,
            )

    async def add_documents(
        self,
        collection_name: str,
        ids: List[str],
        texts: List[str],
        embeddings: List[List[float]],
        metadatas: list[dict | None] | None = None,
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
        )

    def _query_sync(
        self,
        collection_name: str,
        query_embedding: List[float],
        top_k: int = 10,
        where: dict | None = None,
    ) -> dict:
        try:
            collection = self.client.get_collection(collection_name)
            count = int(collection.count() or 0)
            if count > 0:
                effective_n = max(1, min(int(top_k or 1), count))
                kwargs: dict[str, Any] = {"query_embeddings": [query_embedding], "n_results": effective_n}
                if where:
                    kwargs["where"] = where
                return collection.query(**kwargs)
        except NotFoundError:
            # 查询途中索引可能已切换，不要重新创建刚废弃的集合。
            pass
        return {"ids": [[]], "documents": [[]], "metadatas": [[]], "distances": [[]]}

    async def query(
        self,
        collection_name: str,
        query_embedding: List[float],
        top_k: int = 10,
        where: dict | None = None,
    ) -> dict:
        return await asyncio.to_thread(
            self._query_sync,
            collection_name,
            query_embedding,
            top_k,
            where,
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
