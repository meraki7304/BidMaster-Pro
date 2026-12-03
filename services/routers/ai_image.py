from __future__ import annotations

import asyncio
import logging
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from core.skill_engine.base import SkillContext
from core.task_manager import TaskManager
from services.database import get_db
from services.generate.skills.ai_image_skill import AiImageSkill
from services.llm_factory import get_llm_gateway
from services.middleware.rbac_middleware import (
    get_current_user,
    load_project_with_access,
    require_permission,
)
from services.models import Chapter, User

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
    "openai_image": "OpenAI 兼容 /images/generations 接口",
}


class ImageGenerateRequest(BaseModel):
    prompt: str = ""
    provider: str | None = None
    provider_id: str | None = None
    model: str | None = None
    image_size: str = "landscape_16_9"
    remove_watermark: bool | None = None
    volcengine_api_key: str | None = None
    project_id: str | None = None
    chapter_id: str | None = None
    previous_prompt: str | None = None
    refinement_instruction: str | None = None


class ProviderConfig(BaseModel):
    volcengine_api_key: str | None = None
    provider: str | None = None
    api_key: str | None = None


def _is_snapshot_configured(snap: Any) -> bool:
    explicit = getattr(snap, "configured", None)
    if isinstance(explicit, bool):
        return explicit
    api_key = str(getattr(snap, "api_key", "") or "").strip()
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


async def _do_generate_image_task(
    task,
    parameters: dict[str, Any],
    *,
    pid: str = "",
    cid: str = "",
    bind_chapter: bool = False,
) -> dict[str, Any]:
    """后台异步执行单章 AI 配图生成：分阶段回写进度、支持即时取消与自动落盘绑定章节。"""
    if task is not None and task.cancel_event.is_set():
        raise asyncio.CancelledError("AI 配图任务已取消")

    if task is not None:
        task.progress = 0.08
        task.progress_message = "正在初始化 AI 配图任务..."

    async def _on_image_progress(prog: float, msg: str) -> None:
        if task is not None and task.cancel_event.is_set():
            raise asyncio.CancelledError("AI 配图任务已取消")
        if task is not None:
            task.progress = min(0.96, max(0.08, round(float(prog), 4)))
            if msg:
                task.progress_message = str(msg)

    exec_params = dict(parameters)
    exec_params["progress_callback"] = _on_image_progress
    if task is not None:
        exec_params["cancel_event"] = task.cancel_event

    skill = AiImageSkill()
    gateway = get_llm_gateway()
    ctx = SkillContext(
        project_id=pid,
        db=None,
        llm=gateway,
        parameters=exec_params,
    )

    result = await skill.safe_execute(ctx)
    if task is not None and task.cancel_event.is_set():
        raise asyncio.CancelledError("AI 配图任务已取消")

    if not result.success:
        err_msg = str(result.error or "AI 配图生成失败").strip()
        if task is not None:
            task.progress_message = f"AI 配图失败：{err_msg}"
        return {"success": False, "error": err_msg}

    saved_illustration = False
    if bind_chapter and pid and cid and isinstance(result.data, dict):
        if task is not None:
            task.progress = 0.96
            task.progress_message = "正在保存高清配图并绑定到当前章节..."
        try:
            from services.routers.generate import _save_illustration_data

            effective_prompt_fallback = AiImageSkill.compose_iterated_prompt(
                str(parameters.get("prompt") or ""),
                str(parameters.get("previous_prompt") or ""),
                str(parameters.get("refinement_instruction") or ""),
            )
            saved_prompt = str(
                result.data.get("user_prompt")
                or result.data.get("prompt")
                or effective_prompt_fallback
            ).strip()
            saved_path = await _save_illustration_data(
                pid, cid, result.data, prompt=saved_prompt
            )
            saved_illustration = saved_path is not None
        except Exception as exc:
            logger.warning(f"[AI配图] 异步任务自动绑定章节配图失败(project={pid}, chapter={cid}): {exc}")

    if task is not None and task.cancel_event.is_set():
        raise asyncio.CancelledError("AI 配图任务已取消")

    if task is not None:
        task.progress = 1.0
        task.progress_message = (
            "AI 配图生成完成并已自动绑定到当前章节"
            if saved_illustration
            else "AI 配图生成完成"
        )

    return {
        "success": True,
        "data": result.data,
        "saved_illustration": saved_illustration,
    }


