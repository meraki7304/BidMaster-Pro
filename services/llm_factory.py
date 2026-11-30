from __future__ import annotations

import inspect
import logging
from dataclasses import dataclass
from typing import Any, AsyncGenerator, Callable

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from core.llm_gateway.gateway import LLMGateway
from core.settings import normalize_llm_protocol
from services.model_hub import DEFAULT_LLM_API_BASE, DEFAULT_LLM_MODEL, resolve_capability

logger = logging.getLogger(__name__)

_gateway: LLMGateway | None = None
_provider_gateways: dict[tuple[str, str], LLMGateway] = {}

AGENT_KEYS: tuple[str, ...] = (
    "interpret",
    "outline",
    "content",
    "check",
    "final_check",
    "format",
    "export",
)

DEFAULT_AGENT_SPECS: list[dict[str, Any]] = [
    {
        "name": "interpret",
        "display_name": "招标解读Agent",
        "description": "解读招标文件，提取关键信息、评分标准、资质要求",
        "provider_id": "",
        "model": "",
        "temperature": 0.3,
        "max_tokens": 8192,
        "enabled": True,
    },
    {
        "name": "outline",
        "display_name": "大纲生成Agent",
        "description": "根据解读结果生成投标大纲，对齐评分项",
        "provider_id": "",
        "model": "",
        "temperature": 0.2,
        "max_tokens": 8192,
        "enabled": True,
    },
    {
        "name": "content",
        "display_name": "内容生成Agent",
        "description": "根据大纲逐章节生成标书内容",
        "provider_id": "",
        "model": "",
        "temperature": 0.7,
        "max_tokens": 8192,
        "enabled": True,
    },
    {
        "name": "check",
        "display_name": "质量检查Agent",
        "description": "对生成内容进行合规性、一致性、完整性检查",
        "provider_id": "",
        "model": "",
        "temperature": 0.2,
        "max_tokens": 8192,
        "enabled": True,
    },
    {
        "name": "format",
        "display_name": "格式排版Agent",
        "description": "对文档进行格式排版和美化",
        "provider_id": "",
        "model": "",
        "temperature": 0.1,
        "max_tokens": 4096,
        "enabled": True,
    },
    {
        "name": "final_check",
        "display_name": "终审Agent",
        "description": "最终全面检查，确保无遗漏",
        "provider_id": "",
        "model": "",
        "temperature": 0.1,
        "max_tokens": 8192,
        "enabled": True,
    },
    {
        "name": "export",
        "display_name": "导出Agent",
        "description": "导出最终投标文件",
        "provider_id": "",
        "model": "",
        "temperature": 0.0,
        "max_tokens": 4096,
        "enabled": True,
    },
]

_DEFAULT_AGENT_MAP: dict[str, dict[str, Any]] = {
    item["name"]: item for item in DEFAULT_AGENT_SPECS
}


class AgentDisabledError(Exception):
    """指定 Agent 已在模型配置中停用时抛出，由全局异常处理转为 HTTP 409。"""

    def __init__(self, agent_key: str, display_name: str = "", detail: str | None = None):
        self.agent_key = agent_key
        self.display_name = display_name or _DEFAULT_AGENT_MAP.get(agent_key, {}).get(
            "display_name", agent_key
        )
        msg = detail or f"「{self.display_name}」已被停用，请在平台设置 → Agent 模型配置中重新启用"
        super().__init__(msg)


@dataclass
class AgentLLMConfig:
    agent_key: str
    display_name: str
    provider_id: str = ""
    model: str = ""
    temperature: float = 0.7
    max_tokens: int = 8192
    enabled: bool = True


def _callable_accepts_kwarg(fn: Any, kwarg: str) -> bool:
    try:
        sig = inspect.signature(fn)
    except (TypeError, ValueError):
        return True
    for param in sig.parameters.values():
        if param.kind == inspect.Parameter.VAR_KEYWORD or param.name == kwarg:
            return True
    return False


