"""管理中心 — 全部项目透视与轻量治理（招标摘要、合规风险、章节进度、成本归因、变更负责人/归档/删除）。"""
from __future__ import annotations

from datetime import date, datetime, timedelta
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field
from sqlalchemy import and_, asc, case, desc, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from services.audit import record_audit
from services.database import get_db
from services.middleware.rbac_middleware import require_permission
from services.models import (
    Analysis,
    AuditLog,
    Chapter,
    CheckReport,
    CheckType,
    Document,
    ModelPrice,
    Project,
    ProjectStatus,
    UsageLog,
    User,
)
from services.project_ops import (
    archive_project_state,
    build_projects_workflow,
    delete_project_cascade,
    empty_workflow,
    execute_pending_disk_cleanup,
    restore_project_state,
    status_str,
    summarize_tender,
)
from services.routers.admin._cost import (
    price_join_cond,
    round_cost,
    sum_cost_expr,
    sum_unpriced_tokens_expr,
)
from services.routers.admin.audit import serialize_audit_log
from services.usage_log_writer import get_usage_log_writer

router = APIRouter()

SCENE_LABELS: dict[str, str] = {
    "interpret": "招标解读",
    "generate": "投标生成",
    "check": "合规审查",
    "format": "Word 排版",
    "assistant": "AI 助手",
    "knowledge": "知识库",
    "company": "企业档案",
    "ai_image": "AI 配图",
    "agent": "智能体流水线",
    "news": "资讯中心",
    "news_monitor": "资讯自动监控",
    "settings_test": "模型测试",
    "mcp": "MCP 服务",
    "other": "其他调用",
}

_VALID_RISK_LEVELS = frozenset({"high", "medium", "low", "none"})


class TransferProjectRequest(BaseModel):
    new_owner_id: str = Field(..., min_length=1)
    reason: str = ""


