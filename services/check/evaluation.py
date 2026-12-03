"""检查结果结构校验、评估状态分类与汇总放行判定（A2 核心模块）。

明确分离：
1. ``evaluation_status``: ``"evaluated"`` | ``"unevaluated"`` | ``"not_applicable"``
2. ``risk_level``: ``"high"`` | ``"medium"`` | ``"low"`` | ``"unrated"`` | ``"not_applicable"``
3. ``can_release`` / ``gate_passed``: 放行门禁（任意必检项未评估/失败/超时或存在高风险项均严禁放行）。
"""

from __future__ import annotations

from typing import Any, Callable, Iterable

EVAL_EVALUATED = "evaluated"
EVAL_UNEVALUATED = "unevaluated"
EVAL_NOT_APPLICABLE = "not_applicable"
VALID_EVALUATION_STATUSES = {EVAL_EVALUATED, EVAL_UNEVALUATED, EVAL_NOT_APPLICABLE}

RISK_HIGH = "high"
RISK_MEDIUM = "medium"
RISK_LOW = "low"
RISK_UNRATED = "unrated"
RISK_NOT_APPLICABLE = "not_applicable"

DEFAULT_PASS_STATUSES = {"pass", "passed", "ok", "consistent", "compliant", "answered", "full"}
DEFAULT_FAIL_STATUSES = {
    "fail",
    "failed",
    "inconsistent",
    "non_compliant",
    "missing",
    "negative_deviation",
    "unanswered",
    "absent",
}
DEFAULT_WARN_STATUSES = {"warning", "partial", "vague"}


def _clean_reason(raw: Any) -> str:
    if raw is None:
        return ""
    return str(raw).strip()


def _detect_explicit_not_applicable(
    result: dict[str, Any],
    *,
    allow_not_applicable: bool,
    extra_detector: Callable[[dict[str, Any]], tuple[bool, str]] | None = None,
) -> tuple[bool, str]:
    if not allow_not_applicable or not isinstance(result, dict):
        return False, ""

    if extra_detector is not None:
        matched, reason = extra_detector(result)
        if matched and len(reason.strip()) >= 4:
            return True, reason.strip()

    eval_st = str(result.get("evaluation_status") or "").strip().lower()
    applicable_flag = result.get("applicable")
    is_na_declared = (
        eval_st == EVAL_NOT_APPLICABLE
        or applicable_flag is False
        or result.get("not_applicable") is True
    )
    if not is_na_declared:
        return False, ""

    for key in ("not_applicable_reason", "applicable_reason", "na_reason", "reason", "detail"):
        reason = _clean_reason(result.get(key))
        if len(reason) >= 4:
            return True, reason
    return False, ""


