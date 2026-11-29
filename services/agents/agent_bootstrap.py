"""Agent 系统引导初始化。

注册所有 Agent 类、工具权限、Skill→ToolDef 包装（含自动落库 persist 钩子）、
DB查询工具、Agent通信工具。
"""

from __future__ import annotations

from typing import Any

from core.agent_framework.db_query_tools import DB_QUERY_TOOLS, DbQueryToolFactory
from core.agent_framework.registry import AgentRegistry
from core.agent_framework.tool import ToolRegistry
from core.agent_framework.types import CURRENT_AGENT_CTX, AgentContext, ToolDef

from services.agents.skill_tool_adapter import wrap_skill_for_agent


# ─────────────────────────────────────────────
# 自动落库 persist 钩子（延迟 import S2/S3 persistence.py）
# ─────────────────────────────────────────────

async def _persist_dimensions(ctx: AgentContext, params: dict[str, Any], data: Any) -> None:
    if not isinstance(data, dict):
        return
    from services.interpret.persistence import upsert_analysis

    dims = data.get("dimensions") if isinstance(data.get("dimensions"), dict) else data
    sections = data.get("sections") if isinstance(data.get("sections"), list) else None
    await upsert_analysis(ctx.db, ctx.project_id, dimensions=dims, sections=sections, merge=True)


async def _persist_scoring_matrix(ctx: AgentContext, params: dict[str, Any], data: Any) -> None:
    if not isinstance(data, dict):
        return
    from services.interpret.persistence import upsert_analysis

    await upsert_analysis(ctx.db, ctx.project_id, scoring_matrix=data, merge=True)


async def _persist_risk_flags(ctx: AgentContext, params: dict[str, Any], data: Any) -> None:
    if not isinstance(data, dict):
        return
    from services.interpret.persistence import upsert_analysis

    await upsert_analysis(ctx.db, ctx.project_id, risk_flags=data, merge=True)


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

    registry.register_global(wrap_skill_for_agent(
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
    ))

    registry.register_global(wrap_skill_for_agent(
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
    ))

    registry.register_global(wrap_skill_for_agent(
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
    ))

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
