"""管理中心 — 成员效能与参考成本画像、在线会话监控与强制下线。"""
from __future__ import annotations

from datetime import date, datetime, timedelta
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from sqlalchemy import and_, case, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from core.settings import get_settings
from services.audit import record_audit
from services.database import get_db
from services.middleware.rbac_middleware import (
    _extract_request_token,
    require_permission,
)
from services.models import (
    AuditLog,
    Chapter,
    ModelPrice,
    Project,
    ProjectStatus,
    RBACRole,
    RBACUserRole,
    UsageLog,
    User,
    UserIdentity,
    UserRole,
    UserSession,
)
from services.project_ops import status_str
from services.routers.admin._cost import (
    price_join_cond,
    round_cost,
    sum_cost_expr,
)
from services.routers.admin.audit import serialize_audit_log
from services.routers.admin.projects import SCENE_LABELS
from services.routers.auth import hash_secret_token, revoke_user_sessions
from services.usage_log_writer import get_usage_log_writer

router = APIRouter()

_ONLINE_WINDOW_MINUTES = 15
_LEGACY_MEMBER_ROLES: tuple[str, ...] = ("project_manager", "writer", "reviewer")


def _normalize_member_role(raw_role: Any) -> str:
    val = (raw_role.value if hasattr(raw_role, "value") else str(raw_role or "")).strip().lower()
    if val == UserRole.ADMIN.value:
        return UserRole.ADMIN.value
    if not val or val in _LEGACY_MEMBER_ROLES:
        return UserRole.MEMBER.value
    return val


async def _flush_usage_safe() -> None:
    try:
        await get_usage_log_writer().flush_now()
    except Exception:
        pass


def _resolve_date_range(
    from_str: str,
    to_str: str,
    *,
    default_days: int = 30,
) -> tuple[date, date, datetime, datetime]:
    today = date.today()
    raw_from = (from_str or "").strip()
    raw_to = (to_str or "").strip()

    if raw_to:
        try:
            end_date = date.fromisoformat(raw_to)
        except ValueError:
            raise HTTPException(status_code=400, detail=f"无效的结束日期格式: {to_str}（需 YYYY-MM-DD）")
    else:
        end_date = today

    if raw_from:
        try:
            start_date = date.fromisoformat(raw_from)
        except ValueError:
            raise HTTPException(status_code=400, detail=f"无效的起始日期格式: {from_str}（需 YYYY-MM-DD）")
    else:
        start_date = end_date - timedelta(days=max(1, default_days) - 1)

    if start_date > end_date:
        raise HTTPException(status_code=400, detail="起始日期不能晚于结束日期")

    return (
        start_date,
        end_date,
        datetime.combine(start_date, datetime.min.time()),
        datetime.combine(end_date + timedelta(days=1), datetime.min.time()),
    )


def _parse_user_agent_device(ua: str | None) -> str:
    """将常见浏览器/桌面端 User-Agent 解析为可读的「客户端 / 系统」摘要。"""
    text = (ua or "").strip()
    if not text:
        return "未知设备"
    low = text.lower()

    if "electron" in low:
        browser = "桌面端 (Electron)"
    elif "edg/" in low or "edge/" in low:
        browser = "Edge"
    elif "chrome/" in low and "chromium" not in low:
        browser = "Chrome"
    elif "firefox/" in low:
        browser = "Firefox"
    elif "safari/" in low and "chrome/" not in low:
        browser = "Safari"
    elif "python-httpx" in low or "curl" in low:
        browser = "API 客户端"
    else:
        browser = "浏览器"

    if "windows" in low:
        os_name = "Windows"
    elif "mac os x" in low or "macintosh" in low:
        os_name = "macOS"
    elif "iphone" in low or "ipad" in low:
        os_name = "iOS"
    elif "android" in low:
        os_name = "Android"
    elif "linux" in low:
        os_name = "Linux"
    else:
        os_name = ""

    return f"{browser} / {os_name}" if os_name else browser


