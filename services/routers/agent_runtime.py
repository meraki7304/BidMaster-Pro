from __future__ import annotations

import dataclasses
import uuid
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from core.agent_framework.types import AgentContext
from core.agent_framework.supervisor import SupervisorAgent
from core.agent_framework.pool import AgentPool
from core.agent_framework.message_bus import MessageBus
from core.agent_framework.checkpoint import CheckpointManager
from core.agent_framework.tool import ToolRegistry
from core.llm_gateway.gateway import LLMGateway
from services.agents.agent_bootstrap import (
    create_agent_registry,
    register_all_tools,
)
from services.database import get_db
from services.llm_factory import get_llm_gateway, get_llm_gateway_for_provider
from services.middleware.rbac_middleware import get_current_user, load_project_with_access
from services.models import User


# 前缀统一由 main.py 的 include_router(prefix="/api/agent") 提供；
# 此处再挂 prefix 会得到 /api/agent/agent/... 双前缀
router = APIRouter(tags=["agent"], dependencies=[Depends(get_current_user)])


class RunPipelineRequest(BaseModel):
    project_id: str
    pipeline_type: str = "bid_generation"
    params: dict[str, Any] = {}


class RunStepRequest(BaseModel):
    project_id: str
    agent_name: str
    task: str
    params: dict[str, Any] = {}


def _create_context(project_id: str, db: AsyncSession, llm: LLMGateway) -> AgentContext:
    """创建 AgentContext——每次请求都是新的"""
    return AgentContext(
        agent_id=str(uuid.uuid4()),
        agent_name="supervisor",
        project_id=project_id,
        db=db,
        llm=llm,
        parameters={},
    )


def _setup_tool_registry(ctx: AgentContext):
    """初始化工具注册表（Skill工具 + DB查询工具 + Agent通信工具）"""
    registry = ToolRegistry()
    register_all_tools(registry)
    ctx.tool_registry = registry


# agent_configs 表的配置名 → Agent 类名的映射（llm_config.py 的 DEFAULT_AGENTS 用短名）
_AGENT_CONFIG_NAME_MAP = {
    "tender_interpret_agent": "interpret",
    "outline_agent": "outline",
    "content_agent": "content",
    "compliance_check_agent": "check",
    "format_agent": "format",
    "export_agent": "export",
}


async def _apply_agent_model_overrides(agents: list, db: AsyncSession):
    """把 agent_configs 表的按 Agent 供应商/模型配置应用到实例。

    支持按 Agent 绑定独立的 LLM 供应商（provider_id）与模型（model）；
    未指定 provider_id 时继续沿用全局默认 LLMGateway。
    """
    from services.models import AgentConfig

    result = await db.execute(select(AgentConfig))
    rows = {a.name: a for a in result.scalars().all()}
    for agent in agents:
        cfg_name = _AGENT_CONFIG_NAME_MAP.get(agent.name)
        row = rows.get(cfg_name) if cfg_name else None
        if not row or not row.enabled:
            continue
        cfg = row.config or {}
        provider_id = (cfg.get("provider_id") or "").strip()
        model = (cfg.get("model") or "").strip()
        if provider_id:
            agent_llm = get_llm_gateway_for_provider(
                provider_id=provider_id,
                model=model or None,
            )
            agent.ctx = dataclasses.replace(agent.ctx, llm=agent_llm)
        if model:
            agent.default_model = model
        elif provider_id:
            agent.default_model = None
        if cfg.get("temperature") is not None:
            agent.default_temperature = float(cfg["temperature"])


