from __future__ import annotations

import asyncio
import functools
import json
import logging
from typing import Any

logger = logging.getLogger(__name__)

_mcp_runtime_bootstrapped = False
_mcp_bootstrap_lock: asyncio.Lock | None = None


async def _ensure_mcp_runtime_ready() -> None:
    """独立 MCP 进程首次执行工具前，确保 .env、内置 Skill、数据库与 Model Hub 均已初始化。"""
    global _mcp_runtime_bootstrapped, _mcp_bootstrap_lock
    if _mcp_runtime_bootstrapped:
        from services.database import is_db_ready

        if is_db_ready():
            return
    if _mcp_bootstrap_lock is None:
        _mcp_bootstrap_lock = asyncio.Lock()
    async with _mcp_bootstrap_lock:
        from dotenv import load_dotenv

        from core.settings import get_settings
        from services.database import init_db, is_db_ready
        from services.model_hub import init_model_hub
        from services.skill_bootstrap import register_builtin_skills

        settings = get_settings()
        load_dotenv(settings.get_env_file_path())
        register_builtin_skills()
        if not is_db_ready():
            await init_db()
            await init_model_hub()
        elif not _mcp_runtime_bootstrapped:
            await init_model_hub()
        _mcp_runtime_bootstrapped = True


def _format_mcp_error(exc: Exception) -> str:
    """将后端异常统一转为结构化中文 JSON 错误，避免 MCP 工具直接抛出未处理 traceback。"""
    from fastapi import HTTPException

    from core.exceptions import LLMGatewayError
    from services.check.bid_source import BidSourceError
    from services.llm_factory import AgentDisabledError

    if isinstance(exc, BidSourceError):
        return json.dumps(exc.to_dict(), ensure_ascii=False)
    if isinstance(exc, AgentDisabledError):
        return json.dumps(
            {"error": str(exc), "code": "AGENT_DISABLED", "agent": exc.agent_key},
            ensure_ascii=False,
        )
    if isinstance(exc, LLMGatewayError):
        return json.dumps(
            {"error": str(exc), "code": exc.code or "LLM_ERROR"},
            ensure_ascii=False,
        )
    if isinstance(exc, HTTPException):
        return json.dumps(
            {"error": str(exc.detail or "请求失败"), "status_code": exc.status_code},
            ensure_ascii=False,
        )
    logger.exception("[MCP] 工具调用异常")
    return json.dumps({"error": f"工具执行失败：{exc}"}, ensure_ascii=False)


def _mcp_safe_async_tool(fn):
    @functools.wraps(fn)
    async def _wrapper(*args, **kwargs):
        try:
            await _ensure_mcp_runtime_ready()
            return await fn(*args, **kwargs)
        except Exception as exc:
            return _format_mcp_error(exc)

    return _wrapper

# 兼容 mcp 2.3.0+（MCPServer）与旧版（fastmcp.FastMCP）
FastMCP = None
try:
    from mcp.server.mcpserver import MCPServer as FastMCP
except Exception:
    try:
        from mcp.server.fastmcp import FastMCP
    except Exception:
        FastMCP = None

if FastMCP is not None:
    mcp = FastMCP("BidMaster Pro MCP Server")
else:
    class _MCPStub:
        def tool(self, *args, **kwargs):
            def decorator(func):
                return func
            return decorator

        def resource(self, *args, **kwargs):
            def decorator(func):
                return func
            return decorator

        def run(self, *args, **kwargs):
            logger.warning("MCP server not available: 'mcp' package not installed. Install with: pip install mcp")

    mcp = _MCPStub()


async def _system_admin_user(db):
    """MCP 工具以管理员身份直调只读路由或校验系统存在管理员。"""
    from sqlalchemy import select

    from services.models import User

    result = await db.execute(select(User).where(User.role == "admin").limit(1))
    return result.scalar_one_or_none()


