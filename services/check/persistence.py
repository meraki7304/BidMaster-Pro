"""检查报告落库与读取服务（C2 跨切片契约 + A1 选稿快照 + A2 评估覆盖度与未评级语义）。

所有写操作仅 flush 不 commit，由调用方路由或工作流统一管理事务边界。
"""

from __future__ import annotations

from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from services.check.bid_source import normalize_bid_source_snapshot
from services.check.evaluation import (
    EVAL_EVALUATED,
    EVAL_NOT_APPLICABLE,
    EVAL_UNEVALUATED,
    RISK_HIGH,
    RISK_LOW,
    RISK_MEDIUM,
    RISK_NOT_APPLICABLE,
    RISK_UNRATED,
    infer_entry_evaluation_status,
)
from services.models import CheckReport, CheckType

# Skill 名称 -> CheckType 映射（供 Agent 工具 persist 钩子、自查清单、风险评分共用）
SKILL_TO_CHECK_TYPE: dict[str, CheckType] = {
    "compliance_check": CheckType.COMPLIANCE,
    "disqualification_check": CheckType.DISQUALIFICATION,
    "duplicate_check": CheckType.DUPLICATE,
    "consistency_check": CheckType.CONSISTENCY,
    "docx_format": CheckType.FORMAT,
    "format_check": CheckType.FORMAT,
    "qualification_check": CheckType.QUALIFICATION,
    "deposit_check": CheckType.DEPOSIT,
    "signature_check": CheckType.SIGNATURE,
    "validity_check": CheckType.VALIDITY,
    "pricing_check": CheckType.PRICING,
    "mandatory_req_check": CheckType.MANDATORY,
    "selfcheck_list": CheckType.SELFCHECK,
    "fit_score": CheckType.FIT_SCORE,
    "ai_text_check": CheckType.AI_TEXT,
    "cross_check": CheckType.CROSS_CHECK,
    "sample_report_check": CheckType.SAMPLE_REPORT,
    "joint_bid_check": CheckType.JOINT_BID,
    "ebid_submit_check": CheckType.EBID_SUBMIT,
    "pricing_logic_check": CheckType.PRICING_LOGIC,
    "doc_integrity": CheckType.DOC_INTEGRITY,
    "doc_integrity_check": CheckType.DOC_INTEGRITY,
    "risk_score": CheckType.RISK_SCORE,
}

# 额外别名：camelCase / kebab-case / 简写 -> CheckType
_CHECK_TYPE_ALIASES: dict[str, CheckType] = {
    # CheckType 枚举值与枚举名
    **{ct.value: ct for ct in CheckType},
    **{ct.name.lower(): ct for ct in CheckType},
    # Skill 名称
    **SKILL_TO_CHECK_TYPE,
    # camelCase（前端与 upload-check / _CHECK_SKILL_MAP 使用）
    "fitscore": CheckType.FIT_SCORE,
    "aitext": CheckType.AI_TEXT,
    "aitextcheck": CheckType.AI_TEXT,
    "riskscore": CheckType.RISK_SCORE,
    "mandatoryreq": CheckType.MANDATORY,
    "mandatoryreqcheck": CheckType.MANDATORY,
    "docintegrity": CheckType.DOC_INTEGRITY,
    "docintegritycheck": CheckType.DOC_INTEGRITY,
    "crosscheck": CheckType.CROSS_CHECK,
    "samplereport": CheckType.SAMPLE_REPORT,
    "samplereportcheck": CheckType.SAMPLE_REPORT,
    "jointbid": CheckType.JOINT_BID,
    "jointbidcheck": CheckType.JOINT_BID,
    "ebidsubmit": CheckType.EBID_SUBMIT,
    "ebidsubmitcheck": CheckType.EBID_SUBMIT,
    "pricinglogic": CheckType.PRICING_LOGIC,
    "pricinglogiccheck": CheckType.PRICING_LOGIC,
    "selfchecklist": CheckType.SELFCHECK,
    # 简写/别名
    "dq": CheckType.DISQUALIFICATION,
    "mandatory_req": CheckType.MANDATORY,
    "ebid": CheckType.EBID_SUBMIT,
    "joint": CheckType.JOINT_BID,
    "sample": CheckType.SAMPLE_REPORT,
    "ai_text_check": CheckType.AI_TEXT,
}


