from __future__ import annotations

from core.skill_engine.base import Skill, SkillContext, SkillResult
from services.check.evaluation import EVAL_EVALUATED, make_unevaluated_result
from services.check.skills._passage_matcher import (
    coerce_score,
    match_bid_passages_for_items,
    select_relevant_passages,
)

_SCORING_KEYWORDS = [
    "评分", "评标办法", "评分标准", "评分细则", "分值", "分数", "权重",
    "技术分", "商务分", "价格分", "服务分", "综合评分", "得分", "扣分",
    "加分", "业绩", "资质", "团队", "项目经理", "售后", "培训", "方案",
]


def _format_scoring_checklist(analysis_ctx: dict) -> tuple[str, list[str]]:
    """优先从 _key_points['scoring_points'] 或 scoring_matrix 构建评分核对清单。"""
    scoring_points = analysis_ctx.get("scoring_points") or []
    if not scoring_points:
        return "", []

    lines: list[str] = []
    queries: list[str] = []
    for idx, sp in enumerate(scoring_points[:40], start=1):
        if not isinstance(sp, dict):
            continue
        item = str(sp.get("item") or sp.get("name") or "").strip()
        if not item:
            continue
        cat = str(sp.get("category") or "未分类")
        score = coerce_score(sp.get("score", 0))
        clause = str(sp.get("clause_no") or "")
        criteria = str(sp.get("full_score_criteria") or sp.get("criteria") or "")
        focus = str(sp.get("evidence_or_focus") or "")
        sec = str(sp.get("suggested_section") or "")
        lines.append(
            f"{idx}. [{cat}] {item}（{score:g}分）{clause}"
            + (f" | 满分标准：{criteria}" if criteria else "")
            + (f" | 佐证/抓手：{focus}" if focus else "")
        )
        queries.append(f"{item} {criteria[:80]} {focus[:60]} {sec}".strip())

    return "\n".join(lines)[:9000], queries


