from __future__ import annotations

import asyncio
import logging
import os
import re
import tempfile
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
from services.check.persistence import (
    _derive_summary,
    load_latest_reports,
    normalize_check_type,
    save_check_report,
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
    "selfcheck_rerun",
}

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


async def _get_tender_and_bid_text(project_id: str, db: AsyncSession, current_user: User):
    project = await load_project_with_access(db, project_id, current_user)

    from services.routers.interpret import get_project_tender_text

    tender_text = await get_project_tender_text(db, project)

    bid_docs = await db.execute(
        select(Document)
        .where(
            Document.project_id == project.id,
            Document.type == "bid",
        )
        .order_by(Document.created_at.desc())
    )
    bid_doc = bid_docs.scalars().first()
    bid_doc_text = bid_doc.parsed_content if bid_doc and bid_doc.parsed_content else ""

    chapter_result = await db.execute(
        select(Chapter)
        .where(Chapter.project_id == project.id)
        .order_by(Chapter.sort_order.asc())
    )
    chapters = chapter_result.scalars().all()
    non_empty_chapters = [ch for ch in chapters if ch.content and ch.content.strip()]
    chapters_text = "\n\n".join(
        f"## {ch.title}\n{ch.content or ''}" for ch in non_empty_chapters
    )

    bid_text = bid_doc_text
    if non_empty_chapters:
        if not bid_doc_text:
            bid_text = chapters_text
        else:
            ch_timestamps = [
                (ch.updated_at or ch.created_at)
                for ch in non_empty_chapters
                if (ch.updated_at or ch.created_at) is not None
            ]
            latest_ch_ts = max(ch_timestamps) if ch_timestamps else None
            bid_doc_ts = bid_doc.created_at if bid_doc else None
            if latest_ch_ts is not None:
                if bid_doc_ts is None:
                    bid_text = chapters_text
                else:
                    lhs = latest_ch_ts.replace(tzinfo=None) if getattr(latest_ch_ts, "tzinfo", None) else latest_ch_ts
                    rhs = bid_doc_ts.replace(tzinfo=None) if getattr(bid_doc_ts, "tzinfo", None) else bid_doc_ts
                    if lhs > rhs:
                        bid_text = chapters_text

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
) -> dict[str, Any]:
    """异步执行站内单项检查，使用独立数据库会话并分阶段回写进度。"""
    label = _CHECK_KEY_LABELS.get(check_key, check_key)
    if task.cancel_event.is_set():
        return {"cancelled": True, "success": False, "check_type": check_key}

    task.progress = 0.15
    task.progress_message = f"正在加载招标文件与投标正文（{label}）..."

    async with async_session()() as bg_db:
        if task.cancel_event.is_set():
            return {"cancelled": True, "success": False, "check_type": check_key}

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
        skill_result = await skill.safe_execute(ctx)

        if task.cancel_event.is_set():
            return {"cancelled": True, "success": False, "check_type": check_key}

        report_id: str | None = None
        if skill_result.success and isinstance(skill_result.data, dict):
            task.progress = 0.92
            task.progress_message = f"正在写入审查报告（{label}）..."
            saved = await save_check_report(bg_db, project_id_arg, check_key, skill_result.data)
            report_id = str(saved.id)
            if update_project_status:
                proj = (
                    await bg_db.execute(select(Project).where(Project.id == project_id_arg))
                ).scalar_one_or_none()
                if proj:
                    await _advance_project_to_checking_if_ready(bg_db, proj)
            await bg_db.commit()

    task.progress_message = f"【{label}】审查完成"
    return {
        "success": skill_result.success,
        "data": skill_result.data,
        "error": skill_result.error,
        "warnings": skill_result.warnings,
        "report_id": report_id,
        "check_type": check_key,
    }


