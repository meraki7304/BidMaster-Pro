from __future__ import annotations

import re
from typing import List

from core.settings import normalize_custom_headers, normalize_embedding_protocol


class Embedder:
    def __init__(self, config: dict | None = None):
        config = config or {}

        raw_protocol = config.get("protocol")
        if raw_protocol is None or not str(raw_protocol).strip():
            try:
                from core.settings import get_settings

                raw_protocol = get_settings().embedding_protocol
            except Exception:
                raw_protocol = "openai"
        self.protocol = normalize_embedding_protocol(str(raw_protocol))

        # 兼容 "model"（knowledge.py 等调用方）与 "model_name" 两种键名
        self.model_name = (
            config.get("model_name") or config.get("model", "text-embedding-v3")
        )
        self.api_key = config.get("api_key", "")
        self.api_base = config.get("api_base", "https://dashscope.aliyuncs.com/compatible-mode/v1")
        self.custom_headers = normalize_custom_headers(config.get("custom_headers"))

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
        response = await client.embeddings.create(model=self.model_name, input=texts)
        return [item.embedding for item in response.data]
