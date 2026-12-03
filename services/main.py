from __future__ import annotations

import logging
import os
import traceback
import uuid
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from sqlalchemy.ext.asyncio import AsyncSession

from core.settings import extract_cli_bind_host, get_settings

# 配置日志
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S",
)
# 降低 SQLAlchemy 引擎日志级别（太多 INFO 日志）
logging.getLogger("sqlalchemy.engine.Engine").setLevel(logging.WARNING)
logger = logging.getLogger(__name__)
from core.exceptions import (
    LLMGatewayError,
    JsonRepairError,
    SkillNotFoundError,
    UnsupportedFormatError,
    GateNotPassedException,
    ProjectNotFoundError,
)
from services.database import init_db, close_db, get_db, is_db_ready
from services.llm_factory import AgentDisabledError
from services.middleware.rbac_middleware import get_current_user, has_permission
from services.models import User
from services.routers import projects, interpret, generate, check, format_doc, skills, llm_config, news, knowledge, rbac, ai_image, auth, agent_runtime, company, assistant, template_filler
from services.routers.admin import admin_router


def _resolve_runtime_bind_host(
    settings,
    argv: list[str] | tuple[str, ...] | None = None,
) -> str:
    """解析当前应用进程实际生效的监听地址（命令行 --host > UVICORN_HOST > BMP_HOST > 127.0.0.1）。"""
    cli_host = extract_cli_bind_host(argv)
    if cli_host:
        return settings.resolve_bind_host(cli_host)
    uvicorn_host = (os.getenv("UVICORN_HOST") or "").strip()
    if uvicorn_host:
        return settings.resolve_bind_host(uvicorn_host)
    return settings.resolve_bind_host(None)


@asynccontextmanager
async def lifespan(app: FastAPI):
    # 把 .env 的非 Settings 键（如 BMP_ADMIN_PASSWORD、BIDMASTER_WEBHOOK_URL 等部署配置）载入进程环境；
    # 已存在的环境变量不覆盖。BMP_ 基础设施字段由 pydantic Settings 自行读取
    from dotenv import load_dotenv

    settings = get_settings()
    load_dotenv(settings.get_env_file_path())

    startup_logger = logging.getLogger(__name__)
    # 启动兜底校验：禁止免登录模式通过 uvicorn --host / UVICORN_HOST / BMP_HOST 对外监听非回环地址
    try:
        runtime_bind_host = _resolve_runtime_bind_host(settings)
        settings.validate_network_exposure(runtime_bind_host)
    except ValueError as exc:
        startup_logger.error("%s", exc)
        raise

    # 启动时确保本地可写持久化数据目录存在
    for data_dir in (
        settings.get_chroma_dir(),
        settings.get_projects_dir(),
        settings.get_uploads_dir(),
        settings.get_exports_dir(),
        settings.get_checkpoints_dir(),
        settings.get_company_assets_dir(),
    ):
        data_dir.mkdir(parents=True, exist_ok=True)

    # 外网认证安全配置自检提示
    if settings.feishu_enabled:
        if not settings.is_auth_required():
            startup_logger.info("当前为免登录单机模式，已配置的飞书登录仅在团队服务端鉴权模式生效")
        elif not settings.is_feishu_configured():
            startup_logger.warning(
                "已设置 BMP_FEISHU_ENABLED=true，但未完整配置 BMP_FEISHU_APP_ID / "
                "BMP_FEISHU_APP_SECRET / 合法的 BMP_FEISHU_REDIRECT_URI，飞书登录暂未启用"
            )

    from services.skill_bootstrap import register_builtin_skills
    register_builtin_skills()
    await init_db()
    # 全新环境自动初始化 RBAC 角色/权限与默认管理员，避免"无法登录也无法建项目"
    if is_db_ready():
        try:
            from services.database import async_session
            from services.routers.rbac import seed_rbac_defaults
            session_factory = async_session()
            async with session_factory() as db:
                await seed_rbac_defaults(db)
        except Exception:
            logging.getLogger(__name__).exception("RBAC 种子数据初始化失败")
        try:
            from services.model_hub import init_model_hub
            await init_model_hub()
        except Exception:
            logging.getLogger(__name__).exception("模型供应商中心初始化失败")
        try:
            await knowledge.cleanup_interrupted_reindex()
        except Exception:
            logging.getLogger(__name__).exception("清理中断的知识库索引重建残留失败")
        try:
            from services.usage_log_writer import get_usage_log_writer

            await get_usage_log_writer().start()
        except Exception:
            logging.getLogger(__name__).exception("用量落库器启动失败")
    news_scheduler = None
    if is_db_ready() and os.getenv("BMP_DISABLE_NEWS_SCHEDULER") != "1":
        try:
            from services.news.scheduler import get_news_scheduler
            news_scheduler = get_news_scheduler()
            news_scheduler.start()
        except Exception:
            logging.getLogger(__name__).exception("招投标定时监控调度器启动失败")
    yield
    if news_scheduler is not None:
        try:
            await news_scheduler.stop()
        except Exception:
            pass
    try:
        from services.usage_log_writer import get_usage_log_writer

        await get_usage_log_writer().stop()
    except Exception:
        logging.getLogger(__name__).exception("停止用量落库器失败")
    try:
        from services.model_hub import reset_model_hub_cache
        reset_model_hub_cache()
    except Exception:
        pass
    await close_db()