class AgentScopedLLM:
    """按 Agent 配置封装底层 LLMGateway 的鸭子类型代理。

    参数合并规则：显式传入的值优先，未显式传入（None）时自动使用 Agent 配置。
    其余属性与方法通过 __getattr__ 透传到底层 gateway。
    """

    def __init__(self, gateway: Any, config: AgentLLMConfig):
        self._gateway = gateway
        self.config = config
        self.agent_key = config.agent_key

    @property
    def default_model(self) -> str:
        return self.config.model or getattr(self._gateway, "default_model", "")

    def _merge_model(self, model: str | None) -> str | None:
        return model or (self.config.model or None)

    def _merge_temperature(self, temperature: float | None) -> float:
        return self.config.temperature if temperature is None else temperature

    def _merge_max_tokens(self, max_tokens: int | None) -> int | None:
        return self.config.max_tokens if max_tokens is None else max_tokens

    async def chat(
        self,
        messages: list[dict],
        model: str | None = None,
        temperature: float | None = None,
        stream: bool = False,
        response_format: dict | None = None,
        max_tokens: int | None = None,
        **kwargs: Any,
    ) -> str | AsyncGenerator[str, None]:
        call_kwargs: dict[str, Any] = {
            "messages": messages,
            "temperature": self._merge_temperature(temperature),
            **kwargs,
        }
        merged_model = self._merge_model(model)
        if _callable_accepts_kwarg(self._gateway.chat, "model"):
            call_kwargs["model"] = merged_model
        if _callable_accepts_kwarg(self._gateway.chat, "stream"):
            call_kwargs["stream"] = stream
        if _callable_accepts_kwarg(self._gateway.chat, "response_format"):
            call_kwargs["response_format"] = response_format
        merged_max = self._merge_max_tokens(max_tokens)
        if merged_max is not None and _callable_accepts_kwarg(self._gateway.chat, "max_tokens"):
            call_kwargs["max_tokens"] = merged_max
        return await self._gateway.chat(**call_kwargs)

    async def collect_json(
        self,
        messages: list[dict],
        schema: type | None = None,
        validator: Callable | None = None,
        model: str | None = None,
        temperature: float | None = None,
        max_repair_attempts: int = 2,
        max_tokens: int | None = None,
        **kwargs: Any,
    ) -> dict:
        call_kwargs: dict[str, Any] = {
            "messages": messages,
            "temperature": self._merge_temperature(temperature),
            **kwargs,
        }
        if _callable_accepts_kwarg(self._gateway.collect_json, "schema"):
            call_kwargs["schema"] = schema
        if _callable_accepts_kwarg(self._gateway.collect_json, "validator"):
            call_kwargs["validator"] = validator
        if _callable_accepts_kwarg(self._gateway.collect_json, "model"):
            call_kwargs["model"] = self._merge_model(model)
        if _callable_accepts_kwarg(self._gateway.collect_json, "max_repair_attempts"):
            call_kwargs["max_repair_attempts"] = max_repair_attempts
        merged_max = self._merge_max_tokens(max_tokens)
        if merged_max is not None and _callable_accepts_kwarg(
            self._gateway.collect_json, "max_tokens"
        ):
            call_kwargs["max_tokens"] = merged_max
        return await self._gateway.collect_json(**call_kwargs)

    async def stream_chat(
        self,
        messages: list[dict],
        model: str | None = None,
        temperature: float | None = None,
        max_tokens: int | None = None,
        **kwargs: Any,
    ) -> AsyncGenerator[str, None]:
        call_kwargs: dict[str, Any] = {
            "messages": messages,
            "temperature": self._merge_temperature(temperature),
            **kwargs,
        }
        if _callable_accepts_kwarg(self._gateway.stream_chat, "model"):
            call_kwargs["model"] = self._merge_model(model)
        merged_max = self._merge_max_tokens(max_tokens)
        if merged_max is not None and _callable_accepts_kwarg(
            self._gateway.stream_chat, "max_tokens"
        ):
            call_kwargs["max_tokens"] = merged_max
        async for chunk in self._gateway.stream_chat(**call_kwargs):
            yield chunk

    async def chat_with_tools(
        self,
        messages: list[dict],
        tools: list[dict] | None = None,
        tool_choice: str = "auto",
        model: str | None = None,
        temperature: float | None = None,
        max_tokens: int | None = None,
        **kwargs: Any,
    ) -> Any:
        call_kwargs: dict[str, Any] = {
            "messages": messages,
            "tools": tools,
            "tool_choice": tool_choice,
            "model": self._merge_model(model),
            "temperature": self._merge_temperature(temperature),
            **kwargs,
        }
        merged_max = self._merge_max_tokens(max_tokens)
        if merged_max is not None and _callable_accepts_kwarg(
            self._gateway.chat_with_tools, "max_tokens"
        ):
            call_kwargs["max_tokens"] = merged_max
        return await self._gateway.chat_with_tools(**call_kwargs)

    def __getattr__(self, name: str) -> Any:
        return getattr(self._gateway, name)


def _parse_fallback_models(raw: Any) -> list[str]:
    if isinstance(raw, str):
        items = raw.split(",")
    elif isinstance(raw, (list, tuple)):
        items = [str(item) for item in raw]
    else:
        return []
    return [
        m.strip()
        for m in items
        if m.strip() and not m.strip().lower().startswith("ollama/")
    ]


def _parse_max_retries(raw: Any, default: int = 3) -> int:
    if raw is None or raw == "":
        return default
    try:
        val = int(raw)
        return val if val > 0 else default
    except (TypeError, ValueError):
        return default