async def _run_risk_score_background(
    task: AsyncTask,
    *,
    project_id_arg: str,
) -> dict[str, Any]:
    """异步执行综合风险评分，分阶段回写进度并落库。"""
    if task.cancel_event.is_set():
        return {"cancelled": True, "success": False, "check_type": "riskScore"}

    task.progress = 0.20
    task.progress_message = "正在加载项目历史专项审查报告..."

    async with async_session()() as bg_db:
        latest_reports = await load_latest_reports(bg_db, project_id_arg)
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
            parameters={"check_results": latest_reports},
        )
        skill_result = await skill.safe_execute(ctx)

        if task.cancel_event.is_set():
            return {"cancelled": True, "success": False, "check_type": "riskScore"}

        report_id: str | None = None
        if skill_result.success and isinstance(skill_result.data, dict):
            task.progress = 0.92
            task.progress_message = "正在写入综合风险评分报告..."
            saved = await save_check_report(bg_db, project_id_arg, CheckType.RISK_SCORE, skill_result.data)
            report_id = str(saved.id)
            await bg_db.commit()

    task.progress_message = "综合风险评分完成"
    return {
        "success": skill_result.success,
        "data": skill_result.data,
        "error": skill_result.error,
        "report_id": report_id,
        "check_type": "riskScore",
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
) -> dict[str, Any]:
    """异步补跑废标自查缺失项，每补跑一项立即短事务提交并实时更新进度与子项名称。"""
    if task.cancel_event.is_set():
        return {"cancelled": True, "success": False, "check_type": "selfcheck"}

    task.progress = 0.10
    task.progress_message = "正在加载项目历史审查报告与上下文..."

    async with async_session()() as bg_db:
        latest_reports = await load_latest_reports(bg_db, project_id_arg)
        analysis_ctx = await _load_analysis_context(bg_db, project_id_arg)

        run_list = [t for t in missing_types if t not in latest_reports]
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
                        saved_sub = await save_check_report(bg_db, project_id_arg, ct_val, res.data)
                        await bg_db.commit()
                        latest_reports[ct_val] = {
                            "id": str(saved_sub.id),
                            "results": res.data,
                            "risk_level": saved_sub.risk_level,
                            "created_at": saved_sub.created_at.isoformat() if saved_sub.created_at else None,
                        }
                except Exception as exc:
                    logger.warning("废标自查补跑子项 %s 异常: %s", ct_val, exc)
                    await bg_db.rollback()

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
                    "check_results": latest_reports,
                    "manual_confirmed_ids": manual_confirmed_ids,
                },
            )
        )

        report_id: str | None = None
        if skill_result.success and isinstance(skill_result.data, dict):
            saved = await save_check_report(bg_db, project_id_arg, CheckType.SELFCHECK, skill_result.data)
            report_id = str(saved.id)
        await bg_db.commit()

    task.progress_message = "废标自查补跑完成"
    return {
        "success": skill_result.success,
        "data": skill_result.data,
        "error": skill_result.error,
        "warnings": skill_result.warnings,
        "report_id": report_id,
        "check_type": "selfcheck",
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
) -> dict[str, Any]:
    """异步执行外部上传单项检查（含 riskScore / selfcheck 前置核心子集与其余 18 项）。"""
    label = _CHECK_KEY_LABELS.get(check_type, check_type)
    if task.cancel_event.is_set():
        return {"cancelled": True, "success": False, "source": "upload", "check_type": check_type}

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
            sub_res = await sub_skill.safe_execute(
                SkillContext(
                    project_id=project_id_arg or "",
                    db=None,
                    llm=gateway,
                    parameters=sub_params,
                )
            )
            if sub_res.success and isinstance(sub_res.data, dict):
                norm_key = normalize_check_type(sub_ct).value
                check_results[norm_key] = sub_res.data
                pending_sub_reports.append((sub_ct, sub_res.data))

        if task.cancel_event.is_set():
            return {"cancelled": True, "success": False, "source": "upload", "check_type": check_type}

        task.progress = 0.88
        task.progress_message = f"正在汇总生成【{label}】结果..."
        if check_type == "riskScore":
            from services.check.skills.risk_score_skill import RiskScoreSkill

            skill = RiskScoreSkill()
            params = {"check_results": check_results}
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
                    bg_db.add(
                        Document(
                            project_id=proj.id,
                            type=DocumentType.BID.value,
                            file_path=str(file_path),
                            original_name=bid_filename,
                            file_size=len(raw),
                            parsed_content=bid_text,
                        )
                    )
                for sub_ct, sub_data in pending_sub_reports:
                    if sub_ct in UPLOAD_CHECK_TYPE_MAP:
                        await save_check_report(bg_db, proj.id, sub_ct, sub_data)
                if skill_result.success and isinstance(skill_result.data, dict) and check_type in UPLOAD_CHECK_TYPE_MAP:
                    await save_check_report(bg_db, proj.id, check_type, skill_result.data)
                    await _advance_project_to_checking_if_ready(bg_db, proj)
                await bg_db.commit()

    task.progress_message = f"【{label}】审查完成"
    return {
        "success": skill_result.success,
        "data": skill_result.data,
        "error": skill_result.error,
        "warnings": skill_result.warnings,
        "source": "upload",
        "project_id": project_id_arg or None,
        "bid_filename": bid_filename,
        "tender_filename": tender_filename,
        "check_type": check_type,
    }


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
    project, tender_text, bid_text = await _get_tender_and_bid_text(project_id, db, current_user)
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
        )
        _record_task_owner(task.task_id, str(current_user.id))
        return {
            "task_id": task.task_id,
            "task_type": "single_check",
            "status": "pending",
            "already_running": False,
            "check_type": check_key,
        }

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
    skill_result = await skill.safe_execute(ctx)

    if skill_result.success and isinstance(skill_result.data, dict):
        await save_check_report(db, project.id, check_key, skill_result.data)
        if update_project_status:
            if await _advance_project_to_checking_if_ready(db, project):
                await db.flush()

    return {
        "success": skill_result.success,
        "data": skill_result.data,
        "error": skill_result.error,
        "warnings": skill_result.warnings,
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
) -> dict[str, Any]:
    """异步执行 15 项全面检查，单项完成后即刻短事务提交（释放 SQLite WAL 写锁），末段汇总自查/风评与预警。"""
    from core.llm_gateway.gateway import is_fatal_llm_error
    from services.check.skills.risk_score_skill import RiskScoreSkill
    from services.check.skills.selfcheck_list_skill import SelfcheckListSkill

    if project_id is None:
        project_id = task.project_id

    all_results: dict[str, dict[str, Any]] = {}
    in_memory_reports: dict[str, dict[str, Any]] = {}
    total = len(FULL_CHECK_TYPES)
    attempted_count = 0
    succeeded_count = 0
    first_error: str | None = None
    fatal_error: str | None = None

    async with async_session()() as bg_db:
        for idx, ct in enumerate(FULL_CHECK_TYPES, 1):
            if task.cancel_event.is_set():
                return {"cancelled": True, "data": all_results}
            task.progress = round((idx - 1) / (total + 2), 3)
            task.progress_message = f"正在执行 ({idx}/{total})：{_CHECK_KEY_LABELS.get(ct, ct)}"

            try:
                skill = instantiate_check_skill(ct)
                if skill is None:
                    continue
                if not tender_text.strip() and ct not in ("consistency", "duplicate", "aiTextCheck"):
                    all_results[ct] = {
                        "success": False,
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
                all_results[ct] = {
                    "success": result.success,
                    "data": result.data,
                    "error": result.error,
                }
                if result.success and isinstance(result.data, dict):
                    succeeded_count += 1
                    norm_key = normalize_check_type(ct).value
                    if project_id:
                        saved = await save_check_report(bg_db, project_id, ct, result.data)
                        # 单项落库后立即 commit，避免 WAL 写锁跨越后续 LLM 长调用
                        await bg_db.commit()
                        in_memory_reports[norm_key] = {
                            "id": str(saved.id),
                            "results": result.data,
                            "risk_level": saved.risk_level,
                            "created_at": saved.created_at.isoformat() if saved.created_at else None,
                        }
                    else:
                        in_memory_reports[norm_key] = result.data
                elif not result.success:
                    err_str = str(result.error or "检查子项执行失败")
                    if first_error is None:
                        first_error = err_str
                    if is_fatal_llm_error(err_str):
                        fatal_error = err_str
                        logger.warning("全面检查触发致命模型配置/鉴权错误，提前终止剩余子项: %s", err_str)
                        break
            except Exception as exc:
                logger.warning("全面检查子项 %s 异常: %s", ct, exc)
                await bg_db.rollback()
                err_str = str(exc)
                all_results[ct] = {"success": False, "data": None, "error": err_str}
                if first_error is None:
                    first_error = err_str
                if is_fatal_llm_error(exc):
                    fatal_error = err_str
                    logger.warning("全面检查子项 %s 触发致命模型错误，提前终止剩余子项: %s", ct, err_str)
                    break

        if attempted_count > 0 and succeeded_count == 0:
            err_msg = fatal_error or first_error or "全面检查全部子项执行失败，请检查模型配置后重试"
            task.progress = 1.0
            task.progress_message = f"全面检查失败：{err_msg}"
            fail_payload: dict[str, Any] = {
                "success": False,
                "error": err_msg,
                "data": all_results,
                "has_critical": False,
                "selfcheck": {},
                "risk_score": {},
                "report_id": None,
            }
            if source == "upload":
                fail_payload.update({
                    "source": "upload",
                    "project_id": project_id or None,
                    "bid_filename": bid_filename,
                    "tender_filename": tender_filename,
                })
            return fail_payload

        # 聚合最新报告执行自查清单与风险评分（纯内存确定性计算，不占写锁）
        task.progress = round(total / (total + 2), 3)
        task.progress_message = "正在生成废标自查清单..."

        if project_id:
            latest_reports = await load_latest_reports(bg_db, project_id)
            latest_reports.update(in_memory_reports)
        else:
            latest_reports = in_memory_reports

        selfcheck_skill = SelfcheckListSkill()
        sc_res = await selfcheck_skill.safe_execute(
            SkillContext(
                project_id=project_id or "",
                db=bg_db,
                llm=gateway,
                parameters={
                    "check_results": latest_reports,
                    "manual_confirmed_ids": manual_confirmed_ids,
                },
            )
        )
        selfcheck_data = sc_res.data if sc_res.success and isinstance(sc_res.data, dict) else {}

        task.progress = round((total + 1) / (total + 2), 3)
        task.progress_message = "正在计算 5 维综合风险评分..."

        risk_skill = RiskScoreSkill()
        rs_res = await risk_skill.safe_execute(
            SkillContext(
                project_id=project_id or "",
                db=bg_db,
                llm=gateway,
                parameters={"check_results": latest_reports},
            )
        )
        risk_score_data = rs_res.data if rs_res.success and isinstance(rs_res.data, dict) else {}

        has_critical = (
            any(
                isinstance(r.get("data"), dict)
                and (
                    r["data"].get("has_critical_issues")
                    or r["data"].get("risk_level") == "high"
                    or r["data"].get("disqualification_risk")
                )
                for r in all_results.values()
                if r.get("success")
            )
            or bool(risk_score_data.get("veto"))
            or risk_score_data.get("risk_level") == "high"
        )

        summary_report_id: str | None = None
        if project_id:
            if selfcheck_data:
                saved_sc = await save_check_report(bg_db, project_id, CheckType.SELFCHECK, selfcheck_data)
                summary_report_id = str(saved_sc.id)
            if risk_score_data:
                saved_rs = await save_check_report(bg_db, project_id, CheckType.RISK_SCORE, risk_score_data)
                summary_report_id = str(saved_rs.id)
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

    task.progress_message = "全面检查完成"
    payload: dict[str, Any] = {
        "success": True,
        "data": all_results,
        "has_critical": has_critical,
        "selfcheck": selfcheck_data,
        "risk_score": risk_score_data,
        "report_id": summary_report_id,
    }
    if source == "upload":
        payload.update({
            "source": "upload",
            "project_id": project_id or None,
            "bid_filename": bid_filename,
            "tender_filename": tender_filename,
        })
    return payload


# ── 静态路由（置于 /{project_id} 之前）────────────────────────────────────────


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
    """废标自查清单（C3.2）：默认读最新历史报告不重跑 LLM，支持人工确认项持久化与可选补跑缺失项（支持 async_mode）。"""
    project = await load_project_with_access(db, project_id, current_user)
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

    latest_reports = await load_latest_reports(db, project.id)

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
            }

        missing_types = [t for t in REQUIRED_AUTO_CHECK_TYPES if t not in latest_reports]
        tender_text = ""
        bid_text = ""
        gateway = None
        if missing_types:
            _, tender_text, bid_text = await _get_tender_and_bid_text(project_id, db, current_user)
            if bid_text and bid_text.strip():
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
        )
        _record_task_owner(task.task_id, str(current_user.id))
        return {
            "task_id": task.task_id,
            "task_type": "selfcheck_rerun",
            "status": "pending",
            "already_running": False,
            "check_type": "selfcheck",
        }

    # 先跑完全部缺失项 LLM（不提前 flush 占写锁），再集中落库
    pending_new_reports: list[tuple[str, dict[str, Any]]] = []
    if rerun_missing:
        missing_types = [t for t in REQUIRED_AUTO_CHECK_TYPES if t not in latest_reports]
        if missing_types:
            _, tender_text, bid_text = await _get_tender_and_bid_text(project_id, db, current_user)
            if bid_text and bid_text.strip():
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
                    res = await skill.safe_execute(
                        SkillContext(project_id=project_id, db=db, llm=gateway, parameters=params)
                    )
                    if res.success and isinstance(res.data, dict):
                        pending_new_reports.append((ct_val, res.data))
                        latest_reports[ct_val] = res.data

    # 集中写库：先落新补跑报告与人工确认项，再计算自查清单并落 SELFCHECK 报告
    if update_manual_config:
        cfg["selfcheck_manual_confirmed"] = manual_confirmed_ids
        project.config = cfg
        flag_modified(project, "config")

    if pending_new_reports:
        for ct_val, data in pending_new_reports:
            saved = await save_check_report(db, project.id, ct_val, data)
            latest_reports[ct_val] = {
                "id": str(saved.id),
                "results": data,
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
            "check_results": latest_reports,
            "manual_confirmed_ids": manual_confirmed_ids,
        },
    )
    skill_result = await skill.safe_execute(ctx)

    if skill_result.success and isinstance(skill_result.data, dict):
        await save_check_report(db, project.id, CheckType.SELFCHECK, skill_result.data)
    elif update_manual_config:
        await db.flush()

    return {
        "success": skill_result.success,
        "data": skill_result.data,
        "error": skill_result.error,
        "warnings": skill_result.warnings,
    }


