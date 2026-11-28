from dataclasses import dataclass
from typing import Any

from core.agent_framework.types import CURRENT_AGENT_CTX, AgentContext, ToolDef

_MODEL_MAP: dict[str, Any] = {}


def _get_model(name: str):
    if name not in _MODEL_MAP:
        from services.models import Analysis, Chapter, CheckReport, Document, Outline
        _MODEL_MAP.update({
            "Document": Document,
            "Analysis": Analysis,
            "Outline": Outline,
            "Chapter": Chapter,
            "CheckReport": CheckReport,
        })
    return _MODEL_MAP.get(name)


@dataclass
class DbQueryDef:
    tool_name: str
    description: str
    model_name: str
    result_summarizer: callable
    project_id_field: str = "project_id"
    many: bool = False


class DbQueryToolFactory:

    @staticmethod
    def create(defn: DbQueryDef) -> ToolDef:
        param_schema = {
            "type": "object",
            "properties": {
                "fields": {
                    "type": "array", "items": {"type": "string"},
                    "description": "需要的字段列表，空表示全部",
                }
            },
        }

        async def handler(fields: list[str] | None = None, **kw):
            ctx: AgentContext | None = CURRENT_AGENT_CTX.get() or getattr(handler, "_agent_ctx", None)
            if not ctx or not ctx.db:
                return {"error": "数据库连接不可用"}
            model = _get_model(defn.model_name)
            if not model:
                return {"error": f"模型 {defn.model_name} 未注册"}

            from sqlalchemy import select
            stmt = select(model).where(
                getattr(model, defn.project_id_field) == ctx.project_id
            )
            result = await ctx.db.execute(stmt)
            if defn.many:
                records = list(result.scalars().all())
                if not records:
                    return {"error": f"{defn.description}不存在"}
                return defn.result_summarizer(records, fields)
            record = result.scalars().first()
            if not record:
                return {"error": f"{defn.description}不存在"}
            return defn.result_summarizer(record, fields)

        def ctx_provider(ctx: AgentContext):
            handler._agent_ctx = ctx

        return ToolDef(
            name=defn.tool_name,
            description=defn.description,
            parameters=param_schema,
            handler=handler,
            ctx_provider=ctx_provider,
        )


def _summarize_outline(record: Any, _fields: list[str] | None) -> dict:
    tree = record.tree or {}
    if isinstance(tree, dict):
        chapters = tree.get("chapters", []) or []
    elif isinstance(tree, list):
        chapters = tree
    else:
        chapters = []
    return {
        "mode": record.mode,
        "reviewed": bool(getattr(record, "reviewed", False)),
        "chapter_count": len(chapters),
        "chapters": [c.get("title") for c in chapters[:30] if isinstance(c, dict)],
    }


def _summarize_tender_docs(records: list[Any], _fields: list[str] | None) -> dict:
    tender_docs = [d for d in records if getattr(d, "type", "") == "tender" and d.parsed_content]
    combined = "\n\n".join(d.parsed_content for d in tender_docs)
    return {
        "document_count": len(tender_docs),
        "text_length": len(combined),
        "document_text": combined[:12000],
    }


DB_QUERY_TOOLS = [
    DbQueryDef(
        tool_name="query_tender_doc_db",
        description="查询已解析的招标文件原文文本",
        model_name="Document",
        many=True,
        result_summarizer=_summarize_tender_docs,
    ),
    DbQueryDef(
        tool_name="query_analysis_db",
        description="查询招标解读结果（维度/评分矩阵/废标条款）",
        model_name="Analysis",
        result_summarizer=lambda r, f: {
            "dimensions": r.dimensions or {},
            "dimension_keys": list(r.dimensions.keys()) if isinstance(r.dimensions, dict) else [],
            "scoring_matrix": r.scoring_matrix if hasattr(r, 'scoring_matrix') else {},
            "risk_flags": r.risk_flags if hasattr(r, 'risk_flags') else {},
        },
    ),
    DbQueryDef(
        tool_name="query_outline_db",
        description="查询投标大纲",
        model_name="Outline",
        result_summarizer=_summarize_outline,
    ),
    DbQueryDef(
        tool_name="query_chapter_db",
        description="查询已生成的章节内容列表",
        model_name="Chapter",
        many=True,
        result_summarizer=lambda records, f: {
            "total_chapters": len(records),
            "generated_chapters": sum(1 for c in records if c.content),
            "chapters": [
                {
                    "id": str(c.id),
                    "title": c.title,
                    "status": c.status,
                    "word_count": c.word_count,
                    "content_preview": (c.content or "")[:300],
                }
                for c in sorted(records, key=lambda x: x.sort_order or 0)
            ],
        },
    ),
    DbQueryDef(
        tool_name="query_check_report_db",
        description="查询检查报告结果列表",
        model_name="CheckReport",
        many=True,
        result_summarizer=lambda records, f: {
            "report_count": len(records),
            "reports": [
                {
                    "type": str(r.type),
                    "risk_level": r.risk_level,
                    "summary": r.summary,
                    "has_critical": (r.results or {}).get("has_critical_issues", False)
                    if isinstance(r.results, dict)
                    else False,
                }
                for r in records[:20]
            ],
        },
    ),
]