app = FastAPI(
    title="BidMaster Pro API",
    description="全流程智能招投标平台",
    version="0.1.0",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    # 认证走 Authorization 头而非 cookie，无需 allow_credentials；
    # 外网同源部署可通过 BMP_CORS_ORIGINS 收缩允许源
    allow_origins=get_settings().get_cors_origins(),
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=[
        "X-Task-Id",
        "X-Generated-Chapters",
        "X-Pdf-Pages",
        "X-Format-Warning",
        "X-Bundle-Files",
        "Content-Disposition",
        "X-Pdf-Bookmarks",
        "X-Pdf-Engine",
        "X-Pdf-Method",
    ],
)


@app.middleware("http")
async def security_headers_middleware(request: Request, call_next):
    response = await call_next(request)
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("X-Frame-Options", "DENY")
    response.headers.setdefault("Referrer-Policy", "strict-origin-when-cross-origin")
    if request.url.path.startswith("/api/auth/"):
        response.headers["Cache-Control"] = "no-store"
        response.headers["Pragma"] = "no-cache"
    return response


@app.exception_handler(AgentDisabledError)
async def agent_disabled_handler(request: Request, exc: AgentDisabledError):
    return JSONResponse(
        status_code=409,
        content={
            "detail": str(exc),
            "code": "AGENT_DISABLED",
            "agent": exc.agent_key,
        },
    )


@app.exception_handler(LLMGatewayError)
async def llm_gateway_error_handler(request: Request, exc: LLMGatewayError):
    status_code = 400 if getattr(exc, "code", None) == "unconfigured" else 502
    return JSONResponse(status_code=status_code, content={"detail": str(exc)})


@app.exception_handler(JsonRepairError)
async def json_repair_error_handler(request: Request, exc: JsonRepairError):
    return JSONResponse(status_code=422, content={"detail": f"JSON修复失败: {str(exc)}"})


@app.exception_handler(SkillNotFoundError)
async def skill_not_found_handler(request: Request, exc: SkillNotFoundError):
    return JSONResponse(status_code=404, content={"detail": str(exc)})


@app.exception_handler(UnsupportedFormatError)
async def unsupported_format_handler(request: Request, exc: UnsupportedFormatError):
    return JSONResponse(status_code=415, content={"detail": str(exc)})


@app.exception_handler(GateNotPassedException)
async def gate_not_passed_handler(request: Request, exc: GateNotPassedException):
    return JSONResponse(status_code=403, content={"detail": str(exc)})


@app.exception_handler(ProjectNotFoundError)
async def project_not_found_handler(request: Request, exc: ProjectNotFoundError):
    return JSONResponse(status_code=404, content={"detail": str(exc)})


