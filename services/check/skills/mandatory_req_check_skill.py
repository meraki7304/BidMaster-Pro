from __future__ import annotations

import re

from core.skill_engine.base import Skill, SkillContext, SkillResult
from services.check.evaluation import (
    EVAL_EVALUATED,
    EVAL_NOT_APPLICABLE,
    make_not_applicable_result,
    make_unevaluated_result,
)
from services.check.skills._passage_matcher import (
    extract_starred_lines,
    match_bid_passages_for_items,
    select_relevant_passages,
)

_MANDATORY_KEYWORDS = [
    "★", "▲", "☆", "△", "※", "实质性", "强制性", "技术参数", "技术要求",
    "规格指标", "偏离", "负偏离", "核心指标", "检测报告", "CMA", "CNAS", "彩页",
]


def _build_mandatory_checklist(tender_text: str, analysis_ctx: dict) -> list[dict]:
    """合并已解读的 mandatory_technical 与全书确定性扫描出的所有 ★/▲/☆/△/※ 条款。"""
    checklist: list[dict] = []
    seen: set[str] = set()

    def _add(entry: dict) -> None:
        req = str(entry.get("requirement") or "").strip()
        if not req:
            return
        norm = re.sub(r"\s+", "", req)[:50]
        if norm in seen:
            return
        seen.add(norm)
        checklist.append(entry)

    # 1) 来自 Analysis._key_points["mandatory_technical"] 或 clean_dims["technical"]
    for idx, mt in enumerate(analysis_ctx.get("mandatory_technical") or [], start=1):
        if not isinstance(mt, dict):
            continue
        req = str(mt.get("requirement") or "").strip()
        if not req:
            continue
        marker = str(mt.get("marker") or ("★" if "★" in req else "▲" if "▲" in req else ""))
        _add({
            "param_id": str(mt.get("id") or f"MP-{idx:03d}"),
            "clause_no": str(mt.get("clause_no") or ""),
            "module": str(mt.get("module") or ""),
            "marker": marker,
            "requirement": req,
            "evidence_required": str(mt.get("evidence_required") or ""),
            "category": "技术",
        })

    # 2) 全书确定性扫描所有 ★/▲/☆/△/※ 行，确保 100% 不漏项
    starred_hits = extract_starred_lines(tender_text, context_lines=1)
    for hit in starred_hits:
        line_text = hit["line"]
        # 若已有高度相似条目被 Analysis 收录则去重
        norm_line = re.sub(r"\s+", "", line_text)
        if any((s and (s in norm_line or norm_line[:40] in s)) for s in seen):
            continue
        _add({
            "param_id": f"MP-{len(checklist) + 1:03d}",
            "clause_no": hit.get("section") or f"第{hit['line_no']}行",
            "module": "",
            "marker": hit["marker"],
            "requirement": line_text,
            "evidence_required": "",
            "category": "技术",
        })

    return checklist


