from __future__ import annotations

import asyncio
from collections import OrderedDict
from datetime import datetime, timezone
import json
import logging
import os
import re
import tempfile
import time
import uuid
from pathlib import Path
from typing import Any
from urllib.parse import quote

from fastapi import APIRouter, Body, Depends, File, Form, HTTPException, Query, UploadFile
from fastapi.responses import Response
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm.attributes import flag_modified

from core.settings import get_settings
from core.skill_engine.base import SkillContext
from core.task_manager import AsyncTask, TaskManager, ensure_task_access
from services.check.bid_source import (
    BidSourceError,
    bind_uploaded_bid_document,
    compute_content_sha256,
    inspect_project_bid_source,
    make_ephemeral_upload_snapshot,
    normalize_bid_source_snapshot,
    resolve_project_bid_source,
    set_project_bid_source,
)
from services.check.check_registry import (
    CHECK_SKILL_MAP,
    CHECK_TYPE_TO_ROUTE_KEY,
    FULL_CHECK_TYPES,
    UPLOAD_CHECK_TYPE_MAP,
    _CHECK_SKILL_MAP,  # noqa: F401
    _CHECK_TYPE_TO_ROUTE_KEY,  # noqa: F401
    _UPLOAD_CHECK_TYPE_MAP,  # noqa: F401
    _build_skill_params,  # noqa: F401
    build_skill_params,
    instantiate_check_skill,
)
from services.check.evaluation import (
    EVAL_EVALUATED,
    EVAL_NOT_APPLICABLE,
    EVAL_UNEVALUATED,
    RISK_HIGH,
    RISK_LOW,
    RISK_UNRATED,
    build_aggregate_check_verdict,
    infer_entry_evaluation_status,
    make_unevaluated_result,
)
from services.check.persistence import (
    _derive_summary,
    derive_risk_level,
    load_latest_reports,
    normalize_check_type,
    save_check_report,
)
from services.check.revision_diff import (
    compare_check_rounds,
    extract_problem_route_keys,
)
from services.check.skills._passage_matcher import extract_analysis_context
from services.check.skills.selfcheck_list_skill import REQUIRED_AUTO_CHECK_TYPES
from services.database import async_session, get_db
from services.llm_factory import get_agent_llm, get_llm_gateway
from services.middleware.rbac_middleware import (
    get_current_user,
    has_permission,
    load_project_with_access,
)
from services.models import (
    Analysis,
    Chapter,
    CheckReport,
    CheckType,
    Document,
    DocumentType,
    Project,
    ProjectStatus,
    User,
    UserRole,
)
from services.news.skills.notification_skill import send_in_app_notification

logger = logging.getLogger(__name__)

router = APIRouter(dependencies=[Depends(get_current_user)])

# 记录每个检查异步任务的发起人，用于 GET /task/{task_id} 归属校验
_TASK_OWNERS: dict[str, str] = {}

_ALLOWED_CHECK_TASK_TYPES: set[str] = {
    "full_check",
    "upload_full_check",
    "single_check",
    "upload_single_check",
    "upload_recheck",
    "selfcheck_rerun",
}

# 外部上传模式受控复检会话表（按 owner_id 隔离，有界容量与 TTL 防内存膨胀）
_UPLOAD_SESSION_MAX_COUNT = 200
_UPLOAD_SESSION_TTL_SECONDS = 24 * 3600
_UPLOAD_SESSION_MAX_ROUNDS = 20
upload_check_sessions: OrderedDict[str, dict[str, Any]] = OrderedDict()


def reset_upload_check_sessions() -> None:
    """清空外部上传复检会话表（供测试隔离或维护重置使用）。"""
    upload_check_sessions.clear()


def _prune_upload_check_sessions() -> None:
    now = time.time()
    expired = [
        sid
        for sid, rec in upload_check_sessions.items()
        if float(rec.get("expires_at") or 0) <= now
    ]
    for sid in expired:
        upload_check_sessions.pop(sid, None)
    while len(upload_check_sessions) > _UPLOAD_SESSION_MAX_COUNT:
        upload_check_sessions.popitem(last=False)


def _create_upload_check_session(
    *,
    owner_id: str,
    tender_text: str,
    tender_filename: str | None,
    project_id: str | None = None,
) -> dict[str, Any]:
    _prune_upload_check_sessions()
    session_id = uuid.uuid4().hex
    now_ts = time.time()
    now_iso = datetime.now(timezone.utc).isoformat()
    clean_tender = tender_text or ""
    record: dict[str, Any] = {
        "session_id": session_id,
        "owner_id": str(owner_id),
        "created_at": now_iso,
        "updated_at": now_iso,
        "expires_at": now_ts + _UPLOAD_SESSION_TTL_SECONDS,
        "tender_text": clean_tender,
        "tender_filename": tender_filename or None,
        "tender_sha256": compute_content_sha256(clean_tender) if clean_tender.strip() else "",
        "project_id": project_id or None,
        "rounds": [],
    }
    upload_check_sessions[session_id] = record
    _prune_upload_check_sessions()
    return record


def _get_upload_check_session(session_id: str, current_user: User) -> dict[str, Any]:
    """按 owner_id 严格隔离读取外部上传复检会话（不存在返回 404，跨用户返回 403）。"""
    _prune_upload_check_sessions()
    sid = (session_id or "").strip()
    record = upload_check_sessions.get(sid)
    if record is None:
        raise HTTPException(
            status_code=404,
            detail="审查复检会话不存在或已过期，请重新上传招标与投标文件发起首轮审查",
        )
    if str(record.get("owner_id")) != str(current_user.id):
        raise HTTPException(status_code=403, detail="无权访问他人的审查复检会话")
    upload_check_sessions.move_to_end(sid)
    record["expires_at"] = time.time() + _UPLOAD_SESSION_TTL_SECONDS
    return record


def _append_upload_session_round(
    session_id: str | None,
    *,
    scope: str,
    check_types: list[str],
    bid_filename: str | None,
    tender_filename: str | None,
    bid_source: dict[str, Any] | None,
    data: dict[str, Any],
    verdict: dict[str, Any] | None = None,
    selfcheck: dict[str, Any] | None = None,
    risk_score: dict[str, Any] | None = None,
    comparison: dict[str, Any] | None = None,
    tender_reused: bool = False,
) -> dict[str, Any] | None:
    if not session_id:
        return None
    record = upload_check_sessions.get(session_id)
    if record is None:
        return None

    rounds: list[dict[str, Any]] = record.setdefault("rounds", [])
    round_no = (rounds[-1]["round_no"] + 1) if rounds else 1
    now_iso = datetime.now(timezone.utc).isoformat()
    v = verdict or {}
    problem_checks = extract_problem_route_keys(data)
    round_entry: dict[str, Any] = {
        "round_no": round_no,
        "created_at": now_iso,
        "scope": scope,
        "check_types": list(check_types),
        "bid_filename": bid_filename,
        "tender_filename": tender_filename,
        "tender_reused": bool(tender_reused),
        "bid_source": dict(bid_source) if isinstance(bid_source, dict) else None,
        "data": dict(data) if isinstance(data, dict) else {},
        "evaluation_status": v.get("evaluation_status", EVAL_UNEVALUATED),
        "risk_level": v.get("risk_level", RISK_UNRATED),
        "can_release": bool(v.get("can_release", False)),
        "gate_passed": bool(v.get("gate_passed", False)),
        "coverage_complete": bool(v.get("coverage_complete", False)),
        "has_critical": bool(v.get("has_critical_issues", False)),
        "conclusion": str(v.get("conclusion") or ""),
        "selfcheck": selfcheck,
        "risk_score": risk_score,
        "comparison": comparison,
        "problem_checks": problem_checks,
    }
    rounds.append(round_entry)
    if len(rounds) > _UPLOAD_SESSION_MAX_ROUNDS:
        del rounds[: len(rounds) - _UPLOAD_SESSION_MAX_ROUNDS]
    record["updated_at"] = now_iso
    record["expires_at"] = time.time() + _UPLOAD_SESSION_TTL_SECONDS
    upload_check_sessions.move_to_end(session_id)
    return round_entry


def _serialize_upload_session(record: dict[str, Any]) -> dict[str, Any]:
    rounds = record.get("rounds") or []
    return {
        "session_id": record["session_id"],
        "created_at": record["created_at"],
        "updated_at": record["updated_at"],
        "tender_filename": record.get("tender_filename"),
        "has_tender": bool(str(record.get("tender_text") or "").strip()),
        "tender_text_length": len(str(record.get("tender_text") or "")),
        "round_count": len(rounds),
        "latest_round_no": rounds[-1]["round_no"] if rounds else 0,
        "latest_problem_checks": list(rounds[-1].get("problem_checks") or []) if rounds else [],
        "rounds": [
            {
                "round_no": r["round_no"],
                "created_at": r["created_at"],
                "scope": r["scope"],
                "check_types": r["check_types"],
                "bid_filename": r["bid_filename"],
                "tender_filename": r["tender_filename"],
                "tender_reused": r.get("tender_reused", False),
                "bid_source": r.get("bid_source"),
                "evaluation_status": r.get("evaluation_status"),
                "risk_level": r.get("risk_level"),
                "can_release": r.get("can_release", False),
                "gate_passed": r.get("gate_passed", False),
                "coverage_complete": r.get("coverage_complete", False),
                "has_critical": r.get("has_critical", False),
                "conclusion": r.get("conclusion", ""),
                "problem_checks": r.get("problem_checks", []),
                "comparison": r.get("comparison"),
                "data": r.get("data", {}),
                "selfcheck": r.get("selfcheck"),
                "risk_score": r.get("risk_score"),
            }
            for r in rounds
        ],
    }


def _parse_recheck_check_types(
    raw_check_types: list[str] | None,
    mode: str = "auto",
) -> tuple[list[str], bool]:
    """解析定向/全量复检子项参数，返回 (route_keys, is_full_recheck)。"""
    mode_norm = (mode or "auto").strip().lower()
    tokens: list[str] = []
    for raw in raw_check_types or []:
        if raw is None:
            continue
        s = str(raw).strip()
        if not s:
            continue
        if s.startswith("[") and s.endswith("]"):
            try:
                parsed = json.loads(s)
            except json.JSONDecodeError as exc:
                raise HTTPException(status_code=400, detail=f"check_types JSON 格式无效: {exc}") from exc
            if not isinstance(parsed, list):
                raise HTTPException(status_code=400, detail="check_types 必须为字符串数组")
            for item in parsed:
                item_s = str(item or "").strip()
                if item_s:
                    tokens.append(item_s)
        elif "," in s:
            for part in s.split(","):
                part_s = part.strip()
                if part_s:
                    tokens.append(part_s)
        else:
            tokens.append(s)

    if (
        mode_norm == "full"
        or not tokens
        or any(t.lower() in ("fullcheck", "full_check", "full", "all") for t in tokens)
    ):
        return list(FULL_CHECK_TYPES), True

    resolved: list[str] = []
    for tok in tokens:
        if tok in CHECK_SKILL_MAP and tok != "riskScore":
            route_key = tok
        else:
            try:
                ct = normalize_check_type(tok)
            except ValueError as exc:
                raise HTTPException(status_code=400, detail=f"不支持的复检子项类型: {tok}") from exc
            route_key = CHECK_TYPE_TO_ROUTE_KEY.get(ct.value)
            if not route_key or route_key not in CHECK_SKILL_MAP:
                raise HTTPException(status_code=400, detail=f"不支持定向复检该类型: {tok}")
        if route_key not in resolved:
            resolved.append(route_key)

    if not resolved:
        return list(FULL_CHECK_TYPES), True

    if mode_norm == "targeted":
        return resolved, False
    is_full = set(resolved) >= set(FULL_CHECK_TYPES)
    return resolved, is_full

_CHECK_KEY_LABELS: dict[str, str] = {
    "fullCheck": "全面合规审查",
    "compliance": "合规性检查",
    "disqualification": "废标项检查",
    "qualification": "资质核查",
    "pricing": "报价核查",
    "fitScore": "贴合度评分",
    "selfcheck": "废标自查清单",
    "deposit": "保证金核查",
    "signature": "签章核查",
    "validity": "有效期核查",
    "consistency": "一致性校验",
    "duplicate": "标书查重",
    "mandatoryReq": "★▲参数对照",
    "docIntegrity": "文件完整性",
    "aiTextCheck": "AI文本检查",
    "riskScore": "综合风险评分",
    "crossCheck": "交叉比对",
    "sampleReport": "样品/检测报告",
    "jointBid": "联合投标协议",
    "ebidSubmit": "电子投标提交",
    "pricingLogic": "报价逻辑闭环",
    # CheckType.value 别名（供 selfcheck 补跑缺失项进度提示使用）
    "mandatory": "★▲参数对照",
    "doc_integrity": "文件完整性",
    "fit_score": "贴合度评分",
    "ai_text": "AI文本检查",
    "cross_check": "交叉比对",
    "sample_report": "样品/检测报告",
    "joint_bid": "联合投标协议",
    "ebid_submit": "电子投标提交",
    "pricing_logic": "报价逻辑闭环",
    "risk_score": "综合风险评分",
    "targeted_recheck": "定向复检",
    "upload_recheck": "修改稿复检",
}


def _record_task_owner(task_id: str, user_id: str) -> None:
    tm = TaskManager.instance()
    # 清理已被 TaskManager 回收的过期任务键
    stale = [tid for tid in _TASK_OWNERS if tm.get_task(tid) is None]
    for tid in stale:
        _TASK_OWNERS.pop(tid, None)
    _TASK_OWNERS[task_id] = str(user_id)


class SelfcheckRequest(BaseModel):
    rerun_missing: bool = False
    manual_confirmed_ids: list[str] | None = None


class DuplicateCheckRequest(BaseModel):
    enable_whitelist: bool = True
    reference_texts: list[str] = Field(default_factory=list)


class BidSourceUpdateRequest(BaseModel):
    source: str = Field(..., description="审查定稿来源：upload 或 chapters")
    document_id: str | None = Field(default=None, description="source=upload 时指定外部定稿文档 ID")


def _raise_bid_source_http_error(exc: BidSourceError) -> None:
    raise HTTPException(
        status_code=exc.status_code,
        detail=exc.message,
        headers={"X-Error-Code": exc.code},
    ) from exc


async def _load_analysis_context(db: AsyncSession, project_id: str | None) -> dict:
    """加载并规范化项目 Analysis 上下文（兼容 _key_points、旧 15 维度及无 Analysis 场景）。"""
    if not project_id:
        return extract_analysis_context(None)
    analysis_result = await db.execute(
        select(Analysis).where(Analysis.project_id == project_id)
    )
    analysis = analysis_result.scalar_one_or_none()
    return extract_analysis_context(analysis)


MAX_FILE_SIZE = 100 * 1024 * 1024
BID_ALLOWED_EXTENSIONS = {".pdf", ".docx", ".doc", ".wps", ".txt", ".md"}


def _clean_filename(filename: str) -> str:
    """清洗上传文件名（去目录部分与非法字符），防路径穿越与覆盖。"""
    name = Path(filename or "").name
    name = re.sub(r'[\\/:*?"<>|\s]+', "_", name)
    return name or f"upload_{uuid.uuid4().hex[:8]}"


async def _get_tender_and_bid_context(
    project_id: str,
    db: AsyncSession,
    current_user: User,
    *,
    require_bid: bool = True,
) -> tuple[Project, str, str, dict[str, Any] | None]:
    """加载项目招标正文与严格绑定的投标定稿正文及选稿快照（严禁按时间戳静默切换或回退）。"""
    project = await load_project_with_access(db, project_id, current_user)

    from services.routers.interpret import get_project_tender_text

    tender_text = await get_project_tender_text(db, project)

    try:
        resolved = await resolve_project_bid_source(db, project, persist_auto=True)
    except BidSourceError as exc:
        if not require_bid and exc.code == "BID_SOURCE_EMPTY":
            return project, tender_text, "", None
        _raise_bid_source_http_error(exc)
        raise  # pragma: no cover

    return project, tender_text, resolved.bid_text, resolved.to_snapshot()


async def _get_tender_and_bid_text(project_id: str, db: AsyncSession, current_user: User):
    project, tender_text, bid_text, _ = await _get_tender_and_bid_context(
        project_id, db, current_user, require_bid=True
    )
    return project, tender_text, bid_text


def _require_texts(
    tender_text: str,
    bid_text: str,
    *,
    require_tender: bool = True,
    require_bid: bool = True,
) -> None:
    if require_tender and not (tender_text and tender_text.strip()):
        raise HTTPException(status_code=400, detail="招标文件或投标文件内容为空")
    if require_bid and not (bid_text and bid_text.strip()):
        raise HTTPException(
            status_code=400,
            detail="招标文件或投标文件内容为空" if require_tender else "投标文件内容为空",
        )


async def _advance_project_to_checking_if_ready(
    db: AsyncSession,
    project: Project | None,
) -> bool:
    """仅当项目已满足 Step 2 前置条件（已解读/有大纲/有章节）时，单调推进项目状态至 CHECKING。

    避免空 created 项目因体检被虚高到 checking，同时保护已 formatting/completed/archived 项目不倒退。
    """
    if project is None:
        return False
    from services.routers.projects import _build_projects_workflow, advance_project_status

    pid = str(project.id)
    wf = (await _build_projects_workflow(db, [pid])).get(pid) or {}
    if not wf.get("can_enter_generate"):
        return False
    return advance_project_status(project, ProjectStatus.CHECKING.value)


def _serialize_report_entry_for_diff(report: CheckReport) -> tuple[str, dict[str, Any], dict[str, Any] | None]:
    raw_type = report.type.value if isinstance(report.type, CheckType) else str(report.type)
    try:
        ct = normalize_check_type(raw_type)
        key = ct.value
    except ValueError:
        ct = None
        key = raw_type
    results_dict = report.results if isinstance(report.results, dict) else {}
    summary_dict = report.summary if isinstance(report.summary, dict) else {}
    bid_src = normalize_bid_source_snapshot(
        results_dict.get("bid_source") or summary_dict.get("bid_source")
    )
    entry = {
        "id": str(report.id),
        "results": results_dict,
        "risk_level": derive_risk_level(results_dict, ct) if results_dict else (report.risk_level or RISK_UNRATED),
        "evaluation_status": infer_entry_evaluation_status(results_dict),
        "bid_source": bid_src,
        "created_at": report.created_at.isoformat() if report.created_at else None,
    }
    return key, entry, bid_src


def _report_version_key(bid_source: dict[str, Any] | None) -> str:
    if not isinstance(bid_source, dict):
        return "legacy"
    ver = str(bid_source.get("version") or "").strip()
    if ver:
        return ver
    sha = str(bid_source.get("content_sha256") or "").strip()
    if sha:
        return f"{bid_source.get('source', 'unknown')}:{sha[:12]}"
    return "legacy"