@app.exception_handler(Exception)
async def global_exception_handler(request: Request, exc: Exception):
    error_id = uuid.uuid4().hex[:8]
    is_debug = bool(get_settings().debug)
    logger.exception(
        "[HTTP 500] error_id=%s %s %s 未捕获异常",
        error_id,
        request.method,
        request.url.path,
        exc_info=exc,
    )
    return JSONResponse(
        status_code=500,
        content={
            "detail": f"服务器内部错误（参考编号：{error_id}），请稍后重试或联系管理员",
            "error_id": error_id,
            "error": str(exc) if is_debug else None,
            "traceback": traceback.format_exc() if is_debug else None,
        },
    )


app.include_router(auth.router, prefix="/api/auth", tags=["认证"])
app.include_router(projects.router, prefix="/api/projects", tags=["项目管理"])
app.include_router(interpret.router, prefix="/api/interpret", tags=["招标解读"])
app.include_router(generate.router, prefix="/api/generate", tags=["投标生成"])
app.include_router(check.router, prefix="/api/check", tags=["投标检查"])
app.include_router(format_doc.router, prefix="/api/format", tags=["文档输出"])
app.include_router(template_filler.router, prefix="/api/template-filler", tags=["需求书与模板填充"])
app.include_router(skills.router, prefix="/api/skills", tags=["Skill管理"])
app.include_router(llm_config.router, prefix="/api/llm", tags=["LLM配置"])
app.include_router(news.router, prefix="/api/news", tags=["资讯中心"])
app.include_router(knowledge.router, prefix="/api/knowledge", tags=["知识库"])
app.include_router(company.router, prefix="/api/company", tags=["企业档案与证照"])
app.include_router(assistant.router, prefix="/api/assistant", tags=["AI助手"])
app.include_router(rbac.router, prefix="/api/rbac", tags=["权限管理"])
app.include_router(ai_image.router, prefix="/api/ai-image", tags=["AI配图"])
app.include_router(agent_runtime.router, prefix="/api/agent", tags=["多Agent编排"])
app.include_router(admin_router, prefix="/api/admin", tags=["管理中心"])


@app.get("/api/health")
async def health_check():
    db_ready = is_db_ready()
    settings = get_settings()
    # DB 未就绪时报 degraded，编排器/探针可据此摘除实例，而不是拿到 ok
    return {
        "status": "ok" if db_ready else "degraded",
        "app": "BidMaster Pro",
        "version": "0.1.0",
        "db_ready": db_ready,
        "db_type": settings.effective_db_type(),
        "auth_required": settings.is_auth_required(),
    }


@app.get("/api/stats", dependencies=[Depends(get_current_user)])
async def get_stats():
    from core.skill_engine.registry import SkillRegistry
    from services.llm_factory import get_llm_gateway
    registry = SkillRegistry.instance()
    try:
        gateway = get_llm_gateway()
        token_usage = gateway.get_token_summary()
    except Exception:
        token_usage = {}
    return {
        "skills_count": len(registry.list_all()),
        "skills": registry.list_all(),
        "token_usage": token_usage,
        "db_ready": is_db_ready(),
    }