@router.post("/{project_id}/full-check")
async def full_check(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """全面检查（C3.1）：改为 TaskManager 异步后台任务，15 项检查按 C1 使用 check Agent 配置，支持同项目幂等复用。"""
    project, tender_text, bid_text = await _get_tender_and_bid_text(project_id, db, current_user)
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
    )
    _record_task_owner(task.task_id, str(current_user.id))

    return {
        "task_id": task.task_id,
        "status": "pending",
        "already_running": False,
    }


def _serialize_report_summary(report: CheckReport) -> Any:
    """序列化检查报告 summary，对历史 selfcheck 记录动态回填投递门禁字段。"""
    report_type = report.type.value if isinstance(report.type, CheckType) else str(report.type)
    summary = dict(report.summary) if isinstance(report.summary, dict) else report.summary
    if report_type == CheckType.SELFCHECK.value and isinstance(report.results, dict):
        if not isinstance(summary, dict):
            summary = {}
        if "can_submit" not in summary:
            derived = _derive_summary(report.results)
            if derived:
                merged = dict(derived)
                merged.update(summary)
                summary = merged
            else:
                failed = int(report.results.get("failed_items", summary.get("failed", 0)) or 0)
                pending = int(report.results.get("pending_items", summary.get("pending", 0)) or 0)
                summary["can_submit"] = (
                    report.results["can_submit"]
                    if isinstance(report.results.get("can_submit"), bool)
                    else (failed == 0 and pending == 0)
                )
                summary.setdefault("blocking_reasons", list(report.results.get("blocking_reasons") or []))
                summary.setdefault(
                    "manual_confirm_required",
                    list(report.results.get("manual_confirm_required") or []),
                )
                if "all_passed" not in summary and isinstance(report.results.get("all_passed"), bool):
                    summary["all_passed"] = report.results["all_passed"]
    return summary


