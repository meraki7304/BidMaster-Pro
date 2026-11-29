from __future__ import annotations

import os
from collections import defaultdict

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy import select, delete as sa_delete
from sqlalchemy.ext.asyncio import AsyncSession

from services.database import get_db
from services.middleware.rbac_middleware import require_permission
from services.models import (
    User,
    UserRole,
    RBACRole,
    RBACPermission,
    RBACUserRole,
    RBACRolePermission,
)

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
        ("project.read", "查看项目"),
        ("project.update", "更新项目"),
        ("project.delete", "删除项目"),
    ],
    "interpret": [
        ("interpret.upload", "上传招标文件"),
        ("interpret.parse", "解析招标文件"),
        ("interpret.view", "查看解读结果"),
    ],
    "generate": [
        ("generate.outline", "生成大纲"),
        ("generate.content", "生成正文"),
        ("generate.review", "审核内容"),
    ],
    "check": [
        ("check.run", "执行检查"),
        ("check.export", "导出检查结果"),
        ("check.report", "生成检查报告"),
    ],
    "format": [
        ("format.run", "执行格式化"),
        ("format.template", "管理模板"),
        ("format.config", "配置格式化"),
    ],
    "news": [
        ("news.monitor", "监控资讯"),
        ("news.view", "查看资讯"),
        ("news.manage", "管理资讯"),
    ],
    "knowledge": [
        ("knowledge.create", "创建知识库"),
        ("knowledge.upload", "上传知识文档"),
        ("knowledge.search", "搜索知识库"),
        ("knowledge.delete", "删除知识库"),
    ],
    "settings": [
        ("settings.view", "查看设置"),
        ("settings.llm", "配置LLM"),
        ("settings.agent", "配置Agent"),
        ("settings.rbac", "管理权限"),
    ],
}

