from __future__ import annotations

import os
from typing import Literal

from fastapi import Depends, HTTPException, Request
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from core.settings import get_settings
from core.usage_context import (
    bind_usage_context,
    current_usage_context,
    scene_from_path,
)
from services.audit import record_audit_detached
from services.database import get_db
from services.models import (
    RBACPermission,
    RBACRolePermission,
    RBACUserRole,
    User,
)

# 细粒度权限隐含关系：拥有高阶管理码自动满足对应只读码
ADMIN_IMPLIED_BY: dict[str, tuple[str, ...]] = {
    "admin.projects.read": ("admin.projects.manage",),
    "admin.members.read": ("admin.sessions.manage",),
}

_PERM_CACHE_ATTR = "_bmp_perm_codes"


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


def _bind_request_usage_context(user: User, request: Request) -> User:
    bind_usage_context(
        user_id=str(user.id),
        user_name=user.name or "",
        http_method=request.method.upper(),
        scene=scene_from_path(request.url.path),
        source="api",
    )
    return user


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
            return _bind_request_usage_context(user, request)
        if auth_required:
            raise HTTPException(status_code=401, detail="用户不存在")
        local_user = await get_or_create_local_user(db)
        return _bind_request_usage_context(local_user, request)

    if not auth_required:
        local_user = await get_or_create_local_user(db)
        return _bind_request_usage_context(local_user, request)

    raise HTTPException(status_code=401, detail="未登录或会话已过期")


def _codes_satisfy(codes: frozenset[str], permission_code: str) -> bool:
    if permission_code in codes:
        return True
    return any(implied in codes for implied in ADMIN_IMPLIED_BY.get(permission_code, ()))


async def get_user_permission_codes(db: AsyncSession, user: User) -> frozenset[str]:
    """单次 JOIN 查询用户拥有的权限码集合，并在当前 User ORM 实例上做请求级缓存。"""
    cached = getattr(user, _PERM_CACHE_ATTR, None)
    if isinstance(cached, frozenset):
        return cached

    stmt = (
        select(RBACPermission.code)
        .join(RBACRolePermission, RBACRolePermission.permission_id == RBACPermission.id)
        .join(RBACUserRole, RBACUserRole.role_id == RBACRolePermission.role_id)
        .where(RBACUserRole.user_id == str(user.id))
        .distinct()
    )
    rows = (await db.execute(stmt)).scalars().all()
    codes = frozenset(str(c) for c in rows if c)
    setattr(user, _PERM_CACHE_ATTR, codes)
    return codes


async def has_permission(db: AsyncSession, user: User, permission_code: str) -> bool:
    """判断用户是否拥有指定权限码（免登录模式全放行，支持 ADMIN_IMPLIED_BY 隐含关系）。"""
    if not get_settings().is_auth_required():
        return True
    codes = await get_user_permission_codes(db, user)
    return _codes_satisfy(codes, permission_code)


async def check_user_permission(
    user_id: str,
    permission_code: str,
    db: AsyncSession,
) -> bool:
    """按 user_id 直接查库判断是否拥有指定权限码（支持 ADMIN_IMPLIED_BY 隐含关系）。"""
    candidate_codes = (permission_code, *ADMIN_IMPLIED_BY.get(permission_code, ()))
    stmt = (
        select(RBACPermission.id)
        .join(RBACRolePermission, RBACRolePermission.permission_id == RBACPermission.id)
        .join(RBACUserRole, RBACUserRole.role_id == RBACRolePermission.role_id)
        .where(
            RBACUserRole.user_id == str(user_id),
            RBACPermission.code.in_(candidate_codes),
        )
        .limit(1)
    )
    return (await db.execute(stmt)).scalar_one_or_none() is not None


def _needs_denied_audit(permission_codes: tuple[str, ...]) -> bool:
    return any(
        code.startswith("admin.") or code.startswith("settings.")
        for code in permission_codes
    )


def require_permission(permission_code: str):
    async def permission_dependency(
        request: Request, db: AsyncSession = Depends(get_db)
    ) -> User:
        user = await get_current_user(request, db)
        if not await has_permission(db, user, permission_code):
            if _needs_denied_audit((permission_code,)):
                await record_audit_detached(
                    actor=user,
                    request=request,
                    category="system",
                    action="permission.denied",
                    target_type="permission",
                    target_id=permission_code,
                    target_name=permission_code,
                    result="denied",
                    detail={
                        "required": permission_code,
                        "path": str(request.url.path),
                        "method": request.method.upper(),
                    },
                    dedupe_key=f"perm_denied:{user.id}:{permission_code}",
                    dedupe_ttl_seconds=60,
                )
            raise HTTPException(
                status_code=403,
                detail=f"权限不足: 需要 {permission_code}",
            )
        return user

    return permission_dependency


def require_any_permission(*permission_codes: str):
    """要求用户具备传入权限码中的任意一个（免登录模式全放行，支持隐含权限）。"""

    async def any_permission_dependency(
        request: Request, db: AsyncSession = Depends(get_db)
    ) -> User:
        user = await get_current_user(request, db)
        if not get_settings().is_auth_required() or not permission_codes:
            return user

        codes = await get_user_permission_codes(db, user)
        if any(_codes_satisfy(codes, code) for code in permission_codes):
            return user

        if _needs_denied_audit(permission_codes):
            joined = ",".join(sorted(permission_codes))
            await record_audit_detached(
                actor=user,
                request=request,
                category="system",
                action="permission.denied",
                target_type="permission",
                target_id=joined[:64],
                target_name=joined[:200],
                result="denied",
                detail={
                    "required_any": list(permission_codes),
                    "path": str(request.url.path),
                    "method": request.method.upper(),
                },
                dedupe_key=f"perm_denied:{user.id}:{joined}",
                dedupe_ttl_seconds=60,
            )

        raise HTTPException(
            status_code=403,
            detail=f"权限不足: 需要以下权限之一 {', '.join(permission_codes)}",
        )

    return any_permission_dependency


async def load_project_with_access(
    db: AsyncSession,
    project_id: str,
    user: User,
    *,
    access: Literal["read", "write"] | None = None,
):
    """按 id 加载项目并按读写分级校验权限：

    1. 项目不存在 -> 404；
    2. 项目本人或免登录模式 -> 直接放行；
    3. 非本人 -> access 为 None 时按当前请求 http_method 推断（GET/HEAD 为 read，其余或无上下文为 write）；
       read 需 admin.projects.read（admin.projects.manage 自动隐含），write 需 admin.projects.manage；
    4. 放行后将 project_id/project_name 绑定到当前用量归因上下文。
    """
    from services.models import Project

    result = await db.execute(select(Project).where(Project.id == project_id))
    project = result.scalar_one_or_none()
    if not project:
        raise HTTPException(status_code=404, detail="项目不存在")

    is_owner = str(project.user_id) == str(user.id)
    if not is_owner and get_settings().is_auth_required():
        if access is None:
            ctx = current_usage_context()
            method = (ctx.http_method if ctx else "").upper()
            effective_access: Literal["read", "write"] = (
                "read" if method in ("GET", "HEAD") else "write"
            )
        else:
            effective_access = access

        required_perm = (
            "admin.projects.read" if effective_access == "read" else "admin.projects.manage"
        )
        if not await has_permission(db, user, required_perm):
            raise HTTPException(status_code=403, detail="无权访问该项目")

    bind_usage_context(
        project_id=str(project.id),
        project_name=project.name or "",
    )
    return project
