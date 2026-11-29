"""Skill → ToolDef 适配器。

将现有的 Skill 类包装为 Agent 可调用的 ToolDef。
关键设计：Skill 需要 ctx.project_id / ctx.db / ctx.llm，
但 LLM Function Calling 不会传递这些参数。
因此使用 ctx_provider 模式从 AgentContext 注入上下文，
并支持可选的 persist 异步钩子将 Skill 成功产物自动落库。
"""

from __future__ import annotations

import logging
from typing import Any, Awaitable, Callable

from core.agent_framework.types import CURRENT_AGENT_CTX, AgentContext, ToolDef
from core.skill_engine.base import Skill, SkillContext

logger = logging.getLogger(__name__)

PersistHook = Callable[[AgentContext, dict[str, Any], Any], Awaitable[None]]


def wrap_skill_for_agent(
    skill_class: type[Skill],
    tool_name: str,
    description: str,
    param_schema: dict[str, Any],
    *,
    persist: PersistHook | None = None,
) -> ToolDef:
    """将 Skill 类包装为 Agent 可调用的 ToolDef。

    Args:
        skill_class: Skill 类（不是实例）
        tool_name: 工具名称（对应 Function Calling 的 function.name）
        description: LLM 侧工具描述
        param_schema: OpenAI Function Calling 参数 schema
        persist: 可选异步落库钩子 async def(ctx, params, data) -> None
    """

    async def handler(**kwargs):
        """工具执行入口——由 ToolRegistry.execute() 调用。

        kwargs 是 LLM 传入的参数（如 tender_text/bid_text 等）。
        project_id/db/llm 从 CURRENT_AGENT_CTX 或 handler._agent_ctx 注入。
        """
        ctx: AgentContext | None = CURRENT_AGENT_CTX.get() or getattr(handler, "_agent_ctx", None)
        if ctx is None:
            return {"error": "Agent上下文未初始化，请通过 ctx_provider 注入"}

        llm_params = dict(kwargs)

        skill_ctx = SkillContext(
            project_id=ctx.project_id,
            db=ctx.db,
            llm=ctx.llm,
            parameters=llm_params,
        )

        skill = skill_class()
        result = await skill.safe_execute(skill_ctx)
        if result.success:
            if persist is not None and ctx.db is not None and ctx.project_id:
                try:
                    await persist(ctx, llm_params, result.data)
                except Exception as exc:
                    logger.warning("Agent 工具 %s 自动落库失败: %s", tool_name, exc)
            return result.data
        return {"error": result.error, "warnings": result.warnings}

    def ctx_provider(ctx: AgentContext):
        """Agent 创建时将 AgentContext 注入 handler"""
        handler._agent_ctx = ctx

    return ToolDef(
        name=tool_name,
        description=description,
        parameters=param_schema,
        handler=handler,
        ctx_provider=ctx_provider,
    )
