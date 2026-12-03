"""前后轮标书审查消缺对比引擎（C6：项目模式与外部上传模式共用）。

核心职责：
1. 标准化不同检查 Skill 与持久化报告的子项结构，严格遵守 A2 评估态/风险态分离语义；
2. 计算两轮审查（Round N-1 vs Round N 或项目定稿 V1 vs V2）的子项级消缺迁移：
   - ``resolved_checks``：上轮存在高/中风险或未通过 -> 本轮已评估通过（或不适用）
   - ``persisting_checks``：上轮未通过/中风险/未评估 -> 本轮仍未通过/中风险/未评估
   - ``regressed_checks``：上轮已评估通过 -> 本轮新增失败/高风险/中风险/未评估
   - ``newly_evaluated_checks``：上轮缺失/跳过/未评估 -> 本轮首次完成有效评估
   - ``unchanged_passed_checks``：上轮通过 -> 本轮仍通过
   - ``not_rechecked_checks``：上轮存在但本轮未重跑（严守 A2：绝不伪装成新稿通过）
3. 提取各子项失败/待核实条目标题，计算条目级已消缺列表、待继续整改列表与新增条目列表。
"""

from __future__ import annotations

import re
from typing import Any

from services.check.check_registry import CHECK_TYPE_TO_ROUTE_KEY
from services.check.evaluation import (
    DEFAULT_FAIL_STATUSES,
    DEFAULT_PASS_STATUSES,
    DEFAULT_WARN_STATUSES,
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
from services.check.persistence import derive_risk_level, normalize_check_type

# 汇总类报告（在存在原子专项检查时不重复计入子项消缺计数）
AGGREGATE_CHECK_TYPES: set[str] = {"selfcheck", "risk_score"}

CHECK_DISPLAY_LABELS: dict[str, str] = {
    "compliance": "合规性检查",
    "disqualification": "废标项检查",
    "qualification": "资质核查",
    "pricing": "报价核查",
    "fit_score": "贴合度评分",
    "selfcheck": "废标自查清单",
    "deposit": "保证金核查",
    "signature": "签章核查",
    "validity": "有效期核查",
    "consistency": "一致性校验",
    "duplicate": "标书查重",
    "mandatory": "★▲参数对照",
    "doc_integrity": "文件完整性",
    "ai_text": "AI文本检查",
    "risk_score": "综合风险评分",
    "cross_check": "交叉比对",
    "sample_report": "样品/检测报告",
    "joint_bid": "联合投标协议",
    "ebid_submit": "电子投标提交",
    "pricing_logic": "报价逻辑闭环",
    "format": "版式格式检查",
}

_PUNCT_SPACE_RE = re.compile(r"[\s`~!@#$%^&*()\-_=+\[\]{};:'\",.<>/?\\|，。！？；：、“”‘’（）【】《》·…]+")

_PASS_WORDS = DEFAULT_PASS_STATUSES | {"satisfied", "matched", "confirmed"}
_FAIL_WORDS = DEFAULT_FAIL_STATUSES | {"error", "high", "critical"}
_WARN_WORDS = DEFAULT_WARN_STATUSES | {"pending", "uncertain", "review"}


def canonical_check_key(raw_key: str) -> str:
    """将路由键/枚举名统一为 CheckType.value（未知键保留原串）。"""
    try:
        return normalize_check_type(raw_key).value
    except ValueError:
        return str(raw_key or "").strip()


def route_key_for_check(norm_key: str) -> str:
    if norm_key == "selfcheck":
        return "selfcheck"
    if norm_key == "risk_score":
        return "riskScore"
    return CHECK_TYPE_TO_ROUTE_KEY.get(norm_key, norm_key)


def label_for_check(norm_key: str) -> str:
    return CHECK_DISPLAY_LABELS.get(norm_key, norm_key)


def _clean_text(value: Any, max_len: int = 160) -> str:
    if value is None:
        return ""
    s = re.sub(r"\s+", " ", str(value)).strip()
    if s.lower() in ("null", "none", "undefined"):
        return ""
    if len(s) > max_len:
        return s[: max_len - 1].rstrip() + "…"
    return s


def _first_text(obj: dict[str, Any], *keys: str, max_len: int = 160) -> str:
    for key in keys:
        val = _clean_text(obj.get(key), max_len=max_len)
        if val:
            return val
    return ""


def _normalize_fingerprint_token(text: str) -> str:
    return _PUNCT_SPACE_RE.sub("", (text or "").lower())


def _is_skipped_entry(raw_entry: dict[str, Any]) -> bool:
    if raw_entry.get("skipped") is True or raw_entry.get("status") == "skipped":
        return True
    if raw_entry.get("success") is False:
        err = str(raw_entry.get("error") or "")
        if any(
            token in err
            for token in ("未提供招标文件", "缺少招标文件", "未上传招标文件", "已跳过该比对项")
        ):
            return True
    return False


def _unwrap_check_entry(raw_entry: Any) -> tuple[dict[str, Any], bool, bool, str]:
    """拆包单条检查记录，返回 (payload, is_skipped, execution_failed, error_text)。"""
    if not isinstance(raw_entry, dict):
        return {}, False, True, "返回格式异常"

    if _is_skipped_entry(raw_entry):
        return {}, True, False, str(raw_entry.get("error") or "")

    # 兼容三种入参形态：
    # 1) load_latest_reports / DB 序列化项: {"id": ..., "results": {...}, "risk_level": ...}
    # 2) full_check / upload_recheck all_results 条目: {"success": ..., "data": {...}, "error": ...}
    # 3) 原始 Skill 输出字典: {"checks": [...], "risk_level": ...}
    if isinstance(raw_entry.get("results"), dict):
        payload = raw_entry["results"]
    elif isinstance(raw_entry.get("data"), dict):
        payload = raw_entry["data"]
    else:
        payload = raw_entry

    error_text = _clean_text(raw_entry.get("error") or payload.get("error") or payload.get("unevaluated_reason"))
    execution_failed = (
        raw_entry.get("success") is False
        or payload.get("execution_failed") is True
    )
    return payload, False, execution_failed, error_text


def _classify_item_severity(item: dict[str, Any], source_kind: str) -> str | None:
    """判断明细条目是否为问题条目；返回 'fail' | 'warning' | None（通过）。"""
    if source_kind == "issues":
        sev = _first_text(item, "severity").lower()
        if sev in ("critical", "high"):
            return "fail"
        return "warning"

    st = _first_text(item, "status", "response_status").lower()
    quality = _first_text(item, "response_quality")
    risk_raw = _first_text(item, "risk_level").lower()

    if st in _PASS_WORDS or ("合规" in st and "不合规" not in st) or ("通过" in st and "不通过" not in st):
        return None
    if (
        st in _FAIL_WORDS
        or "不合规" in st
        or "未响应" in st
        or "负偏离" in st
        or "缺失" in st
        or "不通过" in st
    ):
        return "fail"
    if st in _WARN_WORDS or "部分" in st or "模糊" in st or "警告" in st:
        return "warning"

    if (
        item.get("response_found") is False
        or "缺失" in quality
        or "未响应" in quality
        or "负偏离" in quality
        or risk_raw in ("high", "critical")
    ):
        return "fail"
    if "模糊" in quality or "部分" in quality or risk_raw == "medium":
        return "warning"
    if item.get("response_found") is True or "明确" in quality or risk_raw == "low":
        return None
    return None


def extract_problem_items(
    norm_key: str,
    raw_entry: Any,
) -> list[dict[str, Any]]:
    """从单个检查子项结果中提取关键失败/待整改条目标题与指纹。"""
    payload, is_skipped, execution_failed, error_text = _unwrap_check_entry(raw_entry)
    if is_skipped:
        return []

    route_key = route_key_for_check(norm_key)
    check_label = label_for_check(norm_key)
    items_out: list[dict[str, Any]] = []
    seen_fps: dict[str, int] = {}

    def _add_item(
        *,
        title: str,
        severity: str,
        item_id: str = "",
        detail: str = "",
        suggestion: str = "",
    ) -> None:
        clean_title = _clean_text(title, max_len=140) or f"{check_label}异常项"
        base_token = _normalize_fingerprint_token(item_id) if item_id else _normalize_fingerprint_token(clean_title)
        if not base_token:
            base_token = f"idx{len(items_out)}"
        base_fp = f"{norm_key}:{base_token}"
        dup_cnt = seen_fps.get(base_fp, 0)
        seen_fps[base_fp] = dup_cnt + 1
        fp = base_fp if dup_cnt == 0 else f"{base_fp}#{dup_cnt + 1}"
        items_out.append(
            {
                "fingerprint": fp,
                "check_type": norm_key,
                "route_key": route_key,
                "check_label": check_label,
                "item_id": item_id or None,
                "title": clean_title,
                "severity": severity,
                "detail": _clean_text(detail, max_len=240),
                "suggestion": _clean_text(suggestion, max_len=200),
            }
        )

    if execution_failed:
        _add_item(
            title=f"{check_label}执行失败",
            severity="unevaluated",
            item_id="execution_failed",
            detail=error_text or "子项执行异常，未完成有效评估",
        )
        return items_out

    eval_status = infer_entry_evaluation_status(payload)
    if eval_status == EVAL_NOT_APPLICABLE:
        return []
    if eval_status == EVAL_UNEVALUATED:
        _add_item(
            title=f"{check_label}未完成有效评估",
            severity="unevaluated",
            item_id="unevaluated",
            detail=error_text or _first_text(payload, "unevaluated_reason", "conclusion") or "缺少有效核查依据",
        )
        return items_out

    # 1) checks / items / issues / categories 明细提取
    if isinstance(payload.get("items"), list):
        for idx, it in enumerate(payload["items"]):
            if not isinstance(it, dict):
                continue
            sev = _classify_item_severity(it, "items")
            if sev is None:
                continue
            item_id = _first_text(it, "clause_id", "param_id", "id")
            title = _first_text(
                it,
                "requirement",
                "scoring_item",
                "clause_content",
                "check_name",
                "title",
                "name",
                "content",
                "item",
            ) or f"{check_label}问题 #{idx + 1}"
            detail = _first_text(it, "gap_analysis", "detail", "deviation")
            suggestion = _first_text(it, "suggestion")
            _add_item(title=title, severity=sev, item_id=item_id, detail=detail, suggestion=suggestion)

    elif isinstance(payload.get("checks"), list):
        for idx, chk in enumerate(payload["checks"]):
            if not isinstance(chk, dict):
                continue
            sev = _classify_item_severity(chk, "checks")
            if sev is None:
                continue
            title = _first_text(
                chk,
                "check_name",
                "certificate_name",
                "requirement",
                "title",
                "name",
                "check_type",
                "required_by_tender",
                "detail",
            ) or f"{check_label}核查项 #{idx + 1}"
            # 仅当存在明确业务 ID 或标准 check_type 且与 check_name 一一对应时才用稳定指纹
            item_id = _first_text(chk, "id", "clause_id", "param_id")
            detail = _first_text(chk, "detail", "found_in_bid", "actual")
            suggestion = _first_text(chk, "suggestion")
            _add_item(title=title, severity=sev, item_id=item_id, detail=detail, suggestion=suggestion)

    elif isinstance(payload.get("issues"), list):
        for idx, iss in enumerate(payload["issues"]):
            if not isinstance(iss, dict):
                continue
            sev = _classify_item_severity(iss, "issues")
            if sev is None:
                continue
            title = _first_text(iss, "description", "title", "type", "original") or f"{check_label}文本问题 #{idx + 1}"
            detail = _first_text(iss, "location", "detail")
            suggestion = _first_text(iss, "suggestion")
            _add_item(title=title, severity=sev, detail=detail, suggestion=suggestion)

    elif isinstance(payload.get("categories"), list):
        for cat in payload["categories"]:
            if not isinstance(cat, dict) or not isinstance(cat.get("items"), list):
                continue
            for sub in cat["items"]:
                if not isinstance(sub, dict):
                    continue
                st = _first_text(sub, "status").lower()
                if st not in ("fail", "failed", "pending", "error"):
                    continue
                item_id = _first_text(sub, "id", "code", "item_id")
                title = _first_text(sub, "name", "title", "check_name") or item_id or "自查未通过项"
                _add_item(
                    title=title,
                    severity="fail" if st in ("fail", "failed", "error") else "warning",
                    item_id=item_id,
                    detail=_first_text(sub, "detail", "reason"),
                    suggestion=_first_text(sub, "suggestion"),
                )

    # 2) 标书查重 / 贴合度评分等非列表主结构
    if not items_out:
        try:
            ct_enum = normalize_check_type(norm_key)
        except ValueError:
            ct_enum = None
        risk_lvl = derive_risk_level(payload, ct_enum)
        if risk_lvl in (RISK_HIGH, RISK_MEDIUM):
            if isinstance(payload.get("fit_score"), (int, float)):
                _add_item(
                    title=f"方案贴合度偏低（{payload['fit_score']}分）",
                    severity="fail" if risk_lvl == RISK_HIGH else "warning",
                    item_id="fit_score",
                    detail=_first_text(payload, "summary", "conclusion"),
                )
            elif isinstance(payload.get("internal_duplicate"), dict) or isinstance(payload.get("duplicate_score"), (int, float)):
                dup_score = payload.get("duplicate_score")
                _add_item(
                    title=f"标书重复度偏高（{dup_score}%）" if dup_score is not None else "标书查重检出高重复风险",
                    severity="fail" if risk_lvl == RISK_HIGH else "warning",
                    item_id="duplicate_risk",
                    detail=_first_text(payload, "summary", "conclusion"),
                )
            else:
                _add_item(
                    title=f"{check_label}存在{'高' if risk_lvl == RISK_HIGH else '中'}风险项",
                    severity="fail" if risk_lvl == RISK_HIGH else "warning",
                    item_id=f"{norm_key}_risk",
                    detail=_first_text(payload, "conclusion", "risk_summary", "detail"),
                )

    return items_out


def summarize_check_entry(norm_key: str, raw_entry: Any) -> dict[str, Any]:
    """将单个检查结果归一为可比较的状态快照。"""
    payload, is_skipped, execution_failed, error_text = _unwrap_check_entry(raw_entry)
    try:
        ct_enum = normalize_check_type(norm_key)
    except ValueError:
        ct_enum = None

    if is_skipped:
        return {
            "check_type": norm_key,
            "route_key": route_key_for_check(norm_key),
            "label": label_for_check(norm_key),
            "outcome": "skipped",
            "evaluation_status": "skipped",
            "risk_level": "skipped",
            "problem_items": [],
            "error": error_text,
        }

    if execution_failed:
        items = extract_problem_items(norm_key, raw_entry)
        return {
            "check_type": norm_key,
            "route_key": route_key_for_check(norm_key),
            "label": label_for_check(norm_key),
            "outcome": "unevaluated",
            "evaluation_status": EVAL_UNEVALUATED,
            "risk_level": RISK_UNRATED,
            "problem_items": items,
            "error": error_text,
        }

    eval_status = infer_entry_evaluation_status(payload)
    if eval_status == EVAL_NOT_APPLICABLE:
        return {
            "check_type": norm_key,
            "route_key": route_key_for_check(norm_key),
            "label": label_for_check(norm_key),
            "outcome": "not_applicable",
            "evaluation_status": EVAL_NOT_APPLICABLE,
            "risk_level": RISK_NOT_APPLICABLE,
            "problem_items": [],
            "error": "",
        }

    risk_level = derive_risk_level(payload, ct_enum)
    items = extract_problem_items(norm_key, raw_entry)

    if eval_status == EVAL_UNEVALUATED or risk_level == RISK_UNRATED:
        outcome = "unevaluated"
    elif (
        risk_level == RISK_HIGH
        or bool(payload.get("has_critical_issues"))
        or bool(payload.get("disqualification_risk"))
        or bool(payload.get("veto"))
        or any(it.get("severity") == "fail" for it in items)
    ):
        outcome = "failed_high"
        risk_level = RISK_HIGH
    elif risk_level == RISK_MEDIUM or any(it.get("severity") == "warning" for it in items):
        outcome = "warning_medium"
        if risk_level == RISK_LOW:
            risk_level = RISK_MEDIUM
    else:
        outcome = "passed"
        risk_level = RISK_LOW

    return {
        "check_type": norm_key,
        "route_key": route_key_for_check(norm_key),
        "label": label_for_check(norm_key),
        "outcome": outcome,
        "evaluation_status": eval_status,
        "risk_level": risk_level,
        "problem_items": items,
        "error": error_text,
    }


def _normalize_round_map(
    raw_checks: dict[str, Any] | None,
    *,
    drop_aggregates_when_atomic_present: bool = True,
) -> dict[str, dict[str, Any]]:
    """将一轮检查字典归一化为 {CheckType.value: summary_dict}。"""
    if not isinstance(raw_checks, dict):
        return {}
    normalized: dict[str, dict[str, Any]] = {}
    for raw_k, raw_v in raw_checks.items():
        if not isinstance(raw_k, str) or raw_v is None:
            continue
        nk = canonical_check_key(raw_k)
        normalized[nk] = summarize_check_entry(nk, raw_v)

    if drop_aggregates_when_atomic_present:
        has_atomic = any(k not in AGGREGATE_CHECK_TYPES for k in normalized)
        if has_atomic:
            for agg_key in list(AGGREGATE_CHECK_TYPES):
                normalized.pop(agg_key, None)
    return normalized


def extract_problem_route_keys(raw_checks: dict[str, Any] | None) -> list[str]:
    """提取一轮结果中存在高/中风险、失败或未评估的子项路由键（供前端「仅复检问题项」一键使用）。"""
    summaries = _normalize_round_map(raw_checks, drop_aggregates_when_atomic_present=True)
    out: list[str] = []
    for nk, info in summaries.items():
        if info["outcome"] in ("failed_high", "warning_medium", "unevaluated"):
            rk = info["route_key"]
            if rk not in out:
                out.append(rk)
    return out


def compare_check_rounds(
    previous_checks: dict[str, Any] | None,
    current_checks: dict[str, Any] | None,
    *,
    scope: str = "targeted_recheck",
    previous_meta: dict[str, Any] | None = None,
    current_meta: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """比较两轮审查结果，输出结构化子项级与条目级消缺对比摘要。

    A2 约束：
    - 仅对本轮实际执行/覆盖到的子项做消缺与通过迁移判定；
    - 上轮存在但本轮未重跑的子项一律记录在 ``not_rechecked_checks``（其中上轮异常项另记
      ``unverified_previous_problem_checks``），绝不视作本轮已通过或已消缺。
    """
    prev_map = _normalize_round_map(previous_checks, drop_aggregates_when_atomic_present=True)
    curr_map = _normalize_round_map(current_checks, drop_aggregates_when_atomic_present=True)

    if not prev_map:
        return {
            "has_previous": False,
            "scope": scope,
            "previous_round": dict(previous_meta) if isinstance(previous_meta, dict) else None,
            "current_round": dict(current_meta) if isinstance(current_meta, dict) else None,
            "compared_checks": list(curr_map.keys()),
            "resolved_checks": [],
            "persisting_checks": [],
            "regressed_checks": [],
            "newly_evaluated_checks": [
                k for k, v in curr_map.items() if v["evaluation_status"] in (EVAL_EVALUATED, EVAL_NOT_APPLICABLE)
            ],
            "unchanged_passed_checks": [],
            "not_rechecked_checks": [],
            "unverified_previous_problem_checks": [],
            "counts": {
                "resolved_checks": 0,
                "persisting_checks": 0,
                "regressed_checks": 0,
                "newly_evaluated_checks": sum(
                    1 for v in curr_map.values() if v["evaluation_status"] in (EVAL_EVALUATED, EVAL_NOT_APPLICABLE)
                ),
                "unchanged_passed_checks": 0,
                "not_rechecked_checks": 0,
                "resolved_items": 0,
                "persisting_items": 0,
                "new_items": 0,
                "remaining_items": sum(len(v["problem_items"]) for v in curr_map.values()),
                "unverified_previous_items": 0,
            },
            "resolved_items": [],
            "persisting_items": [],
            "new_items": [],
            "remaining_items": [it for v in curr_map.values() for it in v["problem_items"]],
            "unverified_previous_items": [],
            "check_details": [],
            "summary_text": "首次审查基线已建立，修改标书后复检将自动生成消缺对比",
        }

    compared_checks: list[str] = []
    resolved_checks: list[str] = []
    persisting_checks: list[str] = []
    regressed_checks: list[str] = []
    newly_evaluated_checks: list[str] = []
    unchanged_passed_checks: list[str] = []
    not_rechecked_checks: list[str] = []
    unverified_previous_problem_checks: list[str] = []

    resolved_items: list[dict[str, Any]] = []
    persisting_items: list[dict[str, Any]] = []
    new_items: list[dict[str, Any]] = []
    unverified_previous_items: list[dict[str, Any]] = []
    check_details: list[dict[str, Any]] = []

    passed_outcomes = {"passed", "not_applicable"}
    risk_problem_outcomes = {"failed_high", "warning_medium"}
    unresolved_outcomes = {"failed_high", "warning_medium", "unevaluated"}

    # 1) 遍历本轮执行到的全部子项（保序）
    for nk, curr in curr_map.items():
        if curr["outcome"] == "skipped":
            if nk in prev_map:
                not_rechecked_checks.append(nk)
                if prev_map[nk]["outcome"] in unresolved_outcomes:
                    unverified_previous_problem_checks.append(nk)
                    unverified_previous_items.extend(prev_map[nk]["problem_items"])
            continue

        compared_checks.append(nk)
        prev = prev_map.get(nk)
        prev_outcome = prev["outcome"] if prev else "absent"
        curr_outcome = curr["outcome"]

        # 条目级消缺比对
        prev_items = prev["problem_items"] if prev else []
        curr_items = curr["problem_items"]
        prev_by_fp = {it["fingerprint"]: it for it in prev_items}
        curr_by_fp = {it["fingerprint"]: it for it in curr_items}

        chk_resolved_items: list[dict[str, Any]] = []
        chk_persisting_items: list[dict[str, Any]] = []
        chk_new_items: list[dict[str, Any]] = []

        if curr_outcome in passed_outcomes:
            # 本轮已评估通过：上轮该子项全部问题条目均已消缺
            chk_resolved_items = list(prev_items)
        else:
            for fp, pit in prev_by_fp.items():
                if fp in curr_by_fp:
                    chk_persisting_items.append(curr_by_fp[fp])
                else:
                    # 仅当本轮完成了有效评估且该问题条目消失时才计入已消缺；本轮未评估则不得宣称已消缺
                    if curr_outcome != "unevaluated":
                        chk_resolved_items.append(pit)
                    else:
                        chk_persisting_items.append(pit)
            for fp, cit in curr_by_fp.items():
                if fp not in prev_by_fp:
                    chk_new_items.append(cit)

        resolved_items.extend(chk_resolved_items)
        persisting_items.extend(chk_persisting_items)
        new_items.extend(chk_new_items)

        # 子项级迁移归类
        if prev_outcome in ("absent", "skipped"):
            if curr["evaluation_status"] in (EVAL_EVALUATED, EVAL_NOT_APPLICABLE):
                newly_evaluated_checks.append(nk)
                transition = "newly_evaluated"
            else:
                persisting_checks.append(nk)
                transition = "persisting"
        elif prev_outcome in risk_problem_outcomes:
            if curr_outcome in passed_outcomes:
                resolved_checks.append(nk)
                transition = "resolved"
            else:
                persisting_checks.append(nk)
                transition = "persisting"
        elif prev_outcome == "unevaluated":
            if curr_outcome in passed_outcomes:
                newly_evaluated_checks.append(nk)
                transition = "newly_evaluated"
            elif curr_outcome in risk_problem_outcomes:
                newly_evaluated_checks.append(nk)
                persisting_checks.append(nk)
                transition = "persisting"
            else:
                persisting_checks.append(nk)
                transition = "persisting"
        else:
            # prev_outcome in passed_outcomes
            if curr_outcome in passed_outcomes:
                unchanged_passed_checks.append(nk)
                transition = "unchanged_passed"
            else:
                regressed_checks.append(nk)
                transition = "regressed"

        check_details.append(
            {
                "check_type": nk,
                "route_key": curr["route_key"],
                "label": curr["label"],
                "transition": transition,
                "previous_evaluation_status": prev["evaluation_status"] if prev else "absent",
                "current_evaluation_status": curr["evaluation_status"],
                "previous_risk_level": prev["risk_level"] if prev else "absent",
                "current_risk_level": curr["risk_level"],
                "previous_issue_count": len(prev_items),
                "current_issue_count": len(curr_items),
                "resolved_items": chk_resolved_items,
                "persisting_items": chk_persisting_items,
                "new_items": chk_new_items,
            }
        )

    # 2) 上轮存在、本轮未重跑的子项（如定向复检未勾选的项）：显式记录为 not_rechecked
    for nk, prev in prev_map.items():
        if nk in curr_map:
            continue
        if prev["outcome"] == "skipped":
            continue
        not_rechecked_checks.append(nk)
        if prev["outcome"] in unresolved_outcomes:
            unverified_previous_problem_checks.append(nk)
            unverified_previous_items.extend(prev["problem_items"])
        check_details.append(
            {
                "check_type": nk,
                "route_key": prev["route_key"],
                "label": prev["label"],
                "transition": "not_rechecked",
                "previous_evaluation_status": prev["evaluation_status"],
                "current_evaluation_status": "not_rechecked",
                "previous_risk_level": prev["risk_level"],
                "current_risk_level": "not_rechecked",
                "previous_issue_count": len(prev["problem_items"]),
                "current_issue_count": 0,
                "resolved_items": [],
                "persisting_items": [],
                "new_items": [],
            }
        )

    remaining_items = [*persisting_items, *new_items]
    counts = {
        "resolved_checks": len(resolved_checks),
        "persisting_checks": len(persisting_checks),
        "regressed_checks": len(regressed_checks),
        "newly_evaluated_checks": len(newly_evaluated_checks),
        "unchanged_passed_checks": len(unchanged_passed_checks),
        "not_rechecked_checks": len(not_rechecked_checks),
        "resolved_items": len(resolved_items),
        "persisting_items": len(persisting_items),
        "new_items": len(new_items),
        "remaining_items": len(remaining_items),
        "unverified_previous_items": len(unverified_previous_items),
    }

    summary_text = (
        f"已消缺 {counts['resolved_checks']} 项 · "
        f"待继续优化 {counts['persisting_checks']} 项 · "
        f"新增风险 {counts['regressed_checks']} 项"
    )
    if counts["newly_evaluated_checks"] > 0:
        summary_text += f" · 新增评估 {counts['newly_evaluated_checks']} 项"

    return {
        "has_previous": True,
        "scope": scope,
        "previous_round": dict(previous_meta) if isinstance(previous_meta, dict) else None,
        "current_round": dict(current_meta) if isinstance(current_meta, dict) else None,
        "compared_checks": compared_checks,
        "resolved_checks": resolved_checks,
        "persisting_checks": persisting_checks,
        "regressed_checks": regressed_checks,
        "newly_evaluated_checks": newly_evaluated_checks,
        "unchanged_passed_checks": unchanged_passed_checks,
        "not_rechecked_checks": not_rechecked_checks,
        "unverified_previous_problem_checks": unverified_previous_problem_checks,
        "counts": counts,
        "resolved_items": resolved_items,
        "persisting_items": persisting_items,
        "new_items": new_items,
        "remaining_items": remaining_items,
        "unverified_previous_items": unverified_previous_items,
        "check_details": check_details,
        "summary_text": summary_text,
    }
