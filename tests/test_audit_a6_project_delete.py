"""A6 回归测试：项目级联删除事务提交前禁止删盘，提交后安全清理、失败可重试且幂等。"""
from __future__ import annotations

import os
import shutil
import tempfile
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import patch

import httpx
from sqlalchemy import select, update

from core.settings import get_settings, reset_settings
from services import project_ops
from services.database import async_session, close_db, get_db, init_db
from services.main import app
from services.models import (
    Analysis,
    Chapter,
    CheckReport,
    CheckType,
    Document,
    DocumentType,
    Outline,
    PendingDiskCleanup,
    Project,
    ProjectStatus,
    User,
)
from services.project_ops import (
    CLEANUP_STATUS_FAILED,
    CLEANUP_STATUS_PENDING,
    FAILED_CLEANUP_RETRY_DELAY_SECONDS,
    delete_project_cascade,
    drain_pending_disk_cleanups,
)
from services.routers import auth as auth_router
from services.routers import projects as projects_router
from services.routers.admin import projects as admin_projects_router
from services.routers.rbac import seed_rbac_defaults


class ProjectDeleteDiskCleanupAuditTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self._orig_env = os.environ.copy()
        self._tmp_dir = tempfile.TemporaryDirectory()
        self._chmod_restore: list[tuple[Path, int]] = []
        root = Path(self._tmp_dir.name)

        os.environ["BMP_DEBUG"] = "false"
        os.environ["BMP_DB_TYPE"] = "sqlite"
        os.environ["BMP_DATA_DIR"] = str(root)
        os.environ["BMP_SQLITE_PATH"] = str(root / "test_a6_delete.db")
        os.environ["BMP_AUTH_ENABLED"] = "false"
        os.environ["BMP_DISABLE_NEWS_SCHEDULER"] = "1"

        await close_db()
        reset_settings()
        auth_router.reset_login_rate_limits()
        await init_db()

        settings = get_settings()
        for d in (
            settings.get_projects_dir(),
            settings.get_exports_dir(),
            settings.get_checkpoints_dir(),
            settings.get_uploads_dir(),
        ):
            d.mkdir(parents=True, exist_ok=True)

        async with async_session()() as db:
            await seed_rbac_defaults(db)
            user = (await db.execute(select(User).limit(1))).scalar_one()
            self.user_id = str(user.id)

        self.client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app, raise_app_exceptions=False),
            base_url="http://testserver",
        )

    async def asyncTearDown(self) -> None:
        for path, mode in reversed(self._chmod_restore):
            try:
                if path.exists():
                    os.chmod(path, mode)
            except OSError:
                pass
        await self.client.aclose()
        await close_db()
        os.environ.clear()
        os.environ.update(self._orig_env)
        reset_settings()
        auth_router.reset_login_rate_limits()
        self._tmp_dir.cleanup()

    async def _seed_project_with_artifacts(self, name: str = "A6 测试项目") -> dict[str, object]:
        """创建带子表记录及合成磁盘附件/导出/检查点文件的项目。"""
        settings = get_settings()
        async with async_session()() as db:
            project = Project(
                name=name,
                status=ProjectStatus.GENERATING.value,
                user_id=self.user_id,
            )
            db.add(project)
            await db.flush()
            pid = str(project.id)

            proj_dir = settings.get_projects_dir() / pid
            bid_dir = proj_dir / "bid"
            export_dir = settings.get_exports_dir() / pid
            ckpt_dir = settings.get_checkpoints_dir() / pid
            ckpt_json = settings.get_checkpoints_dir() / f"{pid}.json"

            bid_dir.mkdir(parents=True, exist_ok=True)
            export_dir.mkdir(parents=True, exist_ok=True)
            ckpt_dir.mkdir(parents=True, exist_ok=True)

            tender_file = proj_dir / "tender_notice.txt"
            tender_bytes = f"合成招标文件正文-{pid}".encode("utf-8")
            tender_file.write_bytes(tender_bytes)

            bid_file = bid_dir / "final_bid.txt"
            bid_bytes = f"合成投标附件正文-{pid}".encode("utf-8")
            bid_file.write_bytes(bid_bytes)

            export_file = export_dir / "export_bundle.docx"
            export_bytes = f"合成导出文件二进制内容-{pid}".encode("utf-8") * 4
            export_file.write_bytes(export_bytes)

            ckpt_file = ckpt_dir / "stage.json"
            ckpt_file.write_text('{"stage": "generate"}', encoding="utf-8")
            ckpt_json.write_text('{"checkpoint": true}', encoding="utf-8")

            tender_doc = Document(
                project_id=pid,
                type=DocumentType.TENDER.value,
                file_path=str(tender_file),
                original_name="tender_notice.txt",
                file_size=len(tender_bytes),
                parsed_content=tender_bytes.decode("utf-8"),
            )
            bid_doc = Document(
                project_id=pid,
                type=DocumentType.BID.value,
                file_path=str(bid_file),
                original_name="final_bid.txt",
                file_size=len(bid_bytes),
                parsed_content=bid_bytes.decode("utf-8"),
            )
            db.add_all([tender_doc, bid_doc])
            await db.flush()
            project.tender_doc_id = tender_doc.id

            analysis = Analysis(
                project_id=pid,
                dimensions={"project_info": {"procurement_unit": "合成测试采购单位"}},
            )
            outline = Outline(
                project_id=pid,
                tree={"chapters": [{"title": "第一章 技术方案"}]},
            )
            db.add_all([analysis, outline])
            await db.flush()

            ch1 = Chapter(
                project_id=pid,
                outline_id=outline.id,
                title="第一章 技术方案",
                content="合成章节正文内容一",
                status="completed",
                word_count=9,
                sort_order=1,
            )
            ch2 = Chapter(
                project_id=pid,
                outline_id=outline.id,
                title="第二章 售后保障",
                content="合成章节正文内容二",
                status="completed",
                word_count=9,
                sort_order=2,
            )
            report = CheckReport(
                project_id=pid,
                type=CheckType.COMPLIANCE.value,
                results={"risk_level": "low"},
                risk_level="low",
            )
            db.add_all([ch1, ch2, report])
            await db.commit()

        expected_bytes = (
            len(tender_bytes)
            + len(bid_bytes)
            + len(export_bytes)
            + ckpt_file.stat().st_size
            + ckpt_json.stat().st_size
        )
        return {
            "project_id": pid,
            "name": name,
            "proj_dir": proj_dir,
            "bid_dir": bid_dir,
            "export_dir": export_dir,
            "ckpt_dir": ckpt_dir,
            "ckpt_json": ckpt_json,
            "tender_file": tender_file,
            "tender_bytes": tender_bytes,
            "bid_file": bid_file,
            "bid_bytes": bid_bytes,
            "export_file": export_file,
            "export_bytes": export_bytes,
            "ckpt_file": ckpt_file,
            "expected_bytes": expected_bytes,
        }

    async def _assert_project_and_disk_intact(self, seeded: dict[str, object]) -> None:
        pid = str(seeded["project_id"])
        async with async_session()() as db:
            proj = (await db.execute(select(Project).where(Project.id == pid))).scalar_one_or_none()
            self.assertIsNotNone(proj)
            chapters = (
                await db.execute(select(Chapter).where(Chapter.project_id == pid))
            ).scalars().all()
            docs = (
                await db.execute(select(Document).where(Document.project_id == pid))
            ).scalars().all()
            analysis = (
                await db.execute(select(Analysis).where(Analysis.project_id == pid))
            ).scalar_one_or_none()
            outline = (
                await db.execute(select(Outline).where(Outline.project_id == pid))
            ).scalar_one_or_none()
            reports = (
                await db.execute(select(CheckReport).where(CheckReport.project_id == pid))
            ).scalars().all()
            cleanups = (
                await db.execute(
                    select(PendingDiskCleanup).where(PendingDiskCleanup.project_id == pid)
                )
            ).scalars().all()

        self.assertEqual(len(chapters), 2)
        self.assertEqual(len(docs), 2)
        self.assertIsNotNone(analysis)
        self.assertIsNotNone(outline)
        self.assertEqual(len(reports), 1)
        self.assertEqual(cleanups, [])

        self.assertTrue(seeded["tender_file"].is_file())
        self.assertEqual(seeded["tender_file"].read_bytes(), seeded["tender_bytes"])
        self.assertTrue(seeded["bid_file"].is_file())
        self.assertEqual(seeded["bid_file"].read_bytes(), seeded["bid_bytes"])
        self.assertTrue(seeded["export_file"].is_file())
        self.assertEqual(seeded["export_file"].read_bytes(), seeded["export_bytes"])
        self.assertTrue(seeded["ckpt_file"].is_file())
        self.assertTrue(seeded["ckpt_json"].is_file())

    async def test_scene1_cascade_rollback_preserves_db_and_disk_files(self) -> None:
        """场景 1（函数级）：delete_project_cascade 后提交前不删盘，主动 rollback 后库与盘 100% 完好。"""
        seeded = await self._seed_project_with_artifacts("函数回滚项目")
        pid = str(seeded["project_id"])

        async with async_session()() as db:
            project = (await db.execute(select(Project).where(Project.id == pid))).scalar_one()
            res = await delete_project_cascade(db, project)

            self.assertEqual(res["project_id"], pid)
            self.assertEqual(res["chapters_count"], 2)
            self.assertEqual(res["documents_count"], 2)
            self.assertEqual(res["freed_bytes"], seeded["expected_bytes"])
            self.assertIsNotNone(res["cleanup_id"])

            # 事务尚未提交：所有磁盘文件必须依然完好可读
            self.assertEqual(seeded["tender_file"].read_bytes(), seeded["tender_bytes"])
            self.assertEqual(seeded["bid_file"].read_bytes(), seeded["bid_bytes"])
            self.assertEqual(seeded["export_file"].read_bytes(), seeded["export_bytes"])
            self.assertTrue(seeded["ckpt_json"].is_file())

            # 事务内已登记 pending 记录，但另一隔离会话不可见
            in_tx_cleanup = (
                await db.execute(
                    select(PendingDiskCleanup).where(PendingDiskCleanup.id == res["cleanup_id"])
                )
            ).scalar_one_or_none()
            self.assertIsNotNone(in_tx_cleanup)
            self.assertEqual(in_tx_cleanup.status, CLEANUP_STATUS_PENDING)

            await db.rollback()

        # 回滚后原项目、章节、Document、磁盘附件/导出/检查点全部完好，且无残留待清理记录
        await self._assert_project_and_disk_intact(seeded)

    async def test_scene1_http_delete_rollback_before_commit_preserves_all(self) -> None:
        """场景 1（HTTP API）：DELETE /api/projects/{id} 在 commit 前抛错回滚，数据库与磁盘均无损。"""
        seeded = await self._seed_project_with_artifacts("路由回滚项目")
        pid = str(seeded["project_id"])

        with patch.object(
            projects_router,
            "record_audit",
            side_effect=RuntimeError("模拟审计写库异常触发事务回滚"),
        ):
            resp = await self.client.delete(f"/api/projects/{pid}")

        self.assertEqual(resp.status_code, 500, resp.text)
        await self._assert_project_and_disk_intact(seeded)

        # 管理端 DELETE /api/admin/projects/{id} 同样在 commit 前抛错时保持 DB 与磁盘完好
        with patch.object(
            admin_projects_router,
            "record_audit",
            side_effect=RuntimeError("模拟管理端提交前异常"),
        ):
            admin_resp = await self.client.delete(
                f"/api/admin/projects/{pid}",
                params={"confirm_name": seeded["name"]},
            )

        self.assertEqual(admin_resp.status_code, 500, admin_resp.text)
        await self._assert_project_and_disk_intact(seeded)

        # 模拟 db.commit 本身抛错（如提交阶段数据库故障）-> 同样回滚且不删盘
        from sqlalchemy.ext.asyncio import AsyncSession

        with patch.object(
            AsyncSession,
            "commit",
            side_effect=RuntimeError("模拟事务提交阶段异常"),
        ):
            commit_fail_resp = await self.client.delete(f"/api/projects/{pid}")

        self.assertEqual(commit_fail_resp.status_code, 500, commit_fail_resp.text)
        await self._assert_project_and_disk_intact(seeded)

    async def test_scene1_nested_savepoint_rollback_does_not_delete_saved_project_files(self) -> None:
        """嵌套 savepoint 回滚而外层事务提交时，仅清理实际提交的项目，回滚项目磁盘完好。"""
        saved = await self._seed_project_with_artifacts("保存点回滚保活项目")
        deleted = await self._seed_project_with_artifacts("外层提交删除项目")
        saved_pid = str(saved["project_id"])
        deleted_pid = str(deleted["project_id"])

        async with async_session()() as db:
            proj_del = (
                await db.execute(select(Project).where(Project.id == deleted_pid))
            ).scalar_one()
            await delete_project_cascade(db, proj_del)

            try:
                async with db.begin_nested():
                    proj_saved = (
                        await db.execute(select(Project).where(Project.id == saved_pid))
                    ).scalar_one()
                    await delete_project_cascade(db, proj_saved)
                    raise RuntimeError("abort savepoint")
            except RuntimeError:
                pass

            await db.commit()

        await self._assert_project_and_disk_intact(saved)
        self.assertFalse(deleted["proj_dir"].exists())
        self.assertFalse(deleted["export_dir"].exists())
        self.assertFalse(deleted["ckpt_dir"].exists())
        self.assertFalse(deleted["ckpt_json"].exists())

    async def test_scene2_after_commit_permission_error_retry_and_idempotency(self) -> None:
        """场景 2（函数级 after_commit）：首次清理部分抛 PermissionError 保留失败记录，解除后重试清干净并幂等。"""
        seeded = await self._seed_project_with_artifacts("函数级失败重试项目")
        pid = str(seeded["project_id"])
        proj_dir = seeded["proj_dir"].resolve()
        real_rmtree = shutil.rmtree

        def flaky_rmtree(path, *args, **kwargs):
            if Path(path).resolve() == proj_dir:
                raise PermissionError("模拟项目附件目录被占用")
            return real_rmtree(path, *args, **kwargs)

        with patch.object(project_ops.shutil, "rmtree", side_effect=flaky_rmtree):
            async with async_session()() as db:
                project = (await db.execute(select(Project).where(Project.id == pid))).scalar_one()
                await delete_project_cascade(db, project)
                # 提交前磁盘文件全部仍在
                self.assertTrue(seeded["tender_file"].is_file())
                self.assertTrue(seeded["export_file"].is_file())
                await db.commit()

        # 提交后：DB 项目已删；未受故障影响的 exports/checkpoints 已删；受故障影响的 projects/<pid> 仍保留
        async with async_session()() as db:
            self.assertIsNone(
                (await db.execute(select(Project).where(Project.id == pid))).scalar_one_or_none()
            )
            records = (await db.execute(select(PendingDiskCleanup))).scalars().all()

        self.assertEqual(len(records), 1)
        rec = records[0]
        self.assertEqual(rec.project_id, pid)
        self.assertEqual(rec.status, CLEANUP_STATUS_FAILED)
        self.assertEqual(rec.attempts, 1)
        self.assertIn("PermissionError", rec.last_error)
        self.assertIn("模拟项目附件目录被占用", rec.last_error)
        # 仅保留尚未清理成功的受控目标
        self.assertEqual(len(rec.targets), 1)
        self.assertEqual(Path(rec.targets[0]["path"]).resolve(), proj_dir)

        self.assertTrue(seeded["tender_file"].is_file())
        self.assertFalse(seeded["export_dir"].exists())
        self.assertFalse(seeded["ckpt_dir"].exists())
        self.assertFalse(seeded["ckpt_json"].exists())

        # 解除故障后调用公开重试入口排空
        drain_res = await drain_pending_disk_cleanups()
        self.assertEqual(drain_res["processed"], 1)
        self.assertEqual(drain_res["succeeded"], 1)
        self.assertEqual(drain_res["failed"], 0)
        self.assertEqual(drain_res["remaining"], 0)
        self.assertEqual(
            drain_res["freed_bytes"],
            len(seeded["tender_bytes"]) + len(seeded["bid_bytes"]),
        )
        self.assertFalse(seeded["proj_dir"].exists())

        async with async_session()() as db:
            self.assertEqual((await db.execute(select(PendingDiskCleanup))).scalars().all(), [])

        # 再次重复调用重试入口：完全幂等安全
        repeat_res = await drain_pending_disk_cleanups()
        self.assertEqual(repeat_res["processed"], 0)
        self.assertEqual(repeat_res["succeeded"], 0)
        self.assertEqual(repeat_res["failed"], 0)
        self.assertEqual(repeat_res["remaining"], 0)

        # 即使存在指向已手动删除路径的重复待清理记录，执行也完全幂等且不报错、不误删其他项目
        survivor = await self._seed_project_with_artifacts("不受影响的同级项目")
        async with async_session()() as db:
            db.add(
                PendingDiskCleanup(
                    project_id=pid,
                    targets=[
                        {
                            "root": str(get_settings().get_projects_dir().resolve()),
                            "path": str(proj_dir),
                        }
                    ],
                    freed_bytes_estimate=0,
                    status=CLEANUP_STATUS_FAILED,
                    attempts=2,
                    last_error="stale record",
                )
            )
            await db.commit()

        idempotent_res = await drain_pending_disk_cleanups()
        self.assertEqual(idempotent_res["processed"], 1)
        self.assertEqual(idempotent_res["succeeded"], 1)
        self.assertEqual(idempotent_res["failed"], 0)
        self.assertEqual(idempotent_res["remaining"], 0)
        await self._assert_project_and_disk_intact(survivor)

    async def test_scene2_http_delete_real_permission_error_and_retry(self) -> None:
        """场景 2（HTTP API）：DELETE /api/projects/{id} 遇真实权限异常后保留待清理记录，恢复权限重试清干净。"""
        seeded = await self._seed_project_with_artifacts("HTTP真实权限异常项目")
        pid = str(seeded["project_id"])
        bid_dir: Path = seeded["bid_dir"]

        if os.geteuid() != 0:
            os.chmod(bid_dir, 0o555)
            self._chmod_restore.append((bid_dir, 0o755))
            resp = await self.client.delete(f"/api/projects/{pid}")
        else:
            real_rmtree = shutil.rmtree

            def deny_proj(path, *args, **kwargs):
                if Path(path).resolve() == seeded["proj_dir"].resolve():
                    raise PermissionError("root fallback simulated permission error")
                return real_rmtree(path, *args, **kwargs)

            with patch.object(project_ops.shutil, "rmtree", side_effect=deny_proj):
                resp = await self.client.delete(f"/api/projects/{pid}")

        self.assertEqual(resp.status_code, 200, resp.text)
        body = resp.json()
        self.assertTrue(body["success"])
        self.assertEqual(body["project_id"], pid)
        self.assertEqual(body["cleanup_status"], "failed")

        # 数据库项目已删除，GET 返回 404
        get_resp = await self.client.get(f"/api/projects/{pid}")
        self.assertEqual(get_resp.status_code, 404)

        # 待清理记录已持久化并记录失败次数与 PermissionError 原因
        async with async_session()() as db:
            rec = (
                await db.execute(
                    select(PendingDiskCleanup).where(PendingDiskCleanup.project_id == pid)
                )
            ).scalar_one_or_none()
        self.assertIsNotNone(rec)
        self.assertEqual(rec.status, CLEANUP_STATUS_FAILED)
        self.assertEqual(rec.attempts, 1)
        self.assertIn("PermissionError", rec.last_error)
        self.assertTrue(seeded["proj_dir"].exists())
        self.assertFalse(seeded["export_dir"].exists())

        # 恢复目录权限后通过显式传入 AsyncSession 调用重试清理（验证 caller session 路径与即时可见性）
        if bid_dir.exists():
            os.chmod(bid_dir, 0o755)
        async with async_session()() as db:
            before_rows = (await db.execute(select(PendingDiskCleanup))).scalars().all()
            self.assertEqual(len(before_rows), 1)
            drain_res = await drain_pending_disk_cleanups(db)
            after_rows = (await db.execute(select(PendingDiskCleanup))).scalars().all()
        self.assertEqual(drain_res["processed"], 1)
        self.assertEqual(drain_res["succeeded"], 1)
        self.assertEqual(drain_res["failed"], 0)
        self.assertEqual(drain_res["remaining"], 0)
        self.assertEqual(after_rows, [])
        self.assertFalse(seeded["proj_dir"].exists())

        # 再次重试幂等安全
        again = await drain_pending_disk_cleanups()
        self.assertEqual(again["processed"], 0)
        self.assertEqual(again["remaining"], 0)

    async def test_admin_delete_piggybacks_due_failed_cleanups(self) -> None:
        """新一次删除清理时顺带重试试探到期失败项，未到期的失败项不重复撞击。"""
        first = await self._seed_project_with_artifacts("历史失败项目")
        middle = await self._seed_project_with_artifacts("未到期期间删除项目")
        second = await self._seed_project_with_artifacts("新删除触发顺带重试项目")
        pid1 = str(first["project_id"])
        pid_mid = str(middle["project_id"])
        pid2 = str(second["project_id"])

        with patch.object(
            project_ops.shutil,
            "rmtree",
            side_effect=OSError("模拟短暂磁盘 I/O 抖动"),
        ):
            r1 = await self.client.delete(f"/api/projects/{pid1}")
        self.assertEqual(r1.status_code, 200, r1.text)
        self.assertEqual(r1.json()["cleanup_status"], "failed")
        self.assertTrue(first["proj_dir"].exists())

        # 刚失败的记录未到期时，删除 middle 项目不会提前重试 first（attempts 保持为 1）
        r_mid = await self.client.delete(f"/api/projects/{pid_mid}")
        self.assertEqual(r_mid.status_code, 200, r_mid.text)
        self.assertEqual(r_mid.json()["cleanup_status"], "completed")
        self.assertFalse(middle["proj_dir"].exists())
        async with async_session()() as db:
            first_rec = (
                await db.execute(
                    select(PendingDiskCleanup).where(PendingDiskCleanup.project_id == pid1)
                )
            ).scalar_one()
        self.assertEqual(first_rec.attempts, 1)
        self.assertTrue(first["proj_dir"].exists())

        # 将其 updated_at 拨早超过退避窗口后则成为到期失败项，下一次删除顺带重试试探并清干净
        async with async_session()() as db:
            await db.execute(
                update(PendingDiskCleanup)
                .where(PendingDiskCleanup.project_id == pid1)
                .values(
                    updated_at=datetime.now()
                    - timedelta(seconds=FAILED_CLEANUP_RETRY_DELAY_SECONDS + 5)
                )
            )
            await db.commit()

        r2 = await self.client.delete(
            f"/api/admin/projects/{pid2}",
            params={"confirm_name": second["name"]},
        )
        self.assertEqual(r2.status_code, 200, r2.text)
        self.assertEqual(r2.json()["cleanup_status"], "completed")
        self.assertEqual(r2.json()["freed_bytes"], second["expected_bytes"])

        # 三个项目的磁盘文件均已清干净，且队列清空
        self.assertFalse(first["proj_dir"].exists())
        self.assertFalse(first["export_dir"].exists())
        self.assertFalse(second["proj_dir"].exists())
        self.assertFalse(second["export_dir"].exists())
        async with async_session()() as db:
            self.assertEqual((await db.execute(select(PendingDiskCleanup))).scalars().all(), [])

    async def test_get_db_autocommit_and_boundary_guard(self) -> None:
        """兼容 get_db 自动提交模式，并验证越界路径绝不会被误删。"""
        seeded = await self._seed_project_with_artifacts("get_db自动提交项目")
        pid = str(seeded["project_id"])

        # 通过 get_db 生成器正常结束触发自动提交 -> after_commit 自动删盘
        gen = get_db()
        db = await anext(gen)
        try:
            project = (await db.execute(select(Project).where(Project.id == pid))).scalar_one()
            await delete_project_cascade(db, project)
            # get_db 尚未 commit 前，文件仍在
            self.assertTrue(seeded["tender_file"].is_file())
            with self.assertRaises(StopAsyncIteration):
                await anext(gen)
        finally:
            await gen.aclose()

        self.assertFalse(seeded["proj_dir"].exists())
        self.assertFalse(seeded["export_dir"].exists())

        # 受控根目录越界保护：构造越界路径记录，验证不会被删除且标记 failed
        outside_file = Path(self._tmp_dir.name).resolve() / "outside_sentinel.txt"
        outside_file.write_text("DO_NOT_DELETE", encoding="utf-8")
        projects_root = get_settings().get_projects_dir().resolve()
        traversal_path = projects_root / ".." / "outside_sentinel.txt"

        async with async_session()() as session:
            tampered = PendingDiskCleanup(
                project_id="tampered-project",
                targets=[
                    {"root": str(projects_root), "path": str(traversal_path)},
                    {"root": str(outside_file.parent), "path": str(outside_file)},
                ],
                freed_bytes_estimate=13,
                status=CLEANUP_STATUS_PENDING,
                attempts=0,
                last_error="",
            )
            session.add(tampered)
            await session.commit()
            tampered_id = str(tampered.id)

        res = await drain_pending_disk_cleanups()
        self.assertEqual(res["processed"], 1)
        self.assertEqual(res["succeeded"], 0)
        self.assertEqual(res["failed"], 1)
        self.assertTrue(outside_file.is_file())
        self.assertEqual(outside_file.read_text(encoding="utf-8"), "DO_NOT_DELETE")

        async with async_session()() as session:
            rec = (
                await session.execute(
                    select(PendingDiskCleanup).where(PendingDiskCleanup.id == tampered_id)
                )
            ).scalar_one()
        self.assertEqual(rec.status, CLEANUP_STATUS_FAILED)
        self.assertEqual(rec.attempts, 1)
        self.assertTrue(rec.last_error)

        # 无磁盘文件的空项目删除同样正常完成且不留垃圾队列记录
        r_create = await self.client.post("/api/projects/", params={"name": "无附件空项目"})
        self.assertEqual(r_create.status_code, 200, r_create.text)
        empty_pid = r_create.json()["project_id"]
        r_del_empty = await self.client.delete(f"/api/projects/{empty_pid}")
        self.assertEqual(r_del_empty.status_code, 200, r_del_empty.text)
        self.assertEqual(r_del_empty.json()["freed_bytes"], 0)
        self.assertEqual(r_del_empty.json()["cleanup_status"], "completed")


if __name__ == "__main__":
    unittest.main()
