from __future__ import annotations

import inspect
import math
import re
import uuid
from collections import Counter
from typing import Any, List

import numpy as np

from core.rag_engine.embedder import Embedder
from core.rag_engine.vector_store import (
    IndexModelMismatchError,
    VectorStore,
    build_index_mismatch_error,
    parse_chroma_dimension_error,
    validate_index_compatibility,
)


def _metadata_matches_where(meta: dict[str, Any] | None, where: dict[str, Any] | None) -> bool:
    """对内存 BM25 文档元数据执行 Chroma 风格 where 条件过滤，防止过滤检索串出无关文档。"""
    if not where:
        return True
    m = meta if isinstance(meta, dict) else {}
    for key, expected in where.items():
        if key == "$and":
            if not isinstance(expected, list) or not all(_metadata_matches_where(m, sub) for sub in expected):
                return False
            continue
        if key == "$or":
            if not isinstance(expected, list) or not any(_metadata_matches_where(m, sub) for sub in expected):
                return False
            continue
        val = m.get(key)
        if isinstance(expected, dict):
            for op, target in expected.items():
                if op == "$eq" and val != target:
                    return False
                elif op == "$ne" and val == target:
                    return False
                elif op == "$in" and (not isinstance(target, (list, tuple, set)) or val not in target):
                    return False
                elif op == "$nin" and isinstance(target, (list, tuple, set)) and val in target:
                    return False
                elif op == "$gt" and (val is None or val <= target):
                    return False
                elif op == "$gte" and (val is None or val < target):
                    return False
                elif op == "$lt" and (val is None or val >= target):
                    return False
                elif op == "$lte" and (val is None or val > target):
                    return False
        else:
            if val != expected:
                return False
    return True


