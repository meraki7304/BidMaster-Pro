"""Agent 系统引导初始化。

注册所有 Agent 类、工具权限、Skill→ToolDef 包装（含自动落库 persist 钩子）、
DB查询工具、Agent通信工具。
"""

from __future__ import annotations

import logging
from typing import Any

from core.agent_framework.db_query_tools import DB_QUERY_TOOLS, DbQueryToolFactory
from core.agent_framework.registry import AgentRegistry
from core.agent_framework.tool import ToolRegistry
from core.agent_framework.types import CURRENT_AGENT_CTX, AgentContext, ToolDef

from services.agents.skill_tool_adapter import wrap_skill_for_agent

logger = logging.getLogger(__name__)


# ─────────────────────────────────────────────
# 自动落库 persist 钩子（延迟 import S2/S3 persistence.py）
# ─────────────────────────────────────────────

def _resolve_expected_tender_version(ctx: AgentContext, params: dict[str, Any]) -> str | None:
    for src in (params, getattr(ctx, "parameters", None)):
        if not isinstance(src, dict):
            continue
        for key in ("expected_tender_version", "tender_version"):
            val = src.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()
    return None


def _resolve_expected_doc_ids(ctx: AgentContext, params: dict[str, Any]) -> list[str] | None:
    for src in (params, getattr(ctx, "parameters", None)):
        if not isinstance(src, dict):
            continue
        raw = src.get("expected_doc_ids")
        if isinstance(raw, (list, tuple)) and raw:
            return [str(x) for x in raw if x]
    return None


def _wrap_tender_versioned_tool(tool_def: ToolDef) -> ToolDef:
    """在解读类 Agent 工具执行前快照当前 tender_version，防止附件删换后晚到结果覆写 Analysis。"""
    orig_handler = tool_def.handler
    orig_ctx_provider = tool_def.ctx_provider

    async def versioned_handler(**kwargs):
        ctx: AgentContext | None = (
            CURRENT_AGENT_CTX.get()
            or getattr(versioned_handler, "_agent_ctx", None)
            or getattr(orig_handler, "_agent_ctx", None)
        )
        call_kwargs = dict(kwargs)
        if ctx is not None and ctx.db is not None and ctx.project_id:
            if _resolve_expected_tender_version(ctx, call_kwargs) is None:
                try:
                    from services.interpret.persistence import (
                        load_project_fresh,
                        load_project_tender_docs,
                        resolve_current_tender_version,
                    )

                    proj = await load_project_fresh(ctx.db, str(ctx.project_id), populate_existing=True)
                    docs = await load_project_tender_docs(ctx.db, str(ctx.project_id), populate_existing=True)
                    call_kwargs["expected_tender_version"] = resolve_current_tender_version(proj, docs)
                    if docs and "expected_doc_ids" not in call_kwargs:
                        call_kwargs["expected_doc_ids"] = [str(d.id) for d in docs]
                except Exception as exc:
                    logger.warning("Agent 工具 %s 快照 tender_version 失败: %s", tool_def.name, exc)
        return await orig_handler(**call_kwargs)

    def versioned_ctx_provider(ctx: AgentContext):
        versioned_handler._agent_ctx = ctx
        if orig_ctx_provider is not None:
            orig_ctx_provider(ctx)

    return ToolDef(
        name=tool_def.name,
        description=tool_def.description,
        parameters=tool_def.parameters,
        handler=versioned_handler,
        ctx_provider=versioned_ctx_provider,
    )


async def _persist_dimensions(ctx: AgentContext, params: dict[str, Any], data: Any) -> None:
    if not isinstance(data, dict):
        return
    from services.interpret.persistence import StaleTenderVersionError, upsert_analysis

    dims = data.get("dimensions") if isinstance(data.get("dimensions"), dict) else data
    sections = data.get("sections") if isinstance(data.get("sections"), list) else None
    try:
        await upsert_analysis(
            ctx.db,
            ctx.project_id,
            dimensions=dims,
            sections=sections,
            merge=True,
            expected_tender_version=_resolve_expected_tender_version(ctx, params),
            expected_doc_ids=_resolve_expected_doc_ids(ctx, params),
            require_tender_docs=True,
            check_committed_snapshot=True,
        )
    except StaleTenderVersionError as exc:
        logger.warning(
            "[Agent落库] 忽略过期 dimensions 写入(project=%s, expected=%s, current=%s): %s",
            ctx.project_id,
            exc.expected_version,
            exc.current_version,
            exc,
        )


