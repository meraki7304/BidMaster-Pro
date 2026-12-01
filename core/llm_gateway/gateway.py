"""多协议 LLM Gateway — 原生支持 OpenAI Chat Completions、OpenAI Responses 与 Anthropic Messages。

复用项目已有的 openai.AsyncOpenAI 与 httpx.AsyncClient 直接对接各协议原生接口，
无需引入额外第三方 SDK，并避免聚合网关带斜杠模型名被误剥离前缀。
"""
from __future__ import annotations

import asyncio
import json
import logging
import re
import time
from typing import Any, AsyncGenerator, Callable
from urllib.parse import urlparse

import httpx
from openai import APIConnectionError, APIError, APITimeoutError, AsyncOpenAI

from core.agent_framework.types import ToolCallItem, ToolCallResponse
from core.exceptions import LLMGatewayError
from core.llm_gateway.json_repair import JsonRepairEngine
from core.settings import merge_http_headers, normalize_custom_headers, normalize_llm_protocol
from core.usage_context import UsageContext, current_usage_context
from core.usage_tracker import (
    estimate_messages_tokens,
    estimate_tokens_from_text,
    record_llm_usage,
)

logger = logging.getLogger(__name__)

_DEFAULT_PROTOCOL_BASES: dict[str, str] = {
    "openai": "https://api.openai.com/v1",
    "openai_responses": "https://api.openai.com/v1",
    "anthropic": "https://api.anthropic.com",
}

# 历史旧 .env 写法（如 api.deepseek.com 配 deepseek/deepseek-chat）中，
# 仅当模型前缀与当前请求端点域名归属同一官方供应商时才剥离前缀，
# 避免把 OpenRouter / 硅基流动 / NewAPI 等聚合网关上的真实模型名（如 openai/gpt-5）误删前缀。
_HOST_LEGACY_PREFIXES: tuple[tuple[tuple[str, ...], frozenset[str]], ...] = (
    (("api.deepseek.com",), frozenset({"deepseek"})),
    (("api.openai.com",), frozenset({"openai"})),
    (("api.anthropic.com",), frozenset({"anthropic"})),
    (("api.siliconflow.cn",), frozenset({"siliconflow"})),
    (("dashscope.aliyuncs.com",), frozenset({"dashscope"})),
    (("open.bigmodel.cn",), frozenset({"zhipu"})),
    (("qianfan.baidubce.com",), frozenset({"qianfan"})),
    (("ark.cn-beijing.volces.com",), frozenset({"volcengine"})),
    (("api.moonshot.cn",), frozenset({"moonshot"})),
)

# 仅在静态调用未提供 api_base 时剥离的旧 litellm 风格前缀（绝不包含 openai/anthropic/deepseek 等常见聚合命名空间）
_STATIC_LEGACY_PREFIXES: frozenset[str] = frozenset({
    "siliconflow",
    "dashscope",
    "zhipu",
    "qianfan",
    "volcengine",
    "moonshot",
})

_KNOWN_PROVIDER_PREFIXES: frozenset[str] = frozenset().union(
    *(prefixes for _, prefixes in _HOST_LEGACY_PREFIXES)
)


_AUTH_HEADER_KEYS: frozenset[str] = frozenset({"authorization", "x-api-key", "api-key"})
_PLACEHOLDER_API_KEYS: frozenset[str] = frozenset({"", "sk-placeholder"})

_UNCONFIGURED_LLM_MSG = (
    "尚未配置对话模型 API Key，请由管理员前往「平台设置 → 模型配置」填写后再试"
)


class _ProtocolHTTPError(Exception):
    """原生 HTTP 协议调用返回的非 2xx 异常。"""

    def __init__(self, status_code: int, body: str):
        self.status_code = status_code
        self.body = body
        preview = (body or "").strip()[:400]
        super().__init__(f"HTTP {status_code}: {preview}" if preview else f"HTTP {status_code}")


def has_auth_credential(
    api_key: str | None,
    custom_headers: dict[str, str] | None = None,
) -> bool:
    """检查是否具备真实鉴权凭据（非空且非占位符 API Key，或自定义鉴权请求头）。"""
    cleaned = (api_key or "").strip()
    if cleaned and cleaned.lower() not in _PLACEHOLDER_API_KEYS:
        return True
    headers = normalize_custom_headers(custom_headers)
    return any(
        k.lower() in _AUTH_HEADER_KEYS and bool((v or "").strip())
        for k, v in headers.items()
    )


def _extract_error_status_code(exc: Exception) -> int | None:
    if isinstance(exc, _ProtocolHTTPError):
        return exc.status_code
    if isinstance(exc, LLMGatewayError) and exc.status_code is not None:
        return exc.status_code
    status = getattr(exc, "status_code", None)
    if isinstance(status, int):
        return status
    resp = getattr(exc, "response", None)
    if resp is not None:
        r_status = getattr(resp, "status_code", None)
        if isinstance(r_status, int):
            return r_status
    return None


def _short_err_detail(exc: Exception, max_len: int = 180) -> str:
    raw = str(exc or "").strip()
    if len(raw) > max_len:
        return raw[:max_len] + "..."
    return raw


def _classify_llm_exception(
    exc: Exception,
    *,
    model: str = "",
) -> tuple[bool, bool, str, str, int | None]:
    """将底层异常分类为 (retryable, fatal, friendly_message, error_code, status_code)。"""
    if isinstance(exc, LLMGatewayError):
        return (
            bool(exc.retryable),
            bool(exc.fatal),
            str(exc),
            exc.code or "gateway_error",
            exc.status_code,
        )

    status = _extract_error_status_code(exc)
    low = str(exc or "").lower()

    if status == 401 or any(
        k in low
        for k in (
            "invalid_api_key",
            "incorrect api key",
            "authentication failed",
            "invalid x-api-key",
            "unauthorized",
        )
    ):
        return (
            False,
            True,
            "模型 API Key 无效或已过期（HTTP 401），请管理员前往「平台设置 → 模型配置」核对密钥后重试",
            "auth_error",
            status or 401,
        )

    if status == 402 or any(
        k in low
        for k in (
            "insufficient_quota",
            "insufficient balance",
            "insufficient_balance",
            "quota exceeded",
            "payment required",
            "account balance",
            "余额不足",
            "欠费",
        )
    ):
        return (
            False,
            True,
            "模型账户余额不足或额度已耗尽，请充值或更换可用供应商后重试",
            "quota_error",
            status or 402,
        )

    if status == 403 or any(k in low for k in ("permission_denied", "permission denied", "forbidden")):
        return (
            False,
            True,
            "当前 API Key 无权访问该模型或接口（HTTP 403），请检查模型权限或切换供应商",
            "permission_error",
            status or 403,
        )

    if status == 404 or any(
        k in low for k in ("model_not_found", "model not found", "does not exist")
    ):
        model_label = f"「{model}」" if model else ""
        return (
            False,
            False,
            f"请求的模型{model_label}不存在或供应商接口地址有误（HTTP 404），请前往「平台设置 → 模型配置」确认模型名与 API Base",
            "model_not_found",
            status or 404,
        )

    if status == 429 or "rate limit" in low or "too many requests" in low:
        return (
            True,
            False,
            "模型接口触发限流（HTTP 429），请求过于频繁，请稍后再试",
            "rate_limit",
            status or 429,
        )

    if any(
        k in low
        for k in (
            "context_length_exceeded",
            "maximum context length",
            "context window",
            "too many tokens",
            "prompt is too long",
            "input is too long",
            "token limit",
        )
    ):
        return (
            False,
            False,
            "输入内容超过模型上下文长度上限，请精简文本或在智能体配置中调整上下文窗口后重试",
            "context_length",
            status or 400,
        )

    if status == 400 or status == 422:
        return (
            False,
            False,
            f"模型请求参数被拒绝（HTTP {status}）：{_short_err_detail(exc)}",
            "bad_request",
            status,
        )

    if isinstance(exc, (APITimeoutError, httpx.TimeoutException, TimeoutError)) or "timed out" in low or "timeout" in low:
        return (
            True,
            False,
            "模型服务响应超时，请稍后重试或检查网络连接与模型服务状态",
            "timeout",
            status,
        )

    if isinstance(
        exc,
        (APIConnectionError, httpx.ConnectError, httpx.NetworkError, httpx.RemoteProtocolError),
    ) or any(k in low for k in ("connection error", "name or service not known", "nodename nor servname", "ssl")):
        return (
            True,
            False,
            "无法连接模型服务接口，请检查网络连通性及 API Base 地址配置",
            "connection_error",
            status,
        )

    if status is not None and status >= 500:
        return (
            True,
            False,
            f"模型服务端暂时不可用（HTTP {status}），请稍后重试",
            "upstream_5xx",
            status,
        )

    return (
        True,
        False,
        f"模型调用失败：{_short_err_detail(exc)}",
        "unknown_error",
        status,
    )


