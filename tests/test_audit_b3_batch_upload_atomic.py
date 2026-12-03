"""B3 回归测试：招标文件批量上传（及建项附带上传）全批次原子性与零孤立文件清理。"""
from __future__ import annotations

import errno
import os
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from core.settings import get_settings, reset_settings
from core.task_manager import AsyncTask, TaskManager, TaskStatus
from services.database import async_session, close_db, init_db
from services.interpret.persistence import (
    compute_bytes_sha256,
    load_project_fresh,
    load_project_tender_docs,
    resolve_current_tender_version,
    upsert_analysis,
)
from services.main import app
from services.models import Analysis, Document, DocumentType, Project
from services.routers import auth as auth_router
from services.routers import interpret as interpret_router
from services.routers import projects as projects_router
from services.routers.rbac import seed_rbac_defaults


class AuditB3BatchUploadAtomicTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self._orig_env = os.environ.copy()
        self._tmp_dir = tempfile.TemporaryDirectory()
        root = Path(self._tmp_dir.name)

        os.environ["BMP_DEBUG"] = "false"
        os.environ["BMP_DB_TYPE"] = "sqlite"
        os.environ["BMP_DATA_DIR"] = str(root)
        os.environ["BMP_SQLITE_PATH"] = str(root / "test_b3.db")
        os.environ["BMP_AUTH_ENABLED"] = "false"
        os.environ["BMP_DISABLE_NEWS_SCHEDULER"] = "1"

        await close_db()
        reset_settings()
        auth_router.reset_login_rate_limits()
        TaskManager._instance = None
        interpret_router._PROJECT_TASKS.clear()

        await init_db()
        async with async_session()() as db:
            await seed_rbac_defaults(db)

        self.client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app, raise_app_exceptions=False),
            base_url="http://testserver",
        )

    async def asyncTearDown(self) -> None:
        tm = TaskManager.instance()
        for tid in list(tm._tasks.keys()):
            tm.cancel_task(tid)
        await self.client.aclose()
        await close_db()
        TaskManager._instance = None
        interpret_router._PROJECT_TASKS.clear()
        os.environ.clear()
        os.environ.update(self._orig_env)
        reset_settings()
        auth_router.reset_login_rate_limits()
        self._tmp_dir.cleanup()

    async def _create_project(self, name: str = "B3原子上传测试项目") -> str:
        resp = await self.client.post("/api/projects/", params={"name": name})
        self.assertEqual(resp.status_code, 200, resp.text)
        return resp.json()["project_id"]

    async def _seed_existing_doc_and_analysis(
        self,
        project_id: str,
        filename: str = "existing.txt",
        content: bytes = b"EXISTING_TENDER_CONTENT_V1",
    ) -> dict:
        """上传既有招标附件并写入绑定当前 tender_version 的有效 Analysis。"""
        resp = await self.client.post(
            f"/api/interpret/upload/{project_id}",
            files=[("files", (filename, content, "text/plain"))],
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        up = resp.json()
        doc_id = up["uploaded"][0]["document_id"]
        v1 = up["tender_version"]

        async with async_session()() as db:
            doc = (await db.execute(select(Document).where(Document.id == doc_id))).scalar_one()
            doc.parsed_content = content.decode("utf-8")
            await upsert_analysis(
                db,
                project_id,
                dimensions={
                    "project_info": {
                        "project_name": "既有测试项目",
                        "budget_amount": "500万元",
                    }
                },
                scoring_matrix={
                    "rows": [
                        {
                            "seq": 1,
                            "category": "技术分",
                            "item": "既有核心架构评分项",
                            "score": 40.0,
                        }
                    ],
                    "total_score": 40.0,
                    "row_count": 1,
                },
                sections=[{"title": "第一章 既有招标需求"}],
                merge=False,
                expected_tender_version=v1,
                expected_doc_ids=[doc_id],
                require_tender_docs=True,
            )
            await db.commit()
            file_path = Path(doc.file_path)

        return {
            "doc_id": doc_id,
            "file_path": file_path,
            "content": content,
            "tender_version": v1,
        }

    def _list_project_files(self, project_id: str) -> list[Path]:
        proj_dir = get_settings().get_projects_dir() / project_id
        if not proj_dir.exists():
            return []
        return sorted(p.resolve() for p in proj_dir.rglob("*") if p.is_file())

    def _assert_staging_clean(self) -> None:
        staging_root = get_settings().get_uploads_dir() / interpret_router.STAGING_SUBDIR
        if staging_root.exists():
            leftovers = list(staging_root.rglob("*"))
            self.assertEqual(leftovers, [], f"临时暂存区存在未清理残留: {leftovers}")

    async def _assert_existing_state_intact(self, project_id: str, seeded: dict) -> None:
        """断言既有附件（DB 记录 + 磁盘文件）与已有 Analysis 完全未受影响。"""
        expected_path = seeded["file_path"].resolve()
        self.assertTrue(expected_path.is_file(), "既有附件物理文件不应被删除")
        self.assertEqual(expected_path.read_bytes(), seeded["content"], "既有附件内容不应被改动")
        self.assertEqual(
            self._list_project_files(project_id),
            [expected_path],
            "项目目录下不应残留任何新上传的孤立或半截文件",
        )
        self._assert_staging_clean()

        async with async_session()() as db:
            proj = await load_project_fresh(db, project_id)
            docs = await load_project_tender_docs(db, project_id, populate_existing=True)
            self.assertEqual(len(docs), 1)
            self.assertEqual(str(docs[0].id), seeded["doc_id"])
            self.assertEqual(docs[0].original_name, "existing.txt")
            self.assertEqual(Path(docs[0].file_path).resolve(), expected_path)
            self.assertEqual(str(proj.tender_doc_id), seeded["doc_id"])
            self.assertEqual(
                resolve_current_tender_version(proj, docs),
                seeded["tender_version"],
            )
            history = (proj.config or {}).get("analysis_history") or []
            self.assertEqual(history, [], "失败批次不应写入历史归档")

            ana = (
                await db.execute(select(Analysis).where(Analysis.project_id == project_id))
            ).scalar_one_or_none()
            self.assertIsNotNone(ana)
            self.assertEqual(
                ana.scoring_matrix["rows"][0]["item"],
                "既有核心架构评分项",
            )
            self.assertEqual(
                ana.dimensions["project_info"]["project_name"],
                "既有测试项目",
            )

    async def test_scene1_preflight_and_staging_failures_leave_zero_orphans(self) -> None:
        """场景 1：已有 existing.txt + Analysis；非法格式/超大/空文件/同批重名/暂存写失败 -> 整批拒绝，零孤立文件且既有数据完好。"""
        project_id = await self._create_project("场景1-预检与暂存失败")
        seeded = await self._seed_existing_doc_and_analysis(project_id)

        # 1a) 第 2 个文件扩展名非法：file1.txt + file2.exe
        r_ext = await self.client.post(
            f"/api/interpret/upload/{project_id}",
            files=[
                ("files", ("file1.txt", b"VALID_FILE_1_CONTENT", "text/plain")),
                ("files", ("file2.exe", b"MZ_BAD_BINARY", "application/octet-stream")),
            ],
        )
        self.assertEqual(r_ext.status_code, 400, r_ext.text)
        self.assertIn("不支持的文件格式", r_ext.text)
        await self._assert_existing_state_intact(project_id, seeded)

        # 1b) 第 2 个文件超大小限制（file1.txt 先完成暂存，oversized.txt 超限触发清理）
        with patch.object(interpret_router, "MAX_FILE_SIZE", 64):
            r_size = await self.client.post(
                f"/api/interpret/upload/{project_id}",
                files=[
                    ("files", ("file1.txt", b"A" * 32, "text/plain")),
                    ("files", ("oversized.txt", b"B" * 128, "text/plain")),
                ],
            )
        self.assertEqual(r_size.status_code, 400, r_size.text)
        self.assertIn("超过限制", r_size.text)
        await self._assert_existing_state_intact(project_id, seeded)

        # 1c) 第 2 个文件为空文件（0 字节）
        r_empty = await self.client.post(
            f"/api/interpret/upload/{project_id}",
            files=[
                ("files", ("file1.txt", b"VALID_FILE_1", "text/plain")),
                ("files", ("empty.txt", b"", "text/plain")),
            ],
        )
        self.assertEqual(r_empty.status_code, 400, r_empty.text)
        self.assertIn("文件内容为空", r_empty.text)
        await self._assert_existing_state_intact(project_id, seeded)

        # 1d) 同一批次内包含重复同名文件 -> 显式拒绝 400 且无残留
        r_dup = await self.client.post(
            f"/api/interpret/upload/{project_id}",
            files=[
                ("files", ("dup.txt", b"FIRST_COPY", "text/plain")),
                ("files", (" dup.txt ", b"SECOND_COPY", "text/plain")),
            ],
        )
        self.assertEqual(r_dup.status_code, 400, r_dup.text)
        self.assertIn("重复文件名", r_dup.text)
        await self._assert_existing_state_intact(project_id, seeded)

        # 1e) 第 2 个文件写暂存盘时抛 OSError -> 第 1 个暂存文件同步清干净，不触碰正式目录与 DB
        real_stage = interpret_router._stage_upload_file
        stage_calls = 0

        async def _fail_second_stage(*args, **kwargs):
            nonlocal stage_calls
            stage_calls += 1
            if stage_calls == 2:
                # 模拟写入部分数据到暂存目录后磁盘满
                partial = kwargs["batch_staging_dir"] / "partial_second.txt"
                partial.write_bytes(b"HALF_STAGED")
                raise OSError("Simulated staging disk full")
            return await real_stage(*args, **kwargs)

        with patch.object(interpret_router, "_stage_upload_file", side_effect=_fail_second_stage):
            r_stage_err = await self.client.post(
                f"/api/interpret/upload/{project_id}",
                files=[
                    ("files", ("file1.txt", b"VALID_1", "text/plain")),
                    ("files", ("file2.txt", b"VALID_2", "text/plain")),
                ],
            )
        self.assertEqual(r_stage_err.status_code, 500)
        await self._assert_existing_state_intact(project_id, seeded)

    async def test_scene2_and_scene3_stage2_oserror_flush_commit_rollback_and_retry(self) -> None:
        """场景 2 & 3：正式写入 OSError（含半截文件）、flush/commit 抛错（含同名替换场景）全量回滚零孤儿；故障解除后同批重试成功无重复。"""
        project_id = await self._create_project("场景2与3-搬迁与事务失败回滚重试")
        seeded = await self._seed_existing_doc_and_analysis(project_id)

        # ── 2a) 第 2 个文件正式搬迁抛 OSError（并模拟已落下半截文件）──
        real_place = interpret_router._place_staged_file
        place_calls = 0

        def _fail_second_place(staged_path: Path, dest_path: Path) -> None:
            nonlocal place_calls
            place_calls += 1
            if place_calls == 2:
                # 模拟第 2 个文件写入一半后磁盘空间不足
                dest_path.write_bytes(b"HALF_WRITTEN_CORRUPT_FILE")
                raise OSError("Simulated disk full on second file")
            real_place(staged_path, dest_path)

        with patch.object(interpret_router, "_place_staged_file", side_effect=_fail_second_place):
            r_os = await self.client.post(
                f"/api/interpret/upload/{project_id}",
                files=[
                    ("files", ("file1.txt", b"FILE_ONE_BODY", "text/plain")),
                    ("files", ("file2.txt", b"FILE_TWO_BODY", "text/plain")),
                ],
            )
        self.assertEqual(r_os.status_code, 500)
        await self._assert_existing_state_intact(project_id, seeded)

        # ── 2b) 跨文件系统 EXDEV 回退路径中途拷贝失败 -> .part 与已落盘文件均清空 ──
        real_os_replace = os.replace
        real_copy2 = shutil.copy2
        exdev_copy_calls = 0

        def _force_exdev(src, dst):
            if str(interpret_router.STAGING_SUBDIR) in str(src):
                raise OSError(errno.EXDEV, "Invalid cross-device link")
            return real_os_replace(src, dst)

        def _fail_second_copy(src, dst, *args, **kwargs):
            nonlocal exdev_copy_calls
            exdev_copy_calls += 1
            if exdev_copy_calls == 2:
                Path(dst).write_bytes(b"PARTIAL_EXDEV_COPY")
                raise OSError("Simulated EXDEV copy failure")
            return real_copy2(src, dst, *args, **kwargs)

        with (
            patch.object(interpret_router.os, "replace", side_effect=_force_exdev),
            patch.object(interpret_router.shutil, "copy2", side_effect=_fail_second_copy),
        ):
            r_exdev = await self.client.post(
                f"/api/interpret/upload/{project_id}",
                files=[
                    ("files", ("file1.txt", b"EXDEV_FILE_1", "text/plain")),
                    ("files", ("file2.txt", b"EXDEV_FILE_2", "text/plain")),
                ],
            )
        self.assertEqual(r_exdev.status_code, 500)
        await self._assert_existing_state_intact(project_id, seeded)

        # ── 2c) 同名替换 + 新增文件批次，在第 2 个 Document db.flush() 抛异常 ──
        real_flush = AsyncSession.flush
        flush_doc_inserts = 0

        async def _fail_on_second_doc_flush(session_self, *args, **kwargs):
            nonlocal flush_doc_inserts
            has_new_doc = any(isinstance(obj, Document) for obj in session_self.new)
            if has_new_doc:
                flush_doc_inserts += 1
                if flush_doc_inserts == 2:
                    raise RuntimeError("Simulated DB flush error on 2nd document")
            return await real_flush(session_self, *args, **kwargs)

        with patch.object(AsyncSession, "flush", new=_fail_on_second_doc_flush):
            r_flush = await self.client.post(
                f"/api/interpret/upload/{project_id}",
                files=[
                    ("files", ("existing.txt", b"REPLACED_V2_SHOULD_ROLLBACK", "text/plain")),
                    ("files", ("file2.txt", b"EXTRA_FILE_2_ROLLBACK", "text/plain")),
                ],
            )
        self.assertEqual(r_flush.status_code, 500)
        await self._assert_existing_state_intact(project_id, seeded)

        # ── 2d) 同名替换 + 新增文件批次，在 db.commit() 抛异常；同时验证活跃任务不会被误取消 ──
        tm = TaskManager.instance()
        active_task = AsyncTask(
            task_id="active-interpret-task-b3",
            task_type="tender_interpret",
            status=TaskStatus.RUNNING,
            project_id=project_id,
        )
        tm._tasks[active_task.task_id] = active_task
        interpret_router._PROJECT_TASKS[project_id] = {"tender_interpret": active_task.task_id}

        async def _fail_commit(_session_self):
            raise RuntimeError("Simulated DB commit failure")

        with patch.object(AsyncSession, "commit", new=_fail_commit):
            r_commit = await self.client.post(
                f"/api/interpret/upload/{project_id}",
                files=[
                    ("files", ("existing.txt", b"REPLACED_V2_COMMIT_FAIL", "text/plain")),
                    ("files", ("file2.txt", b"EXTRA_FILE_2_COMMIT_FAIL", "text/plain")),
                ],
            )
        self.assertEqual(r_commit.status_code, 500)
        await self._assert_existing_state_intact(project_id, seeded)
        self.assertEqual(
            active_task.status,
            TaskStatus.RUNNING,
            "commit 失败回滚时不应取消正在运行的解析/解读任务",
        )

        # ── 场景 3a) 故障解除后，用同一批次（同名替换 existing.txt + 新增 file2.txt）重试上传 ──
        new_existing_bytes = b"REPLACED_EXISTING_V2_FINAL"
        file2_bytes = b"NEW_ATTACHMENT_FILE_2_FINAL"
        r_retry = await self.client.post(
            f"/api/interpret/upload/{project_id}",
            files=[
                ("files", ("existing.txt", new_existing_bytes, "text/plain")),
                ("files", ("file2.txt", file2_bytes, "text/plain")),
            ],
        )
        self.assertEqual(r_retry.status_code, 200, r_retry.text)
        body = r_retry.json()
        self.assertEqual(body["total"], 2)
        self.assertEqual(body["replaced_count"], 1)
        self.assertEqual(body["replaced_document_ids"], [seeded["doc_id"]])
        self.assertTrue(body["analysis_invalidated"])
        self.assertTrue(body["archived_history_id"])
        self.assertNotEqual(body["tender_version"], seeded["tender_version"])
        self.assertGreaterEqual(body["cancelled_tasks"], 1)
        self.assertEqual(active_task.status, TaskStatus.CANCELLED)

        # 旧同名文件在 commit 成功后已清理；项目目录仅剩本次 2 个新文件，暂存区为空
        self.assertFalse(seeded["file_path"].exists(), "commit 成功后旧同名物理文件应被清理")
        self._assert_staging_clean()

        async with async_session()() as db:
            docs_after = await load_project_tender_docs(db, project_id, populate_existing=True)
            self.assertEqual(len(docs_after), 2, "重试成功后不应产生重复 Document 记录")
            by_name = {d.original_name: d for d in docs_after}
            self.assertEqual(set(by_name.keys()), {"existing.txt", "file2.txt"})

            disk_files = self._list_project_files(project_id)
            expected_disk = sorted(Path(d.file_path).resolve() for d in docs_after)
            self.assertEqual(disk_files, expected_disk, "磁盘文件应与 DB 记录严格一一对应")
            self.assertEqual(Path(by_name["existing.txt"].file_path).read_bytes(), new_existing_bytes)
            self.assertEqual(Path(by_name["file2.txt"].file_path).read_bytes(), file2_bytes)
            self.assertEqual(
                by_name["existing.txt"].doc_metadata["content_sha256"],
                compute_bytes_sha256(new_existing_bytes),
            )
            self.assertEqual(
                by_name["file2.txt"].doc_metadata["content_sha256"],
                compute_bytes_sha256(file2_bytes),
            )

            proj_after = await load_project_fresh(db, project_id)
            self.assertEqual(str(proj_after.tender_doc_id), str(by_name["existing.txt"].id))
            history_after = (proj_after.config or {}).get("analysis_history") or []
            self.assertEqual(len(history_after), 1)
            self.assertEqual(history_after[0]["reason"], "replaced")

    async def test_scene2_fresh_project_dir_cleaned_on_stage2_failure_and_retry_succeeds(self) -> None:
        """补充场景：尚无磁盘目录的新项目在阶段 2 失败时连空项目目录一并回收，重试后成功入库无重复。"""
        project_id = await self._create_project("新项目-失败清目录与重试")
        proj_dir = get_settings().get_projects_dir() / project_id
        self.assertFalse(proj_dir.exists())

        async def _fail_record_change(*_args, **_kwargs):
            raise RuntimeError("Simulated record_tender_change_and_invalidate failure")

        with patch.object(
            interpret_router,
            "record_tender_change_and_invalidate",
            side_effect=_fail_record_change,
        ):
            r_fail = await self.client.post(
                f"/api/interpret/upload/{project_id}",
                files=[
                    ("files", ("part1.txt", b"PART_1_DATA", "text/plain")),
                    ("files", ("part2.txt", b"PART_2_DATA", "text/plain")),
                ],
            )
        self.assertEqual(r_fail.status_code, 500)
        self.assertFalse(proj_dir.exists(), "新项目阶段 2 失败后不应残留空项目目录或孤立文件")
        self._assert_staging_clean()

        async with async_session()() as db:
            docs_mid = await load_project_tender_docs(db, project_id, populate_existing=True)
            self.assertEqual(docs_mid, [])

        # 故障解除后用完全相同批次重试
        r_ok = await self.client.post(
            f"/api/interpret/upload/{project_id}",
            files=[
                ("files", ("part1.txt", b"PART_1_DATA", "text/plain")),
                ("files", ("part2.txt", b"PART_2_DATA", "text/plain")),
            ],
        )
        self.assertEqual(r_ok.status_code, 200, r_ok.text)
        self.assertEqual(r_ok.json()["total"], 2)
        self._assert_staging_clean()

        async with async_session()() as db:
            docs_final = await load_project_tender_docs(db, project_id, populate_existing=True)
            self.assertEqual(len(docs_final), 2)
            self.assertEqual(
                {d.original_name for d in docs_final},
                {"part1.txt", "part2.txt"},
            )
            self.assertEqual(
                self._list_project_files(project_id),
                sorted(Path(d.file_path).resolve() for d in docs_final),
            )

    async def test_scene4_create_project_with_tender_file_atomic_cleanup(self) -> None:
        """场景 4：POST /api/projects/ 携带 tender_file 创建项目，校验失败或 DB 提交失败不留孤立文件/空目录，重试正常入库。"""
        projects_root = get_settings().get_projects_dir()

        # 4a) 预检失败：非法格式 / 空文件 / 超大文件(413)
        r_bad_ext = await self.client.post(
            "/api/projects/",
            params={"name": "非法附件项目"},
            files={"tender_file": ("virus.exe", b"BAD_BIN", "application/octet-stream")},
        )
        self.assertEqual(r_bad_ext.status_code, 400, r_bad_ext.text)

        r_empty = await self.client.post(
            "/api/projects/",
            params={"name": "空附件项目"},
            files={"tender_file": ("empty.txt", b"", "text/plain")},
        )
        self.assertEqual(r_empty.status_code, 400, r_empty.text)

        with patch.object(projects_router, "MAX_FILE_SIZE", 32):
            r_big = await self.client.post(
                "/api/projects/",
                params={"name": "超大附件项目"},
                files={"tender_file": ("huge.txt", b"X" * 64, "text/plain")},
            )
        self.assertEqual(r_big.status_code, 413, r_big.text)
        self._assert_staging_clean()
        if projects_root.exists():
            self.assertEqual(list(projects_root.rglob("*")), [])

        # 4b) 落盘后 DB commit 抛错 -> Project 与 Document 全回滚，新文件与空项目目录全部清理
        async def _fail_commit(_session_self):
            raise RuntimeError("Simulated create_project commit failure")

        with patch.object(AsyncSession, "commit", new=_fail_commit):
            r_commit_fail = await self.client.post(
                "/api/projects/",
                params={"name": "提交失败回滚项目"},
                files={"tender_file": ("initial_tender.txt", b"INITIAL_TENDER_CONTENT", "text/plain")},
            )
        self.assertEqual(r_commit_fail.status_code, 500)
        self._assert_staging_clean()
        if projects_root.exists():
            self.assertEqual(
                list(projects_root.rglob("*")),
                [],
                "创建项目 commit 失败后 projects 目录下不应残留孤立文件或空目录",
            )
        async with async_session()() as db:
            projs = list((await db.execute(select(Project))).scalars().all())
            docs = list((await db.execute(select(Document))).scalars().all())
            self.assertEqual(projs, [])
            self.assertEqual(docs, [])

        # 4c) 故障解除后重试创建 -> 成功入库，文件与哈希正确，暂存区干净
        tender_bytes = b"INITIAL_TENDER_CONTENT_OK"
        r_ok = await self.client.post(
            "/api/projects/",
            params={"name": "提交恢复成功项目"},
            files={"tender_file": ("initial_tender.txt", tender_bytes, "text/plain")},
        )
        self.assertEqual(r_ok.status_code, 200, r_ok.text)
        created_pid = r_ok.json()["project_id"]
        self.assertTrue(r_ok.json()["workflow"]["has_tender_doc"])
        self._assert_staging_clean()

        async with async_session()() as db:
            proj = await load_project_fresh(db, created_pid)
            self.assertIsNotNone(proj)
            docs = await load_project_tender_docs(db, created_pid, populate_existing=True)
            self.assertEqual(len(docs), 1)
            self.assertEqual(str(proj.tender_doc_id), str(docs[0].id))
            self.assertEqual(docs[0].original_name, "initial_tender.txt")
            self.assertEqual(docs[0].doc_metadata["content_sha256"], compute_bytes_sha256(tender_bytes))
            disk_path = Path(docs[0].file_path).resolve()
            self.assertTrue(disk_path.is_file())
            self.assertEqual(disk_path.read_bytes(), tender_bytes)
            self.assertEqual(self._list_project_files(created_pid), [disk_path])


if __name__ == "__main__":
    unittest.main()
