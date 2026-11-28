from __future__ import annotations

import logging
import os
from typing import Any
from urllib.parse import urlparse

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from core.settings import get_settings
from core.skill_engine.base import SkillContext
from services.generate.skills.ai_image_skill import AiImageSkill
from services.llm_factory import get_llm_gateway
from services.middleware.rbac_middleware import get_current_user

try:
    from services import model_hub
except ImportError:  # pragma: no cover - 仅在 model_hub 尚未落地时兜底
    model_hub = None  # type: ignore[assignment]

logger = logging.getLogger(__name__)
router = APIRouter(dependencies=[Depends(get_current_user)])

_PROTOCOL_DESCRIPTIONS: dict[str, str] = {
    "siliconflow_image": "硅基流动文生图（/v1/images/generations）",
    "volcengine_ark": "火山方舟 Ark 图像生成接口",
    "dashscope_image": "阿里百炼通义万相异步文生图",
    "google_imagen": "Google Imagen / Gemini 图像生成",
    "openai_image": "OpenAI 兼容 /images/generations 接口",
    "builtin_free": "内置免费体验配图服务（无需 API Key）",
}


class ImageGenerateRequest(BaseModel):
    prompt: str
    provider: str | None = None
    provider_id: str | None = None
    model: str | None = None
    image_size: str = "landscape_16_9"
    remove_watermark: bool | None = None
    volcengine_api_key: str | None = None
    google_api_key: str | None = None


class ProviderConfig(BaseModel):
    volcengine_api_key: str | None = None
    google_api_key: str | None = None
    provider: str | None = None
    api_key: str | None = None


def _is_local_base(api_base: str) -> bool:
    raw = (api_base or "").strip()
    if not raw:
        return False
    parsed = urlparse(raw if "://" in raw else f"https://{raw}")
    return (parsed.hostname or "").lower() in ("localhost", "127.0.0.1", "::1", "0.0.0.0")


def _is_snapshot_configured(snap: Any) -> bool:
    explicit = getattr(snap, "configured", None)
    if isinstance(explicit, bool):
        return explicit
    pid = str(getattr(snap, "provider_id", "") or "")
    proto = str(getattr(snap, "image_protocol", "") or "")
    api_base = str(getattr(snap, "api_base", "") or "")
    api_key = str(getattr(snap, "api_key", "") or "").strip()
    if pid == "builtin_free" or proto == "builtin_free":
        return True
    if _is_local_base(api_base):
        return True
    return bool(api_key)


def _extract_image_models(snap: Any) -> list[str]:
    result: list[str] = []
    models_attr = getattr(snap, "models", None)
    if isinstance(models_attr, dict):
        img_models = models_attr.get("image")
        if isinstance(img_models, list):
            result = [str(m).strip() for m in img_models if str(m).strip()]
    elif isinstance(models_attr, list):
        result = [str(m).strip() for m in models_attr if str(m).strip()]

    if not result:
        extra = getattr(snap, "extra", None)
        if isinstance(extra, dict):
            extra_models = extra.get("models")
            if isinstance(extra_models, dict) and isinstance(extra_models.get("image"), list):
                result = [str(m).strip() for m in extra_models["image"] if str(m).strip()]
            elif isinstance(extra_models, list):
                result = [str(m).strip() for m in extra_models if str(m).strip()]
            else:
                extra_img = extra.get("image_models")
                if isinstance(extra_img, list):
                    result = [str(m).strip() for m in extra_img if str(m).strip()]

    single_model = str(getattr(snap, "model", "") or "").strip()
    if single_model and single_model not in result:
        result.append(single_model)
    return result


def _extract_description(snap: Any) -> str:
    extra = getattr(snap, "extra", None)
    if isinstance(extra, dict):
        desc = str(extra.get("description") or "").strip()
        if desc:
            return desc
    proto = str(getattr(snap, "image_protocol", "") or "")
    return _PROTOCOL_DESCRIPTIONS.get(proto, "自定义 AI 配图供应商")


@router.post("/generate")
async def generate_image(req: ImageGenerateRequest):
    skill = AiImageSkill()
    gateway = get_llm_gateway()

    selected_provider = req.provider_id if req.provider_id not in (None, "") else req.provider
    normalized_provider = (
        "" if selected_provider in (None, "", "default") else str(selected_provider).strip()
    )

    parameters: dict[str, Any] = {
        "prompt": req.prompt,
        "provider_id": normalized_provider,
        "provider": normalized_provider,
        "image_size": req.image_size,
    }
    if req.remove_watermark is not None:
        parameters["remove_watermark"] = req.remove_watermark
    if req.model and req.model.strip():
        parameters["model"] = req.model.strip()
    if req.volcengine_api_key:
        parameters["volcengine_api_key"] = req.volcengine_api_key
    if req.google_api_key:
        parameters["google_api_key"] = req.google_api_key

    ctx = SkillContext(
        project_id="",
        db=None,
        llm=gateway,
        parameters=parameters,
    )

    result = await skill.safe_execute(ctx)

    if not result.success:
        raise HTTPException(status_code=500, detail=result.error)

    return {"success": True, "data": result.data}