def is_fatal_llm_error(exc_or_msg: Exception | str | None) -> bool:
    """判定是否为无需继续批量循环的致命配置/鉴权/额度错误。"""
    if exc_or_msg is None:
        return False
    if isinstance(exc_or_msg, LLMGatewayError):
        if exc_or_msg.fatal or exc_or_msg.code in ("unconfigured", "auth_error", "quota_error", "permission_error"):
            return True
    if isinstance(exc_or_msg, Exception):
        status = _extract_error_status_code(exc_or_msg)
        if status in (401, 402, 403):
            return True
    text = str(exc_or_msg).lower()
    return any(
        token in text
        for token in (
            "尚未配置",
            "api key 无效",
            "invalid_api_key",
            "incorrect api key",
            "余额不足",
            "额度已耗尽",
            "insufficient_quota",
            "insufficient balance",
            "无权访问该模型",
            "http 401",
            "http 402",
            "http 403",
            "error code: 401",
            "error code: 402",
            "error code: 403",
            "已被停用",
        )
    )


def _extract_host(url: str | None) -> str:
    raw = (url or "").strip()
    if not raw:
        return ""
    parsed = urlparse(raw if "://" in raw else f"http://{raw}")
    return (parsed.hostname or "").lower()


def _match_host_prefixes(api_base: str | None) -> frozenset[str]:
    host = _extract_host(api_base)
    if not host:
        return frozenset()
    for domains, prefixes in _HOST_LEGACY_PREFIXES:
        for domain in domains:
            if host == domain or host.endswith(f".{domain}"):
                return prefixes
    return frozenset()


def _content_to_text(content: Any) -> str:
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: list[str] = []
        for item in content:
            if isinstance(item, str):
                parts.append(item)
            elif isinstance(item, dict):
                text = item.get("text")
                if isinstance(text, str):
                    parts.append(text)
        return "\n".join(p for p in parts if p)
    return str(content)


def _safe_json_loads_dict(raw: Any) -> dict[str, Any]:
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str):
        text = raw.strip()
        if not text:
            return {}
        try:
            parsed = json.loads(text)
            if isinstance(parsed, dict):
                return parsed
            return {"value": parsed}
        except Exception:
            return {}
    return {}


