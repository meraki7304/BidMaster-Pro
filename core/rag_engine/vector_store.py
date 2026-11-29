from __future__ import annotations

from typing import List

import chromadb

DEFAULT_CHROMA_ADD_BATCH_SIZE = 500


class VectorStore:
    def __init__(self, persist_dir: str = "./chroma_db"):
        self.client = chromadb.PersistentClient(path=persist_dir)

    def get_or_create_collection(self, name: str) -> chromadb.Collection:
        return self.client.get_or_create_collection(
            name=name,
            metadata={"hnsw:space": "cosine"},
        )

    async def add_documents(
        self,
        collection_name: str,
        ids: List[str],
        texts: List[str],
        embeddings: List[List[float]],
        metadatas: List[dict] | None = None,
    ):
        if not ids:
            return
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

    async def query(
        self,
        collection_name: str,
        query_embedding: List[float],
        top_k: int = 10,
        where: dict | None = None,
    ) -> dict:
        collection = self.get_or_create_collection(collection_name)
        kwargs: dict = {"query_embeddings": [query_embedding], "n_results": top_k}
        if where:
            kwargs["where"] = where
        return collection.query(**kwargs)

    async def delete_collection(self, name: str):
        try:
            self.client.delete_collection(name)
        except Exception:
            pass

    def list_collections(self) -> list[str]:
        return [c.name for c in self.client.list_collections()]
