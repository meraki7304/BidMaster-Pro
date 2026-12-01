"""管理中心 — 数据总览（KPI 指标卡、每日趋势、项目阶段分布、成员产出 Top 5、近期截标提醒）。"""
from __future__ import annotations

from datetime import datetime, timedelta
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import case, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from services.database import get_db
from services.middleware.rbac_middleware import require_permission
from services.models import (
    Analysis,
    Chapter,
    ModelPrice,
    Project,
    ProjectStatus,
    UsageLog,
    User,
    UserSession,
)
from services.project_ops import (
    FUNNEL_STAGES,
    build_projects_workflow,
    classify_funnel_stage,
    status_str,
    summarize_tender,
)
from services.routers.admin._cost import (
    price_join_cond,
    round_cost,
    sum_cost_expr,
    sum_priced_tokens_expr,
    sum_unpriced_tokens_expr,
)
from services.usage_log_writer import get_usage_log_writer

router = APIRouter()

_RANGE_DAYS: dict[str, int] = {
    "7d": 7,
    "30d": 30,
    "90d": 90,
}

_WORKFLOW_CHUNK_SIZE = 500


async def _flush_usage_safe() -> None:
    try:
        await get_usage_log_writer().flush_now()
    except Exception:
        pass


@router.get("/overview")
async def get_admin_overview(
    range_param: str = Query("30d", alias="range", description="时间窗: 7d|30d|90d"),
    db: AsyncSession = Depends(get_db),
    _current_user: User = Depends(require_permission("admin.console.view")),
):
    """管理中心数据总览（无告警横幅，聚焦项目进展、Token 成本、团队产出与 7 天内截标提醒）。"""
    await _flush_usage_safe()

    range_key = (range_param or "30d").strip().lower()
    if range_key not in _RANGE_DAYS:
        raise HTTPException(
            status_code=400,
            detail=f"无效的时间范围: {range_param}（可选 7d/30d/90d）",
        )

    days = _RANGE_DAYS[range_key]
    now = datetime.now()
    today = now.date()
    start_date = today - timedelta(days=days - 1)
    start_dt = datetime.combine(start_date, datetime.min.time())
    online_cutoff = now - timedelta(minutes=15)

    # ── 1. 成员与在线会话统计 ─────────────────────────────────────────
    user_rows = (await db.execute(select(User.id, User.name, User.email))).all()
    members_total = len(user_rows)
    user_info_map: dict[str, tuple[str, str]] = {
        str(uid): (uname or "", uemail or "") for uid, uname, uemail in user_rows
    }

    usage_active_uids = {
        str(r[0])
        for r in (
            await db.execute(
                select(UsageLog.user_id)
                .where(
                    UsageLog.created_at >= start_dt,
                    UsageLog.user_id.isnot(None),
                    UsageLog.user_id != "",
                )
                .distinct()
            )
        ).all()
        if r[0]
    }
    sess_active_uids = {
        str(r[0])
        for r in (
            await db.execute(
                select(UserSession.user_id)
                .where(UserSession.last_seen_at >= start_dt)
                .distinct()
            )
        ).all()
        if r[0]
    }
    members_active = len(usage_active_uids | sess_active_uids)

    online_sessions = int(
        (
            await db.execute(
                select(func.count(UserSession.token_hash)).where(
                    UserSession.expires_at > now,
                    UserSession.last_seen_at >= online_cutoff,
                )
            )
        ).scalar()
        or 0
    )

    # ── 2. 项目与章节产出统计 ─────────────────────────────────────────
    all_projects = (
        await db.execute(
            select(Project.id, Project.name, Project.status, Project.created_at, Project.user_id)
        )
    ).all()
    projects_total = len(all_projects)
    projects_new = sum(1 for _, _, _, c_at, _ in all_projects if c_at is not None and c_at >= start_dt)
    projects_completed = sum(
        1 for _, _, st, _, _ in all_projects if status_str(st) == ProjectStatus.COMPLETED.value
    )
    projects_in_progress = sum(
        1
        for _, _, st, _, _ in all_projects
        if status_str(st) not in (ProjectStatus.COMPLETED.value, ProjectStatus.ARCHIVED.value)
    )

    ch_kpi_row = (
        await db.execute(
            select(
                func.coalesce(func.sum(func.coalesce(Chapter.word_count, 0)), 0),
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
                ),
            )
        )
    ).one()
    words_total = int(ch_kpi_row[0] or 0)
    chapters_generated = int(ch_kpi_row[1] or 0)

    # ── 3. 区间内模型用量与参考费用 ───────────────────────────────────
    usage_kpi_row = (
        await db.execute(
            select(
                func.coalesce(func.sum(case((UsageLog.capability == "llm", 1), else_=0)), 0),
                func.coalesce(func.sum(UsageLog.total_tokens), 0),
                func.coalesce(func.sum(UsageLog.prompt_tokens), 0),
                func.coalesce(func.sum(UsageLog.completion_tokens), 0),
                func.coalesce(func.sum(UsageLog.images_count), 0),
                sum_cost_expr().label("cost_total"),
                sum_priced_tokens_expr().label("priced_tokens"),
                sum_unpriced_tokens_expr().label("unpriced_tokens"),
            )
            .select_from(UsageLog)
            .outerjoin(ModelPrice, price_join_cond())
            .where(UsageLog.created_at >= start_dt)
        )
    ).one()

    kpi = {
        "members_total": members_total,
        "members_active": members_active,
        "online_sessions": online_sessions,
        "projects_total": projects_total,
        "projects_in_progress": projects_in_progress,
        "projects_new": projects_new,
        "projects_completed": projects_completed,
        "words_total": words_total,
        "chapters_generated": chapters_generated,
        "llm_calls": int(usage_kpi_row[0] or 0),
        "tokens_total": int(usage_kpi_row[1] or 0),
        "prompt_tokens": int(usage_kpi_row[2] or 0),
        "completion_tokens": int(usage_kpi_row[3] or 0),
        "images_generated": int(usage_kpi_row[4] or 0),
        "cost_total": round_cost(usage_kpi_row.cost_total),
        "priced_tokens": int(usage_kpi_row.priced_tokens or 0),
        "unpriced_tokens": int(usage_kpi_row.unpriced_tokens or 0),
    }

    # ── 4. 项目阶段分布（分块聚合防 SQLite IN 参数超限） ──────────────
    project_ids = [str(pid) for pid, _, _, _, _ in all_projects]
    wf_map: dict[str, dict[str, Any]] = {}
    for i in range(0, len(project_ids), _WORKFLOW_CHUNK_SIZE):
        wf_map.update(await build_projects_workflow(db, project_ids[i : i + _WORKFLOW_CHUNK_SIZE]))

    stage_counts: dict[str, int] = {stage: 0 for stage, _ in FUNNEL_STAGES}
    for pid, _, st, _, _ in all_projects:
        stage_key = classify_funnel_stage(st, wf_map.get(str(pid)))
        stage_counts[stage_key] = stage_counts.get(stage_key, 0) + 1
    stage_distribution = [
        {"stage": stage, "label": label, "count": stage_counts.get(stage, 0)}
        for stage, label in FUNNEL_STAGES
    ]

    # ── 5. 按日趋势（新建项目 / 调用次数 / Token / 费用 / 活跃成员） ──
    proj_day_expr = func.date(Project.created_at)
    proj_day_rows = (
        await db.execute(
            select(proj_day_expr.label("day"), func.count(Project.id))
            .where(Project.created_at >= start_dt)
            .group_by(proj_day_expr)
        )
    ).all()
    proj_by_day = {str(d or "")[:10]: int(cnt or 0) for d, cnt in proj_day_rows}

    usage_day_expr = func.date(UsageLog.created_at)
    usage_day_rows = (
        await db.execute(
            select(
                usage_day_expr.label("day"),
                func.coalesce(func.sum(case((UsageLog.capability == "llm", 1), else_=0)), 0),
                func.coalesce(func.sum(UsageLog.total_tokens), 0),
                sum_cost_expr().label("cost"),
                func.count(
                    func.distinct(
                        case(
                            (
                                (UsageLog.user_id.isnot(None)) & (UsageLog.user_id != ""),
                                UsageLog.user_id,
                            ),
                            else_=None,
                        )
                    )
                ),
            )
            .select_from(UsageLog)
            .outerjoin(ModelPrice, price_join_cond())
            .where(UsageLog.created_at >= start_dt)
            .group_by(usage_day_expr)
        )
    ).all()
    usage_by_day = {
        str(d or "")[:10]: (
            int(calls or 0),
            int(tokens or 0),
            round_cost(cost),
            int(active_u or 0),
        )
        for d, calls, tokens, cost, active_u in usage_day_rows
    }

    trend_points: list[dict[str, Any]] = []
    cur_d = start_date
    while cur_d <= today:
        d_key = cur_d.isoformat()
        day_calls, day_tokens, day_cost, day_active = usage_by_day.get(d_key, (0, 0, None, 0))
        trend_points.append(
            {
                "date": d_key,
                "projects_created": proj_by_day.get(d_key, 0),
                "llm_calls": day_calls,
                "tokens": day_tokens,
                "cost": day_cost,
                "active_users": day_active,
            }
        )
        cur_d += timedelta(days=1)

    # ── 6. 团队产出与消耗 Top 5 ───────────────────────────────────────
    proj_count_by_user: dict[str, int] = {}
    for _, _, _, _, uid in all_projects:
        if uid:
            u_str = str(uid)
            proj_count_by_user[u_str] = proj_count_by_user.get(u_str, 0) + 1

    words_by_user_rows = (
        await db.execute(
            select(
                Project.user_id,
                func.coalesce(func.sum(func.coalesce(Chapter.word_count, 0)), 0),
            )
            .join(Project, Chapter.project_id == Project.id)
            .group_by(Project.user_id)
        )
    ).all()
    words_by_user = {str(uid): int(w or 0) for uid, w in words_by_user_rows if uid}

    usage_by_user_rows = (
        await db.execute(
            select(
                UsageLog.user_id,
                func.max(UsageLog.user_name),
                func.coalesce(func.sum(UsageLog.total_tokens), 0),
                sum_cost_expr().label("cost"),
            )
            .select_from(UsageLog)
            .outerjoin(ModelPrice, price_join_cond())
            .where(
                UsageLog.created_at >= start_dt,
                UsageLog.user_id.isnot(None),
                UsageLog.user_id != "",
            )
            .group_by(UsageLog.user_id)
        )
    ).all()
    tokens_by_user: dict[str, int] = {}
    cost_by_user: dict[str, float | None] = {}
    snap_names: dict[str, str] = {}
    for uid, snap_name, t_sum, cost_val in usage_by_user_rows:
        u_str = str(uid)
        tokens_by_user[u_str] = int(t_sum or 0)
        cost_by_user[u_str] = round_cost(cost_val)
        if snap_name:
            snap_names[u_str] = str(snap_name)

    candidate_uids = (
        set(user_info_map.keys()) | set(tokens_by_user.keys()) | set(proj_count_by_user.keys())
    )
    member_ranks: list[dict[str, Any]] = []
    for uid in candidate_uids:
        p_cnt = proj_count_by_user.get(uid, 0)
        w_cnt = words_by_user.get(uid, 0)
        t_cnt = tokens_by_user.get(uid, 0)
        if p_cnt == 0 and w_cnt == 0 and t_cnt == 0:
            continue
        uname, uemail = user_info_map.get(uid, (snap_names.get(uid) or uid, ""))
        member_ranks.append(
            {
                "user_id": uid,
                "name": uname or snap_names.get(uid) or uid,
                "email": uemail,
                "projects": p_cnt,
                "words": w_cnt,
                "tokens": t_cnt,
                "cost": cost_by_user.get(uid),
            }
        )
    member_ranks.sort(
        key=lambda x: (x["tokens"], x["words"], x["projects"], x["user_id"]),
        reverse=True,
    )
    top_members = member_ranks[:5]

    # ── 7. 近期截标提醒（非完结/归档项目，0 <= days_left <= 7，最多 8 条） ──
    active_proj_rows = (
        await db.execute(
            select(Project.id, Project.name, Project.user_id, Analysis)
            .join(Analysis, Analysis.project_id == Project.id)
            .where(
                Project.status.notin_(
                    [ProjectStatus.COMPLETED.value, ProjectStatus.ARCHIVED.value]
                )
            )
        )
    ).all()

    upcoming_deadlines: list[dict[str, Any]] = []
    for pid, pname, owner_id, analysis in active_proj_rows:
        tender = summarize_tender(analysis, today=today, include_overview=False)
        if not tender:
            continue
        days_left = tender.get("days_left")
        if days_left is None or not (0 <= int(days_left) <= 7):
            continue
        owner_name = user_info_map.get(str(owner_id or ""), ("", ""))[0]
        upcoming_deadlines.append(
            {
                "project_id": str(pid),
                "name": pname or "",
                "owner_name": owner_name,
                "procurement_unit": tender.get("procurement_unit") or "",
                "budget_display": tender.get("budget_display") or "",
                "bid_deadline": tender.get("bid_deadline") or "",
                "bid_deadline_date": tender.get("bid_deadline_date"),
                "days_left": int(days_left),
            }
        )
    upcoming_deadlines.sort(key=lambda x: (x["days_left"], x["name"], x["project_id"]))
    upcoming_deadlines = upcoming_deadlines[:8]

    return {
        "range": range_key,
        "kpi": kpi,
        "trend": {
            "granularity": "day",
            "points": trend_points,
        },
        "stage_distribution": stage_distribution,
        "top_members": top_members,
        "upcoming_deadlines": upcoming_deadlines,
        "generated_at": now.isoformat(),
    }