class CrossCheckSkill(Skill):
    name = "cross_check"
    description = "交叉比对(C-06): 投标文件与招标评分标准逐项比对"
    category = "check"
    version = "2.0.0"
    triggers = ["交叉比对", "逐项比对", "评分项对照"]

    async def execute(self, ctx: SkillContext) -> SkillResult:
        tender_text = ctx.parameters.get("tender_text", "")
        bid_text = ctx.parameters.get("bid_text", "")
        analysis_ctx = ctx.parameters.get("analysis_context") or {}

        if not tender_text or not bid_text:
            return SkillResult(success=False, error="招标文件和投标文件内容不能为空")

        scoring_checklist, query_items = _format_scoring_checklist(analysis_ctx)

        tender_budget = 10000 if scoring_checklist else 18000
        tender_excerpt = select_relevant_passages(
            tender_text,
            keywords=_SCORING_KEYWORDS,
            budget=tender_budget,
            include_starred=False,
        )

        if not query_items:
            query_items = list(_SCORING_KEYWORDS)

        bid_excerpt = match_bid_passages_for_items(
            bid_text,
            query_items=query_items,
            budget=18000,
        )

        user_parts = []
        if scoring_checklist:
            user_parts.append(f"【已提炼的招标评分细则清单（必须逐项比对）】\n{scoring_checklist}")
        user_parts.append(f"【招标文件评标办法与评分标准原文（全书智能召回）】\n{tender_excerpt}")
        user_parts.append(f"【投标文件对应应答段落（全书智能召回）】\n{bid_excerpt}")

        messages = [
            {
                "role": "system",
                "content": """你是投标文件与招标评分标准交叉比对专家。请逐项比对投标文件是否充分响应招标文件的每一条评分标准：

比对步骤：
1. 覆盖招标评分细则清单及评分标准原文中的所有评分项（技术、商务、价格、服务等）；
2. 对每个评分项，在投标文件全书召回段落中精准查找对应的应答内容、方案亮点与佐证材料；
3. 对照满分标准逐项判断响应状态并评估潜在失分风险。

响应状态定义：
- answered: 投标文件中有完整、明确且贴合满分标准的响应内容及必要佐证
- partial: 投标文件中有部分响应，但深度不足、指标不明确或缺少满分所需佐证材料
- missing: 投标文件中未找到对应响应内容

返回JSON:
{
  "total_items": 数量,
  "answered": 数量,
  "partial": 数量,
  "missing": 数量,
  "coverage_rate": "85.0%",
  "has_missing_items": false,
  "has_critical_issues": false,
  "risk_level": "high/medium/low",
  "items": [
    {
      "seq": 1,
      "category": "技术/商务/价格/服务",
      "scoring_item": "评分项名称",
      "score": 10.0,
      "source_location": "招标文件评分条款位置",
      "scoring_criteria": "满分评分标准描述",
      "response_status": "answered/partial/missing",
      "response_content": "投标文件中的响应内容摘要(missing时为null)",
      "response_location": "响应内容在投标文件中的章节位置",
      "gap_analysis": "差距分析与预计失分原因",
      "suggestion": "针对性补充提分建议"
    }
  ],
  "risk_assessment": {
    "total_score": 100.0,
    "missing_score": 0.0,
    "partial_score": 0.0,
    "max_obtainable_score": 100.0
  }
}""",
            },
            {"role": "user", "content": "\n\n".join(user_parts)},
        ]

        raw_result = await ctx.llm.collect_json(messages=messages, temperature=0.1)
        if not isinstance(raw_result, dict) or not raw_result:
            reason = "评分项交叉比对：模型返回空结果或非预期 JSON 结构，未完成有效评估"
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
                scoring_name = str(item.get("scoring_item") or item.get("item") or item.get("name") or "").strip()
                raw_resp = str(item.get("response_status") or item.get("status") or "").strip().lower()
                if not scoring_name or not raw_resp:
                    continue
                resp_status = raw_resp
                if resp_status in ("compliant", "pass", "full"):
                    resp_status = "answered"
                elif resp_status in ("non_compliant", "fail", "unanswered", "absent"):
                    resp_status = "missing"
                elif resp_status not in ("answered", "partial", "missing"):
                    resp_status = "partial"

                score = coerce_score(item.get("score", item.get("weight", 0)))
                severity = (
                    "critical" if resp_status == "missing" and score >= 5
                    else ("major" if resp_status in ("missing", "partial") else "minor")
                )
                items.append({
                    "seq": item.get("seq", idx),
                    "category": str(item.get("category") or "未分类"),
                    "scoring_item": scoring_name,
                    "score": score,
                    "source_location": str(item.get("source_location") or item.get("clause_no") or ""),
                    "scoring_criteria": str(item.get("scoring_criteria") or item.get("criteria") or ""),
                    "response_status": resp_status,
                    "status": resp_status,
                    "severity": severity,
                    "response_content": item.get("response_content") if resp_status != "missing" else (item.get("response_content") or None),
                    "response_location": str(item.get("response_location") or ""),
                    "gap_analysis": str(item.get("gap_analysis") or ""),
                    "suggestion": str(item.get("suggestion") or ""),
                })

        if not items:
            reason = (
                "评分项交叉比对：模型输出缺少核心核查列表字段 items，未完成有效评估"
                if not isinstance(raw_items, list)
                else "评分项交叉比对：输入非空但未产出有效评分比对条目，标记为未评估"
            )
            uneval = make_unevaluated_result(reason, base=result, list_field="items")
            uneval["total_items"] = 0
            uneval["answered"] = 0
            uneval["partial"] = 0
            uneval["missing"] = 0
            uneval["coverage_rate"] = "0.0%"
            uneval["has_missing_items"] = False
            return SkillResult(success=True, data=uneval, warnings=[reason])

        result["items"] = items
        answered_cnt = sum(1 for i in items if i["response_status"] == "answered")
        partial_cnt = sum(1 for i in items if i["response_status"] == "partial")
        missing_cnt = sum(1 for i in items if i["response_status"] == "missing")
        total_cnt = len(items)
        total_score = round(sum(i["score"] for i in items), 2)
        missing_score = round(sum(i["score"] for i in items if i["response_status"] == "missing"), 2)
        partial_score = round(sum(i["score"] * 0.5 for i in items if i["response_status"] == "partial"), 2)
        max_obtainable = round(max(0.0, total_score - missing_score), 2)
        cov_pct = round((answered_cnt + partial_cnt * 0.5) / max(total_cnt, 1) * 100, 1)

        result["total_items"] = total_cnt
        result["answered"] = answered_cnt
        result["partial"] = partial_cnt
        result["missing"] = missing_cnt
        result["coverage_rate"] = f"{cov_pct}%"
        result["has_missing_items"] = missing_cnt > 0
        result["risk_assessment"] = {
            "total_score": total_score,
            "missing_score": missing_score,
            "partial_score": partial_score,
            "max_obtainable_score": max_obtainable,
        }
        result["has_critical_issues"] = missing_cnt > 0 or missing_score >= 10.0
        if result["has_critical_issues"]:
            result["risk_level"] = "high"
        elif partial_cnt > 0:
            result["risk_level"] = "medium"
        else:
            result["risk_level"] = "low"
        result["evaluation_status"] = EVAL_EVALUATED
        result["can_release"] = not result["has_critical_issues"]
        result["gate_passed"] = not result["has_critical_issues"]
        result["evidence_count"] = total_cnt
        result["coverage"] = {
            "evaluation_status": EVAL_EVALUATED,
            "evidence_count": total_cnt,
            "evaluated": True,
            "complete": True,
        }

        warnings: list[str] = []
        if result.get("missing", 0) > 0:
            miss_pts = result.get("risk_assessment", {}).get("missing_score", 0)
            warnings.append(f"发现{result['missing']}项评分标准未响应，预计直接失分约{miss_pts}分")

        return SkillResult(success=True, data=result, warnings=warnings)