def _serialize_report_detail(report: CheckReport) -> dict[str, Any]:
    """序列化单份检查报告的完整详情（含完整 results JSON 正文与前端路由键）。"""
    report_type = report.type.value if isinstance(report.type, CheckType) else str(report.type)
    results_payload = report.results if isinstance(report.results, dict) else {}
    if report_type == CheckType.SELFCHECK.value:
        route_key = "selfcheck"
    elif report_type == CheckType.RISK_SCORE.value:
        route_key = "riskScore"
    else:
        route_key = CHECK_TYPE_TO_ROUTE_KEY.get(report_type, report_type)
    return {
        "id": str(report.id),
        "project_id": str(report.project_id),
        "type": report_type,
        "route_key": route_key,
        "risk_level": report.risk_level,
        "summary": _serialize_report_summary(report),
        "results": results_payload,
        "created_at": report.created_at.isoformat() if report.created_at else None,
    }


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

    resp: dict[str, Any] = {
        "reports": [
            {
                "id": str(r.id),
                "type": r.type.value if isinstance(r.type, CheckType) else r.type,
                "risk_level": r.risk_level,
                "summary": _serialize_report_summary(r),
                "created_at": r.created_at.isoformat() if r.created_at else None,
            }
            for r in reports
        ]
    }
    if include_latest_detail:
        latest_detail = _serialize_report_detail(reports[0]) if reports else None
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

    return {
        "document_id": str(doc.id),
        "file_name": file.filename,
        "file_size": len(raw),
        "text_length": len(bid_text),
    }