class HybridRetriever:
    def __init__(self, vector_store: VectorStore, embedder: Embedder):
        self.vector_store = vector_store
        self.embedder = embedder
        self._documents: list[str] = []
        self._doc_metadatas: list[dict] = []
        self._tfidf_matrix: np.ndarray | None = None
        self._idf: np.ndarray | None = None
        self._vocab: dict[str, int] = {}

    async def retrieve(
        self,
        query: str,
        collection_name: str,
        top_k: int = 5,
        *,
        expected_model: str | None = None,
        db_doc_count: int | None = None,
        kb_id: str = "",
        kb_name: str = "",
        query_embedding: list[float] | None = None,
        where: dict | None = None,
    ) -> list[dict]:
        # 向量校验与向量检索失败时必须直接抛错（如 IndexModelMismatchError），绝不静默退回 BM25。
        vector_results = await self._vector_search(
            query,
            collection_name,
            top_k,
            expected_model=expected_model,
            db_doc_count=db_doc_count,
            kb_id=kb_id,
            kb_name=kb_name,
            query_embedding=query_embedding,
            where=where,
        )
        if not vector_results:
            return []
        keyword_results = self._bm25_search(query, top_k, where=where)
        if not keyword_results:
            return vector_results[:top_k]
        fused = self._rrf_fusion(vector_results, keyword_results, k=60)
        return fused[:top_k]

    async def _vector_search(
        self,
        query: str,
        collection_name: str,
        top_k: int,
        *,
        expected_model: str | None = None,
        db_doc_count: int | None = None,
        kb_id: str = "",
        kb_name: str = "",
        query_embedding: list[float] | None = None,
        where: dict | None = None,
    ) -> list[dict]:
        current_model = str(getattr(self.embedder, "model_name", "") or "").strip()
        index_info: dict[str, Any] | None = None
        get_info_fn = getattr(self.vector_store, "get_collection_index_info", None)
        if callable(get_info_fn):
            info_res = get_info_fn(collection_name, probe_dim=True)
            index_info = await info_res if inspect.isawaitable(info_res) else info_res
            # 1. 向量化前先校验模型标识：模型已变更时直接拦截，不浪费外部 Embedding 调用
            validate_index_compatibility(
                collection_name=collection_name,
                indexed_count=int(index_info.get("count") or 0),
                db_doc_count=db_doc_count,
                db_embedding_model=expected_model,
                collection_embedding_model=index_info.get("embedding_model"),
                collection_embedding_dim=index_info.get("embedding_dim"),
                current_model=current_model,
                current_dim=None,
                kb_id=kb_id,
                kb_name=kb_name,
            )
            if int(index_info.get("count") or 0) <= 0 and int(db_doc_count or 0) <= 0:
                return []

        if query_embedding is None:
            query_embeddings = await self.embedder.embed([query])
            if not query_embeddings:
                return []
            query_vec = query_embeddings[0]
        else:
            query_vec = query_embedding

        current_dim = len(query_vec) if query_vec is not None else 0
        # 2. 获取查询向量后严格比对维度（覆盖“同模型名不同输出维度”及历史探测维度场景）
        if index_info is not None:
            validate_index_compatibility(
                collection_name=collection_name,
                indexed_count=int(index_info.get("count") or 0),
                db_doc_count=db_doc_count,
                db_embedding_model=expected_model,
                collection_embedding_model=index_info.get("embedding_model"),
                collection_embedding_dim=index_info.get("embedding_dim"),
                current_model=current_model,
                current_dim=current_dim,
                kb_id=kb_id,
                kb_name=kb_name,
            )

        query_kwargs: dict[str, Any] = {
            "collection_name": collection_name,
            "query_embedding": query_vec,
            "top_k": top_k * 3,
        }
        if where is not None:
            query_kwargs["where"] = where
        if isinstance(self.vector_store, VectorStore):
            query_kwargs.update(
                expected_model=expected_model,
                current_model=current_model,
                db_doc_count=db_doc_count,
                kb_id=kb_id,
                kb_name=kb_name,
            )

        try:
            results = await self.vector_store.query(**query_kwargs)
        except IndexModelMismatchError:
            raise
        except Exception as exc:
            parsed = parse_chroma_dimension_error(exc)
            if parsed is not None:
                raise build_index_mismatch_error(
                    reason="dimension_mismatch",
                    collection_name=collection_name,
                    kb_id=kb_id,
                    kb_name=kb_name,
                    indexed_model=(
                        (index_info.get("embedding_model") if index_info else "")
                        or (expected_model or "")
                    ),
                    current_model=current_model,
                    indexed_dim=parsed[0] or (index_info.get("embedding_dim") if index_info else None),
                    current_dim=parsed[1] or (current_dim or None),
                ) from exc
            raise

        if not results.get("documents") or not results["documents"][0]:
            return []

        distances = results.get("distances")
        metadatas = results.get("metadatas")
        scored = []
        for i, doc in enumerate(results["documents"][0]):
            dist = distances[0][i] if distances and distances[0] and i < len(distances[0]) else 0
            metadata = (metadatas[0][i] or {}) if metadatas and metadatas[0] and i < len(metadatas[0]) else {}
            similarity = max(0.0, 1 - dist) if dist is not None else 0.0
            scored.append({
                "text": doc,
                "score": similarity,
                "metadata": metadata,
            })

        scored.sort(key=lambda x: x["score"], reverse=True)
        return scored[:top_k]

    def _tokenize(self, text: str) -> list[str]:
        tokens: list[str] = []
        for match in re.finditer(
            r"[\u4e00-\u9fff]|[a-zA-Z0-9]+(?:[._/-][a-zA-Z0-9]+)*",
            text or "",
        ):
            tok = match.group(0)
            if len(tok) == 1 and "\u4e00" <= tok <= "\u9fff":
                tokens.append(tok)
            else:
                tokens.append(tok.lower())
        return tokens

    def _build_tfidf(self, docs: list[str]) -> None:
        if not docs:
            self._tfidf_matrix = None
            self._idf = None
            self._vocab = {}
            return

        tokenized_docs = [self._tokenize(doc) for doc in docs]

        vocab: dict[str, int] = {}
        for tokens in tokenized_docs:
            for t in tokens:
                if t not in vocab:
                    vocab[t] = len(vocab)
        self._vocab = vocab

        n_docs = len(docs)
        n_terms = len(vocab)

        if n_terms == 0:
            self._tfidf_matrix = np.zeros((n_docs, 1), dtype=np.float32)
            self._idf = np.zeros(1, dtype=np.float32)
            return

        tf_matrix = np.zeros((n_docs, n_terms), dtype=np.float32)
        for i, tokens in enumerate(tokenized_docs):
            counts = Counter(tokens)
            total = len(tokens) if tokens else 1
            for token, count in counts.items():
                if token in vocab:
                    tf_matrix[i, vocab[token]] = count / total

        df = np.sum(tf_matrix > 0, axis=0)
        idf = np.log((n_docs + 1) / (df + 1)) + 1
        self._idf = idf

        self._tfidf_matrix = tf_matrix * idf

        norms = np.linalg.norm(self._tfidf_matrix, axis=1, keepdims=True)
        norms[norms == 0] = 1.0
        self._tfidf_matrix = self._tfidf_matrix / norms

    def _bm25_search(self, query: str, top_k: int, *, where: dict | None = None) -> list[tuple[str, float]]:
        if self._tfidf_matrix is None or not self._documents:
            return []

        query_tokens = self._tokenize(query)
        if not query_tokens or not self._vocab:
            return []

        n_terms = len(self._vocab)
        query_vec = np.zeros(n_terms, dtype=np.float32)
        counts = Counter(query_tokens)
        total = len(query_tokens)
        for token, count in counts.items():
            if token in self._vocab:
                query_vec[self._vocab[token]] = count / total

        if self._idf is not None:
            query_vec = query_vec * self._idf

        norm = np.linalg.norm(query_vec)
        if norm > 0:
            query_vec = query_vec / norm

        scores = self._tfidf_matrix @ query_vec

        ranked_indices = np.argsort(scores)[::-1]

        results: list[tuple[str, float]] = []
        for idx in ranked_indices:
            if scores[idx] <= 0:
                break
            if where is not None:
                meta = self._doc_metadatas[idx] if idx < len(self._doc_metadatas) else {}
                if not _metadata_matches_where(meta, where):
                    continue
            results.append((self._documents[idx], float(scores[idx])))
            if len(results) >= top_k:
                break
        return results

    def _rrf_fusion(
        self,
        vector_results: list[dict],
        keyword_results: list[tuple[str, float]],
        k: int = 60,
    ) -> list[dict]:
        rrf_scores: dict[str, float] = {}
        text_meta: dict[str, dict] = {}

        for rank, item in enumerate(vector_results):
            text = item["text"]
            rrf_scores[text] = rrf_scores.get(text, 0.0) + 1.0 / (k + rank + 1)
            if text not in text_meta:
                text_meta[text] = item.get("metadata", {})

        for rank, (text, _score) in enumerate(keyword_results):
            rrf_scores[text] = rrf_scores.get(text, 0.0) + 1.0 / (k + rank + 1)
            if text not in text_meta:
                text_meta[text] = {}

        fused = [
            {"text": text, "score": score, "metadata": text_meta.get(text, {})}
            for text, score in rrf_scores.items()
        ]
        fused.sort(key=lambda x: x["score"], reverse=True)
        return fused

    async def add_documents(
        self,
        collection_name: str,
        texts: List[str],
        metadatas: List[dict] | None = None,
        ids: List[str] | None = None,
    ):
        if not texts:
            return

        if ids is None:
            doc_ids = [f"doc_{uuid.uuid4().hex}" for _ in texts]
        else:
            if len(ids) != len(texts):
                raise ValueError(f"ids 长度 ({len(ids)}) 与 texts 长度 ({len(texts)}) 不一致")
            doc_ids = list(ids)

        embeddings = await self.embedder.embed(texts)
        embedding_dim = len(embeddings[0]) if embeddings and embeddings[0] else None
        add_kwargs: dict[str, Any] = {
            "collection_name": collection_name,
            "ids": doc_ids,
            "texts": texts,
            "embeddings": embeddings,
            "metadatas": metadatas,
        }
        if isinstance(self.vector_store, VectorStore):
            add_kwargs["embedding_model"] = getattr(self.embedder, "model_name", None)
            add_kwargs["embedding_dim"] = embedding_dim
        await self.vector_store.add_documents(**add_kwargs)

        self._documents.extend(texts)
        if metadatas:
            self._doc_metadatas.extend(metadatas)
        else:
            self._doc_metadatas.extend([{}] * len(texts))

        self._build_tfidf(self._documents)
