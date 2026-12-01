from __future__ import annotations

import logging
import os
import re
from collections import defaultdict

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel
from sqlalchemy import delete as sa_delete, func, or_, select, update as sa_update
from sqlalchemy.ext.asyncio import AsyncSession

from core.settings import get_settings
from services.audit import record_audit
from services.database import get_db
from services.middleware.rbac_middleware import (
    check_user_permission,
    get_current_user,
    require_permission,
)
from services.models import (
    RBACPermission,
    RBACRole,
    RBACRolePermission,
    RBACUserRole,
    User,
    UserIdentity,
    UserRole,
    UserSession,
)

logger = logging.getLogger(__name__)
_EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


async def _bind_default_member_role(db: AsyncSession, user_id: str) -> list[dict]:
    """当用户未显式绑定任何有效角色时，自动兜底绑定内置普通成员(member)角色。"""
    member_role = (
        await db.execute(select(RBACRole).where(RBACRole.name == UserRole.MEMBER.value))
    ).scalar_one_or_none()
    if member_role is None:
        return []
    db.add(RBACUserRole(user_id=user_id, role_id=member_role.id))
    await db.flush()
    return [
        {
            "id": str(member_role.id),
            "name": member_role.name,
            "display_name": member_role.display_name,
        }
    ]

# 用户/角色/权限管理属管理面能力，统一要求 settings.rbac 权限
# （admin 角色持有全部权限，普通角色默认不含）
router = APIRouter(dependencies=[Depends(require_permission("settings.rbac"))])


class RoleCreate(BaseModel):
    name: str
    display_name: str
    description: str = ""


class RoleUpdate(BaseModel):
    display_name: str | None = None
    description: str | None = None


class UserCreate(BaseModel):
    email: str
    name: str
    password: str = ""
    role_name: str | None = None
    role_ids: list[str] | None = None


class UserUpdate(BaseModel):
    name: str | None = None
    email: str | None = None
    password: str | None = None
    role_ids: list[str] | None = None
    is_active: bool | None = None


class PermissionAssign(BaseModel):
    permission_ids: list[str] = []


class RoleAssign(BaseModel):
    role_ids: list[str] = []


class PermissionCheck(BaseModel):
    user_id: str
    permission_code: str


DEFAULT_PERMISSIONS = {
    "project": [
        ("project.create", "创建项目"),
        ("project.update", "更新项目"),
        ("project.delete", "删除项目"),
    ],
    "news": [
        ("news.manage", "管理与删除共享资讯"),
    ],
    "knowledge": [
        ("knowledge.create", "创建知识库"),
        ("knowledge.upload", "上传知识文档"),
        ("knowledge.search", "检索引用知识库"),
        ("knowledge.delete", "删除知识库与文档"),
    ],
    "company": [
        ("company.read", "查看与引用企业档案及证照"),
        ("company.write", "维护企业档案与证照"),
        ("company.sensitive", "查看与维护敏感身份信息"),
    ],
    "format": [
        ("format.template", "管理排版样式模板"),
    ],
    "settings": [
        ("settings.llm", "配置模型与单价"),
        ("settings.agent", "配置智能体与Skill"),
        ("settings.rbac", "管理成员与权限"),
    ],
    "admin": [
        ("admin.console.view", "进入管理中心与数据总览"),
        ("admin.projects.read", "跨用户项目只读审阅"),
        ("admin.projects.manage", "跨用户项目治理"),
        ("admin.usage.read", "全平台 Token 用量与账单"),
        ("admin.members.read", "团队成员效能画像"),
        ("admin.sessions.manage", "在线会话查看与强制下线"),
        ("admin.audit.read", "安全操作审计日志"),
    ],
}

# 已下线废弃的权限码（原管理中心 3 码 + 冗余工序/虚设 15 码），启动 seed 时幂等清理对应角色关联与权限定义
_DEPRECATED_PERMISSION_CODES: tuple[str, ...] = (
    "admin.quota.manage",
    "admin.resources.read",
    "admin.resources.manage",
    "project.read",
    "interpret.upload",
    "interpret.parse",
    "interpret.view",
    "generate.outline",
    "generate.content",
    "generate.review",
    "check.run",
    "check.export",
    "check.report",
    "format.run",
    "format.config",
    "news.monitor",
    "news.view",
    "settings.view",
)

# 存量旧版内置角色名，启动 seed 时幂等收敛至 member
_LEGACY_ROLE_NAMES: tuple[str, ...] = (
    "project_manager",
    "writer",
    "reviewer",
)

DEFAULT_ROLES = {
    "admin": {
        "display_name": "管理员",
        "description": "系统管理员，可查看与修改全部项目，管理公共资料库、资讯中心与系统配置",
        "is_system": True,
        "permissions": "ALL",
    },
    "member": {
        "display_name": "普通成员",
        "description": "独立创建与编写个人标书项目，共享查看采集资讯，检索引用企业公开资料库",
        "is_system": True,
        "permissions": [
            "project.create",
            "project.update",
            "knowledge.search",
            "company.read",
        ],
    },
}


def _hash_password(password: str) -> str:
    # 加盐 PBKDF2（与 auth.py 登录验证共用 core.security）
    from core.security import hash_password

    return hash_password(password)