@router.get("/providers")
async def list_providers():
    if model_hub is None:
        return {
            "providers": [
                {
                    "id": "builtin_free",
                    "name": "builtin_free",
                    "display_name": "内置免费配图",
                    "configured": True,
                    "image_protocol": "builtin_free",
                    "models": [],
                    "description": _PROTOCOL_DESCRIPTIONS["builtin_free"],
                }
            ],
            "active_binding": {
                "provider_id": "builtin_free",
                "provider_name": "内置免费配图",
                "model": "",
                "image_protocol": "builtin_free",
                "configured": True,
                "default_size": "landscape_16_9",
                "remove_watermark": True,
            },
        }

    snapshots = model_hub.list_provider_snapshots(capability="image")
    providers = []
    for snap in snapshots:
        pid = str(snap.provider_id)
        display_name = str(snap.provider_name or pid)
        providers.append(
            {
                "id": pid,
                "name": pid,
                "display_name": display_name,
                "configured": _is_snapshot_configured(snap),
                "image_protocol": str(snap.image_protocol or ""),
                "models": _extract_image_models(snap),
                "description": _extract_description(snap),
            }
        )

    active = model_hub.resolve_capability("image")
    binding_cfg = active.binding_config if isinstance(active.binding_config, dict) else {}
    active_binding = {
        "provider_id": str(active.provider_id),
        "provider_name": str(active.provider_name or active.provider_id),
        "model": str(active.model or ""),
        "image_protocol": str(active.image_protocol or ""),
        "configured": _is_snapshot_configured(active),
        "default_size": str(binding_cfg.get("default_size") or "landscape_16_9"),
        "remove_watermark": bool(binding_cfg.get("remove_watermark", True)),
    }

    return {
        "providers": providers,
        "active_binding": active_binding,
    }


@router.put("/config")
async def save_provider_config(config: ProviderConfig):
    env_path = get_settings().get_env_file_path()
    lines: list[str] = []

    if env_path.exists():
        with open(env_path, "r", encoding="utf-8") as f:
            lines = f.readlines()

    volcengine_val = config.volcengine_api_key
    google_val = config.google_api_key
    other_provider_key: tuple[str, str] | None = None

    if config.provider == "volcengine" and config.api_key is not None:
        volcengine_val = config.api_key
    elif config.provider == "google" and config.api_key is not None:
        google_val = config.api_key
    elif config.provider and config.api_key is not None:
        other_provider_key = (config.provider.strip(), config.api_key)

    # 仅更新本次显式提供的密钥，绝不清空另一供应商已有配置
    keys_to_set: dict[str, str] = {}
    if volcengine_val is not None:
        keys_to_set["VOLCENGINE_API_KEY"] = volcengine_val
    if google_val is not None:
        keys_to_set["GOOGLE_API_KEY"] = google_val

    updated_keys: set[str] = set()

    for i, line in enumerate(lines):
        stripped = line.strip()
        for key, value in keys_to_set.items():
            if stripped.startswith(f"{key}="):
                lines[i] = f"{key}={value}\n"
                updated_keys.add(key)
                break

    for key, value in keys_to_set.items():
        if key not in updated_keys:
            lines.append(f"{key}={value}\n")

    if keys_to_set:
        env_path.parent.mkdir(parents=True, exist_ok=True)
        with open(env_path, "w", encoding="utf-8") as f:
            f.writelines(lines)

    if volcengine_val is not None:
        os.environ["VOLCENGINE_API_KEY"] = volcengine_val
    if google_val is not None:
        os.environ["GOOGLE_API_KEY"] = google_val

    if model_hub is not None:
        sync_targets: list[tuple[str, str]] = []
        if volcengine_val is not None:
            sync_targets.append(("volcengine", volcengine_val))
        if google_val is not None:
            sync_targets.append(("google", google_val))
        if other_provider_key is not None:
            sync_targets.append(other_provider_key)

        for provider_id, api_key in sync_targets:
            await model_hub.upsert_provider_api_key(provider_id, api_key)

    volc_snap = model_hub.get_provider_snapshot("volcengine") if model_hub is not None else None
    google_snap = model_hub.get_provider_snapshot("google") if model_hub is not None else None

    return {
        "success": True,
        "message": "API配置已保存",
        "volcengine_configured": bool(os.getenv("VOLCENGINE_API_KEY", "")) or bool(volc_snap and volc_snap.api_key),
        "google_configured": bool(os.getenv("GOOGLE_API_KEY", "")) or bool(google_snap and google_snap.api_key),
    }