@app.get("/api/tasks")
async def list_tasks(
    project_id: str | None = None,
    task_types: str | None = None,
    projectless_only: bool = False,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """查询活跃及近期终态异步任务（支持按项目/任务类型/无项目过滤）。"""
    from core.task_manager import TaskManager

    tm = TaskManager.instance()
    type_set = {s.strip() for s in (task_types or "").split(",") if s.strip()} or None
    pid = (project_id or "").strip() or None

    if pid:
        from services.middleware.rbac_middleware import load_project_with_access

        await load_project_with_access(db, pid, current_user, access="read")
        active_list = tm.list_tasks(
            project_id=pid,
            task_types=type_set,
            active_only=True,
        )
        terminal_list = tm.list_tasks(
            project_id=pid,
            task_types=type_set,
            terminal_only=True,
            max_age_seconds=1800,
        )
    else:
        can_view_all = await has_permission(db, current_user, "admin.projects.read")
        current_uid = str(getattr(current_user, "id", "") or "")
        owner_filter = None if can_view_all else current_uid

        active_list = tm.list_tasks(
            owner_id=owner_filter,
            include_shared=True,
            task_types=type_set,
            active_only=True,
            projectless_only=projectless_only,
        )
        terminal_list = tm.list_tasks(
            owner_id=owner_filter,
            include_shared=True,
            task_types=type_set,
            terminal_only=True,
            projectless_only=projectless_only,
            max_age_seconds=1800,
        )
        if projectless_only and can_view_all:
            active_list = [t for t in active_list if t.owner_id in (None, current_uid)]
            terminal_list = [t for t in terminal_list if t.owner_id in (None, current_uid)]

    latest_terminal = terminal_list[0] if terminal_list else None
    latest_by_type_dict: dict[str, dict] = {}
    for t in terminal_list:
        if t.task_type not in latest_by_type_dict:
            latest_by_type_dict[t.task_type] = t.to_summary_dict()

    return {
        "active_tasks": [t.to_dict() for t in active_list],
        "active_task": active_list[0].to_dict() if active_list else None,
        "latest_task": latest_terminal.to_summary_dict() if latest_terminal else None,
        "latest_by_type": latest_by_type_dict,
    }


@app.get("/api/tasks/{task_id}")
async def get_task_status(
    task_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """统一任务查询端点（TaskManager 全局，覆盖 parse/interpret/outline 等全部任务）。

    /api/interpret/task/{id} 与 /api/generate/task/{id} 为兼容保留。
    """
    from core.task_manager import TaskManager, ensure_task_access

    task = TaskManager.instance().get_task(task_id)
    if not task:
        raise HTTPException(status_code=404, detail="任务不存在")
    await ensure_task_access(task, db, current_user, access="read")
    return task.to_dict()


@app.post("/api/tasks/{task_id}/cancel")
async def cancel_task(
    task_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """取消任务（协作者通过 cancel_event 感知并提前退出）。"""
    from core.task_manager import TaskManager, ensure_task_access

    tm = TaskManager.instance()
    task = tm.get_task(task_id)
    if not task:
        raise HTTPException(status_code=404, detail="任务不存在")
    await ensure_task_access(task, db, current_user, access="write")
    ok = tm.cancel_task(task_id)
    return {"task_id": task_id, "cancelled": ok, "status": task.status.value}


def _resolve_web_dist_dir() -> Path | None:
    """解析 Web 前端静态产物目录（用于服务端同源托管 Web 端）。"""
    candidates: list[Path] = []
    env_dir = (os.getenv("BMP_WEB_DIST_DIR") or "").strip()
    if env_dir:
        candidates.append(Path(env_dir).expanduser())
    else:
        bundle_root = get_settings().get_bundle_root()
        candidates.append(bundle_root / "web_dist")
        candidates.append(bundle_root / "packages" / "desktop" / "dist")
    for candidate in candidates:
        resolved = candidate.resolve()
        if (resolved / "index.html").is_file():
            return resolved
    return None


@app.get("/", include_in_schema=False)
@app.get("/{full_path:path}", include_in_schema=False)
async def serve_web_app(full_path: str = ""):
    """同源托管 Web 端静态资源；/api/* 路径永不回退到前端页面。"""
    normalized = full_path.lstrip("/")
    if normalized == "api" or normalized.startswith("api/"):
        raise HTTPException(status_code=404, detail="Not Found")

    web_dist = _resolve_web_dist_dir()
    if web_dist is None:
        raise HTTPException(status_code=404, detail="Not Found")

    if normalized:
        candidate = (web_dist / normalized).resolve()
        if candidate.is_relative_to(web_dist) and candidate.is_file():
            return FileResponse(candidate)

    return FileResponse(web_dist / "index.html")