async def _build_mcp_usage_fields(
    db,
    *,
    action: str,
    scene: str = "mcp",
    project_id: str = "",
    http_method: str = "",
) -> dict[str, str]:
    from sqlalchemy import select

    from services.models import Project

    admin = await _system_admin_user(db)
    project_name = ""
    if project_id:
        proj = (
            await db.execute(select(Project).where(Project.id == project_id).limit(1))
        ).scalar_one_or_none()
        if proj:
            project_name = proj.name or ""
    return {
        "user_id": str(admin.id) if admin else "",
        "user_name": (admin.name or "") if admin else "",
        "project_id": str(project_id or ""),
        "project_name": project_name,
        "scene": scene or "mcp",
        "action": action,
        "source": "mcp",
        "http_method": http_method,
    }


async def _load_project_tender_text(db, project_id: str) -> str:
    from sqlalchemy import select

    from services.models import Document

    doc_res = await db.execute(
        select(Document)
        .where(Document.project_id == project_id, Document.type == "tender")
        .order_by(Document.created_at.asc())
    )
    tender_docs = [
        d.parsed_content
        for d in doc_res.scalars().all()
        if d.parsed_content and d.parsed_content.strip()
    ]
    return "\n\n".join(tender_docs)


async def _load_project_check_context(db, project_id: str) -> tuple[str, str, dict[str, Any]]:
    """与 HTTP 路由共用选稿解析逻辑（services.check.bid_source），严禁静默切回章节或忽略外部定稿。"""
    from fastapi import HTTPException
    from sqlalchemy import select

    from services.check.bid_source import resolve_project_bid_source
    from services.models import Project

    project = (
        await db.execute(select(Project).where(Project.id == project_id).limit(1))
    ).scalar_one_or_none()
    if project is None:
        raise HTTPException(status_code=404, detail=f"项目不存在: {project_id}")

    tender_text = await _load_project_tender_text(db, project_id)
    resolved = await resolve_project_bid_source(db, project, persist_auto=True)
    return tender_text, resolved.bid_text, resolved.to_snapshot()


async def _load_project_tender_and_bid(db, project_id: str) -> tuple[str, str]:
    tender_text, bid_text, _ = await _load_project_check_context(db, project_id)
    return tender_text, bid_text


_NO_ADMIN_ERROR = json.dumps({"error": "系统中不存在管理员用户"}, ensure_ascii=False)


