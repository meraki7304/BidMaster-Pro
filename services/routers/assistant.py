"""BidMaster-Pro 通用 AI 助手 REST API。"""
from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException

from services.assistant_service import (
    AssistantChatRequest,
    AssistantHistoryItem,
    chat_with_assistant,
)
from services.middleware.rbac_middleware import get_current_user
from services.models import User

__all__ = [
    "router",
    "AssistantChatRequest",
    "AssistantHistoryItem",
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
