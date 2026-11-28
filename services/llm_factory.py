from __future__ import annotations

from core.llm_gateway.gateway import LLMGateway
from core.settings import get_settings
from services.model_hub import resolve_capability

_gateway: LLMGateway | None = None
_provider_gateways: dict[tuple[str, str], LLMGateway] = {}


def _build_gateway_for_resolved(
    provider_id: str | None = None,
    model: str | None = None,
    *,
    include_fallbacks: bool = True,
) -> LLMGateway:
    settings = get_settings()
    cfg = resolve_capability("llm", provider_id=provider_id, model=model)
    protocol = cfg.llm_protocol or settings.llm_protocol
    api_base = cfg.api_base or settings.llm_api_base
    default_model = cfg.model or settings.llm_default_model
    fallback_models = (
        [m.strip() for m in settings.llm_fallback_modes.split(",") if m.strip()]
        if include_fallbacks
        else []
    )
    return LLMGateway({
        "protocol": protocol,
        "providers": [
            {
                "protocol": protocol,
                "api_key": cfg.api_key,
                "api_base": api_base,
            }
        ],
        "default_model": default_model,
        "fallback_models": fallback_models,
        "max_retries": settings.llm_max_retries,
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


def reset_llm_gateway():
    global _gateway
    _gateway = None
    _provider_gateways.clear()
    # 同步重建 settings：配置写入 .env 后需重新读取，新的 gateway 才能拿到新值
    from core.settings import reset_settings

    reset_settings()
