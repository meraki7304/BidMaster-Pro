from __future__ import annotations

import dataclasses
import logging
import uuid
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from core.agent_framework.checkpoint import CheckpointManager
from core.agent_framework.message_bus import MessageBus
from core.agent_framework.pool import AgentPool
from core.agent_framework.supervisor import SupervisorAgent
from core.agent_framework.tool import ToolRegistry
from core.agent_framework.types import AgentContext
from core.llm_gateway.gateway import LLMGateway
from core.task_manager import AsyncTask, TaskManager, ensure_task_access
from services.agents.agent_bootstrap import (
    create_agent_registry,
    register_all_tools,
    sync_agent_skill_tools,
)
from services.database import async_session, get_db
from services.llm_factory import (
    AgentDisabledError,
    CUSTOM_INSTRUCTIONS_HEADER,
    DEFAULT_AGENT_SPECS,
    get_llm_gateway,
    get_llm_gateway_for_provider,
    resolve_effective_agent_skills,
)
from services.middleware.rbac_middleware import get_current_user, load_project_with_access
from services.models import User

logger = logging.getLogger(__name__)

# 前缀统一由 main.py 的 include_router(prefix="/api/agent") 提供；
# 此处再挂 prefix 会得到 /api/agent/agent/... 双前缀
router = APIRouter(tags=["agent"], dependencies=[Depends(get_current_user)])

# 记录 task_id -> project_id 以便 GET /task/{task_id} 做项目归属校验
_AGENT_TASK_PROJECTS: dict[str, str] = {}

_AGENT_PIPELINE_TASK_TYPES: set[str] = {
    "agent_pipeline",
    "agent_pipeline_resume",
    "agent_run",
    "agent_resume",
}

_DEFAULT_SPECS_MAP: dict[str, dict[str, Any]] = {
    item["name"]: item for item in DEFAULT_AGENT_SPECS
}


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
    "final_check_agent": "final_check",
    "format_agent": "format",
    "export_agent": "export",
}

_ALL_AGENT_NAMES = list(_AGENT_CONFIG_NAME_MAP.keys())


async def _apply_agent_model_overrides(agents: list, db: AsyncSession):
    """把 agent_configs 表的按 Agent 模型/上下文/记忆/提示词/技能/启用状态配置应用到实例。

    - provider_id 非空时切换到独立供应商 LLMGateway；
    - provider_id == "" 时保持 agent.ctx.llm 原对象引用不变（保障全局默认网关与单测注入兼容）；
    - 同步应用 default_model、default_temperature、default_top_p、default_max_tokens、
      context_window、memory_window、default_max_iterations、enable_project_context、
      system_prompt、custom_instructions、enabled、config_key 与 tool_registry 技能授权。
    """
    from services.models import AgentConfig

    result = await db.execute(select(AgentConfig))
    rows = {a.name: a for a in result.scalars().all()}
    for agent in agents:
        cfg_name = _AGENT_CONFIG_NAME_MAP.get(agent.name)
        if not cfg_name:
            continue
        agent.config_key = cfg_name
        default_spec = _DEFAULT_SPECS_MAP.get(cfg_name, {})
        row = rows.get(cfg_name)
        cfg = row.config if (row is not None and isinstance(row.config, dict)) else {}

        agent.enabled = bool(row.enabled) if row is not None else bool(default_spec.get("enabled", True))

        provider_id = str(cfg.get("provider_id") or "").strip()
        if provider_id.lower() == "default":
            provider_id = ""
        model = str(cfg.get("model") or "").strip()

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

        agent.default_top_p = (
            float(cfg["top_p"]) if cfg.get("top_p") is not None else default_spec.get("top_p")
        )

        if cfg.get("max_tokens") is not None:
            agent.default_max_tokens = int(cfg["max_tokens"])
        elif default_spec.get("max_tokens") is not None and agent.default_max_tokens is None:
            agent.default_max_tokens = int(default_spec["max_tokens"])

        agent.context_window = (
            int(cfg["context_window"])
            if cfg.get("context_window") is not None
            else int(default_spec.get("context_window", 0))
        )

        mem_win = (
            int(cfg["memory_window"])
            if cfg.get("memory_window") is not None
            else int(default_spec.get("memory_window", 10))
        )
        if hasattr(agent, "set_memory_window"):
            agent.set_memory_window(mem_win)

        agent.default_max_iterations = (
            int(cfg["max_iterations"])
            if cfg.get("max_iterations") is not None
            else int(
                default_spec.get(
                    "max_iterations",
                    getattr(type(agent), "default_max_iterations", 10),
                )
            )
        )

        agent.enable_project_context = (
            bool(cfg["enable_project_context"])
            if cfg.get("enable_project_context") is not None
            else bool(default_spec.get("enable_project_context", True))
        )

        base_sys_prompt = str(cfg.get("system_prompt") or "").strip() or (
            str(getattr(type(agent), "system_prompt", "") or "")
        )
        ci = str(cfg.get("custom_instructions") or "").strip()
        agent.custom_instructions = ci
        if ci:
            block = f"{CUSTOM_INSTRUCTIONS_HEADER}\n{ci}"
            if block not in base_sys_prompt:
                agent.system_prompt = (
                    f"{base_sys_prompt}\n\n{block}" if base_sys_prompt.strip() else block
                )
            else:
                agent.system_prompt = base_sys_prompt
        else:
            agent.system_prompt = base_sys_prompt

        effective_skills, _, skills_customized = resolve_effective_agent_skills(cfg_name, row)
        if getattr(agent, "ctx", None) is not None and agent.ctx.tool_registry is not None:
            granted_tools = sync_agent_skill_tools(
                agent.ctx.tool_registry,
                agent.name,
                effective_skills,
                skills_customized=skills_customized,
            )
            agent.available_tools = granted_tools


