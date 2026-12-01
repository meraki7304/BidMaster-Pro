"""管理中心 — 安全操作审计日志查询与筛选字典。"""
from __future__ import annotations

from datetime import date, datetime, timedelta
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import and_, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from services.database import get_db
from services.middleware.rbac_middleware import require_permission
from services.models import AuditLog, User

router = APIRouter()

AUDIT_CATEGORIES: list[dict[str, str]] = [
    {"code": "auth", "label": "身份认证"},
    {"code": "user", "label": "成员账号"},
    {"code": "rbac", "label": "角色与权限"},
    {"code": "session", "label": "在线会话"},
    {"code": "project", "label": "项目治理"},
    {"code": "llm_config", "label": "模型与供应商"},
    {"code": "company", "label": "企业档案与证照"},
    {"code": "knowledge", "label": "知识库"},
    {"code": "news", "label": "资讯监控"},
    {"code": "system", "label": "系统安全"},
]

AUDIT_ACTIONS: list[dict[str, str]] = [
    {"code": "auth.login.success", "category": "auth", "label": "密码登录成功"},
    {"code": "auth.login.failure", "category": "auth", "label": "密码登录失败"},
    {"code": "auth.feishu.login.success", "category": "auth", "label": "飞书登录成功"},
    {"code": "auth.feishu.login.failure", "category": "auth", "label": "飞书登录失败"},
    {"code": "auth.logout", "category": "auth", "label": "退出登录"},
    {"code": "auth.password.change", "category": "auth", "label": "修改密码"},
    {"code": "user.create", "category": "user", "label": "创建成员"},
    {"code": "user.update", "category": "user", "label": "更新成员信息"},
    {"code": "user.disable", "category": "user", "label": "停用成员账号"},
    {"code": "user.enable", "category": "user", "label": "启用成员账号"},
    {"code": "user.delete", "category": "user", "label": "删除成员账号"},
    {"code": "user.roles.update", "category": "user", "label": "调整成员角色"},
    {"code": "user.identity.unbind", "category": "user", "label": "解绑外部身份"},
    {"code": "role.create", "category": "rbac", "label": "新建角色"},
    {"code": "role.update", "category": "rbac", "label": "更新角色"},
    {"code": "role.delete", "category": "rbac", "label": "删除角色"},
    {"code": "role.permissions.assign", "category": "rbac", "label": "更新角色权限"},
    {"code": "role.permissions.remove", "category": "rbac", "label": "移除角色权限"},
    {"code": "session.revoke", "category": "session", "label": "踢出单条会话"},
    {"code": "session.revoke_all", "category": "session", "label": "吊销成员全部会话"},
    {"code": "project.transfer", "category": "project", "label": "变更项目负责人"},
    {"code": "project.archive", "category": "project", "label": "归档项目"},
    {"code": "project.restore", "category": "project", "label": "恢复归档项目"},
    {"code": "project.delete", "category": "project", "label": "删除项目"},
    {"code": "llm.provider.create", "category": "llm_config", "label": "新增模型供应商"},
    {"code": "llm.provider.update", "category": "llm_config", "label": "更新模型供应商"},
    {"code": "llm.provider.delete", "category": "llm_config", "label": "删除模型供应商"},
    {"code": "llm.binding.update", "category": "llm_config", "label": "更新默认模型绑定"},
    {"code": "llm.agent.update", "category": "llm_config", "label": "更新智能体配置"},
    {"code": "llm.agent.reset", "category": "llm_config", "label": "重置智能体配置"},
    {"code": "llm.embedding.update", "category": "llm_config", "label": "更新向量模型配置"},
    {"code": "llm.usage.reset", "category": "llm_config", "label": "清空历史模型统计"},
    {"code": "usage.pricing.update", "category": "llm_config", "label": "更新模型参考单价"},
    {"code": "company.profile.delete", "category": "company", "label": "删除企业档案"},
    {"code": "company.asset.upload", "category": "company", "label": "上传企业证照"},
    {"code": "company.asset.delete", "category": "company", "label": "删除企业证照"},
    {"code": "knowledge.create", "category": "knowledge", "label": "创建知识库"},
    {"code": "knowledge.delete", "category": "knowledge", "label": "删除知识库"},
    {"code": "monitor.task.toggle", "category": "news", "label": "启停资讯监控任务"},
    {"code": "monitor.task.delete", "category": "news", "label": "删除资讯监控任务"},
    {"code": "permission.denied", "category": "system", "label": "越权访问拦截"},
]

AUDIT_RESULTS: list[dict[str, str]] = [
    {"code": "success", "label": "成功"},
    {"code": "failure", "label": "失败"},
    {"code": "denied", "label": "已拒绝"},
]

_ACTION_LABEL_MAP: dict[str, str] = {item["code"]: item["label"] for item in AUDIT_ACTIONS}
_CATEGORY_LABEL_MAP: dict[str, str] = {item["code"]: item["label"] for item in AUDIT_CATEGORIES}