async def _build_members_metrics(
    db: AsyncSession,
    users: list[User],
    *,
    start_dt: datetime,
    end_dt: datetime,
) -> list[dict[str, Any]]:
    if not users:
        return []

    now = datetime.now()
    online_cutoff = now - timedelta(minutes=_ONLINE_WINDOW_MINUTES)
    user_ids = [str(u.id) for u in users]

    # 1. 角色列表
    role_rows = (
        await db.execute(
            select(RBACUserRole.user_id, RBACRole.id, RBACRole.name, RBACRole.display_name)
            .join(RBACRole, RBACUserRole.role_id == RBACRole.id)
            .where(RBACUserRole.user_id.in_(user_ids))
        )
    ).all()
    roles_map: dict[str, list[dict[str, str]]] = {}
    for uid, rid, rname, rdisp in role_rows:
        roles_map.setdefault(str(uid), []).append(
            {"id": str(rid), "name": rname or "", "display_name": rdisp or rname or ""}
        )

    # 2. 外部认证提供方（如 feishu）
    ident_rows = (
        await db.execute(
            select(UserIdentity.user_id, UserIdentity.provider)
            .where(UserIdentity.user_id.in_(user_ids))
            .distinct()
        )
    ).all()
    ident_map: dict[str, list[str]] = {}
    for uid, prov in ident_rows:
        if prov:
            ident_map.setdefault(str(uid), []).append(str(prov))

    # 3. 最近登录时间（审计日志登录成功，回退会话创建时间）
    login_rows = (
        await db.execute(
            select(AuditLog.actor_id, func.max(AuditLog.created_at))
            .where(
                AuditLog.actor_id.in_(user_ids),
                AuditLog.action.in_(("auth.login.success", "auth.feishu.login.success")),
                AuditLog.result == "success",
            )
            .group_by(AuditLog.actor_id)
        )
    ).all()
    last_login_map: dict[str, datetime] = {
        str(uid): dt for uid, dt in login_rows if uid and dt is not None
    }

    # 4. 会话活跃度与在线会话数
    sess_rows = (
        await db.execute(
            select(
                UserSession.user_id,
                func.max(UserSession.created_at),
                func.max(UserSession.last_seen_at),
                func.coalesce(
                    func.sum(
                        case(
                            (
                                (UserSession.expires_at > now)
                                & (UserSession.last_seen_at >= online_cutoff),
                                1,
                            ),
                            else_=0,
                        )
                    ),
                    0,
                ),
            )
            .where(UserSession.user_id.in_(user_ids))
            .group_by(UserSession.user_id)
        )
    ).all()
    sess_created_map: dict[str, datetime] = {}
    last_active_map: dict[str, datetime] = {}
    online_sessions_map: dict[str, int] = {}
    for uid, max_created, max_seen, online_cnt in sess_rows:
        u_str = str(uid)
        if max_created is not None:
            sess_created_map[u_str] = max_created
        if max_seen is not None:
            last_active_map[u_str] = max_seen
        online_sessions_map[u_str] = int(online_cnt or 0)

    # 5. 项目数量
    proj_rows = (
        await db.execute(
            select(
                Project.user_id,
                func.count(Project.id),
                func.coalesce(
                    func.sum(case((Project.status != ProjectStatus.ARCHIVED.value, 1), else_=0)),
                    0,
                ),
                func.coalesce(
                    func.sum(case((Project.status == ProjectStatus.COMPLETED.value, 1), else_=0)),
                    0,
                ),
            )
            .where(Project.user_id.in_(user_ids))
            .group_by(Project.user_id)
        )
    ).all()
    proj_map: dict[str, tuple[int, int, int]] = {
        str(uid): (int(total or 0), int(active or 0), int(completed or 0))
        for uid, total, active, completed in proj_rows
    }

    # 6. 轻量章节与累计编写字数统计（不扫描 Chapter.content）
    ch_rows = (
        await db.execute(
            select(
                Project.user_id,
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
                func.coalesce(func.sum(func.coalesce(Chapter.word_count, 0)), 0),
            )
            .join(Project, Chapter.project_id == Project.id)
            .where(Project.user_id.in_(user_ids))
            .group_by(Project.user_id)
        )
    ).all()
    ch_map: dict[str, tuple[int, int]] = {
        str(uid): (int(gen_cnt or 0), int(words or 0))
        for uid, gen_cnt, words in ch_rows
    }

    # 7. 时间窗口内模型消耗与参考费用
    usage_rows = (
        await db.execute(
            select(
                UsageLog.user_id,
                func.coalesce(func.sum(case((UsageLog.capability == "llm", 1), else_=0)), 0),
                func.coalesce(func.sum(UsageLog.total_tokens), 0),
                func.coalesce(func.sum(UsageLog.images_count), 0),
                func.max(UsageLog.created_at),
                sum_cost_expr().label("cost"),
            )
            .select_from(UsageLog)
            .outerjoin(ModelPrice, price_join_cond())
            .where(
                UsageLog.user_id.in_(user_ids),
                UsageLog.created_at >= start_dt,
                UsageLog.created_at < end_dt,
            )
            .group_by(UsageLog.user_id)
        )
    ).all()
    usage_map: dict[str, tuple[int, int, int, datetime | None, float | None]] = {
        str(uid): (int(calls or 0), int(tokens or 0), int(imgs or 0), max_dt, round_cost(cost_val))
        for uid, calls, tokens, imgs, max_dt, cost_val in usage_rows
    }

    result: list[dict[str, Any]] = []
    for u in users:
        uid = str(u.id)
        has_pwd = bool((u.password_hash or "").strip())
        providers: list[str] = []
        if has_pwd:
            providers.append("password")
        for p in ident_map.get(uid, []):
            if p not in providers:
                providers.append(p)

        last_login_dt = last_login_map.get(uid) or sess_created_map.get(uid)
        llm_calls, tokens_total, images, last_usage_dt, cost_val = usage_map.get(
            uid, (0, 0, 0, None, None)
        )
        last_active_dt = last_active_map.get(uid)
        if last_usage_dt is not None and (last_active_dt is None or last_usage_dt > last_active_dt):
            last_active_dt = last_usage_dt

        projects_owned, projects_active, projects_completed = proj_map.get(uid, (0, 0, 0))
        chapters_generated, words_total = ch_map.get(uid, (0, 0))

        result.append(
            {
                "user_id": uid,
                "name": u.name or "",
                "email": u.email or "",
                "avatar": u.avatar,
                "role": _normalize_member_role(u.role),
                "roles": roles_map.get(uid, []),
                "is_active": bool(getattr(u, "is_active", True)),
                "has_password": has_pwd,
                "auth_providers": providers,
                "created_at": u.created_at.isoformat() if u.created_at else None,
                "last_login_at": last_login_dt.isoformat() if last_login_dt else None,
                "last_active_at": last_active_dt.isoformat() if last_active_dt else None,
                "online_sessions": online_sessions_map.get(uid, 0),
                "projects_owned": projects_owned,
                "projects_active": projects_active,
                "projects_completed": projects_completed,
                "chapters_generated": chapters_generated,
                "words_total": words_total,
                "llm_calls": llm_calls,
                "tokens_total": tokens_total,
                "images": images,
                "cost": cost_val,
            }
        )
    return result


