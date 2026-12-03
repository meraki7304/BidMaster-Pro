"""废标自查清单 Skill（C3.2 + A2：支持双键消费、评估覆盖统计、未评估阻断与放行门禁）。"""

from __future__ import annotations

from typing import Any

from core.skill_engine.base import Skill, SkillContext, SkillResult
from services.check.evaluation import (
    EVAL_EVALUATED,
    EVAL_NOT_APPLICABLE,
    EVAL_UNEVALUATED,
    RISK_HIGH,
    RISK_LOW,
    RISK_UNRATED,
    infer_entry_evaluation_status,
)
from services.check.persistence import derive_risk_level, normalize_check_type
from services.models import CheckType

# 线下物理/人工确认项：不依赖纯文本 LLM，默认状态为 manual，勾选确认后转为 pass
MANUAL_ITEM_IDS: set[str] = {"SC-04", "SC-11", "SC-12", "SC-19"}

SELFCHECK_ITEMS: list[dict[str, Any]] = [
    {
        "category": "资质文件核查",
        "items": [
            {"id": "SC-01", "content": "所有资质证书有效期覆盖投标截止日", "check_skill": "qualification_check", "check_type": CheckType.QUALIFICATION.value},
            {"id": "SC-02", "content": "证书名称与招标要求完全一致", "check_skill": "qualification_check", "check_type": CheckType.QUALIFICATION.value},
            {"id": "SC-03", "content": "三证合一/旧版分离证书匹配", "check_skill": "qualification_check", "check_type": CheckType.QUALIFICATION.value},
            {"id": "SC-04", "content": "证书扫描件清晰可辨", "check_skill": "qualification_check", "check_type": CheckType.QUALIFICATION.value, "manual": True},
        ],
    },
    {
        "category": "投标保证金核查",
        "items": [
            {"id": "SC-05", "content": "保证金金额与招标要求一致(精确到分)", "check_skill": "deposit_check", "check_type": CheckType.DEPOSIT.value},
            {"id": "SC-06", "content": "缴纳形式符合要求", "check_skill": "deposit_check", "check_type": CheckType.DEPOSIT.value},
            {"id": "SC-07", "content": "到账时间早于截止时间", "check_skill": "deposit_check", "check_type": CheckType.DEPOSIT.value},
            {"id": "SC-08", "content": "保函有效期覆盖投标有效期+30天", "check_skill": "deposit_check", "check_type": CheckType.DEPOSIT.value},
        ],
    },
    {
        "category": "文件完整性与签章核查",
        "items": [
            {"id": "SC-09", "content": "正本副本份数与要求一致", "check_skill": "doc_integrity", "check_type": CheckType.DOC_INTEGRITY.value},
            {"id": "SC-10", "content": "所有要求签章页面已签章", "check_skill": "signature_check", "check_type": CheckType.SIGNATURE.value},
            {"id": "SC-11", "content": "密封袋标识规范", "check_skill": "doc_integrity", "check_type": CheckType.DOC_INTEGRITY.value, "manual": True},
            {"id": "SC-12", "content": "骑缝章完整", "check_skill": "signature_check", "check_type": CheckType.SIGNATURE.value, "manual": True},
        ],
    },
    {
        "category": "技术与报价核查",
        "items": [
            {"id": "SC-13", "content": "所有★▲强制性参数已响应且无负偏离", "check_skill": "mandatory_req_check", "check_type": CheckType.MANDATORY.value},
            {"id": "SC-14", "content": "报价算术无误(单价×数量=合价)", "check_skill": "pricing_check", "check_type": CheckType.PRICING.value},
            {"id": "SC-15", "content": "投标总价未超过最高限价", "check_skill": "pricing_check", "check_type": CheckType.PRICING.value},
            {"id": "SC-16", "content": "大写金额与小写金额一致", "check_skill": "pricing_check", "check_type": CheckType.PRICING.value},
        ],
    },
    {
        "category": "有效期与合规核查",
        "items": [
            {"id": "SC-17", "content": "投标有效期≥招标要求天数", "check_skill": "validity_check", "check_type": CheckType.VALIDITY.value},
            {"id": "SC-18", "content": "保函有效期覆盖投标有效期", "check_skill": "validity_check", "check_type": CheckType.VALIDITY.value},
            {"id": "SC-19", "content": "CA证书在有效期内", "check_skill": "validity_check", "check_type": CheckType.VALIDITY.value, "manual": True},
            {"id": "SC-20", "content": "跨章节数据一致性校验通过", "check_skill": "consistency_check", "check_type": CheckType.CONSISTENCY.value},
        ],
    },
]