@mcp.tool()
@_mcp_safe_async_tool
async def interpret_tender(project_id: str) -> str:
    """直接调用解读 Skill（含 15 维度与 6 大类重点提炼）并通过 persistence 落库，返回真实结构化解读结果。"""
    from core.skill_engine.base import SkillContext
    from services.database import async_session
    from services.interpret.persistence import upsert_analysis
    from services.interpret.skills.key_points_skill import KeyPointsExtractSkill
    from services.interpret.skills.risk_alert_skill import RiskAlertSkill
    from services.interpret.skills.scoring_matrix_skill import (
        ScoringMatrixSkill,
        build_matrix_from_key_points,
    )
    from services.interpret.skills.tender_interpret_skill import TenderInterpretSkill
    from services.llm_factory import get_agent_llm, get_llm_gateway

    from core.usage_context import usage_scope

    async with async_session()() as db:
        mcp_ctx = await _build_mcp_usage_fields(
            db, action="interpret_tender", scene="mcp", project_id=project_id
        )
        with usage_scope(**mcp_ctx):
            tender_text = await _load_project_tender_text(db, project_id)
            if not tender_text.strip():
                return json.dumps({"error": "项目尚未上传或解析招标文件"}, ensure_ascii=False)

            llm = await get_agent_llm("interpret", db, fallback_gateway=get_llm_gateway())

            # 先跑完全部 LLM 阶段，再统一落库并 commit，避免跨 LLM 调用持 SQLite 写锁
            interp_res = await TenderInterpretSkill().safe_execute(
                SkillContext(
                    project_id=project_id,
                    db=db,
                    llm=llm,
                    parameters={"document_text": tender_text},
                )
            )
            if not interp_res.success:
                return json.dumps({"error": interp_res.error or "招标解读失败"}, ensure_ascii=False)

            interp_data = interp_res.data if isinstance(interp_res.data, dict) else {}
            raw_dims = (
                interp_data.get("dimensions")
                if isinstance(interp_data.get("dimensions"), dict)
                else interp_data
            )
            dimensions = {
                k: v for k, v in raw_dims.items() if not str(k).startswith("_")
            }
            sections = interp_data.get("sections") if isinstance(interp_data.get("sections"), list) else None

            kp_res = await KeyPointsExtractSkill().safe_execute(
                SkillContext(
                    project_id=project_id,
                    db=db,
                    llm=llm,
                    parameters={"document_text": tender_text},
                )
            )
            key_points = kp_res.data if (kp_res.success and isinstance(kp_res.data, dict)) else None
            if key_points:
                dimensions["_key_points"] = key_points

            scoring_matrix: dict[str, Any] | None = None
            scoring_res = await ScoringMatrixSkill().safe_execute(
                SkillContext(
                    project_id=project_id,
                    db=db,
                    llm=llm,
                    parameters={"scoring_data": tender_text},
                )
            )
            if scoring_res.success and isinstance(scoring_res.data, dict):
                scoring_matrix = scoring_res.data
            elif key_points:
                scoring_matrix = build_matrix_from_key_points(key_points)

            risk_flags: dict[str, Any] | None = None
            risk_res = await RiskAlertSkill().safe_execute(
                SkillContext(
                    project_id=project_id,
                    db=db,
                    llm=llm,
                    parameters={"tender_text": tender_text},
                )
            )
            if risk_res.success and isinstance(risk_res.data, dict):
                risk_flags = risk_res.data

            analysis = await upsert_analysis(
                db,
                project_id,
                dimensions=dimensions,
                scoring_matrix=scoring_matrix,
                risk_flags=risk_flags,
                sections=sections,
                merge=True,
            )
            await db.commit()

            payload = {
                "success": True,
                "project_id": project_id,
                "dimensions": analysis.dimensions,
                "key_points": (analysis.dimensions or {}).get("_key_points"),
                "scoring_matrix": analysis.scoring_matrix,
                "risk_flags": analysis.risk_flags,
                "sections": analysis.sections,
            }
    return json.dumps(payload, ensure_ascii=False)


@mcp.tool()
@_mcp_safe_async_tool
async def generate_outline(project_id: str, mode: str = "aligned") -> str:
    """直接调用大纲生成 Skill 并通过 persistence 落库，返回真实大纲结构。"""
    from sqlalchemy import select

    from core.skill_engine.base import SkillContext
    from services.database import async_session
    from services.generate.persistence import upsert_outline
    from services.generate.skills.outline_gen_skill import OutlineGenSkill
    from services.llm_factory import get_agent_llm, get_llm_gateway
    from services.models import Analysis

    from core.usage_context import usage_scope

    async with async_session()() as db:
        mcp_ctx = await _build_mcp_usage_fields(
            db, action="generate_outline", scene="mcp", project_id=project_id
        )
        with usage_scope(**mcp_ctx):
            tender_text = await _load_project_tender_text(db, project_id)
            if not tender_text.strip():
                return json.dumps({"error": "项目尚未上传或解析招标文件"}, ensure_ascii=False)

            analysis = (
                await db.execute(select(Analysis).where(Analysis.project_id == project_id))
            ).scalar_one_or_none()
            scoring_matrix = analysis.scoring_matrix if analysis and analysis.scoring_matrix else {}

            params: dict[str, Any] = {
                "document_text": tender_text,
                "mode": mode,
                "scoring_matrix": scoring_matrix,
            }
            if analysis is not None:
                try:
                    from services.check.skills._passage_matcher import extract_analysis_context

                    params["analysis_context"] = extract_analysis_context(analysis)
                except Exception:
                    pass

            llm = await get_agent_llm("outline", db, fallback_gateway=get_llm_gateway())
            res = await OutlineGenSkill().safe_execute(
                SkillContext(project_id=project_id, db=db, llm=llm, parameters=params)
            )
            if not res.success:
                return json.dumps({"error": res.error or "大纲生成失败"}, ensure_ascii=False)

            outline_data = res.data if isinstance(res.data, dict) else {"chapters": []}
            tree_data = (
                outline_data.get("outline")
                if isinstance(outline_data.get("outline"), dict)
                else outline_data
            )
            outline = await upsert_outline(db, project_id, tree_data, mode=mode)
            await db.commit()

            payload = {
                "success": True,
                "project_id": project_id,
                "outline_id": str(outline.id),
                "mode": outline.mode,
                "tree": outline.tree,
                "score_mapping": outline.score_mapping,
            }
    return json.dumps(payload, ensure_ascii=False)