@router.get("/members")
async def list_admin_members(
    from_date: str = Query("", alias="from"),
    to_date: str = Query("", alias="to"),
    q: str = Query("", description="按姓名或邮箱搜索"),
    role: str = Query("", description="按角色名筛选"),
    is_active: bool | None = Query(None, description="按启用状态筛选"),
    sort: str = Query("tokens", description="排序字段: tokens|words|projects|last_active"),
    order: str = Query("desc", description="排序方向: asc|desc"),
    page: int = Query(1, ge=1, le=100_000),
    page_size: int = Query(20, ge=1, le=100),
    db: AsyncSession = Depends(get_db),
    _current_user: User = Depends(require_permission("admin.members.read")),
):
    """全平台成员效能与参考成本画像分页列表。"""
    await _flush_usage_safe()
    start_date, end_date, start_dt, end_dt = _resolve_date_range(from_date, to_date, default_days=30)

    conditions: list[Any] = []
    q_clean = (q or "").strip()
    if q_clean:
        esc = q_clean.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        pattern = f"%{esc}%"
        conditions.append(
            or_(
                User.name.ilike(pattern, escape="\\"),
                User.email.ilike(pattern, escape="\\"),
            )
        )
    if is_active is not None:
        conditions.append(User.is_active == is_active)

    role_clean = (role or "").strip()
    if role_clean:
        role_lower = role_clean.lower()
        if role_lower == UserRole.MEMBER.value or role_lower in _LEGACY_MEMBER_ROLES:
            role_filter_names = (UserRole.MEMBER.value, *_LEGACY_MEMBER_ROLES)
        else:
            role_filter_names = (role_clean,)

        role_user_ids_rows = (
            await db.execute(
                select(RBACUserRole.user_id)
                .join(RBACRole, RBACUserRole.role_id == RBACRole.id)
                .where(or_(RBACRole.name.in_(role_filter_names), RBACRole.id == role_clean))
            )
        ).all()
        matched_ids = [str(r[0]) for r in role_user_ids_rows]
        if matched_ids:
            conditions.append(or_(User.role.in_(role_filter_names), User.id.in_(matched_ids)))
        else:
            conditions.append(User.role.in_(role_filter_names))

    where_clause = and_(*conditions) if conditions else True
    users = (
        await db.execute(select(User).where(where_clause).order_by(User.created_at.asc(), User.id.asc()))
    ).scalars().all()

    items = await _build_members_metrics(db, users, start_dt=start_dt, end_dt=end_dt)

    sort_key = (sort or "tokens").strip().lower()
    reverse = (order or "desc").strip().lower() != "asc"
    if sort_key == "words":
        items.sort(key=lambda x: (x["words_total"], x["tokens_total"], x["user_id"]), reverse=reverse)
    elif sort_key == "projects":
        items.sort(key=lambda x: (x["projects_owned"], x["words_total"], x["user_id"]), reverse=reverse)
    elif sort_key == "last_active":
        items.sort(key=lambda x: (x["last_active_at"] or "", x["tokens_total"], x["user_id"]), reverse=reverse)
    else:
        items.sort(key=lambda x: (x["tokens_total"], x["words_total"], x["user_id"]), reverse=reverse)

    total = len(items)
    start_idx = (page - 1) * page_size
    page_items = items[start_idx : start_idx + page_size]

    return {
        "items": page_items,
        "total": total,
        "page": page,
        "page_size": page_size,
        "range": {"from": start_date.isoformat(), "to": end_date.isoformat()},
    }