async def _persist_scoring_matrix(ctx: AgentContext, params: dict[str, Any], data: Any) -> None:
    if not isinstance(data, dict):
        return
    from services.interpret.persistence import StaleTenderVersionError, upsert_analysis

    try:
        await upsert_analysis(
            ctx.db,
            ctx.project_id,
            scoring_matrix=data,
            merge=True,
            expected_tender_version=_resolve_expected_tender_version(ctx, params),
            expected_doc_ids=_resolve_expected_doc_ids(ctx, params),
            require_tender_docs=True,
            check_committed_snapshot=True,
        )
    except StaleTenderVersionError as exc:
        logger.warning(
            "[Agent落库] 忽略过期 scoring_matrix 写入(project=%s, expected=%s, current=%s): %s",
            ctx.project_id,
            exc.expected_version,
            exc.current_version,
            exc,
        )


async def _persist_risk_flags(ctx: AgentContext, params: dict[str, Any], data: Any) -> None:
    if not isinstance(data, dict):
        return
    from services.interpret.persistence import StaleTenderVersionError, upsert_analysis

    try:
        await upsert_analysis(
            ctx.db,
            ctx.project_id,
            risk_flags=data,
            merge=True,
            expected_tender_version=_resolve_expected_tender_version(ctx, params),
            expected_doc_ids=_resolve_expected_doc_ids(ctx, params),
            require_tender_docs=True,
            check_committed_snapshot=True,
        )
    except StaleTenderVersionError as exc:
        logger.warning(
            "[Agent落库] 忽略过期 risk_flags 写入(project=%s, expected=%s, current=%s): %s",
            ctx.project_id,
            exc.expected_version,
            exc.current_version,
            exc,
        )


async def _persist_outline(ctx: AgentContext, params: dict[str, Any], data: Any) -> None:
    if not isinstance(data, dict):
        return
    from services.generate.persistence import upsert_outline

    tree = data.get("outline") if isinstance(data.get("outline"), dict) else data
    mode = str(params.get("mode") or data.get("mode") or "aligned")
    await upsert_outline(ctx.db, ctx.project_id, tree, mode=mode)


async def _persist_chapter_content(ctx: AgentContext, params: dict[str, Any], data: Any) -> None:
    if not isinstance(data, dict):
        return
    content = str(data.get("content") or "")
    if not content.strip():
        return

    from sqlalchemy import select
    from services.generate.persistence import save_chapter_content
    from services.models import Chapter

    chapter_id = str(params.get("chapter_id") or "").strip()
    if not chapter_id:
        title = str(params.get("chapter_title") or "").strip()
        if title:
            res = await ctx.db.execute(
                select(Chapter).where(
                    Chapter.project_id == ctx.project_id,
                    Chapter.title == title,
                )
            )
            ch = res.scalars().first()
            if ch is not None:
                chapter_id = str(ch.id)
    if not chapter_id:
        return

    mode = str(params.get("mode") or "A")
    await save_chapter_content(
        ctx.db,
        ctx.project_id,
        chapter_id,
        content,
        mode=mode,
        status="generated",
        source="ai_generate",
    )


def _make_check_persist(check_type_key: str):
    async def _persist(ctx: AgentContext, params: dict[str, Any], data: Any) -> None:
        if not isinstance(data, dict):
            return
        from services.check.persistence import save_check_report

        await save_check_report(ctx.db, ctx.project_id, check_type_key, data)

    return _persist


async def _persist_full_check(ctx: AgentContext, params: dict[str, Any], data: Any) -> None:
    if not isinstance(data, dict):
        return
    # FullCheckSkill.execute 默认 persist_reports=True 已在内部落库，避免重复写入翻倍 CheckReport
    if params.get("persist_reports", True):
        return
    from services.check.persistence import normalize_check_type, save_check_report

    sub_results = data.get("sub_results")
    if isinstance(sub_results, dict):
        for skill_name, entry in sub_results.items():
            if not isinstance(entry, dict) or not entry.get("success"):
                continue
            sub_data = entry.get("data")
            if not isinstance(sub_data, dict):
                continue
            try:
                ct = normalize_check_type(skill_name)
            except ValueError:
                continue
            await save_check_report(ctx.db, ctx.project_id, ct, sub_data)
    else:
        if isinstance(data.get("selfcheck"), dict) and data["selfcheck"]:
            await save_check_report(ctx.db, ctx.project_id, "selfcheck", data["selfcheck"])
        if isinstance(data.get("risk_score"), dict) and data["risk_score"]:
            await save_check_report(ctx.db, ctx.project_id, "risk_score", data["risk_score"])


# ─────────────────────────────────────────────
# Skill → Tool 名称映射与基础工具定义
# ─────────────────────────────────────────────

