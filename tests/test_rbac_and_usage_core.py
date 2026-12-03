"""RBAC 鉴权内核、增量种子与废弃权限清理、ModelPrice 模型、全链路用量归因与审计日志核心单测（v2）。"""

from __future__ import annotations

import asyncio
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from fastapi import HTTPException
from sqlalchemy import delete as sa_delete, select, text
from sqlalchemy.exc import IntegrityError

from core.llm_gateway.gateway import LLMGateway
from core.settings import reset_settings
from core.task_manager import TaskManager, ensure_task_access
from core.usage_context import (
    USAGE_CTX,
    current_usage_context,
    register_usage_sink,
    scene_from_path,
    usage_scope,
)
from core.usage_tracker import record_llm_usage, reset_usage_tracker_cache
from services.audit import (
    clear_audit_dedupe_cache,
    extract_client_meta,
    record_audit,
    record_audit_detached,
    redact_sensitive_detail,
)
from services.database import async_session, close_db, get_engine, init_db
from services.llm_factory import AgentLLMConfig, AgentScopedLLM
from services.middleware.rbac_middleware import (
    ADMIN_IMPLIED_BY,
    check_user_permission,
    get_user_permission_codes,
    has_permission,
    load_project_with_access,
    require_any_permission,
    require_permission,
)
from services.models import (
    AuditLog,
    ModelPrice,
    Project,
    RBACPermission,
    RBACRole,
    RBACRolePermission,
    RBACUserRole,
    UsageLog,
    User,
)
from services.routers.rbac import (
    DEFAULT_PERMISSIONS,
    _DEPRECATED_PERMISSION_CODES,
    seed_rbac_defaults,
)
from services.usage_log_writer import UsageLogWriter, get_usage_log_writer


def _make_fake_request(
    *,
    method: str = "GET",
    path: str = "/api/projects/",
    headers: dict[str, str] | None = None,
    client_host: str = "127.0.0.1",
):
    raw_headers = {k.lower(): v for k, v in (headers or {}).items()}

    class _CaseInsensitiveHeaders(dict):
        def get(self, key, default=None):
            return super().get(str(key).lower(), default)

    return SimpleNamespace(
        method=method,
        url=SimpleNamespace(path=path),
        headers=_CaseInsensitiveHeaders(raw_headers),
        query_params={},
        client=SimpleNamespace(host=client_host) if client_host else None,
    )


class RBACAndUsageCoreTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory()
        self._db_path = Path(self._tmpdir.name) / "test_core.db"
        self._env_backup = {
            k: os.environ.get(k)
            for k in (
                "BMP_DB_TYPE",
                "BMP_SQLITE_PATH",
                "BMP_DATABASE_URL",
                "BMP_DATA_DIR",
                "BMP_AUTH_ENABLED",
                "BMP_ADMIN_EMAIL",
                "BMP_ADMIN_PASSWORD",
                "DEBUG",
            )
        }
        os.environ["BMP_DB_TYPE"] = "sqlite"
        os.environ["BMP_SQLITE_PATH"] = str(self._db_path)
        os.environ["BMP_DATA_DIR"] = self._tmpdir.name
        os.environ.pop("BMP_DATABASE_URL", None)
        os.environ["BMP_AUTH_ENABLED"] = "true"
        os.environ["BMP_ADMIN_EMAIL"] = "admin@corp.test"
        os.environ["BMP_ADMIN_PASSWORD"] = "AdminPass#2026"
        os.environ["DEBUG"] = "false"

        reset_settings()
        reset_usage_tracker_cache()
        clear_audit_dedupe_cache()
        register_usage_sink(None)
        get_usage_log_writer().clear_buffer()
        USAGE_CTX.set(None)

        await close_db()
        await init_db()
        async with async_session()() as db:
            await seed_rbac_defaults(db)

    async def asyncTearDown(self) -> None:
        await get_usage_log_writer().stop()
        register_usage_sink(None)
        get_usage_log_writer().clear_buffer()
        clear_audit_dedupe_cache()
        USAGE_CTX.set(None)

        await close_db()
        for k, v in self._env_backup.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        reset_settings()
        reset_usage_tracker_cache()
        self._tmpdir.cleanup()

    async def _create_user_with_roles(
        self,
        db,
        *,
        email: str,
        name: str,
        role_names: list[str],
        primary_role: str = "member",
    ) -> User:
        user = User(email=email, name=name, role=primary_role, is_active=True)
        db.add(user)
        await db.flush()
        for rname in role_names:
            role = (
                await db.execute(select(RBACRole).where(RBACRole.name == rname))
            ).scalar_one()
            db.add(RBACUserRole(user_id=user.id, role_id=role.id))
        await db.flush()
        return user

    # ------------------------------------------------------------------
    # 1. 双角色极简 RBAC（admin + member）、22 有效码、增量同步防复活与 18 废弃码清理
    # ------------------------------------------------------------------
    async def test_rbac_v2_seven_codes_pm_three_codes_and_incremental_seed(self) -> None:
        async with async_session()() as db:
            perms = (await db.execute(select(RBACPermission))).scalars().all()
            perm_by_code = {p.code: p for p in perms}
            expected_all_codes = {
                code for items in DEFAULT_PERMISSIONS.values() for code, _ in items
            }
            self.assertEqual(len(expected_all_codes), 22)
            self.assertEqual(set(perm_by_code.keys()), expected_all_codes)

            expected_admin_codes = {code for code, _ in DEFAULT_PERMISSIONS["admin"]}
            self.assertEqual(len(expected_admin_codes), 7)
            self.assertEqual(
                expected_admin_codes,
                {
                    "admin.console.view",
                    "admin.projects.read",
                    "admin.projects.manage",
                    "admin.usage.read",
                    "admin.members.read",
                    "admin.sessions.manage",
                    "admin.audit.read",
                },
            )
            self.assertEqual(len(_DEPRECATED_PERMISSION_CODES), 18)
            for dep in _DEPRECATED_PERMISSION_CODES:
                self.assertNotIn(dep, perm_by_code)

            # 仅存在 admin 与 member 2 个系统内置角色，均不可删除且带描述
            roles = (await db.execute(select(RBACRole))).scalars().all()
            role_by_name = {r.name: r for r in roles}
            self.assertEqual(set(role_by_name.keys()), {"admin", "member"})
            for rname in ("admin", "member"):
                self.assertTrue(role_by_name[rname].is_system)
                self.assertTrue((role_by_name[rname].description or "").strip())

            # 校验 member 仅拥有 4 个基础码，绝不含 project.delete / news.manage / admin.*
            member_role = role_by_name["member"]
            member_perm_codes = set(
                (
                    await db.execute(
                        select(RBACPermission.code)
                        .join(RBACRolePermission, RBACRolePermission.permission_id == RBACPermission.id)
                        .where(RBACRolePermission.role_id == member_role.id)
                    )
                ).scalars().all()
            )
            self.assertEqual(
                member_perm_codes,
                {"project.create", "project.update", "knowledge.search", "company.read"},
            )
            self.assertNotIn("project.delete", member_perm_codes)
            self.assertNotIn("news.manage", member_perm_codes)
            self.assertFalse(any(c.startswith("admin.") for c in member_perm_codes))

            # 取消勾选 member 的 company.read 后再次 seed -> 绝不复活！
            await db.execute(
                sa_delete(RBACRolePermission).where(
                    RBACRolePermission.role_id == member_role.id,
                    RBACRolePermission.permission_id == perm_by_code["company.read"].id,
                )
            )
            # 同时移除 admin 的一项权限，验证 admin ALL 仍会自愈防锁死
            admin_role = role_by_name["admin"]
            await db.execute(
                sa_delete(RBACRolePermission).where(
                    RBACRolePermission.role_id == admin_role.id,
                    RBACRolePermission.permission_id == perm_by_code["admin.audit.read"].id,
                )
            )
            await db.commit()

            seed_res = await seed_rbac_defaults(db)
            self.assertEqual(seed_res["new_permissions"], [])
            self.assertEqual(seed_res["removed_permissions"], [])
            self.assertEqual(seed_res["migrated_roles"], [])

            member_codes_after = set(
                (
                    await db.execute(
                        select(RBACPermission.code)
                        .join(RBACRolePermission, RBACRolePermission.permission_id == RBACPermission.id)
                        .where(RBACRolePermission.role_id == member_role.id)
                    )
                ).scalars().all()
            )
            self.assertNotIn("company.read", member_codes_after)

            admin_codes_after = set(
                (
                    await db.execute(
                        select(RBACPermission.code)
                        .join(RBACRolePermission, RBACRolePermission.permission_id == RBACPermission.id)
                        .where(RBACRolePermission.role_id == admin_role.id)
                    )
                ).scalars().all()
            )
            self.assertIn("admin.audit.read", admin_codes_after)

            # 模拟存量库升级场景：删掉 knowledge.search（假装旧版不存在）且保持 company.read 未勾选
            await db.execute(
                sa_delete(RBACRolePermission).where(
                    RBACRolePermission.permission_id == perm_by_code["knowledge.search"].id
                )
            )
            await db.execute(
                sa_delete(RBACPermission).where(RBACPermission.code == "knowledge.search")
            )
            await db.commit()

            upgrade_res = await seed_rbac_defaults(db)
            self.assertEqual(upgrade_res["new_permissions"], ["knowledge.search"])
            member_codes_upgrade = set(
                (
                    await db.execute(
                        select(RBACPermission.code)
                        .join(RBACRolePermission, RBACRolePermission.permission_id == RBACPermission.id)
                        .where(RBACRolePermission.role_id == member_role.id)
                    )
                ).scalars().all()
            )
            self.assertIn("knowledge.search", member_codes_upgrade)
            self.assertNotIn("company.read", member_codes_upgrade)

    async def test_deprecated_permissions_cleanup_is_idempotent(self) -> None:
        async with async_session()() as db:
            admin_role = (
                await db.execute(select(RBACRole).where(RBACRole.name == "admin"))
            ).scalar_one()
            member_role = (
                await db.execute(select(RBACRole).where(RBACRole.name == "member"))
            ).scalar_one()

            # 模拟存量库中遗留的全部 18 个废弃权限码及其角色关联
            inserted_ids: list[str] = []
            for code in _DEPRECATED_PERMISSION_CODES:
                p = RBACPermission(code=code, name=f"legacy-{code}", category="legacy")
                db.add(p)
                await db.flush()
                inserted_ids.append(p.id)
                db.add(RBACRolePermission(role_id=admin_role.id, permission_id=p.id))
                db.add(RBACRolePermission(role_id=member_role.id, permission_id=p.id))
            await db.commit()

            # 首次 seed：彻底删除全部 18 个废弃权限及其角色关联
            res1 = await seed_rbac_defaults(db)
            self.assertEqual(
                res1["removed_permissions"],
                sorted(_DEPRECATED_PERMISSION_CODES),
            )
            remaining_perms = (
                await db.execute(
                    select(RBACPermission).where(
                        RBACPermission.code.in_(_DEPRECATED_PERMISSION_CODES)
                    )
                )
            ).scalars().all()
            self.assertEqual(remaining_perms, [])

            remaining_rps = (
                await db.execute(
                    select(RBACRolePermission).where(
                        RBACRolePermission.permission_id.in_(inserted_ids)
                    )
                )
            ).scalars().all()
            self.assertEqual(remaining_rps, [])

            # 二次 seed：幂等，不再报错且 removed_permissions 为空
            res2 = await seed_rbac_defaults(db)
            self.assertEqual(res2["removed_permissions"], [])

    async def test_legacy_roles_migration_to_member_is_idempotent(self) -> None:
        """验证存量旧角色（project_manager / writer / reviewer）无损幂等迁移至 member。"""
        async with async_session()() as db:
            admin_role = (
                await db.execute(select(RBACRole).where(RBACRole.name == "admin"))
            ).scalar_one()
            member_role = (
                await db.execute(select(RBACRole).where(RBACRole.name == "member"))
            ).scalar_one()
            # 模拟旧库中 admin 描述为空、member 被误设为非系统角色
            admin_role.description = ""
            member_role.is_system = False

            pm_role = RBACRole(name="project_manager", display_name="项目经理", is_system=False)
            writer_role = RBACRole(name="writer", display_name="撰写员", is_system=False)
            reviewer_role = RBACRole(name="reviewer", display_name="审核员", is_system=False)
            db.add_all([pm_role, writer_role, reviewer_role])
            await db.flush()

            perm_create = (
                await db.execute(select(RBACPermission).where(RBACPermission.code == "project.create"))
            ).scalar_one()
            for r in (pm_role, writer_role, reviewer_role):
                db.add(RBACRolePermission(role_id=r.id, permission_id=perm_create.id))

            u_pm = User(email="old_pm@corp.test", name="旧PM", role="project_manager", is_active=True)
            u_writer = User(email="old_writer@corp.test", name="旧撰写", role="writer", is_active=True)
            u_rev = User(email="old_rev@corp.test", name="旧审核", role="reviewer", is_active=True)
            u_dual = User(email="dual_admin@corp.test", name="双绑管理员", role="admin", is_active=True)
            u_blank = User(email="blank_role@corp.test", name="空角色用户", role="", is_active=True)
            db.add_all([u_pm, u_writer, u_rev, u_dual, u_blank])
            await db.flush()

            db.add_all(
                [
                    RBACUserRole(user_id=u_pm.id, role_id=pm_role.id),
                    RBACUserRole(user_id=u_writer.id, role_id=writer_role.id),
                    RBACUserRole(user_id=u_rev.id, role_id=reviewer_role.id),
                    RBACUserRole(user_id=u_dual.id, role_id=admin_role.id),
                    RBACUserRole(user_id=u_dual.id, role_id=writer_role.id),
                ]
            )
            await db.commit()

            # 首次迁移
            res1 = await seed_rbac_defaults(db)
            self.assertEqual(res1["migrated_roles"], ["project_manager", "reviewer", "writer"])

            # 旧角色与旧绑定已全部清理
            left_legacy_roles = (
                await db.execute(
                    select(RBACRole).where(RBACRole.name.in_(("project_manager", "writer", "reviewer")))
                )
            ).scalars().all()
            self.assertEqual(left_legacy_roles, [])

            # admin / member 系统标识与描述已同步到位
            await db.refresh(admin_role)
            await db.refresh(member_role)
            self.assertTrue(admin_role.is_system)
            self.assertTrue((admin_role.description or "").strip())
            self.assertTrue(member_role.is_system)

            # 旧非管理员用户已无缝落位到 member（RBAC 绑定 + User.role）
            for uid in (u_pm.id, u_writer.id, u_rev.id):
                u_row = (await db.execute(select(User).where(User.id == uid))).scalar_one()
                self.assertEqual(u_row.role, "member")
                rnames = set(
                    (
                        await db.execute(
                            select(RBACRole.name)
                            .join(RBACUserRole, RBACUserRole.role_id == RBACRole.id)
                            .where(RBACUserRole.user_id == uid)
                        )
                    ).scalars().all()
                )
                self.assertEqual(rnames, {"member"})

            # 同时绑了 admin 与 writer 的用户保留 admin，不额外叠加 member
            dual_row = (await db.execute(select(User).where(User.id == u_dual.id))).scalar_one()
            self.assertEqual(dual_row.role, "admin")
            dual_roles = set(
                (
                    await db.execute(
                        select(RBACRole.name)
                        .join(RBACUserRole, RBACUserRole.role_id == RBACRole.id)
                        .where(RBACUserRole.user_id == u_dual.id)
                    )
                ).scalars().all()
            )
            self.assertEqual(dual_roles, {"admin"})

            # 空角色字符串用户收敛为 member
            blank_row = (await db.execute(select(User).where(User.id == u_blank.id))).scalar_one()
            self.assertEqual(blank_row.role, "member")

            # 二次 seed 幂等
            res2 = await seed_rbac_defaults(db)
            self.assertEqual(res2["migrated_roles"], [])

    # ------------------------------------------------------------------
    # 2. 隐含权限（仅 2 条）、单次 JOIN 缓存、免登录放行与越权审计
    # ------------------------------------------------------------------
    async def test_implied_permissions_caching_auth_bypass_and_denied_audit(self) -> None:
        self.assertEqual(
            ADMIN_IMPLIED_BY,
            {
                "admin.projects.read": ("admin.projects.manage",),
                "admin.members.read": ("admin.sessions.manage",),
            },
        )
        async with async_session()() as db:
            custom_role = RBACRole(name="ops_manager", display_name="管理专员", is_system=False)
            db.add(custom_role)
            await db.flush()
            manage_codes = [
                "admin.projects.manage",
                "admin.sessions.manage",
            ]
            perms = (
                await db.execute(select(RBACPermission).where(RBACPermission.code.in_(manage_codes)))
            ).scalars().all()
            for p in perms:
                db.add(RBACRolePermission(role_id=custom_role.id, permission_id=p.id))

            ops_user = User(email="ops@corp.test", name="管理专员", role="member", is_active=True)
            db.add(ops_user)
            await db.flush()
            db.add(RBACUserRole(user_id=ops_user.id, role_id=custom_role.id))
            await db.commit()

            codes = await get_user_permission_codes(db, ops_user)
            self.assertEqual(codes, frozenset(manage_codes))
            self.assertIs(getattr(ops_user, "_bmp_perm_codes"), codes)

            # 仅有的 2 组隐含关系在 has_permission 与 check_user_permission 中均生效
            for read_code in ADMIN_IMPLIED_BY:
                self.assertTrue(await has_permission(db, ops_user, read_code), read_code)
                self.assertTrue(await check_user_permission(ops_user.id, read_code, db), read_code)
            self.assertFalse(await has_permission(db, ops_user, "admin.usage.read"))
            self.assertFalse(await has_permission(db, ops_user, "admin.audit.read"))
            self.assertFalse(await check_user_permission(ops_user.id, "admin.audit.read", db))

            # require_any_permission 命中隐含权限放行；未命中时 403 并写入去重审计
            req_ok = _make_fake_request(path="/api/admin/members", headers={"X-Real-IP": "10.1.2.3"})
            with patch(
                "services.middleware.rbac_middleware.get_current_user",
                new=AsyncMock(return_value=ops_user),
            ):
                dep_ok = require_any_permission("admin.members.read", "admin.audit.read")
                got_user = await dep_ok(req_ok, db)
                self.assertEqual(got_user.id, ops_user.id)

                dep_deny = require_permission("admin.audit.read")
                for _ in range(2):
                    with self.assertRaises(HTTPException) as ctx_err:
                        await dep_deny(req_ok, db)
                    self.assertEqual(ctx_err.exception.status_code, 403)

        # 验证 60s 去重仅写入 1 条 permission.denied 审计日志
        async with async_session()() as db:
            audits = (
                await db.execute(
                    select(AuditLog).where(
                        AuditLog.category == "system",
                        AuditLog.action == "permission.denied",
                    )
                )
            ).scalars().all()
            self.assertEqual(len(audits), 1)
            self.assertEqual(audits[0].result, "denied")
            self.assertEqual(audits[0].client_ip, "10.1.2.3")
            self.assertEqual(audits[0].target_id, "admin.audit.read")

        # 免登录模式下所有权限检查均全放行
        os.environ["BMP_AUTH_ENABLED"] = "false"
        reset_settings()
        async with async_session()() as db:
            member = await self._create_user_with_roles(
                db, email="m_local@corp.test", name="本地成员", role_names=["member"]
            )
            self.assertTrue(await has_permission(db, member, "admin.audit.read"))
            self.assertTrue(await has_permission(db, member, "admin.projects.manage"))

    # ------------------------------------------------------------------
    # 3. ModelPrice 模型建表与 (provider_id, model) 唯一约束
    # ------------------------------------------------------------------
    async def test_model_price_persistence_and_unique_constraint(self) -> None:
        async with async_session()() as db:
            p1 = ModelPrice(
                provider_id="deepseek",
                model="deepseek-chat",
                input_price_per_mtok=2.0,
                output_price_per_mtok=8.0,
                image_price=None,
                updated_by="admin-1",
            )
            db.add(p1)
            await db.commit()

            loaded = (
                await db.execute(
                    select(ModelPrice).where(
                        ModelPrice.provider_id == "deepseek",
                        ModelPrice.model == "deepseek-chat",
                    )
                )
            ).scalar_one()
            self.assertEqual(loaded.currency, "CNY")
            self.assertAlmostEqual(loaded.input_price_per_mtok, 2.0)
            self.assertAlmostEqual(loaded.output_price_per_mtok, 8.0)
            self.assertIsNone(loaded.image_price)

            db.add(
                ModelPrice(
                    provider_id="deepseek",
                    model="deepseek-chat",
                    input_price_per_mtok=3.0,
                )
            )
            with self.assertRaises(IntegrityError):
                await db.flush()
            await db.rollback()

    # ------------------------------------------------------------------
    # 4. load_project_with_access 读写分级 & ensure_task_access 纯 RBAC 判定
    # ------------------------------------------------------------------
    async def test_load_project_access_levels_and_task_access(self) -> None:
        async with async_session()() as db:
            owner = await self._create_user_with_roles(
                db, email="owner@corp.test", name="项目负责人", role_names=["member"], primary_role="member"
            )
            other_member = await self._create_user_with_roles(
                db, email="other@corp.test", name="其他成员", role_names=["member"], primary_role="member"
            )
            # 构造自定义只读审阅角色验证读写分级隔离
            readonly_role = RBACRole(name="readonly_reviewer", display_name="只读审阅员", is_system=False)
            db.add(readonly_role)
            await db.flush()
            read_perm = (
                await db.execute(select(RBACPermission).where(RBACPermission.code == "admin.projects.read"))
            ).scalar_one()
            db.add(RBACRolePermission(role_id=readonly_role.id, permission_id=read_perm.id))
            await db.flush()

            readonly_user = await self._create_user_with_roles(
                db,
                email="ro@corp.test",
                name="只读审阅员",
                role_names=["readonly_reviewer"],
                primary_role="member",
            )
            fake_admin = User(email="fakeadmin@corp.test", name="无权管理员", role="admin", is_active=True)
            db.add(fake_admin)

            rbac_admin = await self._create_user_with_roles(
                db, email="rbacadmin@corp.test", name="授权治理员", role_names=["admin"], primary_role="member"
            )

            proj = Project(user_id=owner.id, name="某省智慧交通标书项目")
            db.add(proj)
            await db.commit()

            # 本人读写均放行，且自动绑定 project_id/project_name 到 USAGE_CTX
            USAGE_CTX.set(None)
            loaded = await load_project_with_access(db, proj.id, owner, access="write")
            self.assertEqual(loaded.id, proj.id)
            ctx = current_usage_context()
            self.assertIsNotNone(ctx)
            self.assertEqual(ctx.project_id, proj.id)
            self.assertEqual(ctx.project_name, "某省智慧交通标书项目")

            # 非本人普通 member 读写均 403
            with self.assertRaises(HTTPException) as err_w:
                await load_project_with_access(db, proj.id, other_member, access="read")
            self.assertEqual(err_w.exception.status_code, 403)

            # 无 RBAC 权限的 fake_admin (user.role == 'admin') 同样被拒 403
            with self.assertRaises(HTTPException) as err_fa:
                await load_project_with_access(db, proj.id, fake_admin, access="read")
            self.assertEqual(err_fa.exception.status_code, 403)

            # 仅持 admin.projects.read 的只读角色：GET/HEAD 或显式 read 放行；POST/显式 write/无上下文 403
            with usage_scope(http_method="GET"):
                p_ro = await load_project_with_access(db, proj.id, readonly_user)
                self.assertEqual(p_ro.id, proj.id)
            with usage_scope(http_method="HEAD"):
                p_ro_h = await load_project_with_access(db, proj.id, readonly_user)
                self.assertEqual(p_ro_h.id, proj.id)
            with usage_scope(http_method="POST"):
                with self.assertRaises(HTTPException) as err_ro_post:
                    await load_project_with_access(db, proj.id, readonly_user)
                self.assertEqual(err_ro_post.exception.status_code, 403)
            USAGE_CTX.set(None)
            with self.assertRaises(HTTPException) as err_ro_noctx:
                await load_project_with_access(db, proj.id, readonly_user)
            self.assertEqual(err_ro_noctx.exception.status_code, 403)

            # RBAC 管理员读写均放行
            p_adm = await load_project_with_access(db, proj.id, rbac_admin, access="write")
            self.assertEqual(p_adm.id, proj.id)

            # ensure_task_access 验证（读分支仅认 admin.projects.read，无归属共享任务全员可读）
            tm = TaskManager.instance()
            task = tm.create_task("content_gen", owner_id=owner.id, project_id=proj.id)
            with usage_scope(http_method="GET"):
                await ensure_task_access(task, db, readonly_user)
            with usage_scope(http_method="POST"):
                with self.assertRaises(HTTPException) as err_cancel:
                    await ensure_task_access(task, db, readonly_user)
                self.assertEqual(err_cancel.exception.status_code, 403)
            # 无请求上下文时对齐 load_project_with_access，按保守 write 拒绝只读角色
            USAGE_CTX.set(None)
            with self.assertRaises(HTTPException) as err_noctx_task:
                await ensure_task_access(task, db, readonly_user)
            self.assertEqual(err_noctx_task.exception.status_code, 403)
            with usage_scope(http_method="GET"):
                with self.assertRaises(HTTPException) as err_fa_task:
                    await ensure_task_access(task, db, fake_admin)
                self.assertEqual(err_fa_task.exception.status_code, 403)
            with usage_scope(http_method="POST"):
                await ensure_task_access(task, db, rbac_admin)

            # owner_id=None 且 project_id=None 的共享资讯任务，任何登录普通成员均可轮询读取
            shared_task = tm.create_task("news_refresh_hot", owner_id=None, project_id=None)
            with usage_scope(http_method="GET"):
                await ensure_task_access(shared_task, db, other_member, access="read")

    # ------------------------------------------------------------------
    # 5. ContextVar 归因、三协议流式快照、TaskManager、AgentScopedLLM 与 UsageLogWriter
    # ------------------------------------------------------------------
    async def test_usage_context_streaming_taskmanager_and_writer_flush(self) -> None:
        self.assertEqual(scene_from_path("/api/interpret/123/parse"), "interpret")
        self.assertEqual(scene_from_path("/api/generate/p1/outline"), "generate")
        self.assertEqual(scene_from_path("/api/check/p1"), "check")
        self.assertEqual(scene_from_path("/api/format/p1/export"), "format")
        self.assertEqual(scene_from_path("/api/assistant/chat"), "assistant")
        self.assertEqual(scene_from_path("/api/knowledge/kb1"), "knowledge")
        self.assertEqual(scene_from_path("/api/company/profiles"), "company")
        self.assertEqual(scene_from_path("/api/ai-image/generate"), "ai_image")
        self.assertEqual(scene_from_path("/api/agent/run"), "agent")
        self.assertEqual(scene_from_path("/api/news/tasks"), "news")
        self.assertEqual(scene_from_path("/api/llm/test"), "settings_test")
        self.assertEqual(scene_from_path("/api/unknown/x"), "other")

        # 确认 core.usage_context 已彻底移除配额符号
        import core.usage_context as uc

        self.assertFalse(hasattr(uc, "QuotaExceededError"))
        self.assertFalse(hasattr(uc, "enforce_quota"))
        self.assertFalse(hasattr(uc, "register_quota_guard"))

        writer = UsageLogWriter(flush_interval_seconds=60.0, batch_size=50)
        await writer.start()
        try:
            # 5.1 OpenAI 流式生成器在外部上下文切换后仍归因到发起方快照
            gw = LLMGateway(
                {
                    "protocol": "openai",
                    "default_model": "gpt-4o-mini",
                    "provider_id": "openai",
                    "provider_name": "OpenAI",
                    "providers": [{"api_key": "sk-test", "api_base": "https://api.openai.com/v1"}],
                }
            )

            async def _fake_openai_chunks():
                yield SimpleNamespace(
                    choices=[SimpleNamespace(delta=SimpleNamespace(content="你好"))],
                    usage=None,
                )
                yield SimpleNamespace(
                    choices=[SimpleNamespace(delta=SimpleNamespace(content="世界"))],
                    usage=SimpleNamespace(prompt_tokens=120, completion_tokens=30, total_tokens=150),
                )

            fake_client = SimpleNamespace(
                chat=SimpleNamespace(
                    completions=SimpleNamespace(
                        create=AsyncMock(return_value=_fake_openai_chunks())
                    )
                )
            )
            gw._client = fake_client

            with usage_scope(
                user_id="user-stream-1",
                user_name="张三",
                project_id="proj-stream-1",
                project_name="医院信息化标书",
                scene="generate",
                source="api",
            ):
                stream_gen = await gw.chat(
                    messages=[{"role": "user", "content": "写一段摘要"}],
                    stream=True,
                )

            with usage_scope(user_id="user-other-999", user_name="李四", scene="other"):
                chunks = [c async for c in stream_gen]
            self.assertEqual("".join(chunks), "你好世界")

            # 5.2 AgentScopedLLM 绑定 action=agent_key
            mock_inner_gw = SimpleNamespace(
                chat=AsyncMock(
                    side_effect=lambda **kwargs: (
                        record_llm_usage(
                            model="deepseek-chat",
                            prompt_tokens=50,
                            completion_tokens=20,
                            provider_id="deepseek",
                        ),
                        "ok",
                    )[1]
                ),
            )
            scoped = AgentScopedLLM(
                mock_inner_gw,
                AgentLLMConfig(agent_key="outline", display_name="大纲Agent"),
            )
            with usage_scope(user_id="user-agent-1", user_name="王五", scene="generate"):
                res = await scoped.chat(messages=[{"role": "user", "content": "生成大纲"}])
            self.assertEqual(res, "ok")

            # 5.3 TaskManager.submit._run 绑定 task_id / action / source="task"、清空 http_method 且 owner_id 兜底
            tm = TaskManager.instance()
            USAGE_CTX.set(None)

            async def _bg_job():
                ctx = current_usage_context()
                record_llm_usage(
                    model="deepseek-chat",
                    prompt_tokens=10,
                    completion_tokens=5,
                    provider_id="deepseek",
                )
                return ctx

            with usage_scope(http_method="GET"):
                bg_task = await tm.submit(
                    "interpret_parse",
                    _bg_job,
                    owner_id="user-bg-1",
                    project_id="proj-bg-1",
                )
            for _ in range(50):
                if bg_task.status.value in ("completed", "failed"):
                    break
                await asyncio.sleep(0.02)
            self.assertEqual(bg_task.status.value, "completed")
            self.assertEqual(bg_task.result.user_id, "user-bg-1")
            self.assertEqual(bg_task.result.project_id, "proj-bg-1")
            self.assertEqual(bg_task.result.action, "interpret_parse")
            self.assertEqual(bg_task.result.source, "task")
            self.assertEqual(bg_task.result.task_id, bg_task.task_id)
            self.assertEqual(bg_task.result.http_method, "")

            flushed = await writer.flush_now()
            self.assertEqual(flushed, 3)

            async with async_session()() as db:
                rows = (
                    await db.execute(select(UsageLog).order_by(UsageLog.created_at.asc()))
                ).scalars().all()
                self.assertEqual(len(rows), 3)

                by_user = {r.user_id: r for r in rows}
                stream_row = by_user["user-stream-1"]
                self.assertEqual(stream_row.user_name, "张三")
                self.assertEqual(stream_row.project_id, "proj-stream-1")
                self.assertEqual(stream_row.project_name, "医院信息化标书")
                self.assertEqual(stream_row.scene, "generate")
                self.assertEqual(stream_row.total_tokens, 150)
                self.assertTrue(stream_row.is_stream)

                agent_row = by_user["user-agent-1"]
                self.assertEqual(agent_row.action, "outline")
                self.assertEqual(agent_row.total_tokens, 70)

                bg_row = by_user["user-bg-1"]
                self.assertEqual(bg_row.project_id, "proj-bg-1")
                self.assertEqual(bg_row.action, "interpret_parse")
                self.assertEqual(bg_row.source, "task")
                self.assertEqual(bg_row.task_id, bg_task.task_id)
        finally:
            await writer.stop()

    async def test_sse_protocol_snapshots_responses_and_anthropic(self) -> None:
        captured_events: list[dict] = []
        register_usage_sink(None)
        register_usage_sink(captured_events.append)

        class _FakeSSEResp:
            def __init__(self, lines: list[str]):
                self._lines = lines
                self.status_code = 200

            async def aiter_lines(self):
                for line in self._lines:
                    yield line

            async def aclose(self):
                pass

        class _FakeAsyncClient:
            async def aclose(self):
                pass

        gw_resp = LLMGateway({"protocol": "openai_responses", "default_model": "gpt-5"})
        resp_sse = _FakeSSEResp([
            'data: {"type":"response.output_text.delta","delta":"段落A"}',
            'data: {"type":"response.completed","response":{"usage":{"input_tokens":80,"output_tokens":20,"total_tokens":100}}}',
        ])
        with usage_scope(user_id="u-resp", user_name="甲", project_id="p-resp", scene="interpret"):
            gen_resp = gw_resp._stream_responses_sse(
                _FakeAsyncClient(),
                resp_sse,
                "gpt-5",
                messages=[{"role": "user", "content": "x"}],
                t0=0.0,
                usage_ctx=current_usage_context(),
            )
        with usage_scope(user_id="u-wrong", user_name="错", scene="other"):
            out_resp = [c async for c in gen_resp]
        self.assertEqual("".join(out_resp), "段落A")

        gw_anth = LLMGateway({"protocol": "anthropic", "default_model": "claude-sonnet-4-5"})
        anth_sse = _FakeSSEResp([
            'data: {"type":"message_start","message":{"usage":{"input_tokens":60}}}',
            'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"段落B"}}',
            'data: {"type":"message_delta","usage":{"output_tokens":40}}',
        ])
        with usage_scope(user_id="u-anth", user_name="乙", project_id="p-anth", scene="check"):
            gen_anth = gw_anth._stream_anthropic_sse(
                _FakeAsyncClient(),
                anth_sse,
                "claude-sonnet-4-5",
                messages=[{"role": "user", "content": "y"}],
                t0=0.0,
                usage_ctx=current_usage_context(),
            )
        with usage_scope(user_id="u-wrong", user_name="错", scene="other"):
            out_anth = [c async for c in gen_anth]
        self.assertEqual("".join(out_anth), "段落B")

        self.assertEqual(len(captured_events), 2)
        self.assertEqual(captured_events[0]["user_id"], "u-resp")
        self.assertEqual(captured_events[0]["project_id"], "p-resp")
        self.assertEqual(captured_events[0]["total_tokens"], 100)
        self.assertEqual(captured_events[1]["user_id"], "u-anth")
        self.assertEqual(captured_events[1]["project_id"], "p-anth")
        self.assertEqual(captured_events[1]["total_tokens"], 100)

    async def test_writer_requeue_on_transient_error_and_bad_row_isolation(self) -> None:
        writer = UsageLogWriter(flush_interval_seconds=60.0)
        writer.submit(
            {"user_id": "u-retry", "capability": "llm", "model": "test-model", "total_tokens": 42}
        )
        self.assertEqual(writer.pending_count, 1)

        with patch("services.usage_log_writer.async_session", side_effect=RuntimeError("db locked")):
            written = await writer.flush_now()
        self.assertEqual(written, 0)
        self.assertEqual(writer.pending_count, 1)

        written_retry = await writer.flush_now()
        self.assertEqual(written_retry, 1)
        self.assertEqual(writer.pending_count, 0)

        # 混合批次含 1 条毒丸坏行：正常行全部落库，坏行被隔离丢弃，零无限重试
        writer.submit(
            {"user_id": "u-good-1", "capability": "llm", "model": "m-good-1", "total_tokens": 11}
        )
        with writer._lock:
            writer._queue.append(
                {
                    "created_at": "invalid-datetime-string",
                    "user_id": "u-poison",
                    "capability": "llm",
                    "model": "m-poison",
                    "total_tokens": 99,
                }
            )
        writer.submit(
            {"user_id": "u-good-2", "capability": "llm", "model": "m-good-2", "total_tokens": 22}
        )
        self.assertEqual(writer.pending_count, 3)

        written_mixed = await writer.flush_now()
        self.assertEqual(written_mixed, 2)
        self.assertEqual(writer.pending_count, 0)

        async with async_session()() as db:
            rows = (
                await db.execute(
                    select(UsageLog).where(UsageLog.user_id.in_(("u-good-1", "u-good-2", "u-poison")))
                )
            ).scalars().all()
            self.assertEqual({r.user_id for r in rows}, {"u-good-1", "u-good-2"})

        # 缓冲满时 _requeue_front 丢弃最旧记录、保留最新事件
        small_writer = UsageLogWriter(flush_interval_seconds=60.0, max_buffer_size=100)
        for i in range(100):
            small_writer.submit({"user_id": f"new-{i}", "capability": "llm", "model": "m", "total_tokens": 1})
        small_writer._requeue_front([{"user_id": "old-0", "capability": "llm", "model": "m"}])
        with small_writer._lock:
            self.assertEqual(len(small_writer._queue), 100)
            self.assertEqual(small_writer._queue[-1]["user_id"], "new-99")
            self.assertEqual(small_writer._queue[0]["user_id"], "new-0")

    # ------------------------------------------------------------------
    # 6. AuditLog 脱敏、客户端提取、同事务、detached 与 SQLite 连接池超时复位
    # ------------------------------------------------------------------
    async def test_audit_redaction_persistence_and_sqlite_pool_timeout(self) -> None:
        raw = {
            "password": "secret-pw",
            "new_password": "pw2",
            "api_key": "sk-123456",
            "nested": {
                "client_secret": "s-999",
                "access_token": "tok-abc",
                "Authorization": "Bearer xyz",
                "total_tokens": 2500,
                "safe_field": "keep-me",
            },
            "items": [{"token": "t1", "name": "ok"}],
        }
        redacted = redact_sensitive_detail(raw)
        self.assertEqual(redacted["password"], "***")
        self.assertEqual(redacted["new_password"], "***")
        self.assertEqual(redacted["api_key"], "***")
        self.assertEqual(redacted["nested"]["client_secret"], "***")
        self.assertEqual(redacted["nested"]["access_token"], "***")
        self.assertEqual(redacted["nested"]["Authorization"], "***")
        self.assertEqual(redacted["nested"]["total_tokens"], 2500)
        self.assertEqual(redacted["nested"]["safe_field"], "keep-me")
        self.assertEqual(redacted["items"][0]["token"], "***")
        self.assertEqual(redacted["items"][0]["name"], "ok")

        req_xff = _make_fake_request(
            headers={"X-Forwarded-For": "203.0.113.10, 10.0.0.1", "User-Agent": "A" * 300}
        )
        ip, ua = extract_client_meta(req_xff)
        self.assertEqual(ip, "203.0.113.10")
        self.assertEqual(len(ua), 255)

        req_real = _make_fake_request(
            headers={"X-Real-IP": "198.51.100.7", "X-Forwarded-For": "203.0.113.10"}
        )
        ip2, _ = extract_client_meta(req_real)
        self.assertEqual(ip2, "198.51.100.7")

        # 同事务写入在 rollback 时不落库，commit 时落库
        async with async_session()() as db:
            await record_audit(
                db,
                actor_id="u1",
                actor_name="管理员",
                actor_email="admin@corp.test",
                request=req_real,
                category="project",
                action="project.transfer",
                target_type="project",
                target_id="p1",
                target_name="测试标书",
                detail={"api_key": "should-mask", "reason": "项目分工调整"},
            )
            await db.rollback()

        async with async_session()() as db:
            cnt = len((await db.execute(select(AuditLog).where(AuditLog.action == "project.transfer"))).scalars().all())
            self.assertEqual(cnt, 0)

            await record_audit(
                db,
                actor_id="u1",
                actor_name="管理员",
                actor_email="admin@corp.test",
                request=req_real,
                category="project",
                action="project.transfer",
                target_type="project",
                target_id="p1",
                target_name="测试标书",
                detail={"api_key": "should-mask", "reason": "项目分工调整"},
            )
            await db.commit()

        # detached 写入支持去重
        for _ in range(3):
            await record_audit_detached(
                actor_id="u2",
                actor_name="外部用户",
                request=req_xff,
                category="auth",
                action="auth.login.failure",
                result="failure",
                detail={"password": "wrong", "reason": "bad_credentials"},
                dedupe_key="login_fail:u2",
                dedupe_ttl_seconds=60,
            )

        async with async_session()() as db:
            transfer_rows = (
                await db.execute(select(AuditLog).where(AuditLog.action == "project.transfer"))
            ).scalars().all()
            self.assertEqual(len(transfer_rows), 1)
            self.assertEqual(transfer_rows[0].detail["api_key"], "***")
            self.assertEqual(transfer_rows[0].detail["reason"], "项目分工调整")
            self.assertEqual(transfer_rows[0].client_ip, "198.51.100.7")

            fail_rows = (
                await db.execute(select(AuditLog).where(AuditLog.action == "auth.login.failure"))
            ).scalars().all()
            self.assertEqual(len(fail_rows), 1)
            self.assertEqual(fail_rows[0].detail["password"], "***")
            self.assertEqual(fail_rows[0].result, "failure")

        # SQLite 外层持有未提交写锁时调用 record_audit_detached：立即返回不死锁且释锁后自动补写
        import time as _time

        t0 = _time.monotonic()
        async with async_session()() as outer_db:
            outer_db.add(User(email="lockholder@corp.test", name="占锁用户", role="member"))
            await outer_db.flush()
            await record_audit_detached(
                actor_id="u-lock",
                actor_name="触发者",
                category="auth",
                action="auth.sqlite_lock_retry",
                result="failure",
                detail={"reason": "outer_tx_busy"},
            )
            elapsed = _time.monotonic() - t0
            self.assertLess(elapsed, 2.0, f"不应卡住 SQLite busy_timeout，实际耗时 {elapsed:.2f}s")
            await outer_db.commit()

        found = False
        for _ in range(30):
            async with async_session()() as check_db:
                rows = (
                    await check_db.execute(
                        select(AuditLog).where(AuditLog.action == "auth.sqlite_lock_retry")
                    )
                ).scalars().all()
                if len(rows) == 1:
                    found = True
                    break
            await asyncio.sleep(0.03)
        self.assertTrue(found, "外层事务释锁后 detached 审计记录应自动补写成功")

        # 连接池中所有 SQLite 连接的 PRAGMA busy_timeout 均恢复为 30000（绝不残留 0）
        engine = get_engine()
        conns = []
        try:
            for _ in range(4):
                conn = await engine.connect()
                conns.append(conn)
                bt = (await conn.execute(text("PRAGMA busy_timeout"))).scalar()
                self.assertEqual(bt, 30000, f"连接池中残留非默认 busy_timeout={bt}")
        finally:
            for conn in conns:
                await conn.close()

    async def test_rbac_router_mutations_write_audit_logs(self) -> None:
        from services.routers.rbac import (
            RoleCreate,
            UserCreate,
            UserUpdate,
            create_role,
            create_user,
            delete_role,
            update_user,
        )

        req = _make_fake_request(
            method="POST",
            path="/api/rbac/roles",
            headers={"X-Real-IP": "192.0.2.55", "User-Agent": "TestClient/1.0"},
        )
        async with async_session()() as db:
            admin = (
                await db.execute(select(User).where(User.email == "admin@corp.test"))
            ).scalar_one()
            role_res = await create_role(
                RoleCreate(name="auditor_custom", display_name="审计专员", description="只读审计"),
                req,
                db=db,
                current_user=admin,
            )
            created_user = await create_user(
                UserCreate(
                    email="new_member@corp.test",
                    name="新成员",
                    password="StrongPassword#1",
                    role_ids=[role_res["id"]],
                ),
                req,
                db=db,
                current_user=admin,
            )
            await update_user(
                created_user["id"],
                UserUpdate(is_active=False),
                req,
                db=db,
                current_user=admin,
            )
            await delete_role(role_res["id"], req, db=db, current_user=admin)
            await db.commit()

        async with async_session()() as db:
            logs = (
                await db.execute(
                    select(AuditLog).where(AuditLog.category.in_(("rbac", "user")))
                )
            ).scalars().all()
            actions = {l.action for l in logs}
            self.assertTrue({"role.create", "user.create", "user.disable", "role.delete"}.issubset(actions))
            for l in logs:
                self.assertEqual(l.client_ip, "192.0.2.55")
                self.assertNotIn("StrongPassword#1", str(l.detail))


if __name__ == "__main__":
    unittest.main()
