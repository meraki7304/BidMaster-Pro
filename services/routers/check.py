from __future__ import annotations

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
from core.task_manager import AsyncTask, TaskManager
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
    load_latest_reports,
    normalize_check_type,
    save_check_report,
)
from services.check.skills._passage_matcher import extract_analysis_context
from services.check.skills.selfcheck_list_skill import REQUIRED_AUTO_CHECK_TYPES
from services.database import async_session, get_db
from services.llm_factory import get_agent_llm, get_llm_gateway
from services.middleware.rbac_middleware import get_current_user, load_project_with_access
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

# 记录每个 full_check 异步任务的发起人，用于 GET /task/{task_id} 归属校验
_TASK_OWNERS: dict[str, str] = {}


def _record_task_owner(task_id: str, user_id: str) -> None:
    tm = TaskManager.instance()
    # 清理已被 TaskManager 回收的过期任务键
    stale = [tid for tid in _TASK_OWNERS if tm.get_task(tid) is None]
    for tid in stale:
        _TASK_OWNERS.pop(tid, None)
    _TASK_OWNERS[task_id] = str(user_id)


def _is_admin_user(user: User) -> bool:
    role = getattr(user, "role", "")
    role_val = role.value if isinstance(role, UserRole) else str(role or "")
    return role_val.strip().lower() == UserRole.ADMIN.value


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
BID_ALLOWED_EXTENSIONS = {".pdf", ".docx", ".doc", ".txt", ".md"}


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
    bid_text = bid_doc.parsed_content if bid_doc and bid_doc.parsed_content else ""

    if not bid_text:
        chapter_result = await db.execute(
            select(Chapter)
            .where(Chapter.project_id == project.id)
            .order_by(Chapter.sort_order.asc())
        )
        chapters = chapter_result.scalars().all()
        if chapters:
            bid_text = "\n\n".join(
                f"## {ch.title}\n{ch.content or ''}" for ch in chapters if ch.content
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
) -> dict[str, Any]:
    project, tender_text, bid_text = await _get_tender_and_bid_text(project_id, db, current_user)
    _require_texts(tender_text, bid_text, require_tender=require_tender, require_bid=require_bid)

    gateway = await get_agent_llm("check", db, fallback_gateway=get_llm_gateway())
    analysis_ctx = await _load_analysis_context(db, project.id)
    skill = instantiate_check_skill(check_key)
    if skill is None:
        raise HTTPException(status_code=400, detail=f"不支持的检查类型: {check_key}")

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
            project.status = ProjectStatus.CHECKING.value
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
    project_id: str | None,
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
    from services.check.skills.risk_score_skill import RiskScoreSkill
    from services.check.skills.selfcheck_list_skill import SelfcheckListSkill

    all_results: dict[str, dict[str, Any]] = {}
    in_memory_reports: dict[str, dict[str, Any]] = {}
    total = len(FULL_CHECK_TYPES)

    async with async_session()() as bg_db:
        for idx, ct in enumerate(FULL_CHECK_TYPES, 1):
            if task.cancel_event.is_set():
                return {"cancelled": True, "data": all_results}
            task.progress = round((idx - 1) / (total + 2), 3)
            task.progress_message = f"正在执行 ({idx}/{total}): {ct}"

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
            except Exception as exc:
                logger.warning("全面检查子项 %s 异常: %s", ct, exc)
                await bg_db.rollback()
                all_results[ct] = {"success": False, "data": None, "error": str(exc)}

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

        if project_id:
            if selfcheck_data:
                await save_check_report(bg_db, project_id, CheckType.SELFCHECK, selfcheck_data)
            if risk_score_data:
                await save_check_report(bg_db, project_id, CheckType.RISK_SCORE, risk_score_data)

            proj = (
                await bg_db.execute(select(Project).where(Project.id == project_id))
            ).scalar_one_or_none()
            if proj:
                proj.status = ProjectStatus.CHECKING.value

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
    current_user: User = Depends(get_current_user),
):
    """查询异步全面检查任务进度与最终结果（C3.1，限定 full_check 类型并做用户归属校验）。"""
    task = TaskManager.instance().get_task(task_id)
    if not task or task.task_type != "full_check":
        raise HTTPException(status_code=404, detail="检查任务不存在或已过期")

    owner_id = _TASK_OWNERS.get(task_id)
    if not _is_admin_user(current_user) and owner_id != str(current_user.id):
        raise HTTPException(status_code=403, detail="无权查看他人的检查任务")

    return task.to_dict()


# ── 项目级检查端点 ───────────────────────────────────────────────────────────


