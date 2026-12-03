from __future__ import annotations

import asyncio

from core.skill_engine.base import Skill, SkillContext, SkillResult
from services.interpret.skills.key_points_skill import build_topic_context, verify_items_sources

_RISK_KEYWORDS = [
    "排他", "指定", "品牌", "型号", "专利", "专有", "唯一", "原厂", "授权",
    "售后服务承诺函", "地域", "本地", "驻点", "注册地", "倾向", "特定",
    "★", "▲", "☆", "△", "※", "废标", "无效标", "否决投标", "实质性",
    "评分", "评标", "分值", "权重", "加分", "主观",
    "工期", "交货期", "付款", "垫资", "质保", "违约", "罚则", "保证金",
    "资质", "业绩", "注册资金", "社保", "最高限价", "不退还", "无条件",
]

_RISK_HEADING_KEYWORDS = [
    "采购需求", "技术参数", "技术规格", "评标办法", "评分标准", "评分细则",
    "合同", "付款", "违约", "资格要求", "投标人资格", "前附表", "废标",
]


def extract_risk_relevant_text(tender_text: str, budget: int = 36000) -> str:
    """覆盖全书提取排他/品牌/★▲/评分/工期/付款/资质高密度片段，彻底替代 [:8000] 头部硬截断。"""
    return build_topic_context(
        text=tender_text,
        keywords=_RISK_KEYWORDS,
        heading_keywords=_RISK_HEADING_KEYWORDS,
        budget=budget,
        include_starred=True,
        include_redlines=True,
        include_head_chars=2500,
        table_boost=True,
    )


class RiskAlertSkill(Skill):
    name = "risk_alert"
    description = "风险预警(I-06): 识别排他性条款、倾向性评分、不合理要求"
    category = "interpret"
    version = "2.1.0"
    triggers = ["风险预警", "排他性条款", "倾向性评分", "不合理要求"]

    async def execute(self, ctx: SkillContext) -> SkillResult:
        tender_text = ctx.parameters.get("tender_text", "")
        if not tender_text or not tender_text.strip():
            return SkillResult(success=False, error="招标文件内容为空")

        focused_text = extract_risk_relevant_text(tender_text, budget=36000)

        messages = [
            {
                "role": "system",
                "content": """你是招标文件风险预警专家。识别招标文件中的潜在风险条款。

识别维度：
1. 排他性条款:
   - 指定品牌、型号或特定技术参数(非功能性需求)
   - 设置不合理的地域限制
   - 要求特定业绩或奖项(与项目无关)
   - 设置过高的资质门槛(超出项目实际需要)
   - 指定特定专利或专有技术、原厂授权/售后服务承诺函

2. 倾向性评分:
   - 评分标准偏向特定供应商
   - 设置主观评分项且无明确标准
   - 评分权重分配不合理
   - 加分项与项目实际需求无关
   - 价格分权重过低(低于法定比例)

3. 不合理要求:
   - 投标时间过短(不足法定天数)
   - 保证金金额过高
   - 履约条件/工期/质保/违约金过于苛刻
   - 付款条件不合理(如重度垫资)
   - ★/▲技术参数存在歧视性

4. 合规性风险:
   - 与现行法律法规冲突的条款
   - 违反政府采购程序的规定
   - 限制中小企业参与的条款
   - 招标文件前后条款矛盾

返回JSON:
{
  "total_risks": 数量,
  "by_severity": {
    "critical": 数量,
    "high": 数量,
    "medium": 数量,
    "low": 数量
  },
  "risks": [
    {
      "category": "exclusionary/biased_scoring/unreasonable/compliance",
      "title": "风险标题",
      "content": "原文条款内容",
      "location": "在文件中的位置(章节或条款号)",
      "severity": "critical/high/medium/low",
      "analysis": "风险分析说明",
      "legal_basis": "法律依据(如适用)",
      "suggestion": "应对建议",
      "negotiation_points": "质疑/投诉要点",
      "source_quote": "原文关键句摘录"
    }
  ],
  "overall_risk_level": "critical/high/medium/low",
  "actionable_recommendations": ["可操作的建议列表"]
}""",
            },
            {
                "role": "user",
                "content": f"请全面分析以下招标文件高风险片段中的风险条款（已覆盖全书排他/★▲/评分/工期/付款/资质条款）：\n\n{focused_text}",
            },
        ]

        result = await ctx.llm.collect_json(messages=messages, temperature=0.1)
        if not isinstance(result, dict):
            result = {}

        risks = result.get("risks")
        if not isinstance(risks, list):
            risks = []
            result["risks"] = risks

        by_sev = {"critical": 0, "high": 0, "medium": 0, "low": 0}
        for r in risks:
            if isinstance(r, dict):
                sev = str(r.get("severity") or "medium").lower()
                if sev not in by_sev:
                    sev = "medium"
                    r["severity"] = sev
                by_sev[sev] += 1

        if risks and tender_text.strip():
            risks = await asyncio.to_thread(verify_items_sources, risks, tender_text)
            result["risks"] = risks

        result["total_risks"] = len(risks)
        result["by_severity"] = by_sev
        if not result.get("overall_risk_level"):
            if by_sev["critical"] > 0:
                result["overall_risk_level"] = "critical"
            elif by_sev["high"] > 0:
                result["overall_risk_level"] = "high"
            elif by_sev["medium"] > 0:
                result["overall_risk_level"] = "medium"
            else:
                result["overall_risk_level"] = "low"

        critical = [r for r in risks if isinstance(r, dict) and r.get("severity") in ("critical", "high")]
        result["has_critical_risks"] = bool(critical)

        return SkillResult(success=True, data=result)