async def _build_runtime_swarm(project_id: str, db: AsyncSession):
    """构建完整的 AgentPool + MessageBus + CheckpointManager + SupervisorAgent 并应用配置。"""
    llm = get_llm_gateway()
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

    created_agents = []
    for name in _ALL_AGENT_NAMES:
        if agent_registry.has(name):
            agent = pool.get_or_create(name, project_id, ctx)
            bus.register_agent(name, agent)
            created_agents.append(agent)
    await _apply_agent_model_overrides(created_agents, db)
    return ctx, pool, bus, checkpoint, supervisor


async def _execute_pipeline_task(
    task: AsyncTask,
    project_id: str,
    pipeline_type: str,
    params: dict[str, Any],
) -> dict[str, Any]:
    task.progress_message = f"正在执行 {pipeline_type} 多Agent流程..."

    def _on_progress(ratio: float, msg: str) -> None:
        task.progress = min(max(float(ratio), 0.0), 0.99)
        task.progress_message = msg

    async with async_session()() as db:
        try:
            _, _, _, _, supervisor = await _build_runtime_swarm(project_id, db)
            result = await supervisor.run(
                task=f"执行{pipeline_type}流程，项目ID: {project_id}",
                project_id=project_id,
                pipeline_type=pipeline_type,
                pause_on_review=bool((params or {}).get("pause_on_review", False)),
                progress_callback=_on_progress,
            )
            await db.commit()
        except Exception:
            await db.rollback()
            raise

    payload = {
        "success": result.success,
        "message": result.error or "流程执行完成",
        "data": result.data,
    }
    if not result.success:
        task.result = payload
        raise RuntimeError(result.error or "流程执行失败")
    task.progress_message = "流程执行完成"
    return payload


async def _resume_pipeline_task(
    task: AsyncTask,
    project_id: str,
    checkpoint_data: dict[str, Any],
) -> dict[str, Any]:
    pipeline_type = checkpoint_data.get("pipeline_type", "bid_generation")
    completed_steps = list(checkpoint_data.get("completed_steps") or [])
    task.progress_message = f"正在恢复 {pipeline_type} 多Agent流程..."

    def _on_progress(ratio: float, msg: str) -> None:
        task.progress = min(max(float(ratio), 0.0), 0.99)
        task.progress_message = msg

    async with async_session()() as db:
        try:
            _, _, _, _, supervisor = await _build_runtime_swarm(project_id, db)
            result = await supervisor.run(
                task=f"恢复{pipeline_type}流程，项目ID: {project_id}",
                project_id=project_id,
                pipeline_type=pipeline_type,
                completed_steps=completed_steps,
                progress_callback=_on_progress,
            )
            await db.commit()
        except Exception:
            await db.rollback()
            raise

    payload = {
        "success": result.success,
        "message": result.error or "流程恢复执行完成",
        "data": result.data,
    }
    if not result.success:
        task.result = payload
        raise RuntimeError(result.error or "恢复执行失败")
    task.progress_message = "流程恢复执行完成"
    return payload


