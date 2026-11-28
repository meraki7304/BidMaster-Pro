from __future__ import annotations

from core.llm_gateway.gateway import LLMGateway
from core.settings import get_settings

_gateway: LLMGateway | None = None


def get_llm_gateway() -> LLMGateway:
    global _gateway
    if _gateway is None:
        settings = get_settings()
        protocol = settings.llm_protocol
        _gateway = LLMGateway({
            "protocol": protocol,
            "providers": [
                {
                    "protocol": protocol,
                    "api_key": settings.llm_api_key,
                    "api_base": settings.llm_api_base,
                }
            ],
            "default_model": settings.llm_default_model,
            "fallback_models": [m.strip() for m in settings.llm_fallback_modes.split(",") if m.strip()],
            "max_retries": settings.llm_max_retries,
        })
    return _gateway


def reset_llm_gateway():
    global _gateway
    _gateway = None
    # 同步重建 settings：配置写入 .env 后需重新读取，新的 gateway 才能拿到新值
    from core.settings import reset_settings

    reset_settings()