@router.get("/members/{user_id}")
async def get_admin_member_detail(
    user_id: str,
    from_date: str = Query("", alias="from"),
    to_date: str = Query("", alias="to"),
    db: AsyncSession = Depends(get_db),
    _current_user: User = Depends(require_permission("admin.members.read")),
):
    """单个成员详情画像：日消耗趋势、按业务场景用量、近期项目与操作审计。"""
    await _flush_usage_safe()
    user = (await db.execute(select(User).where(User.id == user_id))).scalar_one_or_none()
    if user is None:
        raise HTTPException(status_code=404, detail="成员不存在")

    start_date, end_date, start_dt, end_dt = _resolve_date_range(from_date, to_date, default_days=30)
    member_list = await _build_members_metrics(db, [user], start_dt=start_dt, end_dt=end_dt)
    member_info = member_list[0]

    # 1. 日趋势
    day_expr = func.date(UsageLog.created_at)
    trend_rows = (
        await db.execute(
            select(
                day_expr.label("day"),
                func.count(UsageLog.id).label("calls"),
                func.coalesce(func.sum(UsageLog.total_tokens), 0).label("tokens"),
                func.coalesce(func.sum(UsageLog.images_count), 0).label("images"),
                sum_cost_expr().label("cost"),
            )
            .select_from(UsageLog)
            .outerjoin(ModelPrice, price_join_cond())
            .where(
                UsageLog.user_id == str(user.id),
                UsageLog.created_at >= start_dt,
                UsageLog.created_at < end_dt,
            )
            .group_by(day_expr)
        )
    ).all()
    trend_map = {
        str(r.day or "")[:10]: {
            "calls": int(r.calls or 0),
            "tokens": int(r.tokens or 0),
            "images": int(r.images or 0),
            "cost": round_cost(r.cost),
        }
        for r in trend_rows
    }

    daily_trend: list[dict[str, Any]] = []
    cur = start_date
    while cur <= end_date:
        key = cur.isoformat()
        bucket = trend_map.get(key, {"calls": 0, "tokens": 0, "images": 0, "cost": None})
        daily_trend.append({"date": key, **bucket})
        cur += timedelta(days=1)

    # 2. 按场景用量
    scene_rows = (
        await db.execute(
            select(
                UsageLog.scene,
                func.count(UsageLog.id),
                func.coalesce(func.sum(UsageLog.prompt_tokens), 0),
                func.coalesce(func.sum(UsageLog.completion_tokens), 0),
                func.coalesce(func.sum(UsageLog.total_tokens), 0),
                func.coalesce(func.sum(UsageLog.images_count), 0),
                sum_cost_expr().label("cost"),
            )
            .select_from(UsageLog)
            .outerjoin(ModelPrice, price_join_cond())
            .where(
                UsageLog.user_id == str(user.id),
                UsageLog.created_at >= start_dt,
                UsageLog.created_at < end_dt,
            )
            .group_by(UsageLog.scene)
        )
    ).all()
    usage_by_scene = [
        {
            "scene": str(sc or "other"),
            "label": SCENE_LABELS.get(str(sc or "other"), str(sc or "other")),
            "calls": int(cnt or 0),
            "prompt_tokens": int(pt or 0),
            "completion_tokens": int(ct or 0),
            "tokens": int(tt or 0),
            "total_tokens": int(tt or 0),
            "images": int(imgs or 0),
            "cost": round_cost(cost_val),
        }
        for sc, cnt, pt, ct, tt, imgs, cost_val in scene_rows
    ]
    usage_by_scene.sort(key=lambda x: (x["total_tokens"], x["calls"]), reverse=True)

    # 3. 近期项目
    ch_sub = (
        select(
            Chapter.project_id.label("pid"),
            func.coalesce(func.sum(func.coalesce(Chapter.word_count, 0)), 0).label("words_total"),
        )
        .group_by(Chapter.project_id)
        .subquery()
    )
    ul_sub = (
        select(
            UsageLog.project_id.label("pid"),
            func.coalesce(func.sum(UsageLog.total_tokens), 0).label("tokens_total"),
            sum_cost_expr().label("cost"),
        )
        .select_from(UsageLog)
        .outerjoin(ModelPrice, price_join_cond())
        .where(UsageLog.project_id.isnot(None), UsageLog.project_id != "")
        .group_by(UsageLog.project_id)
        .subquery()
    )
    proj_rows = (
        await db.execute(
            select(
                Project,
                func.coalesce(ch_sub.c.words_total, 0),
                func.coalesce(ul_sub.c.tokens_total, 0),
                ul_sub.c.cost,
            )
            .outerjoin(ch_sub, Project.id == ch_sub.c.pid)
            .outerjoin(ul_sub, Project.id == ul_sub.c.pid)
            .where(Project.user_id == str(user.id))
            .order_by(func.coalesce(Project.updated_at, Project.created_at).desc(), Project.id.desc())
            .limit(10)
        )
    ).all()
    recent_projects = [
        {
            "id": str(p.id),
            "name": p.name or "",
            "status": status_str(p.status),
            "words_total": int(w or 0),
            "tokens_total": int(t or 0),
            "cost": round_cost(c),
            "created_at": p.created_at.isoformat() if p.created_at else None,
            "updated_at": p.updated_at.isoformat() if p.updated_at else None,
        }
        for p, w, t, c in proj_rows
    ]

    # 4. 近期审计
    audits = (
        await db.execute(
            select(AuditLog)
            .where(AuditLog.actor_id == str(user.id))
            .order_by(AuditLog.created_at.desc(), AuditLog.id.desc())
            .limit(20)
        )
    ).scalars().all()

    return {
        "member": member_info,
        "user": member_info,
        "daily_trend": daily_trend,
        "trend": daily_trend,
        "usage_by_scene": usage_by_scene,
        "recent_projects": recent_projects,
        "recent_audits": [serialize_audit_log(a) for a in audits],
        "range": {"from": start_date.isoformat(), "to": end_date.isoformat()},
    }