SKILL_NAME_TO_TOOL_NAMES: dict[str, list[str]] = {
    "tender_interpret": ["dimension_extract"],
    "scoring_matrix": ["scoring_matrix_build"],
    "risk_alert": ["risk_identify"],
    "outline_gen": ["outline_generate"],
    "score_coverage": ["score_alignment"],
    "structure_template": ["structure_template"],
    "content_gen": ["chapter_generate"],
    "content_expand": ["content_expand"],
    "ai_image": ["image_generate"],
    "knowledge_assist": ["search_knowledge_base"],
    "compliance_check": ["compliance_check"],
    "mandatory_req_check": ["mandatory_check"],
    "consistency_check": ["consistency_check"],
    "full_check": ["full_check"],
    "selfcheck_list": ["selfcheck_list"],
    "risk_score": ["risk_score"],
    "docx_format": ["docx_format"],
    "pdf_export": ["pdf_export"],
    "bid_docx_export": ["docx_export"],
    "revision": ["revision_diff"],
    "bid_package": ["package_bundle"],
}

# 各 Agent 始终保留的基础工具（DB 查询 / Agent 通信 / 知识库检索等，不因自定义 skills 被剥离）
AGENT_BASE_TOOLS: dict[str, list[str]] = {
    "tender_interpret_agent": [
        "search_knowledge_base",
        "query_tender_doc_db",
        "query_analysis_db",
    ],
    "outline_agent": [
        "query_tender_doc_db",
        "query_analysis_db",
        "ask_interpret_agent",
    ],
    "content_agent": [
        "query_tender_doc_db",
        "query_analysis_db",
        "query_outline_db",
        "query_chapter_db",
        "ask_outline_agent",
    ],
    "compliance_check_agent": [
        "query_tender_doc_db",
        "query_analysis_db",
        "query_outline_db",
        "query_chapter_db",
        "query_check_report_db",
        "ask_interpret_agent",
    ],
    "final_check_agent": [
        "query_tender_doc_db",
        "query_chapter_db",
        "query_check_report_db",
    ],
    "format_agent": [],
    "export_agent": [],
}

_GENERIC_SKILL_SKIP_PARAMS: frozenset[str] = frozenset({
    "cancel_event",
    "progress_callback",
})


def _build_generic_skill_param_schema(skill_cls: type) -> dict[str, Any]:
    """为未单独编写定制 Schema 的已注册 Skill 生成合法的 Function Calling 参数 Schema。"""
    try:
        from services.routers.skills import _extract_skill_parameters

        raw_params = _extract_skill_parameters(skill_cls)
    except Exception:
        raw_params = []

    props: dict[str, Any] = {}
    for param in raw_params:
        if param in _GENERIC_SKILL_SKIP_PARAMS:
            continue
        if param.startswith((
            "enable_", "use_", "is_", "has_", "return_", "strict_",
            "skip_", "include_", "persist_", "fresh_", "auto_",
            "remove_", "allow_", "deterministic_",
        )):
            p_type = "boolean"
        elif param.startswith(("max_", "top_", "lookback_")) or param in (
            "concurrency", "word_count", "target_words",
        ):
            p_type = "integer"
        elif param in (
            "items", "sites", "channels", "biz_nets", "outline_sections",
            "score_items", "star_items", "mandatory_requirements", "revision_history",
        ) or param.endswith((
            "_texts", "_phrases", "_clauses", "_signatures",
            "_ids", "_fingerprints", "_list",
        )):
            p_type = "array"
        elif param.endswith(("_data", "_results", "_context", "_matrix")) or param in (
            "config", "cover", "company_profile",
        ):
            p_type = "object"
        else:
            p_type = "string"

        entry: dict[str, Any] = {"type": p_type, "description": f"技能参数 {param}"}
        if p_type == "array":
            entry["items"] = {"type": "string"}
        props[param] = entry

    return {
        "type": "object",
        "properties": props,
        "additionalProperties": True,
    }


def register_generic_skill_tools(registry: ToolRegistry) -> None:
    """将 SkillRegistry 中未单独包装的其余已注册 Skill 兜底注册为通用 ToolDef。"""
    from core.skill_engine.registry import SkillRegistry

    skill_reg = SkillRegistry.instance()
    if not skill_reg.list_all():
        try:
            from services.skill_bootstrap import register_builtin_skills

            register_builtin_skills()
        except Exception:
            return

    for info in skill_reg.list_all():
        sname = info["name"]
        if sname in SKILL_NAME_TO_TOOL_NAMES:
            continue
        if registry.get_global(sname) is not None:
            continue
        skill_cls = skill_reg.get(sname)
        registry.register_global(
            wrap_skill_for_agent(
                skill_cls,
                sname,
                description=getattr(skill_cls, "description", "") or f"执行技能 {sname}",
                param_schema=_build_generic_skill_param_schema(skill_cls),
            )
        )