def make_unevaluated_result(
    reason: str,
    *,
    base: dict[str, Any] | None = None,
    list_field: str | None = None,
    execution_failed: bool = False,
    error: str | None = None,
    bid_source: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """构造标准化的「未完成评估」结果，严禁评为 low 或放行。"""
    data: dict[str, Any] = dict(base) if isinstance(base, dict) else {}
    if list_field:
        if not isinstance(data.get(list_field), list):
            data[list_field] = []
    data["evaluation_status"] = EVAL_UNEVALUATED
    data["risk_level"] = RISK_UNRATED
    if "overall_risk" in data:
        data["overall_risk"] = RISK_UNRATED
    data["has_critical_issues"] = False
    data["can_release"] = False
    data["gate_passed"] = False
    data["unevaluated_reason"] = reason
    data["evidence_count"] = 0
    data["coverage"] = {
        "evaluation_status": EVAL_UNEVALUATED,
        "evidence_count": 0,
        "evaluated": False,
        "complete": False,
    }
    if execution_failed:
        data["execution_failed"] = True
    if error:
        data["error"] = error
    if bid_source is not None:
        data["bid_source"] = dict(bid_source)
    return data


def make_not_applicable_result(
    reason: str,
    *,
    base: dict[str, Any] | None = None,
    list_field: str | None = None,
    bid_source: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """构造标准化的「不适用」结果（需有明确业务不适用依据）。"""
    data: dict[str, Any] = dict(base) if isinstance(base, dict) else {}
    if list_field and not isinstance(data.get(list_field), list):
        data[list_field] = []
    data["evaluation_status"] = EVAL_NOT_APPLICABLE
    data["risk_level"] = RISK_NOT_APPLICABLE
    if "overall_risk" in data:
        data["overall_risk"] = RISK_NOT_APPLICABLE
    data["has_critical_issues"] = False
    data["can_release"] = True
    data["gate_passed"] = True
    data["applicable"] = False
    data["not_applicable_reason"] = reason
    data["evidence_count"] = 0
    data["coverage"] = {
        "evaluation_status": EVAL_NOT_APPLICABLE,
        "evidence_count": 0,
        "evaluated": False,
        "complete": True,
    }
    if bid_source is not None:
        data["bid_source"] = dict(bid_source)
    return data


def validate_checks_list_result(
    raw_result: Any,
    *,
    skill_label: str,
    pass_statuses: set[str] | None = None,
    fail_statuses: set[str] | None = None,
    warn_statuses: set[str] | None = None,
    summary_mode: str = "standard",  # "standard" (passed/failed/warning) | "consistency" (consistent/inconsistent/warning)
    allow_not_applicable: bool = False,
    not_applicable_detector: Callable[[dict[str, Any]], tuple[bool, str]] | None = None,
    extra_critical_keys: Iterable[str] = (),
) -> tuple[dict[str, Any], list[str]]:
    """严格校验以 ``checks`` 列表为核心的专项检查输出。

    - 模型返回空 ``{}``、非 dict、缺少 ``checks`` 列表、或输入非空时给出 0 条合法核查条目且无合法不适用依据：
      强制标记 ``evaluation_status="unevaluated"``、``risk_level="unrated"``、``can_release=False``。
    - 仅当确有合法核查条目时才标记 ``evaluation_status="evaluated"`` 并依据实际核查条目判定风险等级。
    """
    p_set = pass_statuses or ({"consistent"} if summary_mode == "consistency" else {"pass"})
    f_set = fail_statuses or ({"inconsistent"} if summary_mode == "consistency" else {"fail"})
    w_set = warn_statuses or {"warning"}
    allowed_statuses = p_set | f_set | w_set

    if not isinstance(raw_result, dict) or not raw_result:
        reason = f"{skill_label}：模型返回空结果或非预期 JSON 结构，未完成有效评估"
        return make_unevaluated_result(reason, list_field="checks"), [reason]

    result = dict(raw_result)

    is_na, na_reason = _detect_explicit_not_applicable(
        result,
        allow_not_applicable=allow_not_applicable,
        extra_detector=not_applicable_detector,
    )

    if "checks" not in result or not isinstance(result.get("checks"), list):
        if is_na:
            return make_not_applicable_result(na_reason, base=result, list_field="checks"), []
        reason = f"{skill_label}：模型输出缺少核心核查列表字段 checks，未完成有效评估"
        return make_unevaluated_result(reason, base=result, list_field="checks"), [reason]

    raw_checks = result["checks"]
    valid_checks: list[dict[str, Any]] = []
    for entry in raw_checks:
        if not isinstance(entry, dict):
            continue
        raw_st = str(entry.get("status") or "").strip().lower()
        if raw_st not in allowed_statuses:
            continue
        has_label = any(
            _clean_reason(entry.get(k))
            for k in (
                "check_name",
                "check_type",
                "certificate_name",
                "detail",
                "required",
                "tender_requirement",
                "required_by_tender",
                "required_period",
                "location_a",
                "expected",
            )
        )
        if not has_label:
            continue
        normalized_entry = dict(entry)
        normalized_entry["status"] = raw_st
        valid_checks.append(normalized_entry)

    if not valid_checks:
        if is_na:
            return make_not_applicable_result(na_reason, base=result, list_field="checks"), []
        reason = f"{skill_label}：输入非空但未产出有效核查条目，且无合法不适用依据，标记为未评估"
        return make_unevaluated_result(reason, base=result, list_field="checks"), [reason]

    result["checks"] = valid_checks
    failed_items = [c for c in valid_checks if c["status"] in f_set]
    warn_items = [c for c in valid_checks if c["status"] in w_set]
    pass_items = [c for c in valid_checks if c["status"] in p_set]

    if summary_mode == "consistency":
        result["summary"] = {
            "total": len(valid_checks),
            "consistent": len(pass_items),
            "inconsistent": len(failed_items),
            "warning": len(warn_items),
        }
    else:
        result["summary"] = {
            "total": len(valid_checks),
            "passed": len(pass_items),
            "failed": len(failed_items),
            "warning": len(warn_items),
        }
        result["total_checks"] = len(valid_checks)
        result["passed"] = len(pass_items)
        result["failed"] = len(failed_items)
        result["warning"] = len(warn_items)

    extra_critical = any(bool(result.get(k)) for k in extra_critical_keys)
    has_critical = len(failed_items) > 0 or extra_critical
    if has_critical:
        risk_level = RISK_HIGH
    elif warn_items:
        risk_level = RISK_MEDIUM
    else:
        risk_level = RISK_LOW

    result["evaluation_status"] = EVAL_EVALUATED
    result["risk_level"] = risk_level
    result["has_critical_issues"] = has_critical
    result["can_release"] = not has_critical
    result["gate_passed"] = not has_critical
    result["evidence_count"] = len(valid_checks)
    result["coverage"] = {
        "evaluation_status": EVAL_EVALUATED,
        "evidence_count": len(valid_checks),
        "evaluated": True,
        "complete": True,
    }

    warnings: list[str] = []
    if failed_items:
        if summary_mode == "consistency":
            warnings.append(f"发现{len(failed_items)}处不一致")
        else:
            warnings.append(f"{skill_label}: {len(failed_items)}项不通过")
    return result, warnings


def infer_entry_evaluation_status(data: dict[str, Any] | None) -> str:
    """从单份检查结果中统一识别 evaluation_status（兼容新旧结构与测试 mock）。"""
    if not isinstance(data, dict) or not data:
        return EVAL_UNEVALUATED

    explicit = str(data.get("evaluation_status") or "").strip().lower()
    if explicit in VALID_EVALUATION_STATUSES:
        return explicit

    if data.get("execution_failed") is True:
        return EVAL_UNEVALUATED

    risk_raw = str(data.get("risk_level") or data.get("overall_risk") or "").strip().lower()
    if risk_raw in ("unrated", "unknown", "not_assessed", "incomplete"):
        return EVAL_UNEVALUATED
    if risk_raw == RISK_NOT_APPLICABLE:
        return EVAL_NOT_APPLICABLE

    # 兼容历史/算法/测试结构：检查是否确有结构化核查证据
    for list_key in ("checks", "items", "categories"):
        val = data.get(list_key)
        if isinstance(val, list) and len(val) > 0:
            return EVAL_EVALUATED

    # ai_text_check 0 问题时需具备整体质量与统计字段
    if isinstance(data.get("issues"), list):
        if len(data["issues"]) > 0:
            return EVAL_EVALUATED
        if (
            str(data.get("overall_quality") or "").strip().lower() in ("excellent", "good", "fair", "poor")
            and (isinstance(data.get("by_type"), dict) or isinstance(data.get("total_issues"), (int, float)))
        ):
            return EVAL_EVALUATED

    # fit_score / duplicate_check / risk_score 等确定性或评分结构
    if isinstance(data.get("fit_score"), (int, float)) and not isinstance(data.get("fit_score"), bool):
        return EVAL_EVALUATED
    if isinstance(data.get("internal_duplicate"), dict) or isinstance(data.get("duplicate_score"), (int, float)):
        return EVAL_EVALUATED
    if isinstance(data.get("composite_score"), (int, float)) and isinstance(data.get("dimensions"), dict):
        if any(
            isinstance(v, dict) and v.get("status") == "assessed"
            for v in data["dimensions"].values()
        ):
            return EVAL_EVALUATED

    # 带有非空统计 summary（total > 0）的旧历史报告
    summary = data.get("summary")
    if isinstance(summary, dict):
        for cnt_key in ("total", "total_checks", "total_requirements", "total_items"):
            try:
                if int(summary.get(cnt_key) or 0) > 0:
                    return EVAL_EVALUATED
            except (TypeError, ValueError):
                pass
    for cnt_key in ("total_checks", "total_requirements", "total_mandatory", "total_clauses", "total_items"):
        try:
            if int(data.get(cnt_key) or 0) > 0:
                return EVAL_EVALUATED
        except (TypeError, ValueError):
            pass

    return EVAL_UNEVALUATED


def build_aggregate_check_verdict(
    *,
    check_entries: dict[str, dict[str, Any]],
    mandatory_types: Iterable[str],
    selfcheck_data: dict[str, Any] | None = None,
    risk_score_data: dict[str, Any] | None = None,
    skipped_types: Iterable[str] = (),
) -> dict[str, Any]:
    """统一计算全面体检 / 终审聚合的覆盖统计、风险等级、放行门禁与结论。

    ``check_entries`` 键为归一化 CheckType.value（或路由键），值为形如
    ``{"success": bool, "data": dict | None, "error": str | None}`` 的本轮实际产出条目。
    """
    from services.check.persistence import derive_risk_level, normalize_check_type

    norm_entries: dict[str, dict[str, Any]] = {}
    for raw_k, raw_v in (check_entries or {}).items():
        if not isinstance(raw_k, str) or not isinstance(raw_v, dict):
            continue
        try:
            nk = normalize_check_type(raw_k).value
        except ValueError:
            nk = raw_k
        norm_entries[nk] = raw_v

    norm_mandatory: list[str] = []
    for mt in mandatory_types or ():
        try:
            val = normalize_check_type(mt).value
        except ValueError:
            val = str(mt)
        if val not in norm_mandatory:
            norm_mandatory.append(val)

    norm_skipped: set[str] = set()
    for st in skipped_types or ():
        try:
            norm_skipped.add(normalize_check_type(st).value)
        except ValueError:
            norm_skipped.add(str(st))

    evaluated_checks: list[str] = []
    unevaluated_checks: list[str] = []
    not_applicable_checks: list[str] = []
    failed_checks: list[str] = []
    high_risk_checks: list[str] = []
    medium_risk_checks: list[str] = []

    for ct_key, entry in norm_entries.items():
        if ct_key in norm_skipped:
            continue
        data = entry.get("data") if isinstance(entry.get("data"), dict) else None
        if entry.get("success") is False or (isinstance(data, dict) and data.get("execution_failed") is True):
            failed_checks.append(ct_key)
            unevaluated_checks.append(ct_key)
            continue

        ev_status = infer_entry_evaluation_status(data)
        if ev_status == EVAL_NOT_APPLICABLE:
            not_applicable_checks.append(ct_key)
        elif ev_status == EVAL_EVALUATED and data is not None:
            evaluated_checks.append(ct_key)
            lvl = derive_risk_level(data)
            if (
                lvl == RISK_HIGH
                or bool(data.get("has_critical_issues"))
                or bool(data.get("disqualification_risk"))
                or bool(data.get("veto"))
            ):
                high_risk_checks.append(ct_key)
            elif lvl == RISK_MEDIUM:
                medium_risk_checks.append(ct_key)
        else:
            unevaluated_checks.append(ct_key)

    missing_mandatory_checks: list[str] = [
        mt
        for mt in norm_mandatory
        if mt not in evaluated_checks and mt not in not_applicable_checks
    ]
    for mt in missing_mandatory_checks:
        if mt not in unevaluated_checks:
            unevaluated_checks.append(mt)

    # 被跳过的必检项同样阻止宣称覆盖完整
    if norm_skipped:
        for st in sorted(norm_skipped):
            if st in norm_mandatory and st not in missing_mandatory_checks:
                missing_mandatory_checks.append(st)
            if st not in unevaluated_checks:
                unevaluated_checks.append(st)

    evaluated_count = len(evaluated_checks)
    not_applicable_count = len(not_applicable_checks)
    unevaluated_count = len(unevaluated_checks)

    coverage_complete = (
        len(missing_mandatory_checks) == 0
        and len(failed_checks) == 0
        and unevaluated_count == 0
        and (evaluated_count > 0 or not_applicable_count > 0)
    )

    sc = selfcheck_data if isinstance(selfcheck_data, dict) else {}
    rs = risk_score_data if isinstance(risk_score_data, dict) else {}

    has_critical_issues = (
        len(high_risk_checks) > 0
        or bool(rs.get("veto"))
        or str(rs.get("risk_level") or "").lower() in ("high", "critical")
        or int(sc.get("failed_items") or 0) > 0
    )

    if has_critical_issues:
        risk_level = RISK_HIGH
    elif not coverage_complete:
        risk_level = RISK_UNRATED
    elif str(rs.get("risk_level") or "").lower() == RISK_MEDIUM or len(medium_risk_checks) > 0:
        risk_level = RISK_MEDIUM
    elif evaluated_count > 0:
        risk_level = RISK_LOW
    elif not_applicable_count > 0:
        risk_level = RISK_NOT_APPLICABLE
    else:
        risk_level = RISK_UNRATED

    selfcheck_blocks = bool(sc) and sc.get("can_submit") is False
    can_release = (
        coverage_complete
        and not has_critical_issues
        and risk_level not in (RISK_HIGH, RISK_UNRATED)
        and not selfcheck_blocks
        and not bool(rs.get("veto"))
        and evaluated_count > 0
    )
    gate_passed = can_release
    evaluation_status = EVAL_EVALUATED if coverage_complete else EVAL_UNEVALUATED

    unmet_list = missing_mandatory_checks or unevaluated_checks
    if has_critical_issues and not coverage_complete:
        conclusion = (
            f"存在高风险或废标阻断项，且必检项未完成有效评估（未完成：{', '.join(unmet_list)}），"
            "禁止放行，请先处理标记项并补齐未完成检查"
        )
    elif has_critical_issues:
        conclusion = "存在高风险或废标阻断项，不建议提交，请先处理标记项"
    elif not coverage_complete:
        conclusion = (
            f"部分必检项未完成有效评估或执行失败（{', '.join(unmet_list)}），"
            "无法评定为低风险或放行，请修复并重新执行未完成检查"
        )
    elif selfcheck_blocks:
        conclusion = "废标自查清单存在未通过或待检查项，暂不满足放行条件，请先逐项闭环"
    elif risk_level == RISK_MEDIUM:
        conclusion = "全部必检项已完成评估，存在中风险/待核实项，请复核整改后进入人工终审确认"
    else:
        conclusion = "全部必检项已完成评估且未发现高风险问题，可进入人工终审确认"

    return {
        "evaluation_status": evaluation_status,
        "risk_level": risk_level,
        "has_critical_issues": has_critical_issues,
        "can_release": can_release,
        "gate_passed": gate_passed,
        "coverage_complete": coverage_complete,
        "evaluated_count": evaluated_count,
        "unevaluated_count": unevaluated_count,
        "not_applicable_count": not_applicable_count,
        "evaluated_checks": evaluated_checks,
        "unevaluated_checks": unevaluated_checks,
        "not_applicable_checks": not_applicable_checks,
        "failed_checks": failed_checks,
        "missing_mandatory_checks": missing_mandatory_checks,
        "conclusion": conclusion,
        "coverage": {
            "evaluation_status": evaluation_status,
            "evaluated_count": evaluated_count,
            "unevaluated_count": unevaluated_count,
            "not_applicable_count": not_applicable_count,
            "failed_checks": failed_checks,
            "missing_mandatory_checks": missing_mandatory_checks,
            "coverage_complete": coverage_complete,
        },
    }