def normalize_check_type(key: str | CheckType) -> CheckType:
    """将 CheckType 枚举、枚举值、camelCase、kebab-case 或 skill 名归一化为 CheckType。"""
    if isinstance(key, CheckType):
        return key
    if not isinstance(key, str) or not key.strip():
        raise ValueError(f"无效的检查类型: {key!r}")

    raw = key.strip()
    if raw in _CHECK_TYPE_ALIASES:
        return _CHECK_TYPE_ALIASES[raw]
    lower = raw.lower()
    if lower in _CHECK_TYPE_ALIASES:
        return _CHECK_TYPE_ALIASES[lower]

    if lower.startswith("checktype."):
        suffix = lower.split(".", 1)[1]
        if suffix in _CHECK_TYPE_ALIASES:
            return _CHECK_TYPE_ALIASES[suffix]

    snake = lower.replace("-", "_").replace(" ", "_")
    if snake in _CHECK_TYPE_ALIASES:
        return _CHECK_TYPE_ALIASES[snake]

    compact = snake.replace("_", "")
    if compact in _CHECK_TYPE_ALIASES:
        return _CHECK_TYPE_ALIASES[compact]

    raise ValueError(f"未知的检查类型: {key!r}")


_RISK_RANK: dict[str, int] = {
    RISK_NOT_APPLICABLE: 0,
    RISK_LOW: 1,
    RISK_MEDIUM: 2,
    RISK_UNRATED: 3,
    "unknown": 3,
    "not_assessed": 3,
    RISK_HIGH: 4,
    "critical": 4,
}


def max_risk_level(*levels: str | None) -> str:
    """在多个风险等级中取最严重的一个（high > unrated > medium > low > not_applicable）。"""
    best: str | None = None
    best_rank = -1
    for lvl in levels:
        if not isinstance(lvl, str):
            continue
        norm = lvl.strip().lower()
        if norm == "critical":
            norm = RISK_HIGH
        elif norm in ("unknown", "not_assessed", "incomplete"):
            norm = RISK_UNRATED
        rank = _RISK_RANK.get(norm, -1)
        if rank > best_rank:
            best_rank = rank
            best = norm
    return best if best is not None else RISK_LOW


def derive_risk_level(data: dict[str, Any] | None, check_type: CheckType | None = None) -> str:
    """从检查结果字典统一推导标准风险等级（high / medium / low / unrated / not_applicable）。

    关键约束（A2）：
    - 空字典、未评估（evaluation_status='unevaluated'）、执行失败或必检项未覆盖完整时，
      绝不允许返回 'low'，须返回 'unrated'（若已确认高风险/废标问题则返回 'high'）。
    - 仅当业务场景明确不适用时返回 'not_applicable'。
    """
    if not isinstance(data, dict) or not data:
        return RISK_UNRATED

    eval_status = infer_entry_evaluation_status(data)
    if eval_status == EVAL_NOT_APPLICABLE:
        return RISK_NOT_APPLICABLE

    explicit: str | None = None
    for field in ("risk_level", "overall_risk"):
        val = data.get(field)
        if isinstance(val, str):
            norm = val.strip().lower()
            if norm in ("critical", "high", "medium", "low"):
                explicit = RISK_HIGH if norm == "critical" else norm
                break
            if norm in ("unrated", "unknown", "not_assessed", "incomplete"):
                explicit = RISK_UNRATED
                break
            if norm == RISK_NOT_APPLICABLE:
                explicit = RISK_NOT_APPLICABLE
                break

    structural: str | None = None

    if (
        data.get("veto")
        or data.get("has_critical_issues")
        or data.get("disqualification_risk")
    ):
        structural = max_risk_level(structural, RISK_HIGH)

    if check_type == CheckType.SELFCHECK:
        failed_items = int(data.get("failed_items") or 0)
        pending_items = int(data.get("pending_items") or 0)
        if failed_items > 0:
            structural = max_risk_level(structural, RISK_HIGH)
        elif data.get("can_submit") is False or pending_items > 0 or data.get("coverage_complete") is False:
            structural = max_risk_level(structural, RISK_UNRATED)

    if check_type == CheckType.DISQUALIFICATION and int(data.get("missing") or 0) > 0:
        structural = max_risk_level(structural, RISK_HIGH)

    summary = data.get("summary")
    if isinstance(summary, dict):
        if (
            int(summary.get("failed") or 0) > 0
            or int(summary.get("inconsistent") or 0) > 0
            or int(summary.get("non_compliant") or 0) > 0
        ):
            structural = max_risk_level(structural, RISK_HIGH)
        elif int(summary.get("warning") or 0) > 0:
            structural = max_risk_level(structural, RISK_MEDIUM)

    if (
        int(data.get("failed") or 0) > 0
        or int(data.get("non_compliant") or 0) > 0
        or int(data.get("missing") or 0) > 0
    ):
        structural = max_risk_level(structural, RISK_HIGH)
    elif int(data.get("warning") or 0) > 0:
        structural = max_risk_level(structural, RISK_MEDIUM)

    checks = data.get("checks")
    if isinstance(checks, list) and checks:
        statuses = {
            str(item.get("status", "")).lower()
            for item in checks
            if isinstance(item, dict)
        }
        if statuses & {"fail", "inconsistent", "non_compliant"}:
            structural = max_risk_level(structural, RISK_HIGH)
        elif "warning" in statuses:
            structural = max_risk_level(structural, RISK_MEDIUM)

    issues = data.get("issues")
    if isinstance(issues, list) and issues:
        severities = {
            str(item.get("severity", "")).lower()
            for item in issues
            if isinstance(item, dict)
        }
        if severities & {"critical", "high"}:
            structural = max_risk_level(structural, RISK_HIGH)
        elif "medium" in severities:
            structural = max_risk_level(structural, RISK_MEDIUM)

    # 未评估/覆盖不完整/存在失败必检项：高风险优先，其次必须维持 unrated（绝不给 low）
    incomplete = (
        eval_status == EVAL_UNEVALUATED
        or data.get("execution_failed") is True
        or data.get("coverage_complete") is False
        or int(data.get("unevaluated_count") or 0) > 0
        or bool(data.get("failed_checks"))
        or bool(data.get("missing_mandatory_checks"))
    )
    if incomplete:
        if structural == RISK_HIGH or explicit == RISK_HIGH:
            return RISK_HIGH
        return RISK_UNRATED

    if explicit is None and structural is None:
        return RISK_LOW if eval_status == EVAL_EVALUATED else RISK_UNRATED
    return max_risk_level(explicit, structural)