@router.post("/run")
async def run_pipeline(
    req: RunPipelineRequest,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """启动完整的多Agent流程"""
    try:
        await load_project_with_access(db, req.project_id, current_user)
        llm = get_llm_gateway()  # 走 llm_factory 读取 .env/平台设置中的模型配置
        ctx = _create_context(req.project_id, db, llm)

        # 初始化注册表和工具
        agent_registry = create_agent_registry()
        _setup_tool_registry(ctx)

        # 初始化组件
        pool = AgentPool(agent_registry)
        bus = MessageBus()
        checkpoint = CheckpointManager()
        supervisor = SupervisorAgent(ctx)

        # 设置 context
        ctx.agent_pool = pool
        ctx.message_bus = bus
        ctx.checkpoint = checkpoint

        # 创建并注册 Agent 实例到 bus
        agent_names = [
            "tender_interpret_agent", "outline_agent", "content_agent",
            "compliance_check_agent", "format_agent", "export_agent",
        ]
        created_agents = []
        for name in agent_names:
            agent = pool.get_or_create(name, req.project_id, ctx)
            bus.register_agent(name, agent)
            created_agents.append(agent)
        await _apply_agent_model_overrides(created_agents, db)

        # 执行流程
        result = await supervisor.run(
            task=f"执行{req.pipeline_type}流程，项目ID: {req.project_id}",
            project_id=req.project_id,
            pipeline_type=req.pipeline_type,
        )

        if not result.success:
            return {
                "success": False,
                "message": result.error or "流程执行失败",
                "data": result.data,
            }

        return {
            "success": True,
            "message": "流程执行完成",
            "data": result.data,
        }

    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/run_step")
async def run_step(
    req: RunStepRequest,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """执行单个Agent步骤"""
    try:
        await load_project_with_access(db, req.project_id, current_user)
        llm = get_llm_gateway()  # 走 llm_factory 读取 .env/平台设置中的模型配置
        ctx = _create_context(req.project_id, db, llm)
        agent_registry = create_agent_registry()
        _setup_tool_registry(ctx)
        pool = AgentPool(agent_registry)
        ctx.agent_pool = pool

        agent = pool.get_or_create(req.agent_name, req.project_id, ctx)
        await _apply_agent_model_overrides([agent], db)
        result = await agent.run(req.task, project_id=req.project_id, **req.params)

        return {
            "success": result.success,
            "message": result.error or "ok",
            "data": result.data,
        }

    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@router.get("/status/{project_id}")
async def get_agent_status(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """查询Agent执行状态"""
    try:
        await load_project_with_access(db, project_id, current_user)
        checkpoint = CheckpointManager()
        data = await checkpoint.load_latest(project_id)
        if data is None:
            return {"success": True, "status": "not_started", "data": None}
        return {
            "success": True,
            "status": data.get("status", "unknown"),
            "completed_steps": data.get("completed_steps", []),
            "current_step": data.get("current_step", ""),
            "errors": data.get("errors", []),
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/resume/{project_id}")
async def resume_pipeline(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """从检查点恢复执行"""
    try:
        await load_project_with_access(db, project_id, current_user)
        llm = get_llm_gateway()  # 走 llm_factory 读取 .env/平台设置中的模型配置
        ctx = _create_context(project_id, db, llm)
        agent_registry = create_agent_registry()
        _setup_tool_registry(ctx)
        pool = AgentPool(agent_registry)
        bus = MessageBus()
        checkpoint = CheckpointManager()
        supervisor = SupervisorAgent(ctx)

        ctx.agent_pool = pool
        ctx.message_bus = bus
        ctx.checkpoint = checkpoint

        # 创建并注册 Agent 实例到 MessageBus（恢复流程同样需要）
        agent_names = [
            "tender_interpret_agent", "outline_agent", "content_agent",
            "compliance_check_agent", "format_agent", "export_agent",
        ]
        created_agents = []
        for name in agent_names:
            agent = pool.get_or_create(name, project_id, ctx)
            bus.register_agent(name, agent)
            created_agents.append(agent)
        await _apply_agent_model_overrides(created_agents, db)

        result = await checkpoint.resume_from_checkpoint(
            project_id,
            lambda pid, cp: supervisor.run(
                task=f"恢复{cp.get('pipeline_type', 'bid_generation')}流程",
                project_id=pid,
                pipeline_type=cp.get("pipeline_type", "bid_generation"),
            ),
        )

        return {"success": result.success, "message": result.error or "ok", "data": result.data}

    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))