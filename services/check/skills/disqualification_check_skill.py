from __future__ import annotations

import re

from core.skill_engine.base import Skill, SkillContext, SkillResult
from services.check.evaluation import EVAL_EVALUATED, make_unevaluated_result
from services.check.skills._passage_matcher import (
    match_bid_passages_for_items,
    select_relevant_passages,
)

_DQ_KEYWORDS = [
    "废标", "无效标", "无效投标", "否决投标", "否决", "一票否决", "不予受理",
    "拒绝", "实质性", "资格审查", "最高限价", "超过预算", "投标保证金",
    "投标有效期", "签字", "盖章", "骑缝章", "密封", "联合体", "★",
]


def _normalize_clause_list(raw_clauses: list) -> list[dict]:
    """安全归一化外部传入或 Analysis 提取的废标条款（兼容 str 与 dict）。"""
    out: list[dict] = []
    seen: set[str] = set()
    for entry in raw_clauses or []:
        if isinstance(entry, str):
            content = entry.strip()
            clause_id = ""
            clause_no = ""
            evidence = ""
            consequence = "废标/无效标"
            severity = "critical"
        elif isinstance(entry, dict):
            content = str(
                entry.get("content")
                or entry.get("requirement")
                or entry.get("description")
                or entry.get("clause")
                or ""
            ).strip()
            clause_id = str(entry.get("id") or entry.get("clause_id") or "")
            clause_no = str(entry.get("clause_no") or entry.get("clause_number") or "")
            evidence = str(entry.get("evidence_required") or "")
            consequence = str(entry.get("consequence") or "废标/无效标")
            severity = str(entry.get("severity") or "critical")
        else:
            continue

        if not content:
            continue
        norm = re.sub(r"\s+", "", content)[:55]
        if norm in seen:
            continue
        seen.add(norm)
        out.append({
            "id": clause_id or f"DQ-{len(out) + 1:03d}",
            "clause_no": clause_no,
            "content": content,
            "evidence_required": evidence,
            "consequence": consequence,
            "severity": severity if severity in ("critical", "warning") else "critical",
        })
    return out