def _derive_summary(data: dict[str, Any], check_type: CheckType | None = None) -> dict[str, Any]:
    if not isinstance(data, dict):
        return {}

    summary: dict[str, Any] = {}
    if isinstance(data.get("summary"), dict) and data["summary"]:
        summary = dict(data["summary"])
    elif "total_requirements" in data:
        summary = {
            "total": data.get("total_requirements", 0),
            "compliant": data.get("compliant", 0),
            "non_compliant": data.get("non_compliant", 0),
        }
    elif "total_checks" in data:
        summary = {
            "total": data.get("total_checks", 0),
            "passed": data.get("passed", 0),
            "failed": data.get("failed", 0),
            "warning": data.get("warning", 0),
        }
    elif "total_items" in data and "passed_items" in data:
        total_items = int(data.get("total_items", 0) or 0)
        passed_items = int(data.get("passed_items", 0) or 0)
        failed_items = int(data.get("failed_items", 0) or 0)
        pending_items = int(data.get("pending_items", 0) or 0)
        manual_items = int(data.get("manual_items", 0) or 0)
        can_submit = (
            data["can_submit"]
            if isinstance(data.get("can_submit"), bool)
            else (failed_items == 0 and pending_items == 0)
        )
        all_passed = (
            data["all_passed"]
            if isinstance(data.get("all_passed"), bool)
            else (total_items > 0 and passed_items == total_items)
        )
        summary = {
            "total": total_items,
            "passed": passed_items,
            "failed": failed_items,
            "pending": pending_items,
            "manual": manual_items,
            "all_passed": all_passed,
            "can_submit": can_submit,
            "blocking_reasons": list(data.get("blocking_reasons") or []),
            "manual_confirm_required": list(data.get("manual_confirm_required") or []),
        }
    elif "composite_score" in data or check_type == CheckType.RISK_SCORE:
        summary = {
            "composite_score": data.get("composite_score"),
            "risk_level": derive_risk_level(data, check_type),
            "veto": bool(data.get("veto", False)),
        }

    # 统一附带评估状态、放行门禁、覆盖统计与选稿快照，保证列表/详情/导出一致
    eval_status = infer_entry_evaluation_status(data)
    risk_level = derive_risk_level(data, check_type)
    summary["evaluation_status"] = eval_status
    summary["risk_level"] = risk_level

    if isinstance(data.get("can_release"), bool):
        summary["can_release"] = data["can_release"]
    else:
        summary["can_release"] = (
            eval_status in (EVAL_EVALUATED, EVAL_NOT_APPLICABLE)
            and risk_level not in (RISK_HIGH, RISK_UNRATED)
            and not bool(data.get("has_critical_issues"))
            and not bool(data.get("veto"))
            and data.get("can_submit") is not False
        )
    if isinstance(data.get("gate_passed"), bool):
        summary["gate_passed"] = data["gate_passed"]
    else:
        summary["gate_passed"] = summary["can_release"]

    for cov_key in (
        "coverage_complete",
        "evaluated_count",
        "unevaluated_count",
        "not_applicable_count",
        "failed_checks",
        "missing_mandatory_checks",
        "unevaluated_reason",
        "not_applicable_reason",
        "conclusion",
    ):
        if cov_key in data and data[cov_key] is not None:
            summary[cov_key] = data[cov_key]

    bid_source = normalize_bid_source_snapshot(data.get("bid_source"))
    if bid_source is not None:
        summary["bid_source"] = bid_source

    return summary