def ensure_skill_tools_for_name(registry: ToolRegistry, skill_name: str) -> list[str]:
    """解析 skill_name 对应的 ToolDef 名称列表；若未注册则按需兜底包装注册。"""
    name = (skill_name or "").strip()
    if not name:
        return []

    if name in SKILL_NAME_TO_TOOL_NAMES:
        mapped = list(SKILL_NAME_TO_TOOL_NAMES[name])
        missing = [t for t in mapped if registry.get_global(t) is None]
        if missing:
            from core.skill_engine.registry import SkillRegistry

            skill_reg = SkillRegistry.instance()
            if skill_reg.has(name):
                skill_cls = skill_reg.get(name)
                for t in missing:
                    registry.register_global(
                        wrap_skill_for_agent(
                            skill_cls,
                            t,
                            description=getattr(skill_cls, "description", "") or f"执行技能 {name}",
                            param_schema=_build_generic_skill_param_schema(skill_cls),
                        )
                    )
        return mapped

    if registry.get_global(name) is not None:
        return [name]

    from core.skill_engine.registry import SkillRegistry

    skill_reg = SkillRegistry.instance()
    if not skill_reg.list_all():
        try:
            from services.skill_bootstrap import register_builtin_skills

            register_builtin_skills()
        except Exception:
            pass
    if skill_reg.has(name):
        skill_cls = skill_reg.get(name)
        registry.register_global(
            wrap_skill_for_agent(
                skill_cls,
                name,
                description=getattr(skill_cls, "description", "") or f"执行技能 {name}",
                param_schema=_build_generic_skill_param_schema(skill_cls),
            )
        )
        return [name]
    return []


def sync_agent_skill_tools(
    registry: ToolRegistry,
    agent_name: str,
    skills: list[str],
    *,
    skills_customized: bool = False,
) -> list[str]:
    """按 Agent 的 skills 配置动态同步 ToolRegistry 授权工具集合。

    - 始终保留该 Agent 的基础工具（query_*_db、ask_*_agent、search_knowledge_base 等）；
    - skills_customized=True 时严格按 skills 映射结果授予技能工具（支持增删与清空）；
    - skills_customized=False 时在保留内置默认授权范围的基础上补充默认归属技能工具。
    """
    granted: list[str] = []
    seen: set[str] = set()

    def _add(tool_name: str) -> None:
        if tool_name and tool_name not in seen:
            seen.add(tool_name)
            granted.append(tool_name)

    if not skills_customized:
        existing_scope = getattr(registry, "_agent_scopes", {}).get(agent_name)
        if existing_scope:
            for t in sorted(existing_scope):
                _add(t)

    for base_tool in AGENT_BASE_TOOLS.get(agent_name, []):
        _add(base_tool)

    for skill_name in skills:
        for tool_name in ensure_skill_tools_for_name(registry, skill_name):
            _add(tool_name)

    registry.grant_tools(agent_name, granted)
    return granted


# ─────────────────────────────────────────────
# 工具权限分配
# ─────────────────────────────────────────────

def register_tool_permissions(registry: ToolRegistry):
    """为每个 Agent 授予工具权限"""
    registry.grant_tools("tender_interpret_agent", [
        "dimension_extract", "scoring_matrix_build", "risk_identify",
        "search_knowledge_base", "query_tender_doc_db", "query_analysis_db",
    ])
    registry.grant_tools("outline_agent", [
        "outline_generate", "score_alignment", "structure_template",
        "query_tender_doc_db", "query_analysis_db", "ask_interpret_agent",
    ])
    registry.grant_tools("content_agent", [
        "chapter_generate", "content_expand", "image_generate",
        "query_tender_doc_db", "query_analysis_db", "query_outline_db",
        "query_chapter_db", "ask_outline_agent",
    ])
    registry.grant_tools("compliance_check_agent", [
        "compliance_check", "mandatory_check", "consistency_check",
        "query_tender_doc_db", "query_analysis_db", "query_outline_db",
        "query_chapter_db", "query_check_report_db", "ask_interpret_agent",
    ])
    registry.grant_tools("final_check_agent", [
        "full_check", "selfcheck_list", "risk_score",
        "query_tender_doc_db", "query_chapter_db", "query_check_report_db",
    ])
    registry.grant_tools("format_agent", [
        "docx_export", "docx_format", "pdf_export", "revision_diff",
    ])
    registry.grant_tools("export_agent", [
        "pdf_export", "docx_export", "package_bundle",
    ])


# ─────────────────────────────────────────────
# DB 查询工具注册
# ─────────────────────────────────────────────

def register_db_query_tools(registry: ToolRegistry):
    """注册 DB 查询工具（Analysis/Outline/Chapter/CheckReport）"""
    for defn in DB_QUERY_TOOLS:
        registry.register_global(DbQueryToolFactory.create(defn))


