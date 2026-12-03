from __future__ import annotations

from core.skill_engine.base import Skill, SkillContext, SkillResult
from services.check.evaluation import (
    EVAL_EVALUATED,
    make_unevaluated_result,
)
from services.check.skills._passage_matcher import (
    extract_starred_lines,
    match_bid_passages_for_items,
    select_relevant_passages,
)

_COMPLIANCE_KEYWORDS = [
    "必须", "应当", "须", "不得", "禁止", "实质性", "废标", "无效", "否决",
    "资格", "资质", "业绩", "项目经理", "社保", "保证金", "有效期",
    "最高限价", "工期", "交货期", "质保期", "验收", "密封", "签字", "盖章", "★", "▲",
]


def _format_analysis_requirements(analysis_ctx: dict) -> tuple[str, list[str]]:
    """将已提炼的招标解读要点整理为合规核查清单与投标检索查询词。"""
    if not isinstance(analysis_ctx, dict) or not analysis_ctx.get("has_analysis"):
        return "", []

    lines: list[str] = []
    queries: list[str] = []

    q_redlines = analysis_ctx.get("qualification_redlines") or []
    if q_redlines:
        lines.append("【资格门槛与废标红线】")
        for item in q_redlines[:25]:
            req = str(item.get("requirement") or "").strip()
            if not req:
                continue
            clause = str(item.get("clause_no") or "")
            cat = str(item.get("category") or "")
            ev = str(item.get("evidence_required") or "")
            tag = "[废标红线]" if item.get("is_disqualification") else f"[{cat or '资格'}]"
            lines.append(f"- {tag} {clause} {req}" + (f"（须提供：{ev}）" if ev else ""))
            queries.append(f"{req} {ev}".strip())

    mandatory_tech = analysis_ctx.get("mandatory_technical") or []
    if mandatory_tech:
        lines.append("【技术/服务实质性及重要参数】")
        prioritized = [m for m in mandatory_tech if m.get("marker") in ("★", "▲", "☆", "△")] + [
            m for m in mandatory_tech if m.get("marker") not in ("★", "▲", "☆", "△")
        ]
        for item in prioritized[:30]:
            req = str(item.get("requirement") or "").strip()
            if not req:
                continue
            marker = str(item.get("marker") or "")
            clause = str(item.get("clause_no") or "")
            ev = str(item.get("evidence_required") or "")
            lines.append(f"- {marker}{clause} {req}" + (f"（证明：{ev}）" if ev else ""))
            queries.append(f"{item.get('module', '')} {req} {ev}".strip())

    commercial = analysis_ctx.get("commercial_contract") or []
    if commercial:
        lines.append("【商务与合同硬指标】")
        for cc in commercial[:15]:
            topic = str(cc.get("topic") or "")
            val = str(cc.get("value") or "")
            detail = str(cc.get("detail") or "")
            clause = str(cc.get("clause_no") or "")
            flag = "[红线]" if cc.get("is_redline") else ""
            desc = f"{topic}：{val} {detail}".strip()
            if desc:
                lines.append(f"- {flag} {clause} {desc}".strip())
                queries.append(desc)

    submission = analysis_ctx.get("submission_format") or []
    if submission:
        lines.append("【签署封装与递交格式要求】")
        for sf in submission[:12]:
            topic = str(sf.get("topic") or "")
            req = str(sf.get("requirement") or "")
            dl = str(sf.get("deadline_or_location") or "")
            clause = str(sf.get("clause_no") or "")
            desc = f"{topic}：{req} {dl}".strip()
            if desc:
                lines.append(f"- {clause} {desc}".strip())
                queries.append(desc)

    # 旧项目仅 15 维度无 _key_points 时的补充
    if not lines:
        clean_dims = analysis_ctx.get("clean_dims") or {}
        for dim_key, label in (
            ("qualification", "资格要求"),
            ("disqualification", "废标条款"),
            ("deposit", "保证金"),
            ("opening", "开标与封装"),
            ("contract", "合同条款"),
        ):
            dim_val = clean_dims.get(dim_key)
            if isinstance(dim_val, dict) and not dim_val.get("error"):
                summary_parts = [f"{k}:{v}" for k, v in dim_val.items() if v and k != "other_fields"]
                if summary_parts:
                    text = "；".join(summary_parts)[:600]
                    lines.append(f"【{label}】{text}")
                    queries.append(text[:200])

    return "\n".join(lines)[:9000], queries