def _escape_like(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _parse_date_bounds(
    from_str: str,
    to_str: str,
) -> tuple[datetime | None, datetime | None]:
    start_dt: datetime | None = None
    end_dt: datetime | None = None
    if (from_str or "").strip():
        try:
            d = date.fromisoformat(from_str.strip())
        except ValueError:
            raise HTTPException(status_code=400, detail=f"无效的起始日期格式: {from_str}（需 YYYY-MM-DD）")
        start_dt = datetime.combine(d, datetime.min.time())
    if (to_str or "").strip():
        try:
            d = date.fromisoformat(to_str.strip())
        except ValueError:
            raise HTTPException(status_code=400, detail=f"无效的结束日期格式: {to_str}（需 YYYY-MM-DD）")
        end_dt = datetime.combine(d + timedelta(days=1), datetime.min.time())
    if start_dt and end_dt and start_dt >= end_dt:
        raise HTTPException(status_code=400, detail="起始日期不能晚于结束日期")
    return start_dt, end_dt


def serialize_audit_log(row: AuditLog) -> dict[str, Any]:
    return {
        "id": str(row.id),
        "created_at": row.created_at.isoformat() if row.created_at else None,
        "actor_id": str(row.actor_id) if row.actor_id else None,
        "actor_name": row.actor_name or "",
        "actor_email": row.actor_email or "",
        "category": row.category or "",
        "category_label": _CATEGORY_LABEL_MAP.get(row.category or "", row.category or ""),
        "action": row.action or "",
        "action_label": _ACTION_LABEL_MAP.get(row.action or "", row.action or ""),
        "target_type": row.target_type or "",
        "target_id": row.target_id or "",
        "target_name": row.target_name or "",
        "result": row.result or "success",
        "client_ip": row.client_ip or "",
        "user_agent": row.user_agent or "",
        "detail": row.detail if isinstance(row.detail, dict) else {},
    }


@router.get("/audit-logs/meta")
async def get_audit_logs_meta(
    db: AsyncSession = Depends(get_db),
    _current_user: User = Depends(require_permission("admin.audit.read")),
):
    """返回审计日志筛选字典（静态内置定义 + 数据库已出现过的扩展动作）。"""
    rows = (
        await db.execute(
            select(AuditLog.category, AuditLog.action).distinct()
        )
    ).all()

    actions = list(AUDIT_ACTIONS)
    known_action_codes = {item["code"] for item in actions}
    categories = list(AUDIT_CATEGORIES)
    known_category_codes = {item["code"] for item in categories}

    for cat, act in rows:
        cat_str = str(cat or "").strip()
        act_str = str(act or "").strip()
        if cat_str and cat_str not in known_category_codes:
            known_category_codes.add(cat_str)
            categories.append({"code": cat_str, "label": cat_str})
        if act_str and act_str not in known_action_codes:
            known_action_codes.add(act_str)
            actions.append({"code": act_str, "category": cat_str or "system", "label": act_str})

    return {
        "categories": [
            {"key": item["code"], "code": item["code"], "label": item["label"]}
            for item in categories
        ],
        "actions": [
            {
                "key": item["code"],
                "code": item["code"],
                "category": item["category"],
                "label": item["label"],
            }
            for item in actions
        ],
        "results": [item["code"] for item in AUDIT_RESULTS],
        "result_labels": {item["code"]: item["label"] for item in AUDIT_RESULTS},
    }


@router.get("/audit-logs")
async def list_audit_logs(
    from_date: str = Query("", alias="from", description="起始日期 YYYY-MM-DD（含）"),
    to_date: str = Query("", alias="to", description="结束日期 YYYY-MM-DD（含）"),
    actor_id: str = Query("", description="按操作者 ID 筛选"),
    category: str = Query("", description="按审计分类筛选"),
    action: str = Query("", description="按具体动作筛选"),
    target_type: str = Query("", description="按目标类型筛选"),
    target_id: str = Query("", description="按目标 ID 筛选"),
    result: str = Query("", description="按结果筛选: success|failure|denied"),
    q: str = Query("", description="关键字搜索操作者/动作/目标名/IP"),
    page: int = Query(1, ge=1, le=100_000),
    page_size: int = Query(20, ge=1, le=100),
    db: AsyncSession = Depends(get_db),
    _current_user: User = Depends(require_permission("admin.audit.read")),
):
    """分页多维检索安全审计日志。"""
    start_dt, end_dt = _parse_date_bounds(from_date, to_date)
    conditions: list[Any] = []
    if start_dt is not None:
        conditions.append(AuditLog.created_at >= start_dt)
    if end_dt is not None:
        conditions.append(AuditLog.created_at < end_dt)
    if (actor_id or "").strip():
        conditions.append(AuditLog.actor_id == actor_id.strip())
    if (category or "").strip():
        conditions.append(AuditLog.category == category.strip())
    if (action or "").strip():
        conditions.append(AuditLog.action == action.strip())
    if (target_type or "").strip():
        conditions.append(AuditLog.target_type == target_type.strip())
    if (target_id or "").strip():
        conditions.append(AuditLog.target_id == target_id.strip())
    if (result or "").strip():
        conditions.append(AuditLog.result == result.strip())

    q_clean = (q or "").strip()
    if q_clean:
        pattern = f"%{_escape_like(q_clean)}%"
        conditions.append(
            or_(
                AuditLog.actor_name.ilike(pattern, escape="\\"),
                AuditLog.actor_email.ilike(pattern, escape="\\"),
                AuditLog.action.ilike(pattern, escape="\\"),
                AuditLog.target_name.ilike(pattern, escape="\\"),
                AuditLog.target_id.ilike(pattern, escape="\\"),
                AuditLog.client_ip.ilike(pattern, escape="\\"),
            )
        )

    where_clause = and_(*conditions) if conditions else True

    total = int(
        (await db.execute(select(func.count(AuditLog.id)).where(where_clause))).scalar() or 0
    )

    stmt = (
        select(AuditLog)
        .where(where_clause)
        .order_by(AuditLog.created_at.desc(), AuditLog.id.desc())
        .offset((page - 1) * page_size)
        .limit(page_size)
    )
    rows = (await db.execute(stmt)).scalars().all()

    return {
        "items": [serialize_audit_log(r) for r in rows],
        "total": total,
        "page": page,
        "page_size": page_size,
    }
