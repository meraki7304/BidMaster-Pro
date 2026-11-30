from __future__ import annotations

import json
from typing import Any

from core.agent_framework.agent import Agent
from core.agent_framework.types import AgentResult, ToolCallItem


class FinalCheckAgent(Agent):
    name = "final_check_agent"
    config_key = "final_check"
    description = "终审Agent：执行全面聚合检查、20项废标自查清单与五维风险评分"
    system_prompt = """你是投标文件终审官。你可以使用以下工具完成最终把关：
1. full_check - 终审聚合检查（核心子检查 + 20项废标自查清单 + 风险评分）
2. selfcheck_list - 20项废标自查清单（汇总所有历史检查报告）
3. risk_score - 五维综合风险评分与一票否决评估
4. query_tender_doc_db / query_chapter_db / query_check_report_db - 查询招标原文、章节与检查报告

终审原则：
- 优先汇总已有检查报告并执行终审聚合检查
- 明确给出 can_submit 与高风险/一票否决阻断原因"""
    default_temperature: float = 0.1
    default_max_tokens: int | None = 8192
    default_max_iterations: int = 8
    available_tools: list[str] = [
        "full_check",
        "selfcheck_list",
        "risk_score",
        "query_tender_doc_db",
        "query_chapter_db",
        "query_check_report_db",
    ]

    async def _load_texts_from_db(self, project_id: str) -> tuple[str, str]:
        if not project_id or not self.ctx.db:
            return "", ""
        from sqlalchemy import select
        from services.models import Chapter, Document

        docs_res = await self.ctx.db.execute(
            select(Document).where(Document.project_id == project_id)
        )
        tender_parts = [
            d.parsed_content
            for d in docs_res.scalars().all()
            if getattr(d, "type", "") == "tender" and d.parsed_content
        ]
        tender_text = "\n\n".join(tender_parts)

        ch_res = await self.ctx.db.execute(
            select(Chapter)
            .where(Chapter.project_id == project_id)
            .order_by(Chapter.sort_order.asc())
        )
        bid_parts = [
            f"# {c.title}\n{c.content}"
            for c in ch_res.scalars().all()
            if (c.content or "").strip()
        ]
        bid_text = "\n\n".join(bid_parts)
        return tender_text, bid_text

    async def run(self, task: str, **kwargs) -> AgentResult:
        self.ensure_enabled()
        project_id = kwargs.get("project_id") or self.ctx.project_id or ""

        if self.enable_project_context:
            if project_id and self.ctx.db:
                try:
                    await self._memory.restore_from_db(project_id)
                except Exception:
                    pass
        else:
            self._memory._static_context.clear()

        # 确定性执行：直接调用 full_check / selfcheck_list / risk_score 工具，避免 ReAct 漂移
        if self.ctx.tool_registry:
            tender_text = str(kwargs.get("tender_text") or "")
            bid_text = str(kwargs.get("bid_text") or "")
            if (not tender_text or not bid_text) and project_id and self.ctx.db:
                db_tender, db_bid = await self._load_texts_from_db(project_id)
                tender_text = tender_text or db_tender
                bid_text = bid_text or db_bid

            existing_reports: dict[str, Any] = dict(kwargs.get("check_results") or {})
            if project_id and self.ctx.db and not existing_reports:
                try:
                    from services.check.persistence import load_latest_reports

                    existing_reports = await load_latest_reports(self.ctx.db, project_id)
                except Exception:
                    existing_reports = {}

            manual_confirmed_ids = list(kwargs.get("manual_confirmed_ids") or [])

            if tender_text and bid_text:
                full_res = await self.ctx.tool_registry.execute(
                    ToolCallItem(
                        id="final_full_check",
                        function_name="full_check",
                        arguments=json.dumps(
                            {
                                "tender_text": tender_text,
                                "bid_text": bid_text,
                                "check_results": existing_reports,
                                "manual_confirmed_ids": manual_confirmed_ids,
                            },
                            ensure_ascii=False,
                        ),
                    ),
                    agent_name=self.name,
                    ctx=self.ctx,
                )
                if isinstance(full_res, dict) and "error" in full_res:
                    return AgentResult(success=False, error=str(full_res["error"]), data=full_res)
                return AgentResult(success=True, data=full_res)

            # 无完整文本时，基于历史检查报告确定性汇总自查清单与风险评分
            sc_res = await self.ctx.tool_registry.execute(
                ToolCallItem(
                    id="final_selfcheck",
                    function_name="selfcheck_list",
                    arguments=json.dumps(
                        {
                            "check_results": existing_reports,
                            "manual_confirmed_ids": manual_confirmed_ids,
                        },
                        ensure_ascii=False,
                    ),
                ),
                agent_name=self.name,
                ctx=self.ctx,
            )
            rs_res = await self.ctx.tool_registry.execute(
                ToolCallItem(
                    id="final_risk_score",
                    function_name="risk_score",
                    arguments=json.dumps(
                        {"check_results": existing_reports},
                        ensure_ascii=False,
                    ),
                ),
                agent_name=self.name,
                ctx=self.ctx,
            )
            if isinstance(sc_res, dict) and "error" in sc_res and isinstance(rs_res, dict) and "error" in rs_res:
                return AgentResult(
                    success=False,
                    error=f"终审失败: {sc_res['error']}; {rs_res['error']}",
                    data={"selfcheck": sc_res, "risk_score": rs_res},
                )
            return AgentResult(
                success=True,
                data={
                    "selfcheck": sc_res,
                    "risk_score": rs_res,
                    "has_critical_issues": bool(
                        (isinstance(rs_res, dict) and (rs_res.get("veto") or rs_res.get("risk_level") == "high"))
                        or (isinstance(sc_res, dict) and sc_res.get("can_submit") is False)
                    ),
                },
            )

        return await self.think_and_act(
            task,
            max_iterations=kwargs.get("max_iterations", self.default_max_iterations),
        )
