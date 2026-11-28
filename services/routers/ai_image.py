from __future__ import annotations

import os
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from core.settings import get_settings
from core.skill_engine.base import SkillContext
from services.generate.skills.ai_image_skill import AiImageSkill
from services.llm_factory import get_llm_gateway
from services.middleware.rbac_middleware import get_current_user

router = APIRouter(dependencies=[Depends(get_current_user)])


class ImageGenerateRequest(BaseModel):
    prompt: str
    provider: str = "fallback"
    image_size: str = "landscape_16_9"
    volcengine_api_key: str | None = None
    google_api_key: str | None = None


class ProviderConfig(BaseModel):
    volcengine_api_key: str | None = None
    google_api_key: str | None = None
    provider: str | None = None
    api_key: str | None = None


@router.post("/generate")
async def generate_image(req: ImageGenerateRequest):
    skill = AiImageSkill()
    gateway = get_llm_gateway()

    normalized_provider = "fallback" if req.provider in ("default", "", None) else req.provider
    parameters = {
        "prompt": req.prompt,
        "provider": normalized_provider,
        "image_size": req.image_size,
    }

    if req.volcengine_api_key:
        parameters["volcengine_api_key"] = req.volcengine_api_key
    elif req.provider == "volcengine":
        env_key = os.getenv("VOLCENGINE_API_KEY", "")
        if env_key:
            parameters["volcengine_api_key"] = env_key

    if req.google_api_key:
        parameters["google_api_key"] = req.google_api_key
    elif req.provider == "google":
        env_key = os.getenv("GOOGLE_API_KEY", "")
        if env_key:
            parameters["google_api_key"] = env_key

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
    volcengine_key = os.getenv("VOLCENGINE_API_KEY", "")
    google_key = os.getenv("GOOGLE_API_KEY", "")

    providers = [
        {
            "name": "volcengine",
            "display_name": "火山方舟",
            "configured": bool(volcengine_key),
            "description": "火山方舟视觉生成API",
        },
        {
            "name": "google",
            "display_name": "Google AI Studio (Imagen)",
            "configured": bool(google_key),
            "description": "Google Imagen 3.0 图片生成",
        },
        {
            "name": "fallback",
            "display_name": "默认服务",
            "configured": True,
            "description": "Trae text-to-image 免费服务",
        },
    ]

    return {"providers": providers}


@router.put("/config")
async def save_provider_config(config: ProviderConfig):
    env_path = get_settings().get_env_file_path()
    lines: list[str] = []

    if env_path.exists():
        with open(env_path, "r", encoding="utf-8") as f:
            lines = f.readlines()

    volcengine_val = config.volcengine_api_key
    google_val = config.google_api_key
    if config.provider == "volcengine" and config.api_key is not None:
        volcengine_val = config.api_key
    elif config.provider == "google" and config.api_key is not None:
        google_val = config.api_key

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

    return {
        "success": True,
        "message": "API配置已保存",
        "volcengine_configured": bool(os.getenv("VOLCENGINE_API_KEY", "")),
        "google_configured": bool(os.getenv("GOOGLE_API_KEY", "")),
    }
