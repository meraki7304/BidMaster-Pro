"""废标自查清单 Skill（C3.2：支持双键消费、人工确认四态、can_submit 与覆盖度）。"""

from __future__ import annotations

from typing import Any

from core.skill_engine.base import Skill, SkillContext, SkillResult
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
    """兼容 load_latest_reports 条目、full-check 包装条目与原始 skill data 字典。"""
    if not isinstance(raw_val, dict) or not raw_val:
        return None

    # load_latest_reports 格式: {"id", "results", "risk_level", "created_at"}
    if "results" in raw_val and isinstance(raw_val.get("results"), dict):
        return {
            "data": raw_val["results"],
            "source_report_id": raw_val.get("id"),
            "checked_at": raw_val.get("created_at"),
            "risk_level": raw_val.get("risk_level"),
        }

    # full-check 包装格式: {"success", "data", "error"}
    if "success" in raw_val and "data" in raw_val:
        if not raw_val.get("success") or not isinstance(raw_val.get("data"), dict):
            return None
        return {
            "data": raw_val["data"],
            "source_report_id": raw_val.get("report_id"),
            "checked_at": raw_val.get("checked_at"),
            "risk_level": raw_val["data"].get("risk_level"),
        }

    return {
        "data": raw_val,
        "source_report_id": None,
        "checked_at": None,
        "risk_level": raw_val.get("risk_level") or raw_val.get("overall_risk"),
    }


def _is_check_passed(skill_result: dict[str, Any], explicit_risk: str | None = None) -> bool:
    if not skill_result:
        return False
    if skill_result.get("has_critical_issues") or skill_result.get("disqualification_risk"):
        return False
    risk_level = (explicit_risk or skill_result.get("risk_level") or "").strip().lower()
    if risk_level in ("high", "critical"):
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
    version = "2.0.0"
    triggers = ["自查", "废标自查", "提交前检查"]

    async def execute(self, ctx: SkillContext) -> SkillResult:
        raw_results = ctx.parameters.get("check_results")
        if not isinstance(raw_results, dict):
            raw_results = ctx.parameters.get("previous_check_results") or {}

        manual_confirmed_raw = ctx.parameters.get("manual_confirmed_ids") or []
        manual_confirmed_ids: set[str] = {
            str(item_id).strip() for item_id in manual_confirmed_raw if str(item_id).strip()
        }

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

        for category_def in SELFCHECK_ITEMS:
            cat_items: list[dict[str, Any]] = []
            for item in category_def["items"]:
                item_id = item["id"]
                check_type = item["check_type"]
                is_manual = item_id in MANUAL_ITEM_IDS or bool(item.get("manual"))
                entry = by_type.get(check_type)

                source_report_id = entry["source_report_id"] if entry else None
                checked_at = entry["checked_at"] if entry else None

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
                    pending_items += 1
                    evidence = f"尚未执行 {check_type} 专项检查"
                    blocking_reasons.append(f"{item_id} {item['content']}（待检查：{check_type}）")

                cat_items.append({
                    "id": item_id,
                    "content": item["content"],
                    "status": status,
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

        total_items = sum(len(c["items"]) for c in categories)
        # C3.2 定义：can_submit = 无 fail 且自动项无 pending（manual 项不阻断提交）
        can_submit = failed_items == 0 and pending_items == 0
        all_passed = passed_items == total_items

        checked_types = sorted(by_type.keys())
        missing_types = [t for t in REQUIRED_AUTO_CHECK_TYPES if t not in by_type]

        return SkillResult(
            success=True,
            data={
                "categories": categories,
                "total_items": total_items,
                "passed_items": passed_items,
                "failed_items": failed_items,
                "pending_items": pending_items,
                "manual_items": manual_items,
                "all_passed": all_passed,
                "can_submit": can_submit,
                "blocking_reasons": blocking_reasons,
                "manual_confirm_required": manual_confirm_required,
                "coverage": {
                    "checked_types": checked_types,
                    "missing_types": missing_types,
                },
                "risk_level": "low" if can_submit else "high",
                "has_critical_issues": failed_items > 0,
            },
        )
