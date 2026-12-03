"""终审聚合检查 Skill（使用 final_check Agent LLM；A1 固定选稿 + A2 严禁旧报告补缺与未完成放行）。"""

from __future__ import annotations

import asyncio
from typing import Any

from sqlalchemy import select

from core.skill_engine.base import Skill, SkillContext, SkillResult
from services.check.bid_source import (
    BidSourceError,
    normalize_bid_source_snapshot,
    resolve_project_bid_source,
)
from services.check.check_registry import (
    CHECK_TYPE_TO_ROUTE_KEY,
    build_skill_params,
    instantiate_check_skill,
)
from services.check.evaluation import (
    EVAL_EVALUATED,
    EVAL_UNEVALUATED,
    RISK_UNRATED,
    build_aggregate_check_verdict,
    infer_entry_evaluation_status,
    make_unevaluated_result,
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
    """终审聚合检查：仅消费本轮实际产出结果，输出覆盖统计、自查清单、5 维风险评分与放行门禁。

    供 multi_agent_pipeline 的 final_check 阶段、FinalCheckAgent、MCP run_full_check 及 /api/skills 调用。
    """

    name = "full_check"
    description = "终审聚合检查（全量必检项执行+自查清单+风险评分+放行门禁，严禁旧报告顶替）"
    category = "check"
    version = "2.2.0"
    triggers = ["终审", "全面检查", "最终检查"]

    # 每次终审默认执行的核心项（并与 REQUIRED_AUTO_CHECK_TYPES 合并去重为本轮必检集）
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
        bid_source = normalize_bid_source_snapshot(ctx.parameters.get("bid_source"))

        from core.skill_engine.registry import SkillRegistry
        from services.check.skills.risk_score_skill import RiskScoreSkill
        from services.check.skills.selfcheck_list_skill import SelfcheckListSkill

        # 1. 有 db + project_id 时，先只读解析选稿来源、历史报告（仅隔离展示）、人工确认项与 Analysis 上下文
        historical_reports: dict[str, Any] = {}
        manual_confirmed_ids: list[str] = []

        if ctx.db is not None and ctx.project_id:
            proj = (
                await ctx.db.execute(
                    select(Project).where(Project.id == ctx.project_id)
                )
            ).scalar_one_or_none()

            if proj is not None and (not (isinstance(bid_text, str) and bid_text.strip()) or bid_source is None):
                try:
                    resolved = await resolve_project_bid_source(ctx.db, proj, persist_auto=True)
                    if not (isinstance(bid_text, str) and bid_text.strip()):
                        bid_text = resolved.bid_text
                    if bid_source is None:
                        bid_source = resolved.to_snapshot()
                except BidSourceError as exc:
                    return SkillResult(
                        success=False,
                        error=exc.message,
                        data=exc.to_dict(),
                    )

            # 历史报告仅单独返回给调用方展示，绝不并入本轮计算或补本轮缺项！
            historical_reports = await load_latest_reports(ctx.db, ctx.project_id)

            if raw_manual_ids is None:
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

        if not (isinstance(tender_text, str) and tender_text.strip()) or not (
            isinstance(bid_text, str) and bid_text.strip()
        ):
            return SkillResult(success=False, error="招标文件和投标文件内容不能为空")

        llm = await self._resolve_llm(ctx)
        registry = SkillRegistry.instance()

        sub_results: dict[str, dict[str, Any]] = {}
        current_run_results: dict[str, dict[str, Any]] = {}
        current_run_entries: dict[str, dict[str, Any]] = {}
        warnings: list[str] = []

        # 若调用方显式传入了同一份定稿快照下的内存结果，仅保留与当前 bid_source 一致的有效项；
        # 绝不接收旧稿或历史库记录顶替本轮执行。
        if isinstance(incoming_results, dict):
            for k, v in incoming_results.items():
                if not isinstance(k, str) or not isinstance(v, dict):
                    continue
                try:
                    norm_ct = normalize_check_type(k).value
                except ValueError:
                    continue
                if norm_ct in (CheckType.SELFCHECK.value, CheckType.RISK_SCORE.value):
                    continue
                inner = v.get("results") if isinstance(v.get("results"), dict) else v
                if bid_source is not None:
                    v_src = normalize_bid_source_snapshot(inner.get("bid_source") or v.get("bid_source"))
                    if v_src is None or v_src.get("content_sha256") != bid_source.get("content_sha256"):
                        continue
                if infer_entry_evaluation_status(inner) == EVAL_EVALUATED:
                    current_run_results[norm_ct] = dict(inner)
                    current_run_entries[norm_ct] = {
                        "success": True,
                        "data": dict(inner),
                        "error": None,
                    }

        # 本轮必检列表：核心复核 + 全部自动自查必检项（保序去重）
        mandatory_norm_types: list[str] = []
        for s_name in self.CORE_LLM_SKILLS:
            ct_val = normalize_check_type(s_name).value
            if ct_val not in mandatory_norm_types:
                mandatory_norm_types.append(ct_val)
        for req_ct in REQUIRED_AUTO_CHECK_TYPES:
            if req_ct not in mandatory_norm_types:
                mandatory_norm_types.append(req_ct)

        pending_persist: list[tuple[str, dict[str, Any]]] = []

        # 2. 逐项执行全部必检子项（每次终审均基于当前定稿运行，不拿历史报告补缺）
        for norm_ct in mandatory_norm_types:
            route_key = CHECK_TYPE_TO_ROUTE_KEY.get(norm_ct, norm_ct)
            # 核心项始终重跑；其余必检项若本轮已有同定稿有效评估结果则复用，否则现场执行
            if norm_ct not in {normalize_check_type(s).value for s in self.CORE_LLM_SKILLS} and norm_ct in current_run_results:
                continue

            skill = None
            for cand_name in (f"{norm_ct}_check", norm_ct):
                if registry.has(cand_name):
                    skill = registry.get(cand_name)()
                    break
            if skill is None:
                skill = instantiate_check_skill(route_key)
            if skill is None:
                err_msg = f"子检查未注册: {norm_ct}"
                warnings.append(err_msg)
                failed_payload = make_unevaluated_result(
                    err_msg,
                    execution_failed=True,
                    error=err_msg,
                    bid_source=bid_source,
                )
                sub_results[norm_ct] = {
                    "success": False,
                    "data": failed_payload,
                    "error": err_msg,
                    "evaluation_status": EVAL_UNEVALUATED,
                    "risk_level": RISK_UNRATED,
                }
                current_run_results[norm_ct] = failed_payload
                current_run_entries[norm_ct] = {"success": False, "data": failed_payload, "error": err_msg}
                pending_persist.append((norm_ct, failed_payload))
                continue

            sub_key = skill.name
            sub_params = build_skill_params(route_key, tender_text, bid_text, analysis_ctx)
            sub_ctx = SkillContext(
                project_id=ctx.project_id,
                db=ctx.db,
                llm=llm,
                parameters=sub_params,
            )
            try:
                result = await asyncio.shield(skill.safe_execute(sub_ctx))
                if result.success and isinstance(result.data, dict):
                    data_copy = dict(result.data)
                    if bid_source is not None:
                        data_copy["bid_source"] = dict(bid_source)
                    ev_st = infer_entry_evaluation_status(data_copy)
                    data_copy.setdefault("evaluation_status", ev_st)
                    sub_results[sub_key] = {
                        "success": True,
                        "data": data_copy,
                        "error": result.error,
                        "evaluation_status": ev_st,
                        "risk_level": data_copy.get("risk_level"),
                    }
                    current_run_results[norm_ct] = data_copy
                    current_run_entries[norm_ct] = {"success": True, "data": data_copy, "error": None}
                    pending_persist.append((norm_ct, data_copy))
                else:
                    err_msg = str(result.error or f"子检查 {sub_key} 执行失败")
                    failed_payload = make_unevaluated_result(
                        f"{sub_key} 执行失败：{err_msg}",
                        execution_failed=True,
                        error=err_msg,
                        bid_source=bid_source,
                    )
                    sub_results[sub_key] = {
                        "success": False,
                        "data": failed_payload,
                        "error": err_msg,
                        "evaluation_status": EVAL_UNEVALUATED,
                        "risk_level": RISK_UNRATED,
                    }
                    current_run_results[norm_ct] = failed_payload
                    current_run_entries[norm_ct] = {"success": False, "data": failed_payload, "error": err_msg}
                    pending_persist.append((norm_ct, failed_payload))
            except Exception as e:
                err_msg = f"执行超时" if isinstance(e, asyncio.TimeoutError) else str(e)
                failed_payload = make_unevaluated_result(
                    f"{sub_key} 执行异常：{err_msg}",
                    execution_failed=True,
                    error=err_msg,
                    bid_source=bid_source,
                )
                sub_results[sub_key] = {
                    "success": False,
                    "data": failed_payload,
                    "error": err_msg,
                    "evaluation_status": EVAL_UNEVALUATED,
                    "risk_level": RISK_UNRATED,
                }
                current_run_results[norm_ct] = failed_payload
                current_run_entries[norm_ct] = {"success": False, "data": failed_payload, "error": err_msg}
                pending_persist.append((norm_ct, failed_payload))

        # 3. 仅消费本轮 current_run_results 运行 SelfcheckListSkill 与 RiskScoreSkill（严禁混入历史报告）
        selfcheck_skill = (
            registry.get("selfcheck_list")()
            if registry.has("selfcheck_list")
            else SelfcheckListSkill()
        )
        selfcheck_ctx = SkillContext(
            project_id=ctx.project_id,
            db=ctx.db,
            llm=llm,
            parameters={
                "check_results": current_run_results,
                "manual_confirmed_ids": manual_confirmed_ids,
                "mandatory_check_types": mandatory_norm_types,
            },
        )
        try:
            sc_result = await asyncio.shield(selfcheck_skill.safe_execute(selfcheck_ctx))
            selfcheck_data = dict(sc_result.data) if sc_result.success and isinstance(sc_result.data, dict) else {}
            if selfcheck_data and bid_source is not None:
                selfcheck_data["bid_source"] = dict(bid_source)
            sub_results["selfcheck_list"] = {
                "success": sc_result.success,
                "data": selfcheck_data or sc_result.data,
                "error": sc_result.error,
            }
        except Exception as e:
            selfcheck_data = {}
            sub_results["selfcheck_list"] = {"success": False, "data": None, "error": str(e)}

        risk_skill = (
            registry.get("risk_score")()
            if registry.has("risk_score")
            else RiskScoreSkill()
        )
        risk_ctx = SkillContext(
            project_id=ctx.project_id,
            db=ctx.db,
            llm=llm,
            parameters={
                "check_results": current_run_results,
                "mandatory_check_types": mandatory_norm_types,
                "allow_empty_unevaluated": True,
            },
        )
        try:
            rs_result = await asyncio.shield(risk_skill.safe_execute(risk_ctx))
            risk_data = dict(rs_result.data) if rs_result.success and isinstance(rs_result.data, dict) else {}
            if risk_data and bid_source is not None:
                risk_data["bid_source"] = dict(bid_source)
            sub_results["risk_score"] = {
                "success": rs_result.success,
                "data": risk_data or rs_result.data,
                "error": rs_result.error,
            }
        except Exception as e:
            risk_data = {}
            sub_results["risk_score"] = {"success": False, "data": None, "error": str(e)}

        # 4. 统一计算覆盖统计、风险等级与放行门禁（严禁未评估/失败时放行或评为低风险）
        verdict = build_aggregate_check_verdict(
            check_entries=current_run_entries,
            mandatory_types=mandatory_norm_types,
            selfcheck_data=selfcheck_data,
            risk_score_data=risk_data,
        )

        # 同步 verdict 到汇总报告，确保落库/导出/查询与响应完全一致
        for target_summary in (selfcheck_data, risk_data):
            if target_summary:
                target_summary["coverage_complete"] = verdict["coverage_complete"]
                target_summary["evaluated_count"] = verdict["evaluated_count"]
                target_summary["unevaluated_count"] = verdict["unevaluated_count"]
                target_summary["not_applicable_count"] = verdict["not_applicable_count"]
                target_summary["failed_checks"] = list(verdict["failed_checks"])
                target_summary["missing_mandatory_checks"] = list(verdict["missing_mandatory_checks"])
                target_summary["can_release"] = verdict["can_release"]
                target_summary["gate_passed"] = verdict["gate_passed"]
                if not verdict["coverage_complete"] and target_summary.get("risk_level") == "low":
                    target_summary["risk_level"] = verdict["risk_level"]

        # 5. 所有 LLM 结束后集中落库（仅 flush 不 commit，避免长事务持锁）
        summary_report_id: str | None = None
        if persist_reports and ctx.db is not None and ctx.project_id:
            for norm_ct, report_data in pending_persist:
                await save_check_report(
                    ctx.db,
                    ctx.project_id,
                    norm_ct,
                    report_data,
                    bid_source=bid_source,
                )
            if selfcheck_data:
                saved_sc = await save_check_report(
                    ctx.db,
                    ctx.project_id,
                    CheckType.SELFCHECK,
                    selfcheck_data,
                    bid_source=bid_source,
                )
                summary_report_id = str(saved_sc.id)
            if risk_data:
                saved_rs = await save_check_report(
                    ctx.db,
                    ctx.project_id,
                    CheckType.RISK_SCORE,
                    risk_data,
                    bid_source=bid_source,
                )
                summary_report_id = str(saved_rs.id)

        non_meta_keys = [k for k in sub_results if k not in ("selfcheck_list", "risk_score")]
        all_sub_failed = bool(non_meta_keys) and all(
            not sub_results[k].get("success") for k in non_meta_keys
        )

        payload: dict[str, Any] = {
            "sub_results": sub_results,
            "selfcheck": selfcheck_data,
            "risk_score": risk_data,
            "bid_source": bid_source,
            "historical_reports": historical_reports,
            "report_id": summary_report_id,
            **verdict,
        }

        if all_sub_failed:
            return SkillResult(
                success=False,
                error=f"终审全部子检查失败: {', '.join(verdict['failed_checks'])}",
                data=payload,
                warnings=warnings,
            )

        return SkillResult(
            success=True,
            data=payload,
            warnings=warnings,
        )