@router.post("/run")
async def run_pipeline(
    req: RunPipelineRequest,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """异步启动完整的多Agent流程，立即返回 task_id（同项目运行中则幂等复用）。"""
    await load_project_with_access(db, req.project_id, current_user)
    tm = TaskManager.instance()
    existing = tm.get_active_task(
        project_id=str(req.project_id),
        task_types=_AGENT_PIPELINE_TASK_TYPES,
    )
    if existing is not None:
        return {
            "task_id": existing.task_id,
            "status": existing.status.value,
            "project_id": req.project_id,
            "pipeline_type": existing.meta.get("pipeline_type", req.pipeline_type),
            "already_running": True,
        }

    task = await tm.submit(
        "agent_pipeline",
        _execute_pipeline_task,
        req.project_id,
        req.pipeline_type,
        req.params,
        pass_task=True,
        owner_id=str(current_user.id),
        project_id=str(req.project_id),
        meta={"pipeline_type": req.pipeline_type},
    )
    _AGENT_TASK_PROJECTS[task.task_id] = req.project_id
    return {
        "task_id": task.task_id,
        "status": "pending",
        "project_id": req.project_id,
        "pipeline_type": req.pipeline_type,
        "already_running": False,
    }


@router.get("/task/{task_id}")
async def get_agent_task(
    task_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """轮询多Agent异步任务进度与结果。"""
    task = TaskManager.instance().get_task(task_id)
    if not task:
        raise HTTPException(status_code=404, detail="任务不存在")
    await ensure_task_access(task, db, current_user)
    pid = _AGENT_TASK_PROJECTS.get(task_id)
    if pid and not task.project_id:
        await load_project_with_access(db, pid, current_user)
    return task.to_dict()


@router.post("/run_step")
async def run_step(
    req: RunStepRequest,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """执行单个Agent步骤（已初始化 MessageBus 并注册各 Agent，支持 ask_*_agent 通信）。"""
    await load_project_with_access(db, req.project_id, current_user)
    try:
        ctx, pool, bus, _, _ = await _build_runtime_swarm(req.project_id, db)
        if not pool._registry.has(req.agent_name):
            raise HTTPException(status_code=404, detail=f"Agent '{req.agent_name}' 未注册")

        agent = pool.get_or_create(req.agent_name, req.project_id, ctx)
        bus.register_agent(req.agent_name, agent)
        result = await agent.run(req.task, project_id=req.project_id, **req.params)

        if result.success:
            await db.commit()
        else:
            await db.rollback()

        return {
            "success": result.success,
            "message": result.error or "ok",
            "data": result.data,
        }
    except (HTTPException, AgentDisabledError):
        await db.rollback()
        raise
    except Exception as e:
        await db.rollback()
        raise HTTPException(status_code=500, detail=str(e))


@router.get("/status/{project_id}")
async def get_agent_status(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """查询Agent执行状态（附带 TaskManager 活跃任务实时信息）"""
    await load_project_with_access(db, project_id, current_user)
    try:
        active_task = TaskManager.instance().get_active_task(
            project_id=str(project_id),
            task_types=_AGENT_PIPELINE_TASK_TYPES,
        )
        active_task_dict = active_task.to_dict() if active_task is not None else None
        checkpoint = CheckpointManager()
        data = await checkpoint.load_latest(project_id)
        if data is None:
            return {
                "success": True,
                "status": active_task.status.value if active_task is not None else "not_started",
                "data": None,
                "active_task": active_task_dict,
            }
        return {
            "success": True,
            "status": data.get("status", "unknown"),
            "completed_steps": data.get("completed_steps", []),
            "current_step": data.get("current_step", ""),
            "errors": data.get("errors", []),
            "step_log": data.get("step_log", []),
            "updated_at": data.get("updated_at"),
            "active_task": active_task_dict,
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/resume/{project_id}")
async def resume_pipeline(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """异步从检查点恢复执行，自动跳过 completed_steps（同项目运行中则幂等复用）。"""
    await load_project_with_access(db, project_id, current_user)
    tm = TaskManager.instance()
    existing = tm.get_active_task(
        project_id=str(project_id),
        task_types=_AGENT_PIPELINE_TASK_TYPES,
    )
    if existing is not None:
        return {
            "task_id": existing.task_id,
            "status": existing.status.value,
            "project_id": project_id,
            "pipeline_type": existing.meta.get("pipeline_type", "bid_generation"),
            "already_running": True,
        }

    checkpoint = CheckpointManager()
    cp = await checkpoint.load_latest(project_id)
    if not cp:
        raise HTTPException(status_code=404, detail="无检查点可恢复")

    pipeline_type = cp.get("pipeline_type", "bid_generation")
    task = await tm.submit(
        "agent_pipeline_resume",
        _resume_pipeline_task,
        project_id,
        cp,
        pass_task=True,
        owner_id=str(current_user.id),
        project_id=str(project_id),
        meta={"pipeline_type": pipeline_type},
    )
    _AGENT_TASK_PROJECTS[task.task_id] = project_id
    return {
        "task_id": task.task_id,
        "status": "pending",
        "project_id": project_id,
        "pipeline_type": pipeline_type,
        "already_running": False,
    }