class ComplianceCheckSkill(Skill):
    name = "compliance_check"
    description = "合规性检查"
    category = "check"
    version = "2.0.0"
    triggers = ["合规", "合规性", "硬性要求"]

    async def execute(self, ctx: SkillContext) -> SkillResult:
        tender_text = ctx.parameters.get("tender_text", "")
        bid_text = ctx.parameters.get("bid_text", "")
        analysis_ctx = ctx.parameters.get("analysis_context") or {}

        if not tender_text or not bid_text:
            return SkillResult(success=False, error="招标文件和投标文件内容不能为空")

        structured_reqs, query_items = _format_analysis_requirements(analysis_ctx)

        # 确定性补充全书 ★/▲ 关键词，避免未解读或上传模式漏掉关键硬指标
        starred_hits = extract_starred_lines(tender_text, context_lines=1)
        for hit in starred_hits[:25]:
            query_items.append(hit["line"])

        tender_budget = 12000 if structured_reqs else 18000
        tender_excerpt = select_relevant_passages(
            tender_text,
            keywords=_COMPLIANCE_KEYWORDS,
            budget=tender_budget,
            include_starred=True,
        )

        if not query_items:
            query_items = list(_COMPLIANCE_KEYWORDS)

        bid_excerpt = match_bid_passages_for_items(
            bid_text,
            query_items=query_items,
            budget=18000,
        )

        user_sections = []
        if structured_reqs:
            user_sections.append(f"【已提炼的招标硬性要求清单（必须逐项核查）】\n{structured_reqs}")
        user_sections.append(f"【招标文件关键原文片段（全书智能召回）】\n{tender_excerpt}")
        user_sections.append(f"【投标文件对应响应段落（全书智能召回）】\n{bid_excerpt}")

        messages = [
            {
                "role": "system",
                "content": """你是投标文件合规性检查专家。
请逐条检查投标文件是否实质性满足招标文件的所有硬性要求（包括资格条件、★/▲实质性参数、废标红线、商务限价/保证金/工期/质保期、签字盖章封装等）。

检查原则：
1. 优先覆盖「已提炼的招标硬性要求清单」中的全部核心项，并结合招标原文片段补充遗漏的硬性条款（必须/应当/须/不得/禁止/★/▲）；
2. 在投标文件召回段落中精准定位对应的承诺、参数偏离表、资质证明或报价表述；
3. 严禁臆造投标文件中不存在的内容；确未找到响应的明确标注未响应及缺失影响。

返回JSON:
{
  "total_requirements": 数量,
  "compliant": 数量,
  "partial": 数量,
  "non_compliant": 数量,
  "has_critical_issues": true/false,
  "risk_level": "high/medium/low",
  "items": [
    {
      "id": "CP-001",
      "category": "资格/技术/商务/格式",
      "marker": "★/▲/",
      "requirement": "招标具体要求描述",
      "source_location": "招标文件章节及条款号",
      "response": "投标文件具体响应内容(未找到填未见明确响应)",
      "response_location": "投标文件对应章节/表格位置",
      "status": "compliant/partial/non_compliant",
      "severity": "critical/major/minor",
      "gap_analysis": "偏离与差距分析(合规时简述依据)",
      "suggestion": "具体修改建议"
    }
  ]
}""",
            },
            {"role": "user", "content": "\n\n".join(user_sections)},
        ]

        raw_result = await ctx.llm.collect_json(messages=messages, temperature=0.1)
        if not isinstance(raw_result, dict) or not raw_result:
            reason = "合规性检查：模型返回空结果或非预期 JSON 结构，未完成有效评估"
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
                req_str = str(item.get("requirement") or "").strip()
                raw_status = str(item.get("status") or "").strip().lower()
                if not req_str or not raw_status:
                    continue
                status = raw_status
                if status not in ("compliant", "partial", "non_compliant"):
                    status = "compliant" if status in ("pass", "answered", "ok") else "non_compliant"
                severity = str(item.get("severity") or ("critical" if status == "non_compliant" else "major")).strip().lower()
                if severity not in ("critical", "major", "minor"):
                    severity = "major"
                items.append({
                    "id": str(item.get("id") or f"CP-{idx:03d}"),
                    "category": str(item.get("category") or "合规要求"),
                    "marker": str(item.get("marker") or ("★" if "★" in req_str else "▲" if "▲" in req_str else "")),
                    "requirement": req_str,
                    "source_location": str(item.get("source_location") or item.get("clause_no") or ""),
                    "response": str(item.get("response") or item.get("response_content") or ""),
                    "response_location": str(item.get("response_location") or ""),
                    "status": status,
                    "severity": severity,
                    "gap_analysis": str(item.get("gap_analysis") or ""),
                    "suggestion": str(item.get("suggestion") or ""),
                })

        if not items:
            reason = (
                "合规性检查：模型输出缺少核心核查列表字段 items，未完成有效评估"
                if not isinstance(raw_items, list)
                else "合规性检查：输入非空但未产出有效核查条目，标记为未评估"
            )
            uneval = make_unevaluated_result(reason, base=result, list_field="items")
            uneval["total_requirements"] = 0
            uneval["compliant"] = 0
            uneval["partial"] = 0
            uneval["non_compliant"] = 0
            return SkillResult(success=True, data=uneval, warnings=[reason])

        result["items"] = items
        compliant_cnt = sum(1 for i in items if i["status"] == "compliant")
        partial_cnt = sum(1 for i in items if i["status"] == "partial")
        non_compliant_cnt = sum(1 for i in items if i["status"] == "non_compliant")
        result["total_requirements"] = len(items)
        result["compliant"] = compliant_cnt
        result["partial"] = partial_cnt
        result["non_compliant"] = non_compliant_cnt
        has_critical = non_compliant_cnt > 0 or any(
            i["status"] != "compliant" and (i["severity"] == "critical" or i["marker"] == "★")
            for i in items
        )
        result["has_critical_issues"] = has_critical
        if has_critical:
            result["risk_level"] = "high"
        elif partial_cnt > 0:
            result["risk_level"] = "medium"
        else:
            result["risk_level"] = "low"
        result["evaluation_status"] = EVAL_EVALUATED
        result["can_release"] = not has_critical
        result["gate_passed"] = not has_critical
        result["evidence_count"] = len(items)
        result["coverage"] = {
            "evaluation_status": EVAL_EVALUATED,
            "evidence_count": len(items),
            "evaluated": True,
            "complete": True,
        }

        warnings: list[str] = []
        if result.get("non_compliant", 0) > 0:
            warnings.append(f"发现{result['non_compliant']}项不合规要求")
        if result.get("partial", 0) > 0:
            warnings.append(f"发现{result['partial']}项部分响应/待完善要求")

        return SkillResult(success=True, data=result, warnings=warnings)