def _escape_like(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _parse_date_start(raw: str, label: str) -> datetime | None:
    s = (raw or "").strip()
    if not s:
        return None
    try:
        return datetime.combine(date.fromisoformat(s), datetime.min.time())
    except ValueError:
        raise HTTPException(status_code=400, detail=f"无效的{label}格式: {raw}（需 YYYY-MM-DD）")


def _parse_date_end_exclusive(raw: str, label: str) -> datetime | None:
    s = (raw or "").strip()
    if not s:
        return None
    try:
        return datetime.combine(date.fromisoformat(s) + timedelta(days=1), datetime.min.time())
    except ValueError:
        raise HTTPException(status_code=400, detail=f"无效的{label}格式: {raw}（需 YYYY-MM-DD）")


async def _flush_usage_safe() -> None:
    try:
        await get_usage_log_writer().flush_now()
    except Exception:
        pass


def _build_latest_risk_check_subquery():
    """构造每个项目最新一条 CheckReport(type='risk_score') 的子查询（SQLite/PG 双兼容）。"""
    latest_ts = (
        select(
            CheckReport.project_id.label("project_id"),
            func.max(CheckReport.created_at).label("max_created_at"),
        )
        .where(CheckReport.type == CheckType.RISK_SCORE.value)
        .group_by(CheckReport.project_id)
        .subquery("latest_risk_ts")
    )
    latest_id = (
        select(
            CheckReport.project_id.label("project_id"),
            func.max(CheckReport.id).label("report_id"),
        )
        .join(
            latest_ts,
            and_(
                CheckReport.project_id == latest_ts.c.project_id,
                CheckReport.created_at == latest_ts.c.max_created_at,
            ),
        )
        .where(CheckReport.type == CheckType.RISK_SCORE.value)
        .group_by(CheckReport.project_id)
        .subquery("latest_risk_id")
    )
    return (
        select(
            CheckReport.project_id.label("project_id"),
            CheckReport.id.label("report_id"),
            CheckReport.risk_level.label("risk_level"),
            CheckReport.created_at.label("checked_at"),
        )
        .join(latest_id, CheckReport.id == latest_id.c.report_id)
        .subquery("latest_risk_ck")
    )


def _serialize_check_summary(report: CheckReport | None) -> dict[str, Any] | None:
    if report is None:
        return None
    res = report.results if isinstance(report.results, dict) else {}
    veto_reasons = res.get("veto_reasons")
    veto_list = [str(x) for x in veto_reasons if str(x).strip()] if isinstance(veto_reasons, list) else []
    raw_score = res.get("composite_score")
    composite_score = round(float(raw_score), 2) if isinstance(raw_score, (int, float)) else None
    return {
        "risk_level": str(res.get("risk_level") or report.risk_level or "low").strip().lower(),
        "composite_score": composite_score,
        "veto": bool(res.get("veto", False)),
        "veto_count": len(veto_list),
        "checked_at": report.created_at.isoformat() if report.created_at else None,
    }


def _serialize_check_detail(report: CheckReport | None) -> dict[str, Any] | None:
    if report is None:
        return None
    res = report.results if isinstance(report.results, dict) else {}
    veto_reasons = res.get("veto_reasons")
    veto_list = [str(x) for x in veto_reasons if str(x).strip()][:5] if isinstance(veto_reasons, list) else []
    raw_score = res.get("composite_score")
    composite_score = round(float(raw_score), 2) if isinstance(raw_score, (int, float)) else None
    coverage = res.get("coverage") if isinstance(res.get("coverage"), dict) else None
    return {
        "report_id": str(report.id),
        "risk_level": str(res.get("risk_level") or report.risk_level or "low").strip().lower(),
        "composite_score": composite_score,
        "veto": bool(res.get("veto", False)),
        "veto_reasons": veto_list,
        "coverage": coverage,
        "checked_at": report.created_at.isoformat() if report.created_at else None,
    }


@router.get("/projects")
async def list_admin_projects(
    q: str = Query("", description="按项目名或负责人搜索"),
    owner_id: str = Query("", description="按负责人 ID 筛选"),
    status: str = Query("", description="按项目阶段状态筛选"),
    risk_level: str = Query("", description="按合规风险等级筛选: high|medium|low|none"),
    created_from: str = Query("", description="创建起始日期 YYYY-MM-DD"),
    created_to: str = Query("", description="创建结束日期 YYYY-MM-DD"),
    updated_from: str = Query("", description="更新起始日期 YYYY-MM-DD"),
    updated_to: str = Query("", description="更新结束日期 YYYY-MM-DD"),
    sort: str = Query("updated_at", description="排序字段: updated_at|created_at|words|tokens|cost|name"),
    order: str = Query("desc", description="排序方向: asc|desc"),
    page: int = Query(1, ge=1, le=100_000),
    page_size: int = Query(20, ge=1, le=100),
    db: AsyncSession = Depends(get_db),
    _current_user: User = Depends(require_permission("admin.projects.read")),
):
    """全部项目透视列表（含招标摘要、合规风险、章节字数、Token 与参考费用）。"""
    await _flush_usage_safe()

    c_from = _parse_date_start(created_from, "创建起始日期")
    c_to = _parse_date_end_exclusive(created_to, "创建结束日期")
    u_from = _parse_date_start(updated_from, "更新起始日期")
    u_to = _parse_date_end_exclusive(updated_to, "更新结束日期")

    risk_filter = (risk_level or "").strip().lower()
    if risk_filter and risk_filter not in _VALID_RISK_LEVELS:
        raise HTTPException(
            status_code=400,
            detail=f"无效的风险等级筛选: {risk_level}（可选 high/medium/low/none）",
        )

    # 轻量章节聚合：仅按 word_count 与 status 统计，不扫描 Chapter.content 大文本
    ch_agg = (
        select(
            Chapter.project_id.label("project_id"),
            func.count(Chapter.id).label("chapters_total"),
            func.coalesce(
                func.sum(
                    case(
                        (
                            (func.coalesce(Chapter.word_count, 0) > 0)
                            & (func.coalesce(Chapter.status, "") != "partial"),
                            1,
                        ),
                        else_=0,
                    )
                ),
                0,
            ).label("chapters_generated"),
            func.coalesce(func.sum(func.coalesce(Chapter.word_count, 0)), 0).label("words_total"),
        )
        .group_by(Chapter.project_id)
        .subquery("ch_agg")
    )

    ul_agg = (
        select(
            UsageLog.project_id.label("project_id"),
            func.coalesce(func.sum(func.coalesce(UsageLog.total_tokens, 0)), 0).label("tokens_total"),
            func.coalesce(func.sum(func.coalesce(UsageLog.prompt_tokens, 0)), 0).label("prompt_tokens"),
            func.coalesce(func.sum(func.coalesce(UsageLog.completion_tokens, 0)), 0).label("completion_tokens"),
            func.coalesce(
                func.sum(case((UsageLog.capability == "llm", 1), else_=0)),
                0,
            ).label("llm_calls"),
            func.max(UsageLog.created_at).label("last_usage_at"),
            sum_cost_expr().label("cost"),
        )
        .select_from(UsageLog)
        .outerjoin(ModelPrice, price_join_cond())
        .where(UsageLog.project_id.isnot(None), UsageLog.project_id != "")
        .group_by(UsageLog.project_id)
        .subquery("ul_agg")
    )

    latest_ck = _build_latest_risk_check_subquery()

    conditions: list[Any] = []
    q_clean = (q or "").strip()
    if q_clean:
        pattern = f"%{_escape_like(q_clean)}%"
        conditions.append(
            or_(
                Project.name.ilike(pattern, escape="\\"),
                User.name.ilike(pattern, escape="\\"),
                User.email.ilike(pattern, escape="\\"),
            )
        )
    if (owner_id or "").strip():
        conditions.append(Project.user_id == owner_id.strip())
    if (status or "").strip():
        conditions.append(Project.status == status.strip())
    if risk_filter == "none":
        conditions.append(latest_ck.c.report_id.is_(None))
    elif risk_filter:
        conditions.append(func.lower(func.coalesce(latest_ck.c.risk_level, "")) == risk_filter)
    if c_from is not None:
        conditions.append(Project.created_at >= c_from)
    if c_to is not None:
        conditions.append(Project.created_at < c_to)
    if u_from is not None:
        conditions.append(Project.updated_at >= u_from)
    if u_to is not None:
        conditions.append(Project.updated_at < u_to)

    where_clause = and_(*conditions) if conditions else True

    words_col = func.coalesce(ch_agg.c.words_total, 0)
    tokens_col = func.coalesce(ul_agg.c.tokens_total, 0)
    prompt_col = func.coalesce(ul_agg.c.prompt_tokens, 0)
    completion_col = func.coalesce(ul_agg.c.completion_tokens, 0)
    chapters_total_col = func.coalesce(ch_agg.c.chapters_total, 0)
    chapters_gen_col = func.coalesce(ch_agg.c.chapters_generated, 0)
    llm_calls_col = func.coalesce(ul_agg.c.llm_calls, 0)
    cost_col = ul_agg.c.cost

    # 汇总统计（基于当前筛选条件）
    summary_rows = (
        await db.execute(
            select(
                Project.status,
                func.count(Project.id),
                func.coalesce(func.sum(words_col), 0),
                func.coalesce(func.sum(tokens_col), 0),
                func.sum(cost_col),
                func.coalesce(
                    func.sum(
                        case(
                            (func.lower(func.coalesce(latest_ck.c.risk_level, "")) == "high", 1),
                            else_=0,
                        )
                    ),
                    0,
                ),
            )
            .outerjoin(User, Project.user_id == User.id)
            .outerjoin(ch_agg, Project.id == ch_agg.c.project_id)
            .outerjoin(ul_agg, Project.id == ul_agg.c.project_id)
            .outerjoin(latest_ck, Project.id == latest_ck.c.project_id)
            .where(where_clause)
            .group_by(Project.status)
        )
    ).all()

    by_status: dict[str, int] = {}
    total = 0
    projects_in_progress = 0
    projects_completed = 0
    summary_words = 0
    summary_tokens = 0
    summary_cost_accum: float | None = None
    high_risk_count = 0

    for st_val, cnt, w_sum, t_sum, c_sum, hr_cnt in summary_rows:
        st_key = status_str(st_val) or ProjectStatus.CREATED.value
        c_int = int(cnt or 0)
        by_status[st_key] = by_status.get(st_key, 0) + c_int
        total += c_int
        if st_key == ProjectStatus.COMPLETED.value:
            projects_completed += c_int
        elif st_key != ProjectStatus.ARCHIVED.value:
            projects_in_progress += c_int
        summary_words += int(w_sum or 0)
        summary_tokens += int(t_sum or 0)
        if c_sum is not None:
            summary_cost_accum = (summary_cost_accum or 0.0) + float(c_sum)
        high_risk_count += int(hr_cnt or 0)

    sort_key = (sort or "updated_at").strip().lower()
    sort_col_map = {
        "updated_at": func.coalesce(Project.updated_at, Project.created_at),
        "created_at": Project.created_at,
        "words": words_col,
        "tokens": tokens_col,
        "cost": func.coalesce(cost_col, -1.0),
        "name": Project.name,
    }
    sort_expr = sort_col_map.get(sort_key, func.coalesce(Project.updated_at, Project.created_at))
    order_fn = asc if (order or "desc").strip().lower() == "asc" else desc

    stmt = (
        select(
            Project,
            User,
            chapters_total_col.label("chapters_total"),
            chapters_gen_col.label("chapters_generated"),
            words_col.label("words_total"),
            tokens_col.label("tokens_total"),
            prompt_col.label("prompt_tokens"),
            completion_col.label("completion_tokens"),
            llm_calls_col.label("llm_calls"),
            ul_agg.c.last_usage_at.label("last_usage_at"),
            cost_col.label("cost"),
            latest_ck.c.report_id.label("latest_report_id"),
        )
        .outerjoin(User, Project.user_id == User.id)
        .outerjoin(ch_agg, Project.id == ch_agg.c.project_id)
        .outerjoin(ul_agg, Project.id == ul_agg.c.project_id)
        .outerjoin(latest_ck, Project.id == latest_ck.c.project_id)
        .where(where_clause)
        .order_by(order_fn(sort_expr), desc(Project.created_at), desc(Project.id))
        .offset((page - 1) * page_size)
        .limit(page_size)
    )
    rows = (await db.execute(stmt)).all()
    page_project_ids = [str(row[0].id) for row in rows]
    workflow_map = await build_projects_workflow(db, page_project_ids)

    # 仅为当前页批量拉取 Analysis（招标摘要）与最新风险报告（合规风险详情）
    analysis_map: dict[str, Analysis] = {}
    report_map: dict[str, CheckReport] = {}
    if page_project_ids:
        a_rows = (
            await db.execute(select(Analysis).where(Analysis.project_id.in_(page_project_ids)))
        ).scalars().all()
        analysis_map = {str(a.project_id): a for a in a_rows}

        report_ids = [str(row.latest_report_id) for row in rows if row.latest_report_id]
        if report_ids:
            r_rows = (
                await db.execute(select(CheckReport).where(CheckReport.id.in_(report_ids)))
            ).scalars().all()
            report_map = {str(r.id): r for r in r_rows}

    today = date.today()
    items: list[dict[str, Any]] = []
    for (
        proj,
        owner,
        chapters_total,
        chapters_generated,
        words_total,
        tokens_total,
        prompt_tokens,
        completion_tokens,
        llm_calls,
        last_usage_at,
        cost_val,
        latest_report_id,
    ) in rows:
        pid = str(proj.id)
        tender = summarize_tender(analysis_map.get(pid), today=today, include_overview=False)
        check_info = _serialize_check_summary(
            report_map.get(str(latest_report_id)) if latest_report_id else None
        )
        items.append(
            {
                "id": pid,
                "name": proj.name or "",
                "status": status_str(proj.status),
                "owner": {
                    "id": str(proj.user_id) if proj.user_id else "",
                    "name": (owner.name if owner else "") or "",
                    "email": (owner.email if owner else "") or "",
                    "is_active": bool(owner.is_active) if owner is not None else False,
                },
                "created_at": proj.created_at.isoformat() if proj.created_at else None,
                "updated_at": proj.updated_at.isoformat() if proj.updated_at else None,
                "chapters_total": int(chapters_total or 0),
                "chapters_generated": int(chapters_generated or 0),
                "words_total": int(words_total or 0),
                "tokens_total": int(tokens_total or 0),
                "prompt_tokens": int(prompt_tokens or 0),
                "completion_tokens": int(completion_tokens or 0),
                "cost": round_cost(cost_val),
                "llm_calls": int(llm_calls or 0),
                "last_usage_at": last_usage_at.isoformat() if last_usage_at else None,
                "workflow": workflow_map.get(pid, empty_workflow()),
                "tender": tender,
                "check": check_info,
            }
        )

    return {
        "items": items,
        "total": total,
        "page": page,
        "page_size": page_size,
        "summary": {
            "projects_total": total,
            "projects_in_progress": projects_in_progress,
            "projects_completed": projects_completed,
            "by_status": by_status,
            "words_total": summary_words,
            "tokens_total": summary_tokens,
            "cost_total": round_cost(summary_cost_accum),
            "high_risk_count": high_risk_count,
        },
    }


@router.get("/projects/{project_id}")
async def get_admin_project_detail(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    _current_user: User = Depends(require_permission("admin.projects.read")),
):
    """获取项目透视详情：完整招标摘要、轻量章节清单（不含正文）、最新合规评估、按环节用量与参考费用、近期审计。"""
    await _flush_usage_safe()

    row = (
        await db.execute(
            select(Project, User)
            .outerjoin(User, Project.user_id == User.id)
            .where(Project.id == project_id)
        )
    ).first()
    if row is None:
        raise HTTPException(status_code=404, detail="项目不存在")
    project, owner = row
    pid = str(project.id)

    wf_map = await build_projects_workflow(db, [pid])
    wf = wf_map.get(pid, empty_workflow())

    analysis = (
        await db.execute(select(Analysis).where(Analysis.project_id == pid))
    ).scalar_one_or_none()
    tender = summarize_tender(analysis, today=date.today(), include_overview=True)

    latest_report = (
        await db.execute(
            select(CheckReport)
            .where(
                CheckReport.project_id == pid,
                CheckReport.type == CheckType.RISK_SCORE.value,
            )
            .order_by(CheckReport.created_at.desc(), CheckReport.id.desc())
            .limit(1)
        )
    ).scalar_one_or_none()
    latest_check = _serialize_check_detail(latest_report)

    docs = (
        await db.execute(
            select(
                Document.id,
                Document.type,
                Document.original_name,
                Document.file_size,
                Document.created_at,
            )
            .where(Document.project_id == pid)
            .order_by(Document.created_at.desc(), Document.id.desc())
        )
    ).all()

    # 仅选择轻量列，绝不加载 Chapter.content 大文本（在线预览由前端调 GET /api/generate/{pid}/content/{cid}）
    chapter_rows = (
        await db.execute(
            select(
                Chapter.id,
                Chapter.title,
                Chapter.status,
                Chapter.word_count,
                Chapter.sort_order,
                Chapter.updated_at,
            )
            .where(Chapter.project_id == pid)
            .order_by(Chapter.sort_order.asc(), Chapter.created_at.asc(), Chapter.id.asc())
        )
    ).all()

    words_total = sum(int(ch.word_count or 0) for ch in chapter_rows)
    generated_cnt = sum(
        1 for ch in chapter_rows if int(ch.word_count or 0) > 0 and (ch.status or "") != "partial"
    )
    partial_cnt = sum(
        1 for ch in chapter_rows if int(ch.word_count or 0) > 0 and (ch.status or "") == "partial"
    )
    pending_cnt = max(0, len(chapter_rows) - generated_cnt - partial_cnt)

    scene_rows = (
        await db.execute(
            select(
                UsageLog.scene,
                func.count(UsageLog.id),
                func.coalesce(func.sum(case((UsageLog.capability == "llm", 1), else_=0)), 0),
                func.coalesce(func.sum(UsageLog.prompt_tokens), 0),
                func.coalesce(func.sum(UsageLog.completion_tokens), 0),
                func.coalesce(func.sum(UsageLog.total_tokens), 0),
                func.coalesce(func.sum(UsageLog.images_count), 0),
                func.coalesce(func.sum(UsageLog.input_texts), 0),
                func.max(UsageLog.created_at),
                sum_cost_expr().label("cost"),
                sum_unpriced_tokens_expr().label("unpriced_tokens"),
            )
            .select_from(UsageLog)
            .outerjoin(ModelPrice, price_join_cond())
            .where(UsageLog.project_id == pid)
            .group_by(UsageLog.scene)
        )
    ).all()

    usage_by_scene: list[dict[str, Any]] = []
    tokens_total = 0
    prompt_total = 0
    completion_total = 0
    calls_total = 0
    llm_calls_total = 0
    images_total = 0
    embedding_texts_total = 0
    unpriced_tokens_total = 0
    cost_accum: float | None = None
    last_usage_at: datetime | None = None

    for sc, cnt, llm_cnt, pt, ct, tt, imgs, emb_txt, max_dt, cost_val, unpriced_t in scene_rows:
        sc_key = str(sc or "other")
        c_i = int(cnt or 0)
        lc_i = int(llm_cnt or 0)
        pt_i = int(pt or 0)
        ct_i = int(ct or 0)
        tt_i = int(tt or 0)
        im_i = int(imgs or 0)
        em_i = int(emb_txt or 0)
        up_i = int(unpriced_t or 0)
        tokens_total += tt_i
        prompt_total += pt_i
        completion_total += ct_i
        calls_total += c_i
        llm_calls_total += lc_i
        images_total += im_i
        embedding_texts_total += em_i
        unpriced_tokens_total += up_i
        if cost_val is not None:
            cost_accum = (cost_accum or 0.0) + float(cost_val)
        if max_dt is not None and (last_usage_at is None or max_dt > last_usage_at):
            last_usage_at = max_dt
        usage_by_scene.append(
            {
                "scene": sc_key,
                "label": SCENE_LABELS.get(sc_key, sc_key),
                "calls": c_i,
                "prompt_tokens": pt_i,
                "completion_tokens": ct_i,
                "tokens": tt_i,
                "total_tokens": tt_i,
                "images": im_i,
                "input_texts": em_i,
                "cost": round_cost(cost_val),
                "unpriced_tokens": up_i,
            }
        )
    usage_by_scene.sort(key=lambda x: (x["total_tokens"], x["calls"]), reverse=True)

    audits = (
        await db.execute(
            select(AuditLog)
            .where(AuditLog.target_type == "project", AuditLog.target_id == pid)
            .order_by(AuditLog.created_at.desc(), AuditLog.id.desc())
            .limit(20)
        )
    ).scalars().all()
    serialized_audits = [serialize_audit_log(a) for a in audits]

    project_cost = round_cost(cost_accum)
    return {
        "id": pid,
        "name": project.name or "",
        "status": status_str(project.status),
        "owner": {
            "id": str(project.user_id) if project.user_id else "",
            "name": (owner.name if owner else "") or "",
            "email": (owner.email if owner else "") or "",
            "is_active": bool(owner.is_active) if owner is not None else False,
        },
        "created_at": project.created_at.isoformat() if project.created_at else None,
        "updated_at": project.updated_at.isoformat() if project.updated_at else None,
        "workflow": wf,
        "tender": tender,
        "latest_check": latest_check,
        "chapters_total": len(chapter_rows),
        "chapters_generated": generated_cnt,
        "words_total": words_total,
        "tokens_total": tokens_total,
        "prompt_tokens": prompt_total,
        "completion_tokens": completion_total,
        "cost": project_cost,
        "unpriced_tokens": unpriced_tokens_total,
        "llm_calls": llm_calls_total,
        "documents": [
            {
                "id": str(d.id),
                "type": d.type.value if hasattr(d.type, "value") else str(d.type or ""),
                "doc_type": d.type.value if hasattr(d.type, "value") else str(d.type or ""),
                "name": d.original_name or "",
                "filename": d.original_name or "",
                "original_name": d.original_name or "",
                "file_size": int(d.file_size or 0),
                "size_bytes": int(d.file_size or 0),
                "created_at": d.created_at.isoformat() if d.created_at else None,
            }
            for d in docs
        ],
        "chapters_summary": {
            "total": len(chapter_rows),
            "generated": generated_cnt,
            "partial": partial_cnt,
            "pending": pending_cnt,
            "words_total": words_total,
        },
        "chapters": [
            {
                "id": str(ch.id),
                "title": ch.title or "",
                "status": ch.status or "pending",
                "word_count": int(ch.word_count or 0),
                "sort_order": int(ch.sort_order or 0),
                "updated_at": ch.updated_at.isoformat() if ch.updated_at else None,
            }
            for ch in chapter_rows
        ],
        "usage_summary": {
            "calls": calls_total,
            "prompt_tokens": prompt_total,
            "completion_tokens": completion_total,
            "tokens_total": tokens_total,
            "cost": project_cost,
            "images_generated": images_total,
            "embedding_texts": embedding_texts_total,
            "last_usage_at": last_usage_at.isoformat() if last_usage_at else None,
        },
        "usage_by_scene": usage_by_scene,
        "recent_audits": serialized_audits,
        "recent_events": serialized_audits,
    }


@router.post("/projects/{project_id}/transfer")
async def transfer_project(
    project_id: str,
    body: TransferProjectRequest,
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_permission("admin.projects.manage")),
):
    """变更单个项目的负责人。"""
    project = (await db.execute(select(Project).where(Project.id == project_id))).scalar_one_or_none()
    if project is None:
        raise HTTPException(status_code=404, detail="项目不存在")

    new_owner_id = body.new_owner_id.strip()
    to_user = (await db.execute(select(User).where(User.id == new_owner_id))).scalar_one_or_none()
    if to_user is None:
        raise HTTPException(status_code=404, detail="目标负责人不存在")
    if not bool(getattr(to_user, "is_active", True)):
        raise HTTPException(status_code=400, detail="目标负责人已停用，请选择启用的成员")
    if str(project.user_id) == str(to_user.id):
        raise HTTPException(status_code=400, detail="目标成员已是该项目的当前负责人")

    from_user = (
        await db.execute(select(User).where(User.id == project.user_id))
    ).scalar_one_or_none()

    old_owner_id = str(project.user_id)
    project.user_id = to_user.id
    project.updated_at = datetime.now()

    await record_audit(
        db,
        actor=current_user,
        request=request,
        category="project",
        action="project.transfer",
        target_type="project",
        target_id=str(project.id),
        target_name=project.name or "",
        result="success",
        detail={
            "from_user_id": old_owner_id,
            "from_user_name": (from_user.name if from_user else "") or "",
            "to_user_id": str(to_user.id),
            "to_user_name": to_user.name or "",
            "reason": (body.reason or "").strip()[:300],
        },
    )
    await db.flush()

    return {
        "project_id": str(project.id),
        "from_user": {
            "id": old_owner_id,
            "name": (from_user.name if from_user else "") or "",
            "email": (from_user.email if from_user else "") or "",
        },
        "to_user": {
            "id": str(to_user.id),
            "name": to_user.name or "",
            "email": to_user.email or "",
        },
    }