# 所有自动检查项依赖的 CheckType.value 列表（保持声明顺序去重）
REQUIRED_AUTO_CHECK_TYPES: list[str] = list(
    dict.fromkeys(
        item["check_type"]
        for cat in SELFCHECK_ITEMS
        for item in cat["items"]
        if item["id"] not in MANUAL_ITEM_IDS
    )
)


def _unwrap_check_entry(raw_val: Any) -> dict[str, Any] | None:
    """兼容 load_latest_reports 条目、full-check 包装条目与原始 skill data 字典（保留失败与未评估态）。"""
    if not isinstance(raw_val, dict) or not raw_val:
        return None

    # load_latest_reports 格式: {"id", "results", "risk_level", "created_at"}
    if "results" in raw_val and isinstance(raw_val.get("results"), dict):
        data = raw_val["results"]
        exec_failed = bool(data.get("execution_failed"))
        eval_status = infer_entry_evaluation_status(data)
        return {
            "data": data,
            "source_report_id": raw_val.get("id"),
            "checked_at": raw_val.get("created_at"),
            "risk_level": raw_val.get("risk_level") or data.get("risk_level"),
            "evaluation_status": eval_status,
            "execution_failed": exec_failed,
            "error": str(data.get("error") or ""),
        }

    # full-check 包装格式: {"success", "data", "error"}
    if "success" in raw_val and "data" in raw_val:
        inner = raw_val.get("data") if isinstance(raw_val.get("data"), dict) else {}
        exec_failed = (not bool(raw_val.get("success"))) or bool(inner.get("execution_failed"))
        eval_status = EVAL_UNEVALUATED if exec_failed else infer_entry_evaluation_status(inner)
        return {
            "data": inner,
            "source_report_id": raw_val.get("report_id"),
            "checked_at": raw_val.get("checked_at"),
            "risk_level": inner.get("risk_level") if not exec_failed else RISK_UNRATED,
            "evaluation_status": eval_status,
            "execution_failed": exec_failed,
            "error": str(raw_val.get("error") or inner.get("error") or ""),
        }

    exec_failed = bool(raw_val.get("execution_failed"))
    eval_status = EVAL_UNEVALUATED if exec_failed else infer_entry_evaluation_status(raw_val)
    return {
        "data": raw_val,
        "source_report_id": None,
        "checked_at": None,
        "risk_level": raw_val.get("risk_level") or raw_val.get("overall_risk"),
        "evaluation_status": eval_status,
        "execution_failed": exec_failed,
        "error": str(raw_val.get("error") or ""),
    }


def _is_check_passed(skill_result: dict[str, Any], explicit_risk: str | None = None) -> bool:
    if not isinstance(skill_result, dict) or not skill_result:
        return False
    eval_status = infer_entry_evaluation_status(skill_result)
    if eval_status == EVAL_UNEVALUATED:
        return False
    if eval_status == EVAL_NOT_APPLICABLE:
        return True
    if skill_result.get("execution_failed") is True:
        return False
    if skill_result.get("has_critical_issues") or skill_result.get("disqualification_risk"):
        return False
    risk_level = (explicit_risk or skill_result.get("risk_level") or "").strip().lower()
    if risk_level in ("high", "critical", "unrated", "unknown", "not_assessed"):
        return False
    summary = skill_result.get("summary")
    if isinstance(summary, dict):
        if (
            int(summary.get("failed") or 0) > 0
            or int(summary.get("inconsistent") or 0) > 0
            or int(summary.get("non_compliant") or 0) > 0
        ):
            return False
    if int(skill_result.get("failed") or 0) > 0 or int(skill_result.get("non_compliant") or 0) > 0:
        return False
    checks = skill_result.get("checks")
    if isinstance(checks, list) and any(
        isinstance(c, dict) and str(c.get("status", "")).lower() in ("fail", "inconsistent", "non_compliant")
        for c in checks
    ):
        return False
    return True