@mcp.tool()
@_mcp_safe_async_tool
async def run_compliance_check(project_id: str) -> str:
    """直接调用合规检查 Skill 并落库（严格使用项目绑定选稿来源，写入选稿快照与评估状态）。"""
    from core.skill_engine.base import SkillContext
    from core.usage_context import usage_scope
    from services.check.evaluation import (
        EVAL_UNEVALUATED,
        RISK_UNRATED,
        infer_entry_evaluation_status,
        make_unevaluated_result,
    )
    from services.check.persistence import save_check_report
    from services.check.skills.compliance_check_skill import ComplianceCheckSkill
    from services.database import async_session
    from services.llm_factory import get_agent_llm, get_llm_gateway

    async with async_session()() as db:
        mcp_ctx = await _build_mcp_usage_fields(
            db, action="run_compliance_check", scene="mcp", project_id=project_id
        )
        with usage_scope(**mcp_ctx):
            tender_text, bid_text, bid_source = await _load_project_check_context(db, project_id)
            if not tender_text.strip() or not bid_text.strip():
                return json.dumps(
                    {"success": False, "error": "招标文件或投标文件正文为空，无法执行合规检查"},
                    ensure_ascii=False,
                )

            llm = await get_agent_llm("check", db, fallback_gateway=get_llm_gateway())
            res = await ComplianceCheckSkill().safe_execute(
                SkillContext(
                    project_id=project_id,
                    db=db,
                    llm=llm,
                    parameters={"tender_text": tender_text, "bid_text": bid_text},
                )
            )
            if not res.success:
                err_msg = str(res.error or "合规检查失败")
                failed_data = make_unevaluated_result(
                    f"合规检查执行失败：{err_msg}",
                    execution_failed=True,
                    error=err_msg,
                    bid_source=bid_source,
                )
                report = await save_check_report(
                    db, project_id, "compliance", failed_data, bid_source=bid_source
                )
                await db.commit()
                return json.dumps(
                    {
                        "success": False,
                        "project_id": project_id,
                        "report_id": str(report.id),
                        "error": err_msg,
                        "bid_source": bid_source,
                        "evaluation_status": EVAL_UNEVALUATED,
                        "risk_level": RISK_UNRATED,
                        "can_release": False,
                        "gate_passed": False,
                        "data": dict(report.results or failed_data),
                    },
                    ensure_ascii=False,
                )

            data = dict(res.data) if isinstance(res.data, dict) else {"result": res.data}
            data["bid_source"] = dict(bid_source)
            report = await save_check_report(
                db, project_id, "compliance", data, bid_source=bid_source
            )
            await db.commit()
            saved_data = dict(report.results or data)

            payload = {
                "success": True,
                "project_id": project_id,
                "report_id": str(report.id),
                "risk_level": report.risk_level,
                "evaluation_status": infer_entry_evaluation_status(saved_data),
                "can_release": bool(saved_data.get("can_release", False)),
                "gate_passed": bool(saved_data.get("gate_passed", False)),
                "bid_source": bid_source,
                "data": saved_data,
            }
    return json.dumps(payload, ensure_ascii=False)