@router.post("/projects/{project_id}/archive")
async def archive_admin_project(
    project_id: str,
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_permission("admin.projects.manage")),
):
    """归档指定项目并保留归档前阶段以便后续无损恢复。"""
    project = (await db.execute(select(Project).where(Project.id == project_id))).scalar_one_or_none()
    if project is None:
        raise HTTPException(status_code=404, detail="项目不存在")

    prev_status, new_status = archive_project_state(project)
    project.updated_at = datetime.now()

    await record_audit(
        db,
        actor=current_user,
        request=request,
        category="project",
        action="project.archive",
        target_type="project",
        target_id=str(project.id),
        target_name=project.name or "",
        result="success",
        detail={"previous_status": prev_status, "new_status": new_status, "via": "admin_console"},
    )
    await db.flush()

    return {
        "project_id": str(project.id),
        "previous_status": prev_status,
        "status": new_status,
    }


@router.post("/projects/{project_id}/restore")
async def restore_admin_project(
    project_id: str,
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_permission("admin.projects.manage")),
):
    """从归档状态恢复项目至其真实业务阶段。"""
    project = (await db.execute(select(Project).where(Project.id == project_id))).scalar_one_or_none()
    if project is None:
        raise HTTPException(status_code=404, detail="项目不存在")

    if status_str(project.status) != ProjectStatus.ARCHIVED.value:
        raise HTTPException(status_code=400, detail="该项目当前不处于归档状态")

    wf = (await build_projects_workflow(db, [str(project.id)])).get(str(project.id), empty_workflow())
    prev_status, new_status = restore_project_state(project, wf)
    project.updated_at = datetime.now()

    await record_audit(
        db,
        actor=current_user,
        request=request,
        category="project",
        action="project.restore",
        target_type="project",
        target_id=str(project.id),
        target_name=project.name or "",
        result="success",
        detail={"previous_status": prev_status, "new_status": new_status, "via": "admin_console"},
    )
    await db.flush()

    return {
        "project_id": str(project.id),
        "previous_status": prev_status,
        "status": new_status,
        "workflow": wf,
    }