# ─────────────────────────────────────────────
# Skill → ToolDef 包装注册
# ─────────────────────────────────────────────

def register_all_skill_tools(registry: ToolRegistry):
    """将现有 Skill 全部包装为 Agent 可调用的 ToolDef。

    映射关系：
    tender_interpret_agent: dimension_extract / scoring_matrix_build / risk_identify
    outline_agent:         outline_generate / score_alignment / structure_template
    content_agent:         chapter_generate / content_expand / image_generate
    compliance_check:      compliance_check / mandatory_check / consistency_check
    final_check_agent:     full_check / selfcheck_list / risk_score
    format_agent:          docx_export / docx_format / pdf_export / revision_diff
    export_agent:          pdf_export / docx_export / package_bundle
    """

    # ── 解读类 Skill ──
    from services.interpret.skills.tender_interpret_skill import TenderInterpretSkill
    from services.interpret.skills.scoring_matrix_skill import ScoringMatrixSkill
    from services.interpret.skills.risk_alert_skill import RiskAlertSkill

    registry.register_global(_wrap_tender_versioned_tool(wrap_skill_for_agent(
        TenderInterpretSkill, "dimension_extract",
        description="从招标文件中提取15个关键维度的信息（项目信息/资格要求/技术需求/评分标准等）",
        param_schema={
            "type": "object",
            "properties": {
                "document_text": {
                    "type": "string",
                    "description": "招标文件全文文本（必需，可先经 query_tender_doc_db 获取）",
                },
                "max_concurrent": {
                    "type": "integer",
                    "description": "维度并发数，默认3",
                },
            },
            "required": ["document_text"],
        },
        persist=_persist_dimensions,
    )))

    registry.register_global(_wrap_tender_versioned_tool(wrap_skill_for_agent(
        ScoringMatrixSkill, "scoring_matrix_build",
        description="根据招标文件的评分标准构建评分矩阵，包括评分项、分值、评分标准",
        param_schema={
            "type": "object",
            "properties": {
                "scoring_data": {
                    "type": "string",
                    "description": "评分标准相关文本内容（必需）",
                }
            },
            "required": ["scoring_data"],
        },
        persist=_persist_scoring_matrix,
    )))

    registry.register_global(_wrap_tender_versioned_tool(wrap_skill_for_agent(
        RiskAlertSkill, "risk_identify",
        description="识别招标文件中的潜在风险点、废标条款和注意事项",
        param_schema={
            "type": "object",
            "properties": {
                "tender_text": {
                    "type": "string",
                    "description": "招标文件文本（必需）",
                },
            },
            "required": ["tender_text"],
        },
        persist=_persist_risk_flags,
    )))

    # ── 生成类 Skill ──
    from services.generate.skills.outline_gen_skill import OutlineGenSkill
    from services.generate.skills.structure_template_skill import StructureTemplateSkill, ScoreCoverageSkill
    from services.generate.skills.content_gen_skill import ContentGenSkill
    from services.generate.skills.content_expand_skill import ContentExpandSkill
    from services.generate.skills.ai_image_skill import AiImageSkill
    from services.generate.skills.knowledge_assist_skill import KnowledgeAssistSkill

    registry.register_global(wrap_skill_for_agent(
        OutlineGenSkill, "outline_generate",
        description="基于招标解读结果和评分矩阵生成投标文件大纲，自动对齐评分项",
        param_schema={
            "type": "object",
            "properties": {
                "document_text": {
                    "type": "string",
                    "description": "招标文件全文文本（必需）",
                },
                "mode": {
                    "type": "string", "enum": ["aligned", "free"],
                    "description": "生成模式：aligned=对齐评分项生成，free=自由生成"
                },
                "scoring_matrix": {
                    "type": "object",
                    "description": "评分矩阵（scoring_matrix_build 的产出），aligned 模式下用于对齐",
                },
            },
            "required": ["document_text"],
        },
        persist=_persist_outline,
    ))

    registry.register_global(wrap_skill_for_agent(
        ScoreCoverageSkill, "score_alignment",
        description="检查大纲章节与评分项的覆盖对齐情况，识别未覆盖的评分项",
        param_schema={
            "type": "object",
            "properties": {
                "scoring_matrix": {
                    "type": "object",
                    "description": "评分矩阵（必需，scoring_matrix_build 的产出）",
                },
                "outline_sections": {
                    "type": "array", "items": {"type": "string"},
                    "description": "大纲章节标题列表",
                },
            },
            "required": ["scoring_matrix"],
        },
    ))

    registry.register_global(wrap_skill_for_agent(
        StructureTemplateSkill, "structure_template",
        description="获取标准投标文件结构模板（投标函/资质/技术/商务/服务）",
        param_schema={
            "type": "object",
            "properties": {
                "structure_type": {
                    "type": "string",
                    "enum": ["all", "bid_letter", "qualification", "technical", "commercial", "service"],
                    "description": "结构类型，all=全部，默认 all"
                },
                "tender_text": {
                    "type": "string",
                    "description": "招标文件文本，提供时会按其定制章节结构",
                },
            },
        },
    ))

    registry.register_global(wrap_skill_for_agent(
        ContentGenSkill, "chapter_generate",
        description="根据大纲章节标题和解读结果生成投标内容，支持四模式与自动配图",
        param_schema={
            "type": "object",
            "properties": {
                "chapter_id": {
                    "type": "string",
                    "description": "章节ID（可选，提供时自动落库并保留版本快照）"
                },
                "chapter_title": {
                    "type": "string",
                    "description": "章节标题"
                },
                "chapter_outline": {
                    "type": "string",
                    "description": "章节大纲/子节结构"
                },
                "tender_context": {
                    "type": "string",
                    "description": "招标文件相关上下文"
                },
                "word_count": {
                    "type": "integer",
                    "description": "目标字数，默认3000"
                },
                "mode": {
                    "type": "string", "enum": ["A", "B", "C", "D"],
                    "description": "生成模式: A=知识库+大纲(知识库作可选增强), B=纯知识库(基于知识库资料改写), C=纯大纲(仅依据大纲展开), D=自由生成(凭专业经验撰写)"
                },
                "enable_illustration": {
                    "type": "boolean",
                    "description": "是否调用图片服务生成配图（默认 false，正文只标注[插图位置]）",
                }
            },
            "required": ["chapter_title"],
        },
        persist=_persist_chapter_content,
    ))

    registry.register_global(wrap_skill_for_agent(
        ContentExpandSkill, "content_expand",
        description="扩写/精简/改写/润色/量化已有的投标内容",
        param_schema={
            "type": "object",
            "properties": {
                "text": {"type": "string", "description": "需要处理的正文内容（必需）"},
                "mode": {
                    "type": "string", "enum": ["expand", "condense", "rewrite", "polish", "quantify"],
                    "description": "处理模式：expand=扩写, condense=精简, rewrite=改写, polish=润色, quantify=量化，默认 polish",
                },
                "word_count": {"type": "integer", "description": "目标字数"},
                "tender_context": {"type": "string", "description": "参考的招标要求上下文"},
            },
            "required": ["text"],
        },
    ))

    registry.register_global(wrap_skill_for_agent(
        AiImageSkill, "image_generate",
        description="根据章节内容自动生成配图（流程图/架构图/示意图）",
        param_schema={
            "type": "object",
            "properties": {
                "prompt": {"type": "string", "description": "图片描述/章节内容摘要"},
                "image_size": {
                    "type": "string",
                    "description": "图片尺寸: landscape_16_9/portrait_4_3/square等"
                },
            },
            "required": ["prompt"],
        },
    ))

    registry.register_global(wrap_skill_for_agent(
        KnowledgeAssistSkill, "search_knowledge_base",
        description="搜索知识库获取补充信息（法规/模板/历史案例）",
        param_schema={
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "搜索查询"},
            },
            "required": ["query"],
        },
    ))

    # ── 检查与终审类 Skill ──
    from services.check.skills.compliance_check_skill import ComplianceCheckSkill
    from services.check.skills.mandatory_req_check_skill import MandatoryReqCheckSkill
    from services.check.skills.consistency_check_skill import ConsistencyCheckSkill
    from services.check.skills.full_check_skill import FullCheckSkill
    from services.check.skills.selfcheck_list_skill import SelfcheckListSkill
    from services.check.skills.risk_score_skill import RiskScoreSkill

    registry.register_global(wrap_skill_for_agent(
        ComplianceCheckSkill, "compliance_check",
        description="全面检查投标文件的合规性，逐条对照招标文件硬性要求",
        param_schema={
            "type": "object",
            "properties": {
                "tender_text": {"type": "string", "description": "招标文件相关文本"},
                "bid_text": {"type": "string", "description": "投标文件内容"},
            },
            "required": ["tender_text", "bid_text"],
        },
        persist=_make_check_persist("compliance"),
    ))

    registry.register_global(wrap_skill_for_agent(
        MandatoryReqCheckSkill, "mandatory_check",
        description="检查强制性要求（资质/保证金/签字盖章等）是否满足",
        param_schema={
            "type": "object",
            "properties": {
                "tender_text": {"type": "string", "description": "招标文件强制性要求原文"},
                "bid_text": {"type": "string", "description": "投标文件响应内容"},
            },
            "required": ["tender_text", "bid_text"],
        },
        persist=_make_check_persist("mandatory"),
    ))

    registry.register_global(wrap_skill_for_agent(
        ConsistencyCheckSkill, "consistency_check",
        description="检查投标文件前后一致性和数据一致性",
        param_schema={
            "type": "object",
            "properties": {
                "bid_text": {"type": "string", "description": "投标文件全文"},
            },
            "required": ["bid_text"],
        },
        persist=_make_check_persist("consistency"),
    ))

    registry.register_global(wrap_skill_for_agent(
        FullCheckSkill, "full_check",
        description="终审聚合检查（合规+一致性+20项自查清单+五维风险评分）",
        param_schema={
            "type": "object",
            "properties": {
                "tender_text": {"type": "string", "description": "招标文件文本（必需）"},
                "bid_text": {"type": "string", "description": "投标文件文本（必需）"},
                "check_results": {"type": "object", "description": "已有各单项检查结果字典（可选）"},
                "manual_confirmed_ids": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "人工确认通过的自查项ID列表（如 SC-04/SC-11）",
                },
            },
            "required": ["tender_text", "bid_text"],
        },
        persist=_persist_full_check,
    ))

    registry.register_global(wrap_skill_for_agent(
        SelfcheckListSkill, "selfcheck_list",
        description="汇总已有检查结果生成20项废标自查清单并判定 can_submit",
        param_schema={
            "type": "object",
            "properties": {
                "check_results": {"type": "object", "description": "各单项检查结果字典"},
                "manual_confirmed_ids": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "人工确认通过项ID列表",
                },
            },
        },
        persist=_make_check_persist("selfcheck"),
    ))

    registry.register_global(wrap_skill_for_agent(
        RiskScoreSkill, "risk_score",
        description="基于已有检查结果计算五维综合风险评分与一票否决结论",
        param_schema={
            "type": "object",
            "properties": {
                "check_results": {"type": "object", "description": "各单项检查结果字典"},
            },
        },
        persist=_make_check_persist("risk_score"),
    ))

    # ── 格式化/导出 Skill ──
    from services.format.skills.bid_docx_export_skill import BidDocxExportSkill
    from services.format.skills.docx_format_skill import DocxFormatSkill
    from services.format.skills.pdf_export_skill import PdfExportSkill
    from services.format.skills.revision_skill import RevisionSkill

    registry.register_global(wrap_skill_for_agent(
        DocxFormatSkill, "docx_format",
        description="将已有 docx 文档按模板排版/检查格式",
        param_schema={
            "type": "object",
            "properties": {
                "file_path": {
                    "type": "string",
                    "description": "待处理的 docx 文件绝对路径（必需，如 docx_export 的产出）",
                },
                "template": {
                    "type": "string",
                    "description": "排版模板名称：通用标准标书/政府采购标书/工程建设标书/自定义模板名/none，默认 通用标准标书",
                },
                "mode": {
                    "type": "string", "enum": ["format", "check"],
                    "description": "format=排版（默认），check=仅格式检查",
                },
                "config": {
                    "type": "object",
                    "description": "附加排版配置（如 heading_level_shift）",
                },
            },
            "required": ["file_path"],
        },
    ))

    registry.register_global(wrap_skill_for_agent(
        PdfExportSkill, "pdf_export",
        description="将投标文件 Word 文档导出为 PDF",
        param_schema={
            "type": "object",
            "properties": {
                "input_path": {
                    "type": "string",
                    "description": "输入 docx 文件绝对路径（必需）",
                },
                "output_dir": {
                    "type": "string",
                    "description": "PDF 输出目录，默认与输入同目录",
                },
            },
            "required": ["input_path"],
        },
    ))

    registry.register_global(wrap_skill_for_agent(
        BidDocxExportSkill, "docx_export",
        description="把项目已生成正文的章节组装为排版后的 Word 文档（.docx）",
        param_schema={
            "type": "object",
            "properties": {
                "template": {
                    "type": "string",
                    "description": "排版模板名称：通用标准标书/政府采购标书/工程建设标书/自定义模板名/none(不排版)，默认 通用标准标书",
                },
            },
        },
    ))

    registry.register_global(wrap_skill_for_agent(
        RevisionSkill, "revision_diff",
        description="对比两个版本的投标文件（docx），生成带修订追踪标记的文档",
        param_schema={
            "type": "object",
            "properties": {
                "original_path": {"type": "string", "description": "原始版本 docx 文件绝对路径（必需）"},
                "revised_path": {"type": "string", "description": "修订版本 docx 文件绝对路径（必需）"},
                "output_dir": {"type": "string", "description": "修订文档输出目录，默认与原始文件同目录"},
                "author": {"type": "string", "description": "修订作者名，默认 BidMaster-Pro"},
            },
            "required": ["original_path", "revised_path"],
        },
    ))

    # ── 打包导出 Skill ──
    from services.format.skills.bid_package_skill import BidPackageSkill

    registry.register_global(wrap_skill_for_agent(
        BidPackageSkill, "package_bundle",
        description="把项目投标文件打包为 zip（Word 正文；include_pdf=true 时尝试附上 PDF）",
        param_schema={
            "type": "object",
            "properties": {
                "template": {
                    "type": "string",
                    "description": "排版模板名称（无导出文件时现场生成 Word 用），默认 通用标准标书",
                },
                "include_pdf": {
                    "type": "boolean",
                    "description": "PDF 不存在时是否尝试现场转换（需 LibreOffice/docx2pdf），默认 false",
                },
            },
        },
    ))

    # 将其余未单独编写 Schema 的已注册 Skill 全部兜底包装注册，支持用户任意绑定至任意 Agent
    register_generic_skill_tools(registry)


