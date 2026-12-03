from __future__ import annotations

from core.skill_engine.base import Skill, SkillContext, SkillResult
from services.check.evaluation import EVAL_EVALUATED, make_unevaluated_result
from services.check.skills._text_window import (
    extract_keyword_windows,
    validate_non_empty_texts,
)

_AI_TEXT_KEYWORDS = (
    "项目名称", "项目编号", "有限公司", "投标总价", "承诺", "日期",
    "法定代表人", "技术方案", "售后服务", "XX", "待补", "详见",
)


class AITextCheckSkill(Skill):
    name = "ai_text_check"
    description = "AI文本检查(C-07): 拼写/标点/实体识别"
    category = "check"
    version = "1.1.0"
    triggers = ["文本检查", "拼写检查", "标点检查", "错别字"]

    async def execute(self, ctx: SkillContext) -> SkillResult:
        bid_text = ctx.parameters.get("bid_text", "")
        err = validate_non_empty_texts(bid_text=bid_text, require_tender=False, require_bid=True)
        if err:
            return SkillResult(success=False, error=err)

        bid_excerpt = extract_keyword_windows(bid_text, _AI_TEXT_KEYWORDS, max_chars=10000)

        messages = [
            {
                "role": "system",
                "content": """你是投标文件文本质量检查专家。对投标文件进行以下三类检查：

1. 拼写检查(spelling): 错别字、同音字混淆、形近字错误
2. 标点检查(punctuation): 标点符号误用、中英文标点混用、缺失标点、多余标点
3. 实体识别(entity): 人名、公司名、项目名、日期、金额等关键实体是否前后一致、是否正确

检查要求：
- 逐段扫描文本，不遗漏任何问题
- 对每个问题给出准确位置描述
- 提供具体的修改建议

返回JSON:
{
  "total_issues": 数量,
  "by_type": {
    "spelling": 数量,
    "punctuation": 数量,
    "entity": 数量
  },
  "issues": [
    {
      "type": "spelling/punctuation/entity",
      "original": "原文内容",
      "location": "位置描述(如: 第3段第2行)",
      "description": "问题描述",
      "suggestion": "修改建议",
      "severity": "high/medium/low"
    }
  ],
  "overall_quality": "excellent/good/fair/poor"
}""",
            },
            {
                "role": "user",
                "content": f"请检查以下投标文件文本：\n\n{bid_excerpt}",
            },
        ]

        raw_result = await ctx.llm.collect_json(messages=messages, temperature=0.1)
        if not isinstance(raw_result, dict) or not raw_result:
            reason = "AI文本检查：模型返回空结果或非预期 JSON 结构，未完成有效评估"
            return SkillResult(
                success=True,
                data=make_unevaluated_result(reason, list_field="issues"),
                warnings=[reason],
            )
        result = dict(raw_result)

        raw_issues = result.get("issues")
        if not isinstance(raw_issues, list):
            reason = "AI文本检查：模型输出缺少核心列表字段 issues，未完成有效评估"
            return SkillResult(
                success=True,
                data=make_unevaluated_result(reason, base=result, list_field="issues"),
                warnings=[reason],
            )

        valid_issues = [
            i for i in raw_issues
            if isinstance(i, dict)
            and any(str(i.get(k) or "").strip() for k in ("description", "original", "type"))
        ]
        if len(raw_issues) > 0 and not valid_issues:
            reason = "AI文本检查：issues 列表项结构无效，未完成有效评估"
            return SkillResult(
                success=True,
                data=make_unevaluated_result(reason, base=result, list_field="issues"),
                warnings=[reason],
            )

        overall_quality = str(result.get("overall_quality") or "").strip().lower()
        by_type = result.get("by_type")
        total_issues_raw = result.get("total_issues")
        has_zero_issue_evidence = (
            overall_quality in ("excellent", "good", "fair", "poor")
            and (
                (isinstance(by_type, dict) and any(k in by_type for k in ("spelling", "punctuation", "entity")))
                or (isinstance(total_issues_raw, (int, float)) and not isinstance(total_issues_raw, bool))
            )
        )
        if not valid_issues and not has_zero_issue_evidence:
            reason = "AI文本检查：返回 0 条问题但缺少 overall_quality 或 by_type/total_issues 评估证据，标记为未评估"
            return SkillResult(
                success=True,
                data=make_unevaluated_result(reason, base=result, list_field="issues"),
                warnings=[reason],
            )

        result["issues"] = valid_issues
        result["total_issues"] = len(valid_issues)
        high_severity = [
            i for i in valid_issues
            if str(i.get("severity") or "").strip().lower() in ("high", "critical")
        ]
        medium_severity = [
            i for i in valid_issues
            if str(i.get("severity") or "").strip().lower() == "medium"
        ]
        if high_severity or overall_quality == "poor":
            result["has_critical_issues"] = True
            result["risk_level"] = "high"
        elif medium_severity or overall_quality == "fair":
            result["has_critical_issues"] = False
            result["risk_level"] = "medium"
        else:
            result["has_critical_issues"] = False
            result["risk_level"] = "low"

        evidence_count = max(len(valid_issues), 1)
        result["evaluation_status"] = EVAL_EVALUATED
        result["can_release"] = not result["has_critical_issues"]
        result["gate_passed"] = not result["has_critical_issues"]
        result["evidence_count"] = evidence_count
        result["coverage"] = {
            "evaluation_status": EVAL_EVALUATED,
            "evidence_count": evidence_count,
            "evaluated": True,
            "complete": True,
        }

        return SkillResult(success=True, data=result)