class LLMGateway:
    def __init__(self, config: dict):
        self.providers = config.get("providers", [])
        provider0 = self.providers[0] if self.providers else {}

        raw_protocol = config.get("protocol") or provider0.get("protocol") or "openai"
        self.protocol = normalize_llm_protocol(raw_protocol)

        self._api_key = (provider0.get("api_key") or "").strip()
        self._api_base = (provider0.get("api_base") or "").strip() or _DEFAULT_PROTOCOL_BASES[self.protocol]
        self._provider_id = str(config.get("provider_id") or provider0.get("provider_id") or "").strip()
        self._provider_name = str(config.get("provider_name") or provider0.get("provider_name") or "").strip()
        self._custom_headers = normalize_custom_headers(
            provider0.get("custom_headers") or config.get("custom_headers")
        )

        self.default_model = config.get("default_model", "deepseek/deepseek-chat")
        self.fallback_models = config.get("fallback_models", [])
        self.max_retries = config.get("max_retries", 3)
        self.json_repair = JsonRepairEngine()
        self._token_usage: list[dict] = []
        self._usage_totals = {"requests": 0, "prompt_tokens": 0, "completion_tokens": 0}

        # 仅当模型前缀与当前主机归属一致时剥离旧前缀，保留聚合网关真实带斜杠模型名
        self._primary_prefix = self._provider_prefix(self.default_model)
        self._resolved_model = self._strip_provider_prefix(self.default_model, api_base=self._api_base)

        # 构建 OpenAI 客户端（openai 协议使用）
        self._client = self._build_client() if self.protocol == "openai" else None

    @staticmethod
    def _strip_provider_prefix(model: str, api_base: str | None = None) -> str:
        """按请求端点主机谨慎剥离历史 litellm 风格前缀。

        - 传入 api_base 时：仅当模型前缀与 api_base 对应官方主机匹配时剥离
          （如 api.deepseek.com + 'deepseek/deepseek-chat' -> 'deepseek-chat'）；
          对 OpenRouter/硅基流动/NewAPI 等聚合网关拉取到的 'openai/gpt-5'、
          'anthropic/claude-sonnet-4-5'、'deepseek-ai/DeepSeek-V3' 绝不剥离。
        - 未传 api_base（兼容旧静态调用）时：仅剥离明确的非聚合历史前缀（如 qianfan/）。
        """
        raw = (model or "").strip()
        if "/" not in raw:
            return raw

        prefix, rest = raw.split("/", 1)
        prefix_lower = prefix.lower()

        if api_base is not None:
            matched = _match_host_prefixes(api_base)
            if prefix_lower in matched:
                return rest
            return raw

        if prefix_lower in _STATIC_LEGACY_PREFIXES:
            return rest
        return raw

    def _build_client(self) -> AsyncOpenAI:
        """根据配置构建 OpenAI AsyncClient"""
        api_key = self._api_key
        api_base = self._api_base or _DEFAULT_PROTOCOL_BASES["openai"]

        # 仅在未携带版本路径后缀（如 /v1、/v2、/v4）时补 /v1
        if api_base and not re.search(r"/v\d+$", api_base.rstrip("/")):
            api_base = api_base.rstrip("/") + "/v1"

        return AsyncOpenAI(
            api_key=api_key or "sk-placeholder",
            base_url=api_base,
            timeout=300.0,  # 5分钟总超时，与 OpenBidKit 一致
            max_retries=0,  # 我们自己控制重试
            default_headers=self._custom_headers or None,
        )

    @staticmethod
    def _build_responses_url(api_base: str) -> str:
        base = (api_base or _DEFAULT_PROTOCOL_BASES["openai_responses"]).strip().rstrip("/")
        if base.endswith("/responses"):
            return base
        if re.search(r"/v\d+$", base):
            return f"{base}/responses"
        return f"{base}/v1/responses"

    @staticmethod
    def _build_anthropic_url(api_base: str) -> str:
        base = (api_base or _DEFAULT_PROTOCOL_BASES["anthropic"]).strip().rstrip("/")
        if base.endswith("/v1/messages") or base.endswith("/messages"):
            return base
        if base.endswith("/v1"):
            base = base[:-3]
        return f"{base}/v1/messages"

    # ==================== 公开接口 ====================

    def has_valid_credentials(self, api_key: str | None = None) -> bool:
        """检查当前网关是否配置了真实鉴权凭据。"""
        effective_key = self._api_key if api_key is None else api_key
        return has_auth_credential(effective_key, self._custom_headers)

    def _ensure_credentials(self, api_key: str | None = None) -> None:
        if not self.has_valid_credentials(api_key):
            raise LLMGatewayError(
                _UNCONFIGURED_LLM_MSG,
                code="unconfigured",
                fatal=True,
                retryable=False,
            )

    async def chat(
        self,
        messages: list[dict],
        model: str | None = None,
        temperature: float = 0.7,
        stream: bool = False,
        response_format: dict | None = None,
        max_tokens: int | None = None,
    ) -> str | AsyncGenerator[str, None]:
        """调用 LLM 获取文本响应（自动按当前协议分派并支持降级重试）。"""
        usage_ctx = current_usage_context()
        effective_max_tokens = max_tokens or 8192

        last_error: Exception | None = None
        last_gw_error: LLMGatewayError | None = None
        total_attempts = max(1, int(self.max_retries or 1))
        for attempt in range(total_attempts):
            attempt_protocol, current_model, client, api_base, api_key = self._get_attempt_route(
                attempt, model
            )
            self._ensure_credentials(api_key)
            t0 = time.monotonic()
            try:
                logger.info(
                    f"[LLM] 请求开始 protocol={attempt_protocol}, model={current_model}, "
                    f"attempt={attempt+1}/{total_attempts}, "
                    f"messages={len(messages)}条, temperature={temperature}, "
                    f"max_tokens={effective_max_tokens}, "
                    f"response_format={response_format}, stream={stream}"
                )

                if attempt_protocol == "openai":
                    result = await self._chat_openai(
                        client=client or self._ensure_openai_client(),
                        model=current_model,
                        messages=messages,
                        temperature=temperature,
                        max_tokens=effective_max_tokens,
                        stream=stream,
                        response_format=response_format,
                        t0=t0,
                        usage_ctx=usage_ctx,
                    )
                elif attempt_protocol == "openai_responses":
                    result = await self._chat_openai_responses(
                        api_base=api_base,
                        api_key=api_key,
                        model=current_model,
                        messages=messages,
                        temperature=temperature,
                        max_tokens=effective_max_tokens,
                        stream=stream,
                        response_format=response_format,
                        t0=t0,
                        usage_ctx=usage_ctx,
                    )
                elif attempt_protocol == "anthropic":
                    result = await self._chat_anthropic(
                        api_base=api_base,
                        api_key=api_key,
                        model=current_model,
                        messages=messages,
                        temperature=temperature,
                        max_tokens=effective_max_tokens,
                        stream=stream,
                        response_format=response_format,
                        t0=t0,
                        usage_ctx=usage_ctx,
                    )
                else:
                    raise LLMGatewayError(
                        f"不支持的 LLM 协议: {attempt_protocol}",
                        code="unsupported_protocol",
                        fatal=True,
                        retryable=False,
                    )

                return result

            except asyncio.CancelledError:
                raise
            except Exception as e:
                elapsed = time.monotonic() - t0
                retryable, fatal, friendly_msg, err_code, status_code = _classify_llm_exception(
                    e, model=current_model
                )
                logger.error(
                    f"[LLM] 请求失败 protocol={attempt_protocol}, model={current_model}, "
                    f"attempt={attempt+1}/{total_attempts}, code={err_code}, "
                    f"retryable={retryable}, 耗时={elapsed:.2f}s, 错误={str(e)[:200]}"
                )
                last_error = e
                gw_err = (
                    e
                    if isinstance(e, LLMGatewayError)
                    else LLMGatewayError(
                        friendly_msg,
                        code=err_code,
                        fatal=fatal,
                        status_code=status_code,
                        retryable=retryable,
                    )
                )
                last_gw_error = gw_err
                can_try_fallback = (
                    err_code == "model_not_found"
                    and attempt + 1 < total_attempts
                    and self._get_fallback_model_for_attempt(attempt + 1) is not None
                )
                if not retryable and not can_try_fallback:
                    raise gw_err from e
                continue

        if last_gw_error is not None:
            raise last_gw_error from last_error
        raise LLMGatewayError(f"模型调用失败: {last_error}") from last_error

    async def collect_json(
        self,
        messages: list[dict],
        schema: type | None = None,
        validator: Callable | None = None,
        model: str | None = None,
        temperature: float = 0.3,
        max_repair_attempts: int = 2,
        max_tokens: int | None = None,
    ) -> dict:
        """调用 LLM 获取 JSON 响应，带修复和校验。"""
        self._ensure_credentials()
        t0 = time.monotonic()
        logger.info(
            f"[LLM.collect_json] 开始 protocol={self.protocol}, model={model or self._resolved_model}, "
            f"temperature={temperature}, max_repair={max_repair_attempts}, "
            f"max_tokens={max_tokens or 'default'}"
        )

        max_attempts = 3  # 与 OpenBidKit 一致：1次正常 + 2次 JSON 质量重试
        last_error: Exception | None = None

        for attempt in range(max_attempts):
            try:
                response_text = await self.chat(
                    messages=messages,
                    model=model,
                    temperature=temperature,
                    response_format={"type": "json_object"},
                    max_tokens=max_tokens,
                )

                # 处理流式响应
                if isinstance(response_text, AsyncGenerator):
                    chunks = []
                    try:
                        async for chunk in response_text:
                            chunks.append(chunk)
                    finally:
                        if hasattr(response_text, "aclose"):
                            await response_text.aclose()
                    response_text = "".join(chunks)

                logger.info(
                    f"[LLM.collect_json] chat完成, "
                    f"attempt={attempt+1}/{max_attempts}, "
                    f"耗时={time.monotonic()-t0:.2f}s, "
                    f"原始文本长度={len(response_text)}字符, "
                    f"前200字符={response_text[:200]}"
                )

                result = await self.json_repair.repair_and_validate(
                    raw_text=response_text,
                    schema=schema,
                    validator=validator,
                    repair_chat_fn=self.chat,
                    max_attempts=max_repair_attempts,
                )

                logger.info(
                    f"[LLM.collect_json] 全部完成, "
                    f"总耗时={time.monotonic()-t0:.2f}s, "
                    f"结果类型={type(result).__name__}"
                )
                return result

            except asyncio.CancelledError:
                raise
            except LLMGatewayError as e:
                # 配置/鉴权/模型/传输层已在 chat() 完整处理或判定不可重试，直接向上抛出友好中文异常
                if e.code != "truncated":
                    raise
                last_error = e
                logger.warning(
                    f"[LLM.collect_json] 第{attempt+1}次尝试输出截断: {str(e)[:200]}"
                )
                if attempt < max_attempts - 1:
                    logger.info(f"[LLM.collect_json] 准备第{attempt+2}次重试...")
                    continue
            except Exception as e:
                last_error = e
                logger.warning(
                    f"[LLM.collect_json] 第{attempt+1}次尝试失败: {str(e)[:200]}"
                )
                if attempt < max_attempts - 1:
                    logger.info(f"[LLM.collect_json] 准备第{attempt+2}次重试...")
                    continue

        logger.error(f"[LLM.collect_json] 所有尝试失败: {last_error}")
        raise LLMGatewayError(f"JSON收集失败(重试{max_attempts}次): {last_error}") from last_error

    async def stream_chat(
        self,
        messages: list[dict],
        model: str | None = None,
        temperature: float = 0.7,
        max_tokens: int | None = None,
    ) -> AsyncGenerator[str, None]:
        result = await self.chat(
            messages=messages,
            model=model,
            temperature=temperature,
            stream=True,
            max_tokens=max_tokens,
        )
        if isinstance(result, AsyncGenerator):
            async for chunk in result:
                yield chunk
        elif isinstance(result, str) and result:
            yield result

    async def chat_with_tools(
        self,
        messages: list[dict],
        tools: list[dict] | None = None,
        tool_choice: str = "auto",
        model: str | None = None,
        temperature: float = 0.3,
        max_tokens: int | None = None,
    ) -> ToolCallResponse:
        """支持多协议 function calling 的聊天接口。"""
        usage_ctx = current_usage_context()
        last_error: Exception | None = None
        last_gw_error: LLMGatewayError | None = None
        total_attempts = max(1, int(self.max_retries or 1))
        for attempt in range(total_attempts):
            attempt_protocol, current_model, client, api_base, api_key = self._get_attempt_route(
                attempt, model
            )
            self._ensure_credentials(api_key)
            try:
                if attempt_protocol == "openai":
                    return await self._chat_with_tools_openai(
                        client=client or self._ensure_openai_client(),
                        model=current_model,
                        messages=messages,
                        tools=tools,
                        tool_choice=tool_choice,
                        temperature=temperature,
                        max_tokens=max_tokens,
                        usage_ctx=usage_ctx,
                    )
                if attempt_protocol == "openai_responses":
                    return await self._chat_with_tools_openai_responses(
                        api_base=api_base,
                        api_key=api_key,
                        model=current_model,
                        messages=messages,
                        tools=tools,
                        tool_choice=tool_choice,
                        temperature=temperature,
                        max_tokens=max_tokens,
                        usage_ctx=usage_ctx,
                    )
                if attempt_protocol == "anthropic":
                    return await self._chat_with_tools_anthropic(
                        api_base=api_base,
                        api_key=api_key,
                        model=current_model,
                        messages=messages,
                        tools=tools,
                        tool_choice=tool_choice,
                        temperature=temperature,
                        max_tokens=max_tokens,
                        usage_ctx=usage_ctx,
                    )
                raise LLMGatewayError(
                    f"不支持的 LLM 协议: {attempt_protocol}",
                    code="unsupported_protocol",
                    fatal=True,
                    retryable=False,
                )
            except asyncio.CancelledError:
                raise
            except Exception as e:
                retryable, fatal, friendly_msg, err_code, status_code = _classify_llm_exception(
                    e, model=current_model
                )
                last_error = e
                gw_err = (
                    e
                    if isinstance(e, LLMGatewayError)
                    else LLMGatewayError(
                        friendly_msg,
                        code=err_code,
                        fatal=fatal,
                        status_code=status_code,
                        retryable=retryable,
                    )
                )
                last_gw_error = gw_err
                logger.error(
                    f"[LLM.chat_with_tools] 失败 protocol={attempt_protocol}, "
                    f"attempt={attempt+1}/{total_attempts}, code={err_code}: {e}"
                )
                can_try_fallback = (
                    err_code == "model_not_found"
                    and attempt + 1 < total_attempts
                    and self._get_fallback_model_for_attempt(attempt + 1) is not None
                )
                if not retryable and not can_try_fallback:
                    raise gw_err from e
                continue

        if last_gw_error is not None:
            raise last_gw_error from last_error
        raise LLMGatewayError(f"chat_with_tools 调用失败: {last_error}") from last_error

    # ==================== 协议 1: OpenAI Chat Completions ====================

    def _ensure_openai_client(self) -> AsyncOpenAI:
        if self._client is None:
            self._client = self._build_client()
        return self._client

    async def _chat_openai(
        self,
        client: AsyncOpenAI,
        model: str,
        messages: list[dict],
        temperature: float,
        max_tokens: int,
        stream: bool,
        response_format: dict | None,
        t0: float,
        usage_ctx: UsageContext | None = None,
    ) -> str | AsyncGenerator[str, None]:
        kwargs: dict[str, Any] = {
            "model": model,
            "messages": messages,
            "temperature": temperature,
            "max_tokens": max_tokens,
        }
        if response_format:
            kwargs["response_format"] = response_format

        # 允许同一次尝试内依次降级 temperature 和 response_format
        for _ in range(3):
            try:
                if stream:
                    try:
                        response = await client.chat.completions.create(
                            **kwargs,
                            stream=True,
                            stream_options={"include_usage": True},
                        )
                    except (APIError, TypeError) as stream_opt_err:
                        if self._is_stream_options_error(stream_opt_err):
                            logger.debug(
                                "[LLM] 服务端或客户端不支持 stream_options.include_usage，回退标准流式 model=%s",
                                model,
                            )
                            response = await client.chat.completions.create(**kwargs, stream=True)
                        else:
                            raise
                    logger.info(f"[LLM] 流式响应开始 protocol=openai, model={model}")
                    return self._stream_response(
                        response,
                        model=model,
                        messages=messages,
                        t0=t0,
                        usage_ctx=usage_ctx,
                    )

                response = await client.chat.completions.create(**kwargs)
                choices = getattr(response, "choices", None)
                if not choices:
                    raise LLMGatewayError(
                        "模型返回空响应（choices 为空），可能是内容审核拦截或上游服务异常，请稍后重试",
                        code="empty_choices",
                        retryable=True,
                    )
                choice = choices[0]
                choice_msg = getattr(choice, "message", None)
                content = (getattr(choice_msg, "content", None) or "") if choice_msg is not None else ""

                # JSON 模式下输出被 max_tokens 截断会产生半截 JSON，按失败交给上层重试
                if response_format and choice.finish_reason == "length":
                    raise LLMGatewayError(
                        f"输出被max_tokens截断(finish_reason=length)，输出长度={len(content)}字符",
                        code="truncated",
                        retryable=True,
                    )

                elapsed = time.monotonic() - t0
                latency_ms = max(0, int(elapsed * 1000))
                if response.usage:
                    self._record_usage(
                        model,
                        response.usage,
                        protocol="openai",
                        latency_ms=latency_ms,
                        is_stream=False,
                        estimated=False,
                        usage_ctx=usage_ctx,
                    )
                    usage_info = (
                        f"prompt_tokens={response.usage.prompt_tokens}, "
                        f"completion_tokens={response.usage.completion_tokens}"
                    )
                else:
                    est_p = estimate_messages_tokens(messages)
                    est_c = estimate_tokens_from_text(content)
                    self._record_usage(
                        model,
                        {
                            "prompt_tokens": est_p,
                            "completion_tokens": est_c,
                            "total_tokens": est_p + est_c,
                        },
                        protocol="openai",
                        latency_ms=latency_ms,
                        is_stream=False,
                        estimated=True,
                        usage_ctx=usage_ctx,
                    )
                    usage_info = f"usage=estimated({est_p}+{est_c})"

                logger.info(
                    f"[LLM] 请求完成 protocol=openai, model={model}, "
                    f"耗时={elapsed:.2f}s, 输出长度={len(content)}字符, {usage_info}"
                )
                return content

            except (APIError, APITimeoutError, APIConnectionError) as e:
                if "temperature" in kwargs and self._is_temperature_error(e):
                    logger.warning(f"[LLM] 模型不支持 temperature，去掉后重试 model={model}")
                    kwargs.pop("temperature", None)
                    continue
                if "response_format" in kwargs and self._is_response_format_error(e):
                    logger.warning(f"[LLM] response_format 不支持，去掉后重试 model={model}")
                    kwargs.pop("response_format", None)
                    continue
                raise

        raise LLMGatewayError("OpenAI Chat Completions 参数降级重试耗尽")

    async def _chat_with_tools_openai(
        self,
        client: AsyncOpenAI,
        model: str,
        messages: list[dict],
        tools: list[dict] | None,
        tool_choice: str,
        temperature: float,
        max_tokens: int | None = None,
        usage_ctx: UsageContext | None = None,
    ) -> ToolCallResponse:
        kwargs: dict[str, Any] = {
            "model": model,
            "messages": messages,
            "temperature": temperature,
        }
        if max_tokens is not None:
            kwargs["max_tokens"] = max_tokens
        if tools:
            kwargs["tools"] = tools
            kwargs["tool_choice"] = tool_choice

        t0 = time.monotonic()
        for _ in range(2):
            try:
                response = await client.chat.completions.create(**kwargs)
                break
            except APIError as e:
                if "temperature" in kwargs and self._is_temperature_error(e):
                    logger.warning(f"[LLM.chat_with_tools] 模型不支持 temperature，去掉后重试 model={model}")
                    kwargs.pop("temperature", None)
                    continue
                raise

        latency_ms = max(0, int((time.monotonic() - t0) * 1000))
        choices = getattr(response, "choices", None)
        if not choices or getattr(choices[0], "message", None) is None:
            raise LLMGatewayError(
                "模型返回空响应（choices 为空），可能是内容审核拦截或上游服务异常，请稍后重试",
                code="empty_choices",
                retryable=True,
            )
        msg = choices[0].message
        if response.usage:
            self._record_usage(
                model,
                response.usage,
                protocol="openai",
                latency_ms=latency_ms,
                is_stream=False,
                estimated=False,
                usage_ctx=usage_ctx,
            )
        else:
            est_p = estimate_messages_tokens(messages)
            tool_out_text = msg.content or ""
            if msg.tool_calls:
                tool_out_text += "".join(
                    f"{tc.function.name}{tc.function.arguments}" for tc in msg.tool_calls
                )
            est_c = estimate_tokens_from_text(tool_out_text)
            self._record_usage(
                model,
                {
                    "prompt_tokens": est_p,
                    "completion_tokens": est_c,
                    "total_tokens": est_p + est_c,
                },
                protocol="openai",
                latency_ms=latency_ms,
                is_stream=False,
                estimated=True,
                usage_ctx=usage_ctx,
            )

        if msg.tool_calls:
            calls = [
                ToolCallItem(
                    id=tc.id,
                    function_name=tc.function.name,
                    arguments=tc.function.arguments,
                )
                for tc in msg.tool_calls
            ]
            return ToolCallResponse(
                has_tool_calls=True,
                tool_calls=calls,
                content=msg.content or "",
            )
        return ToolCallResponse(
            has_tool_calls=False,
            content=msg.content or "",
        )

    # ==================== 协议 2: OpenAI Responses (/v1/responses) ====================

    @staticmethod
    def _convert_messages_for_responses(messages: list[dict]) -> tuple[str, list[dict]]:
        system_parts: list[str] = []
        input_items: list[dict] = []

        for msg in messages:
            role = (msg.get("role") or "user").strip().lower()
            content = msg.get("content")
            if role == "system":
                text = _content_to_text(content).strip()
                if text:
                    system_parts.append(text)
            elif role == "tool":
                output_text = (
                    content
                    if isinstance(content, str)
                    else json.dumps(content, ensure_ascii=False)
                )
                input_items.append({
                    "type": "function_call_output",
                    "call_id": msg.get("tool_call_id") or "",
                    "output": output_text,
                })
            elif role == "assistant" and msg.get("tool_calls"):
                text = _content_to_text(content)
                if text:
                    input_items.append({"role": "assistant", "content": text})
                for tc in msg.get("tool_calls") or []:
                    fn = tc.get("function") or {}
                    args = fn.get("arguments", "{}")
                    if not isinstance(args, str):
                        args = json.dumps(args, ensure_ascii=False)
                    input_items.append({
                        "type": "function_call",
                        "call_id": tc.get("id") or "",
                        "name": fn.get("name") or "",
                        "arguments": args,
                    })
            else:
                input_items.append({
                    "role": role,
                    "content": _content_to_text(content),
                })

        return "\n\n".join(system_parts), input_items

    @staticmethod
    def _contains_json_keyword(instructions: str, input_items: list[dict]) -> bool:
        if "json" in (instructions or "").lower():
            return True
        for item in input_items:
            for field in ("content", "output"):
                val = item.get(field)
                if isinstance(val, str) and "json" in val.lower():
                    return True
        return False

    @staticmethod
    def _extract_responses_text(data: dict[str, Any]) -> str:
        parts: list[str] = []
        for item in data.get("output") or []:
            if not isinstance(item, dict):
                continue
            if item.get("type") == "message" or isinstance(item.get("content"), list):
                for block in item.get("content") or []:
                    if not isinstance(block, dict):
                        continue
                    if block.get("type") in ("output_text", "text"):
                        text = block.get("text")
                        if isinstance(text, str) and text:
                            parts.append(text)
        if parts:
            return "".join(parts)
        top_text = data.get("output_text")
        return top_text if isinstance(top_text, str) else ""

    @staticmethod
    def _extract_responses_usage(data: dict[str, Any]) -> dict[str, int] | None:
        usage = data.get("usage")
        if not isinstance(usage, dict):
            return None
        prompt = int(usage.get("input_tokens", usage.get("prompt_tokens", 0)) or 0)
        completion = int(usage.get("output_tokens", usage.get("completion_tokens", 0)) or 0)
        total = int(usage.get("total_tokens", prompt + completion) or (prompt + completion))
        return {
            "prompt_tokens": prompt,
            "completion_tokens": completion,
            "total_tokens": total,
        }

    @staticmethod
    def _convert_tools_for_responses(tools: list[dict]) -> list[dict]:
        converted: list[dict] = []
        for t in tools:
            if t.get("type") == "function" and isinstance(t.get("function"), dict):
                fn = t["function"]
                converted.append({
                    "type": "function",
                    "name": fn["name"],
                    "description": fn.get("description", ""),
                    "parameters": fn.get("parameters", {"type": "object", "properties": {}}),
                })
            else:
                converted.append(t)
        return converted

    async def _chat_openai_responses(
        self,
        api_base: str,
        api_key: str,
        model: str,
        messages: list[dict],
        temperature: float,
        max_tokens: int,
        stream: bool,
        response_format: dict | None,
        t0: float,
        usage_ctx: UsageContext | None = None,
    ) -> str | AsyncGenerator[str, None]:
        url = self._build_responses_url(api_base)
        headers = merge_http_headers(
            {
                "Authorization": f"Bearer {api_key or 'sk-placeholder'}",
                "Content-Type": "application/json",
            },
            self._custom_headers,
        )
        instructions, input_items = self._convert_messages_for_responses(messages)

        payload: dict[str, Any] = {
            "model": model,
            "input": input_items,
            "max_output_tokens": max_tokens,
            "temperature": temperature,
        }
        if instructions:
            payload["instructions"] = instructions

        if response_format:
            fmt_type = response_format.get("type")
            if fmt_type == "json_object":
                payload["text"] = {"format": {"type": "json_object"}}
                if not self._contains_json_keyword(instructions, input_items):
                    instructions = (
                        f"{instructions}\n\nRespond in valid JSON."
                        if instructions
                        else "Respond in valid JSON."
                    )
                    payload["instructions"] = instructions
            elif fmt_type:
                payload["text"] = {"format": response_format}

        if stream:
            payload["stream"] = True

        for _ in range(3):
            try:
                if stream:
                    client = httpx.AsyncClient(timeout=300.0)
                    try:
                        req = client.build_request("POST", url, headers=headers, json=payload)
                        resp = await client.send(req, stream=True)
                    except Exception:
                        await client.aclose()
                        raise
                    if resp.status_code >= 400:
                        body = (await resp.aread()).decode("utf-8", errors="replace")
                        await resp.aclose()
                        await client.aclose()
                        raise _ProtocolHTTPError(resp.status_code, body)
                    logger.info(f"[LLM] 流式响应开始 protocol=openai_responses, model={model}")
                    return self._stream_responses_sse(
                        client,
                        resp,
                        model,
                        messages=messages,
                        t0=t0,
                        usage_ctx=usage_ctx,
                    )

                async with httpx.AsyncClient(timeout=300.0) as client:
                    resp = await client.post(url, headers=headers, json=payload)
                    if resp.status_code >= 400:
                        raise _ProtocolHTTPError(resp.status_code, resp.text)
                    data = resp.json()

                content = self._extract_responses_text(data)
                status = data.get("status")
                incomplete_reason = (data.get("incomplete_details") or {}).get("reason")
                if response_format and status == "incomplete" and incomplete_reason == "max_output_tokens":
                    raise LLMGatewayError(
                        f"输出被max_output_tokens截断(status=incomplete)，输出长度={len(content)}字符",
                        code="truncated",
                        retryable=True,
                    )

                elapsed = time.monotonic() - t0
                latency_ms = max(0, int(elapsed * 1000))
                usage = self._extract_responses_usage(data)
                if usage:
                    self._record_usage(
                        model,
                        usage,
                        protocol="openai_responses",
                        latency_ms=latency_ms,
                        is_stream=False,
                        estimated=False,
                        usage_ctx=usage_ctx,
                    )
                else:
                    est_p = estimate_messages_tokens(messages)
                    est_c = estimate_tokens_from_text(content)
                    self._record_usage(
                        model,
                        {
                            "prompt_tokens": est_p,
                            "completion_tokens": est_c,
                            "total_tokens": est_p + est_c,
                        },
                        protocol="openai_responses",
                        latency_ms=latency_ms,
                        is_stream=False,
                        estimated=True,
                        usage_ctx=usage_ctx,
                    )

                logger.info(
                    f"[LLM] 请求完成 protocol=openai_responses, model={model}, "
                    f"耗时={elapsed:.2f}s, 输出长度={len(content)}字符"
                )
                return content

            except _ProtocolHTTPError as e:
                if e.status_code == 400 and "temperature" in payload and self._is_temperature_error(e):
                    logger.warning(f"[LLM] Responses 推理模型不支持 temperature，去掉后重试 model={model}")
                    payload.pop("temperature", None)
                    continue
                if e.status_code == 400 and "text" in payload and self._is_response_format_error(e):
                    logger.warning(f"[LLM] Responses text.format 不支持，去掉后重试 model={model}")
                    payload.pop("text", None)
                    continue
                raise

        raise LLMGatewayError("OpenAI Responses 参数降级重试耗尽")

    async def _stream_responses_sse(
        self,
        client: httpx.AsyncClient,
        resp: httpx.Response,
        model: str,
        *,
        messages: list[dict] | None = None,
        t0: float | None = None,
        usage_ctx: UsageContext | None = None,
    ) -> AsyncGenerator[str, None]:
        current_event = ""
        recorded_usage = False
        output_parts: list[str] = []
        try:
            async for raw_line in resp.aiter_lines():
                line = raw_line.strip()
                if not line:
                    current_event = ""
                    continue
                if line.startswith("event:"):
                    current_event = line[6:].strip()
                    continue
                if not line.startswith("data:"):
                    continue
                data_str = line[5:].strip()
                if not data_str or data_str == "[DONE]":
                    continue
                try:
                    event_obj = json.loads(data_str)
                except json.JSONDecodeError:
                    continue
                if not isinstance(event_obj, dict):
                    continue
                ev_type = event_obj.get("type") or current_event
                if ev_type == "response.output_text.delta":
                    delta = event_obj.get("delta")
                    if isinstance(delta, str) and delta:
                        output_parts.append(delta)
                        yield delta
                elif ev_type == "response.completed":
                    resp_obj = event_obj.get("response")
                    if isinstance(resp_obj, dict):
                        usage = self._extract_responses_usage(resp_obj)
                        if usage:
                            latency_ms = max(0, int((time.monotonic() - t0) * 1000)) if t0 is not None else 0
                            self._record_usage(
                                model,
                                usage,
                                protocol="openai_responses",
                                latency_ms=latency_ms,
                                is_stream=True,
                                estimated=False,
                                usage_ctx=usage_ctx,
                            )
                            recorded_usage = True
                elif ev_type in ("error", "response.failed"):
                    raise LLMGatewayError(f"Responses 流式返回错误: {event_obj}")
        finally:
            if not recorded_usage and output_parts:
                latency_ms = max(0, int((time.monotonic() - t0) * 1000)) if t0 is not None else 0
                est_p = estimate_messages_tokens(messages)
                est_c = estimate_tokens_from_text("".join(output_parts))
                self._record_usage(
                    model,
                    {
                        "prompt_tokens": est_p,
                        "completion_tokens": est_c,
                        "total_tokens": est_p + est_c,
                    },
                    protocol="openai_responses",
                    latency_ms=latency_ms,
                    is_stream=True,
                    estimated=True,
                    usage_ctx=usage_ctx,
                )
            await resp.aclose()
            await client.aclose()

    async def _chat_with_tools_openai_responses(
        self,
        api_base: str,
        api_key: str,
        model: str,
        messages: list[dict],
        tools: list[dict] | None,
        tool_choice: str,
        temperature: float,
        max_tokens: int | None = None,
        usage_ctx: UsageContext | None = None,
    ) -> ToolCallResponse:
        url = self._build_responses_url(api_base)
        headers = merge_http_headers(
            {
                "Authorization": f"Bearer {api_key or 'sk-placeholder'}",
                "Content-Type": "application/json",
            },
            self._custom_headers,
        )
        instructions, input_items = self._convert_messages_for_responses(messages)
        payload: dict[str, Any] = {
            "model": model,
            "input": input_items,
            "temperature": temperature,
        }
        if max_tokens is not None:
            payload["max_output_tokens"] = max_tokens
        if instructions:
            payload["instructions"] = instructions
        if tools:
            payload["tools"] = self._convert_tools_for_responses(tools)
            payload["tool_choice"] = tool_choice

        t0 = time.monotonic()
        data: dict[str, Any] = {}
        for _ in range(2):
            try:
                async with httpx.AsyncClient(timeout=300.0) as client:
                    resp = await client.post(url, headers=headers, json=payload)
                    if resp.status_code >= 400:
                        raise _ProtocolHTTPError(resp.status_code, resp.text)
                    data = resp.json()
                break
            except _ProtocolHTTPError as e:
                if e.status_code == 400 and "temperature" in payload and self._is_temperature_error(e):
                    logger.warning(f"[LLM.chat_with_tools] Responses 不支持 temperature，去掉后重试 model={model}")
                    payload.pop("temperature", None)
                    continue
                raise

        latency_ms = max(0, int((time.monotonic() - t0) * 1000))
        content = self._extract_responses_text(data)
        usage = self._extract_responses_usage(data)
        if usage:
            self._record_usage(
                model,
                usage,
                protocol="openai_responses",
                latency_ms=latency_ms,
                is_stream=False,
                estimated=False,
                usage_ctx=usage_ctx,
            )
        else:
            est_p = estimate_messages_tokens(messages)
            est_c = estimate_tokens_from_text(content or json.dumps(data.get("output") or "", ensure_ascii=False))
            self._record_usage(
                model,
                {
                    "prompt_tokens": est_p,
                    "completion_tokens": est_c,
                    "total_tokens": est_p + est_c,
                },
                protocol="openai_responses",
                latency_ms=latency_ms,
                is_stream=False,
                estimated=True,
                usage_ctx=usage_ctx,
            )
        calls: list[ToolCallItem] = []
        for idx, item in enumerate(data.get("output") or []):
            if not isinstance(item, dict):
                continue
            if item.get("type") == "function_call":
                args = item.get("arguments", "{}")
                if not isinstance(args, str):
                    args = json.dumps(args, ensure_ascii=False)
                calls.append(ToolCallItem(
                    id=item.get("call_id") or item.get("id") or f"resp_call_{idx}",
                    function_name=item.get("name") or "",
                    arguments=args,
                ))

        return ToolCallResponse(
            has_tool_calls=bool(calls),
            tool_calls=calls,
            content=content,
        )

    # ==================== 协议 3: Anthropic Messages (/v1/messages) ====================

    @staticmethod
    def _merge_anthropic_content(existing: Any, incoming: Any) -> Any:
        if isinstance(existing, str) and isinstance(incoming, str):
            if not existing:
                return incoming
            if not incoming:
                return existing
            return f"{existing}\n\n{incoming}"

        def _to_blocks(val: Any) -> list[dict]:
            if isinstance(val, list):
                return list(val)
            text = _content_to_text(val)
            return [{"type": "text", "text": text}] if text else []

        return _to_blocks(existing) + _to_blocks(incoming)

    @classmethod
    def _convert_messages_for_anthropic(cls, messages: list[dict]) -> tuple[str, list[dict]]:
        system_parts: list[str] = []
        converted: list[dict] = []

        for msg in messages:
            role = (msg.get("role") or "user").strip().lower()
            content = msg.get("content")
            if role == "system":
                text = _content_to_text(content).strip()
                if text:
                    system_parts.append(text)
                continue

            if role == "tool":
                out_role = "user"
                out_content: Any = [{
                    "type": "tool_result",
                    "tool_use_id": msg.get("tool_call_id") or "",
                    "content": (
                        content
                        if isinstance(content, str)
                        else json.dumps(content, ensure_ascii=False)
                    ),
                }]
            elif role == "assistant" and msg.get("tool_calls"):
                out_role = "assistant"
                blocks: list[dict] = []
                text = _content_to_text(content)
                if text:
                    blocks.append({"type": "text", "text": text})
                for tc in msg.get("tool_calls") or []:
                    fn = tc.get("function") or {}
                    blocks.append({
                        "type": "tool_use",
                        "id": tc.get("id") or "",
                        "name": fn.get("name") or "",
                        "input": _safe_json_loads_dict(fn.get("arguments")),
                    })
                out_content = blocks
            else:
                out_role = "assistant" if role == "assistant" else "user"
                out_content = _content_to_text(content)

            if converted and converted[-1]["role"] == out_role:
                converted[-1]["content"] = cls._merge_anthropic_content(
                    converted[-1]["content"], out_content
                )
            else:
                converted.append({"role": out_role, "content": out_content})

        if not converted or converted[0]["role"] != "user":
            converted.insert(0, {"role": "user", "content": "请继续"})

        return "\n\n".join(system_parts), converted

    @staticmethod
    def _convert_tools_for_anthropic(tools: list[dict]) -> list[dict]:
        converted: list[dict] = []
        for t in tools:
            if t.get("type") == "function" and isinstance(t.get("function"), dict):
                fn = t["function"]
                converted.append({
                    "name": fn["name"],
                    "description": fn.get("description", ""),
                    "input_schema": fn.get("parameters", {"type": "object", "properties": {}}),
                })
            else:
                converted.append(t)
        return converted

    @staticmethod
    def _map_anthropic_tool_choice(tool_choice: Any) -> dict[str, Any] | None:
        if tool_choice is None:
            return None
        if isinstance(tool_choice, str):
            val = tool_choice.strip().lower()
            if val == "auto":
                return {"type": "auto"}
            if val in ("required", "any"):
                return {"type": "any"}
            if val == "none":
                return {"type": "none"}
            return {"type": "auto"}
        if isinstance(tool_choice, dict):
            if tool_choice.get("type") == "function" and isinstance(tool_choice.get("function"), dict):
                return {"type": "tool", "name": tool_choice["function"].get("name", "")}
            return tool_choice
        return {"type": "auto"}

    async def _chat_anthropic(
        self,
        api_base: str,
        api_key: str,
        model: str,
        messages: list[dict],
        temperature: float,
        max_tokens: int,
        stream: bool,
        response_format: dict | None,
        t0: float,
        usage_ctx: UsageContext | None = None,
    ) -> str | AsyncGenerator[str, None]:
        url = self._build_anthropic_url(api_base)
        headers = merge_http_headers(
            {
                "x-api-key": api_key or "sk-placeholder",
                "anthropic-version": "2023-06-01",
                "content-type": "application/json",
            },
            self._custom_headers,
        )
        system_prompt, anthropic_messages = self._convert_messages_for_anthropic(messages)
        if response_format and response_format.get("type") == "json_object":
            if "json" not in system_prompt.lower():
                json_hint = "请仅输出合法的 JSON 对象，不要包含额外解释。"
                system_prompt = f"{system_prompt}\n\n{json_hint}" if system_prompt else json_hint

        payload: dict[str, Any] = {
            "model": model,
            "messages": anthropic_messages,
            "max_tokens": max_tokens,
            "temperature": temperature,
        }
        if system_prompt:
            payload["system"] = system_prompt
        if stream:
            payload["stream"] = True

        if stream:
            client = httpx.AsyncClient(timeout=300.0)
            try:
                req = client.build_request("POST", url, headers=headers, json=payload)
                resp = await client.send(req, stream=True)
            except Exception:
                await client.aclose()
                raise
            if resp.status_code >= 400:
                body = (await resp.aread()).decode("utf-8", errors="replace")
                await resp.aclose()
                await client.aclose()
                raise _ProtocolHTTPError(resp.status_code, body)
            logger.info(f"[LLM] 流式响应开始 protocol=anthropic, model={model}")
            return self._stream_anthropic_sse(
                client,
                resp,
                model,
                messages=messages,
                t0=t0,
                usage_ctx=usage_ctx,
            )

        async with httpx.AsyncClient(timeout=300.0) as client:
            resp = await client.post(url, headers=headers, json=payload)
            if resp.status_code >= 400:
                raise _ProtocolHTTPError(resp.status_code, resp.text)
            data = resp.json()

        text_parts = [
            block.get("text", "")
            for block in (data.get("content") or [])
            if isinstance(block, dict) and block.get("type") == "text"
        ]
        content = "".join(text_parts)

        if response_format and data.get("stop_reason") == "max_tokens":
            raise LLMGatewayError(
                f"输出被max_tokens截断(stop_reason=max_tokens)，输出长度={len(content)}字符",
                code="truncated",
                retryable=True,
            )

        elapsed = time.monotonic() - t0
        latency_ms = max(0, int(elapsed * 1000))
        usage = data.get("usage")
        if isinstance(usage, dict):
            inp = int(usage.get("input_tokens", 0) or 0)
            out = int(usage.get("output_tokens", 0) or 0)
            self._record_usage(
                model,
                {
                    "prompt_tokens": inp,
                    "completion_tokens": out,
                    "total_tokens": inp + out,
                },
                protocol="anthropic",
                latency_ms=latency_ms,
                is_stream=False,
                estimated=False,
                usage_ctx=usage_ctx,
            )
        else:
            est_p = estimate_messages_tokens(messages)
            est_c = estimate_tokens_from_text(content)
            self._record_usage(
                model,
                {
                    "prompt_tokens": est_p,
                    "completion_tokens": est_c,
                    "total_tokens": est_p + est_c,
                },
                protocol="anthropic",
                latency_ms=latency_ms,
                is_stream=False,
                estimated=True,
                usage_ctx=usage_ctx,
            )

        logger.info(
            f"[LLM] 请求完成 protocol=anthropic, model={model}, "
            f"耗时={elapsed:.2f}s, 输出长度={len(content)}字符"
        )
        return content

    async def _stream_anthropic_sse(
        self,
        client: httpx.AsyncClient,
        resp: httpx.Response,
        model: str,
        *,
        messages: list[dict] | None = None,
        t0: float | None = None,
        usage_ctx: UsageContext | None = None,
    ) -> AsyncGenerator[str, None]:
        input_tokens = 0
        output_tokens = 0
        output_parts: list[str] = []
        try:
            async for raw_line in resp.aiter_lines():
                line = raw_line.strip()
                if not line or not line.startswith("data:"):
                    continue
                data_str = line[5:].strip()
                if not data_str or data_str == "[DONE]":
                    continue
                try:
                    event = json.loads(data_str)
                except json.JSONDecodeError:
                    continue
                if not isinstance(event, dict):
                    continue
                ev_type = event.get("type")
                if ev_type == "message_start":
                    msg_usage = (event.get("message") or {}).get("usage") or {}
                    input_tokens = int(msg_usage.get("input_tokens", 0) or 0)
                elif ev_type == "content_block_delta":
                    delta = event.get("delta") or {}
                    if delta.get("type") == "text_delta":
                        text = delta.get("text")
                        if isinstance(text, str) and text:
                            output_parts.append(text)
                            yield text
                elif ev_type == "message_delta":
                    delta_usage = event.get("usage") or {}
                    if "output_tokens" in delta_usage:
                        output_tokens = int(delta_usage.get("output_tokens", 0) or 0)
                elif ev_type == "error":
                    raise LLMGatewayError(f"Anthropic 流式返回错误: {event}")
        finally:
            latency_ms = max(0, int((time.monotonic() - t0) * 1000)) if t0 is not None else 0
            if input_tokens or output_tokens:
                self._record_usage(
                    model,
                    {
                        "prompt_tokens": input_tokens,
                        "completion_tokens": output_tokens,
                        "total_tokens": input_tokens + output_tokens,
                    },
                    protocol="anthropic",
                    latency_ms=latency_ms,
                    is_stream=True,
                    estimated=False,
                    usage_ctx=usage_ctx,
                )
            elif output_parts:
                est_p = estimate_messages_tokens(messages)
                est_c = estimate_tokens_from_text("".join(output_parts))
                self._record_usage(
                    model,
                    {
                        "prompt_tokens": est_p,
                        "completion_tokens": est_c,
                        "total_tokens": est_p + est_c,
                    },
                    protocol="anthropic",
                    latency_ms=latency_ms,
                    is_stream=True,
                    estimated=True,
                    usage_ctx=usage_ctx,
                )
            await resp.aclose()
            await client.aclose()

    async def _chat_with_tools_anthropic(
        self,
        api_base: str,
        api_key: str,
        model: str,
        messages: list[dict],
        tools: list[dict] | None,
        tool_choice: str,
        temperature: float,
        max_tokens: int | None = None,
        usage_ctx: UsageContext | None = None,
    ) -> ToolCallResponse:
        url = self._build_anthropic_url(api_base)
        headers = merge_http_headers(
            {
                "x-api-key": api_key or "sk-placeholder",
                "anthropic-version": "2023-06-01",
                "content-type": "application/json",
            },
            self._custom_headers,
        )
        system_prompt, anthropic_messages = self._convert_messages_for_anthropic(messages)
        payload: dict[str, Any] = {
            "model": model,
            "messages": anthropic_messages,
            "max_tokens": max_tokens or 4096,
            "temperature": temperature,
        }
        if system_prompt:
            payload["system"] = system_prompt
        if tools:
            payload["tools"] = self._convert_tools_for_anthropic(tools)
            mapped_choice = self._map_anthropic_tool_choice(tool_choice)
            if mapped_choice:
                payload["tool_choice"] = mapped_choice

        t0 = time.monotonic()
        async with httpx.AsyncClient(timeout=300.0) as client:
            resp = await client.post(url, headers=headers, json=payload)
            if resp.status_code >= 400:
                raise _ProtocolHTTPError(resp.status_code, resp.text)
            data = resp.json()

        latency_ms = max(0, int((time.monotonic() - t0) * 1000))
        usage = data.get("usage")
        if isinstance(usage, dict):
            inp = int(usage.get("input_tokens", 0) or 0)
            out = int(usage.get("output_tokens", 0) or 0)
            self._record_usage(
                model,
                {
                    "prompt_tokens": inp,
                    "completion_tokens": out,
                    "total_tokens": inp + out,
                },
                protocol="anthropic",
                latency_ms=latency_ms,
                is_stream=False,
                estimated=False,
                usage_ctx=usage_ctx,
            )
        else:
            est_p = estimate_messages_tokens(messages)
            est_c = estimate_tokens_from_text(json.dumps(data.get("content") or "", ensure_ascii=False))
            self._record_usage(
                model,
                {
                    "prompt_tokens": est_p,
                    "completion_tokens": est_c,
                    "total_tokens": est_p + est_c,
                },
                protocol="anthropic",
                latency_ms=latency_ms,
                is_stream=False,
                estimated=True,
                usage_ctx=usage_ctx,
            )

        text_parts: list[str] = []
        calls: list[ToolCallItem] = []
        for idx, block in enumerate(data.get("content") or []):
            if not isinstance(block, dict):
                continue
            btype = block.get("type")
            if btype == "text":
                text_parts.append(block.get("text", ""))
            elif btype == "tool_use":
                calls.append(ToolCallItem(
                    id=block.get("id") or f"toolu_{idx}",
                    function_name=block.get("name") or "",
                    arguments=json.dumps(block.get("input", {}), ensure_ascii=False),
                ))

        return ToolCallResponse(
            has_tool_calls=bool(calls),
            tool_calls=calls,
            content="".join(text_parts),
        )

    # ==================== 降级路由、错误判定与 Token 统计 ====================

    @staticmethod
    def _provider_prefix(model: str) -> str:
        """返回 litellm 风格的 provider 前缀（无前缀时为空串）。"""
        if "/" in model:
            prefix = model.split("/", 1)[0].lower()
            if prefix in _KNOWN_PROVIDER_PREFIXES:
                return prefix
        return ""

    def _get_fallback_model_for_attempt(self, attempt: int) -> str | None:
        """返回第 attempt 次重试使用的 fallback 模型原始值（含前缀）。"""
        if attempt == 0 or not self.fallback_models:
            return None
        idx = min(attempt - 1, len(self.fallback_models) - 1)
        return self.fallback_models[idx]

    def _get_model_for_attempt(self, attempt: int, original_model: str) -> str:
        """根据重试次数选择模型（支持降级）。"""
        if attempt == 0 or not self.fallback_models:
            return original_model
        fallback = self._get_fallback_model_for_attempt(attempt) or original_model
        return self._strip_provider_prefix(fallback, api_base=self._api_base)

    def _get_attempt_route(
        self, attempt: int, requested_model: str | None
    ) -> tuple[str, str, AsyncOpenAI | None, str, str]:
        """解析第 attempt 次尝试的 (protocol, model, openai_client, api_base, api_key)。"""
        fallback = self._get_fallback_model_for_attempt(attempt)
        if fallback is not None:
            resolved_fb = self._strip_provider_prefix(fallback, api_base=self._api_base)
            return (self.protocol, resolved_fb, self._client, self._api_base, self._api_key)

        model_name = (
            self._strip_provider_prefix(requested_model, api_base=self._api_base)
            if requested_model
            else self._resolved_model
        )
        return (self.protocol, model_name, self._client, self._api_base, self._api_key)

    @staticmethod
    def _is_temperature_error(error: Exception | str) -> bool:
        """检查是否是推理模型不支持 temperature 参数的错误。"""
        error_str = str(error).lower()
        if "temperature" not in error_str:
            return False
        return any(
            keyword in error_str
            for keyword in (
                "unsupported",
                "not supported",
                "does not support",
                "invalid",
                "only the default",
                "cannot be set",
                "not allowed",
                "must be 1",
                "400",
            )
        )

    @staticmethod
    def _is_response_format_error(error: Exception | str) -> bool:
        """检查是否是 response_format / JSON 模式不支持的错误。"""
        error_str = str(error).lower()
        return any(
            keyword in error_str
            for keyword in (
                "response_format",
                "text.format",
                "json_object",
                "json mode",
                "not supported",
                "unsupported parameter",
                "invalid_request_error",
            )
        )

    @staticmethod
    def _is_stream_options_error(error: Exception | str) -> bool:
        """检查服务端或客户端是否不支持 stream_options / include_usage 参数。"""
        error_str = str(error).lower()
        if isinstance(error, TypeError) and "stream_options" in error_str:
            return True
        return any(
            keyword in error_str
            for keyword in (
                "stream_options",
                "include_usage",
            )
        )

    async def _stream_response(
        self,
        response,
        *,
        model: str = "",
        messages: list[dict] | None = None,
        t0: float | None = None,
        usage_ctx: UsageContext | None = None,
    ) -> AsyncGenerator[str, None]:
        captured_usage = None
        output_parts: list[str] = []
        try:
            async for chunk in response:
                chunk_usage = getattr(chunk, "usage", None)
                if chunk_usage:
                    captured_usage = chunk_usage
                choices = getattr(chunk, "choices", None)
                delta = choices[0].delta if choices else None
                if delta and getattr(delta, "content", None):
                    output_parts.append(delta.content)
                    yield delta.content
        finally:
            latency_ms = max(0, int((time.monotonic() - t0) * 1000)) if t0 is not None else 0
            target_model = model or self._resolved_model
            if captured_usage:
                self._record_usage(
                    target_model,
                    captured_usage,
                    protocol="openai",
                    latency_ms=latency_ms,
                    is_stream=True,
                    estimated=False,
                    usage_ctx=usage_ctx,
                )
            elif output_parts:
                est_p = estimate_messages_tokens(messages)
                est_c = estimate_tokens_from_text("".join(output_parts))
                self._record_usage(
                    target_model,
                    {
                        "prompt_tokens": est_p,
                        "completion_tokens": est_c,
                        "total_tokens": est_p + est_c,
                    },
                    protocol="openai",
                    latency_ms=latency_ms,
                    is_stream=True,
                    estimated=True,
                    usage_ctx=usage_ctx,
                )

    _MAX_USAGE_RECORDS = 1000

    def _record_usage(
        self,
        model: str,
        usage: Any,
        *,
        protocol: str | None = None,
        latency_ms: int = 0,
        is_stream: bool = False,
        estimated: bool = False,
        usage_ctx: UsageContext | None = None,
    ):
        if not usage:
            return
        if isinstance(usage, dict):
            prompt = int(usage.get("prompt_tokens", 0) or 0)
            completion = int(usage.get("completion_tokens", 0) or 0)
            total = int(usage.get("total_tokens", prompt + completion) or (prompt + completion))
        else:
            prompt = int(getattr(usage, "prompt_tokens", 0) or 0)
            completion = int(getattr(usage, "completion_tokens", 0) or 0)
            total = int(getattr(usage, "total_tokens", prompt + completion) or (prompt + completion))

        self._usage_totals["requests"] += 1
        self._usage_totals["prompt_tokens"] += prompt
        self._usage_totals["completion_tokens"] += completion
        self._token_usage.append({
            "model": model,
            "prompt_tokens": prompt,
            "completion_tokens": completion,
            "total_tokens": total,
        })
        if len(self._token_usage) > self._MAX_USAGE_RECORDS:
            del self._token_usage[: len(self._token_usage) - self._MAX_USAGE_RECORDS]

        record_llm_usage(
            model=model,
            prompt_tokens=prompt,
            completion_tokens=completion,
            total_tokens=total,
            provider_id=self._provider_id,
            provider_name=self._provider_name,
            api_base=self._api_base,
            protocol=protocol or self.protocol,
            latency_ms=latency_ms,
            is_stream=is_stream,
            estimated=estimated,
            usage_ctx=usage_ctx,
        )

    def reset_local_usage(self) -> None:
        self._token_usage.clear()
        self._usage_totals = {"requests": 0, "prompt_tokens": 0, "completion_tokens": 0}

    def get_token_summary(self) -> dict:
        total_prompt = self._usage_totals["prompt_tokens"]
        total_completion = self._usage_totals["completion_tokens"]
        return {
            "total_requests": self._usage_totals["requests"],
            "total_prompt_tokens": total_prompt,
            "total_completion_tokens": total_completion,
            "total_tokens": total_prompt + total_completion,
        }