@mcp.tool()
@_mcp_safe_async_tool
async def run_full_check(project_id: str) -> str:
    """直接调用终审聚合检查 Skill 并落库（严格使用绑定选稿来源，不拿历史报告补缺）。"""
    from core.skill_engine.base import SkillContext
    from core.usage_context import usage_scope
    from services.check.evaluation import EVAL_UNEVALUATED, RISK_UNRATED
    from services.check.skills.full_check_skill import FullCheckSkill
    from services.database import async_session
    from services.llm_factory import get_agent_llm, get_llm_gateway
    from services.skill_bootstrap import register_builtin_skills

    register_builtin_skills()

    async with async_session()() as db:
        mcp_ctx = await _build_mcp_usage_fields(
            db, action="run_full_check", scene="mcp", project_id=project_id
        )
        with usage_scope(**mcp_ctx):
            tender_text, bid_text, bid_source = await _load_project_check_context(db, project_id)
            if not tender_text.strip() or not bid_text.strip():
                return json.dumps(
                    {"success": False, "error": "招标文件或投标文件正文为空，无法执行全面检查"},
                    ensure_ascii=False,
                )

            llm = await get_agent_llm("final_check", db, fallback_gateway=get_llm_gateway())
            res = await FullCheckSkill().safe_execute(
                SkillContext(
                    project_id=project_id,
                    db=db,
                    llm=llm,
                    parameters={
                        "tender_text": tender_text,
                        "bid_text": bid_text,
                        "bid_source": bid_source,
                    },
                )
            )
            # FullCheckSkill.execute 默认 persist_reports=True 已在内部落库本轮各子项/selfcheck/risk_score，
            # 无论全部失败还是部分/全部完成，统一提交本轮真实状态。
            await db.commit()

            data = dict(res.data) if isinstance(res.data, dict) else {}
            if not res.success:
                return json.dumps(
                    {
                        "success": False,
                        "project_id": project_id,
                        "error": res.error or "全面检查失败",
                        "bid_source": bid_source,
                        "evaluation_status": data.get("evaluation_status", EVAL_UNEVALUATED),
                        "risk_level": data.get("risk_level", RISK_UNRATED),
                        "can_release": False,
                        "gate_passed": False,
                        "coverage_complete": False,
                        "data": data,
                    },
                    ensure_ascii=False,
                )

            payload = {
                "success": True,
                "project_id": project_id,
                "bid_source": bid_source,
                "evaluation_status": data.get("evaluation_status", EVAL_UNEVALUATED),
                "risk_level": data.get("risk_level", RISK_UNRATED),
                "can_release": bool(data.get("can_release", False)),
                "gate_passed": bool(data.get("gate_passed", False)),
                "coverage_complete": bool(data.get("coverage_complete", False)),
                "data": data,
            }
    return json.dumps(payload, ensure_ascii=False)


