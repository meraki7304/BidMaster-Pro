from __future__ import annotations

import os

from fastapi import Depends, HTTPException, Request
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from core.settings import get_settings
from services.database import get_db
from services.models import (
    User,
    RBACPermission,
    RBACUserRole,
    RBACRolePermission,
)


async def get_or_create_local_user(db: AsyncSession) -> User:
    """单机免登录模式下获取或按需创建本地免密管理员用户。

    查找顺序：BMP_ADMIN_EMAIL（如有） -> email == "admin@bidmaster.pro" -> 任意 role == "admin" -> 库中首个 User；
    若用户表为空（例如未跑 seed 的单测环境），自动创建无密码本地管理员并 flush 返回。
    """
    configured_email = (os.environ.get("BMP_ADMIN_EMAIL") or "").strip()
    preferred_emails: list[str] = []
    if configured_email:
        preferred_emails.append(configured_email)
    if "admin@bidmaster.pro" not in preferred_emails:
        preferred_emails.append("admin@bidmaster.pro")

    for target_email in preferred_emails:
        result = await db.execute(
            select(User).where(User.email == target_email).limit(1)
        )
        user = result.scalars().first()
        if user:
            return user

    result = await db.execute(
        select(User).where(User.role == "admin").order_by(User.created_at.asc()).limit(1)
    )
    user = result.scalars().first()
    if user:
        return user

    result = await db.execute(
        select(User).order_by(User.created_at.asc()).limit(1)
    )
    user = result.scalars().first()
    if user:
        return user

    local_email = configured_email or "admin@bidmaster.pro"
    local_user = User(
        email=local_email,
        name="本地用户",
        role="admin",
        password_hash="",
    )
    try:
        async with db.begin_nested():
            db.add(local_user)
            await db.flush()
        return local_user
    except IntegrityError:
        result = await db.execute(
            select(User).where(User.email == local_email).limit(1)
        )
        existing = result.scalars().first()
        if existing:
            return existing
        raise


def _extract_request_token(request: Request) -> str:
    """从 Authorization: Bearer 或 ?token= 提取有效形态的 token（忽略空值和 'null'）。"""
    auth_header = request.headers.get("Authorization", "")
    if auth_header[:7].lower() == "bearer ":
        candidate = auth_header[7:].strip()
        if candidate.lower() not in ("", "null", "undefined"):
            return candidate
    # EventSource/文件下载等无法携带 Authorization 头的场景，
    # 允许 ?token= 查询参数认证（替代原可伪造的 X-User-ID 头）
    query_token = (request.query_params.get("token", "") or "").strip()
    if query_token.lower() not in ("", "null", "undefined"):
        return query_token
    return ""


async def get_current_user(
    request: Request, db: AsyncSession = Depends(get_db)
) -> User:
    from services.routers.auth import verify_session_token

    auth_required = get_settings().is_auth_required()
    token = _extract_request_token(request)
    session = await verify_session_token(db, token) if token else None

    if session:
        user_id_str = str(session.user_id)
        result = await db.execute(select(User).where(User.id == user_id_str))
        user = result.scalar_one_or_none()
        if user:
            if auth_required and not bool(getattr(user, "is_active", True)):
                raise HTTPException(status_code=401, detail="该账号已被停用，请联系管理员")
            return user
        if auth_required:
            raise HTTPException(status_code=401, detail="用户不存在")
        return await get_or_create_local_user(db)

    if not auth_required:
        return await get_or_create_local_user(db)

    raise HTTPException(status_code=401, detail="未登录或会话已过期")


async def check_user_permission(
    user_id: str,
    permission_code: str,
    db: AsyncSession,
) -> bool:
    perm_result = await db.execute(
        select(RBACPermission).where(RBACPermission.code == permission_code)
    )
    perm = perm_result.scalar_one_or_none()
    if not perm:
        return False

    ur_result = await db.execute(
        select(RBACUserRole.role_id).where(RBACUserRole.user_id == user_id)
    )
    role_ids = [row[0] for row in ur_result.all()]
    if not role_ids:
        return False

    rp_result = await db.execute(
        select(RBACRolePermission).where(
            RBACRolePermission.role_id.in_(role_ids),
            RBACRolePermission.permission_id == perm.id,
        )
    )
    return rp_result.scalar_one_or_none() is not None


def require_permission(permission_code: str):
    async def permission_dependency(
        request: Request, db: AsyncSession = Depends(get_db)
    ) -> User:
        user = await get_current_user(request, db)
        if not get_settings().is_auth_required():
            return user

        has_perm = await check_user_permission(user.id, permission_code, db)
        if not has_perm:
            raise HTTPException(
                status_code=403,
                detail=f"权限不足: 需要 {permission_code}",
            )
        return user

    return permission_dependency


async def load_project_with_access(
    db: AsyncSession, project_id: str, user: User
):
    """按 id 加载项目并校验归属：非本人且非 admin 一律 403。

    供 interpret/generate/check 等按 project_id 操作的业务端点复用，
    与 projects.py 的归属检查保持同一语义。
    """
    from fastapi import HTTPException

    from services.models import Project

    result = await db.execute(select(Project).where(Project.id == project_id))
    project = result.scalar_one_or_none()
    if not project:
        raise HTTPException(status_code=404, detail="项目不存在")
    if project.user_id != user.id and user.role != "admin":
        raise HTTPException(status_code=403, detail="无权访问该项目")
    return project