def _extract_evidence(data: dict[str, Any], passed: bool) -> str:
    if not isinstance(data, dict) or not data:
        return "检查通过" if passed else "检查未通过"
    if not passed:
        for key in ("checks", "items", "issues"):
            entries = data.get(key)
            if isinstance(entries, list):
                bad = [
                    e for e in entries
                    if isinstance(e, dict)
                    and str(e.get("status", e.get("severity", ""))).lower()
                    in ("fail", "inconsistent", "non_compliant", "high", "critical")
                ]
                if bad:
                    first = bad[0]
                    title = first.get("check_name") or first.get("requirement") or first.get("description") or first.get("detail") or ""
                    detail = first.get("detail") or first.get("suggestion") or ""
                    snippet = f"{title}：{detail}".strip("：")
                    if snippet:
                        return snippet[:120]
        return f"专项检查风险等级：{derive_risk_level(data)}"
    summary = data.get("summary")
    if isinstance(summary, dict) and summary.get("total"):
        return f"核查通过（共 {summary.get('total')} 项，无不通过项）"
    return "专项检查核查通过"


class SelfcheckListSkill(Skill):
    name = "selfcheck_list"
    description = "废标自查清单(综合预防)"
    category = "check"
    version = "2.1.0"
    triggers = ["自查", "废标自查", "提交前检查"]

    async def execute(self, ctx: SkillContext) -> SkillResult:
        raw_results = ctx.parameters.get("check_results")
        if not isinstance(raw_results, dict):
            raw_results = ctx.parameters.get("previous_check_results") or {}

        manual_confirmed_raw = ctx.parameters.get("manual_confirmed_ids") or []
        manual_confirmed_ids: set[str] = {
            str(item_id).strip() for item_id in manual_confirmed_raw if str(item_id).strip()
        }

        raw_mandatory = ctx.parameters.get("mandatory_check_types")
        mandatory_types: list[str] = list(REQUIRED_AUTO_CHECK_TYPES)
        if isinstance(raw_mandatory, (list, tuple, set)):
            for mt in raw_mandatory:
                try:
                    norm_mt = normalize_check_type(str(mt)).value
                except ValueError:
                    norm_mt = str(mt)
                if norm_mt not in mandatory_types:
                    mandatory_types.append(norm_mt)

        # 归一化索引：同时支持 skill 名、CheckType.value、camelCase
        by_type: dict[str, dict[str, Any]] = {}
        for raw_key, raw_val in raw_results.items():
            if not isinstance(raw_key, str):
                continue
            entry = _unwrap_check_entry(raw_val)
            if not entry:
                continue
            try:
                norm_type = normalize_check_type(raw_key).value
            except ValueError:
                continue
            if norm_type in (CheckType.SELFCHECK.value, CheckType.RISK_SCORE.value):
                continue
            by_type[norm_type] = entry

        categories: list[dict[str, Any]] = []
        blocking_reasons: list[str] = []
        manual_confirm_required: list[str] = []

        passed_items = 0
        failed_items = 0
        pending_items = 0
        manual_items = 0
        not_applicable_items = 0

        for category_def in SELFCHECK_ITEMS:
            cat_items: list[dict[str, Any]] = []
            for item in category_def["items"]:
                item_id = item["id"]
                check_type = item["check_type"]
                is_manual = item_id in MANUAL_ITEM_IDS or bool(item.get("manual"))
                entry = by_type.get(check_type)

                source_report_id = entry["source_report_id"] if entry else None
                checked_at = entry["checked_at"] if entry else None
                item_eval_status = EVAL_EVALUATED

                if is_manual:
                    if item_id in manual_confirmed_ids:
                        status = "pass"
                        evidence = "已人工核验确认"
                        passed_items += 1
                    else:
                        status = "manual"
                        evidence = "需人工线下实物/扫描件/CA 核验确认"
                        manual_items += 1
                        manual_confirm_required.append(item_id)
                elif entry is not None:
                    ev_st = entry.get("evaluation_status", EVAL_UNEVALUATED)
                    if entry.get("execution_failed"):
                        status = "pending"
                        item_eval_status = EVAL_UNEVALUATED
                        pending_items += 1
                        err_msg = entry.get("error") or "执行失败或超时"
                        evidence = f"专项检查（{check_type}）执行失败：{err_msg}"
                        blocking_reasons.append(f"{item_id} {item['content']}（检查执行失败：{check_type}）")
                    elif ev_st == EVAL_UNEVALUATED:
                        status = "pending"
                        item_eval_status = EVAL_UNEVALUATED
                        pending_items += 1
                        reason = str(entry["data"].get("unevaluated_reason") or "未产出有效核查证据")
                        evidence = f"专项检查（{check_type}）未完成有效评估：{reason}"
                        blocking_reasons.append(f"{item_id} {item['content']}（未完成评估：{check_type}）")
                    elif ev_st == EVAL_NOT_APPLICABLE:
                        status = "not_applicable"
                        item_eval_status = EVAL_NOT_APPLICABLE
                        not_applicable_items += 1
                        na_reason = str(entry["data"].get("not_applicable_reason") or "业务场景不适用")
                        evidence = f"不适用：{na_reason}"
                    else:
                        passed = _is_check_passed(entry["data"], entry.get("risk_level"))
                        if passed:
                            status = "pass"
                            passed_items += 1
                        else:
                            status = "fail"
                            failed_items += 1
                            blocking_reasons.append(f"{item_id} {item['content']}（未通过）")
                        evidence = _extract_evidence(entry["data"], passed)
                else:
                    status = "pending"
                    item_eval_status = EVAL_UNEVALUATED
                    pending_items += 1
                    evidence = f"尚未执行 {check_type} 专项检查"
                    blocking_reasons.append(f"{item_id} {item['content']}（待检查：{check_type}）")

                cat_items.append({
                    "id": item_id,
                    "content": item["content"],
                    "status": status,
                    "evaluation_status": item_eval_status,
                    "check_type": check_type,
                    "check_skill": item["check_skill"],
                    "source_report_id": source_report_id,
                    "checked_at": checked_at,
                    "evidence": evidence,
                })
            categories.append({
                "category": category_def["category"],
                "items": cat_items,
            })

        # 统计覆盖与必检项（含额外传入的 mandatory_check_types）
        evaluated_types: list[str] = []
        not_applicable_types: list[str] = []
        unevaluated_types: list[str] = []
        failed_checks: list[str] = []
        extra_high_risk = False

        for ct_key, entry in by_type.items():
            ev_st = entry.get("evaluation_status", EVAL_UNEVALUATED)
            if entry.get("execution_failed"):
                failed_checks.append(ct_key)
                unevaluated_types.append(ct_key)
            elif ev_st == EVAL_NOT_APPLICABLE:
                not_applicable_types.append(ct_key)
            elif ev_st == EVAL_EVALUATED:
                evaluated_types.append(ct_key)
                if ct_key in mandatory_types and not _is_check_passed(entry["data"], entry.get("risk_level")):
                    if ct_key not in REQUIRED_AUTO_CHECK_TYPES:
                        extra_high_risk = True
                        blocking_reasons.append(f"必检项 {ct_key} 未通过评估")
            else:
                unevaluated_types.append(ct_key)

        missing_mandatory_checks: list[str] = []
        for mt in mandatory_types:
            if mt not in evaluated_types and mt not in not_applicable_types:
                missing_mandatory_checks.append(mt)
                if mt not in REQUIRED_AUTO_CHECK_TYPES:
                    if mt in failed_checks:
                        blocking_reasons.append(f"必检项 {mt} 执行失败或超时")
                    else:
                        blocking_reasons.append(f"必检项 {mt} 未完成有效评估")
                if mt not in unevaluated_types:
                    unevaluated_types.append(mt)

        evaluated_count = len(evaluated_types)
        not_applicable_count = len(not_applicable_types)
        unevaluated_count = len(unevaluated_types)
        coverage_complete = (
            len(missing_mandatory_checks) == 0
            and len(failed_checks) == 0
            and unevaluated_count == 0
        )

        total_items = sum(len(c["items"]) for c in categories)
        # C3.2 + A2：can_submit = 无 fail、自动项无 pending、且全部必检项完成有效评估（manual 项不阻断提交）
        can_submit = (
            failed_items == 0
            and pending_items == 0
            and not extra_high_risk
            and coverage_complete
        )
        can_release = can_submit
        gate_passed = can_submit
        all_passed = (passed_items + not_applicable_items) == total_items and failed_items == 0 and pending_items == 0 and manual_items == 0

        checked_types = sorted(evaluated_types + not_applicable_types)
        missing_types = [t for t in REQUIRED_AUTO_CHECK_TYPES if t not in evaluated_types and t not in not_applicable_types]

        has_critical_issues = failed_items > 0 or extra_high_risk
        if has_critical_issues:
            risk_level = RISK_HIGH
        elif not coverage_complete or pending_items > 0:
            risk_level = RISK_UNRATED
        else:
            risk_level = RISK_LOW

        evaluation_status = EVAL_EVALUATED if coverage_complete else EVAL_UNEVALUATED

        if has_critical_issues:
            conclusion = "存在废标阻断/不通过项，禁止放行，请先逐项整改"
        elif not coverage_complete or pending_items > 0:
            conclusion = (
                f"尚有必检项未完成有效评估（{', '.join(missing_mandatory_checks or unevaluated_types)}），"
                "禁止放行或评定为低风险，请先补齐必检项"
            )
        else:
            conclusion = "全部自动必检项已完成评估且通过，完成线下人工核验后可提交"

        return SkillResult(
            success=True,
            data={
                "categories": categories,
                "total_items": total_items,
                "passed_items": passed_items,
                "failed_items": failed_items,
                "pending_items": pending_items,
                "manual_items": manual_items,
                "not_applicable_items": not_applicable_items,
                "all_passed": all_passed,
                "can_submit": can_submit,
                "can_release": can_release,
                "gate_passed": gate_passed,
                "evaluation_status": evaluation_status,
                "coverage_complete": coverage_complete,
                "evaluated_count": evaluated_count,
                "unevaluated_count": unevaluated_count,
                "not_applicable_count": not_applicable_count,
                "failed_checks": failed_checks,
                "missing_mandatory_checks": missing_mandatory_checks,
                "blocking_reasons": blocking_reasons,
                "manual_confirm_required": manual_confirm_required,
                "coverage": {
                    "checked_types": checked_types,
                    "missing_types": missing_types,
                    "unevaluated_types": unevaluated_types,
                    "not_applicable_types": not_applicable_types,
                    "evaluated_count": evaluated_count,
                    "unevaluated_count": unevaluated_count,
                    "not_applicable_count": not_applicable_count,
                    "failed_checks": failed_checks,
                    "missing_mandatory_checks": missing_mandatory_checks,
                    "coverage_complete": coverage_complete,
                },
                "risk_level": risk_level,
                "has_critical_issues": has_critical_issues,
                "conclusion": conclusion,
            },
        )
