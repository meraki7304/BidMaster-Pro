from __future__ import annotations

import inspect
import re
import time
from typing import List

from core.llm_gateway.gateway import has_auth_credential
from core.settings import normalize_custom_headers, normalize_embedding_protocol
from core.usage_tracker import estimate_tokens_from_text, record_embedding_usage


DEFAULT_EMBEDDING_PROTOCOL = "openai"
DEFAULT_EMBEDDING_MODEL = "text-embedding-v3"
DEFAULT_EMBEDDING_API_BASE = "https://dashscope.aliyuncs.com/compatible-mode/v1"
# 兼容主流供应商单次请求条数上限（阿里百炼 text-embedding-v3 为 10，硅基流动常见 32/64）
DEFAULT_EMBEDDING_BATCH_SIZE = 10
DEFAULT_EMBEDDING_TIMEOUT = 60.0


class EmbeddingError(RuntimeError):
    """向量模型调用异常，携带推荐 HTTP 状态码与友好中文提示。"""

    def __init__(self, message: str, *, http_status: int = 502):
        super().__init__(message)
        self.http_status = http_status


def _translate_embedding_error(exc: Exception, model_name: str) -> EmbeddingError:
    if isinstance(exc, EmbeddingError):
        return exc
    status = getattr(exc, "status_code", None)
    if status is None:
        resp = getattr(exc, "response", None)
        status = getattr(resp, "status_code", None) if resp is not None else None
    low = str(exc or "").lower()

    if status == 401 or "invalid_api_key" in low or "unauthorized" in low:
        return EmbeddingError(
            "向量模型 API Key 无效或已过期（HTTP 401），请前往「平台设置 → 模型配置」核对向量模型密钥",
            http_status=502,
        )
    if status == 402 or "insufficient_quota" in low or "insufficient balance" in low:
        return EmbeddingError(
            "向量模型账户余额不足或额度已耗尽，请充值或切换供应商后重试",
            http_status=502,
        )
    if status == 403 or "forbidden" in low or "permission" in low:
        return EmbeddingError(
            "当前 API Key 无权访问该向量模型（HTTP 403），请检查向量模型权限配置",
            http_status=502,
        )
    if status == 404 or "model_not_found" in low or "does not exist" in low:
        return EmbeddingError(
            f"向量模型「{model_name}」不存在或接口地址有误（HTTP 404），请在「平台设置 → 模型配置」确认向量模型名称与地址",
            http_status=502,
        )
    if status == 429 or "rate limit" in low or "too many requests" in low:
        return EmbeddingError(
            "向量模型接口触发限流（HTTP 429），请稍后重试",
            http_status=502,
        )
    if status == 400 or status == 422:
        return EmbeddingError(
            f"向量模型请求参数被拒绝（HTTP {status}）：{str(exc)[:180]}",
            http_status=400,
        )
    if "timeout" in low or "timed out" in low:
        return EmbeddingError(
            "向量模型服务响应超时（60s），请检查网络连接或稍后重试",
            http_status=502,
        )
    if any(k in low for k in ("connection", "connect", "dns", "ssl", "nodename")):
        return EmbeddingError(
            "无法连接向量模型服务接口，请检查网络连通性与 Embedding API Base 配置",
            http_status=502,
        )
    return EmbeddingError(f"向量化调用失败：{str(exc)[:200]}", http_status=502)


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
        self.provider_id = str(config.get("provider_id") or "").strip()
        self.provider_name = str(config.get("provider_name") or "").strip()

    async def embed(self, texts: List[str]) -> List[List[float]]:
        if not texts:
            return []
        return await self._openai_embed(texts)

    async def _openai_embed(self, texts: List[str]) -> List[List[float]]:
        from openai import AsyncOpenAI

        if not has_auth_credential(self.api_key, self.custom_headers):
            raise EmbeddingError(
                "尚未配置 Embedding 向量模型 API Key，请由管理员前往「平台设置 → 模型配置」完成向量模型配置后再试",
                http_status=400,
            )

        api_base = (self.api_base or "").strip().rstrip("/")
        # 仅在未携带版本路径后缀（如 /v1、/v3、/v4）时补 /v1，与 LLMGateway._build_client 保持一致
        if api_base and not re.search(r"/v\d+$", api_base):
            api_base = f"{api_base}/v1"

        client_kwargs: dict = {
            "api_key": (self.api_key or "").strip(),
            "base_url": api_base or None,
            "timeout": DEFAULT_EMBEDDING_TIMEOUT,
            "max_retries": 1,
        }
        if self.custom_headers:
            client_kwargs["default_headers"] = self.custom_headers
        client = AsyncOpenAI(**client_kwargs)

        all_embeddings: List[List[float]] = []
        try:
            for start in range(0, len(texts), self.batch_size):
                batch = texts[start : start + self.batch_size]
                t0 = time.perf_counter()
                try:
                    response = await client.embeddings.create(model=self.model_name, input=batch)
                except Exception as exc:
                    raise _translate_embedding_error(exc, self.model_name) from exc
                latency_ms = max(0, int((time.perf_counter() - t0) * 1000))
                items = list(response.data)
                if items and all(getattr(item, "index", None) is not None for item in items):
                    items.sort(key=lambda item: item.index)
                batch_vectors = [item.embedding for item in items]
                if len(batch_vectors) != len(batch):
                    raise ValueError(
                        f"Embedding 接口返回向量数 ({len(batch_vectors)}) 与输入文本数 ({len(batch)}) 不一致"
                    )
                dim = len(batch_vectors[0]) if batch_vectors and batch_vectors[0] else 0
                usage = getattr(response, "usage", None)
                prompt_tokens = 0
                total_tokens = 0
                estimated = False
                if usage is not None:
                    if isinstance(usage, dict):
                        prompt_tokens = int(usage.get("prompt_tokens", 0) or 0)
                        total_tokens = int(usage.get("total_tokens", prompt_tokens) or prompt_tokens)
                    else:
                        prompt_tokens = int(getattr(usage, "prompt_tokens", 0) or 0)
                        total_tokens = int(getattr(usage, "total_tokens", prompt_tokens) or prompt_tokens)
                if total_tokens <= 0 and prompt_tokens <= 0:
                    est = sum(estimate_tokens_from_text(t) for t in batch)
                    prompt_tokens = est
                    total_tokens = est
                    estimated = True
                record_embedding_usage(
                    model=self.model_name,
                    input_texts=len(batch),
                    prompt_tokens=prompt_tokens,
                    total_tokens=total_tokens,
                    dimension=dim,
                    provider_id=self.provider_id,
                    provider_name=self.provider_name,
                    api_base=api_base or self.api_base,
                    latency_ms=latency_ms,
                    estimated=estimated,
                )
                all_embeddings.extend(batch_vectors)
        finally:
            close_fn = getattr(client, "close", None)
            if callable(close_fn):
                res = close_fn()
                if inspect.isawaitable(res):
                    await res

        return all_embeddings