@router.get("/roles")
async def list_roles(db: AsyncSession = Depends(get_db)):
    result = await db.execute(select(RBACRole).order_by(RBACRole.created_at))
    roles = result.scalars().all()

    rp_result = await db.execute(select(RBACRolePermission))
    rp_rows = rp_result.scalars().all()

    perm_result = await db.execute(select(RBACPermission))
    perm_rows = perm_result.scalars().all()
    perm_map = {str(p.id): p for p in perm_rows}

    role_perms: dict[str, list[dict]] = defaultdict(list)
    for rp in rp_rows:
        p = perm_map.get(str(rp.permission_id))
        if p:
            role_perms[str(rp.role_id)].append({
                "id": str(p.id),
                "code": p.code,
                "name": p.name,
                "category": p.category,
            })

    return {
        "roles": [
            {
                "id": str(r.id),
                "name": r.name,
                "display_name": r.display_name,
                "description": r.description,
                "is_system": r.is_system,
                "permissions": role_perms.get(str(r.id), []),
                "created_at": r.created_at.isoformat() if r.created_at else None,
            }
            for r in roles
        ]
    }


@router.post("/roles")
async def create_role(
    data: RoleCreate,
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    existing = await db.execute(
        select(RBACRole).where(RBACRole.name == data.name)
    )
    if existing.scalar_one_or_none():
        raise HTTPException(status_code=400, detail="角色名称已存在")

    role = RBACRole(
        name=data.name,
        display_name=data.display_name,
        description=data.description,
    )
    db.add(role)
    await db.flush()
    await record_audit(
        db,
        actor=current_user,
        request=request,
        category="rbac",
        action="role.create",
        target_type="role",
        target_id=str(role.id),
        target_name=role.name,
        detail={"display_name": role.display_name, "description": role.description},
    )
    return {
        "id": str(role.id),
        "name": role.name,
        "display_name": role.display_name,
    }


@router.put("/roles/{role_id}")
async def update_role(
    role_id: str,
    data: RoleUpdate,
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    result = await db.execute(
        select(RBACRole).where(RBACRole.id == role_id)
    )
    role = result.scalar_one_or_none()
    if not role:
        raise HTTPException(status_code=404, detail="角色不存在")

    before = {"display_name": role.display_name, "description": role.description}
    if data.display_name is not None:
        role.display_name = data.display_name
    if data.description is not None:
        role.description = data.description
    await db.flush()
    await record_audit(
        db,
        actor=current_user,
        request=request,
        category="rbac",
        action="role.update",
        target_type="role",
        target_id=str(role.id),
        target_name=role.name,
        detail={
            "before": before,
            "after": {"display_name": role.display_name, "description": role.description},
        },
    )

    return {
        "id": str(role.id),
        "name": role.name,
        "display_name": role.display_name,
        "description": role.description,
    }


@router.delete("/roles/{role_id}")
async def delete_role(
    role_id: str,
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    result = await db.execute(
        select(RBACRole).where(RBACRole.id == role_id)
    )
    role = result.scalar_one_or_none()
    if not role:
        raise HTTPException(status_code=404, detail="角色不存在")
    if role.is_system:
        raise HTTPException(status_code=400, detail="系统角色不可删除")

    role_name = role.name
    role_display_name = role.display_name
    affected_user_ids = [
        str(row[0])
        for row in (
            await db.execute(select(RBACUserRole.user_id).where(RBACUserRole.role_id == role.id))
        ).all()
    ]
    await db.execute(
        sa_delete(RBACRolePermission).where(
            RBACRolePermission.role_id == role.id
        )
    )
    await db.execute(
        sa_delete(RBACUserRole).where(RBACUserRole.role_id == role.id)
    )
    await db.delete(role)
    await db.flush()
    if affected_user_ids:
        affected_users = (
            await db.execute(select(User).where(User.id.in_(affected_user_ids)))
        ).scalars().all()
        for affected_user in affected_users:
            await _sync_primary_user_role(db, affected_user)
        await db.flush()
    await record_audit(
        db,
        actor=current_user,
        request=request,
        category="rbac",
        action="role.delete",
        target_type="role",
        target_id=str(role_id),
        target_name=role_name,
        detail={
            "display_name": role_display_name,
            "affected_users": len(affected_user_ids),
        },
    )
    return {"success": True}


@router.get("/permissions")
async def list_permissions(db: AsyncSession = Depends(get_db)):
    result = await db.execute(
        select(RBACPermission).order_by(RBACPermission.category, RBACPermission.code)
    )
    perms = result.scalars().all()

    flat_perms = []
    for p in perms:
        flat_perms.append({
            "id": str(p.id),
            "code": p.code,
            "name": p.name,
            "description": p.description,
            "category": p.category,
        })

    return {"permissions": flat_perms}


@router.post("/roles/{role_id}/permissions")
async def assign_permissions(
    role_id: str,
    data: PermissionAssign,
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    result = await db.execute(
        select(RBACRole).where(RBACRole.id == role_id)
    )
    role = result.scalar_one_or_none()
    if not role:
        raise HTTPException(status_code=404, detail="角色不存在")

    added_codes: list[str] = []
    for pid_str in data.permission_ids:
        perm_result = await db.execute(
            select(RBACPermission).where(
                RBACPermission.id == pid_str
            )
        )
        perm = perm_result.scalar_one_or_none()
        if not perm:
            continue

        existing = await db.execute(
            select(RBACRolePermission).where(
                RBACRolePermission.role_id == role.id,
                RBACRolePermission.permission_id == pid_str,
            )
        )
        if existing.scalar_one_or_none():
            continue

        db.add(
            RBACRolePermission(
                role_id=role.id,
                permission_id=pid_str,
            )
        )
        added_codes.append(perm.code)

    await db.flush()
    await record_audit(
        db,
        actor=current_user,
        request=request,
        category="rbac",
        action="role.permissions.assign",
        target_type="role",
        target_id=str(role.id),
        target_name=role.name,
        detail={"added_codes": added_codes, "requested_count": len(data.permission_ids)},
    )
    return {"success": True}


@router.delete("/roles/{role_id}/permissions/{permission_id}")
async def remove_permission(
    role_id: str,
    permission_id: str,
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    role = (
        await db.execute(select(RBACRole).where(RBACRole.id == role_id))
    ).scalar_one_or_none()
    perm = (
        await db.execute(select(RBACPermission).where(RBACPermission.id == permission_id))
    ).scalar_one_or_none()
    await db.execute(
        sa_delete(RBACRolePermission).where(
            RBACRolePermission.role_id == role_id,
            RBACRolePermission.permission_id == permission_id,
        )
    )
    await db.flush()
    await record_audit(
        db,
        actor=current_user,
        request=request,
        category="rbac",
        action="role.permissions.remove",
        target_type="role",
        target_id=str(role_id),
        target_name=role.name if role else str(role_id),
        detail={
            "removed_code": perm.code if perm else "",
            "permission_id": str(permission_id),
        },
    )
    return {"success": True}


_PRIMARY_ROLE_PRIORITY = (
    UserRole.ADMIN.value,
    UserRole.MEMBER.value,
)


def _derive_primary_role(role_names: list[str]) -> str:
    normalized = {str(name or "").strip().lower() for name in role_names if name}
    for candidate in _PRIMARY_ROLE_PRIORITY:
        if candidate in normalized:
            return candidate
    return UserRole.MEMBER.value


async def _sync_primary_user_role(db: AsyncSession, user: User) -> str:
    """根据用户当前绑定的 RBAC 角色重算并同步 User.role，防止双轨权限不一致。"""
    rows = (
        await db.execute(
            select(RBACRole.name)
            .join(RBACUserRole, RBACUserRole.role_id == RBACRole.id)
            .where(RBACUserRole.user_id == user.id)
        )
    ).all()
    primary = _derive_primary_role([str(r[0]) for r in rows])
    user.role = primary
    return primary


async def _count_other_active_admins(db: AsyncSession, exclude_user_id: str) -> int:
    """统计除指定用户之外仍处于启用状态的管理员数量（兼容 User.role 与 RBAC admin 角色）。"""
    admin_role_id = (
        await db.execute(select(RBACRole.id).where(RBACRole.name == UserRole.ADMIN.value))
    ).scalar_one_or_none()

    active_users = (
        await db.execute(
            select(User).where(User.id != exclude_user_id, User.is_active.is_(True))
        )
    ).scalars().all()
    if not active_users:
        return 0

    rbac_admin_user_ids: set[str] = set()
    if admin_role_id:
        ur_rows = (
            await db.execute(
                select(RBACUserRole.user_id).where(RBACUserRole.role_id == admin_role_id)
            )
        ).all()
        rbac_admin_user_ids = {str(r[0]) for r in ur_rows}

    count = 0
    for u in active_users:
        if str(u.role or "").strip().lower() == UserRole.ADMIN.value or str(u.id) in rbac_admin_user_ids:
            count += 1
    return count


@router.get("/users")
async def list_users(db: AsyncSession = Depends(get_db)):
    result = await db.execute(select(User).order_by(User.created_at))
    users = result.scalars().all()

    ur_result = await db.execute(select(RBACUserRole))
    ur_rows = ur_result.scalars().all()

    role_result = await db.execute(select(RBACRole))
    role_rows = role_result.scalars().all()
    role_map = {str(r.id): r for r in role_rows}

    user_roles: dict[str, list[dict]] = defaultdict(list)
    for ur in ur_rows:
        r = role_map.get(str(ur.role_id))
        if r:
            user_roles[str(ur.user_id)].append({
                "id": str(r.id),
                "name": r.name,
                "display_name": r.display_name,
            })

    id_rows = (await db.execute(select(UserIdentity))).scalars().all()
    user_providers: dict[str, list[str]] = defaultdict(list)
    user_feishu_tenant: dict[str, str] = {}
    for ident in id_rows:
        uid = str(ident.user_id)
        if ident.provider not in user_providers[uid]:
            user_providers[uid].append(ident.provider)
        if ident.provider == "feishu" and ident.tenant_key:
            user_feishu_tenant[uid] = ident.tenant_key

    return {
        "users": [
            {
                "id": str(u.id),
                "email": u.email,
                "name": u.name,
                "role": u.role,
                "avatar": u.avatar,
                "is_active": bool(getattr(u, "is_active", True)),
                "has_password": bool((u.password_hash or "").strip()),
                "auth_providers": user_providers.get(str(u.id), []),
                "feishu_tenant_key": user_feishu_tenant.get(str(u.id), ""),
                "roles": user_roles.get(str(u.id), []),
                "created_at": u.created_at.isoformat() if u.created_at else None,
            }
            for u in users
        ]
    }


async def _sync_user_roles(
    db: AsyncSession, user_id: str, role_ids: list[str]
) -> list[dict]:
    """全量同步指定用户的角色绑定（去重且仅保留已存在的角色）。"""
    deduped_ids: list[str] = []
    seen: set[str] = set()
    for raw_id in role_ids:
        rid = str(raw_id or "").strip()
        if rid and rid not in seen:
            seen.add(rid)
            deduped_ids.append(rid)

    await db.execute(
        sa_delete(RBACUserRole).where(RBACUserRole.user_id == user_id)
    )

    if not deduped_ids:
        await db.flush()
        return []

    role_result = await db.execute(
        select(RBACRole).where(RBACRole.id.in_(deduped_ids))
    )
    role_by_id = {str(r.id): r for r in role_result.scalars().all()}

    bound_roles: list[dict] = []
    for rid in deduped_ids:
        role = role_by_id.get(rid)
        if not role:
            continue
        db.add(RBACUserRole(user_id=user_id, role_id=role.id))
        bound_roles.append({
            "id": str(role.id),
            "name": role.name,
            "display_name": role.display_name,
        })

    await db.flush()
    return bound_roles


@router.post("/users")
async def create_user(
    data: UserCreate,
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    email = data.email.strip()
    name = data.name.strip()
    if not email or not name:
        raise HTTPException(status_code=400, detail="姓名和邮箱不能为空")
    if not _EMAIL_RE.match(email):
        raise HTTPException(status_code=400, detail="邮箱格式不正确，请输入有效的电子邮箱地址")

    existing = await db.execute(
        select(User).where(func.lower(User.email) == email.lower())
    )
    if existing.scalar_one_or_none():
        raise HTTPException(status_code=400, detail="邮箱已存在")

    if data.password and len(data.password) < 8:
        raise HTTPException(status_code=400, detail="密码长度至少为 8 位")

    pw_hash = _hash_password(data.password) if data.password else None
    user = User(
        email=email,
        name=name,
        password_hash=pw_hash,
        is_active=True,
    )
    db.add(user)
    await db.flush()

    bound_roles: list[dict] = []
    if data.role_ids is not None:
        bound_roles = await _sync_user_roles(db, str(user.id), data.role_ids)
    elif data.role_name:
        normalized_role_name = str(data.role_name).strip().lower()
        if normalized_role_name in _LEGACY_ROLE_NAMES:
            normalized_role_name = UserRole.MEMBER.value
        role_result = await db.execute(
            select(RBACRole).where(RBACRole.name == normalized_role_name)
        )
        role = role_result.scalar_one_or_none()
        if role:
            db.add(RBACUserRole(user_id=user.id, role_id=role.id))
            await db.flush()
            bound_roles.append({
                "id": str(role.id),
                "name": role.name,
                "display_name": role.display_name,
            })

    if not bound_roles:
        bound_roles = await _bind_default_member_role(db, str(user.id))

    await _sync_primary_user_role(db, user)
    await db.flush()

    await record_audit(
        db,
        actor=current_user,
        request=request,
        category="user",
        action="user.create",
        target_type="user",
        target_id=str(user.id),
        target_name=user.email,
        detail={
            "name": user.name,
            "role": user.role,
            "roles": [r["name"] for r in bound_roles],
            "has_password": bool(pw_hash),
        },
    )

    return {
        "id": str(user.id),
        "email": user.email,
        "name": user.name,
        "role": user.role,
        "is_active": bool(user.is_active),
        "roles": bound_roles,
    }


@router.put("/users/{user_id}")
async def update_user(
    user_id: str,
    data: UserUpdate,
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_permission("settings.rbac")),
):
    from services.routers.auth import revoke_user_sessions

    result = await db.execute(
        select(User).where(User.id == user_id)
    )
    user = result.scalar_one_or_none()
    if not user:
        raise HTTPException(status_code=404, detail="用户不存在")

    old_name = user.name
    old_email = user.email
    old_role = user.role
    old_is_active = bool(getattr(user, "is_active", True))

    if data.is_active is False and str(user.id) == str(current_user.id):
        raise HTTPException(status_code=400, detail="不能停用当前正在登录的管理员账号")

    # 预判本次更新后是否会导致系统中不存在任何启用状态的管理员
    will_be_active = bool(user.is_active) if data.is_active is None else bool(data.is_active)
    if data.role_ids is not None:
        target_role_names = [
            str(r[0])
            for r in (
                await db.execute(select(RBACRole.name).where(RBACRole.id.in_(data.role_ids)))
            ).all()
        ] if data.role_ids else []
        will_be_admin = _derive_primary_role(target_role_names) == UserRole.ADMIN.value
    else:
        will_be_admin = str(user.role or "").strip().lower() == UserRole.ADMIN.value

    was_active_admin = bool(getattr(user, "is_active", True)) and (
        str(user.role or "").strip().lower() == UserRole.ADMIN.value
    )
    if was_active_admin and (not will_be_active or not will_be_admin):
        other_admins = await _count_other_active_admins(db, str(user.id))
        if other_admins == 0:
            raise HTTPException(status_code=400, detail="系统至少需要保留一名启用状态的管理员")

    if data.name is not None:
        cleaned_name = data.name.strip()
        if not cleaned_name:
            raise HTTPException(status_code=400, detail="姓名不能为空")
        user.name = cleaned_name
    if data.email is not None:
        cleaned_email = data.email.strip()
        if not cleaned_email:
            raise HTTPException(status_code=400, detail="邮箱不能为空")
        if not _EMAIL_RE.match(cleaned_email):
            raise HTTPException(status_code=400, detail="邮箱格式不正确，请输入有效的电子邮箱地址")
        existing = await db.execute(
            select(User).where(func.lower(User.email) == cleaned_email.lower(), User.id != user.id)
        )
        if existing.scalar_one_or_none():
            raise HTTPException(status_code=400, detail="邮箱已被使用")
        user.email = cleaned_email
    password_updated = False
    if data.password:
        if len(data.password) < 8:
            raise HTTPException(status_code=400, detail="密码长度至少为 8 位")
        user.password_hash = _hash_password(data.password)
        password_updated = True
    if data.is_active is not None:
        user.is_active = bool(data.is_active)

    bound_roles: list[dict] | None = None
    if data.role_ids is not None:
        bound_roles = await _sync_user_roles(db, str(user.id), data.role_ids)
        if not bound_roles:
            bound_roles = await _bind_default_member_role(db, str(user.id))
        await _sync_primary_user_role(db, user)

    revoked_sessions = 0
    if data.is_active is False or password_updated:
        revoked_sessions = await revoke_user_sessions(db, str(user.id))

    await db.flush()

    recorded_specific = False
    if data.is_active is not None and bool(data.is_active) != old_is_active:
        recorded_specific = True
        await record_audit(
            db,
            actor=current_user,
            request=request,
            category="user",
            action="user.enable" if user.is_active else "user.disable",
            target_type="user",
            target_id=str(user.id),
            target_name=user.email,
            detail={
                "before_is_active": old_is_active,
                "after_is_active": bool(user.is_active),
                "revoked_sessions": revoked_sessions,
            },
        )
    if bound_roles is not None:
        recorded_specific = True
        await record_audit(
            db,
            actor=current_user,
            request=request,
            category="user",
            action="user.roles.update",
            target_type="user",
            target_id=str(user.id),
            target_name=user.email,
            detail={
                "before_role": old_role,
                "after_role": user.role,
                "roles": [r["name"] for r in bound_roles],
            },
        )

    profile_changed = (
        user.name != old_name or user.email != old_email or password_updated
    )
    if profile_changed or not recorded_specific:
        await record_audit(
            db,
            actor=current_user,
            request=request,
            category="user",
            action="user.update",
            target_type="user",
            target_id=str(user.id),
            target_name=user.email,
            detail={
                "before": {"name": old_name, "email": old_email},
                "after": {"name": user.name, "email": user.email},
                "password_updated": password_updated,
                "revoked_sessions": revoked_sessions,
            },
        )

    resp = {
        "id": str(user.id),
        "email": user.email,
        "name": user.name,
        "role": user.role,
        "is_active": bool(user.is_active),
        "revoked_sessions": revoked_sessions,
    }
    if bound_roles is not None:
        resp["roles"] = bound_roles
    return resp


@router.delete("/users/{user_id}")
async def delete_user(
    user_id: str,
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_permission("settings.rbac")),
):
    from services.models import MonitoringTask, Notification, Project

    result = await db.execute(
        select(User).where(User.id == user_id)
    )
    user = result.scalar_one_or_none()
    if not user:
        raise HTTPException(status_code=404, detail="用户不存在")

    if str(user.id) == str(current_user.id):
        raise HTTPException(status_code=400, detail="不能删除当前正在登录的账号")

    if (
        bool(getattr(user, "is_active", True))
        and str(user.role or "").strip().lower() == UserRole.ADMIN.value
    ):
        other_admins = await _count_other_active_admins(db, str(user.id))
        if other_admins == 0:
            raise HTTPException(status_code=400, detail="系统至少需要保留一名启用状态的管理员")

    proj_exists = (
        await db.execute(select(Project.id).where(Project.user_id == user.id).limit(1))
    ).scalar_one_or_none()
    if proj_exists:
        raise HTTPException(status_code=400, detail="该用户下仍有关联项目，请先删除或转移项目后再删除用户")

    deleted_uid = str(user.id)
    deleted_email = user.email
    deleted_name = user.name
    deleted_role = user.role

    # 资讯中心属于全团队共享资产：删除离职成员时绝不连带清空其创建的监控任务与标讯，
    # 而是将监控任务归属权无缝转移给执行删除操作的当前管理员账号。
    transfer_res = await db.execute(
        sa_update(MonitoringTask)
        .where(MonitoringTask.user_id == user.id)
        .values(user_id=current_user.id)
    )
    transferred_monitor_tasks = int(transfer_res.rowcount or 0)
    await db.execute(sa_delete(Notification).where(Notification.user_id == user.id))
    await db.execute(sa_delete(UserSession).where(UserSession.user_id == user.id))
    await db.execute(sa_delete(UserIdentity).where(UserIdentity.user_id == user.id))
    await db.execute(
        sa_delete(RBACUserRole).where(
            RBACUserRole.user_id == user.id
        )
    )
    await db.delete(user)
    await db.flush()
    await record_audit(
        db,
        actor=current_user,
        request=request,
        category="user",
        action="user.delete",
        target_type="user",
        target_id=deleted_uid,
        target_name=deleted_email,
        detail={
            "name": deleted_name,
            "role": deleted_role,
            "transferred_monitor_tasks": transferred_monitor_tasks,
        },
    )
    return {"success": True}


@router.delete("/users/{user_id}/identities/{provider}")
async def unbind_user_identity(
    user_id: str,
    provider: str,
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    from services.routers.auth import revoke_user_sessions

    result = await db.execute(select(User).where(User.id == user_id))
    user = result.scalar_one_or_none()
    if not user:
        raise HTTPException(status_code=404, detail="用户不存在")

    cleaned_provider = (provider or "").strip().lower()
    del_res = await db.execute(
        sa_delete(UserIdentity).where(
            UserIdentity.user_id == user.id,
            UserIdentity.provider == cleaned_provider,
        )
    )
    if not del_res.rowcount:
        raise HTTPException(status_code=404, detail="未找到对应的第三方登录绑定")
    revoked_count = await revoke_user_sessions(db, str(user.id))
    await db.flush()
    await record_audit(
        db,
        actor=current_user,
        request=request,
        category="user",
        action="user.identity.unbind",
        target_type="user",
        target_id=str(user.id),
        target_name=user.email,
        detail={"provider": cleaned_provider, "revoked_sessions": revoked_count},
    )
    return {"success": True, "revoked_sessions": revoked_count}


@router.post("/users/{user_id}/roles")
async def assign_roles(
    user_id: str,
    data: RoleAssign,
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    result = await db.execute(
        select(User).where(User.id == user_id)
    )
    user = result.scalar_one_or_none()
    if not user:
        raise HTTPException(status_code=404, detail="用户不存在")

    old_role = user.role
    added_roles: list[str] = []
    for rid_str in data.role_ids:
        role_result = await db.execute(
            select(RBACRole).where(RBACRole.id == rid_str)
        )
        role_obj = role_result.scalar_one_or_none()
        if not role_obj:
            continue

        existing = await db.execute(
            select(RBACUserRole).where(
                RBACUserRole.user_id == user_id,
                RBACUserRole.role_id == rid_str,
            )
        )
        if existing.scalar_one_or_none():
            continue

        db.add(
            RBACUserRole(
                user_id=user_id,
                role_id=rid_str,
            )
        )
        added_roles.append(role_obj.name)

    await db.flush()
    await _sync_primary_user_role(db, user)
    await db.flush()
    await record_audit(
        db,
        actor=current_user,
        request=request,
        category="user",
        action="user.roles.update",
        target_type="user",
        target_id=str(user.id),
        target_name=user.email,
        detail={
            "operation": "assign",
            "added_roles": added_roles,
            "before_role": old_role,
            "after_role": user.role,
        },
    )
    return {"success": True, "role": user.role}


@router.delete("/users/{user_id}/roles/{role_id}")
async def remove_role(
    user_id: str,
    role_id: str,
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    user = (
        await db.execute(select(User).where(User.id == user_id))
    ).scalar_one_or_none()
    role = (
        await db.execute(select(RBACRole).where(RBACRole.id == role_id))
    ).scalar_one_or_none()
    if (
        user
        and role
        and role.name == UserRole.ADMIN.value
        and bool(getattr(user, "is_active", True))
    ):
        other_admins = await _count_other_active_admins(db, str(user.id))
        if other_admins == 0:
            raise HTTPException(status_code=400, detail="系统至少需要保留一名启用状态的管理员")

    old_role = user.role if user else ""
    await db.execute(
        sa_delete(RBACUserRole).where(
            RBACUserRole.user_id == user_id,
            RBACUserRole.role_id == role_id,
        )
    )
    await db.flush()
    if user:
        await _sync_primary_user_role(db, user)
        await db.flush()
    await record_audit(
        db,
        actor=current_user,
        request=request,
        category="user",
        action="user.roles.update",
        target_type="user",
        target_id=str(user_id),
        target_name=user.email if user else str(user_id),
        detail={
            "operation": "remove",
            "removed_role": role.name if role else str(role_id),
            "before_role": old_role,
            "after_role": user.role if user else "",
        },
    )
    return {"success": True}


@router.post("/check-permission")
async def check_permission(
    data: PermissionCheck, db: AsyncSession = Depends(get_db)
):
    user_id = data.user_id

    user_result = await db.execute(
        select(User).where(User.id == user_id)
    )
    user = user_result.scalar_one_or_none()
    if not user:
        raise HTTPException(status_code=404, detail="用户不存在")

    has_perm = await check_user_permission(user_id, data.permission_code, db)

    return {
        "has_permission": has_perm,
        "permission_code": data.permission_code,
    }


@router.post("/init")
async def init_rbac(db: AsyncSession = Depends(get_db)):
    return await seed_rbac_defaults(db)


def _get_configured_admin_credentials() -> tuple[str, str, str]:
    """从环境变量 / .env 读取团队服务端管理员账号配置（不提供硬编码默认弱密码）。"""
    email = (os.environ.get("BMP_ADMIN_EMAIL") or "").strip()
    password = (os.environ.get("BMP_ADMIN_PASSWORD") or "").strip()
    name = (os.environ.get("BMP_ADMIN_NAME") or "").strip() or "系统管理员"
    return email, password, name


async def _ensure_admin_role_binding(
    db: AsyncSession,
    user_id: str,
    admin_role: RBACRole | None,
) -> None:
    if not admin_role:
        return
    existing_binding = (
        await db.execute(
            select(RBACUserRole).where(
                RBACUserRole.user_id == user_id,
                RBACUserRole.role_id == admin_role.id,
            )
        )
    ).scalar_one_or_none()
    if not existing_binding:
        db.add(RBACUserRole(user_id=user_id, role_id=admin_role.id))


async def seed_rbac_defaults(db: AsyncSession) -> dict:
    """幂等初始化 RBAC 默认角色/权限，并按运行模式初始化管理员账号。

    - 团队服务端模式（auth_required=True）：严格读取 .env 中的 BMP_ADMIN_EMAIL 与
      BMP_ADMIN_PASSWORD 初始化管理员，不再创建硬编码默认账号密码；已有带密码管理员
      的环境绝不覆盖。
    - 本地单机免登录模式（auth_required=False）：若显式配置了 BMP_ADMIN_EMAIL 与
      BMP_ADMIN_PASSWORD 则按配置创建，否则在空库时仅创建无密码本地用户供外键关联。
    """
    removed_permissions: list[str] = []
    deprecated_rows = (
        await db.execute(
            select(RBACPermission.id, RBACPermission.code).where(
                RBACPermission.code.in_(_DEPRECATED_PERMISSION_CODES)
            )
        )
    ).all()
    if deprecated_rows:
        deprecated_ids = [row[0] for row in deprecated_rows]
        removed_permissions = sorted(str(row[1]) for row in deprecated_rows)
        await db.execute(
            sa_delete(RBACRolePermission).where(
                RBACRolePermission.permission_id.in_(deprecated_ids)
            )
        )
        await db.execute(
            sa_delete(RBACPermission).where(
                RBACPermission.id.in_(deprecated_ids)
            )
        )
        await db.flush()

    perm_map: dict[str, str] = {}
    newly_created_codes: set[str] = set()

    for category, perms in DEFAULT_PERMISSIONS.items():
        for code, name in perms:
            existing = await db.execute(
                select(RBACPermission).where(RBACPermission.code == code)
            )
            perm = existing.scalar_one_or_none()
            if perm:
                if perm.name != name:
                    perm.name = name
                if perm.category != category:
                    perm.category = category
                perm_map[code] = perm.id
            else:
                perm = RBACPermission(
                    code=code,
                    name=name,
                    category=category,
                )
                db.add(perm)
                await db.flush()
                perm_map[code] = perm.id
                newly_created_codes.add(code)

    for role_name, role_def in DEFAULT_ROLES.items():
        existing = await db.execute(
            select(RBACRole).where(RBACRole.name == role_name)
        )
        role = existing.scalar_one_or_none()
        role_newly_created = False
        default_desc = str(role_def.get("description") or "")
        default_is_system = bool(role_def.get("is_system", False))
        if not role:
            role = RBACRole(
                name=role_name,
                display_name=role_def["display_name"],
                description=default_desc,
                is_system=default_is_system,
            )
            db.add(role)
            await db.flush()
            role_newly_created = True
        else:
            if default_is_system and not role.is_system:
                role.is_system = True
            if default_desc and not (role.description or "").strip():
                role.description = default_desc

        is_all_role = role_def.get("permissions") == "ALL"
        if is_all_role:
            default_codes = list(perm_map.keys())
        elif "excluded" in role_def:
            excluded_codes = set(role_def["excluded"])
            default_codes = [
                code for code in perm_map
                if code not in excluded_codes
            ]
        else:
            explicit_codes = role_def.get("permissions", [])
            default_codes = [
                code for code in explicit_codes if code in perm_map
            ]

        # 增量同步语义：
        # 1) admin（ALL）每次启动仍补齐全部权限，防止误操作导致管理员锁死；
        # 2) 非 admin 角色仅在「角色本轮新建」时授予全部默认权限，或在「权限本轮新建」时仅增量授予新权限，
        #    避免管理员手工取消勾选的存量默认权限在重启后被静默复活。
        if is_all_role or role_newly_created:
            codes_to_grant = default_codes
        else:
            codes_to_grant = [c for c in default_codes if c in newly_created_codes]

        for code in codes_to_grant:
            pid = perm_map[code]
            existing_rp = await db.execute(
                select(RBACRolePermission).where(
                    RBACRolePermission.role_id == role.id,
                    RBACRolePermission.permission_id == pid,
                )
            )
            if not existing_rp.scalar_one_or_none():
                db.add(
                    RBACRolePermission(
                        role_id=role.id,
                        permission_id=pid,
                    )
                )

    await db.flush()

    admin_role = (
        await db.execute(select(RBACRole).where(RBACRole.name == UserRole.ADMIN.value))
    ).scalar_one_or_none()
    member_role = (
        await db.execute(select(RBACRole).where(RBACRole.name == UserRole.MEMBER.value))
    ).scalar_one_or_none()

    # 幂等迁移存量旧角色（project_manager / writer / reviewer -> member）
    migrated_roles: list[str] = []
    legacy_roles = (
        await db.execute(
            select(RBACRole).where(RBACRole.name.in_(_LEGACY_ROLE_NAMES))
        )
    ).scalars().all()
    if legacy_roles:
        legacy_role_ids = [r.id for r in legacy_roles]
        migrated_roles = sorted(str(r.name) for r in legacy_roles)
        legacy_user_rows = (
            await db.execute(
                select(RBACUserRole.user_id)
                .where(RBACUserRole.role_id.in_(legacy_role_ids))
                .distinct()
            )
        ).all()
        legacy_user_ids = [str(row[0]) for row in legacy_user_rows if row[0]]

        if legacy_user_ids and member_role is not None:
            protected_role_ids = [member_role.id]
            if admin_role is not None:
                protected_role_ids.append(admin_role.id)
            already_bound_rows = (
                await db.execute(
                    select(RBACUserRole.user_id)
                    .where(
                        RBACUserRole.user_id.in_(legacy_user_ids),
                        RBACUserRole.role_id.in_(protected_role_ids),
                    )
                    .distinct()
                )
            ).all()
            already_bound_ids = {str(row[0]) for row in already_bound_rows if row[0]}
            for uid in legacy_user_ids:
                if uid not in already_bound_ids:
                    db.add(RBACUserRole(user_id=uid, role_id=member_role.id))

        await db.execute(
            sa_delete(RBACRolePermission).where(
                RBACRolePermission.role_id.in_(legacy_role_ids)
            )
        )
        await db.execute(
            sa_delete(RBACUserRole).where(
                RBACUserRole.role_id.in_(legacy_role_ids)
            )
        )
        await db.execute(
            sa_delete(RBACRole).where(RBACRole.id.in_(legacy_role_ids))
        )
        await db.flush()

    # 将旧角色字符串或空值的非管理员用户的 User.role 统一归一化为 member
    rbac_admin_user_ids: set[str] = set()
    if admin_role is not None:
        admin_ur_rows = (
            await db.execute(
                select(RBACUserRole.user_id).where(RBACUserRole.role_id == admin_role.id)
            )
        ).all()
        rbac_admin_user_ids = {str(row[0]) for row in admin_ur_rows if row[0]}

    stale_users = (
        await db.execute(
            select(User).where(
                or_(
                    User.role.in_((*_LEGACY_ROLE_NAMES, "")),
                    User.role.is_(None),
                )
            )
        )
    ).scalars().all()
    for stale_user in stale_users:
        if str(stale_user.id) not in rbac_admin_user_ids:
            stale_user.role = UserRole.MEMBER.value
    if stale_users:
        await db.flush()

    auth_required = get_settings().is_auth_required()
    admin_email, admin_password, admin_name = _get_configured_admin_credentials()

    any_user = (await db.execute(select(User.id).limit(1))).scalar_one_or_none()
    admin_users = (
        await db.execute(select(User).where(User.role == UserRole.ADMIN.value))
    ).scalars().all()
    active_admin_ids = [
        str(u.id) for u in admin_users if bool(getattr(u, "is_active", True))
    ]
    sso_admin_ids: set[str] = set()
    if active_admin_ids:
        sso_rows = (
            await db.execute(
                select(UserIdentity.user_id)
                .where(UserIdentity.user_id.in_(active_admin_ids))
                .distinct()
            )
        ).all()
        sso_admin_ids = {str(r[0]) for r in sso_rows}
    # 存在任意启用状态的管理员（带本地密码或已绑定飞书等 SSO 身份），即视为已有可用管理员
    has_usable_admin = any(
        bool(getattr(u, "is_active", True))
        and (bool((u.password_hash or "").strip()) or str(u.id) in sso_admin_ids)
        for u in admin_users
    )

    admin_seeded = False
    admin_config_missing = False

    if admin_email and admin_password:
        # 仅在尚无可用管理员时按 .env 初始化；已有本地密码管理员或飞书管理员的环境不再覆写或重建
        if not has_usable_admin:
            from core.security import hash_password

            existing_by_email = (
                await db.execute(select(User).where(User.email == admin_email))
            ).scalar_one_or_none()
            if existing_by_email:
                if not (existing_by_email.password_hash or "").strip():
                    existing_by_email.password_hash = hash_password(admin_password)
                    existing_by_email.role = UserRole.ADMIN.value
                    if not existing_by_email.name or existing_by_email.name == "本地用户":
                        existing_by_email.name = admin_name
                    await db.flush()
                    await _ensure_admin_role_binding(db, existing_by_email.id, admin_role)
                    admin_seeded = True
                    logger.info("已按 .env 配置启用管理员账号: %s", admin_email)
            else:
                admin_user = User(
                    email=admin_email,
                    name=admin_name,
                    role=UserRole.ADMIN.value,
                    password_hash=hash_password(admin_password),
                )
                db.add(admin_user)
                await db.flush()
                await _ensure_admin_role_binding(db, admin_user.id, admin_role)
                admin_seeded = True
                logger.info("已按 .env 配置创建管理员账号: %s", admin_email)
    elif auth_required:
        if not has_usable_admin:
            admin_config_missing = True
            logger.warning(
                "服务端鉴权模式未在 .env 中同时配置 BMP_ADMIN_EMAIL 与 BMP_ADMIN_PASSWORD，"
                "已跳过初始管理员创建；请在 .env 中配置后重启服务"
            )
    elif any_user is None:
        # 单机免登录模式空库：创建无密码本地用户用于项目外键归属，不写入任何默认口令
        local_email = admin_email or "admin@bidmaster.pro"
        local_user = User(
            email=local_email,
            name="本地用户",
            role=UserRole.ADMIN.value,
            password_hash="",
        )
        db.add(local_user)
        await db.flush()
        await _ensure_admin_role_binding(db, local_user.id, admin_role)
        admin_seeded = True

    await db.commit()

    return {
        "success": True,
        "message": "RBAC默认角色和权限初始化完成",
        "permissions_count": len(perm_map),
        "new_permissions": sorted(newly_created_codes),
        "removed_permissions": removed_permissions,
        "migrated_roles": migrated_roles,
        "roles_count": len(DEFAULT_ROLES),
        "admin_seeded": admin_seeded,
        "admin_config_missing": admin_config_missing,
    }