async def _load_previous_project_check_entry(
    db: AsyncSession,
    project_id: str,
    check_key: str,
    current_bid_source: dict[str, Any] | None,
) -> tuple[dict[str, Any] | None, dict[str, Any] | None]:
    """查找项目某单项检查的上一轮基线报告（优先取上一版定稿，否则取同稿上一次检查）。"""
    try:
        norm_key = normalize_check_type(check_key).value
    except ValueError:
        norm_key = check_key

    rows = (
        await db.execute(
            select(CheckReport)
            .where(
                CheckReport.project_id == project_id,
                CheckReport.type == norm_key,
            )
            .order_by(CheckReport.created_at.desc())
        )
    ).scalars().all()
    if not rows:
        return None, None

    curr_ver = _report_version_key(current_bid_source) if current_bid_source else None
    fallback_entry: dict[str, Any] | None = None
    fallback_meta: dict[str, Any] | None = None
    for row in rows:
        _, entry, src = _serialize_report_entry_for_diff(row)
        ver = _report_version_key(src)
        meta = {
            "version": ver,
            "bid_source": src,
            "created_at": entry.get("created_at"),
            "report_id": entry.get("id"),
        }
        if fallback_entry is None:
            fallback_entry, fallback_meta = entry, meta
        if curr_ver and ver != curr_ver:
            return entry, meta
    return fallback_entry, fallback_meta


async def _load_previous_project_version_reports(
    db: AsyncSession,
    project_id: str,
    current_bid_source: dict[str, Any] | None,
) -> tuple[dict[str, dict[str, Any]], dict[str, Any] | None]:
    """加载项目上一版定稿（或同稿前一次运行）的最近检查报告映射，供全面检查输出消缺对比。"""
    rows = (
        await db.execute(
            select(CheckReport)
            .where(CheckReport.project_id == project_id)
            .order_by(CheckReport.created_at.asc())
        )
    ).scalars().all()
    if not rows:
        return {}, None

    curr_ver = _report_version_key(current_bid_source) if current_bid_source else None
    groups: OrderedDict[str, dict[str, Any]] = OrderedDict()
    for row in rows:
        key, entry, src = _serialize_report_entry_for_diff(row)
        ver = _report_version_key(src)
        grp = groups.get(ver)
        if grp is None:
            grp = {
                "version": ver,
                "bid_source": src,
                "reports": {},
                "last_checked_at": entry.get("created_at"),
            }
            groups[ver] = grp
        else:
            groups.move_to_end(ver)
        grp["reports"][key] = entry
        if src is not None:
            grp["bid_source"] = src
        grp["last_checked_at"] = entry.get("created_at")

    other_versions = [g for v, g in groups.items() if not curr_ver or v != curr_ver]
    if other_versions:
        prev = other_versions[-1]
        return prev["reports"], {
            "version": prev["version"],
            "bid_source": prev["bid_source"],
            "created_at": prev["last_checked_at"],
        }
    if curr_ver and curr_ver in groups:
        same = groups[curr_ver]
        return same["reports"], {
            "version": same["version"],
            "bid_source": same["bid_source"],
            "created_at": same["last_checked_at"],
        }
    return {}, None


async def _build_project_revision_comparison(
    db: AsyncSession,
    project: Project,
    *,
    from_version: str | None = None,
    to_version: str | None = None,
) -> dict[str, Any]:
    """构建项目模式前后定稿（或同稿前后轮）审查消缺对比。"""
    rows = (
        await db.execute(
            select(CheckReport)
            .where(CheckReport.project_id == project.id)
            .order_by(CheckReport.created_at.asc())
        )
    ).scalars().all()

    bid_source_info = await inspect_project_bid_source(db, project)
    effective_src = bid_source_info.get("effective") if bid_source_info.get("status") == "valid" else None
    effective_ver = _report_version_key(effective_src) if effective_src else None

    groups: OrderedDict[str, dict[str, Any]] = OrderedDict()
    for row in rows:
        key, entry, src = _serialize_report_entry_for_diff(row)
        ver = _report_version_key(src)
        grp = groups.get(ver)
        if grp is None:
            grp = {
                "version": ver,
                "bid_source": src,
                "latest_by_type": {},
                "history_by_type": {},
                "report_count": 0,
                "first_checked_at": entry.get("created_at"),
                "last_checked_at": entry.get("created_at"),
            }
            groups[ver] = grp
        else:
            groups.move_to_end(ver)
        grp["latest_by_type"][key] = entry
        grp["history_by_type"].setdefault(key, []).append(entry)
        grp["report_count"] += 1
        if src is not None:
            grp["bid_source"] = src
        grp["last_checked_at"] = entry.get("created_at")

    available_versions = [
        {
            "version": g["version"],
            "source": (g["bid_source"] or {}).get("source"),
            "filename": (g["bid_source"] or {}).get("filename"),
            "content_sha256": (g["bid_source"] or {}).get("content_sha256"),
            "report_count": g["report_count"],
            "checked_types": list(g["latest_by_type"].keys()),
            "first_checked_at": g["first_checked_at"],
            "last_checked_at": g["last_checked_at"],
        }
        for g in groups.values()
    ]

    if from_version or to_version:
        to_key = (to_version or "").strip() or (effective_ver if effective_ver in groups else (list(groups.keys())[-1] if groups else ""))
        curr_grp = groups.get(to_key)
        if curr_grp is None:
            raise HTTPException(status_code=404, detail=f"未找到目标定稿版本 {to_key or to_version} 的审查报告")
        if from_version:
            from_key = from_version.strip()
            prev_grp = groups.get(from_key)
            if prev_grp is None:
                raise HTTPException(status_code=404, detail=f"未找到基线定稿版本 {from_key} 的审查报告")
        else:
            prev_candidates = [g for v, g in groups.items() if v != curr_grp["version"]]
            prev_grp = prev_candidates[-1] if prev_candidates else None

        if prev_grp is None:
            return {
                "project_id": str(project.id),
                "has_previous": False,
                "comparison_mode": "none",
                "from_version": None,
                "to_version": curr_grp["version"],
                "available_versions": available_versions,
                "comparison": None,
                "summary_text": "暂无可供对比的上一版定稿审查记录",
            }
        diff = compare_check_rounds(
            prev_grp["latest_by_type"],
            curr_grp["latest_by_type"],
            scope="project_revision",
            previous_meta={
                "version": prev_grp["version"],
                "bid_source": prev_grp["bid_source"],
                "created_at": prev_grp["last_checked_at"],
            },
            current_meta={
                "version": curr_grp["version"],
                "bid_source": curr_grp["bid_source"],
                "created_at": curr_grp["last_checked_at"],
            },
        )
        return {
            "project_id": str(project.id),
            "comparison_mode": "cross_version",
            "from_version": prev_grp["version"],
            "to_version": curr_grp["version"],
            "available_versions": available_versions,
            "comparison": diff,
            **diff,
        }

    # 自动选择最近两版定稿（优先以当前有效定稿为目标版本）
    group_list = list(groups.values())
    if len(group_list) >= 2:
        curr_grp = groups[effective_ver] if (effective_ver and effective_ver in groups) else group_list[-1]
        prev_candidates = [g for g in group_list if g["version"] != curr_grp["version"]]
        prev_grp = prev_candidates[-1]
        diff = compare_check_rounds(
            prev_grp["latest_by_type"],
            curr_grp["latest_by_type"],
            scope="project_revision",
            previous_meta={
                "version": prev_grp["version"],
                "bid_source": prev_grp["bid_source"],
                "created_at": prev_grp["last_checked_at"],
            },
            current_meta={
                "version": curr_grp["version"],
                "bid_source": curr_grp["bid_source"],
                "created_at": curr_grp["last_checked_at"],
            },
        )
        return {
            "project_id": str(project.id),
            "comparison_mode": "cross_version",
            "from_version": prev_grp["version"],
            "to_version": curr_grp["version"],
            "available_versions": available_versions,
            "comparison": diff,
            **diff,
        }

    # 同稿多次复检回退：仅 1 个版本但存在同类型多轮报告
    if len(group_list) == 1:
        only_grp = group_list[0]
        prev_same: dict[str, dict[str, Any]] = {}
        curr_same: dict[str, dict[str, Any]] = {}
        for k, hist in only_grp["history_by_type"].items():
            if len(hist) >= 2:
                prev_same[k] = hist[-2]
                curr_same[k] = hist[-1]
        if prev_same and curr_same:
            diff = compare_check_rounds(
                prev_same,
                curr_same,
                scope="same_draft_recheck",
                previous_meta={
                    "version": only_grp["version"],
                    "bid_source": only_grp["bid_source"],
                    "label": "同稿上一轮",
                },
                current_meta={
                    "version": only_grp["version"],
                    "bid_source": only_grp["bid_source"],
                    "label": "同稿最新一轮",
                },
            )
            return {
                "project_id": str(project.id),
                "comparison_mode": "same_draft",
                "from_version": only_grp["version"],
                "to_version": only_grp["version"],
                "available_versions": available_versions,
                "comparison": diff,
                **diff,
            }

    return {
        "project_id": str(project.id),
        "has_previous": False,
        "comparison_mode": "none",
        "from_version": None,
        "to_version": group_list[-1]["version"] if group_list else None,
        "available_versions": available_versions,
        "comparison": None,
        "summary_text": "暂无上一轮审查基线，上传修订稿并复检后将自动生成消缺对比",
    }