DEFAULT_ROLES = {
    "admin": {
        "display_name": "管理员",
        "is_system": True,
        "permissions": "ALL",
    },
    "project_manager": {
        "display_name": "项目经理",
        "is_system": False,
        "excluded": ["settings.rbac", "settings.agent"],
    },
    "writer": {
        "display_name": "撰写员",
        "is_system": False,
        "permissions": [
            "project.create", "project.read", "project.update",
            "interpret.upload", "interpret.parse", "interpret.view",
            "generate.outline", "generate.content", "generate.review",
            "check.run", "check.export",
            "format.run",
            "knowledge.search",
        ],
    },
    "reviewer": {
        "display_name": "审核员",
        "is_system": False,
        "permissions": [
            "project.read",
            "interpret.view",
            "generate.review",
            "check.run", "check.export", "check.report",
            "format.run",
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
async def create_role(data: RoleCreate, db: AsyncSession = Depends(get_db)):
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
    return {
        "id": str(role.id),
        "name": role.name,
        "display_name": role.display_name,
    }


@router.put("/roles/{role_id}")
async def update_role(
    role_id: str, data: RoleUpdate, db: AsyncSession = Depends(get_db)
):
    result = await db.execute(
        select(RBACRole).where(RBACRole.id == role_id)
    )
    role = result.scalar_one_or_none()
    if not role:
        raise HTTPException(status_code=404, detail="角色不存在")

    if data.display_name is not None:
        role.display_name = data.display_name
    if data.description is not None:
        role.description = data.description
    await db.flush()

    return {
        "id": str(role.id),
        "name": role.name,
        "display_name": role.display_name,
        "description": role.description,
    }


@router.delete("/roles/{role_id}")
async def delete_role(role_id: str, db: AsyncSession = Depends(get_db)):
    result = await db.execute(
        select(RBACRole).where(RBACRole.id == role_id)
    )
    role = result.scalar_one_or_none()
    if not role:
        raise HTTPException(status_code=404, detail="角色不存在")
    if role.is_system:
        raise HTTPException(status_code=400, detail="系统角色不可删除")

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
    role_id: str, data: PermissionAssign, db: AsyncSession = Depends(get_db)
):
    result = await db.execute(
        select(RBACRole).where(RBACRole.id == role_id)
    )
    role = result.scalar_one_or_none()
    if not role:
        raise HTTPException(status_code=404, detail="角色不存在")

    for pid_str in data.permission_ids:
        perm_result = await db.execute(
            select(RBACPermission).where(
                RBACPermission.id == pid_str
            )
        )
        if not perm_result.scalar_one_or_none():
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

    await db.flush()
    return {"success": True}


@router.delete("/roles/{role_id}/permissions/{permission_id}")
async def remove_permission(
    role_id: str, permission_id: str, db: AsyncSession = Depends(get_db)
):
    await db.execute(
        sa_delete(RBACRolePermission).where(
            RBACRolePermission.role_id == role_id,
            RBACRolePermission.permission_id == permission_id,
        )
    )
    await db.flush()
    return {"success": True}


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

    return {
        "users": [
            {
                "id": str(u.id),
                "email": u.email,
                "name": u.name,
                "avatar": u.avatar,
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
async def create_user(data: UserCreate, db: AsyncSession = Depends(get_db)):
    email = data.email.strip()
    name = data.name.strip()
    if not email or not name:
        raise HTTPException(status_code=400, detail="姓名和邮箱不能为空")

    existing = await db.execute(
        select(User).where(User.email == email)
    )
    if existing.scalar_one_or_none():
        raise HTTPException(status_code=400, detail="邮箱已存在")

    pw_hash = _hash_password(data.password) if data.password else None
    user = User(
        email=email,
        name=name,
        password_hash=pw_hash,
    )
    db.add(user)
    await db.flush()

    bound_roles: list[dict] = []
    if data.role_ids is not None:
        bound_roles = await _sync_user_roles(db, str(user.id), data.role_ids)
    elif data.role_name:
        role_result = await db.execute(
            select(RBACRole).where(RBACRole.name == data.role_name)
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

    return {
        "id": str(user.id),
        "email": user.email,
        "name": user.name,
        "roles": bound_roles,
    }


@router.put("/users/{user_id}")
async def update_user(
    user_id: str, data: UserUpdate, db: AsyncSession = Depends(get_db)
):
    result = await db.execute(
        select(User).where(User.id == user_id)
    )
    user = result.scalar_one_or_none()
    if not user:
        raise HTTPException(status_code=404, detail="用户不存在")

    if data.name is not None:
        cleaned_name = data.name.strip()
        if not cleaned_name:
            raise HTTPException(status_code=400, detail="姓名不能为空")
        user.name = cleaned_name
    if data.email is not None:
        cleaned_email = data.email.strip()
        if not cleaned_email:
            raise HTTPException(status_code=400, detail="邮箱不能为空")
        existing = await db.execute(
            select(User).where(User.email == cleaned_email, User.id != user.id)
        )
        if existing.scalar_one_or_none():
            raise HTTPException(status_code=400, detail="邮箱已被使用")
        user.email = cleaned_email
    if data.password:
        user.password_hash = _hash_password(data.password)

    bound_roles: list[dict] | None = None
    if data.role_ids is not None:
        bound_roles = await _sync_user_roles(db, str(user.id), data.role_ids)
    else:
        await db.flush()

    resp = {
        "id": str(user.id),
        "email": user.email,
        "name": user.name,
    }
    if bound_roles is not None:
        resp["roles"] = bound_roles
    return resp


@router.delete("/users/{user_id}")
async def delete_user(user_id: str, db: AsyncSession = Depends(get_db)):
    from services.models import CrawlResult, MonitoringTask, Notification, Project

    result = await db.execute(
        select(User).where(User.id == user_id)
    )
    user = result.scalar_one_or_none()
    if not user:
        raise HTTPException(status_code=404, detail="用户不存在")

    proj_exists = (
        await db.execute(select(Project.id).where(Project.user_id == user.id).limit(1))
    ).scalar_one_or_none()
    if proj_exists:
        raise HTTPException(status_code=400, detail="该用户下仍有关联项目，请先删除或转移项目后再删除用户")

    task_ids = [
        row[0]
        for row in (
            await db.execute(select(MonitoringTask.id).where(MonitoringTask.user_id == user.id))
        ).all()
    ]
    if task_ids:
        await db.execute(sa_delete(CrawlResult).where(CrawlResult.task_id.in_(task_ids)))
        await db.execute(sa_delete(MonitoringTask).where(MonitoringTask.user_id == user.id))
    await db.execute(sa_delete(Notification).where(Notification.user_id == user.id))
    await db.execute(
        sa_delete(RBACUserRole).where(
            RBACUserRole.user_id == user.id
        )
    )
    await db.delete(user)
    await db.flush()
    return {"success": True}


@router.post("/users/{user_id}/roles")
async def assign_roles(
    user_id: str, data: RoleAssign, db: AsyncSession = Depends(get_db)
):
    result = await db.execute(
        select(User).where(User.id == user_id)
    )
    if not result.scalar_one_or_none():
        raise HTTPException(status_code=404, detail="用户不存在")

    for rid_str in data.role_ids:
        role_result = await db.execute(
            select(RBACRole).where(RBACRole.id == rid_str)
        )
        if not role_result.scalar_one_or_none():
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

    await db.flush()
    return {"success": True}


@router.delete("/users/{user_id}/roles/{role_id}")
async def remove_role(
    user_id: str, role_id: str, db: AsyncSession = Depends(get_db)
):
    await db.execute(
        sa_delete(RBACUserRole).where(
            RBACUserRole.user_id == user_id,
            RBACUserRole.role_id == role_id,
        )
    )
    await db.flush()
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

    perm_result = await db.execute(
        select(RBACPermission).where(RBACPermission.code == data.permission_code)
    )
    perm = perm_result.scalar_one_or_none()
    if not perm:
        return {"has_permission": False, "permission_code": data.permission_code}

    ur_result = await db.execute(
        select(RBACUserRole.role_id).where(RBACUserRole.user_id == user_id)
    )
    role_ids = [row[0] for row in ur_result.all()]

    if not role_ids:
        return {"has_permission": False, "permission_code": data.permission_code}

    rp_result = await db.execute(
        select(RBACRolePermission).where(
            RBACRolePermission.role_id.in_(role_ids),
            RBACRolePermission.permission_id == perm.id,
        )
    )
    has_perm = rp_result.scalar_one_or_none() is not None

    return {
        "has_permission": has_perm,
        "permission_code": data.permission_code,
    }


@router.post("/init")
async def init_rbac(db: AsyncSession = Depends(get_db)):
    return await seed_rbac_defaults(db)


async def seed_rbac_defaults(db: AsyncSession) -> dict:
    """幂等初始化 RBAC 默认角色/权限；全新库（无任何用户）时补种默认管理员。

    服务启动 lifespan 与 POST /api/rbac/init 共用，保证新环境开箱可登录。
    """
    perm_map: dict[str, str] = {}

    for category, perms in DEFAULT_PERMISSIONS.items():
        for code, name in perms:
            existing = await db.execute(
                select(RBACPermission).where(RBACPermission.code == code)
            )
            perm = existing.scalar_one_or_none()
            if perm:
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

    all_perm_ids = list(perm_map.values())

    for role_name, role_def in DEFAULT_ROLES.items():
        existing = await db.execute(
            select(RBACRole).where(RBACRole.name == role_name)
        )
        role = existing.scalar_one_or_none()
        if not role:
            role = RBACRole(
                name=role_name,
                display_name=role_def["display_name"],
                is_system=role_def.get("is_system", False),
            )
            db.add(role)
            await db.flush()

        if role_def.get("permissions") == "ALL":
            target_perm_ids = all_perm_ids
        elif "excluded" in role_def:
            excluded_codes = set(role_def["excluded"])
            target_perm_ids = [
                pid for code, pid in perm_map.items()
                if code not in excluded_codes
            ]
        else:
            explicit_codes = role_def.get("permissions", [])
            target_perm_ids = [
                perm_map[code] for code in explicit_codes if code in perm_map
            ]

        for pid in target_perm_ids:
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

    admin_seeded = False
    # 全新库（无任何用户）时补种默认管理员，避免"无法登录→无法初始化"死锁；
    # 已有用户的环境绝不覆盖
    users_result = await db.execute(select(User).limit(1))
    if users_result.scalar_one_or_none() is None:
        from core.security import hash_password

        admin_password = os.environ.get("BMP_ADMIN_PASSWORD", "admin123")
        admin_user = User(
            email="admin@bidmaster.pro",
            name="系统管理员",
            role=UserRole.ADMIN.value,
            password_hash=hash_password(admin_password),
        )
        db.add(admin_user)
        await db.flush()
        admin_role = (
            await db.execute(select(RBACRole).where(RBACRole.name == "admin"))
        ).scalar_one_or_none()
        if admin_role:
            db.add(RBACUserRole(user_id=admin_user.id, role_id=admin_role.id))
        admin_seeded = True

    await db.commit()

    return {
        "success": True,
        "message": "RBAC默认角色和权限初始化完成",
        "permissions_count": len(perm_map),
        "roles_count": len(DEFAULT_ROLES),
        "admin_seeded": admin_seeded,
    }