def _build_gateway_for_resolved(
    provider_id: str | None = None,
    model: str | None = None,
    *,
    include_fallbacks: bool = True,
) -> LLMGateway:
    cfg = resolve_capability("llm", provider_id=provider_id, model=model)
    b_cfg = cfg.binding_config if isinstance(cfg.binding_config, dict) else {}
    protocol = normalize_llm_protocol(cfg.llm_protocol)
    api_base = cfg.api_base or DEFAULT_LLM_API_BASE
    default_model = cfg.model or DEFAULT_LLM_MODEL
    fallback_models = (
        _parse_fallback_models(b_cfg.get("fallback_models"))
        if include_fallbacks
        else []
    )
    max_retries = _parse_max_retries(b_cfg.get("max_retries"), default=3)
    return LLMGateway({
        "protocol": protocol,
        "provider_id": cfg.provider_id,
        "provider_name": cfg.provider_name,
        "providers": [
            {
                "protocol": protocol,
                "provider_id": cfg.provider_id,
                "provider_name": cfg.provider_name,
                "api_key": cfg.api_key,
                "api_base": api_base,
                "custom_headers": cfg.custom_headers,
            }
        ],
        "default_model": default_model,
        "fallback_models": fallback_models,
        "max_retries": max_retries,
    })


def get_llm_gateway() -> LLMGateway:
    global _gateway
    if _gateway is None:
        _gateway = _build_gateway_for_resolved(include_fallbacks=True)
    return _gateway


def get_llm_gateway_for_provider(
    provider_id: str | None = None,
    model: str | None = None,
) -> LLMGateway:
    """按指定供应商与模型获取/缓存 LLMGateway，支持多 Agent 跨供应商路由。"""
    pid = (provider_id or "").strip()
    mdl = (model or "").strip()
    if pid.lower() == "default":
        pid = ""
    if not pid and not mdl:
        return get_llm_gateway()

    cfg = resolve_capability("llm", provider_id=pid or None, model=mdl or None)
    cache_key = (cfg.provider_id, cfg.model or "")
    gw = _provider_gateways.get(cache_key)
    if gw is None:
        gw = _build_gateway_for_resolved(
            provider_id=cfg.provider_id,
            model=cfg.model or None,
            include_fallbacks=not bool(pid),
        )
        _provider_gateways[cache_key] = gw
    return gw


async def resolve_agent_config(
    agent_key: str,
    db: AsyncSession | None = None,
) -> AgentLLMConfig:
    """读取指定 Agent 的有效 LLM 配置（DB AgentConfig 覆盖内置默认值）。"""
    key = (agent_key or "").strip()
    if key not in AGENT_KEYS:
        raise ValueError(
            f"未知的 Agent key: {agent_key!r}（合法值: {', '.join(AGENT_KEYS)}）"
        )
    default = _DEFAULT_AGENT_MAP[key]

    row = None
    from services.models import AgentConfig

    if db is not None:
        res = await db.execute(select(AgentConfig).where(AgentConfig.name == key))
        row = res.scalar_one_or_none()
    else:
        try:
            from services.database import async_session, is_db_ready

            if is_db_ready():
                async with async_session()() as session:
                    res = await session.execute(
                        select(AgentConfig).where(AgentConfig.name == key)
                    )
                    row = res.scalar_one_or_none()
        except Exception as exc:
            logger.warning("后台读取 AgentConfig(%s) 失败，回退默认配置: %s", key, exc)

    cfg = row.config if (row is not None and isinstance(row.config, dict)) else {}
    provider_id = str(cfg.get("provider_id") or "").strip()
    if provider_id.lower() == "default":
        provider_id = ""
    model = str(cfg.get("model") or "").strip()
    display_name = str(cfg.get("display_name") or "").strip() or default["display_name"]

    raw_temp = cfg.get("temperature")
    temperature = (
        float(raw_temp) if raw_temp is not None else float(default["temperature"])
    )
    raw_max_tokens = cfg.get("max_tokens")
    max_tokens = (
        int(raw_max_tokens) if raw_max_tokens is not None else int(default["max_tokens"])
    )
    enabled = bool(row.enabled) if row is not None else bool(default["enabled"])

    return AgentLLMConfig(
        agent_key=key,
        display_name=display_name,
        provider_id=provider_id,
        model=model,
        temperature=temperature,
        max_tokens=max_tokens,
        enabled=enabled,
    )


async def get_agent_llm(
    agent_key: str,
    db: AsyncSession | None = None,
    *,
    require_enabled: bool = True,
    fallback_gateway: Any | None = None,
) -> AgentScopedLLM:
    """获取绑定了指定 Agent 模型配置的 LLM 代理。

    - require_enabled=True 且 Agent 被停用时抛出 AgentDisabledError。
    - provider_id 为空时复用 fallback_gateway 或全局默认 get_llm_gateway()，
      确保测试中注入的 FakeLLMGateway 100% 生效。
    """
    cfg = await resolve_agent_config(agent_key, db=db)
    if require_enabled and not cfg.enabled:
        raise AgentDisabledError(cfg.agent_key, cfg.display_name)

    if cfg.provider_id:
        base_gw = get_llm_gateway_for_provider(cfg.provider_id, cfg.model or None)
    else:
        base_gw = fallback_gateway if fallback_gateway is not None else get_llm_gateway()

    return AgentScopedLLM(base_gw, cfg)


def reset_llm_gateway():
    global _gateway
    _gateway = None
    _provider_gateways.clear()