class DisqualificationCheckSkill(Skill):
    name = "disqualification_check"
    description = "废标项检查"
    category = "check"
    version = "2.0.0"
    triggers = ["废标", "废标项"]

    async def execute(self, ctx: SkillContext) -> SkillResult:
        tender_text = ctx.parameters.get("tender_text", "")
        bid_text = ctx.parameters.get("bid_text", "")
        raw_dq = ctx.parameters.get("disqualification_clauses") or []
        analysis_ctx = ctx.parameters.get("analysis_context") or {}

        if not bid_text:
            return SkillResult(success=False, error="投标文件内容不能为空")

        combined_raw = list(raw_dq) + list(analysis_ctx.get("disqualification_clauses") or [])
        dq_clauses = _normalize_clause_list(combined_raw)

        # 未预提炼废标条款（如上传模式或旧解读缺失）时，从全书智能召回并提炼
        if not dq_clauses and tender_text:
            tender_dq_excerpt = select_relevant_passages(
                tender_text,
                keywords=_DQ_KEYWORDS,
                budget=18000,
                include_starred=True,
            )
            extract_messages = [
                {
                    "role": "system",
                    "content": """你是招标文件废标条款提取专家。请从招标文件全书召回段落中提取所有会导致废标、无效标、否决投标或资格审查不通过的红线条款。
返回JSON:
{
  "clauses": [
    {
      "id": "DQ-001",
      "clause_no": "招标文件条款号/章节",
      "content": "废标条款完整内容",
      "evidence_required": "所需证明材料(如有)",
      "consequence": "不满足后果",
      "severity": "critical/warning"
    }
  ]
}""",
                },
                {"role": "user", "content": f"招标文件废标及实质性相关片段：\n{tender_dq_excerpt}"},
            ]
            extract_result = await ctx.llm.collect_json(messages=extract_messages, temperature=0.1)
            if isinstance(extract_result, dict):
                dq_clauses = _normalize_clause_list(extract_result.get("clauses", []))

        dq_lines = []
        query_items = []
        for c in dq_clauses[:40]:
            loc = f"({c['clause_no']}) " if c.get("clause_no") else ""
            ev = f" [须提供:{c['evidence_required']}]" if c.get("evidence_required") else ""
            dq_lines.append(f"- [{c['id']}] {loc}{c['content']}{ev}")
            query_items.append(f"{c['content']} {c.get('evidence_required', '')}".strip())

        dq_text = "\n".join(dq_lines) if dq_lines else "（请结合下方招标原文自行识别废标红线条款）"

        # 若仅有少量预提炼条款，附带招标红线原文避免漏查
        extra_tender_excerpt = ""
        if tender_text and len(dq_clauses) < 5:
            extra_tender_excerpt = select_relevant_passages(
                tender_text,
                keywords=_DQ_KEYWORDS,
                budget=8000,
                include_starred=True,
            )

        if not query_items:
            query_items = list(_DQ_KEYWORDS)
        bid_excerpt = match_bid_passages_for_items(
            bid_text,
            query_items=query_items,
            budget=18000,
        )

        user_parts = [f"【招标文件废标红线条款清单】\n{dq_text}"]
        if extra_tender_excerpt:
            user_parts.append(f"【招标文件废标相关补充原文】\n{extra_tender_excerpt}")
        user_parts.append(f"【投标文件对应响应段落（全书智能召回）】\n{bid_excerpt}")

        messages = [
            {
                "role": "system",
                "content": """你是废标风险检查专家。
请逐条检查投标文件是否完整、明确地响应了招标文件的所有废标红线条款，并核查是否满足对应的证明材料要求。

返回JSON:
{
  "total_clauses": 数量,
  "fully_responded": 数量,
  "partial": 数量,
  "missing": 数量,
  "has_critical_issues": true/false,
  "risk_level": "high/medium/low",
  "items": [
    {
      "clause_id": "DQ-001",
      "source_location": "招标文件条款号",
      "clause_content": "废标条款完整内容",
      "response_found": true/false,
      "response_content": "投标文件中找到的响应内容(缺失则写未找到明确响应)",
      "response_location": "投标文件对应位置",
      "response_quality": "明确/模糊/缺失",
      "status": "compliant/partial/non_compliant",
      "severity": "critical/major/minor",
      "risk_level": "high/medium/low",
      "gap_analysis": "废标风险与差距分析",
      "suggestion": "具体整改建议"
    }
  ]
}""",
            },
            {"role": "user", "content": "\n\n".join(user_parts)},
        ]

        raw_result = await ctx.llm.collect_json(messages=messages, temperature=0.1)
        if not isinstance(raw_result, dict) or not raw_result:
            reason = "废标项检查：模型返回空结果或非预期 JSON 结构，未完成有效评估"
            return SkillResult(
                success=True,
                data=make_unevaluated_result(reason, list_field="items"),
                warnings=[reason],
            )
        result = dict(raw_result)

        raw_items = result.get("items")
        items: list[dict] = []
        if isinstance(raw_items, list):
            for idx, item in enumerate(raw_items, start=1):
                if not isinstance(item, dict):
                    continue
                clause_content = str(item.get("clause_content") or item.get("requirement") or "").strip()
                item_risk = str(item.get("risk_level") or "").strip().lower()
                quality = str(item.get("response_quality") or "").strip()
                resp_found = item.get("response_found")
                status = str(item.get("status") or "").strip().lower()
                if not clause_content or (
                    not status and item_risk not in ("high", "medium", "low") and resp_found is None and not quality
                ):
                    continue

                if not status:
                    if item_risk == "high" or resp_found is False or quality == "缺失":
                        status = "non_compliant"
                    elif item_risk == "medium" or quality == "模糊":
                        status = "partial"
                    else:
                        status = "compliant"
                elif status not in ("compliant", "partial", "non_compliant"):
                    status = "compliant" if status in ("pass", "answered") else "non_compliant"

                if item_risk not in ("high", "medium", "low"):
                    item_risk = "high" if status == "non_compliant" else ("medium" if status == "partial" else "low")
                if resp_found is None:
                    resp_found = status != "non_compliant"
                if not quality:
                    quality = "明确" if status == "compliant" else ("模糊" if status == "partial" else "缺失")

                items.append({
                    "clause_id": str(item.get("clause_id") or f"DQ-{idx:03d}"),
                    "source_location": str(item.get("source_location") or item.get("clause_no") or ""),
                    "clause_content": clause_content,
                    "requirement": clause_content,
                    "response_found": bool(resp_found),
                    "response_content": str(item.get("response_content") or item.get("response") or ""),
                    "response_location": str(item.get("response_location") or ""),
                    "response_quality": quality,
                    "status": status,
                    "severity": "critical" if item_risk == "high" else ("major" if item_risk == "medium" else "minor"),
                    "risk_level": item_risk,
                    "gap_analysis": str(item.get("gap_analysis") or ""),
                    "suggestion": str(item.get("suggestion") or ""),
                })

        if not items:
            reason = (
                "废标项检查：模型输出缺少核心核查列表字段 items，未完成有效评估"
                if not isinstance(raw_items, list)
                else "废标项检查：输入非空但未产出有效废标条款核查条目，标记为未评估"
            )
            uneval = make_unevaluated_result(reason, base=result, list_field="items")
            uneval["total_clauses"] = len(dq_clauses)
            uneval["fully_responded"] = 0
            uneval["partial"] = 0
            uneval["missing"] = 0
            return SkillResult(success=True, data=uneval, warnings=[reason])

        result["items"] = items
        high_risk = [i for i in items if i["risk_level"] == "high" or i["status"] == "non_compliant"]
        medium_risk = [i for i in items if i["risk_level"] == "medium" or i["status"] == "partial"]

        result["total_clauses"] = len(items)
        result["fully_responded"] = sum(1 for i in items if i["status"] == "compliant")
        result["partial"] = len(medium_risk)
        result["missing"] = len(high_risk)
        result["has_critical_issues"] = len(high_risk) > 0
        if high_risk:
            result["risk_level"] = "high"
        elif medium_risk:
            result["risk_level"] = "medium"
        else:
            result["risk_level"] = "low"
        result["evaluation_status"] = EVAL_EVALUATED
        result["can_release"] = not result["has_critical_issues"]
        result["gate_passed"] = not result["has_critical_issues"]
        result["evidence_count"] = len(items)
        result["coverage"] = {
            "evaluation_status": EVAL_EVALUATED,
            "evidence_count": len(items),
            "evaluated": True,
            "complete": True,
        }

        return SkillResult(
            success=True,
            data=result,
            warnings=[f"发现{len(high_risk)}项高风险废标项"] if high_risk else [],
        )