# ─────────────────────────────────────────────
# Agent 间通信工具
# ─────────────────────────────────────────────

def register_agent_comm_tools(registry: ToolRegistry):
    """注册 Agent 间通信工具（ask_xxx_agent）。

    这些工具允许 Agent 通过 MessageBus 向其他 Agent 提问。
    遵循 DB 优先原则：先查 DB，DB 无法满足时才使用通信工具。
    """

    def _make_ask_handler(target_agent: str):
        """为 ask_xxx_agent 创建 handler（优先从 CURRENT_AGENT_CTX 取当前调用方，并发安全）"""
        async def handler(question: str, **kw):
            ctx = CURRENT_AGENT_CTX.get() or getattr(handler, "_agent_ctx", None)
            if not ctx:
                return {"error": "Agent上下文未初始化"}
            if not ctx.message_bus:
                return {"error": "MessageBus 不可用"}
            sender = ctx.agent_name or getattr(handler, "_sender_agent", None)
            if not sender:
                return {"error": "发送方Agent未设置"}
            result = await ctx.message_bus.request_response(
                sender=sender,
                receiver=target_agent,
                content=question,
                timeout=30.0,
            )
            if isinstance(result, dict) and "error" in result:
                return result
            return {"answer": result}

        def ctx_provider(ctx):
            handler._agent_ctx = ctx
            handler._sender_agent = ctx.agent_name

        return handler, ctx_provider

    # ask_interpret_agent
    handler_interpret, provider_interpret = _make_ask_handler("tender_interpret_agent")
    handler_interpret._sender_agent = None
    registry.register_global(ToolDef(
        name="ask_interpret_agent",
        description="向招标解读Agent提问，获取招标文件的解读信息。仅当DB查询无法满足时使用（延迟约5-15秒）",
        parameters={
            "type": "object",
            "properties": {
                "question": {"type": "string", "description": "需要向解读Agent提问的内容"},
            },
            "required": ["question"],
        },
        handler=handler_interpret,
        ctx_provider=provider_interpret,
    ))

    # ask_outline_agent
    handler_outline, provider_outline = _make_ask_handler("outline_agent")
    handler_outline._sender_agent = None
    registry.register_global(ToolDef(
        name="ask_outline_agent",
        description="向大纲Agent确认结构相关的问题。仅当DB查询无法满足时使用（延迟约5-15秒）",
        parameters={
            "type": "object",
            "properties": {
                "question": {"type": "string", "description": "需要向大纲Agent提问的内容"},
            },
            "required": ["question"],
        },
        handler=handler_outline,
        ctx_provider=provider_outline,
    ))