@router.get("/sessions")
async def list_admin_sessions(
    request: Request,
    user_id: str = Query("", description="按成员 ID 筛选"),
    online_only: bool = Query(False, description="仅展示近 15 分钟活跃会话"),
    db: AsyncSession = Depends(get_db),
    _current_user: User = Depends(require_permission("admin.sessions.manage")),
):
    """查询全平台未过期活跃会话列表（session_id 为不可逆 SHA-256 token_hash）。"""
    now = datetime.now()
    online_cutoff = now - timedelta(minutes=_ONLINE_WINDOW_MINUTES)

    raw_token = _extract_request_token(request)
    current_token_hash = hash_secret_token(raw_token) if raw_token else ""

    conditions: list[Any] = [UserSession.expires_at > now]
    if (user_id or "").strip():
        conditions.append(UserSession.user_id == user_id.strip())
    if online_only:
        conditions.append(UserSession.last_seen_at >= online_cutoff)

    rows = (
        await db.execute(
            select(UserSession, User)
            .outerjoin(User, UserSession.user_id == User.id)
            .where(and_(*conditions))
            .order_by(UserSession.last_seen_at.desc(), UserSession.token_hash.desc())
        )
    ).all()

    items: list[dict[str, Any]] = []
    for sess, u in rows:
        is_online = bool(sess.last_seen_at is not None and sess.last_seen_at >= online_cutoff)
        items.append(
            {
                "session_id": str(sess.token_hash),
                "user_id": str(sess.user_id),
                "user_name": (u.name if u else "") or "",
                "email": (u.email if u else "") or "",
                "auth_method": sess.auth_method or "password",
                "client_ip": sess.client_ip or "",
                "user_agent": sess.user_agent or "",
                "device": _parse_user_agent_device(sess.user_agent),
                "created_at": sess.created_at.isoformat() if sess.created_at else None,
                "last_seen_at": sess.last_seen_at.isoformat() if sess.last_seen_at else None,
                "expires_at": sess.expires_at.isoformat() if sess.expires_at else None,
                "is_online": is_online,
                "is_current": bool(current_token_hash and sess.token_hash == current_token_hash),
            }
        )

    return {
        "items": items,
        "total": len(items),
        "auth_required": bool(get_settings().is_auth_required()),
    }


