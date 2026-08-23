from __future__ import annotations

import asyncio

from core.skill_engine.base import Skill, SkillContext, SkillResult


class FullCheckSkill(Skill):
    """终审：聚合多项关键检查，输出整体风险结论。

    供 multi_agent_pipeline 的 final_check 阶段使用，
    也可通过 /api/skills/full_check/execute 单独调用。
    """

    name = "full_check"
    description = "终审聚合检查（合规+一致性+自查清单）"
    category = "check"
    version = "1.0.0"
    triggers = ["终审", "全面检查", "最终检查"]

    # 终审只跑与"能否提交"直接相关的核心检查，控制耗时与 token 成本
    SUB_SKILLS = ["compliance_check", "consistency_check", "selfcheck_list"]

    async def execute(self, ctx: SkillContext) -> SkillResult:
        tender_text = ctx.parameters.get("tender_text", "")
        bid_text = ctx.parameters.get("bid_text", "")
        check_results = ctx.parameters.get("check_results") or {}

        if not tender_text or not bid_text:
            return SkillResult(success=False, error="招标文件和投标文件内容不能为空")

        from core.skill_engine.registry import SkillRegistry

        registry = SkillRegistry.instance()
        sub_results: dict[str, dict] = {}
        warnings: list[str] = []

        for skill_name in self.SUB_SKILLS:
            skill_class = registry.get(skill_name)
            if not skill_class:
                warnings.append(f"子检查未注册，已跳过: {skill_name}")
                continue
            skill = skill_class()
            sub_ctx = SkillContext(
                project_id=ctx.project_id,
                db=ctx.db,
                llm=ctx.llm,
                parameters={
                    "tender_text": tender_text,
                    "bid_text": bid_text,
                    # 此前检查阶段(quality check)已有结果时透传，供交叉引用
                    "previous_check_results": check_results,
                },
            )
            try:
                result = await asyncio.shield(skill.safe_execute(sub_ctx))
                sub_results[skill_name] = {
                    "success": result.success,
                    "data": result.data,
                    "error": result.error,
                }
            except Exception as e:  # 单项失败不连坐其余检查
                sub_results[skill_name] = {"success": False, "data": None, "error": str(e)}

        has_critical = any(
            r.get("data", {}) and isinstance(r.get("data"), dict)
            and r["data"].get("has_critical_issues")
            for r in sub_results.values()
        )
        failed = [n for n, r in sub_results.items() if not r.get("success")]

        if failed and not sub_results:
            return SkillResult(
                success=False,
                error=f"终审全部子检查失败: {', '.join(failed)}",
                warnings=warnings,
            )

        risk_level = "high" if has_critical else ("medium" if failed else "low")
        return SkillResult(
            success=True,
            data={
                "sub_results": sub_results,
                "failed_checks": failed,
                "has_critical_issues": has_critical,
                "risk_level": risk_level,
                "conclusion": (
                    "存在高风险问题，不建议提交，请先处理标记项"
                    if has_critical
                    else "未发现高风险问题，可进入人工终审确认"
                ),
            },
            warnings=warnings,
        )