# ─────────────────────────────────────────────
# 全部工具注册入口
# ─────────────────────────────────────────────

def register_all_tools(registry: ToolRegistry):
    """一次性注册所有工具（供 agent_runtime 调用）"""
    register_all_skill_tools(registry)
    register_db_query_tools(registry)
    register_agent_comm_tools(registry)
    register_tool_permissions(registry)


# ─────────────────────────────────────────────
# Agent 注册表创建
# ─────────────────────────────────────────────

def create_agent_registry() -> AgentRegistry:
    """创建并注册全部 7 个 Agent 类（含 FinalCheckAgent）"""
    registry = AgentRegistry()

    from services.agents.compliance_check_agent import ComplianceCheckAgent
    from services.agents.content_agent import ContentAgent
    from services.agents.export_agent import ExportAgent
    from services.agents.final_check_agent import FinalCheckAgent
    from services.agents.format_agent import FormatAgent
    from services.agents.outline_agent import OutlineAgent
    from services.agents.tender_interpret_agent import TenderInterpretAgent

    registry.register(TenderInterpretAgent)
    registry.register(OutlineAgent)
    registry.register(ContentAgent)
    registry.register(ComplianceCheckAgent)
    registry.register(FinalCheckAgent)
    registry.register(FormatAgent)
    registry.register(ExportAgent)

    return registry