async def save_check_report(
    db: AsyncSession,
    project_id: str,
    check_type: str | CheckType,
    data: dict[str, Any],
    *,
    bid_source: dict[str, Any] | None = None,
) -> CheckReport:
    """落库单项或汇总检查报告（只 flush 不 commit），自动写入选稿快照与评估元数据。"""
    ct = normalize_check_type(check_type)
    payload = dict(data) if isinstance(data, dict) else {"value": data}

    norm_source = normalize_bid_source_snapshot(bid_source or payload.get("bid_source"))
    if norm_source is not None:
        payload["bid_source"] = norm_source

    eval_status = infer_entry_evaluation_status(payload)
    payload.setdefault("evaluation_status", eval_status)
    risk_level = derive_risk_level(payload, ct)
    if payload.get("risk_level") != risk_level:
        payload["risk_level"] = risk_level
    if "can_release" not in payload:
        payload["can_release"] = (
            eval_status in (EVAL_EVALUATED, EVAL_NOT_APPLICABLE)
            and risk_level not in (RISK_HIGH, RISK_UNRATED)
            and not bool(payload.get("has_critical_issues"))
            and not bool(payload.get("veto"))
            and payload.get("can_submit") is not False
        )
    if "gate_passed" not in payload:
        payload["gate_passed"] = bool(payload["can_release"])

    summary = _derive_summary(payload, ct)

    report = CheckReport(
        project_id=project_id,
        type=ct.value,
        results=payload,
        risk_level=risk_level,
        summary=summary,
    )
    db.add(report)
    await db.flush()
    return report


def _report_matches_bid_source(
    report: CheckReport,
    *,
    bid_source_version: str | None = None,
    content_sha256: str | None = None,
) -> bool:
    if not bid_source_version and not content_sha256:
        return True
    results_dict = report.results if isinstance(report.results, dict) else {}
    summary_dict = report.summary if isinstance(report.summary, dict) else {}
    snap = normalize_bid_source_snapshot(
        results_dict.get("bid_source") or summary_dict.get("bid_source")
    )
    if snap is None:
        return False
    if bid_source_version and snap.get("version") != bid_source_version:
        return False
    if content_sha256 and snap.get("content_sha256") != content_sha256:
        return False
    return True


async def load_latest_reports(
    db: AsyncSession,
    project_id: str,
    *,
    bid_source_version: str | None = None,
    content_sha256: str | None = None,
) -> dict[str, dict[str, Any]]:
    """按 created_at 升序扫描，确保同一 CheckType 永远返回最新一份报告。

    可选按 ``bid_source_version`` / ``content_sha256`` 过滤，防止旧稿历史报告混入新稿评估。
    """
    stmt = (
        select(CheckReport)
        .where(CheckReport.project_id == project_id)
        .order_by(CheckReport.created_at.asc())
    )
    result = await db.execute(stmt)
    reports = result.scalars().all()

    latest: dict[str, dict[str, Any]] = {}
    for report in reports:
        if not _report_matches_bid_source(
            report,
            bid_source_version=bid_source_version,
            content_sha256=content_sha256,
        ):
            continue
        raw_type = report.type.value if isinstance(report.type, CheckType) else str(report.type)
        try:
            ct = normalize_check_type(raw_type)
            key = ct.value
        except ValueError:
            ct = None
            key = raw_type

        results_dict = report.results if isinstance(report.results, dict) else {}
        summary_dict = report.summary if isinstance(report.summary, dict) else {}
        risk_level = derive_risk_level(results_dict, ct) if results_dict else (report.risk_level or RISK_UNRATED)
        eval_status = infer_entry_evaluation_status(results_dict)
        bid_source = normalize_bid_source_snapshot(
            results_dict.get("bid_source") or summary_dict.get("bid_source")
        )
        latest[key] = {
            "id": str(report.id),
            "results": results_dict,
            "risk_level": risk_level,
            "evaluation_status": eval_status,
            "bid_source": bid_source,
            "created_at": report.created_at.isoformat() if report.created_at else None,
        }

    return latest
