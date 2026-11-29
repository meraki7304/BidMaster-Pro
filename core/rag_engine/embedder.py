from __future__ import annotations

import inspect
import re
from typing import List

from core.settings import normalize_custom_headers, normalize_embedding_protocol


DEFAULT_EMBEDDING_PROTOCOL = "openai"
DEFAULT_EMBEDDING_MODEL = "text-embedding-v3"
DEFAULT_EMBEDDING_API_BASE = "https://dashscope.aliyuncs.com/compatible-mode/v1"
# 兼容主流供应商单次请求条数上限（阿里百炼 text-embedding-v3 为 10，硅基流动常见 32/64）
DEFAULT_EMBEDDING_BATCH_SIZE = 10


def _resolve_batch_size(raw: object) -> int:
    try:
        size = int(raw)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return DEFAULT_EMBEDDING_BATCH_SIZE
    return size if size >= 1 else DEFAULT_EMBEDDING_BATCH_SIZE


class Embedder:
    def __init__(self, config: dict | None = None):
        config = config or {}

        raw_protocol = config.get("protocol")
        if raw_protocol is None or not str(raw_protocol).strip():
            raw_protocol = DEFAULT_EMBEDDING_PROTOCOL
        self.protocol = normalize_embedding_protocol(str(raw_protocol))

        # 兼容 "model"（knowledge.py 等调用方）与 "model_name" 两种键名
        self.model_name = (
            config.get("model_name") or config.get("model") or DEFAULT_EMBEDDING_MODEL
        )
        self.api_key = config.get("api_key", "")
        self.api_base = config.get("api_base", DEFAULT_EMBEDDING_API_BASE)
        self.custom_headers = normalize_custom_headers(config.get("custom_headers"))
        self.batch_size = _resolve_batch_size(config.get("batch_size"))

    async def embed(self, texts: List[str]) -> List[List[float]]:
        if not texts:
            return []
        return await self._openai_embed(texts)

    async def _openai_embed(self, texts: List[str]) -> List[List[float]]:
        from openai import AsyncOpenAI

        api_base = (self.api_base or "").strip().rstrip("/")
        # 仅在未携带版本路径后缀（如 /v1、/v3、/v4）时补 /v1，与 LLMGateway._build_client 保持一致
        if api_base and not re.search(r"/v\d+$", api_base):
            api_base = f"{api_base}/v1"

        client_kwargs: dict = {
            "api_key": (self.api_key or "").strip() or "sk-placeholder",
            "base_url": api_base or None,
        }
        if self.custom_headers:
            client_kwargs["default_headers"] = self.custom_headers
        client = AsyncOpenAI(**client_kwargs)

        all_embeddings: List[List[float]] = []
        try:
            for start in range(0, len(texts), self.batch_size):
                batch = texts[start : start + self.batch_size]
                response = await client.embeddings.create(model=self.model_name, input=batch)
                items = list(response.data)
                if items and all(getattr(item, "index", None) is not None for item in items):
                    items.sort(key=lambda item: item.index)
                batch_vectors = [item.embedding for item in items]
                if len(batch_vectors) != len(batch):
                    raise ValueError(
                        f"Embedding 接口返回向量数 ({len(batch_vectors)}) 与输入文本数 ({len(batch)}) 不一致"
                    )
                all_embeddings.extend(batch_vectors)
        finally:
            close_fn = getattr(client, "close", None)
            if callable(close_fn):
                res = close_fn()
                if inspect.isawaitable(res):
                    await res

        return all_embeddings
