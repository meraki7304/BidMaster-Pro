from __future__ import annotations

from core.skill_engine.base import Skill, SkillContext, SkillResult
from services.check.skills._text_window import (
    extract_keyword_windows,
    validate_non_empty_texts,
)

_VALIDITY_KEYWORDS = (
    "有效期", "投标有效期", "日历天", "保函", "保证金", "资质",
    "证书", "CA", "截止", "有效期限", "失效", "开标之日", "天内有效",
)


class ValidityCheckSkill(Skill):
    name = "validity_check"
    description = "投标有效期核查(废标预防6)"
    category = "check"
    version = "1.1.0"
    triggers = ["有效期", "投标有效期", "有效期核查"]

    async def execute(self, ctx: SkillContext) -> SkillResult:
        tender_text = ctx.parameters.get("tender_text", "")
        bid_text = ctx.parameters.get("bid_text", "")

        err = validate_non_empty_texts(tender_text, bid_text)
        if err:
            return SkillResult(success=False, error=err)

        tender_excerpt = extract_keyword_windows(
            tender_text, _VALIDITY_KEYWORDS, max_chars=8000
        )
        bid_excerpt = extract_keyword_windows(
            bid_text, _VALIDITY_KEYWORDS, max_chars=8000
        )

        messages = [
            {
                "role": "system",
                "content": """你是投标有效期核查专家。核查以下内容：

①投标有效期：投标文件承诺的有效期是否≥招标要求天数
②保函有效期：保函有效期是否覆盖投标有效期+30天
③资质有效期：所有资质证书有效期是否覆盖投标截止日
④CA证书有效期：CA数字证书是否在有效期内

返回JSON:
{
  "checks": [
    {
      "check_type": "bid_validity/guarantee_period/qualification_expiry/ca_expiry",
      "check_name": "检查项名称",
      "required_period": "招标要求",
      "actual_period": "投标文件承诺",
      "status": "pass/fail/warning",
      "detail": "详细说明",
      "suggestion": "修改建议"
    }
  ],
  "summary": {"total": 0, "passed": 0, "failed": 0, "warning": 0},
  "risk_level": "high/medium/low",
  "has_critical_issues": true/false
}""",
            },
            {
                "role": "user",
                "content": f"招标文件：\n{tender_excerpt}\n\n投标文件：\n{bid_excerpt}",
            },
        ]

        result = await ctx.llm.collect_json(messages=messages, temperature=0.1)
        if not isinstance(result, dict):
            result = {}
        checks = result.get("checks", []) if isinstance(result.get("checks"), list) else []
        failed = [c for c in checks if isinstance(c, dict) and c.get("status") == "fail"]
        if failed:
            result["has_critical_issues"] = True
            result["risk_level"] = "high"
        else:
            result.setdefault("has_critical_issues", False)
            result.setdefault("risk_level", "low")

        return SkillResult(
            success=True,
            data=result,
            warnings=[f"有效期核查: {len(failed)}项不通过"] if failed else [],
        )