@router.delete("/sessions/{session_id}")
async def revoke_admin_session(
    session_id: str,
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_permission("admin.sessions.manage")),
):
    """踢出单条指定会话（禁止踢出当前正在使用的会话）。"""
    raw_token = _extract_request_token(request)
    current_token_hash = hash_secret_token(raw_token) if raw_token else ""
    if current_token_hash and session_id == current_token_hash:
        raise HTTPException(status_code=400, detail="不能吊销当前正在使用的会话，请使用退出登录")

    sess = (
        await db.execute(select(UserSession).where(UserSession.token_hash == session_id))
    ).scalar_one_or_none()
    if sess is None:
        raise HTTPException(status_code=404, detail="会话不存在或已过期")

    target_user = (
        await db.execute(select(User).where(User.id == sess.user_id))
    ).scalar_one_or_none()

    detail = {
        "target_user_id": str(sess.user_id),
        "target_user_name": (target_user.name if target_user else "") or "",
        "auth_method": sess.auth_method or "",
        "client_ip": sess.client_ip or "",
    }
    await db.delete(sess)

    await record_audit(
        db,
        actor=current_user,
        request=request,
        category="session",
        action="session.revoke",
        target_type="session",
        target_id=session_id[:16],
        target_name=(target_user.name if target_user else str(sess.user_id)),
        result="success",
        detail=detail,
    )
    await db.flush()

    return {
        "success": True,
        "revoked": True,
        "session_id": session_id,
    }


@router.post("/users/{user_id}/revoke-sessions")
async def revoke_all_user_sessions_admin(
    user_id: str,
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_permission("admin.sessions.manage")),
):
    """强制吊销指定成员的全部在线会话（操作自己时保留当前会话）。"""
    target_user = (await db.execute(select(User).where(User.id == user_id))).scalar_one_or_none()
    if target_user is None:
        raise HTTPException(status_code=404, detail="成员不存在")

    raw_token = _extract_request_token(request)
    current_token_hash = hash_secret_token(raw_token) if raw_token else ""
    except_hash = (
        current_token_hash
        if (str(target_user.id) == str(current_user.id) and current_token_hash)
        else None
    )

    revoked_count = await revoke_user_sessions(
        db,
        str(target_user.id),
        except_token_hash=except_hash,
    )

    await record_audit(
        db,
        actor=current_user,
        request=request,
        category="session",
        action="session.revoke_all",
        target_type="user",
        target_id=str(target_user.id),
        target_name=target_user.name or "",
        result="success",
        detail={
            "revoked_count": revoked_count,
            "kept_current": bool(except_hash),
        },
    )
    await db.flush()

    return {
        "success": True,
        "user_id": str(target_user.id),
        "revoked": revoked_count,
        "revoked_count": revoked_count,
        "kept_current": bool(except_hash),
    }
