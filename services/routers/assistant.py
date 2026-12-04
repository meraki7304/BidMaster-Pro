"""BidMaster-Pro 通用与跨阶段项目 AI 助手 REST API。"""
from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from services.assistant_service import (
    AssistantChatRequest,
    AssistantHistoryItem,
    ProjectAssistantChatRequest,
    chat_with_assistant,
    chat_with_project_assistant,
    clear_project_assistant_history,
    get_project_assistant_history,
)
from services.database import get_db
from services.middleware.rbac_middleware import (
    get_current_user,
    load_project_with_access,
)
from services.models import User

__all__ = [
    "router",
    "AssistantChatRequest",
    "AssistantHistoryItem",
    "ProjectAssistantChatRequest",
]

router = APIRouter()


@router.post("/chat")
async def assistant_chat(
    payload: AssistantChatRequest,
    _current_user: User = Depends(get_current_user),
):
    """通用 AI 助手对话接口（纯文本 + 路由上下文，支持离线确定性规则与可选脱敏 LLM 增强）。"""
    try:
        return await chat_with_assistant(
            message=payload.message,
            history=payload.history,
            current_route=payload.current_route,
            current_tab=payload.current_tab,
            use_llm=payload.use_llm,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/project-chat/{project_id}")
async def project_assistant_chat(
    project_id: str,
    payload: ProjectAssistantChatRequest,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """跨阶段项目智能小助手对话接口（招标文件问答 / 大纲对标诊断 / 正文对标诊断 / 合规与导出问答）。"""
    project = await load_project_with_access(db, project_id, current_user)
    try:
        return await chat_with_project_assistant(
            db=db,
            project=project,
            message=payload.message,
            history=payload.history,
            current_route=payload.current_route,
            current_tab=payload.current_tab,
            active_chapter_id=payload.active_chapter_id,
            active_chapter_title=payload.active_chapter_title,
            current_outline=payload.current_outline,
            current_chapter_content=payload.current_chapter_content,
            selected_sub_node_ids=payload.selected_sub_node_ids,
            current_chapter_supplement=payload.current_chapter_supplement,
            save_history=payload.save_history,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@router.get("/project-history/{project_id}")
async def project_assistant_history(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """读取项目当前招标版本下的智能小助手历史问答记录。"""
    project = await load_project_with_access(db, project_id, current_user)
    return await get_project_assistant_history(db, project)


@router.delete("/project-history/{project_id}")
async def delete_project_assistant_history(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """清空项目当前智能小助手历史问答记录。"""
    project = await load_project_with_access(db, project_id, current_user)
    result = await clear_project_assistant_history(db, project)
    await db.commit()
    return result