@router.delete("/{project_id}/bid-documents")
async def clear_bid_documents(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """清理项目下外部上传的投标成稿（type='bid'）及对应磁盘文件，恢复检查站内生成章节。"""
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
    return {"success": True, "deleted": deleted}


@router.post("/upload-check")
async def upload_and_check(
    bid_file: UploadFile = File(..., description="投标文件(.docx/.doc/.wps/.pdf/.txt/.md)"),
    tender_file: UploadFile | None = File(None, description="招标文件(可选，.docx/.doc/.wps/.pdf/.txt/.md)"),
    check_type: str = Form("fullCheck", description="检查类型: fullCheck/compliance/disqualification/..."),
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

    def _stage_bid_document() -> None:
        if linked_project and pending_bid_doc_meta is not None:
            file_path, raw = pending_bid_doc_meta
            file_path.parent.mkdir(parents=True, exist_ok=True)
            file_path.write_bytes(raw)
            db.add(Document(
                project_id=linked_project.id,
                type=DocumentType.BID.value,
                file_path=str(file_path),
                original_name=bid_file.filename,
                file_size=len(raw),
                parsed_content=bid_text,
            ))

    async def _persist_report(ct: str, check_data: dict[str, Any]):
        if not linked_project or not isinstance(check_data, dict):
            return
        if ct not in UPLOAD_CHECK_TYPE_MAP:
            return
        await save_check_report(db, linked_project.id, ct, check_data)
        await _advance_project_to_checking_if_ready(db, linked_project)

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
            return {
                "task_id": running.task_id,
                "status": running.status.value,
                "already_running": True,
                "source": "upload",
                "project_id": str(linked_project.id) if linked_project else None,
                "bid_filename": running_meta.get("bid_filename") or bid_file.filename,
                "tender_filename": running_meta.get("tender_filename")
                or (tender_file.filename if tender_file else None),
            }

        if linked_project and pending_bid_doc_meta is not None:
            _stage_bid_document()
            await db.commit()

        task_type_name = "full_check" if linked_project else "upload_full_check"
        task_meta = {
            "mode": "project" if linked_project else "upload",
            "check_type": "fullCheck",
            "bid_filename": bid_file.filename,
            "tender_filename": tender_file.filename if tender_file else None,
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
        }

    # 1.5) 其余检查项开启 async_mode=True 时，走 TaskManager 异步执行并分阶段回写进度
    if async_mode and check_type != "fullCheck":
        if check_type not in ("riskScore", "selfcheck"):
            if instantiate_check_skill(check_type) is None:
                raise HTTPException(status_code=400, detail=f"不支持的检查类型: {check_type}")
            if check_type not in ("consistency", "duplicate", "aiTextCheck") and not tender_text.strip():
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
            }

        label = _CHECK_KEY_LABELS.get(check_type, check_type)
        task_meta = {
            "mode": "upload",
            "check_type": check_type,
            "label": label,
            "bid_filename": bid_file.filename,
            "tender_filename": tender_file.filename if tender_file else None,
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
            sub_res = await sub_skill.safe_execute(
                SkillContext(
                    project_id=project_id or "",
                    db=db,
                    llm=gateway,
                    parameters=sub_params,
                )
            )
            if sub_res.success and isinstance(sub_res.data, dict):
                norm_key = normalize_check_type(sub_ct).value
                check_results[norm_key] = sub_res.data
                pending_sub_reports.append((sub_ct, sub_res.data))

        if check_type == "riskScore":
            from services.check.skills.risk_score_skill import RiskScoreSkill

            skill = RiskScoreSkill()
            params = {"check_results": check_results}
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
        _stage_bid_document()
        for sub_ct, sub_data in pending_sub_reports:
            await _persist_report(sub_ct, sub_data)
        if skill_result.success and isinstance(skill_result.data, dict):
            await _persist_report(check_type, skill_result.data)
        elif linked_project and pending_bid_doc_meta is not None:
            await db.flush()

        return {
            "success": skill_result.success,
            "data": skill_result.data,
            "error": skill_result.error,
            "warnings": skill_result.warnings,
            "source": "upload",
            "project_id": project_id or None,
            "bid_filename": bid_file.filename,
            "tender_filename": tender_file.filename if tender_file else None,
        }

    # 3) 其余单项上传检查：先调 LLM，结束后再集中写库
    skill = instantiate_check_skill(check_type)
    if skill is None:
        raise HTTPException(status_code=400, detail=f"不支持的检查类型: {check_type}")

    if check_type not in ("consistency", "duplicate", "aiTextCheck") and not tender_text.strip():
        raise HTTPException(status_code=400, detail="该项检查需要提供招标文件（或关联已有招标文件的项目）")

    gateway = await get_agent_llm("check", db, fallback_gateway=get_llm_gateway())
    params = build_skill_params(check_type, tender_text, bid_text, analysis_ctx)
    ctx = SkillContext(project_id=project_id or "", db=db, llm=gateway, parameters=params)
    skill_result = await skill.safe_execute(ctx)

    _stage_bid_document()
    if skill_result.success and isinstance(skill_result.data, dict):
        await _persist_report(check_type, skill_result.data)
    elif linked_project and pending_bid_doc_meta is not None:
        await db.flush()

    return {
        "success": skill_result.success,
        "data": skill_result.data,
        "error": skill_result.error,
        "warnings": skill_result.warnings,
        "source": "upload",
        "project_id": project_id or None,
        "bid_filename": bid_file.filename,
        "tender_filename": tender_file.filename if tender_file else None,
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

    skill = CheckReportExportSkill()
    ctx = SkillContext(
        project_id=project_id,
        db=db,
        llm=None,
        parameters={
            "report_data": report.results or {},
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
    """综合风险评分（C3.3）：按 created_at 严格取每类最新报告并计算 5 维动态风险分（支持 async_mode）。"""
    project = await load_project_with_access(db, project_id, current_user)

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
            }
        task = await tm.submit(
            "single_check",
            _run_risk_score_background,
            pass_task=True,
            owner_id=str(current_user.id),
            project_id=str(project.id),
            meta={"mode": "project", "check_type": "riskScore", "label": "综合风险评分"},
            project_id_arg=str(project.id),
        )
        _record_task_owner(task.task_id, str(current_user.id))
        return {
            "task_id": task.task_id,
            "task_type": "single_check",
            "status": "pending",
            "already_running": False,
            "check_type": "riskScore",
        }

    latest_reports = await load_latest_reports(db, project.id)

    from services.check.skills.risk_score_skill import RiskScoreSkill

    skill = RiskScoreSkill()
    ctx = SkillContext(
        project_id=project_id,
        db=db,
        llm=None,
        parameters={"check_results": latest_reports},
    )
    skill_result = await skill.safe_execute(ctx)

    if skill_result.success and isinstance(skill_result.data, dict):
        await save_check_report(db, project.id, CheckType.RISK_SCORE, skill_result.data)

    return {
        "success": skill_result.success,
        "data": skill_result.data,
        "error": skill_result.error,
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
