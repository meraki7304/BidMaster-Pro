"""检查报告落库与读取服务（C2 跨切片契约）。

所有写操作仅 flush 不 commit，由调用方路由或工作流统一管理事务边界。
"""

from __future__ import annotations

from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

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
    # 先尝试原样与小写匹配
    if raw in _CHECK_TYPE_ALIASES:
        return _CHECK_TYPE_ALIASES[raw]
    lower = raw.lower()
    if lower in _CHECK_TYPE_ALIASES:
        return _CHECK_TYPE_ALIASES[lower]

    # 兼容 CheckType.COMPLIANCE 等带枚举类前缀的字符串
    if lower.startswith("checktype."):
        suffix = lower.split(".", 1)[1]
        if suffix in _CHECK_TYPE_ALIASES:
            return _CHECK_TYPE_ALIASES[suffix]

    # 兼容 kebab-case（如 mandatory-req / ai-text-check）与紧凑小写（如 fitScore）
    snake = lower.replace("-", "_").replace(" ", "_")
    if snake in _CHECK_TYPE_ALIASES:
        return _CHECK_TYPE_ALIASES[snake]

    compact = snake.replace("_", "")
    if compact in _CHECK_TYPE_ALIASES:
        return _CHECK_TYPE_ALIASES[compact]

    raise ValueError(f"未知的检查类型: {key!r}")


_RISK_RANK: dict[str, int] = {"low": 1, "medium": 2, "high": 3, "critical": 3}


def max_risk_level(*levels: str | None) -> str:
    """在多个风险等级中取最严重的一个（high > medium > low）。"""
    best = "low"
    best_rank = 1
    for lvl in levels:
        if not isinstance(lvl, str):
            continue
        norm = lvl.strip().lower()
        if norm == "critical":
            norm = "high"
        rank = _RISK_RANK.get(norm, 0)
        if rank > best_rank:
            best_rank = rank
            best = norm
    return best


def derive_risk_level(data: dict[str, Any] | None, check_type: CheckType | None = None) -> str:
    """从检查结果字典统一推导标准风险等级（high / medium / low），取显式值与结构信号中更严重者。"""
    if not isinstance(data, dict) or not data:
        return "low"

    explicit: str | None = None
    for field in ("risk_level", "overall_risk"):
        val = data.get(field)
        if isinstance(val, str):
            norm = val.strip().lower()
            if norm in ("critical", "high", "medium", "low"):
                explicit = "high" if norm == "critical" else norm
                break

    structural = "low"

    if check_type == CheckType.SELFCHECK:
        if data.get("can_submit") is False:
            structural = max_risk_level(structural, "high")

    if (
        data.get("veto")
        or data.get("has_critical_issues")
        or data.get("disqualification_risk")
    ):
        structural = max_risk_level(structural, "high")

    if check_type == CheckType.DISQUALIFICATION and int(data.get("missing") or 0) > 0:
        structural = max_risk_level(structural, "high")

    summary = data.get("summary")
    if isinstance(summary, dict):
        if (
            int(summary.get("failed") or 0) > 0
            or int(summary.get("inconsistent") or 0) > 0
            or int(summary.get("non_compliant") or 0) > 0
        ):
            structural = max_risk_level(structural, "high")
        elif int(summary.get("warning") or 0) > 0:
            structural = max_risk_level(structural, "medium")

    if (
        int(data.get("failed") or 0) > 0
        or int(data.get("non_compliant") or 0) > 0
        or int(data.get("missing") or 0) > 0
    ):
        structural = max_risk_level(structural, "high")
    elif int(data.get("warning") or 0) > 0:
        structural = max_risk_level(structural, "medium")

    checks = data.get("checks")
    if isinstance(checks, list) and checks:
        statuses = {
            str(item.get("status", "")).lower()
            for item in checks
            if isinstance(item, dict)
        }
        if statuses & {"fail", "inconsistent", "non_compliant"}:
            structural = max_risk_level(structural, "high")
        elif "warning" in statuses:
            structural = max_risk_level(structural, "medium")

    issues = data.get("issues")
    if isinstance(issues, list) and issues:
        severities = {
            str(item.get("severity", "")).lower()
            for item in issues
            if isinstance(item, dict)
        }
        if severities & {"critical", "high"}:
            structural = max_risk_level(structural, "high")
        elif "medium" in severities:
            structural = max_risk_level(structural, "medium")

    return max_risk_level(explicit, structural)


def _derive_summary(data: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(data, dict):
        return {}
    if isinstance(data.get("summary"), dict) and data["summary"]:
        return dict(data["summary"])
    if "total_requirements" in data:
        return {
            "total": data.get("total_requirements", 0),
            "compliant": data.get("compliant", 0),
            "non_compliant": data.get("non_compliant", 0),
        }
    if "total_checks" in data:
        return {
            "total": data.get("total_checks", 0),
            "passed": data.get("passed", 0),
            "failed": data.get("failed", 0),
            "warning": data.get("warning", 0),
        }
    if "total_items" in data and "passed_items" in data:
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
        return {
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
    if "composite_score" in data:
        return {
            "composite_score": data.get("composite_score"),
            "risk_level": data.get("risk_level", "low"),
            "veto": bool(data.get("veto", False)),
        }
    return {}


async def save_check_report(
    db: AsyncSession,
    project_id: str,
    check_type: str | CheckType,
    data: dict[str, Any],
) -> CheckReport:
    """落库单项或汇总检查报告（只 flush 不 commit）。"""
    ct = normalize_check_type(check_type)
    payload = data if isinstance(data, dict) else {"value": data}
    risk_level = derive_risk_level(payload, ct)
    summary = _derive_summary(payload)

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


async def load_latest_reports(
    db: AsyncSession,
    project_id: str,
) -> dict[str, dict[str, Any]]:
    """按 created_at 升序扫描，确保同一 CheckType 永远返回最新一份报告。"""
    stmt = (
        select(CheckReport)
        .where(CheckReport.project_id == project_id)
        .order_by(CheckReport.created_at.asc())
    )
    result = await db.execute(stmt)
    reports = result.scalars().all()

    latest: dict[str, dict[str, Any]] = {}
    for report in reports:
        raw_type = report.type.value if isinstance(report.type, CheckType) else str(report.type)
        try:
            key = normalize_check_type(raw_type).value
        except ValueError:
            key = raw_type

        results_dict = report.results if isinstance(report.results, dict) else {}
        risk_level = report.risk_level or derive_risk_level(results_dict)
        latest[key] = {
            "id": str(report.id),
            "results": results_dict,
            "risk_level": risk_level,
            "created_at": report.created_at.isoformat() if report.created_at else None,
        }

    return latest