@router.post("/generate")
async def generate_image(
    req: ImageGenerateRequest,
    async_mode: bool = Query(False, description="是否以异步后台任务执行 AI 配图生成"),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    pid = (req.project_id or "").strip()
    cid = (req.chapter_id or "").strip()
    bind_chapter = False
    if pid:
        await load_project_with_access(db, pid, current_user)
        if cid:
            ch = (
                await db.execute(
                    select(Chapter.id).where(Chapter.id == cid, Chapter.project_id == pid)
                )
            ).scalar_one_or_none()
            if ch is None:
                raise HTTPException(status_code=404, detail="章节不存在")
            bind_chapter = True

    selected_provider = req.provider_id if req.provider_id not in (None, "") else req.provider
    normalized_provider = (
        "" if selected_provider in (None, "", "default") else str(selected_provider).strip()
    )

    previous_prompt = str(req.previous_prompt or "").strip()
    refinement_instruction = str(req.refinement_instruction or "").strip()
    effective_prompt = AiImageSkill.compose_iterated_prompt(
        req.prompt,
        previous_prompt,
        refinement_instruction,
    )
    if not effective_prompt:
        raise HTTPException(status_code=400, detail="缺少图片描述prompt")

    parameters: dict[str, Any] = {
        "prompt": req.prompt,
        "provider_id": normalized_provider,
        "provider": normalized_provider,
        "image_size": req.image_size,
    }
    if previous_prompt:
        parameters["previous_prompt"] = previous_prompt
    if refinement_instruction:
        parameters["refinement_instruction"] = refinement_instruction
    if req.remove_watermark is not None:
        parameters["remove_watermark"] = req.remove_watermark
    if req.model and req.model.strip():
        parameters["model"] = req.model.strip()
    if req.volcengine_api_key:
        parameters["volcengine_api_key"] = req.volcengine_api_key

    if async_mode:
        tm = TaskManager.instance()
        prompt_preview = effective_prompt[:80]
        if pid:
            active_list = tm.list_tasks(
                project_id=pid,
                task_types={"chapter_image_gen"},
                active_only=True,
            )
            running = next(
                (
                    t
                    for t in active_list
                    if (cid and str(t.meta.get("chapter_id") or "") == cid)
                    or (not cid and str(t.meta.get("prompt") or "") == prompt_preview)
                ),
                None,
            )
        else:
            active_list = tm.list_tasks(
                owner_id=str(current_user.id),
                task_types={"chapter_image_gen"},
                active_only=True,
                projectless_only=True,
            )
            running = next(
                (t for t in active_list if str(t.meta.get("prompt") or "") == prompt_preview),
                None,
            )
        if running is not None:
            return {
                "task_id": running.task_id,
                "task_type": "chapter_image_gen",
                "status": running.status.value,
                "already_running": True,
            }

        task = await tm.submit(
            "chapter_image_gen",
            _do_generate_image_task,
            parameters,
            pid=pid,
            cid=cid,
            bind_chapter=bind_chapter,
            pass_task=True,
            timeout=180,
            owner_id=str(current_user.id),
            project_id=pid or None,
            meta={
                "chapter_id": cid,
                "prompt": prompt_preview,
                "effective_prompt": effective_prompt[:240],
                "refinement_instruction": refinement_instruction[:120],
            },
        )
        return {
            "task_id": task.task_id,
            "task_type": "chapter_image_gen",
            "status": task.status.value,
            "already_running": False,
        }

    # 释放短读事务后再执行外部生图调用，避免跨 HTTP/生图耗时持锁
    if pid:
        await db.rollback()

    skill = AiImageSkill()
    gateway = get_llm_gateway()

    ctx = SkillContext(
        project_id=pid,
        db=None,
        llm=gateway,
        parameters=parameters,
    )

    result = await skill.safe_execute(ctx)

    if not result.success:
        err_msg = str(result.error or "AI 配图生成失败")
        low = err_msg.lower()
        is_client_or_config = any(
            kw in low
            for kw in (
                "未配置",
                "尚未配置",
                "请先",
                "不能为空",
                "不支持",
                "无效",
                "缺少",
                "api key",
                "未设置",
            )
        )
        raise HTTPException(status_code=400 if is_client_or_config else 502, detail=err_msg)

    resp: dict[str, Any] = {"success": True, "data": result.data}
    if bind_chapter and isinstance(result.data, dict):
        try:
            from services.routers.generate import _save_illustration_data

            effective_prompt_fallback = AiImageSkill.compose_iterated_prompt(
                str(parameters.get("prompt") or ""),
                str(parameters.get("previous_prompt") or ""),
                str(parameters.get("refinement_instruction") or ""),
            )
            saved_prompt = str(
                result.data.get("user_prompt")
                or result.data.get("prompt")
                or effective_prompt_fallback
            ).strip()
            saved_path = await _save_illustration_data(
                pid, cid, result.data, prompt=saved_prompt
            )
            if saved_path is not None:
                resp["saved_illustration"] = True
        except Exception as exc:
            logger.warning(f"[AI配图] 自动绑定章节配图失败(project={pid}, chapter={cid}): {exc}")

    return resp


@router.get("/providers")
async def list_providers():
    if model_hub is None:
        return {
            "providers": [],
            "active_binding": {
                "provider_id": "",
                "provider_name": "",
                "model": "",
                "image_protocol": "",
                "configured": False,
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


@router.put("/config", dependencies=[Depends(require_permission("settings.llm"))])
async def save_provider_config(config: ProviderConfig):
    volcengine_val = config.volcengine_api_key
    other_provider_key: tuple[str, str] | None = None

    if config.provider == "volcengine" and config.api_key is not None:
        volcengine_val = config.api_key
    elif config.provider and config.api_key is not None:
        other_provider_key = (config.provider.strip(), config.api_key)

    if model_hub is not None:
        sync_targets: list[tuple[str, str]] = []
        if volcengine_val is not None:
            sync_targets.append(("volcengine", volcengine_val))
        if other_provider_key is not None:
            sync_targets.append(other_provider_key)

        for provider_id, api_key in sync_targets:
            await model_hub.upsert_provider_api_key(provider_id, api_key)

    volc_snap = model_hub.get_provider_snapshot("volcengine") if model_hub is not None else None

    return {
        "success": True,
        "message": "API配置已保存",
        "volcengine_configured": bool(volc_snap and (volc_snap.api_key or "").strip()),
    }