async def _run_single_check_background(
    task: AsyncTask,
    *,
    project_id_arg: str,
    check_key: str,
    tender_text: str,
    bid_text: str,
    gateway: Any,
    update_project_status: bool = False,
    extra_params: dict[str, Any] | None = None,
    bid_source: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """异步执行站内单项检查，使用独立数据库会话并分阶段回写进度（写入选稿快照与评估门禁状态）。"""
    label = _CHECK_KEY_LABELS.get(check_key, check_key)
    if task.cancel_event.is_set():
        return {"cancelled": True, "success": False, "check_type": check_key}

    task.progress = 0.15
    task.progress_message = f"正在加载招标文件与投标正文（{label}）..."

    async with async_session()() as bg_db:
        if task.cancel_event.is_set():
            return {"cancelled": True, "success": False, "check_type": check_key}

        prev_entry, prev_meta = await _load_previous_project_check_entry(
            bg_db, project_id_arg, check_key, bid_source
        )

        task.progress = 0.40
        task.progress_message = f"正在提取对应条款与评分细则（{label}）..."
        analysis_ctx = await _load_analysis_context(bg_db, project_id_arg)
        skill = instantiate_check_skill(check_key)
        if skill is None:
            return {
                "success": False,
                "data": None,
                "error": f"不支持的检查类型: {check_key}",
                "warnings": [],
                "check_type": check_key,
                "bid_source": bid_source,
            }

        params = build_skill_params(check_key, tender_text, bid_text, analysis_ctx)
        if extra_params:
            params.update(extra_params)

        if task.cancel_event.is_set():
            return {"cancelled": True, "success": False, "check_type": check_key}

        task.progress = 0.70
        task.progress_message = f"AI 正在深度核查【{label}】..."
        ctx = SkillContext(
            project_id=project_id_arg,
            db=bg_db,
            llm=gateway,
            parameters=params,
        )
        try:
            skill_result = await skill.safe_execute(ctx)
        except Exception as exc:
            err_msg = "执行超时" if isinstance(exc, asyncio.TimeoutError) else str(exc)
            failed_data = make_unevaluated_result(
                f"【{label}】执行异常：{err_msg}",
                execution_failed=True,
                error=err_msg,
                bid_source=bid_source,
            )
            saved = await save_check_report(bg_db, project_id_arg, check_key, failed_data, bid_source=bid_source)
            await bg_db.commit()
            prev_diff = (
                compare_check_rounds(
                    {check_key: prev_entry},
                    {check_key: {"success": False, "data": failed_data, "error": err_msg}},
                    scope="single_check",
                    previous_meta=prev_meta,
                    current_meta={"version": _report_version_key(bid_source), "bid_source": bid_source},
                )
                if prev_entry is not None
                else None
            )
            return {
                "success": False,
                "data": failed_data,
                "error": err_msg,
                "warnings": [failed_data["unevaluated_reason"]],
                "report_id": str(saved.id),
                "check_type": check_key,
                "bid_source": bid_source,
                "evaluation_status": EVAL_UNEVALUATED,
                "risk_level": RISK_UNRATED,
                "can_release": False,
                "gate_passed": False,
                "previous_round_diff": prev_diff,
            }

        if task.cancel_event.is_set():
            return {"cancelled": True, "success": False, "check_type": check_key}

        report_id: str | None = None
        resp_data: dict[str, Any] | None = None
        if skill_result.success and isinstance(skill_result.data, dict):
            task.progress = 0.92
            task.progress_message = f"正在写入审查报告（{label}）..."
            resp_data = dict(skill_result.data)
            if bid_source is not None:
                resp_data["bid_source"] = dict(bid_source)
            saved = await save_check_report(bg_db, project_id_arg, check_key, resp_data, bid_source=bid_source)
            report_id = str(saved.id)
            resp_data = dict(saved.results or resp_data)
            if update_project_status:
                proj = (
                    await bg_db.execute(select(Project).where(Project.id == project_id_arg))
                ).scalar_one_or_none()
                if proj:
                    await _advance_project_to_checking_if_ready(bg_db, proj)
            await bg_db.commit()
            eval_status = infer_entry_evaluation_status(resp_data)
            risk_level = saved.risk_level or derive_risk_level(resp_data, normalize_check_type(check_key))
            can_release = bool(resp_data.get("can_release", False))
            gate_passed = bool(resp_data.get("gate_passed", can_release))
        else:
            err_msg = str(skill_result.error or f"【{label}】执行失败")
            resp_data = make_unevaluated_result(
                f"【{label}】执行失败：{err_msg}",
                execution_failed=True,
                error=err_msg,
                bid_source=bid_source,
            )
            saved = await save_check_report(bg_db, project_id_arg, check_key, resp_data, bid_source=bid_source)
            report_id = str(saved.id)
            await bg_db.commit()
            eval_status = EVAL_UNEVALUATED
            risk_level = RISK_UNRATED
            can_release = False
            gate_passed = False

    prev_diff = (
        compare_check_rounds(
            {check_key: prev_entry},
            {check_key: {"success": skill_result.success, "data": resp_data, "error": skill_result.error}},
            scope="single_check",
            previous_meta=prev_meta,
            current_meta={"version": _report_version_key(bid_source), "bid_source": bid_source, "report_id": report_id},
        )
        if prev_entry is not None
        else None
    )

    task.progress_message = f"【{label}】审查完成"
    return {
        "success": skill_result.success,
        "data": resp_data,
        "error": skill_result.error,
        "warnings": skill_result.warnings,
        "report_id": report_id,
        "check_type": check_key,
        "bid_source": bid_source,
        "evaluation_status": eval_status,
        "risk_level": risk_level,
        "can_release": can_release,
        "gate_passed": gate_passed,
        "previous_round_diff": prev_diff,
    }


async def _run_risk_score_background(
    task: AsyncTask,
    *,
    project_id_arg: str,
    bid_source: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """异步执行综合风险评分：仅消费当前定稿版本报告，严禁旧稿结果顶替。"""
    if task.cancel_event.is_set():
        return {"cancelled": True, "success": False, "check_type": "riskScore"}

    task.progress = 0.20
    task.progress_message = "正在加载当前定稿专项审查报告..."

    async with async_session()() as bg_db:
        if bid_source is not None:
            current_reports = await load_latest_reports(
                bg_db,
                project_id_arg,
                bid_source_version=bid_source.get("version"),
                content_sha256=bid_source.get("content_sha256"),
            )
        else:
            current_reports = await load_latest_reports(bg_db, project_id_arg)
        historical_reports = await load_latest_reports(bg_db, project_id_arg)
        if task.cancel_event.is_set():
            return {"cancelled": True, "success": False, "check_type": "riskScore"}

        task.progress = 0.65
        task.progress_message = "正在计算 5 维综合风险评分与一票否决项..."
        from services.check.skills.risk_score_skill import RiskScoreSkill

        skill = RiskScoreSkill()
        ctx = SkillContext(
            project_id=project_id_arg,
            db=bg_db,
            llm=None,
            parameters={
                "check_results": current_reports,
                "allow_empty_unevaluated": True,
            },
        )
        skill_result = await skill.safe_execute(ctx)

        if task.cancel_event.is_set():
            return {"cancelled": True, "success": False, "check_type": "riskScore"}

        report_id: str | None = None
        resp_data = dict(skill_result.data) if skill_result.success and isinstance(skill_result.data, dict) else None
        if resp_data is not None:
            if bid_source is not None:
                resp_data["bid_source"] = dict(bid_source)
            task.progress = 0.92
            task.progress_message = "正在写入综合风险评分报告..."
            saved = await save_check_report(bg_db, project_id_arg, CheckType.RISK_SCORE, resp_data, bid_source=bid_source)
            report_id = str(saved.id)
            resp_data = dict(saved.results or resp_data)
            await bg_db.commit()

    task.progress_message = "综合风险评分完成"
    return {
        "success": skill_result.success,
        "data": resp_data,
        "error": skill_result.error,
        "report_id": report_id,
        "check_type": "riskScore",
        "bid_source": bid_source,
        "historical_reports": historical_reports,
        "evaluation_status": (resp_data or {}).get("evaluation_status", EVAL_UNEVALUATED),
        "risk_level": (resp_data or {}).get("risk_level", RISK_UNRATED),
        "can_release": bool((resp_data or {}).get("can_release", False)),
        "gate_passed": bool((resp_data or {}).get("gate_passed", False)),
    }


async def _run_selfcheck_rerun_background(
    task: AsyncTask,
    *,
    project_id_arg: str,
    tender_text: str,
    bid_text: str,
    missing_types: list[str],
    manual_confirmed_ids: list[str],
    update_manual_config: bool,
    gateway: Any,
    bid_source: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """异步补跑废标自查缺失/未评估项，仅消费当前定稿版本报告并写入选稿快照。"""
    if task.cancel_event.is_set():
        return {"cancelled": True, "success": False, "check_type": "selfcheck"}

    task.progress = 0.10
    task.progress_message = "正在加载当前定稿审查报告与上下文..."

    async with async_session()() as bg_db:
        if bid_source is not None:
            current_reports = await load_latest_reports(
                bg_db,
                project_id_arg,
                bid_source_version=bid_source.get("version"),
                content_sha256=bid_source.get("content_sha256"),
            )
        else:
            current_reports = await load_latest_reports(bg_db, project_id_arg)
        historical_reports = await load_latest_reports(bg_db, project_id_arg)
        analysis_ctx = await _load_analysis_context(bg_db, project_id_arg)

        run_list = [
            t
            for t in missing_types
            if t not in current_reports
            or infer_entry_evaluation_status((current_reports.get(t) or {}).get("results")) == EVAL_UNEVALUATED
        ]
        total_missing = len(run_list)

        if run_list and bid_text and bid_text.strip() and gateway is not None:
            for idx, ct_val in enumerate(run_list, 1):
                if task.cancel_event.is_set():
                    return {"cancelled": True, "success": False, "check_type": "selfcheck"}
                sub_label = _CHECK_KEY_LABELS.get(ct_val, ct_val)
                task.progress = round(0.15 + 0.70 * ((idx - 1) / max(1, total_missing)), 3)
                task.progress_message = f"正在补跑 ({idx}/{total_missing})：{sub_label}..."

                route_key = CHECK_TYPE_TO_ROUTE_KEY.get(ct_val)
                if not route_key:
                    continue
                if ct_val != CheckType.CONSISTENCY.value and not (tender_text and tender_text.strip()):
                    continue
                skill = instantiate_check_skill(route_key)
                if skill is None:
                    continue
                try:
                    params = build_skill_params(route_key, tender_text, bid_text, analysis_ctx)
                    res = await skill.safe_execute(
                        SkillContext(
                            project_id=project_id_arg,
                            db=bg_db,
                            llm=gateway,
                            parameters=params,
                        )
                    )
                    if res.success and isinstance(res.data, dict):
                        sub_payload = dict(res.data)
                        if bid_source is not None:
                            sub_payload["bid_source"] = dict(bid_source)
                        saved_sub = await save_check_report(bg_db, project_id_arg, ct_val, sub_payload, bid_source=bid_source)
                        await bg_db.commit()
                        current_reports[ct_val] = {
                            "id": str(saved_sub.id),
                            "results": dict(saved_sub.results or sub_payload),
                            "risk_level": saved_sub.risk_level,
                            "created_at": saved_sub.created_at.isoformat() if saved_sub.created_at else None,
                        }
                    else:
                        err_msg = str(res.error or f"{sub_label}补跑失败")
                        failed_sub = make_unevaluated_result(
                            f"{sub_label}补跑失败：{err_msg}",
                            execution_failed=True,
                            error=err_msg,
                            bid_source=bid_source,
                        )
                        saved_sub = await save_check_report(bg_db, project_id_arg, ct_val, failed_sub, bid_source=bid_source)
                        await bg_db.commit()
                        current_reports[ct_val] = {
                            "id": str(saved_sub.id),
                            "results": dict(saved_sub.results or failed_sub),
                            "risk_level": saved_sub.risk_level,
                            "created_at": saved_sub.created_at.isoformat() if saved_sub.created_at else None,
                        }
                except Exception as exc:
                    logger.warning("废标自查补跑子项 %s 异常: %s", ct_val, exc)
                    await bg_db.rollback()
                    err_msg = "执行超时" if isinstance(exc, asyncio.TimeoutError) else str(exc)
                    failed_sub = make_unevaluated_result(
                        f"{sub_label}补跑异常：{err_msg}",
                        execution_failed=True,
                        error=err_msg,
                        bid_source=bid_source,
                    )
                    current_reports[ct_val] = failed_sub

        if task.cancel_event.is_set():
            return {"cancelled": True, "success": False, "check_type": "selfcheck"}

        task.progress = 0.90
        task.progress_message = "正在汇总生成 20 项废标自查清单..."

        if update_manual_config:
            proj = (
                await bg_db.execute(select(Project).where(Project.id == project_id_arg))
            ).scalar_one_or_none()
            if proj is not None:
                cfg = dict(proj.config or {})
                cfg["selfcheck_manual_confirmed"] = manual_confirmed_ids
                proj.config = cfg
                flag_modified(proj, "config")

        from services.check.skills.selfcheck_list_skill import SelfcheckListSkill

        sc_skill = SelfcheckListSkill()
        skill_result = await sc_skill.safe_execute(
            SkillContext(
                project_id=project_id_arg,
                db=bg_db,
                llm=None,
                parameters={
                    "check_results": current_reports,
                    "manual_confirmed_ids": manual_confirmed_ids,
                },
            )
        )

        report_id: str | None = None
        resp_data = dict(skill_result.data) if skill_result.success and isinstance(skill_result.data, dict) else None
        if resp_data is not None:
            if bid_source is not None:
                resp_data["bid_source"] = dict(bid_source)
            saved = await save_check_report(bg_db, project_id_arg, CheckType.SELFCHECK, resp_data, bid_source=bid_source)
            report_id = str(saved.id)
            resp_data = dict(saved.results or resp_data)
        await bg_db.commit()

    task.progress_message = "废标自查补跑完成"
    return {
        "success": skill_result.success,
        "data": resp_data,
        "error": skill_result.error,
        "warnings": skill_result.warnings,
        "report_id": report_id,
        "check_type": "selfcheck",
        "bid_source": bid_source,
        "historical_reports": historical_reports,
        "evaluation_status": (resp_data or {}).get("evaluation_status", EVAL_UNEVALUATED),
        "risk_level": (resp_data or {}).get("risk_level", RISK_UNRATED),
        "can_release": bool((resp_data or {}).get("can_release", False)),
        "gate_passed": bool((resp_data or {}).get("gate_passed", False)),
    }


async def _run_upload_single_check_background(
    task: AsyncTask,
    *,
    check_type: str,
    project_id_arg: str | None,
    tender_text: str,
    bid_text: str,
    analysis_ctx: dict[str, Any],
    manual_confirmed_ids: list[str],
    gateway: Any,
    bid_filename: str | None,
    tender_filename: str | None,
    pending_bid_doc_meta: tuple[Path, bytes] | None,
    bid_source: dict[str, Any] | None = None,
    session_id: str | None = None,
) -> dict[str, Any]:
    """异步执行外部上传单项检查（含 riskScore / selfcheck 前置核心子集与其余 18 项）。"""
    label = _CHECK_KEY_LABELS.get(check_type, check_type)
    if task.cancel_event.is_set():
        return {"cancelled": True, "success": False, "source": "upload", "check_type": check_type}

    effective_bid_source = bid_source or make_ephemeral_upload_snapshot(bid_text, filename=bid_filename)
    pending_sub_reports: list[tuple[str, dict[str, Any]]] = []
    if check_type in ("riskScore", "selfcheck"):
        check_results: dict[str, Any] = {}
        if tender_text.strip():
            subset = (
                _UPLOAD_RISK_CORE_SUBSET
                if check_type == "riskScore"
                else _UPLOAD_SELFCHECK_CORE_SUBSET
            )
        else:
            subset = _UPLOAD_BID_ONLY_SUBSET

        total_sub = len(subset)
        for idx, sub_ct in enumerate(subset, 1):
            if task.cancel_event.is_set():
                return {"cancelled": True, "success": False, "source": "upload", "check_type": check_type}
            sub_label = _CHECK_KEY_LABELS.get(sub_ct, sub_ct)
            task.progress = round(0.10 + 0.72 * ((idx - 1) / max(1, total_sub)), 3)
            task.progress_message = f"正在执行核心子项 ({idx}/{total_sub})：{sub_label}..."
            sub_skill = instantiate_check_skill(sub_ct)
            if sub_skill is None:
                continue
            sub_params = build_skill_params(sub_ct, tender_text, bid_text, analysis_ctx)
            norm_key = normalize_check_type(sub_ct).value
            try:
                sub_res = await sub_skill.safe_execute(
                    SkillContext(
                        project_id=project_id_arg or "",
                        db=None,
                        llm=gateway,
                        parameters=sub_params,
                    )
                )
                if sub_res.success and isinstance(sub_res.data, dict):
                    sub_payload = dict(sub_res.data)
                    sub_payload["bid_source"] = dict(effective_bid_source)
                    check_results[norm_key] = sub_payload
                    pending_sub_reports.append((sub_ct, sub_payload))
                else:
                    err_msg = str(sub_res.error or f"{sub_label}执行失败")
                    failed_sub = make_unevaluated_result(
                        f"{sub_label}执行失败：{err_msg}",
                        execution_failed=True,
                        error=err_msg,
                        bid_source=effective_bid_source,
                    )
                    check_results[norm_key] = failed_sub
                    pending_sub_reports.append((sub_ct, failed_sub))
            except Exception as exc:
                err_msg = "执行超时" if isinstance(exc, asyncio.TimeoutError) else str(exc)
                failed_sub = make_unevaluated_result(
                    f"{sub_label}执行异常：{err_msg}",
                    execution_failed=True,
                    error=err_msg,
                    bid_source=effective_bid_source,
                )
                check_results[norm_key] = failed_sub
                pending_sub_reports.append((sub_ct, failed_sub))

        if task.cancel_event.is_set():
            return {"cancelled": True, "success": False, "source": "upload", "check_type": check_type}

        task.progress = 0.88
        task.progress_message = f"正在汇总生成【{label}】结果..."
        if check_type == "riskScore":
            from services.check.skills.risk_score_skill import RiskScoreSkill

            skill = RiskScoreSkill()
            params = {
                "check_results": check_results,
                "mandatory_check_types": [normalize_check_type(c).value for c in subset],
                "allow_empty_unevaluated": True,
            }
        else:
            from services.check.skills.selfcheck_list_skill import SelfcheckListSkill

            skill = SelfcheckListSkill()
            params = {
                "check_results": check_results,
                "manual_confirmed_ids": manual_confirmed_ids,
            }
        skill_result = await skill.safe_execute(
            SkillContext(project_id=project_id_arg or "", db=None, llm=None, parameters=params)
        )
    else:
        task.progress = 0.15
        task.progress_message = f"正在加载上传文档上下文（{label}）..."
        skill = instantiate_check_skill(check_type)
        if skill is None:
            return {
                "success": False,
                "data": None,
                "error": f"不支持的检查类型: {check_type}",
                "warnings": [],
                "source": "upload",
                "project_id": project_id_arg or None,
                "bid_filename": bid_filename,
                "tender_filename": tender_filename,
                "check_type": check_type,
                "bid_source": effective_bid_source,
            }
        task.progress = 0.40
        task.progress_message = f"正在提取对应条款与核查规则（{label}）..."
        params = build_skill_params(check_type, tender_text, bid_text, analysis_ctx)
        if task.cancel_event.is_set():
            return {"cancelled": True, "success": False, "source": "upload", "check_type": check_type}
        task.progress = 0.70
        task.progress_message = f"AI 正在深度核查【{label}】..."
        skill_result = await skill.safe_execute(
            SkillContext(project_id=project_id_arg or "", db=None, llm=gateway, parameters=params)
        )

    if task.cancel_event.is_set():
        return {"cancelled": True, "success": False, "source": "upload", "check_type": check_type}

    resp_data = dict(skill_result.data) if skill_result.success and isinstance(skill_result.data, dict) else None
    if project_id_arg:
        task.progress = 0.94
        task.progress_message = f"正在保存审查报告（{label}）..."
        async with async_session()() as bg_db:
            proj = (
                await bg_db.execute(select(Project).where(Project.id == project_id_arg))
            ).scalar_one_or_none()
            if proj is not None:
                if pending_bid_doc_meta is not None:
                    file_path, raw = pending_bid_doc_meta
                    file_path.parent.mkdir(parents=True, exist_ok=True)
                    file_path.write_bytes(raw)
                    new_doc = Document(
                        project_id=proj.id,
                        type=DocumentType.BID.value,
                        file_path=str(file_path),
                        original_name=bid_filename,
                        file_size=len(raw),
                        parsed_content=bid_text,
                    )
                    bg_db.add(new_doc)
                    await bg_db.flush()
                    effective_bid_source = bind_uploaded_bid_document(
                        proj, new_doc, bid_text=bid_text, explicit=True
                    )
                for sub_ct, sub_data in pending_sub_reports:
                    if sub_ct in UPLOAD_CHECK_TYPE_MAP:
                        await save_check_report(bg_db, proj.id, sub_ct, sub_data, bid_source=effective_bid_source)
                if resp_data is not None and check_type in UPLOAD_CHECK_TYPE_MAP:
                    resp_data["bid_source"] = dict(effective_bid_source)
                    saved = await save_check_report(bg_db, proj.id, check_type, resp_data, bid_source=effective_bid_source)
                    resp_data = dict(saved.results or resp_data)
                    await _advance_project_to_checking_if_ready(bg_db, proj)
                await bg_db.commit()
    elif resp_data is not None:
        resp_data["bid_source"] = dict(effective_bid_source)

    round_no: int | None = None
    problem_checks: list[str] = []
    if session_id and not project_id_arg:
        round_data: dict[str, Any] = {}
        if pending_sub_reports:
            for sub_ct, sub_data in pending_sub_reports:
                round_data[sub_ct] = {
                    "success": not bool(sub_data.get("execution_failed")),
                    "data": sub_data,
                    "error": sub_data.get("error"),
                }
        else:
            round_data[check_type] = {
                "success": skill_result.success,
                "data": resp_data,
                "error": skill_result.error,
            }
        ev_st = infer_entry_evaluation_status(resp_data) if isinstance(resp_data, dict) else EVAL_UNEVALUATED
        r_lvl = derive_risk_level(resp_data) if isinstance(resp_data, dict) else RISK_UNRATED
        round_entry = _append_upload_session_round(
            session_id,
            scope="single_check",
            check_types=list(round_data.keys()),
            bid_filename=bid_filename,
            tender_filename=tender_filename,
            bid_source=effective_bid_source,
            data=round_data,
            verdict={
                "evaluation_status": ev_st,
                "risk_level": r_lvl,
                "can_release": bool((resp_data or {}).get("can_release", False)),
                "gate_passed": bool((resp_data or {}).get("gate_passed", False)),
                "coverage_complete": False,
                "has_critical_issues": r_lvl == RISK_HIGH,
            },
        )
        if round_entry is not None:
            round_no = round_entry["round_no"]
            problem_checks = list(round_entry["problem_checks"])

    task.progress_message = f"【{label}】审查完成"
    out_payload: dict[str, Any] = {
        "success": skill_result.success,
        "data": resp_data,
        "error": skill_result.error,
        "warnings": skill_result.warnings,
        "source": "upload",
        "project_id": project_id_arg or None,
        "bid_filename": bid_filename,
        "tender_filename": tender_filename,
        "check_type": check_type,
        "bid_source": effective_bid_source,
    }
    if session_id and not project_id_arg:
        out_payload.update({
            "session_id": session_id,
            "round_no": round_no or 1,
            "scope": "single_check",
            "problem_checks": problem_checks,
        })
    return out_payload


async def _execute_and_persist_single_check(
    *,
    project_id: str,
    check_key: str,
    db: AsyncSession,
    current_user: User,
    require_tender: bool = True,
    require_bid: bool = True,
    update_project_status: bool = False,
    extra_params: dict[str, Any] | None = None,
    async_mode: bool = False,
) -> dict[str, Any]:
    project, tender_text, bid_text, bid_source = await _get_tender_and_bid_context(
        project_id, db, current_user, require_bid=require_bid
    )
    _require_texts(tender_text, bid_text, require_tender=require_tender, require_bid=require_bid)

    gateway = await get_agent_llm("check", db, fallback_gateway=get_llm_gateway())
    skill = instantiate_check_skill(check_key)
    if skill is None:
        raise HTTPException(status_code=400, detail=f"不支持的检查类型: {check_key}")

    if async_mode:
        tm = TaskManager.instance()
        running_list = [
            t
            for t in tm.list_tasks(
                project_id=str(project.id),
                task_types={"single_check"},
                active_only=True,
            )
            if (t.meta or {}).get("check_type") == check_key
        ]
        if running_list:
            running = running_list[0]
            return {
                "task_id": running.task_id,
                "task_type": running.task_type,
                "status": running.status.value,
                "already_running": True,
                "check_type": check_key,
                "bid_source": bid_source,
            }

        label = _CHECK_KEY_LABELS.get(check_key, check_key)
        task = await tm.submit(
            "single_check",
            _run_single_check_background,
            pass_task=True,
            owner_id=str(current_user.id),
            project_id=str(project.id),
            meta={"mode": "project", "check_type": check_key, "label": label},
            project_id_arg=str(project.id),
            check_key=check_key,
            tender_text=tender_text,
            bid_text=bid_text,
            gateway=gateway,
            update_project_status=update_project_status,
            extra_params=extra_params,
            bid_source=bid_source,
        )
        _record_task_owner(task.task_id, str(current_user.id))
        return {
            "task_id": task.task_id,
            "task_type": "single_check",
            "status": "pending",
            "already_running": False,
            "check_type": check_key,
            "bid_source": bid_source,
        }

    prev_entry, prev_meta = await _load_previous_project_check_entry(
        db, project.id, check_key, bid_source
    )
    analysis_ctx = await _load_analysis_context(db, project.id)
    params = build_skill_params(check_key, tender_text, bid_text, analysis_ctx)
    if extra_params:
        params.update(extra_params)

    ctx = SkillContext(
        project_id=project_id,
        db=db,
        llm=gateway,
        parameters=params,
    )
    label = _CHECK_KEY_LABELS.get(check_key, check_key)
    try:
        skill_result = await skill.safe_execute(ctx)
    except Exception as exc:
        err_msg = "执行超时" if isinstance(exc, asyncio.TimeoutError) else str(exc)
        failed_data = make_unevaluated_result(
            f"【{label}】执行异常：{err_msg}",
            execution_failed=True,
            error=err_msg,
            bid_source=bid_source,
        )
        saved = await save_check_report(db, project.id, check_key, failed_data, bid_source=bid_source)
        prev_diff = (
            compare_check_rounds(
                {check_key: prev_entry},
                {check_key: {"success": False, "data": failed_data, "error": err_msg}},
                scope="single_check",
                previous_meta=prev_meta,
                current_meta={"version": _report_version_key(bid_source), "bid_source": bid_source, "report_id": str(saved.id)},
            )
            if prev_entry is not None
            else None
        )
        return {
            "success": False,
            "data": dict(saved.results or failed_data),
            "error": err_msg,
            "warnings": [failed_data["unevaluated_reason"]],
            "report_id": str(saved.id),
            "bid_source": bid_source,
            "evaluation_status": EVAL_UNEVALUATED,
            "risk_level": RISK_UNRATED,
            "can_release": False,
            "gate_passed": False,
            "previous_round_diff": prev_diff,
        }

    report_id: str | None = None
    if skill_result.success and isinstance(skill_result.data, dict):
        resp_data = dict(skill_result.data)
        if bid_source is not None:
            resp_data["bid_source"] = dict(bid_source)
        saved = await save_check_report(db, project.id, check_key, resp_data, bid_source=bid_source)
        report_id = str(saved.id)
        resp_data = dict(saved.results or resp_data)
        if update_project_status:
            if await _advance_project_to_checking_if_ready(db, project):
                await db.flush()
        eval_status = infer_entry_evaluation_status(resp_data)
        risk_level = saved.risk_level or derive_risk_level(resp_data, normalize_check_type(check_key))
        can_release = bool(resp_data.get("can_release", False))
        gate_passed = bool(resp_data.get("gate_passed", can_release))
    else:
        err_msg = str(skill_result.error or f"【{label}】执行失败")
        resp_data = make_unevaluated_result(
            f"【{label}】执行失败：{err_msg}",
            execution_failed=True,
            error=err_msg,
            bid_source=bid_source,
        )
        saved = await save_check_report(db, project.id, check_key, resp_data, bid_source=bid_source)
        report_id = str(saved.id)
        resp_data = dict(saved.results or resp_data)
        eval_status = EVAL_UNEVALUATED
        risk_level = RISK_UNRATED
        can_release = False
        gate_passed = False

    prev_diff = (
        compare_check_rounds(
            {check_key: prev_entry},
            {check_key: {"success": skill_result.success, "data": resp_data, "error": skill_result.error}},
            scope="single_check",
            previous_meta=prev_meta,
            current_meta={"version": _report_version_key(bid_source), "bid_source": bid_source, "report_id": report_id},
        )
        if prev_entry is not None
        else None
    )

    return {
        "success": skill_result.success,
        "data": resp_data,
        "error": skill_result.error,
        "warnings": skill_result.warnings,
        "report_id": report_id,
        "bid_source": bid_source,
        "evaluation_status": eval_status,
        "risk_level": risk_level,
        "can_release": can_release,
        "gate_passed": gate_passed,
        "previous_round_diff": prev_diff,
    }


async def _run_full_check_background(
    task: AsyncTask,
    *,
    project_id: str | None = None,
    project_name: str,
    user_id: str,
    tender_text: str,
    bid_text: str,
    analysis_ctx: dict[str, Any],
    manual_confirmed_ids: list[str],
    gateway: Any,
    source: str = "project",
    bid_filename: str | None = None,
    tender_filename: str | None = None,
    bid_source: dict[str, Any] | None = None,
    session_id: str | None = None,
) -> dict[str, Any]:
    """异步执行 15 项全面检查：仅消费本轮实际产出汇总自查/风评与放行门禁，严禁历史报告顶替本轮缺项。"""
    from core.llm_gateway.gateway import is_fatal_llm_error
    from services.check.skills.risk_score_skill import RiskScoreSkill
    from services.check.skills.selfcheck_list_skill import SelfcheckListSkill

    if project_id is None:
        project_id = task.project_id

    effective_bid_source = normalize_bid_source_snapshot(bid_source)
    if effective_bid_source is None and source == "upload":
        effective_bid_source = make_ephemeral_upload_snapshot(bid_text, filename=bid_filename)

    all_results: dict[str, dict[str, Any]] = {}
    in_memory_reports: dict[str, dict[str, Any]] = {}
    historical_reports: dict[str, Any] = {}
    prev_baseline_reports: dict[str, dict[str, Any]] = {}
    prev_baseline_meta: dict[str, Any] | None = None
    skipped_types: list[str] = []
    total = len(FULL_CHECK_TYPES)
    attempted_count = 0
    succeeded_count = 0
    first_error: str | None = None
    fatal_error: str | None = None

    async with async_session()() as bg_db:
        if project_id:
            # 历史结果仅隔离放在 historical_reports 展示，绝不并入本轮计算或补缺！
            historical_reports = await load_latest_reports(bg_db, project_id)
            prev_baseline_reports, prev_baseline_meta = await _load_previous_project_version_reports(
                bg_db, project_id, effective_bid_source
            )

        for idx, ct in enumerate(FULL_CHECK_TYPES, 1):
            if task.cancel_event.is_set():
                return {"cancelled": True, "data": all_results}
            task.progress = round((idx - 1) / (total + 2), 3)
            task.progress_message = f"正在执行 ({idx}/{total})：{_CHECK_KEY_LABELS.get(ct, ct)}"
            norm_key = normalize_check_type(ct).value

            try:
                skill = instantiate_check_skill(ct)
                if skill is None:
                    continue
                if not tender_text.strip() and ct not in ("consistency", "duplicate", "aiTextCheck"):
                    skipped_types.append(norm_key)
                    all_results[ct] = {
                        "success": False,
                        "skipped": True,
                        "data": None,
                        "error": "未提供招标文件，已跳过该比对项",
                    }
                    continue

                attempted_count += 1
                params = build_skill_params(ct, tender_text, bid_text, analysis_ctx)
                ctx = SkillContext(
                    project_id=project_id or "",
                    db=bg_db,
                    llm=gateway,
                    parameters=params,
                )
                result = await skill.safe_execute(ctx)
                if result.success and isinstance(result.data, dict):
                    succeeded_count += 1
                    data_copy = dict(result.data)
                    if effective_bid_source is not None:
                        data_copy["bid_source"] = dict(effective_bid_source)
                    ev_st = infer_entry_evaluation_status(data_copy)
                    data_copy.setdefault("evaluation_status", ev_st)
                    r_lvl = derive_risk_level(data_copy, normalize_check_type(ct))
                    data_copy["risk_level"] = r_lvl
                    if project_id:
                        saved = await save_check_report(
                            bg_db, project_id, ct, data_copy, bid_source=effective_bid_source
                        )
                        # 单项落库后立即 commit，避免 WAL 写锁跨越后续 LLM 长调用
                        await bg_db.commit()
                        saved_results = dict(saved.results or data_copy)
                        in_memory_reports[norm_key] = {
                            "id": str(saved.id),
                            "results": saved_results,
                            "risk_level": saved.risk_level,
                            "evaluation_status": infer_entry_evaluation_status(saved_results),
                            "created_at": saved.created_at.isoformat() if saved.created_at else None,
                        }
                        all_results[ct] = {
                            "success": True,
                            "data": saved_results,
                            "error": result.error,
                            "report_id": str(saved.id),
                            "evaluation_status": infer_entry_evaluation_status(saved_results),
                            "risk_level": saved.risk_level,
                            "can_release": bool(saved_results.get("can_release", False)),
                            "gate_passed": bool(saved_results.get("gate_passed", False)),
                        }
                    else:
                        in_memory_reports[norm_key] = data_copy
                        all_results[ct] = {
                            "success": True,
                            "data": data_copy,
                            "error": result.error,
                            "evaluation_status": ev_st,
                            "risk_level": r_lvl,
                            "can_release": bool(data_copy.get("can_release", False)),
                            "gate_passed": bool(data_copy.get("gate_passed", False)),
                        }
                else:
                    err_str = str(result.error or "检查子项执行失败")
                    failed_data = make_unevaluated_result(
                        f"{_CHECK_KEY_LABELS.get(ct, ct)}执行失败：{err_str}",
                        execution_failed=True,
                        error=err_str,
                        bid_source=effective_bid_source,
                    )
                    all_results[ct] = {
                        "success": False,
                        "data": failed_data,
                        "error": err_str,
                        "evaluation_status": EVAL_UNEVALUATED,
                        "risk_level": RISK_UNRATED,
                        "can_release": False,
                        "gate_passed": False,
                    }
                    in_memory_reports[norm_key] = failed_data
                    if first_error is None:
                        first_error = err_str
                    if is_fatal_llm_error(err_str):
                        fatal_error = err_str
                        logger.warning("全面检查触发致命模型配置/鉴权错误，提前终止剩余子项: %s", err_str)
                        break
                    if project_id:
                        saved_fail = await save_check_report(
                            bg_db, project_id, ct, failed_data, bid_source=effective_bid_source
                        )
                        await bg_db.commit()
                        all_results[ct]["report_id"] = str(saved_fail.id)
                        in_memory_reports[norm_key] = {
                            "id": str(saved_fail.id),
                            "results": dict(saved_fail.results or failed_data),
                            "risk_level": saved_fail.risk_level,
                            "evaluation_status": EVAL_UNEVALUATED,
                            "created_at": saved_fail.created_at.isoformat() if saved_fail.created_at else None,
                        }
            except Exception as exc:
                logger.warning("全面检查子项 %s 异常: %s", ct, exc)
                await bg_db.rollback()
                err_str = "执行超时" if isinstance(exc, asyncio.TimeoutError) else str(exc)
                failed_data = make_unevaluated_result(
                    f"{_CHECK_KEY_LABELS.get(ct, ct)}执行异常：{err_str}",
                    execution_failed=True,
                    error=err_str,
                    bid_source=effective_bid_source,
                )
                all_results[ct] = {
                    "success": False,
                    "data": failed_data,
                    "error": err_str,
                    "evaluation_status": EVAL_UNEVALUATED,
                    "risk_level": RISK_UNRATED,
                    "can_release": False,
                    "gate_passed": False,
                }
                in_memory_reports[norm_key] = failed_data
                if first_error is None:
                    first_error = err_str
                if is_fatal_llm_error(exc):
                    fatal_error = err_str
                    logger.warning("全面检查子项 %s 触发致命模型错误，提前终止剩余子项: %s", ct, err_str)
                    break
                if project_id:
                    try:
                        saved_fail = await save_check_report(
                            bg_db, project_id, ct, failed_data, bid_source=effective_bid_source
                        )
                        await bg_db.commit()
                        all_results[ct]["report_id"] = str(saved_fail.id)
                        in_memory_reports[norm_key] = {
                            "id": str(saved_fail.id),
                            "results": dict(saved_fail.results or failed_data),
                            "risk_level": saved_fail.risk_level,
                            "evaluation_status": EVAL_UNEVALUATED,
                            "created_at": saved_fail.created_at.isoformat() if saved_fail.created_at else None,
                        }
                    except Exception:
                        await bg_db.rollback()

        mandatory_norm_types = (
            [normalize_check_type(c).value for c in FULL_CHECK_TYPES]
            if tender_text.strip()
            else ["consistency", "duplicate", "ai_text"]
        )

        # 仅消费本轮 in_memory_reports 执行自查清单与风险评分（彻底移除历史报告合并！）
        selfcheck_skill = SelfcheckListSkill()
        sc_res = await selfcheck_skill.safe_execute(
            SkillContext(
                project_id=project_id or "",
                db=bg_db,
                llm=gateway,
                parameters={
                    "check_results": in_memory_reports,
                    "manual_confirmed_ids": manual_confirmed_ids,
                    "mandatory_check_types": mandatory_norm_types,
                },
            )
        )
        selfcheck_data = dict(sc_res.data) if sc_res.success and isinstance(sc_res.data, dict) else {}

        risk_skill = RiskScoreSkill()
        rs_res = await risk_skill.safe_execute(
            SkillContext(
                project_id=project_id or "",
                db=bg_db,
                llm=gateway,
                parameters={
                    "check_results": in_memory_reports,
                    "mandatory_check_types": mandatory_norm_types,
                    "allow_empty_unevaluated": True,
                },
            )
        )
        risk_score_data = dict(rs_res.data) if rs_res.success and isinstance(rs_res.data, dict) else {}

        verdict = build_aggregate_check_verdict(
            check_entries=all_results,
            mandatory_types=mandatory_norm_types,
            selfcheck_data=selfcheck_data,
            risk_score_data=risk_score_data,
            skipped_types=skipped_types,
        )

        for target_summary in (selfcheck_data, risk_score_data):
            if target_summary:
                if effective_bid_source is not None:
                    target_summary["bid_source"] = dict(effective_bid_source)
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

        if attempted_count > 0 and succeeded_count == 0:
            err_msg = fatal_error or first_error or "全面检查全部子项执行失败，请检查模型配置后重试"
            summary_report_id: str | None = None
            if project_id and not fatal_error:
                if selfcheck_data:
                    saved_sc = await save_check_report(
                        bg_db, project_id, CheckType.SELFCHECK, selfcheck_data, bid_source=effective_bid_source
                    )
                    summary_report_id = str(saved_sc.id)
                if risk_score_data:
                    saved_rs = await save_check_report(
                        bg_db, project_id, CheckType.RISK_SCORE, risk_score_data, bid_source=effective_bid_source
                    )
                    summary_report_id = str(saved_rs.id)
                await bg_db.commit()

            task.progress = 1.0
            task.progress_message = f"全面检查失败：{err_msg}"
            fail_prev_diff = (
                compare_check_rounds(
                    prev_baseline_reports,
                    all_results,
                    scope="full_check",
                    previous_meta=prev_baseline_meta,
                    current_meta={"version": _report_version_key(effective_bid_source), "bid_source": effective_bid_source},
                )
                if prev_baseline_reports
                else None
            )
            fail_payload: dict[str, Any] = {
                "success": False,
                "error": err_msg,
                "data": all_results,
                "has_critical": verdict["has_critical_issues"],
                "selfcheck": selfcheck_data,
                "risk_score": risk_score_data,
                "historical_reports": historical_reports,
                "bid_source": effective_bid_source,
                "report_id": summary_report_id,
                "scope": "full_check",
                "problem_checks": extract_problem_route_keys(all_results),
                "previous_round_diff": fail_prev_diff,
                **verdict,
            }
            if source == "upload":
                round_entry = _append_upload_session_round(
                    session_id,
                    scope="full_check",
                    check_types=list(FULL_CHECK_TYPES),
                    bid_filename=bid_filename,
                    tender_filename=tender_filename,
                    bid_source=effective_bid_source,
                    data=all_results,
                    verdict=verdict,
                    selfcheck=selfcheck_data,
                    risk_score=risk_score_data,
                )
                fail_payload.update({
                    "source": "upload",
                    "project_id": project_id or None,
                    "bid_filename": bid_filename,
                    "tender_filename": tender_filename,
                    **({"session_id": session_id, "round_no": round_entry["round_no"] if round_entry else 1} if session_id else {}),
                })
            return fail_payload

        task.progress = round((total + 1) / (total + 2), 3)
        task.progress_message = "正在保存自查清单与综合风险评分..."

        has_critical = verdict["has_critical_issues"]
        summary_report_id = None
        if project_id:
            if selfcheck_data:
                saved_sc = await save_check_report(
                    bg_db, project_id, CheckType.SELFCHECK, selfcheck_data, bid_source=effective_bid_source
                )
                summary_report_id = str(saved_sc.id)
                selfcheck_data = dict(saved_sc.results or selfcheck_data)
            if risk_score_data:
                saved_rs = await save_check_report(
                    bg_db, project_id, CheckType.RISK_SCORE, risk_score_data, bid_source=effective_bid_source
                )
                summary_report_id = str(saved_rs.id)
                risk_score_data = dict(saved_rs.results or risk_score_data)
            if summary_report_id is None:
                for rep_entry in in_memory_reports.values():
                    if isinstance(rep_entry, dict) and rep_entry.get("id"):
                        summary_report_id = str(rep_entry["id"])
                        break

            proj = (
                await bg_db.execute(select(Project).where(Project.id == project_id))
            ).scalar_one_or_none()
            if proj:
                await _advance_project_to_checking_if_ready(bg_db, proj)

            if (has_critical or risk_score_data.get("veto")) and user_id:
                veto_reasons = risk_score_data.get("veto_reasons") or []
                score_val = risk_score_data.get("composite_score")
                detail_msg = (
                    "；".join(veto_reasons)
                    if veto_reasons
                    else f"全面检查发现高风险问题（综合风险分：{score_val if score_val is not None else '高'}），请尽快排查修复。"
                )
                await send_in_app_notification(
                    bg_db,
                    user_id,
                    title=f"全面检查高风险预警：{project_name or project_id}",
                    content=detail_msg,
                    project_id=project_id,
                )

            await bg_db.commit()

    prev_diff = (
        compare_check_rounds(
            prev_baseline_reports,
            all_results,
            scope="full_check",
            previous_meta=prev_baseline_meta,
            current_meta={"version": _report_version_key(effective_bid_source), "bid_source": effective_bid_source},
        )
        if prev_baseline_reports
        else None
    )
    problem_checks = extract_problem_route_keys(all_results)

    task.progress_message = "全面检查完成"
    payload: dict[str, Any] = {
        "success": True,
        "data": all_results,
        "has_critical": has_critical,
        "selfcheck": selfcheck_data,
        "risk_score": risk_score_data,
        "historical_reports": historical_reports,
        "bid_source": effective_bid_source,
        "report_id": summary_report_id,
        "scope": "full_check",
        "check_types": list(FULL_CHECK_TYPES),
        "problem_checks": problem_checks,
        "previous_round_diff": prev_diff,
        **verdict,
    }
    if source == "upload":
        round_entry = _append_upload_session_round(
            session_id,
            scope="full_check",
            check_types=list(FULL_CHECK_TYPES),
            bid_filename=bid_filename,
            tender_filename=tender_filename,
            bid_source=effective_bid_source,
            data=all_results,
            verdict=verdict,
            selfcheck=selfcheck_data,
            risk_score=risk_score_data,
        )
        payload.update({
            "source": "upload",
            "project_id": project_id or None,
            "bid_filename": bid_filename,
            "tender_filename": tender_filename,
            **(
                {
                    "session_id": session_id,
                    "round_no": round_entry["round_no"] if round_entry else 1,
                }
                if session_id
                else {}
            ),
        })
    return payload


async def _execute_upload_recheck_core(
    *,
    session: dict[str, Any],
    bid_text: str,
    bid_filename: str | None,
    tender_text: str,
    tender_filename: str | None,
    tender_reused: bool,
    check_types: list[str],
    is_full_recheck: bool,
    gateway: Any,
    task: AsyncTask | None = None,
) -> dict[str, Any]:
    """外部上传复检核心执行器（同步与异步共用，严守 A2 覆盖态/风险态分离铁律）。"""
    from core.llm_gateway.gateway import is_fatal_llm_error
    from services.check.skills.risk_score_skill import RiskScoreSkill
    from services.check.skills.selfcheck_list_skill import SelfcheckListSkill

    session_id = session["session_id"]
    scope = "full_check" if is_full_recheck else "targeted_recheck"
    effective_bid_source = make_ephemeral_upload_snapshot(bid_text, filename=bid_filename)
    analysis_ctx = extract_analysis_context(None)

    prev_rounds = list(session.get("rounds") or [])
    prev_round = prev_rounds[-1] if prev_rounds else None
    next_round_no = (prev_round["round_no"] + 1) if prev_round else 1

    all_results: dict[str, dict[str, Any]] = {}
    in_memory_reports: dict[str, dict[str, Any]] = {}
    skipped_types: list[str] = []
    total = len(check_types)
    attempted_count = 0
    succeeded_count = 0
    first_error: str | None = None
    fatal_error: str | None = None

    for idx, ct in enumerate(check_types, 1):
        if task is not None and task.cancel_event.is_set():
            return {"cancelled": True, "success": False, "session_id": session_id, "scope": scope, "data": all_results}
        if task is not None:
            denom = total + (2 if is_full_recheck else 1)
            task.progress = round((idx - 1) / max(1, denom), 3)
            task.progress_message = f"正在复检 ({idx}/{total})：{_CHECK_KEY_LABELS.get(ct, ct)}"

        norm_key = normalize_check_type(ct).value
        try:
            skill = instantiate_check_skill(ct)
            if skill is None:
                continue
            if not tender_text.strip() and ct not in ("consistency", "duplicate", "aiTextCheck"):
                skipped_types.append(norm_key)
                all_results[ct] = {
                    "success": False,
                    "skipped": True,
                    "data": None,
                    "error": "未提供招标文件，已跳过该比对项",
                }
                continue

            attempted_count += 1
            params = build_skill_params(ct, tender_text, bid_text, analysis_ctx)
            ctx = SkillContext(
                project_id="",
                db=None,
                llm=gateway,
                parameters=params,
            )
            result = await skill.safe_execute(ctx)
            if result.success and isinstance(result.data, dict):
                succeeded_count += 1
                data_copy = dict(result.data)
                data_copy["bid_source"] = dict(effective_bid_source)
                ev_st = infer_entry_evaluation_status(data_copy)
                data_copy.setdefault("evaluation_status", ev_st)
                r_lvl = derive_risk_level(data_copy, normalize_check_type(ct))
                data_copy["risk_level"] = r_lvl
                in_memory_reports[norm_key] = data_copy
                all_results[ct] = {
                    "success": True,
                    "data": data_copy,
                    "error": result.error,
                    "evaluation_status": ev_st,
                    "risk_level": r_lvl,
                    "can_release": bool(data_copy.get("can_release", False)),
                    "gate_passed": bool(data_copy.get("gate_passed", False)),
                }
            else:
                err_str = str(result.error or "检查子项执行失败")
                failed_data = make_unevaluated_result(
                    f"{_CHECK_KEY_LABELS.get(ct, ct)}执行失败：{err_str}",
                    execution_failed=True,
                    error=err_str,
                    bid_source=effective_bid_source,
                )
                all_results[ct] = {
                    "success": False,
                    "data": failed_data,
                    "error": err_str,
                    "evaluation_status": EVAL_UNEVALUATED,
                    "risk_level": RISK_UNRATED,
                    "can_release": False,
                    "gate_passed": False,
                }
                in_memory_reports[norm_key] = failed_data
                if first_error is None:
                    first_error = err_str
                if is_fatal_llm_error(err_str):
                    fatal_error = err_str
                    logger.warning("复检触发致命模型配置/鉴权错误，提前终止剩余子项: %s", err_str)
                    break
        except Exception as exc:
            logger.warning("外部复检子项 %s 异常: %s", ct, exc)
            err_str = "执行超时" if isinstance(exc, asyncio.TimeoutError) else str(exc)
            failed_data = make_unevaluated_result(
                f"{_CHECK_KEY_LABELS.get(ct, ct)}执行异常：{err_str}",
                execution_failed=True,
                error=err_str,
                bid_source=effective_bid_source,
            )
            all_results[ct] = {
                "success": False,
                "data": failed_data,
                "error": err_str,
                "evaluation_status": EVAL_UNEVALUATED,
                "risk_level": RISK_UNRATED,
                "can_release": False,
                "gate_passed": False,
            }
            in_memory_reports[norm_key] = failed_data
            if first_error is None:
                first_error = err_str
            if is_fatal_llm_error(exc):
                fatal_error = err_str
                logger.warning("外部复检子项 %s 触发致命模型错误，提前终止剩余子项: %s", ct, err_str)
                break

    if task is not None and task.cancel_event.is_set():
        return {"cancelled": True, "success": False, "session_id": session_id, "scope": scope, "data": all_results}

    # 无论全量复检还是定向复检，均以全量必检集合作为覆盖完整度基准（A2 铁律：定向复检绝不可伪装为全量放行！）
    full_mandatory_norm_types = (
        [normalize_check_type(c).value for c in FULL_CHECK_TYPES]
        if tender_text.strip()
        else ["consistency", "duplicate", "ai_text"]
    )

    selfcheck_data: dict[str, Any] | None = None
    risk_score_data: dict[str, Any] | None = None
    targeted_summary: dict[str, Any] | None = None

    if is_full_recheck:
        if task is not None:
            task.progress = round((total + 1) / (total + 2), 3)
            task.progress_message = "正在汇总废标自查清单与综合风险评分..."
        selfcheck_skill = SelfcheckListSkill()
        sc_res = await selfcheck_skill.safe_execute(
            SkillContext(
                project_id="",
                db=None,
                llm=gateway,
                parameters={
                    "check_results": in_memory_reports,
                    "manual_confirmed_ids": [],
                    "mandatory_check_types": full_mandatory_norm_types,
                },
            )
        )
        selfcheck_data = dict(sc_res.data) if sc_res.success and isinstance(sc_res.data, dict) else {}

        risk_skill = RiskScoreSkill()
        rs_res = await risk_skill.safe_execute(
            SkillContext(
                project_id="",
                db=None,
                llm=gateway,
                parameters={
                    "check_results": in_memory_reports,
                    "mandatory_check_types": full_mandatory_norm_types,
                    "allow_empty_unevaluated": True,
                },
            )
        )
        risk_score_data = dict(rs_res.data) if rs_res.success and isinstance(rs_res.data, dict) else {}

        verdict = build_aggregate_check_verdict(
            check_entries=all_results,
            mandatory_types=full_mandatory_norm_types,
            selfcheck_data=selfcheck_data,
            risk_score_data=risk_score_data,
            skipped_types=skipped_types,
        )
        for target_summary in (selfcheck_data, risk_score_data):
            if target_summary:
                target_summary["bid_source"] = dict(effective_bid_source)
                target_summary["coverage_complete"] = verdict["coverage_complete"]
                target_summary["evaluated_count"] = verdict["evaluated_count"]
                target_summary["unevaluated_count"] = verdict["unevaluated_count"]
                target_summary["not_applicable_count"] = verdict["not_applicable_count"]
                target_summary["failed_checks"] = list(verdict["failed_checks"])
                target_summary["missing_mandatory_checks"] = list(verdict["missing_mandatory_checks"])
                target_summary["can_release"] = verdict["can_release"]
                target_summary["gate_passed"] = verdict["gate_passed"]
                if not verdict["coverage_complete"] and target_summary.get("risk_level") == RISK_LOW:
                    target_summary["risk_level"] = verdict["risk_level"]
    else:
        verdict = build_aggregate_check_verdict(
            check_entries=all_results,
            mandatory_types=full_mandatory_norm_types,
            selfcheck_data=None,
            risk_score_data=None,
            skipped_types=skipped_types,
        )
        # 严格兜底 A2 铁律：定向复检绝不可标为覆盖完整、低风险或可放行！
        verdict["coverage_complete"] = False
        verdict["can_release"] = False
        verdict["gate_passed"] = False
        verdict["evaluation_status"] = EVAL_UNEVALUATED
        if verdict.get("risk_level") == RISK_LOW:
            verdict["risk_level"] = RISK_UNRATED
        if isinstance(verdict.get("coverage"), dict):
            verdict["coverage"]["coverage_complete"] = False
            verdict["coverage"]["evaluation_status"] = EVAL_UNEVALUATED

        targeted_passed = 0
        targeted_problems = 0
        targeted_unevaluated = 0
        for ct in check_types:
            entry = all_results.get(ct) or {}
            if entry.get("skipped"):
                targeted_unevaluated += 1
                continue
            ev = entry.get("evaluation_status")
            rl = entry.get("risk_level")
            if entry.get("success") is False or ev == EVAL_UNEVALUATED or rl == RISK_UNRATED:
                targeted_unevaluated += 1
            elif ev == EVAL_NOT_APPLICABLE or (ev == EVAL_EVALUATED and rl == RISK_LOW):
                targeted_passed += 1
            else:
                targeted_problems += 1

        all_targeted_passed = (
            len(check_types) > 0
            and targeted_problems == 0
            and targeted_unevaluated == 0
            and targeted_passed == len(check_types)
        )
        targeted_summary = {
            "requested_checks": list(check_types),
            "executed_count": len(check_types) - len(skipped_types),
            "passed_count": targeted_passed,
            "problem_count": targeted_problems,
            "unevaluated_count": targeted_unevaluated,
            "all_targeted_passed": all_targeted_passed,
        }
        missing_cnt = len(verdict.get("missing_mandatory_checks") or [])
        if verdict["has_critical_issues"]:
            verdict["conclusion"] = (
                f"定向复检（{len(check_types)} 项）已完成，仍存在高风险项，"
                f"且其余 {missing_cnt} 项必检项未对本修订稿复核，禁止放行"
            )
        elif all_targeted_passed:
            verdict["conclusion"] = (
                f"本轮定向复检的 {len(check_types)} 项已全部通过，但其余 {missing_cnt} 项必检项"
                "尚未针对新修订稿复核，暂不可作为全量放行结论，请执行全量复检确认放行"
            )
        else:
            verdict["conclusion"] = (
                f"定向复检（{len(check_types)} 项）已完成，存在待继续优化或未评估项，"
                f"且其余 {missing_cnt} 项必检项未对本修订稿复核，暂不可放行"
            )

    prev_meta = (
        {
            "round_no": prev_round["round_no"],
            "scope": prev_round.get("scope"),
            "bid_filename": prev_round.get("bid_filename"),
            "bid_source": prev_round.get("bid_source"),
            "created_at": prev_round.get("created_at"),
        }
        if prev_round
        else None
    )
    curr_meta = {
        "round_no": next_round_no,
        "scope": scope,
        "bid_filename": bid_filename,
        "bid_source": effective_bid_source,
        "created_at": datetime.now(timezone.utc).isoformat(),
    }
    comparison = compare_check_rounds(
        prev_round["data"] if prev_round else None,
        all_results,
        scope=scope,
        previous_meta=prev_meta,
        current_meta=curr_meta,
    )

    baseline_comparison: dict[str, Any] | None = None
    if is_full_recheck and len(prev_rounds) >= 2 and prev_round and prev_round.get("scope") == "targeted_recheck":
        full_baselines = [r for r in prev_rounds if r.get("scope") == "full_check"]
        if full_baselines:
            base_r = full_baselines[-1]
            baseline_comparison = compare_check_rounds(
                base_r["data"],
                all_results,
                scope="full_check",
                previous_meta={
                    "round_no": base_r["round_no"],
                    "scope": base_r.get("scope"),
                    "bid_filename": base_r.get("bid_filename"),
                    "bid_source": base_r.get("bid_source"),
                    "created_at": base_r.get("created_at"),
                },
                current_meta=curr_meta,
            )

    all_failed = attempted_count > 0 and succeeded_count == 0
    err_msg = (fatal_error or first_error or "复检子项全部执行失败，请检查模型配置后重试") if all_failed else None

    round_entry = _append_upload_session_round(
        session_id,
        scope=scope,
        check_types=check_types,
        bid_filename=bid_filename,
        tender_filename=tender_filename,
        bid_source=effective_bid_source,
        data=all_results,
        verdict=verdict,
        selfcheck=selfcheck_data,
        risk_score=risk_score_data,
        comparison=comparison,
        tender_reused=tender_reused,
    )
    problem_checks = list(round_entry["problem_checks"]) if round_entry else extract_problem_route_keys(all_results)

    if task is not None:
        task.progress = 1.0
        task.progress_message = (
            f"复检失败：{err_msg}"
            if all_failed
            else ("全量复检完成" if is_full_recheck else f"定向复检完成（{len(check_types)} 项）")
        )

    return {
        "success": not all_failed,
        **({"error": err_msg} if err_msg else {}),
        "source": "upload",
        "project_id": None,
        "session_id": session_id,
        "round_no": round_entry["round_no"] if round_entry else next_round_no,
        "scope": scope,
        "check_types": list(check_types),
        "tender_reused": tender_reused,
        "bid_filename": bid_filename,
        "tender_filename": tender_filename,
        "bid_source": effective_bid_source,
        "data": all_results,
        "has_critical": verdict["has_critical_issues"],
        "selfcheck": selfcheck_data,
        "risk_score": risk_score_data,
        "targeted_summary": targeted_summary,
        "problem_checks": problem_checks,
        "comparison": comparison,
        "previous_round_diff": comparison,
        "baseline_comparison": baseline_comparison,
        "session_round_count": len(session.get("rounds") or []),
        **verdict,
    }


async def _run_upload_recheck_background(
    task: AsyncTask,
    *,
    session_id: str,
    bid_text: str,
    bid_filename: str | None,
    tender_text: str,
    tender_filename: str | None,
    tender_reused: bool,
    check_types: list[str],
    is_full_recheck: bool,
    gateway: Any,
) -> dict[str, Any]:
    session = upload_check_sessions.get(session_id)
    if session is None:
        return {
            "success": False,
            "error": "审查复检会话已过期，请重新发起首轮审查",
            "session_id": session_id,
            "scope": "full_check" if is_full_recheck else "targeted_recheck",
        }
    return await _execute_upload_recheck_core(
        session=session,
        bid_text=bid_text,
        bid_filename=bid_filename,
        tender_text=tender_text,
        tender_filename=tender_filename,
        tender_reused=tender_reused,
        check_types=check_types,
        is_full_recheck=is_full_recheck,
        gateway=gateway,
        task=task,
    )


# ── 静态路由（置于 /{project_id} 之前）────────────────────────────────────────


@router.get("/bid-source/{project_id}")
async def get_check_bid_source(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """查询项目当前审查定稿来源配置、有效状态及可用候选来源（只读）。"""
    project = await load_project_with_access(db, project_id, current_user)
    return await inspect_project_bid_source(db, project)


@router.put("/bid-source/{project_id}")
async def update_check_bid_source(
    project_id: str,
    body: BidSourceUpdateRequest,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """显式切换项目审查定稿来源（站内章节或指定外部上传定稿），并固定正文摘要与版本。"""
    project = await load_project_with_access(db, project_id, current_user)
    try:
        resolved = await set_project_bid_source(
            db,
            project,
            source=body.source,
            document_id=body.document_id,
        )
    except BidSourceError as exc:
        _raise_bid_source_http_error(exc)
        raise  # pragma: no cover

    inspected = await inspect_project_bid_source(db, project)
    return {
        "success": True,
        "bid_source": resolved.to_snapshot(),
        **inspected,
    }


@router.get("/task/{task_id}")
async def get_check_task_status(
    task_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """查询异步检查任务进度与最终结果（限定检查类任务类型并做用户归属校验）。"""
    task = TaskManager.instance().get_task(task_id)
    if not task or task.task_type not in _ALLOWED_CHECK_TASK_TYPES:
        raise HTTPException(status_code=404, detail="检查任务不存在或已过期")

    owner_id = task.owner_id or _TASK_OWNERS.get(task_id)
    if owner_id != str(current_user.id):
        can_view_all = await has_permission(db, current_user, "admin.projects.read")
        if not can_view_all:
            raise HTTPException(status_code=403, detail="无权查看他人的检查任务")
    await ensure_task_access(task, db, current_user)

    return task.to_dict()


@router.get("/upload-sessions/{session_id}")
async def get_upload_check_session_detail(
    session_id: str,
    current_user: User = Depends(get_current_user),
):
    """查询外部上传复检会话元信息与历史轮次列表（按 owner_id 严格隔离）。"""
    session = _get_upload_check_session(session_id, current_user)
    return _serialize_upload_session(session)


@router.post("/upload-recheck/{session_id}")
async def upload_recheck_session(
    session_id: str,
    bid_file: UploadFile = File(..., description="修改后的新投标文件(.docx/.doc/.wps/.pdf/.txt/.md)"),
    tender_file: UploadFile | None = File(
        None,
        description="可选：替换该会话的招标文件；留空则自动复用首轮已解析招标正文",
    ),
    check_types: list[str] | None = Form(
        None,
        description="定向复检子项列表（支持同名多字段、逗号分隔或 JSON 数组）；传 fullCheck 或留空表示全量复检",
    ),
    mode: str = Form("auto", description="复检模式：auto / targeted / full"),
    async_mode: bool = Query(False),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """外部上传模式多轮修改稿复检（免重传招标书，支持定向多子项或全量复检并输出前后轮消缺对比）。"""
    session = _get_upload_check_session(session_id, current_user)

    bid_text = await _parse_uploaded_file(bid_file)
    if not bid_text.strip():
        raise HTTPException(status_code=400, detail="投标文件内容为空或无法解析")

    if tender_file is not None:
        tender_text = await _parse_uploaded_file(tender_file)
        effective_tender_filename = tender_file.filename
        session["tender_text"] = tender_text
        session["tender_filename"] = effective_tender_filename
        session["tender_sha256"] = compute_content_sha256(tender_text) if tender_text.strip() else ""
        tender_reused = False
    else:
        tender_text = str(session.get("tender_text") or "")
        effective_tender_filename = session.get("tender_filename")
        tender_reused = bool(tender_text.strip())

    resolved_types, is_full_recheck = _parse_recheck_check_types(check_types, mode)

    if not tender_text.strip():
        bid_only_set = {"consistency", "duplicate", "aiTextCheck"}
        if not is_full_recheck and all(ct not in bid_only_set for ct in resolved_types):
            raise HTTPException(
                status_code=400,
                detail="当前复检会话未缓存招标文件，请补充上传招标文件，或仅选择一致性校验/标书查重/文本质量检查",
            )

    gateway = await get_agent_llm("check", db, fallback_gateway=get_llm_gateway())
    scope = "full_check" if is_full_recheck else "targeted_recheck"
    effective_bid_source = make_ephemeral_upload_snapshot(bid_text, filename=bid_file.filename)

    if async_mode:
        tm = TaskManager.instance()
        running = tm.get_active_task(
            owner_id=str(current_user.id),
            task_types={"upload_recheck", "upload_full_check"},
            projectless_only=True,
        )
        if running is not None and (running.meta or {}).get("session_id") == session_id:
            running_meta = running.meta or {}
            return {
                "task_id": running.task_id,
                "task_type": running.task_type,
                "status": running.status.value,
                "already_running": True,
                "source": "upload",
                "session_id": session_id,
                "scope": running_meta.get("scope") or scope,
                "check_types": running_meta.get("check_types") or resolved_types,
                "tender_reused": tender_reused,
                "bid_filename": running_meta.get("bid_filename") or bid_file.filename,
                "tender_filename": running_meta.get("tender_filename") or effective_tender_filename,
                "bid_source": effective_bid_source,
            }

        label = "全量复检" if is_full_recheck else f"定向复检（{len(resolved_types)} 项）"
        task = await tm.submit(
            "upload_recheck",
            _run_upload_recheck_background,
            pass_task=True,
            owner_id=str(current_user.id),
            project_id=None,
            meta={
                "mode": "upload",
                "check_type": "fullCheck" if is_full_recheck else "targeted_recheck",
                "label": label,
                "session_id": session_id,
                "scope": scope,
                "check_types": list(resolved_types),
                "bid_filename": bid_file.filename,
                "tender_filename": effective_tender_filename,
            },
            session_id=session_id,
            bid_text=bid_text,
            bid_filename=bid_file.filename,
            tender_text=tender_text,
            tender_filename=effective_tender_filename,
            tender_reused=tender_reused,
            check_types=resolved_types,
            is_full_recheck=is_full_recheck,
            gateway=gateway,
        )
        _record_task_owner(task.task_id, str(current_user.id))
        return {
            "task_id": task.task_id,
            "task_type": "upload_recheck",
            "status": "pending",
            "already_running": False,
            "source": "upload",
            "session_id": session_id,
            "scope": scope,
            "check_types": list(resolved_types),
            "tender_reused": tender_reused,
            "bid_filename": bid_file.filename,
            "tender_filename": effective_tender_filename,
            "bid_source": effective_bid_source,
        }

    return await _execute_upload_recheck_core(
        session=session,
        bid_text=bid_text,
        bid_filename=bid_file.filename,
        tender_text=tender_text,
        tender_filename=effective_tender_filename,
        tender_reused=tender_reused,
        check_types=resolved_types,
        is_full_recheck=is_full_recheck,
        gateway=gateway,
        task=None,
    )


# ── 项目级检查端点 ───────────────────────────────────────────────────────────


@router.post("/{project_id}/compliance")
async def check_compliance(
    project_id: str,
    async_mode: bool = Query(False),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    return await _execute_and_persist_single_check(
        project_id=project_id,
        check_key="compliance",
        db=db,
        current_user=current_user,
        update_project_status=True,
        async_mode=async_mode,
    )


@router.post("/{project_id}/disqualification")
async def check_disqualification(
    project_id: str,
    async_mode: bool = Query(False),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    return await _execute_and_persist_single_check(
        project_id=project_id,
        check_key="disqualification",
        db=db,
        current_user=current_user,
        async_mode=async_mode,
    )


@router.post("/{project_id}/qualification")
async def check_qualification(
    project_id: str,
    async_mode: bool = Query(False),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    return await _execute_and_persist_single_check(
        project_id=project_id,
        check_key="qualification",
        db=db,
        current_user=current_user,
        async_mode=async_mode,
    )


@router.post("/{project_id}/pricing")
async def check_pricing(
    project_id: str,
    async_mode: bool = Query(False),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    return await _execute_and_persist_single_check(
        project_id=project_id,
        check_key="pricing",
        db=db,
        current_user=current_user,
        async_mode=async_mode,
    )


@router.post("/{project_id}/fit-score")
async def check_fit_score(
    project_id: str,
    async_mode: bool = Query(False),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    return await _execute_and_persist_single_check(
        project_id=project_id,
        check_key="fitScore",
        db=db,
        current_user=current_user,
        async_mode=async_mode,
    )


@router.post("/{project_id}/selfcheck")
async def run_selfcheck(
    project_id: str,
    body: SelfcheckRequest | None = Body(default=None),
    async_mode: bool = Query(False),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """废标自查清单（C3.2 + A1/A2）：严格按当前定稿版本过滤报告，绝不混入旧稿结果，支持补跑缺失/未评估项。"""
    project, tender_text, bid_text, bid_source = await _get_tender_and_bid_context(
        project_id, db, current_user, require_bid=True
    )
    rerun_missing = bool(body.rerun_missing) if body else False

    cfg = dict(project.config or {})
    update_manual_config = body is not None and body.manual_confirmed_ids is not None
    if update_manual_config:
        manual_confirmed_ids = [
            str(x).strip() for x in (body.manual_confirmed_ids or []) if str(x).strip()
        ]
    else:
        manual_confirmed_ids = [
            str(x).strip()
            for x in (cfg.get("selfcheck_manual_confirmed") or [])
            if str(x).strip()
        ]

    current_reports = await load_latest_reports(
        db,
        project.id,
        bid_source_version=(bid_source or {}).get("version"),
        content_sha256=(bid_source or {}).get("content_sha256"),
    )
    historical_reports = await load_latest_reports(db, project.id)

    missing_types = [
        t
        for t in REQUIRED_AUTO_CHECK_TYPES
        if t not in current_reports
        or infer_entry_evaluation_status((current_reports.get(t) or {}).get("results")) == EVAL_UNEVALUATED
    ]

    if async_mode and rerun_missing:
        tm = TaskManager.instance()
        running = tm.get_active_task(
            project_id=str(project.id),
            task_types={"selfcheck_rerun"},
        )
        if running is not None:
            return {
                "task_id": running.task_id,
                "task_type": running.task_type,
                "status": running.status.value,
                "already_running": True,
                "check_type": "selfcheck",
                "bid_source": bid_source,
            }

        gateway = None
        if missing_types and bid_text and bid_text.strip():
            gateway = await get_agent_llm("check", db, fallback_gateway=get_llm_gateway())

        task = await tm.submit(
            "selfcheck_rerun",
            _run_selfcheck_rerun_background,
            pass_task=True,
            owner_id=str(current_user.id),
            project_id=str(project.id),
            meta={"mode": "project", "check_type": "selfcheck", "label": "废标自查补跑"},
            project_id_arg=str(project.id),
            tender_text=tender_text,
            bid_text=bid_text,
            missing_types=missing_types,
            manual_confirmed_ids=manual_confirmed_ids,
            update_manual_config=update_manual_config,
            gateway=gateway,
            bid_source=bid_source,
        )
        _record_task_owner(task.task_id, str(current_user.id))
        return {
            "task_id": task.task_id,
            "task_type": "selfcheck_rerun",
            "status": "pending",
            "already_running": False,
            "check_type": "selfcheck",
            "bid_source": bid_source,
        }

    # 先跑完全部缺失/未评估项 LLM（不提前 flush 占写锁），再集中落库
    pending_new_reports: list[tuple[str, dict[str, Any]]] = []
    if rerun_missing and missing_types and bid_text and bid_text.strip():
        gateway = await get_agent_llm("check", db, fallback_gateway=get_llm_gateway())
        analysis_ctx = await _load_analysis_context(db, project.id)
        for ct_val in missing_types:
            route_key = CHECK_TYPE_TO_ROUTE_KEY.get(ct_val)
            if not route_key:
                continue
            if ct_val != CheckType.CONSISTENCY.value and not (tender_text and tender_text.strip()):
                continue
            skill = instantiate_check_skill(route_key)
            if skill is None:
                continue
            params = build_skill_params(route_key, tender_text, bid_text, analysis_ctx)
            try:
                res = await skill.safe_execute(
                    SkillContext(project_id=project_id, db=db, llm=gateway, parameters=params)
                )
                if res.success and isinstance(res.data, dict):
                    sub_payload = dict(res.data)
                    if bid_source is not None:
                        sub_payload["bid_source"] = dict(bid_source)
                    pending_new_reports.append((ct_val, sub_payload))
                    current_reports[ct_val] = sub_payload
                else:
                    err_msg = str(res.error or f"{ct_val} 补跑失败")
                    failed_sub = make_unevaluated_result(
                        f"{ct_val} 补跑失败：{err_msg}",
                        execution_failed=True,
                        error=err_msg,
                        bid_source=bid_source,
                    )
                    pending_new_reports.append((ct_val, failed_sub))
                    current_reports[ct_val] = failed_sub
            except Exception as exc:
                err_msg = "执行超时" if isinstance(exc, asyncio.TimeoutError) else str(exc)
                failed_sub = make_unevaluated_result(
                    f"{ct_val} 补跑异常：{err_msg}",
                    execution_failed=True,
                    error=err_msg,
                    bid_source=bid_source,
                )
                pending_new_reports.append((ct_val, failed_sub))
                current_reports[ct_val] = failed_sub

    # 集中写库：先落新补跑报告与人工确认项，再计算自查清单并落 SELFCHECK 报告
    if update_manual_config:
        cfg["selfcheck_manual_confirmed"] = manual_confirmed_ids
        project.config = cfg
        flag_modified(project, "config")

    if pending_new_reports:
        for ct_val, data in pending_new_reports:
            saved = await save_check_report(db, project.id, ct_val, data, bid_source=bid_source)
            current_reports[ct_val] = {
                "id": str(saved.id),
                "results": dict(saved.results or data),
                "risk_level": saved.risk_level,
                "created_at": saved.created_at.isoformat() if saved.created_at else None,
            }

    from services.check.skills.selfcheck_list_skill import SelfcheckListSkill

    skill = SelfcheckListSkill()
    ctx = SkillContext(
        project_id=project_id,
        db=db,
        llm=None,
        parameters={
            "check_results": current_reports,
            "manual_confirmed_ids": manual_confirmed_ids,
        },
    )
    skill_result = await skill.safe_execute(ctx)

    report_id: str | None = None
    resp_data = dict(skill_result.data) if skill_result.success and isinstance(skill_result.data, dict) else None
    if resp_data is not None:
        if bid_source is not None:
            resp_data["bid_source"] = dict(bid_source)
        saved_sc = await save_check_report(db, project.id, CheckType.SELFCHECK, resp_data, bid_source=bid_source)
        report_id = str(saved_sc.id)
        resp_data = dict(saved_sc.results or resp_data)
    elif update_manual_config:
        await db.flush()

    return {
        "success": skill_result.success,
        "data": resp_data,
        "error": skill_result.error,
        "warnings": skill_result.warnings,
        "report_id": report_id,
        "bid_source": bid_source,
        "historical_reports": historical_reports,
        "evaluation_status": (resp_data or {}).get("evaluation_status", EVAL_UNEVALUATED),
        "risk_level": (resp_data or {}).get("risk_level", RISK_UNRATED),
        "can_release": bool((resp_data or {}).get("can_release", False)),
        "gate_passed": bool((resp_data or {}).get("gate_passed", False)),
    }


@router.post("/{project_id}/full-check")
async def full_check(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """全面检查（C3.1 + A1/A2）：严格使用绑定定稿来源，异步执行 15 项检查并隔离历史报告。"""
    project, tender_text, bid_text, bid_source = await _get_tender_and_bid_context(
        project_id, db, current_user, require_bid=True
    )
    _require_texts(tender_text, bid_text, require_tender=True, require_bid=True)

    # 按 C1 契约：check.py 的 15 项全面检查使用 "check" Agent 配置（停用时直接抛 409）
    gateway = await get_agent_llm("check", db, fallback_gateway=get_llm_gateway())

    running = TaskManager.instance().get_active_task(
        project_id=str(project.id),
        task_types={"full_check"},
    )
    if running is not None:
        return {
            "task_id": running.task_id,
            "status": running.status.value,
            "already_running": True,
            "bid_source": bid_source,
        }

    analysis_ctx = await _load_analysis_context(db, project.id)
    manual_confirmed_ids = [
        str(x).strip()
        for x in ((project.config or {}).get("selfcheck_manual_confirmed") or [])
        if str(x).strip()
    ]

    task = await TaskManager.instance().submit(
        "full_check",
        _run_full_check_background,
        pass_task=True,
        owner_id=str(current_user.id),
        project_id=str(project.id),
        meta={"mode": "project", "check_type": "full_check"},
        project_name=project.name,
        user_id=str(current_user.id),
        tender_text=tender_text,
        bid_text=bid_text,
        analysis_ctx=analysis_ctx,
        manual_confirmed_ids=manual_confirmed_ids,
        gateway=gateway,
        source="project",
        bid_source=bid_source,
    )
    _record_task_owner(task.task_id, str(current_user.id))

    return {
        "task_id": task.task_id,
        "status": "pending",
        "already_running": False,
        "bid_source": bid_source,
    }


def _serialize_report_summary(report: CheckReport) -> dict[str, Any]:
    """序列化检查报告 summary，统一补全评估状态、放行门禁、覆盖统计与选稿快照。"""
    report_type = report.type.value if isinstance(report.type, CheckType) else str(report.type)
    try:
        ct_enum = normalize_check_type(report_type)
    except ValueError:
        ct_enum = None

    summary = dict(report.summary) if isinstance(report.summary, dict) else {}
    results_payload = report.results if isinstance(report.results, dict) else {}

    if results_payload:
        derived = _derive_summary(results_payload, ct_enum)
        for k, v in derived.items():
            summary.setdefault(k, v)
        if report_type == CheckType.SELFCHECK.value and "can_submit" not in summary:
            failed = int(results_payload.get("failed_items", summary.get("failed", 0)) or 0)
            pending = int(results_payload.get("pending_items", summary.get("pending", 0)) or 0)
            summary["can_submit"] = (
                results_payload["can_submit"]
                if isinstance(results_payload.get("can_submit"), bool)
                else (failed == 0 and pending == 0)
            )
            summary.setdefault("blocking_reasons", list(results_payload.get("blocking_reasons") or []))
            summary.setdefault(
                "manual_confirm_required",
                list(results_payload.get("manual_confirm_required") or []),
            )
    else:
        summary.setdefault("evaluation_status", EVAL_UNEVALUATED)
        summary.setdefault("risk_level", report.risk_level or RISK_UNRATED)
        summary.setdefault("can_release", False)
        summary.setdefault("gate_passed", False)
    return summary


def _serialize_report_detail(report: CheckReport) -> dict[str, Any]:
    """序列化单份检查报告的完整详情（含完整 results JSON 正文、选稿快照、评估与放行门禁字段）。"""
    report_type = report.type.value if isinstance(report.type, CheckType) else str(report.type)
    try:
        ct_enum = normalize_check_type(report_type)
    except ValueError:
        ct_enum = None
    results_payload = report.results if isinstance(report.results, dict) else {}
    summary = _serialize_report_summary(report)
    if report_type == CheckType.SELFCHECK.value:
        route_key = "selfcheck"
    elif report_type == CheckType.RISK_SCORE.value:
        route_key = "riskScore"
    else:
        route_key = CHECK_TYPE_TO_ROUTE_KEY.get(report_type, report_type)

    risk_level = (
        derive_risk_level(results_payload, ct_enum)
        if results_payload
        else (report.risk_level or RISK_UNRATED)
    )
    eval_status = summary.get("evaluation_status") or infer_entry_evaluation_status(results_payload)
    can_release = bool(summary.get("can_release", False))
    gate_passed = bool(summary.get("gate_passed", can_release))
    bid_source = normalize_bid_source_snapshot(
        results_payload.get("bid_source") or summary.get("bid_source")
    )
    return {
        "id": str(report.id),
        "project_id": str(report.project_id),
        "type": report_type,
        "route_key": route_key,
        "risk_level": risk_level,
        "evaluation_status": eval_status,
        "can_release": can_release,
        "gate_passed": gate_passed,
        "coverage_complete": summary.get("coverage_complete"),
        "bid_source": bid_source,
        "summary": summary,
        "results": results_payload,
        "created_at": report.created_at.isoformat() if report.created_at else None,
    }


@router.get("/{project_id}/compare")
async def compare_project_check_rounds(
    project_id: str,
    from_version: str | None = Query(None, description="基线定稿版本（bid_source.version），默认取上一版"),
    to_version: str | None = Query(None, description="目标定稿版本（bid_source.version），默认取当前定稿版本"),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """对比项目前后两版定稿（或同稿前后轮）的合规审查消缺差异。"""
    project = await load_project_with_access(db, project_id, current_user)
    return await _build_project_revision_comparison(
        db,
        project,
        from_version=from_version,
        to_version=to_version,
    )


@router.get("/{project_id}/reports")
async def list_check_reports(
    project_id: str,
    include_latest_detail: bool = Query(False),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    project = await load_project_with_access(db, project_id, current_user)

    reports_result = await db.execute(
        select(CheckReport)
        .where(CheckReport.project_id == project.id)
        .order_by(CheckReport.created_at.desc())
    )
    reports = reports_result.scalars().all()

    bid_source_info = await inspect_project_bid_source(db, project)
    effective_src = bid_source_info.get("effective") if bid_source_info.get("status") == "valid" else None

    serialized_reports: list[dict[str, Any]] = []
    latest_by_type: dict[str, dict[str, Any]] = {}
    latest_current_report: CheckReport | None = None
    for r in reports:
        raw_type = r.type.value if isinstance(r.type, CheckType) else str(r.type)
        try:
            ct_enum = normalize_check_type(raw_type)
        except ValueError:
            ct_enum = None
        results_dict = r.results if isinstance(r.results, dict) else {}
        summary = _serialize_report_summary(r)
        risk_level = (
            derive_risk_level(results_dict, ct_enum)
            if results_dict
            else (r.risk_level or RISK_UNRATED)
        )
        eval_status = summary.get("evaluation_status") or infer_entry_evaluation_status(results_dict)
        can_release = bool(summary.get("can_release", False))
        gate_passed = bool(summary.get("gate_passed", can_release))
        bid_source = normalize_bid_source_snapshot(
            results_dict.get("bid_source") or summary.get("bid_source")
        )
        item = {
            "id": str(r.id),
            "type": raw_type,
            "risk_level": risk_level,
            "evaluation_status": eval_status,
            "can_release": can_release,
            "gate_passed": gate_passed,
            "coverage_complete": summary.get("coverage_complete"),
            "bid_source": bid_source,
            "summary": summary,
            "created_at": r.created_at.isoformat() if r.created_at else None,
        }
        serialized_reports.append(item)
        if (
            effective_src is not None
            and bid_source is not None
            and bid_source.get("content_sha256") == effective_src.get("content_sha256")
        ):
            if latest_current_report is None:
                latest_current_report = r
            if raw_type not in latest_by_type:
                latest_by_type[raw_type] = item

    resp: dict[str, Any] = {
        "reports": serialized_reports,
        "current_bid_source": bid_source_info,
        "latest_by_type": latest_by_type,
    }
    if include_latest_detail:
        if effective_src is not None:
            latest_detail = (
                _serialize_report_detail(latest_current_report)
                if latest_current_report is not None
                else None
            )
        elif bid_source_info.get("status") == "empty" and reports:
            first_res = reports[0].results if isinstance(reports[0].results, dict) else {}
            first_sum = reports[0].summary if isinstance(reports[0].summary, dict) else {}
            first_src = normalize_bid_source_snapshot(
                first_res.get("bid_source") or first_sum.get("bid_source")
            )
            latest_detail = _serialize_report_detail(reports[0]) if first_src is None else None
        else:
            latest_detail = None
        resp["latest_report_detail"] = latest_detail
        resp["latest_detail"] = latest_detail
    return resp


@router.get("/{project_id}/reports/{report_id}")
async def get_check_report_detail(
    project_id: str,
    report_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """查询单份检查报告完整详情（含 results 正文），供历史报告点击回显。"""
    project = await load_project_with_access(db, project_id, current_user)

    result = await db.execute(
        select(CheckReport).where(
            CheckReport.id == report_id,
            CheckReport.project_id == project.id,
        )
    )
    report = result.scalar_one_or_none()
    if not report:
        raise HTTPException(status_code=404, detail="检查报告不存在")

    return _serialize_report_detail(report)


@router.post("/{project_id}/deposit")
async def check_deposit(
    project_id: str,
    async_mode: bool = Query(False),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    return await _execute_and_persist_single_check(
        project_id=project_id,
        check_key="deposit",
        db=db,
        current_user=current_user,
        async_mode=async_mode,
    )


def _extract_docx_for_check(docx_path: str) -> str:
    """读取标准 .docx 正文供审查：过滤自动目录与封面占位行，保持表格原地连续块。"""
    from docx import Document as DocxDocument
    from docx.oxml.ns import qn
    from docx.table import Table
    from docx.text.paragraph import Paragraph
    from services.format.skills.bid_docx_export_skill import find_toc_paragraph_span

    doc = DocxDocument(docx_path)
    toc_span = find_toc_paragraph_span(doc)
    toc_els: set = set()
    if toc_span is not None:
        all_ps = doc.paragraphs
        for tidx in range(toc_span[0], toc_span[1] + 1):
            toc_els.add(all_ps[tidx]._p)

    blocks: list[str] = []
    for child in doc.element.body:
        tag = child.tag
        if tag == qn("w:p"):
            if child in toc_els:
                continue
            para = Paragraph(child, doc)
            text = para.text.strip()
            if not text:
                continue
            raw_sname = (para.style.name or "") if para.style else ""
            style_name = raw_sname.lower()
            if style_name.startswith("toc") or re.sub(r"\s+", "", text) == "目录":
                continue
            if raw_sname == "BidCover" and "________" in text:
                continue
            if "heading" in style_name or "标题" in style_name:
                level = "1"
                for ch in style_name:
                    if ch.isdigit():
                        level = ch
                        break
                blocks.append(f"{'#' * int(level)} {text}")
            else:
                blocks.append(text)
        elif tag == qn("w:tbl"):
            table = Table(child, doc)
            md_rows: list[str] = []
            for r_idx, row in enumerate(table.rows):
                cells = [
                    re.sub(r"\s+", " ", (cell.text or "").strip())
                    for cell in row.cells
                ]
                if not any(cells):
                    continue
                md_rows.append("| " + " | ".join(cells) + " |")
                if r_idx == 0:
                    md_rows.append("| " + " | ".join("---" for _ in cells) + " |")
            if md_rows:
                # 整表作为单个连续 Markdown 块保留在对应章节原地，避免按行拆成 \n\n 段落触发查重误报
                blocks.append("\n".join(md_rows))

    return "\n\n".join(blocks)


def _format_legacy_text_for_check(text: str) -> str:
    """将兜底解析器输出的单换行段落转为审查所需的块格式，同时保持连续 Markdown 表格块不拆分。"""
    blocks: list[str] = []
    table_buf: list[str] = []

    def _flush_table() -> None:
        if table_buf:
            blocks.append("\n".join(table_buf))
            table_buf.clear()

    for raw_line in (text or "").splitlines():
        line = raw_line.strip()
        if not line:
            _flush_table()
            continue
        if line.startswith("|") and line.endswith("|"):
            table_buf.append(line)
        else:
            _flush_table()
            blocks.append(line)

    _flush_table()
    return "\n\n".join(blocks)


def _parse_word_file_for_check(tmp_path: str) -> str:
    """解析上传的 .docx/.doc/.wps 文件：优先转为标准 .docx 复用目录过滤，否则回退多级兜底解析。"""
    from core.doc_engine.parsers.base import ParsedDocument
    from core.doc_engine.parsers.legacy_doc import (
        detect_word_file_kind,
        parse_legacy_word_document,
    )

    if detect_word_file_kind(tmp_path) == "ooxml":
        return _extract_docx_for_check(tmp_path)

    def _parse_converted_docx(docx_path: str) -> ParsedDocument:
        return ParsedDocument(
            text=_extract_docx_for_check(docx_path),
            metadata={"check_formatted": True},
        )

    parsed = parse_legacy_word_document(tmp_path, _parse_converted_docx)
    if parsed.metadata.get("check_formatted"):
        return parsed.text
    return _format_legacy_text_for_check(parsed.text)


def _parse_pdf_file_for_check(tmp_path: str) -> str:
    """在工作线程中解析 PDF，复用 PdfParser 并把加密/损坏文件转为清晰中文 ValueError。"""
    from core.doc_engine.parsers.pdf_parser import PdfParser, strip_page_anchors

    try:
        import pymupdf

        try:
            probe = pymupdf.open(tmp_path)
        except Exception as exc:
            raise ValueError("无法解析 PDF 文件，文件可能已损坏或格式无效，请检查后重新上传") from exc
        try:
            if getattr(probe, "needs_pass", False):
                raise ValueError("该 PDF 文件已加密，无法自动解析，请先解除密码保护后重新上传")
        finally:
            probe.close()
    except ImportError:
        pass

    try:
        parsed = PdfParser().parse(tmp_path)
        cleaned = strip_page_anchors(parsed.text or "")
        if cleaned.strip():
            return cleaned
    except ImportError:
        pass
    except Exception as exc:
        low = str(exc or "").lower()
        if any(k in low for k in ("password", "encrypt", "decrypt", "crypt")):
            raise ValueError("该 PDF 文件已加密，无法自动解析，请先解除密码保护后重新上传") from exc
        logger.warning("pdfplumber 解析 PDF 失败，尝试 PyMuPDF 回退: %s", exc)

    try:
        import pymupdf

        doc = pymupdf.open(tmp_path)
        try:
            if getattr(doc, "needs_pass", False):
                raise ValueError("该 PDF 文件已加密，无法自动解析，请先解除密码保护后重新上传")
            texts = [page.get_text() for page in doc]
            return "\n\n".join(t for t in texts if t and t.strip())
        finally:
            doc.close()
    except ValueError:
        raise
    except ImportError as exc:
        raise ValueError("PDF 解析失败：服务端未安装 pdfplumber/PyMuPDF") from exc
    except Exception as exc:
        raise ValueError("无法解析 PDF 文件，文件可能已损坏或格式无效，请检查后重新上传") from exc


async def _parse_uploaded_file(file: UploadFile) -> str:
    suffix = os.path.splitext(file.filename or "")[1].lower()
    content_bytes = await file.read()
    if len(content_bytes) > MAX_FILE_SIZE:
        raise HTTPException(
            status_code=413,
            detail=f"文件大小超过限制({MAX_FILE_SIZE // 1024 // 1024}MB)",
        )

    from services.generate.skills.content_gen_skill import strip_leaked_selfcheck

    if suffix == ".txt" or suffix == ".md":
        return strip_leaked_selfcheck(content_bytes.decode("utf-8", errors="replace"))

    if suffix in (".docx", ".doc", ".wps"):
        tmp_path = ""
        try:
            with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as tmp:
                tmp.write(content_bytes)
                tmp_path = tmp.name

            raw_text = await asyncio.to_thread(_parse_word_file_for_check, tmp_path)
            return strip_leaked_selfcheck(raw_text)
        except HTTPException:
            raise
        except Exception as e:
            raise HTTPException(
                status_code=400,
                detail=f"Word 文件解析失败: {e}",
            )
        finally:
            if tmp_path and os.path.exists(tmp_path):
                os.unlink(tmp_path)

    if suffix == ".pdf":
        tmp_path = ""
        try:
            with tempfile.NamedTemporaryFile(suffix=".pdf", delete=False) as tmp:
                tmp.write(content_bytes)
                tmp_path = tmp.name

            raw_text = await asyncio.to_thread(_parse_pdf_file_for_check, tmp_path)
            if not raw_text.strip():
                raise HTTPException(
                    status_code=400,
                    detail="PDF 未提取到文本，疑似扫描件/图片版，请转换为文字版后重试",
                )
            return strip_leaked_selfcheck(raw_text)
        except HTTPException:
            raise
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e)) from e
        except Exception as e:
            raise HTTPException(
                status_code=400,
                detail=f"PDF 文件解析失败：{e}",
            ) from e
        finally:
            if tmp_path and os.path.exists(tmp_path):
                os.unlink(tmp_path)

    raise HTTPException(
        status_code=400,
        detail=f"暂不支持该格式的文本解析: {suffix}（支持 .docx/.doc/.wps/.pdf/.txt/.md）",
    )


# 上传模式下无历史报告时，riskScore / selfcheck 自动快速预跑的核心检查子集
_UPLOAD_RISK_CORE_SUBSET = ["disqualification", "pricing", "consistency", "signature", "aiTextCheck"]
_UPLOAD_SELFCHECK_CORE_SUBSET = [
    "qualification", "deposit", "docIntegrity", "signature",
    "mandatoryReq", "pricing", "validity", "consistency",
]
_UPLOAD_BID_ONLY_SUBSET = ["consistency", "duplicate", "aiTextCheck"]


@router.post("/{project_id}/upload-bid")
async def upload_bid_file(
    project_id: str,
    file: UploadFile = File(..., description="投标文件(.docx/.doc/.wps/.pdf/.txt/.md)"),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    project = await load_project_with_access(db, project_id, current_user)

    file_ext = Path(file.filename or "").suffix.lower()
    if file_ext not in BID_ALLOWED_EXTENSIONS:
        raise HTTPException(status_code=400, detail=f"不支持的文件格式: {file_ext}")

    bid_text = await _parse_uploaded_file(file)
    if not bid_text.strip():
        raise HTTPException(status_code=400, detail="投标文件内容为空或无法解析")

    upload_dir = get_settings().get_projects_dir() / project_id / "bid"
    upload_dir.mkdir(parents=True, exist_ok=True)
    safe_name = _clean_filename(file.filename or "bid_file")
    file_path = upload_dir / f"{uuid.uuid4().hex[:8]}_{safe_name}"

    await file.seek(0)
    raw = await file.read()
    file_path.write_bytes(raw)

    doc = Document(
        project_id=project.id,
        type=DocumentType.BID.value,
        file_path=str(file_path),
        original_name=file.filename,
        file_size=len(raw),
        parsed_content=bid_text,
    )
    db.add(doc)
    await db.flush()

    # A1：上传外部投标定稿后自动将项目审查来源固定到该外部定稿（绑定 document_id 与正文摘要）
    bid_source = bind_uploaded_bid_document(project, doc, bid_text=bid_text, explicit=True)
    await db.flush()

    return {
        "document_id": str(doc.id),
        "file_name": file.filename,
        "file_size": len(raw),
        "text_length": len(bid_text),
        "bid_source": bid_source,
    }


@router.delete("/{project_id}/bid-documents")
async def clear_bid_documents(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """清理项目下外部上传的投标成稿（type='bid'）及对应磁盘文件。

    A1 约束：删除已选定的外部定稿后严禁静默切回站内章节，保留原绑定记录使其在审查时显式报错，
    提示用户通过 PUT /api/check/bid-source/{project_id} 重新选择审查定稿来源。
    """
    project = await load_project_with_access(db, project_id, current_user)
    bid_docs = (
        await db.execute(
            select(Document).where(
                Document.project_id == project.id,
                Document.type == DocumentType.BID.value,
            )
        )
    ).scalars().all()

    projects_root = get_settings().get_projects_dir().resolve()
    deleted = 0
    for doc in bid_docs:
        if doc.file_path:
            try:
                fp = Path(doc.file_path).resolve()
                if projects_root in fp.parents and fp.is_file():
                    fp.unlink(missing_ok=True)
            except Exception as exc:
                logger.warning("清理投标文档磁盘文件失败(%s): %s", doc.file_path, exc)
        await db.delete(doc)
        deleted += 1

    if deleted > 0:
        await db.commit()

    stored_src = (project.config or {}).get("check_bid_source") if isinstance(project.config, dict) else None
    source_invalidated = isinstance(stored_src, dict) and stored_src.get("source") == "upload"
    return {
        "success": True,
        "deleted": deleted,
        "source_invalidated": source_invalidated,
        "message": (
            f"已删除 {deleted} 份外部定稿；原审查来源已失效，请显式重新选择审查定稿来源（系统不会静默回退至站内章节）"
            if source_invalidated
            else f"已删除 {deleted} 份外部定稿"
        ),
    }


@router.post("/upload-check")
async def upload_and_check(
    bid_file: UploadFile = File(..., description="投标文件(.docx/.doc/.wps/.pdf/.txt/.md)"),
    tender_file: UploadFile | None = File(None, description="招标文件(可选，.docx/.doc/.wps/.pdf/.txt/.md)"),
    check_type: str = Form("fullCheck", description="检查类型: fullCheck/compliance/disqualification/..."),
    check_types: list[str] | None = Form(
        None,
        description="可选：首轮直接指定多个检查子项（支持同名多字段、逗号分隔或 JSON 数组）",
    ),
    project_id: str = Form("", description="项目ID(可选)：提供时投标文件入库、检查报告落库"),
    async_mode: bool = Query(False),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    bid_text = await _parse_uploaded_file(bid_file)
    if not bid_text.strip():
        raise HTTPException(status_code=400, detail="投标文件内容为空或无法解析")

    tender_text = ""
    if tender_file:
        tender_text = await _parse_uploaded_file(tender_file)

    linked_project = None
    analysis_ctx = extract_analysis_context(None)
    manual_confirmed_ids: list[str] = []
    pending_bid_doc_meta: tuple[Path, bytes] | None = None

    if project_id:
        linked_project = await load_project_with_access(db, project_id, current_user)
        analysis_ctx = await _load_analysis_context(db, linked_project.id)
        manual_confirmed_ids = [
            str(x).strip()
            for x in ((linked_project.config or {}).get("selfcheck_manual_confirmed") or [])
            if str(x).strip()
        ]

        if not tender_text:
            from services.routers.interpret import get_project_tender_text

            tender_text = await get_project_tender_text(db, linked_project)

        await bid_file.seek(0)
        raw = await bid_file.read()
        upload_dir = get_settings().get_projects_dir() / project_id / "bid"
        file_path = upload_dir / f"{uuid.uuid4().hex[:8]}_{_clean_filename(bid_file.filename or 'bid_file')}"
        pending_bid_doc_meta = (file_path, raw)

    effective_bid_source: dict[str, Any] = make_ephemeral_upload_snapshot(
        bid_text, filename=bid_file.filename
    )

    # 外部独立上传模式：创建受控复检会话（按 owner_id 隔离，复用 tender_text 并维护多轮记录）
    upload_session: dict[str, Any] | None = None
    if linked_project is None:
        upload_session = _create_upload_check_session(
            owner_id=str(current_user.id),
            tender_text=tender_text,
            tender_filename=tender_file.filename if tender_file else None,
        )
    upload_session_id = upload_session["session_id"] if upload_session is not None else None

    async def _stage_bid_document() -> dict[str, Any]:
        nonlocal effective_bid_source
        if linked_project and pending_bid_doc_meta is not None:
            file_path, raw = pending_bid_doc_meta
            file_path.parent.mkdir(parents=True, exist_ok=True)
            file_path.write_bytes(raw)
            doc = Document(
                project_id=linked_project.id,
                type=DocumentType.BID.value,
                file_path=str(file_path),
                original_name=bid_file.filename,
                file_size=len(raw),
                parsed_content=bid_text,
            )
            db.add(doc)
            await db.flush()
            effective_bid_source = bind_uploaded_bid_document(
                linked_project, doc, bid_text=bid_text, explicit=True
            )
            await db.flush()
        return effective_bid_source

    async def _persist_report(ct: str, check_data: dict[str, Any]):
        if not linked_project or not isinstance(check_data, dict):
            return
        if ct not in UPLOAD_CHECK_TYPE_MAP:
            return
        await save_check_report(db, linked_project.id, ct, check_data, bid_source=effective_bid_source)
        await _advance_project_to_checking_if_ready(db, linked_project)

    # 0) 外部上传首轮显式指定多个 check_types 时（支持同步/异步定向或全量执行）
    if check_types and linked_project is None and upload_session is not None:
        resolved_types, is_full_recheck = _parse_recheck_check_types(check_types, "auto")
        gateway = await get_agent_llm("check", db, fallback_gateway=get_llm_gateway())
        scope = "full_check" if is_full_recheck else "targeted_recheck"
        if async_mode:
            label = "全面体检" if is_full_recheck else f"定向审查（{len(resolved_types)} 项）"
            task = await TaskManager.instance().submit(
                "upload_recheck",
                _run_upload_recheck_background,
                pass_task=True,
                owner_id=str(current_user.id),
                project_id=None,
                meta={
                    "mode": "upload",
                    "check_type": "fullCheck" if is_full_recheck else "targeted_recheck",
                    "label": label,
                    "session_id": upload_session_id,
                    "scope": scope,
                    "check_types": list(resolved_types),
                    "bid_filename": bid_file.filename,
                    "tender_filename": tender_file.filename if tender_file else None,
                },
                session_id=upload_session_id,
                bid_text=bid_text,
                bid_filename=bid_file.filename,
                tender_text=tender_text,
                tender_filename=tender_file.filename if tender_file else None,
                tender_reused=False,
                check_types=resolved_types,
                is_full_recheck=is_full_recheck,
                gateway=gateway,
            )
            _record_task_owner(task.task_id, str(current_user.id))
            return {
                "task_id": task.task_id,
                "task_type": "upload_recheck",
                "status": "pending",
                "already_running": False,
                "source": "upload",
                "session_id": upload_session_id,
                "scope": scope,
                "check_types": list(resolved_types),
                "bid_filename": bid_file.filename,
                "tender_filename": tender_file.filename if tender_file else None,
                "bid_source": effective_bid_source,
            }
        return await _execute_upload_recheck_core(
            session=upload_session,
            bid_text=bid_text,
            bid_filename=bid_file.filename,
            tender_text=tender_text,
            tender_filename=tender_file.filename if tender_file else None,
            tender_reused=False,
            check_types=resolved_types,
            is_full_recheck=is_full_recheck,
            gateway=gateway,
            task=None,
        )

    # 1) fullCheck -> 异步 TaskManager 后台任务（按 C1 使用 check Agent 配置，支持同用户/同项目幂等复用）
    if check_type == "fullCheck":
        gateway = await get_agent_llm("check", db, fallback_gateway=get_llm_gateway())
        if linked_project is None:
            running = TaskManager.instance().get_active_task(
                owner_id=str(current_user.id),
                task_types={"upload_full_check", "full_check"},
                projectless_only=True,
            )
        else:
            running = TaskManager.instance().get_active_task(
                project_id=str(linked_project.id),
                task_types={"full_check", "upload_full_check"},
            )
        if running is not None:
            running_meta = running.meta or {}
            # 复用已有任务时丢弃刚创建的空白会话，避免僵尸会话
            if upload_session_id and running_meta.get("session_id") != upload_session_id:
                upload_check_sessions.pop(upload_session_id, None)
            return {
                "task_id": running.task_id,
                "status": running.status.value,
                "already_running": True,
                "source": "upload",
                "project_id": str(linked_project.id) if linked_project else None,
                "bid_filename": running_meta.get("bid_filename") or bid_file.filename,
                "tender_filename": running_meta.get("tender_filename")
                or (tender_file.filename if tender_file else None),
                **({"session_id": running_meta.get("session_id")} if running_meta.get("session_id") else {}),
            }

        if linked_project and pending_bid_doc_meta is not None:
            await _stage_bid_document()
            await db.commit()

        task_type_name = "full_check" if linked_project else "upload_full_check"
        task_meta = {
            "mode": "project" if linked_project else "upload",
            "check_type": "fullCheck",
            "bid_filename": bid_file.filename,
            "tender_filename": tender_file.filename if tender_file else None,
            **({"session_id": upload_session_id} if upload_session_id else {}),
        }
        task = await TaskManager.instance().submit(
            task_type_name,
            _run_full_check_background,
            pass_task=True,
            owner_id=str(current_user.id),
            project_id=str(linked_project.id) if linked_project else None,
            meta=task_meta,
            project_name=linked_project.name if linked_project else (bid_file.filename or "上传标书"),
            user_id=str(current_user.id),
            tender_text=tender_text,
            bid_text=bid_text,
            analysis_ctx=analysis_ctx,
            manual_confirmed_ids=manual_confirmed_ids,
            gateway=gateway,
            source="upload",
            bid_filename=bid_file.filename,
            tender_filename=tender_file.filename if tender_file else None,
            bid_source=effective_bid_source,
            session_id=upload_session_id,
        )
        _record_task_owner(task.task_id, str(current_user.id))
        return {
            "task_id": task.task_id,
            "status": "pending",
            "already_running": False,
            "source": "upload",
            "project_id": project_id or None,
            "bid_filename": bid_file.filename,
            "tender_filename": tender_file.filename if tender_file else None,
            "bid_source": effective_bid_source,
            **({"session_id": upload_session_id} if upload_session_id else {}),
        }

    # 1.5) 其余检查项开启 async_mode=True 时，走 TaskManager 异步执行并分阶段回写进度
    if async_mode and check_type != "fullCheck":
        if check_type not in ("riskScore", "selfcheck"):
            if instantiate_check_skill(check_type) is None:
                if upload_session_id:
                    upload_check_sessions.pop(upload_session_id, None)
                raise HTTPException(status_code=400, detail=f"不支持的检查类型: {check_type}")
            if check_type not in ("consistency", "duplicate", "aiTextCheck") and not tender_text.strip():
                if upload_session_id:
                    upload_check_sessions.pop(upload_session_id, None)
                raise HTTPException(
                    status_code=400,
                    detail="该项检查需要提供招标文件（或关联已有招标文件的项目）",
                )

        gateway = await get_agent_llm("check", db, fallback_gateway=get_llm_gateway())
        tm = TaskManager.instance()
        if linked_project is None:
            running_list = [
                t
                for t in tm.list_tasks(
                    owner_id=str(current_user.id),
                    task_types={"upload_single_check"},
                    active_only=True,
                    projectless_only=True,
                )
                if (t.meta or {}).get("check_type") == check_type
            ]
        else:
            running_list = [
                t
                for t in tm.list_tasks(
                    project_id=str(linked_project.id),
                    task_types={"upload_single_check", "single_check"},
                    active_only=True,
                )
                if (t.meta or {}).get("check_type") == check_type
            ]
        if running_list:
            running = running_list[0]
            running_meta = running.meta or {}
            if upload_session_id and running_meta.get("session_id") != upload_session_id:
                upload_check_sessions.pop(upload_session_id, None)
            return {
                "task_id": running.task_id,
                "task_type": running.task_type,
                "status": running.status.value,
                "already_running": True,
                "source": "upload",
                "check_type": check_type,
                "project_id": str(linked_project.id) if linked_project else None,
                "bid_filename": running_meta.get("bid_filename") or bid_file.filename,
                "tender_filename": running_meta.get("tender_filename")
                or (tender_file.filename if tender_file else None),
                **({"session_id": running_meta.get("session_id")} if running_meta.get("session_id") else {}),
            }

        label = _CHECK_KEY_LABELS.get(check_type, check_type)
        task_meta = {
            "mode": "upload",
            "check_type": check_type,
            "label": label,
            "bid_filename": bid_file.filename,
            "tender_filename": tender_file.filename if tender_file else None,
            **({"session_id": upload_session_id} if upload_session_id else {}),
        }
        task = await tm.submit(
            "upload_single_check",
            _run_upload_single_check_background,
            pass_task=True,
            owner_id=str(current_user.id),
            project_id=str(linked_project.id) if linked_project else None,
            meta=task_meta,
            check_type=check_type,
            project_id_arg=str(linked_project.id) if linked_project else None,
            tender_text=tender_text,
            bid_text=bid_text,
            analysis_ctx=analysis_ctx,
            manual_confirmed_ids=manual_confirmed_ids,
            gateway=gateway,
            bid_filename=bid_file.filename,
            tender_filename=tender_file.filename if tender_file else None,
            pending_bid_doc_meta=pending_bid_doc_meta,
            bid_source=effective_bid_source,
            session_id=upload_session_id,
        )
        _record_task_owner(task.task_id, str(current_user.id))
        return {
            "task_id": task.task_id,
            "task_type": "upload_single_check",
            "status": "pending",
            "already_running": False,
            "source": "upload",
            "check_type": check_type,
            "project_id": str(linked_project.id) if linked_project else None,
            "bid_filename": bid_file.filename,
            "tender_filename": tender_file.filename if tender_file else None,
            "bid_source": effective_bid_source,
            **({"session_id": upload_session_id} if upload_session_id else {}),
        }

    # 2) riskScore / selfcheck：先跑完全部 LLM 子集，再集中写库（避免长事务占写锁）
    # 显式上传了新 bid_file 时始终对新上传标书执行核心检查子集，不因项目已有旧报告而跳过
    if check_type in ("riskScore", "selfcheck"):
        check_results: dict[str, Any] = {}
        pending_sub_reports: list[tuple[str, dict[str, Any]]] = []
        gateway = await get_agent_llm("check", db, fallback_gateway=get_llm_gateway())
        if tender_text.strip():
            subset = (
                _UPLOAD_RISK_CORE_SUBSET
                if check_type == "riskScore"
                else _UPLOAD_SELFCHECK_CORE_SUBSET
            )
        else:
            subset = _UPLOAD_BID_ONLY_SUBSET

        for sub_ct in subset:
            sub_skill = instantiate_check_skill(sub_ct)
            if sub_skill is None:
                continue
            sub_params = build_skill_params(sub_ct, tender_text, bid_text, analysis_ctx)
            norm_key = normalize_check_type(sub_ct).value
            try:
                sub_res = await sub_skill.safe_execute(
                    SkillContext(
                        project_id=project_id or "",
                        db=db,
                        llm=gateway,
                        parameters=sub_params,
                    )
                )
                if sub_res.success and isinstance(sub_res.data, dict):
                    sub_payload = dict(sub_res.data)
                    check_results[norm_key] = sub_payload
                    pending_sub_reports.append((sub_ct, sub_payload))
                else:
                    err_msg = str(sub_res.error or f"{sub_ct} 执行失败")
                    failed_sub = make_unevaluated_result(
                        f"{sub_ct} 执行失败：{err_msg}",
                        execution_failed=True,
                        error=err_msg,
                    )
                    check_results[norm_key] = failed_sub
                    pending_sub_reports.append((sub_ct, failed_sub))
            except Exception as exc:
                err_msg = "执行超时" if isinstance(exc, asyncio.TimeoutError) else str(exc)
                failed_sub = make_unevaluated_result(
                    f"{sub_ct} 执行异常：{err_msg}",
                    execution_failed=True,
                    error=err_msg,
                )
                check_results[norm_key] = failed_sub
                pending_sub_reports.append((sub_ct, failed_sub))

        if check_type == "riskScore":
            from services.check.skills.risk_score_skill import RiskScoreSkill

            skill = RiskScoreSkill()
            params = {
                "check_results": check_results,
                "mandatory_check_types": [normalize_check_type(c).value for c in subset],
                "allow_empty_unevaluated": True,
            }
        else:
            from services.check.skills.selfcheck_list_skill import SelfcheckListSkill

            skill = SelfcheckListSkill()
            params = {
                "check_results": check_results,
                "manual_confirmed_ids": manual_confirmed_ids,
            }

        skill_result = await skill.safe_execute(
            SkillContext(project_id=project_id or "", db=db, llm=None, parameters=params)
        )

        # 所有 LLM 结束后集中写 Document + 子项报告 + 汇总报告
        await _stage_bid_document()
        for sub_ct, sub_data in pending_sub_reports:
            sub_data["bid_source"] = dict(effective_bid_source)
            await _persist_report(sub_ct, sub_data)
        resp_data = dict(skill_result.data) if skill_result.success and isinstance(skill_result.data, dict) else skill_result.data
        if isinstance(resp_data, dict):
            resp_data["bid_source"] = dict(effective_bid_source)
            await _persist_report(check_type, resp_data)
        elif linked_project and pending_bid_doc_meta is not None:
            await db.flush()

        round_no_meta: dict[str, Any] = {}
        if upload_session_id:
            round_data = {
                sub_ct: {
                    "success": not bool(sub_data.get("execution_failed")),
                    "data": sub_data,
                    "error": sub_data.get("error"),
                }
                for sub_ct, sub_data in pending_sub_reports
            }
            round_entry = _append_upload_session_round(
                upload_session_id,
                scope="single_check",
                check_types=list(round_data.keys()),
                bid_filename=bid_file.filename,
                tender_filename=tender_file.filename if tender_file else None,
                bid_source=effective_bid_source,
                data=round_data,
                verdict={
                    "evaluation_status": infer_entry_evaluation_status(resp_data) if isinstance(resp_data, dict) else EVAL_UNEVALUATED,
                    "risk_level": derive_risk_level(resp_data) if isinstance(resp_data, dict) else RISK_UNRATED,
                    "can_release": bool((resp_data or {}).get("can_release", False)) if isinstance(resp_data, dict) else False,
                    "gate_passed": bool((resp_data or {}).get("gate_passed", False)) if isinstance(resp_data, dict) else False,
                    "coverage_complete": False,
                },
            )
            round_no_meta = {
                "session_id": upload_session_id,
                "round_no": round_entry["round_no"] if round_entry else 1,
                "scope": "single_check",
                "problem_checks": list(round_entry["problem_checks"]) if round_entry else [],
            }

        return {
            "success": skill_result.success,
            "data": resp_data,
            "error": skill_result.error,
            "warnings": skill_result.warnings,
            "source": "upload",
            "project_id": project_id or None,
            "bid_filename": bid_file.filename,
            "tender_filename": tender_file.filename if tender_file else None,
            "bid_source": effective_bid_source,
            **round_no_meta,
        }

    # 3) 其余单项上传检查：先调 LLM，结束后再集中写库
    skill = instantiate_check_skill(check_type)
    if skill is None:
        if upload_session_id:
            upload_check_sessions.pop(upload_session_id, None)
        raise HTTPException(status_code=400, detail=f"不支持的检查类型: {check_type}")

    if check_type not in ("consistency", "duplicate", "aiTextCheck") and not tender_text.strip():
        if upload_session_id:
            upload_check_sessions.pop(upload_session_id, None)
        raise HTTPException(status_code=400, detail="该项检查需要提供招标文件（或关联已有招标文件的项目）")

    gateway = await get_agent_llm("check", db, fallback_gateway=get_llm_gateway())
    params = build_skill_params(check_type, tender_text, bid_text, analysis_ctx)
    ctx = SkillContext(project_id=project_id or "", db=db, llm=gateway, parameters=params)
    skill_result = await skill.safe_execute(ctx)

    await _stage_bid_document()
    resp_data = dict(skill_result.data) if skill_result.success and isinstance(skill_result.data, dict) else skill_result.data
    if isinstance(resp_data, dict):
        resp_data["bid_source"] = dict(effective_bid_source)
        await _persist_report(check_type, resp_data)
    elif linked_project and pending_bid_doc_meta is not None:
        await db.flush()

    round_no_meta = {}
    if upload_session_id:
        round_data = {
            check_type: {
                "success": skill_result.success,
                "data": resp_data,
                "error": skill_result.error,
            }
        }
        round_entry = _append_upload_session_round(
            upload_session_id,
            scope="single_check",
            check_types=[check_type],
            bid_filename=bid_file.filename,
            tender_filename=tender_file.filename if tender_file else None,
            bid_source=effective_bid_source,
            data=round_data,
            verdict={
                "evaluation_status": infer_entry_evaluation_status(resp_data) if isinstance(resp_data, dict) else EVAL_UNEVALUATED,
                "risk_level": derive_risk_level(resp_data) if isinstance(resp_data, dict) else RISK_UNRATED,
                "can_release": bool((resp_data or {}).get("can_release", False)) if isinstance(resp_data, dict) else False,
                "gate_passed": bool((resp_data or {}).get("gate_passed", False)) if isinstance(resp_data, dict) else False,
                "coverage_complete": False,
            },
        )
        round_no_meta = {
            "session_id": upload_session_id,
            "round_no": round_entry["round_no"] if round_entry else 1,
            "scope": "single_check",
            "problem_checks": list(round_entry["problem_checks"]) if round_entry else [],
        }

    return {
        "success": skill_result.success,
        "data": resp_data,
        "error": skill_result.error,
        "warnings": skill_result.warnings,
        "source": "upload",
        "project_id": project_id or None,
        "bid_filename": bid_file.filename,
        "tender_filename": tender_file.filename if tender_file else None,
        "bid_source": effective_bid_source,
        **round_no_meta,
    }


@router.post("/{project_id}/signature")
async def check_signature(
    project_id: str,
    async_mode: bool = Query(False),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    return await _execute_and_persist_single_check(
        project_id=project_id,
        check_key="signature",
        db=db,
        current_user=current_user,
        async_mode=async_mode,
    )


@router.post("/{project_id}/validity")
async def check_validity(
    project_id: str,
    async_mode: bool = Query(False),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    return await _execute_and_persist_single_check(
        project_id=project_id,
        check_key="validity",
        db=db,
        current_user=current_user,
        async_mode=async_mode,
    )


@router.post("/{project_id}/consistency")
async def check_consistency(
    project_id: str,
    async_mode: bool = Query(False),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    return await _execute_and_persist_single_check(
        project_id=project_id,
        check_key="consistency",
        db=db,
        current_user=current_user,
        require_tender=False,
        require_bid=True,
        async_mode=async_mode,
    )


@router.post("/{project_id}/duplicate")
async def check_duplicate(
    project_id: str,
    enable_whitelist: bool = Query(True, description="是否默认启用三层白名单误报过滤"),
    async_mode: bool = Query(False),
    body: DuplicateCheckRequest | None = Body(default=None),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    effective_whitelist = body.enable_whitelist if body is not None else enable_whitelist
    ref_texts = body.reference_texts if body is not None else []
    return await _execute_and_persist_single_check(
        project_id=project_id,
        check_key="duplicate",
        db=db,
        current_user=current_user,
        require_tender=False,
        require_bid=True,
        extra_params={
            "enable_whitelist": effective_whitelist,
            "reference_texts": ref_texts,
        },
        async_mode=async_mode,
    )


@router.post("/{project_id}/mandatory-req")
async def check_mandatory_req(
    project_id: str,
    async_mode: bool = Query(False),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    return await _execute_and_persist_single_check(
        project_id=project_id,
        check_key="mandatoryReq",
        db=db,
        current_user=current_user,
        async_mode=async_mode,
    )


@router.get("/{project_id}/reports/{report_id}/export")
async def export_check_report(
    project_id: str,
    report_id: str,
    format: str = "markdown",
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """导出检查报告（支持 markdown / html / pdf / json），返回正确 Media-Type 与 Content-Disposition。"""
    fmt = (format or "markdown").strip().lower()
    if fmt not in ("markdown", "md", "html", "pdf", "json"):
        raise HTTPException(
            status_code=400,
            detail=f"不支持的导出格式: {format}（仅支持 markdown / html / pdf / json）",
        )

    project = await load_project_with_access(db, project_id, current_user)
    project_name = project.name

    result = await db.execute(
        select(CheckReport).where(
            CheckReport.id == report_id,
            CheckReport.project_id == project_id,
        )
    )
    report = result.scalar_one_or_none()
    if not report:
        raise HTTPException(status_code=404, detail="报告不存在")

    from services.check.skills.check_report_export_skill import CheckReportExportSkill

    export_payload = dict(report.results) if isinstance(report.results, dict) else {}
    if "bid_source" not in export_payload and isinstance(report.summary, dict) and report.summary.get("bid_source"):
        export_payload["bid_source"] = report.summary["bid_source"]
    if "risk_level" not in export_payload and report.risk_level:
        export_payload["risk_level"] = report.risk_level

    skill = CheckReportExportSkill()
    ctx = SkillContext(
        project_id=project_id,
        db=db,
        llm=None,
        parameters={
            "report_data": export_payload,
            "format": fmt,
            "project_name": project_name,
            "return_bytes": True,
        },
    )
    skill_result = await skill.safe_execute(ctx)

    if not skill_result.success or not isinstance(skill_result.data, dict):
        raise HTTPException(status_code=400, detail=skill_result.error or "检查报告导出失败")

    ext = skill_result.data.get("filename_ext", ".md")
    media_type = skill_result.data.get("media_type", "text/markdown; charset=utf-8")
    report_type = report.type.value if isinstance(report.type, CheckType) else str(report.type)
    ascii_name = f"check_report_{report_type}_{str(report.id)[:8]}{ext}"
    utf8_name = quote(f"{project_name}_检查报告_{report_type}{ext}")
    headers = {
        "Content-Disposition": f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{utf8_name}",
    }

    if fmt == "pdf":
        pdf_bytes = skill_result.data.get("pdf_bytes")
        if not isinstance(pdf_bytes, (bytes, bytearray)) or not pdf_bytes.startswith(b"%PDF-"):
            raise HTTPException(status_code=500, detail="PDF 报告字节流无效")
        return Response(content=bytes(pdf_bytes), media_type="application/pdf", headers=headers)

    content = str(skill_result.data.get("content", ""))
    return Response(content=content.encode("utf-8"), media_type=media_type, headers=headers)


@router.post("/{project_id}/doc-integrity")
async def check_doc_integrity(
    project_id: str,
    async_mode: bool = Query(False),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    return await _execute_and_persist_single_check(
        project_id=project_id,
        check_key="docIntegrity",
        db=db,
        current_user=current_user,
        async_mode=async_mode,
    )


@router.post("/{project_id}/ai-text-check")
async def check_ai_text(
    project_id: str,
    async_mode: bool = Query(False),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    return await _execute_and_persist_single_check(
        project_id=project_id,
        check_key="aiTextCheck",
        db=db,
        current_user=current_user,
        require_tender=False,
        require_bid=True,
        async_mode=async_mode,
    )


@router.post("/{project_id}/risk-score")
async def check_risk_score(
    project_id: str,
    async_mode: bool = Query(False),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """综合风险评分（C3.3 + A1/A2）：严格校验当前定稿来源并仅消费同版本报告，严禁旧稿报告混入。"""
    project, _, _, bid_source = await _get_tender_and_bid_context(
        project_id, db, current_user, require_bid=True
    )

    if async_mode:
        tm = TaskManager.instance()
        running_list = [
            t
            for t in tm.list_tasks(
                project_id=str(project.id),
                task_types={"single_check"},
                active_only=True,
            )
            if (t.meta or {}).get("check_type") == "riskScore"
        ]
        if running_list:
            running = running_list[0]
            return {
                "task_id": running.task_id,
                "task_type": running.task_type,
                "status": running.status.value,
                "already_running": True,
                "check_type": "riskScore",
                "bid_source": bid_source,
            }
        task = await tm.submit(
            "single_check",
            _run_risk_score_background,
            pass_task=True,
            owner_id=str(current_user.id),
            project_id=str(project.id),
            meta={"mode": "project", "check_type": "riskScore", "label": "综合风险评分"},
            project_id_arg=str(project.id),
            bid_source=bid_source,
        )
        _record_task_owner(task.task_id, str(current_user.id))
        return {
            "task_id": task.task_id,
            "task_type": "single_check",
            "status": "pending",
            "already_running": False,
            "check_type": "riskScore",
            "bid_source": bid_source,
        }

    current_reports = await load_latest_reports(
        db,
        project.id,
        bid_source_version=(bid_source or {}).get("version"),
        content_sha256=(bid_source or {}).get("content_sha256"),
    )
    historical_reports = await load_latest_reports(db, project.id)

    from services.check.skills.risk_score_skill import RiskScoreSkill

    skill = RiskScoreSkill()
    ctx = SkillContext(
        project_id=project_id,
        db=db,
        llm=None,
        parameters={
            "check_results": current_reports,
            "allow_empty_unevaluated": True,
        },
    )
    skill_result = await skill.safe_execute(ctx)

    report_id: str | None = None
    resp_data = dict(skill_result.data) if skill_result.success and isinstance(skill_result.data, dict) else None
    if resp_data is not None:
        if bid_source is not None:
            resp_data["bid_source"] = dict(bid_source)
        saved = await save_check_report(db, project.id, CheckType.RISK_SCORE, resp_data, bid_source=bid_source)
        report_id = str(saved.id)
        resp_data = dict(saved.results or resp_data)

    return {
        "success": skill_result.success,
        "data": resp_data,
        "error": skill_result.error,
        "report_id": report_id,
        "bid_source": bid_source,
        "historical_reports": historical_reports,
        "evaluation_status": (resp_data or {}).get("evaluation_status", EVAL_UNEVALUATED),
        "risk_level": (resp_data or {}).get("risk_level", RISK_UNRATED),
        "can_release": bool((resp_data or {}).get("can_release", False)),
        "gate_passed": bool((resp_data or {}).get("gate_passed", False)),
    }


@router.post("/{project_id}/cross-check")
async def check_cross(
    project_id: str,
    async_mode: bool = Query(False),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    return await _execute_and_persist_single_check(
        project_id=project_id,
        check_key="crossCheck",
        db=db,
        current_user=current_user,
        async_mode=async_mode,
    )


@router.post("/{project_id}/sample-report")
async def check_sample_report(
    project_id: str,
    async_mode: bool = Query(False),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    return await _execute_and_persist_single_check(
        project_id=project_id,
        check_key="sampleReport",
        db=db,
        current_user=current_user,
        async_mode=async_mode,
    )


@router.post("/{project_id}/joint-bid")
async def check_joint_bid(
    project_id: str,
    async_mode: bool = Query(False),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    return await _execute_and_persist_single_check(
        project_id=project_id,
        check_key="jointBid",
        db=db,
        current_user=current_user,
        async_mode=async_mode,
    )


@router.post("/{project_id}/ebid-submit")
async def check_ebid_submit(
    project_id: str,
    async_mode: bool = Query(False),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    return await _execute_and_persist_single_check(
        project_id=project_id,
        check_key="ebidSubmit",
        db=db,
        current_user=current_user,
        async_mode=async_mode,
    )


@router.post("/{project_id}/pricing-logic")
async def check_pricing_logic(
    project_id: str,
    async_mode: bool = Query(False),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    return await _execute_and_persist_single_check(
        project_id=project_id,
        check_key="pricingLogic",
        db=db,
        current_user=current_user,
        async_mode=async_mode,
    )
