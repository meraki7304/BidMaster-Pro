"""终审聚合检查 Skill（使用 final_check Agent LLM，历史打底 + 缺失自动项补齐 + 自查与风评闭环）。"""

from __future__ import annotations

import asyncio
from typing import Any

from sqlalchemy import select

from core.skill_engine.base import Skill, SkillContext, SkillResult
from services.check.check_registry import (
    CHECK_TYPE_TO_ROUTE_KEY,
    build_skill_params,
    instantiate_check_skill,
)
from services.check.persistence import (
    load_latest_reports,
    normalize_check_type,
    save_check_report,
)
from services.check.skills._passage_matcher import extract_analysis_context
from services.check.skills.selfcheck_list_skill import REQUIRED_AUTO_CHECK_TYPES
from services.models import Analysis, CheckType, Project


class FullCheckSkill(Skill):
    """终审：以历史最新报告打底，补跑缺失核心/自动自查项，输出自查清单与 5 维风险评分闭环。

    供 multi_agent_pipeline 的 final_check 阶段、FinalCheckAgent、Celery 及 /api/skills 调用。
    """

    name = "full_check"
    description = "终审聚合检查（历史打底+缺失自动项补齐+自查清单+风险评分）"
    category = "check"
    version = "2.1.0"
    triggers = ["终审", "全面检查", "最终检查"]

    # 每次终审默认复核的核心项（其余 REQUIRED_AUTO_CHECK_TYPES 缺失时自动补跑）
    CORE_LLM_SKILLS = ["compliance_check", "consistency_check"]
    SUB_SKILLS = ["compliance_check", "consistency_check", "selfcheck_list", "risk_score"]

    async def _resolve_llm(self, ctx: SkillContext):
        if ctx.llm is not None:
            return ctx.llm
        try:
            from services.llm_factory import get_agent_llm, get_llm_gateway

            return await get_agent_llm(
                "final_check",
                ctx.db,
                fallback_gateway=get_llm_gateway(),
            )
        except ImportError:
            from services.llm_factory import get_llm_gateway

            return get_llm_gateway()

    async def execute(self, ctx: SkillContext) -> SkillResult:
        tender_text = ctx.parameters.get("tender_text", "")
        bid_text = ctx.parameters.get("bid_text", "")
        incoming_results = (
            ctx.parameters.get("check_results")
            or ctx.parameters.get("previous_check_results")
            or {}
        )
        raw_manual_ids = ctx.parameters.get("manual_confirmed_ids")
        analysis_ctx = ctx.parameters.get("analysis_context")
        persist_reports = bool(ctx.parameters.get("persist_reports", True))

        if not (isinstance(tender_text, str) and tender_text.strip()) or not (
            isinstance(bid_text, str) and bid_text.strip()
        ):
            return SkillResult(success=False, error="招标文件和投标文件内容不能为空")

        from core.skill_engine.registry import SkillRegistry
        from services.check.skills.risk_score_skill import RiskScoreSkill
        from services.check.skills.selfcheck_list_skill import SelfcheckListSkill

        llm = await self._resolve_llm(ctx)
        registry = SkillRegistry.instance()

        sub_results: dict[str, dict[str, Any]] = {}
        warnings: list[str] = []

        # 1. 有 db + project_id 时，先只读加载历史最新报告、人工确认项与 Analysis 上下文（避免写锁）
        merged_check_results: dict[str, Any] = {}
        manual_confirmed_ids: list[str] = []

        if ctx.db is not None and ctx.project_id:
            historical = await load_latest_reports(ctx.db, ctx.project_id)
            merged_check_results.update(historical)

            if raw_manual_ids is None:
                proj = (
                    await ctx.db.execute(
                        select(Project).where(Project.id == ctx.project_id)
                    )
                ).scalar_one_or_none()
                if proj and isinstance(proj.config, dict):
                    manual_confirmed_ids = [
                        str(x).strip()
                        for x in (proj.config.get("selfcheck_manual_confirmed") or [])
                        if str(x).strip()
                    ]
            else:
                manual_confirmed_ids = [
                    str(x).strip() for x in raw_manual_ids if str(x).strip()
                ]

            if analysis_ctx is None:
                analysis_row = (
                    await ctx.db.execute(
                        select(Analysis).where(Analysis.project_id == ctx.project_id)
                    )
                ).scalar_one_or_none()
                analysis_ctx = extract_analysis_context(analysis_row)
        else:
            if isinstance(raw_manual_ids, list):
                manual_confirmed_ids = [
                    str(x).strip() for x in raw_manual_ids if str(x).strip()
                ]
            if analysis_ctx is None:
                analysis_ctx = extract_analysis_context(None)

        # 合并调用方显式传入的 check_results（优先级高于历史库记录）
        if isinstance(incoming_results, dict):
            for k, v in incoming_results.items():
                if not isinstance(k, str):
                    continue
                merged_check_results[k] = v
                try:
                    merged_check_results[normalize_check_type(k).value] = v
                except ValueError:
                    pass

        # 记录本轮所有新跑出的报告，等全部 LLM 完成后再统一落库（防止长事务占住 SQLite 写锁）
        pending_persist: list[tuple[str, dict[str, Any]]] = []

        # 2. 先跑核心复核子项（compliance_check / consistency_check）
        for skill_name in self.CORE_LLM_SKILLS:
            skill_class = registry.get(skill_name)
            if skill_class:
                skill = skill_class()
            else:
                try:
                    norm_ct = normalize_check_type(skill_name).value
                    route_key = CHECK_TYPE_TO_ROUTE_KEY.get(norm_ct, "")
                    skill = instantiate_check_skill(route_key)
                except ValueError:
                    skill = None
            if skill is None:
                warnings.append(f"子检查未注册，已跳过: {skill_name}")
                continue

            norm_ct = normalize_check_type(skill_name).value
            route_key = CHECK_TYPE_TO_ROUTE_KEY.get(norm_ct, norm_ct)
            sub_params = build_skill_params(route_key, tender_text, bid_text, analysis_ctx)

            sub_ctx = SkillContext(
                project_id=ctx.project_id,
                db=ctx.db,
                llm=llm,
                parameters=sub_params,
            )
            try:
                result = await asyncio.shield(skill.safe_execute(sub_ctx))
                sub_results[skill_name] = {
                    "success": result.success,
                    "data": result.data,
                    "error": result.error,
                }
                if result.success and isinstance(result.data, dict):
                    merged_check_results[skill_name] = result.data
                    merged_check_results[norm_ct] = result.data
                    pending_persist.append((norm_ct, result.data))
            except Exception as e:
                sub_results[skill_name] = {"success": False, "data": None, "error": str(e)}

        # 3. 补跑 REQUIRED_AUTO_CHECK_TYPES 中仍缺失的自动项，确保终审自查清单闭环
        present_norm_types: set[str] = set()
        for k, v in merged_check_results.items():
            if not v:
                continue
            try:
                present_norm_types.add(normalize_check_type(k).value)
            except ValueError:
                pass

        for missing_ct in REQUIRED_AUTO_CHECK_TYPES:
            if missing_ct in present_norm_types:
                continue
            route_key = CHECK_TYPE_TO_ROUTE_KEY.get(missing_ct)
            if not route_key:
                continue
            skill = instantiate_check_skill(route_key)
            if skill is None:
                continue
            sub_params = build_skill_params(route_key, tender_text, bid_text, analysis_ctx)
            sub_ctx = SkillContext(
                project_id=ctx.project_id,
                db=ctx.db,
                llm=llm,
                parameters=sub_params,
            )
            try:
                result = await asyncio.shield(skill.safe_execute(sub_ctx))
                sub_results[skill.name] = {
                    "success": result.success,
                    "data": result.data,
                    "error": result.error,
                }
                if result.success and isinstance(result.data, dict):
                    merged_check_results[skill.name] = result.data
                    merged_check_results[missing_ct] = result.data
                    present_norm_types.add(missing_ct)
                    pending_persist.append((missing_ct, result.data))
            except Exception as e:
                sub_results[skill.name] = {"success": False, "data": None, "error": str(e)}

        # 4. 运行 SelfcheckListSkill 与 RiskScoreSkill（纯确定性计算，不调 LLM）
        selfcheck_skill = (registry.get("selfcheck_list") or SelfcheckListSkill)()
        selfcheck_ctx = SkillContext(
            project_id=ctx.project_id,
            db=ctx.db,
            llm=llm,
            parameters={
                "check_results": merged_check_results,
                "manual_confirmed_ids": manual_confirmed_ids,
            },
        )
        try:
            sc_result = await asyncio.shield(selfcheck_skill.safe_execute(selfcheck_ctx))
            sub_results["selfcheck_list"] = {
                "success": sc_result.success,
                "data": sc_result.data,
                "error": sc_result.error,
            }
        except Exception as e:
            sc_result = SkillResult(success=False, error=str(e))
            sub_results["selfcheck_list"] = {"success": False, "data": None, "error": str(e)}

        risk_skill = (registry.get("risk_score") or RiskScoreSkill)()
        risk_ctx = SkillContext(
            project_id=ctx.project_id,
            db=ctx.db,
            llm=llm,
            parameters={"check_results": merged_check_results},
        )
        try:
            rs_result = await asyncio.shield(risk_skill.safe_execute(risk_ctx))
            sub_results["risk_score"] = {
                "success": rs_result.success,
                "data": rs_result.data,
                "error": rs_result.error,
            }
        except Exception as e:
            rs_result = SkillResult(success=False, error=str(e))
            sub_results["risk_score"] = {"success": False, "data": None, "error": str(e)}

        risk_data = rs_result.data if rs_result.success and isinstance(rs_result.data, dict) else {}
        selfcheck_data = (
            sc_result.data if sc_result.success and isinstance(sc_result.data, dict) else {}
        )

        # 5. 所有 LLM 调用全部结束后，再集中落库（仅 flush 不 commit，避免长事务持锁）
        if persist_reports and ctx.db is not None and ctx.project_id:
            for norm_ct, report_data in pending_persist:
                await save_check_report(ctx.db, ctx.project_id, norm_ct, report_data)
            if selfcheck_data:
                await save_check_report(ctx.db, ctx.project_id, CheckType.SELFCHECK, selfcheck_data)
            if risk_data:
                await save_check_report(ctx.db, ctx.project_id, CheckType.RISK_SCORE, risk_data)

        has_critical = any(
            isinstance(r.get("data"), dict)
            and (
                r["data"].get("has_critical_issues")
                or r["data"].get("veto")
                or r["data"].get("risk_level") == "high"
            )
            for name, r in sub_results.items()
            if name != "selfcheck_list" and r.get("success")
        ) or (
            isinstance(selfcheck_data, dict)
            and int(selfcheck_data.get("failed_items") or 0) > 0
        )

        failed = [n for n, r in sub_results.items() if not r.get("success")]
        if failed and len(failed) == len(sub_results):
            return SkillResult(
                success=False,
                error=f"终审全部子检查失败: {', '.join(failed)}",
                warnings=warnings,
            )

        if has_critical or risk_data.get("risk_level") == "high":
            risk_level = "high"
        elif risk_data.get("risk_level") == "medium" or failed:
            risk_level = "medium"
        else:
            risk_level = "low"

        return SkillResult(
            success=True,
            data={
                "sub_results": sub_results,
                "selfcheck": selfcheck_data,
                "risk_score": risk_data,
                "failed_checks": failed,
                "has_critical_issues": has_critical,
                "risk_level": risk_level,
                "conclusion": (
                    "存在高风险或废标阻断项，不建议提交，请先处理标记项"
                    if has_critical
                    else "未发现高风险问题，可进入人工终审确认"
                ),
            },
            warnings=warnings,
        )