@router.delete("/projects/{project_id}")
async def delete_admin_project(
    project_id: str,
    request: Request,
    confirm_name: str = Query(..., description="必须输入完整项目名称确认彻底删除"),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_permission("admin.projects.manage")),
):
    """管理端二次名称确认安全彻底删除项目，级联清理子表与磁盘并记录审计快照。"""
    project = (await db.execute(select(Project).where(Project.id == project_id))).scalar_one_or_none()
    if project is None:
        raise HTTPException(status_code=404, detail="项目不存在")

    expected_name = (project.name or "").strip()
    if (confirm_name or "").strip() != expected_name:
        raise HTTPException(
            status_code=400,
            detail="确认项目名称不匹配，请输入完整项目名称后再执行删除",
        )

    owner = (
        await db.execute(select(User).where(User.id == project.user_id))
    ).scalar_one_or_none()
    owner_id = str(project.user_id)
    owner_name = (owner.name if owner else "") or ""
    proj_status = status_str(project.status)

    delete_res = await delete_project_cascade(db, project, auto_cleanup_on_commit=False)

    await record_audit(
        db,
        actor=current_user,
        request=request,
        category="project",
        action="project.delete",
        target_type="project",
        target_id=str(project_id),
        target_name=expected_name,
        result="success",
        detail={
            "name": expected_name,
            "owner_id": owner_id,
            "owner_name": owner_name,
            "status": proj_status,
            "chapters_count": delete_res["chapters_count"],
            "documents_count": delete_res["documents_count"],
            "freed_bytes": delete_res["freed_bytes"],
            "via": "admin_console",
        },
    )
    await db.commit()
    cleanup_res = await execute_pending_disk_cleanup(
        db,
        delete_res["cleanup_id"],
        drain_due_failed=True,
    )

    return {
        "success": True,
        "project_id": str(project_id),
        "freed_bytes": cleanup_res["freed_bytes"],
        "cleanup_status": cleanup_res["status"],
    }