class MandatoryReqCheckSkill(Skill):
    name = "mandatory_req_check"
    description = "实质性要求对照表(废标预防5)"
    category = "check"
    version = "2.0.0"
    triggers = ["实质性要求对照", "★参数对照", "强制性参数检查"]

    async def execute(self, ctx: SkillContext) -> SkillResult:
        tender_text = ctx.parameters.get("tender_text", "")
        bid_text = ctx.parameters.get("bid_text", "")
        analysis_ctx = ctx.parameters.get("analysis_context") or {}

        if not tender_text or not bid_text:
            return SkillResult(success=False, error="招标文件和投标文件内容不能为空")

        checklist = _build_mandatory_checklist(tender_text, analysis_ctx)
        deterministic_hits = extract_starred_lines(tender_text, context_lines=1)

        checklist_lines: list[str] = []
        query_items: list[str] = []
        for item in checklist[:50]:
            marker = item["marker"] or "实质性"
            clause = item["clause_no"]
            mod = f"[{item['module']}] " if item.get("module") else ""
            ev = f"（佐证：{item['evidence_required']}）" if item.get("evidence_required") else ""
            checklist_lines.append(
                f"- [{item['param_id']}] {marker} {clause} {mod}{item['requirement']}{ev}"
            )
            query_items.append(f"{item.get('module', '')} {item['requirement']} {item.get('evidence_required', '')}".strip())

        tender_budget = 10000 if checklist_lines else 18000
        tender_excerpt = select_relevant_passages(
            tender_text,
            keywords=_MANDATORY_KEYWORDS,
            budget=tender_budget,
            include_starred=True,
        )

        query_items.extend([
            "技术参数偏离表", "技术规格偏离表", "点对点应答", "实质性要求响应",
            "检测报告", "CMA", "CNAS", "彩页", "承诺函",
        ])
        bid_excerpt = match_bid_passages_for_items(
            bid_text,
            query_items=query_items,
            budget=18000,
        )

        user_parts = []
        if checklist_lines:
            user_parts.append(
                f"【全书确定性提取的 ★/▲ 实质性要求核对清单（共{len(checklist)}项，必须逐条核查）】\n"
                + "\n".join(checklist_lines)
            )
        user_parts.append(f"【招标文件相关原文片段（含全书 ★/▲ 上下文）】\n{tender_excerpt}")
        user_parts.append(f"【投标文件对应响应段落（全书智能召回）】\n{bid_excerpt}")

        messages = [
            {
                "role": "system",
                "content": """你是实质性要求（★/▲参数）逐条对照检查专家。请对招标文件中的全部 ★ 实质性条款与 ▲ 重要参数进行点对点核查：

核查要求：
1. 覆盖核对清单中的每一条 ★/▲ 参数（以及招标原文片段中补充发现的实质性要求），不得遗漏；
2. 在投标文件召回段落中查找对应的技术参数偏离表、功能指标描述、检测报告或承诺函；
3. 精准判断每项属于：明确响应(compliant)、模糊表述/缺少佐证(vague/partial)、负偏离或未响应(non_compliant)；
4. ★ 项出现未响应、负偏离或缺少明确要求的检测报告/佐证时，severity 必须判为 critical。

返回JSON:
{
  "total_mandatory": 0,
  "fully_responded": 0,
  "negative_deviation": 0,
  "vague_response": 0,
  "missing": 0,
  "items": [
    {
      "param_id": "MP-001",
      "requirement": "★强制性参数完整要求描述",
      "source_location": "招标文件条款号/章节",
      "marker": "★",
      "category": "技术/商务/资质",
      "evidence_required": "所需佐证材料(无则空字符串)",
      "response_found": true,
      "response_content": "投标文件中的具体响应内容",
      "response_location": "投标文件对应章节/偏离表位置",
      "response_quality": "明确响应/模糊表述/未响应/负偏离",
      "status": "compliant/non_compliant/partial/vague",
      "severity": "critical/major/minor",
      "gap_analysis": "偏离与差距分析",
      "suggestion": "具体修改建议"
    }
  ],
  "has_critical_issues": false,
  "risk_level": "high/medium/low"
}""",
            },
            {"role": "user", "content": "\n\n".join(user_parts)},
        ]

        raw_result = await ctx.llm.collect_json(messages=messages, temperature=0.1)
        if not isinstance(raw_result, dict) or not raw_result:
            reason = "★▲参数对照：模型返回空结果或非预期 JSON 结构，未完成有效评估"
            uneval = make_unevaluated_result(reason, list_field="items")
            uneval["deterministic_starred_count"] = len(deterministic_hits)
            return SkillResult(success=True, data=uneval, warnings=[reason])
        result = dict(raw_result)

        raw_items = result.get("items")
        items: list[dict] = []
        if isinstance(raw_items, list):
            for idx, item in enumerate(raw_items, start=1):
                if not isinstance(item, dict):
                    continue
                req = str(item.get("requirement") or "").strip()
                raw_status = str(item.get("status") or "").strip().lower()
                if not req or not raw_status:
                    continue
                marker = str(item.get("marker") or ("★" if "★" in req else "▲" if "▲" in req else ""))
                status = raw_status
                if status not in ("compliant", "non_compliant", "partial", "vague"):
                    status = "compliant" if status in ("pass", "answered") else "non_compliant"
                quality = str(item.get("response_quality") or "")
                if not quality:
                    quality = {
                        "compliant": "明确响应",
                        "vague": "模糊表述",
                        "partial": "模糊表述",
                        "non_compliant": "未响应" if not item.get("response_found") else "负偏离",
                    }.get(status, "模糊表述")
                severity = str(item.get("severity") or "").strip().lower()
                if severity not in ("critical", "major", "minor"):
                    if marker == "★" and status != "compliant":
                        severity = "critical"
                    elif status == "non_compliant":
                        severity = "critical" if marker != "▲" else "major"
                    elif status in ("partial", "vague"):
                        severity = "major"
                    else:
                        severity = "minor"
                items.append({
                    "param_id": str(item.get("param_id") or f"MP-{idx:03d}"),
                    "requirement": req,
                    "source_location": str(item.get("source_location") or item.get("clause_no") or ""),
                    "marker": marker,
                    "category": str(item.get("category") or "技术"),
                    "evidence_required": str(item.get("evidence_required") or ""),
                    "response_found": bool(item.get("response_found", status == "compliant")),
                    "response_content": str(item.get("response_content") or item.get("response") or ""),
                    "response_location": str(item.get("response_location") or ""),
                    "response_quality": quality,
                    "status": status,
                    "severity": severity,
                    "gap_analysis": str(item.get("gap_analysis") or ""),
                    "suggestion": str(item.get("suggestion") or ""),
                })

        if not items:
            na_declared = (
                str(result.get("evaluation_status") or "").strip().lower() == EVAL_NOT_APPLICABLE
                or result.get("applicable") is False
            )
            na_reason = str(
                result.get("not_applicable_reason") or result.get("reason") or ""
            ).strip()
            if na_declared and len(na_reason) >= 4 and len(deterministic_hits) == 0 and len(checklist) == 0:
                na_data = make_not_applicable_result(na_reason, base=result, list_field="items")
                na_data["deterministic_starred_count"] = 0
                return SkillResult(success=True, data=na_data, warnings=[])

            reason = (
                "★▲参数对照：模型输出缺少核心核查列表字段 items，未完成有效评估"
                if not isinstance(raw_items, list)
                else "★▲参数对照：输入非空但未产出有效参数对照条目，标记为未评估"
            )
            uneval = make_unevaluated_result(reason, base=result, list_field="items")
            uneval["deterministic_starred_count"] = len(deterministic_hits)
            uneval["total_mandatory"] = 0
            uneval["fully_responded"] = 0
            uneval["negative_deviation"] = 0
            uneval["vague_response"] = 0
            uneval["missing"] = 0
            return SkillResult(success=True, data=uneval, warnings=[reason])

        result["items"] = items
        result["deterministic_starred_count"] = len(deterministic_hits)

        fully = sum(1 for i in items if i["status"] == "compliant")
        neg_dev = sum(
            1 for i in items
            if i["status"] == "non_compliant" and ("负偏离" in i["response_quality"] or i["response_found"])
        )
        missing_cnt = sum(
            1 for i in items
            if i["status"] == "non_compliant" and not i["response_found"] and "负偏离" not in i["response_quality"]
        )
        vague_cnt = sum(1 for i in items if i["status"] in ("vague", "partial"))
        critical = [
            i for i in items
            if i["status"] != "compliant" and (i["severity"] == "critical" or i["marker"] == "★")
        ]

        result["total_mandatory"] = len(items)
        result["fully_responded"] = fully
        result["negative_deviation"] = neg_dev
        result["vague_response"] = vague_cnt
        result["missing"] = missing_cnt
        result["has_critical_issues"] = len(critical) > 0 or (neg_dev + missing_cnt) > 0
        if result["has_critical_issues"]:
            result["risk_level"] = "high"
        elif vague_cnt > 0:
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

        warnings: list[str] = []
        if critical:
            warnings.append(f"发现{len(critical)}项★▲实质性参数存在严重风险或未满足")
        elif neg_dev + missing_cnt > 0:
            warnings.append(f"发现{neg_dev + missing_cnt}项强制性参数未响应或负偏离")

        return SkillResult(success=True, data=result, warnings=warnings)