@router.post("/{project_id}/compliance")
async def check_compliance(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    return await _execute_and_persist_single_check(
        project_id=project_id,
        check_key="compliance",
        db=db,
        current_user=current_user,
        update_project_status=True,
    )


@router.post("/{project_id}/disqualification")
async def check_disqualification(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    return await _execute_and_persist_single_check(
        project_id=project_id,
        check_key="disqualification",
        db=db,
        current_user=current_user,
    )


@router.post("/{project_id}/qualification")
async def check_qualification(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    return await _execute_and_persist_single_check(
        project_id=project_id,
        check_key="qualification",
        db=db,
        current_user=current_user,
    )


@router.post("/{project_id}/pricing")
async def check_pricing(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    return await _execute_and_persist_single_check(
        project_id=project_id,
        check_key="pricing",
        db=db,
        current_user=current_user,
    )


@router.post("/{project_id}/fit-score")
async def check_fit_score(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    return await _execute_and_persist_single_check(
        project_id=project_id,
        check_key="fitScore",
        db=db,
        current_user=current_user,
    )


@router.post("/{project_id}/selfcheck")
async def run_selfcheck(
    project_id: str,
    body: SelfcheckRequest | None = Body(default=None),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """废标自查清单（C3.2）：默认读最新历史报告不重跑 LLM，支持人工确认项持久化与可选补跑缺失项。"""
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
    """全面检查（C3.1）：改为 TaskManager 异步后台任务，15 项检查按 C1 使用 check Agent 配置。"""
    project, tender_text, bid_text = await _get_tender_and_bid_text(project_id, db, current_user)
    _require_texts(tender_text, bid_text, require_tender=True, require_bid=True)

    # 按 C1 契约：check.py 的 15 项全面检查使用 "check" Agent 配置（停用时直接抛 409）
    gateway = await get_agent_llm("check", db, fallback_gateway=get_llm_gateway())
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
        project_id=str(project.id),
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
    }


@router.get("/{project_id}/reports")
async def list_check_reports(
    project_id: str,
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

    return {
        "reports": [
            {
                "id": str(r.id),
                "type": r.type.value if isinstance(r.type, CheckType) else r.type,
                "risk_level": r.risk_level,
                "summary": r.summary,
                "created_at": r.created_at.isoformat() if r.created_at else None,
            }
            for r in reports
        ]
    }


@router.post("/{project_id}/deposit")
async def check_deposit(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    return await _execute_and_persist_single_check(
        project_id=project_id,
        check_key="deposit",
        db=db,
        current_user=current_user,
    )


async def _parse_uploaded_file(file: UploadFile) -> str:
    suffix = os.path.splitext(file.filename or "")[1].lower()
    content_bytes = await file.read()

    if suffix == ".txt" or suffix == ".md":
        return content_bytes.decode("utf-8", errors="replace")

    if suffix == ".docx":
        tmp_path = ""
        try:
            with tempfile.NamedTemporaryFile(suffix=".docx", delete=False) as tmp:
                tmp.write(content_bytes)
                tmp_path = tmp.name

            from docx import Document as DocxDocument

            doc = DocxDocument(tmp_path)
            paragraphs = []
            for para in doc.paragraphs:
                text = para.text.strip()
                if text:
                    style_name = (para.style.name or "").lower() if para.style else ""
                    if "heading" in style_name or "标题" in style_name:
                        level = "1"
                        for ch in style_name:
                            if ch.isdigit():
                                level = ch
                                break
                        paragraphs.append(f"{'#' * int(level)} {text}")
                    else:
                        paragraphs.append(text)

            for table in doc.tables:
                for row in table.rows:
                    cells = [cell.text.strip() for cell in row.cells]
                    if any(cells):
                        paragraphs.append(" | ".join(cells))

            return "\n\n".join(paragraphs)
        except Exception as e:
            raise HTTPException(
                status_code=400,
                detail=f"Word 文件解析失败: {e}（.doc 老格式请先另存为 .docx）",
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

            try:
                import pdfplumber

                texts = []
                with pdfplumber.open(tmp_path) as pdf:
                    for page in pdf.pages:
                        page_text = page.extract_text()
                        if page_text:
                            texts.append(page_text)
                if not texts:
                    raise HTTPException(
                        status_code=400,
                        detail="PDF 未提取到文本，疑似扫描件/图片版，请转换为文字版后重试",
                    )
                return "\n\n".join(texts)
            except ImportError:
                pass

            try:
                import pymupdf

                doc = pymupdf.open(tmp_path)
                texts = [page.get_text() for page in doc]
                doc.close()
                if not any(t.strip() for t in texts):
                    raise HTTPException(
                        status_code=400,
                        detail="PDF 未提取到文本，疑似扫描件/图片版，请转换为文字版后重试",
                    )
                return "\n\n".join(texts)
            except ImportError:
                pass

            raise HTTPException(
                status_code=400,
                detail="PDF 解析失败：服务端未安装 pdfplumber/PyMuPDF",
            )
        finally:
            if tmp_path and os.path.exists(tmp_path):
                os.unlink(tmp_path)

    raise HTTPException(
        status_code=400,
        detail=f"暂不支持该格式的文本解析: {suffix}（.doc 老格式请先在 Word 中另存为 .docx）",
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
    file: UploadFile = File(..., description="投标文件(.docx/.pdf/.txt)"),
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


@router.post("/upload-check")
async def upload_and_check(
    bid_file: UploadFile = File(..., description="投标文件(.docx/.pdf/.txt)"),
    tender_file: UploadFile | None = File(None, description="招标文件(可选，.docx/.pdf/.txt)"),
    check_type: str = Form("fullCheck", description="检查类型: fullCheck/compliance/disqualification/..."),
    project_id: str = Form("", description="项目ID(可选)：提供时投标文件入库、检查报告落库"),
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
        upload_dir.mkdir(parents=True, exist_ok=True)
        file_path = upload_dir / f"{uuid.uuid4().hex[:8]}_{_clean_filename(bid_file.filename or 'bid_file')}"
        file_path.write_bytes(raw)
        pending_bid_doc_meta = (file_path, raw)

    def _stage_bid_document() -> None:
        if linked_project and pending_bid_doc_meta is not None:
            file_path, raw = pending_bid_doc_meta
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
        linked_project.status = ProjectStatus.CHECKING.value

    # 1) fullCheck -> 异步 TaskManager 后台任务（按 C1 使用 check Agent 配置）
    if check_type == "fullCheck":
        gateway = await get_agent_llm("check", db, fallback_gateway=get_llm_gateway())
        if linked_project and pending_bid_doc_meta is not None:
            _stage_bid_document()
            await db.commit()
        task = await TaskManager.instance().submit(
            "full_check",
            _run_full_check_background,
            pass_task=True,
            project_id=str(linked_project.id) if linked_project else None,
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
            "source": "upload",
            "project_id": project_id or None,
            "bid_filename": bid_file.filename,
            "tender_filename": tender_file.filename if tender_file else None,
        }

    # 2) riskScore / selfcheck：先跑完全部 LLM 子集，再集中写库（避免长事务占写锁）
    if check_type in ("riskScore", "selfcheck"):
        check_results: dict[str, Any] = {}
        if linked_project:
            existing = await load_latest_reports(db, linked_project.id)
            check_results = {
                k: v for k, v in existing.items()
                if k not in (CheckType.RISK_SCORE.value, CheckType.SELFCHECK.value)
            }

        pending_sub_reports: list[tuple[str, dict[str, Any]]] = []
        if not check_results:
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
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    return await _execute_and_persist_single_check(
        project_id=project_id,
        check_key="signature",
        db=db,
        current_user=current_user,
    )


@router.post("/{project_id}/validity")
async def check_validity(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    return await _execute_and_persist_single_check(
        project_id=project_id,
        check_key="validity",
        db=db,
        current_user=current_user,
    )


@router.post("/{project_id}/consistency")
async def check_consistency(
    project_id: str,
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
    )


@router.post("/{project_id}/duplicate")
async def check_duplicate(
    project_id: str,
    enable_whitelist: bool = Query(True, description="是否默认启用三层白名单误报过滤"),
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
    )


@router.post("/{project_id}/mandatory-req")
async def check_mandatory_req(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    return await _execute_and_persist_single_check(
        project_id=project_id,
        check_key="mandatoryReq",
        db=db,
        current_user=current_user,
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
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    return await _execute_and_persist_single_check(
        project_id=project_id,
        check_key="docIntegrity",
        db=db,
        current_user=current_user,
    )


@router.post("/{project_id}/ai-text-check")
async def check_ai_text(
    project_id: str,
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
    )


@router.post("/{project_id}/risk-score")
async def check_risk_score(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """综合风险评分（C3.3）：按 created_at 严格取每类最新报告并计算 5 维动态风险分。"""
    project = await load_project_with_access(db, project_id, current_user)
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
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    return await _execute_and_persist_single_check(
        project_id=project_id,
        check_key="crossCheck",
        db=db,
        current_user=current_user,
    )


@router.post("/{project_id}/sample-report")
async def check_sample_report(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    return await _execute_and_persist_single_check(
        project_id=project_id,
        check_key="sampleReport",
        db=db,
        current_user=current_user,
    )


@router.post("/{project_id}/joint-bid")
async def check_joint_bid(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    return await _execute_and_persist_single_check(
        project_id=project_id,
        check_key="jointBid",
        db=db,
        current_user=current_user,
    )


@router.post("/{project_id}/ebid-submit")
async def check_ebid_submit(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    return await _execute_and_persist_single_check(
        project_id=project_id,
        check_key="ebidSubmit",
        db=db,
        current_user=current_user,
    )


@router.post("/{project_id}/pricing-logic")
async def check_pricing_logic(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    return await _execute_and_persist_single_check(
        project_id=project_id,
        check_key="pricingLogic",
        db=db,
        current_user=current_user,
    )