@mcp.tool()
@_mcp_safe_async_tool
async def run_selfcheck(project_id: str) -> str:
    """直接调用 20 项自查清单 Skill 并落库（严格校验当前选稿来源并仅消费同版本报告）。"""
    from core.skill_engine.base import SkillContext
    from services.check.evaluation import EVAL_UNEVALUATED, RISK_UNRATED
    from services.check.persistence import load_latest_reports, save_check_report
    from services.check.skills.selfcheck_list_skill import SelfcheckListSkill
    from services.database import async_session

    async with async_session()() as db:
        _, _, bid_source = await _load_project_check_context(db, project_id)
        current_reports = await load_latest_reports(
            db,
            project_id,
            bid_source_version=bid_source.get("version"),
            content_sha256=bid_source.get("content_sha256"),
        )
        historical_reports = await load_latest_reports(db, project_id)
        res = await SelfcheckListSkill().safe_execute(
            SkillContext(
                project_id=project_id,
                db=db,
                llm=None,
                parameters={"check_results": current_reports},
            )
        )
        if not res.success:
            return json.dumps(
                {"success": False, "error": res.error or "自查清单执行失败", "bid_source": bid_source},
                ensure_ascii=False,
            )

        data = dict(res.data) if isinstance(res.data, dict) else {}
        data["bid_source"] = dict(bid_source)
        report = await save_check_report(
            db, project_id, "selfcheck", data, bid_source=bid_source
        )
        await db.commit()
        saved_data = dict(report.results or data)

        payload = {
            "success": True,
            "project_id": project_id,
            "report_id": str(report.id),
            "bid_source": bid_source,
            "evaluation_status": saved_data.get("evaluation_status", EVAL_UNEVALUATED),
            "risk_level": report.risk_level or RISK_UNRATED,
            "can_release": bool(saved_data.get("can_release", False)),
            "gate_passed": bool(saved_data.get("gate_passed", False)),
            "historical_reports": historical_reports,
            "data": saved_data,
        }
    return json.dumps(payload, ensure_ascii=False)


@mcp.tool()
@_mcp_safe_async_tool
async def search_knowledge(kb_id: str, query: str, top_k: int = 5) -> str:
    from core.usage_context import usage_scope
    from services.database import async_session
    from services.routers.knowledge import search_knowledge_base as _search

    async with async_session()() as db:
        mcp_ctx = await _build_mcp_usage_fields(
            db, action="search_knowledge", scene="mcp"
        )
        with usage_scope(**mcp_ctx):
            result = await _search(kb_id, query, top_k, db)
    return json.dumps(result, ensure_ascii=False)


@mcp.tool()
async def list_skills() -> str:
    from core.skill_engine.registry import SkillRegistry

    registry = SkillRegistry.instance()
    return json.dumps({"skills": registry.list_all()}, ensure_ascii=False)


@mcp.tool()
@_mcp_safe_async_tool
async def get_project_status(project_id: str) -> str:
    from core.usage_context import usage_scope
    from services.database import async_session
    from services.routers.projects import get_project as _get

    async with async_session()() as db:
        admin = await _system_admin_user(db)
        if admin is None:
            return _NO_ADMIN_ERROR
        with usage_scope(
            user_id=str(admin.id),
            user_name=admin.name or "",
            project_id=str(project_id),
            scene="mcp",
            action="get_project_status",
            source="mcp",
            http_method="GET",
        ):
            result = await _get(project_id, db, current_user=admin)
    return json.dumps(result, ensure_ascii=False)


@mcp.resource("bidmaster://skills")
def get_skills_resource() -> str:
    from core.skill_engine.registry import SkillRegistry

    registry = SkillRegistry.instance()
    return json.dumps(registry.list_all(), ensure_ascii=False)


@mcp.resource("bidmaster://project/{project_id}")
@_mcp_safe_async_tool
async def get_project_resource(project_id: str) -> str:
    from core.usage_context import usage_scope
    from services.database import async_session
    from services.routers.projects import get_project as _get

    async with async_session()() as db:
        admin = await _system_admin_user(db)
        if admin is None:
            return _NO_ADMIN_ERROR
        with usage_scope(
            user_id=str(admin.id),
            user_name=admin.name or "",
            project_id=str(project_id),
            scene="mcp",
            action="get_project_resource",
            source="mcp",
            http_method="GET",
        ):
            result = await _get(project_id, db, current_user=admin)
    return json.dumps(result, ensure_ascii=False)


if __name__ == "__main__":
    # 独立进程启动时初始化 .env、内置 Skill、数据库与 Model Hub
    asyncio.run(_ensure_mcp_runtime_ready())
    mcp.run()
