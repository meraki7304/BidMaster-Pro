"""B1 审计修复回归测试：Word 异步任务防串单隔离、精确去重键复用与并发配额保护。

覆盖范围：
1. 核心串单防护（并发隔离 + 配额忙碌双边界）：
   - 文件 A 排版挂起（asyncio.Event）时提交文件 B 的格式检查：
     a) 默认多并发配额下拿到独立新 task_id（already_running=False），各自使用独立临时文件并产出各自正确结果；
     b) 单用户单并发配额（BMP_WORD_TASK_MAX_CONCURRENT=1）下返回 HTTP 409（code=WORD_TASK_BUSY）及运行中任务摘要，
        绝不把 A 的 task_id 当成 B 的结果返回，且不残留多余临时文件；配额满时对 A 的完全相同重试仍可幂等复用；
     c) 默认 3 并发上限被占满时，第 4 个不同 Word 任务返回 409 WORD_TASK_BUSY，取消其中 1 个后立即放行。
2. 全维度去重键隔离：
   - 同文件 A 不同操作（format / check / diff / beautify / pdf）均不复用原任务；
   - 同文件 A 不同模板（通用标准标书 vs 政府采购标书）不复用；规范化别名（default vs 通用标准标书）准确复用；
   - 同文件名但不同字节内容不复用；
   - 双版本修订对比（/revision）区分 original/revised 内容哈希、文件先后顺序及 author 参数；
   - 项目版式检查（/project/{project_id}/check）按用户、项目、模板、copy_type 及章节内容快照隔离；
   - 多用户隔离（auth 模式下 user1 与 user2 上传完全相同文件互不复用、互不占用并发配额，且跨用户查任务被 403 拒绝）。
3. 幂等重试、终态新建与并发竞态锁：
   - 并发 gather 同时提交 5 个完全相同请求 -> 仅创建 1 个任务（1 次 already_running=False，4 次 already_running=True），仅落盘 1 份临时文件；
   - 任务完成或取消后再次提交完全相同请求 -> 创建全新 task_id（already_running=False）。
"""
from __future__ import annotations

import asyncio
import io
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx
from docx import Document

from core.settings import get_settings, reset_settings
from core.task_manager import TaskManager, TaskStatus
from services.database import async_session, close_db, init_db
from services.main import app
from services.models import Chapter, Project, User
from services.routers import auth as auth_router
from services.routers import format_doc as format_doc_router
from services.routers.rbac import seed_rbac_defaults


def _make_docx_bytes(paragraphs: list[str], *, title: str | None = None) -> bytes:
    """生成真实合法的 .docx 字节流，确保通过魔数校验与 python-docx 真实处理。"""
    doc = Document()
    if title:
        doc.add_heading(title, level=1)
    for text in paragraphs:
        doc.add_paragraph(text)
    buf = io.BytesIO()
    doc.save(buf)
    return buf.getvalue()


def _read_docx_text(path: str | Path) -> str:
    doc = Document(str(path))
    return "\n".join(p.text for p in doc.paragraphs)


async def _wait_for_task_terminal(task_id: str, *, timeout: float = 10.0):
    tm = TaskManager.instance()
    deadline = asyncio.get_running_loop().time() + timeout
    while asyncio.get_running_loop().time() < deadline:
        t = tm.get_task(task_id)
        if t and t.status in (TaskStatus.COMPLETED, TaskStatus.FAILED, TaskStatus.CANCELLED):
            return t
        await asyncio.sleep(0.02)
    raise TimeoutError(f"等待任务 {task_id} 终态超时")


async def _reset_task_manager() -> None:
    tm = TaskManager.instance()
    for tid in list(tm._tasks.keys()):
        tm.cancel_task(tid)
    pending_bgs = [bg for bg in list(tm._background_tasks) if not bg.done()]
    if pending_bgs:
        await asyncio.gather(*pending_bgs, return_exceptions=True)
    if tm._cleanup_runner is not None and not tm._cleanup_runner.done():
        tm._cleanup_runner.cancel()
        await asyncio.gather(tm._cleanup_runner, return_exceptions=True)
    tm._cleanup_runner = None
    tm._tasks.clear()
    tm._bg_tasks.clear()
    tm._background_tasks.clear()
    tm._submit_lock = None
    tm._submit_lock_loop = None


class AuditB1WordTaskIsolationTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self._orig_env = os.environ.copy()
        self._tmp_dir = tempfile.TemporaryDirectory()
        self._root = Path(self._tmp_dir.name)

        os.environ["BMP_DEBUG"] = "false"
        os.environ["BMP_DB_TYPE"] = "sqlite"
        os.environ["BMP_DATA_DIR"] = str(self._root)
        os.environ["BMP_SQLITE_PATH"] = str(self._root / "test_audit_b1.db")
        os.environ["BMP_AUTH_ENABLED"] = "false"
        os.environ["BMP_ADMIN_EMAIL"] = "admin@b1-word.test"
        os.environ["BMP_ADMIN_PASSWORD"] = "AdminStrong#2026"
        os.environ["BMP_DISABLE_NEWS_SCHEDULER"] = "1"
        os.environ.pop("BMP_WORD_TASK_MAX_CONCURRENT", None)

        await _reset_task_manager()
        await close_db()
        reset_settings()
        auth_router.reset_login_rate_limits()
        await init_db()
        async with async_session()() as db:
            await seed_rbac_defaults(db)

        transport = httpx.ASGITransport(app=app)
        self.client = httpx.AsyncClient(transport=transport, base_url="http://testserver")

    async def asyncTearDown(self) -> None:
        await _reset_task_manager()
        await self.client.aclose()
        await close_db()
        os.environ.clear()
        os.environ.update(self._orig_env)
        reset_settings()
        auth_router.reset_login_rate_limits()
        self._tmp_dir.cleanup()

    async def _create_project(self, name: str, chapter_content: str, *, user_id: str | None = None) -> tuple[str, str]:
        from sqlalchemy import select

        async with async_session()() as db:
            if user_id:
                uid = user_id
            else:
                user = (await db.execute(select(User).limit(1))).scalar_one()
                uid = user.id
            proj = Project(user_id=uid, name=name, status="generating", config={})
            db.add(proj)
            await db.flush()
            ch = Chapter(
                project_id=proj.id,
                title="第一章 总体技术方案",
                content=chapter_content,
                mode="A",
                status="generated",
                word_count=len(chapter_content),
                sort_order=0,
            )
            db.add(ch)
            await db.commit()
            return str(proj.id), str(ch.id)

    def _patch_gated_doc_format(self, gates_by_filename: dict[str, tuple[asyncio.Event, asyncio.Event]]):
        """按 orig_filename 注入精确挂起点（entered_event, release_event），同时执行真实排版/检查逻辑。"""
        orig_do_doc = format_doc_router._do_doc_format_task

        async def _wrapped(task, *, temp_path, template, mode, orig_filename):
            gate = gates_by_filename.get(orig_filename)
            if gate is not None:
                entered, release = gate
                entered.set()
                await release.wait()
            return await orig_do_doc(
                task,
                temp_path=temp_path,
                template=template,
                mode=mode,
                orig_filename=orig_filename,
            )

        return patch.object(format_doc_router, "_do_doc_format_task", side_effect=_wrapped)

    # ── 1. 核心验收：文件 A 排版中提交文件 B 检查（并发隔离 + 单并发 409 忙碌） ──

    async def test_file_a_formatting_while_file_b_checking_never_shares_task_and_produces_isolated_outputs(self) -> None:
        doc_a = _make_docx_bytes(
            ["一、文件A独有章节", "这是文件A的核心技术方案内容，包含唯一标记 TOKEN_FILE_A_ONLY。"],
            title="文件A投标书",
        )
        doc_b = _make_docx_bytes(
            ["一、文件B独有章节", "这是文件B的格式检查测试文本，包含唯一标记 TOKEN_FILE_B_ONLY。"],
            title="文件B投标书",
        )

        a_entered = asyncio.Event()
        a_release = asyncio.Event()
        b_entered = asyncio.Event()
        b_release = asyncio.Event()

        with self._patch_gated_doc_format(
            {
                "file_a.docx": (a_entered, a_release),
                "file_b.docx": (b_entered, b_release),
            }
        ):
            # 1) 提交文件 A 一键排版并确认其已进入运行态挂起
            resp_a = await self.client.post(
                "/api/format/format",
                params={"template": "通用标准标书", "mode": "format", "async_mode": "true"},
                files={"file": ("file_a.docx", doc_a, "application/vnd.openxmlformats-officedocument.wordprocessingml.document")},
            )
            self.assertEqual(resp_a.status_code, 200, resp_a.text)
            body_a = resp_a.json()
            self.assertFalse(body_a["already_running"])
            task_id_a = body_a["task_id"]
            await asyncio.wait_for(a_entered.wait(), timeout=3.0)

            # 2) 文件 A 正在排版时，提交文件 B 的格式检查 -> 绝不能拿到 A 的 task_id
            resp_b = await self.client.post(
                "/api/format/check-format",
                params={"template": "通用标准标书", "async_mode": "true"},
                files={"file": ("file_b.docx", doc_b, "application/vnd.openxmlformats-officedocument.wordprocessingml.document")},
            )
            self.assertEqual(resp_b.status_code, 200, resp_b.text)
            body_b = resp_b.json()
            self.assertFalse(body_b["already_running"])
            task_id_b = body_b["task_id"]
            self.assertNotEqual(task_id_a, task_id_b)
            await asyncio.wait_for(b_entered.wait(), timeout=3.0)

            tm = TaskManager.instance()
            task_a = tm.get_task(task_id_a)
            task_b = tm.get_task(task_id_b)
            self.assertIsNotNone(task_a)
            self.assertIsNotNone(task_b)
            self.assertTrue(task_a.meta.get("dedup_key"))
            self.assertTrue(task_b.meta.get("dedup_key"))
            self.assertNotEqual(task_a.meta["dedup_key"], task_b.meta["dedup_key"])

            # 3) 释放两个任务，验证各自产出准确隔离的真实结果
            a_release.set()
            b_release.set()

            done_a = await _wait_for_task_terminal(task_id_a)
            done_b = await _wait_for_task_terminal(task_id_b)
            self.assertEqual(done_a.status, TaskStatus.COMPLETED, done_a.error)
            self.assertEqual(done_b.status, TaskStatus.COMPLETED, done_b.error)

            self.assertTrue(done_a.result["success"])
            self.assertEqual(done_a.result["tool"], "format")
            self.assertEqual(done_a.result["filename"], "file_a.docx")
            out_a = Path(done_a.result["data"]["output_path"])
            self.assertTrue(out_a.is_file())
            text_a = _read_docx_text(out_a)
            self.assertIn("TOKEN_FILE_A_ONLY", text_a)
            self.assertNotIn("TOKEN_FILE_B_ONLY", text_a)

            self.assertTrue(done_b.result["success"])
            self.assertEqual(done_b.result["tool"], "check")
            self.assertEqual(done_b.result["filename"], "file_b.docx")
            self.assertIn("compliance_rate", done_b.result["data"])

    async def test_single_concurrency_limit_returns_409_busy_for_different_file_but_reuses_exact_retry(self) -> None:
        os.environ["BMP_WORD_TASK_MAX_CONCURRENT"] = "1"
        doc_a = _make_docx_bytes(["一、方案A", "文件A内容"])
        doc_b = _make_docx_bytes(["一、方案B", "文件B内容"])

        a_entered = asyncio.Event()
        a_release = asyncio.Event()

        with self._patch_gated_doc_format({"file_a.docx": (a_entered, a_release)}):
            r_a = await self.client.post(
                "/api/format/format",
                params={"template": "通用标准标书", "mode": "format", "async_mode": "true"},
                files={"file": ("file_a.docx", doc_a, "application/vnd.openxmlformats-officedocument.wordprocessingml.document")},
            )
            self.assertEqual(r_a.status_code, 200, r_a.text)
            task_id_a = r_a.json()["task_id"]
            await asyncio.wait_for(a_entered.wait(), timeout=3.0)

            uploads_root = get_settings().get_uploads_dir() / "formatted"
            files_before = sorted(p.name for p in uploads_root.rglob("*") if p.is_file())

            # 单并发配额下提交文件 B 的格式检查 -> 必须明确返回 409 WORD_TASK_BUSY，绝不能返回 task_id_a
            r_b = await self.client.post(
                "/api/format/check-format",
                params={"template": "通用标准标书", "async_mode": "true"},
                files={"file": ("file_b.docx", doc_b, "application/vnd.openxmlformats-officedocument.wordprocessingml.document")},
            )
            self.assertEqual(r_b.status_code, 409, r_b.text)
            busy = r_b.json()
            self.assertEqual(busy["code"], "WORD_TASK_BUSY")
            self.assertEqual(busy["max_concurrent"], 1)
            self.assertEqual(busy["active_count"], 1)
            self.assertNotIn("task_id", busy)
            self.assertEqual(len(busy["active_tasks"]), 1)
            self.assertEqual(busy["active_tasks"][0]["task_id"], task_id_a)
            self.assertEqual(busy["active_tasks"][0]["operation"], "format")
            self.assertEqual(busy["active_tasks"][0]["filename"], "file_a.docx")

            # 被 409 拒绝的请求不落盘残留垃圾临时文件
            files_after_busy = sorted(p.name for p in uploads_root.rglob("*") if p.is_file())
            self.assertEqual(files_before, files_after_busy)

            # 配额已满（1/1）时，完全相同的重试仍必须准确复用 task_id_a（already_running=True）
            r_retry = await self.client.post(
                "/api/format/format",
                params={"template": "通用标准标书", "mode": "format", "async_mode": "true"},
                files={"file": ("file_a.docx", doc_a, "application/vnd.openxmlformats-officedocument.wordprocessingml.document")},
            )
            self.assertEqual(r_retry.status_code, 200, r_retry.text)
            self.assertTrue(r_retry.json()["already_running"])
            self.assertEqual(r_retry.json()["task_id"], task_id_a)

            # 释放 A 并等待完成后，再次提交 B 立即放行拿到新 task_id
            a_release.set()
            await _wait_for_task_terminal(task_id_a)

            r_b2 = await self.client.post(
                "/api/format/check-format",
                params={"template": "通用标准标书", "async_mode": "true"},
                files={"file": ("file_b.docx", doc_b, "application/vnd.openxmlformats-officedocument.wordprocessingml.document")},
            )
            self.assertEqual(r_b2.status_code, 200, r_b2.text)
            self.assertFalse(r_b2.json()["already_running"])
            self.assertNotEqual(r_b2.json()["task_id"], task_id_a)
            await _wait_for_task_terminal(r_b2.json()["task_id"])

    async def test_default_concurrency_quota_blocks_fourth_distinct_word_task_and_recovers_after_cancel(self) -> None:
        doc1 = _make_docx_bytes(["文档1内容"])
        doc2 = _make_docx_bytes(["文档2内容"])
        doc3 = _make_docx_bytes(["文档3内容"])
        doc4 = _make_docx_bytes(["文档4内容"])

        release_all = asyncio.Event()
        entered_count = 0
        three_entered = asyncio.Event()

        async def _hold_doc(task, *, temp_path, template, mode, orig_filename):
            nonlocal entered_count
            entered_count += 1
            if entered_count >= 3:
                three_entered.set()
            await release_all.wait()
            return {"success": True, "data": {}, "tool": mode, "filename": orig_filename}

        with patch.object(format_doc_router, "_do_doc_format_task", side_effect=_hold_doc):
            r1 = await self.client.post(
                "/api/format/format",
                params={"template": "通用标准标书", "async_mode": "true"},
                files={"file": ("d1.docx", doc1, "application/vnd.openxmlformats-officedocument.wordprocessingml.document")},
            )
            r2 = await self.client.post(
                "/api/format/check-format",
                params={"template": "通用标准标书", "async_mode": "true"},
                files={"file": ("d2.docx", doc2, "application/vnd.openxmlformats-officedocument.wordprocessingml.document")},
            )
            r3 = await self.client.post(
                "/api/format/diff-format",
                params={"template": "通用标准标书", "async_mode": "true"},
                files={"file": ("d3.docx", doc3, "application/vnd.openxmlformats-officedocument.wordprocessingml.document")},
            )
            self.assertEqual(r1.status_code, 200)
            self.assertEqual(r2.status_code, 200)
            self.assertEqual(r3.status_code, 200)
            ids = {r1.json()["task_id"], r2.json()["task_id"], r3.json()["task_id"]}
            self.assertEqual(len(ids), 3)
            await asyncio.wait_for(three_entered.wait(), timeout=3.0)

            # 第 4 个不同任务（beautify）触发 409 WORD_TASK_BUSY
            r4 = await self.client.post(
                "/api/format/beautify",
                params={"async_mode": "true"},
                files={"file": ("d4.docx", doc4, "application/vnd.openxmlformats-officedocument.wordprocessingml.document")},
            )
            self.assertEqual(r4.status_code, 409, r4.text)
            self.assertEqual(r4.json()["code"], "WORD_TASK_BUSY")
            self.assertEqual(r4.json()["max_concurrent"], 3)
            self.assertEqual(r4.json()["active_count"], 3)

            # 第 4 个跨接口（/revision）同样受同一单用户独立 Word 并发配额限制
            r_rev_busy = await self.client.post(
                "/api/format/revision",
                params={"author": "审阅人", "async_mode": "true"},
                files={
                    "original": ("d1.docx", doc1, "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
                    "revised": ("d2.docx", doc2, "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
                },
            )
            self.assertEqual(r_rev_busy.status_code, 409, r_rev_busy.text)
            self.assertEqual(r_rev_busy.json()["code"], "WORD_TASK_BUSY")

            # 取消其中 1 个运行中任务后，立即释放配额允许第 4 个提交
            cancel_resp = await self.client.post(f"/api/tasks/{r1.json()['task_id']}/cancel")
            self.assertEqual(cancel_resp.status_code, 200)
            self.assertTrue(cancel_resp.json()["cancelled"])

            r4_ok = await self.client.post(
                "/api/format/beautify",
                params={"async_mode": "true"},
                files={"file": ("d4.docx", doc4, "application/vnd.openxmlformats-officedocument.wordprocessingml.document")},
            )
            self.assertEqual(r4_ok.status_code, 200, r4_ok.text)
            self.assertFalse(r4_ok.json()["already_running"])
            self.assertNotIn(r4_ok.json()["task_id"], ids)

            release_all.set()
            for tid in (r2.json()["task_id"], r3.json()["task_id"], r4_ok.json()["task_id"]):
                await _wait_for_task_terminal(tid)

    # ── 2. 同文件不同操作 / 不同模板 / 模板别名 / 同名不同内容隔离 ───────────

    async def test_same_file_different_operations_templates_and_same_name_different_bytes_never_reuse(self) -> None:
        os.environ["BMP_WORD_TASK_MAX_CONCURRENT"] = "10"
        doc_a = _make_docx_bytes(["一、同一文档内容", "用于验证不同操作与模板的去重键隔离。"])
        doc_a_modified = _make_docx_bytes(["一、同一文档内容", "同名但内容已变更的新版本。"])

        release_all = asyncio.Event()

        async def _hold_doc(task, *, temp_path, template, mode, orig_filename):
            await release_all.wait()
            return {"success": True, "data": {"temp_path": str(temp_path)}, "tool": mode, "filename": orig_filename}

        async def _hold_pdf(task, *, temp_path, template, uid, orig_filename):
            await release_all.wait()
            return {"success": True, "data": {"temp_path": str(temp_path)}, "tool": "pdf", "filename": orig_filename}

        with (
            patch.object(format_doc_router, "_do_doc_format_task", side_effect=_hold_doc),
            patch.object(format_doc_router, "_do_export_pdf_task", side_effect=_hold_pdf),
        ):
            r_fmt = await self.client.post(
                "/api/format/format",
                params={"template": "通用标准标书", "mode": "format", "async_mode": "true"},
                files={"file": ("same.docx", doc_a, "application/vnd.openxmlformats-officedocument.wordprocessingml.document")},
            )
            r_chk = await self.client.post(
                "/api/format/check-format",
                params={"template": "通用标准标书", "async_mode": "true"},
                files={"file": ("same.docx", doc_a, "application/vnd.openxmlformats-officedocument.wordprocessingml.document")},
            )
            r_diff = await self.client.post(
                "/api/format/diff-format",
                params={"template": "通用标准标书", "async_mode": "true"},
                files={"file": ("same.docx", doc_a, "application/vnd.openxmlformats-officedocument.wordprocessingml.document")},
            )
            r_bty = await self.client.post(
                "/api/format/beautify",
                params={"async_mode": "true"},
                files={"file": ("same.docx", doc_a, "application/vnd.openxmlformats-officedocument.wordprocessingml.document")},
            )
            r_pdf = await self.client.post(
                "/api/format/export-pdf",
                params={"template": "通用标准标书", "async_mode": "true"},
                files={"file": ("same.docx", doc_a, "application/vnd.openxmlformats-officedocument.wordprocessingml.document")},
            )
            r_tpl2 = await self.client.post(
                "/api/format/format",
                params={"template": "政府采购标书", "mode": "format", "async_mode": "true"},
                files={"file": ("same.docx", doc_a, "application/vnd.openxmlformats-officedocument.wordprocessingml.document")},
            )
            # 同名 same.docx 但内容字节不同 -> 必须创建新任务
            r_mod = await self.client.post(
                "/api/format/format",
                params={"template": "通用标准标书", "mode": "format", "async_mode": "true"},
                files={"file": ("same.docx", doc_a_modified, "application/vnd.openxmlformats-officedocument.wordprocessingml.document")},
            )

            all_responses = [r_fmt, r_chk, r_diff, r_bty, r_pdf, r_tpl2, r_mod]
            for resp in all_responses:
                self.assertEqual(resp.status_code, 200, resp.text)
                self.assertFalse(resp.json()["already_running"])

            task_ids = [resp.json()["task_id"] for resp in all_responses]
            self.assertEqual(len(set(task_ids)), len(all_responses), "不同操作/模板/字节内容绝不能共用 task_id")

            # 模板规范化别名（default -> 通用标准标书）同文件同操作应准确复用 r_fmt
            r_alias = await self.client.post(
                "/api/format/format",
                params={"template": "default", "mode": "format", "async_mode": "true"},
                files={"file": ("same.docx", doc_a, "application/vnd.openxmlformats-officedocument.wordprocessingml.document")},
            )
            self.assertEqual(r_alias.status_code, 200)
            self.assertTrue(r_alias.json()["already_running"])
            self.assertEqual(r_alias.json()["task_id"], r_fmt.json()["task_id"])

            # /format?mode=check 与 /check-format 对同文件同模板规范化后操作一致 -> 复用 r_chk
            r_chk_via_format = await self.client.post(
                "/api/format/format",
                params={"template": "通用标准标书", "mode": "check", "async_mode": "true"},
                files={"file": ("same.docx", doc_a, "application/vnd.openxmlformats-officedocument.wordprocessingml.document")},
            )
            self.assertEqual(r_chk_via_format.status_code, 200)
            self.assertTrue(r_chk_via_format.json()["already_running"])
            self.assertEqual(r_chk_via_format.json()["task_id"], r_chk.json()["task_id"])

            release_all.set()
            temp_paths: list[str] = []
            for tid in task_ids:
                t = await _wait_for_task_terminal(tid)
                self.assertEqual(t.status, TaskStatus.COMPLETED)
                temp_paths.append(t.result["data"]["temp_path"])
            self.assertEqual(len(set(temp_paths)), len(task_ids), "每个独立任务必须落盘到唯一临时文件路径")

    # ── 3. 双版本修订对比 /revision：双文件哈希、顺序与 author 隔离 ──────────

    async def test_revision_task_dedup_isolates_file_hashes_order_and_author(self) -> None:
        os.environ["BMP_WORD_TASK_MAX_CONCURRENT"] = "10"
        doc_v1 = _make_docx_bytes(["一、原版条款", "交付周期为 30 个工作日。"])
        doc_v2 = _make_docx_bytes(["一、原版条款", "交付周期调整为 20 个工作日。"])
        doc_v3 = _make_docx_bytes(["一、原版条款", "交付周期调整为 15 个工作日。"])

        release_all = asyncio.Event()
        orig_do_rev = format_doc_router._do_revision_task

        async def _gated_rev(task, *, orig_path, rev_path, uid, author, orig_filename):
            await release_all.wait()
            return await orig_do_rev(
                task,
                orig_path=orig_path,
                rev_path=rev_path,
                uid=uid,
                author=author,
                orig_filename=orig_filename,
            )

        with patch.object(format_doc_router, "_do_revision_task", side_effect=_gated_rev):
            r1 = await self.client.post(
                "/api/format/revision",
                params={"author": "审阅人甲", "async_mode": "true"},
                files={
                    "original": ("v1.docx", doc_v1, "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
                    "revised": ("v2.docx", doc_v2, "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
                },
            )
            self.assertEqual(r1.status_code, 200, r1.text)
            self.assertFalse(r1.json()["already_running"])
            tid1 = r1.json()["task_id"]

            # 完全相同双文件 + 相同 author（含前后空白规范化）-> 复用 tid1
            r1_dup = await self.client.post(
                "/api/format/revision",
                params={"author": "  审阅人甲 ", "async_mode": "true"},
                files={
                    "original": ("v1.docx", doc_v1, "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
                    "revised": ("v2.docx", doc_v2, "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
                },
            )
            self.assertEqual(r1_dup.status_code, 200)
            self.assertTrue(r1_dup.json()["already_running"])
            self.assertEqual(r1_dup.json()["task_id"], tid1)

            # 不同 author -> 新 task_id
            r_author = await self.client.post(
                "/api/format/revision",
                params={"author": "审阅人乙", "async_mode": "true"},
                files={
                    "original": ("v1.docx", doc_v1, "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
                    "revised": ("v2.docx", doc_v2, "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
                },
            )
            # 交换 original 与 revised 顺序 -> 新 task_id
            r_swap = await self.client.post(
                "/api/format/revision",
                params={"author": "审阅人甲", "async_mode": "true"},
                files={
                    "original": ("v2.docx", doc_v2, "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
                    "revised": ("v1.docx", doc_v1, "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
                },
            )
            # 不同 revised 文件内容 -> 新 task_id
            r_v3 = await self.client.post(
                "/api/format/revision",
                params={"author": "审阅人甲", "async_mode": "true"},
                files={
                    "original": ("v1.docx", doc_v1, "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
                    "revised": ("v3.docx", doc_v3, "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
                },
            )

            all_tids = [tid1, r_author.json()["task_id"], r_swap.json()["task_id"], r_v3.json()["task_id"]]
            self.assertEqual(len(set(all_tids)), 4)

            release_all.set()
            outputs: list[str] = []
            for tid in all_tids:
                t = await _wait_for_task_terminal(tid)
                self.assertEqual(t.status, TaskStatus.COMPLETED, t.error)
                self.assertTrue(t.result["success"])
                out_path = t.result["data"]["output_path"]
                self.assertTrue(Path(out_path).is_file())
                outputs.append(out_path)
            self.assertEqual(len(set(outputs)), 4, "并发修订任务的输出路径必须彼此独立互不覆盖")

    # ── 4. 项目版式检查：项目 / 模板 / copy_type / 正文快照隔离 ────────────

    async def test_project_format_check_isolates_project_template_copy_type_and_content_changes(self) -> None:
        os.environ["BMP_WORD_TASK_MAX_CONCURRENT"] = "10"
        pid1, ch1_id = await self._create_project("项目一", "项目一初始正文内容。")
        pid2, _ = await self._create_project("项目二", "项目二初始正文内容。")

        release_all = asyncio.Event()

        async def _hold_proj_check(task, *, target_project_id, target_tpl, copy_type):
            await release_all.wait()
            return {
                "success": True,
                "project_id": target_project_id,
                "template": target_tpl,
                "copy_type": copy_type,
                "data": {"compliance_rate": 100},
            }

        with patch.object(format_doc_router, "_do_project_format_check_task", side_effect=_hold_proj_check):
            r_p1 = await self.client.post(
                f"/api/format/project/{pid1}/check",
                params={"async_mode": "true"},
                json={"template": "通用标准标书", "copy_type": "正本"},
            )
            self.assertEqual(r_p1.status_code, 200, r_p1.text)
            self.assertFalse(r_p1.json()["already_running"])
            tid_p1 = r_p1.json()["task_id"]

            # 完全相同参数与内容重复提交 -> 复用 tid_p1
            r_p1_dup = await self.client.post(
                f"/api/format/project/{pid1}/check",
                params={"async_mode": "true"},
                json={"template": "通用标准标书", "copy_type": "正本"},
            )
            self.assertEqual(r_p1_dup.status_code, 200)
            self.assertTrue(r_p1_dup.json()["already_running"])
            self.assertEqual(r_p1_dup.json()["task_id"], tid_p1)

            # 不同项目 -> 新 task_id
            r_p2 = await self.client.post(
                f"/api/format/project/{pid2}/check",
                params={"async_mode": "true"},
                json={"template": "通用标准标书", "copy_type": "正本"},
            )
            # 同项目不同模板 -> 新 task_id
            r_p1_tpl = await self.client.post(
                f"/api/format/project/{pid1}/check",
                params={"async_mode": "true"},
                json={"template": "政府采购标书", "copy_type": "正本"},
            )
            # 同项目不同 copy_type -> 新 task_id
            r_p1_copy = await self.client.post(
                f"/api/format/project/{pid1}/check",
                params={"async_mode": "true"},
                json={"template": "通用标准标书", "copy_type": "副本"},
            )

            # 修改项目一章节正文后，同参数再次提交 -> 快照哈希变化，必须创建新 task_id
            r_edit = await self.client.put(
                f"/api/generate/{pid1}/content/{ch1_id}",
                json={"content": "项目一修改后的最新正文内容。"},
            )
            self.assertEqual(r_edit.status_code, 200, r_edit.text)
            r_p1_after_edit = await self.client.post(
                f"/api/format/project/{pid1}/check",
                params={"async_mode": "true"},
                json={"template": "通用标准标书", "copy_type": "正本"},
            )

            distinct_ids = [
                tid_p1,
                r_p2.json()["task_id"],
                r_p1_tpl.json()["task_id"],
                r_p1_copy.json()["task_id"],
                r_p1_after_edit.json()["task_id"],
            ]
            self.assertEqual(len(set(distinct_ids)), 5)

            release_all.set()
            for tid in distinct_ids:
                t = await _wait_for_task_terminal(tid)
                self.assertEqual(t.status, TaskStatus.COMPLETED)

    # ── 5. 并发竞态锁 + 终态后新建验证 ──────────────────────────────────────

    async def test_concurrent_identical_submissions_deduplicated_and_new_task_after_completion(self) -> None:
        doc_a = _make_docx_bytes(["一、竞态压测文档", "并发重复提交仅应创建一个任务。"])
        release_gate = asyncio.Event()
        exec_calls = 0

        async def _hold_doc(task, *, temp_path, template, mode, orig_filename):
            nonlocal exec_calls
            exec_calls += 1
            await release_gate.wait()
            return {"success": True, "data": {"temp_path": str(temp_path)}, "tool": mode, "filename": orig_filename}

        with patch.object(format_doc_router, "_do_doc_format_task", side_effect=_hold_doc):
            async def _submit_once():
                return await self.client.post(
                    "/api/format/format",
                    params={"template": "通用标准标书", "mode": "format", "async_mode": "true"},
                    files={"file": ("race.docx", doc_a, "application/vnd.openxmlformats-officedocument.wordprocessingml.document")},
                )

            responses = await asyncio.gather(*[_submit_once() for _ in range(5)])
            for r in responses:
                self.assertEqual(r.status_code, 200, r.text)

            bodies = [r.json() for r in responses]
            unique_ids = {b["task_id"] for b in bodies}
            self.assertEqual(len(unique_ids), 1, f"并发相同请求必须复用同一 task_id，实际: {unique_ids}")
            created_count = sum(1 for b in bodies if not b["already_running"])
            reused_count = sum(1 for b in bodies if b["already_running"])
            self.assertEqual(created_count, 1)
            self.assertEqual(reused_count, 4)

            uploads_root = get_settings().get_uploads_dir() / "formatted"
            disk_files = [p for p in uploads_root.rglob("*.docx") if p.is_file()]
            self.assertEqual(len(disk_files), 1, "并发重复提交不应在磁盘落盘多份重复临时文件")

            first_tid = next(iter(unique_ids))
            release_gate.set()
            done_first = await _wait_for_task_terminal(first_tid)
            self.assertEqual(done_first.status, TaskStatus.COMPLETED)
            self.assertEqual(exec_calls, 1)

            # 任务完成后再次提交完全相同请求 -> 必须创建新任务（already_running=False）
            r_after = await _submit_once()
            self.assertEqual(r_after.status_code, 200, r_after.text)
            self.assertFalse(r_after.json()["already_running"])
            second_tid = r_after.json()["task_id"]
            self.assertNotEqual(second_tid, first_tid)
            done_second = await _wait_for_task_terminal(second_tid)
            self.assertEqual(done_second.status, TaskStatus.COMPLETED)
            self.assertEqual(exec_calls, 2)

    # ── 6. 多用户鉴权模式下严格隔离（互不复用、互不占配额、互不可见） ──────

    async def test_multi_user_isolation_prevents_cross_user_reuse_and_quota_interference(self) -> None:
        # 切换为开启认证模式，创建两个独立用户
        await _reset_task_manager()
        await close_db()
        os.environ["BMP_AUTH_ENABLED"] = "true"
        os.environ["BMP_WORD_TASK_MAX_CONCURRENT"] = "1"
        reset_settings()
        auth_router.reset_login_rate_limits()
        await init_db()
        async with async_session()() as db:
            await seed_rbac_defaults(db)

        # 用管理员登录并创建两位普通用户
        r_admin_login = await self.client.post(
            "/api/auth/login",
            json={"email": "admin@b1-word.test", "password": "AdminStrong#2026"},
        )
        self.assertEqual(r_admin_login.status_code, 200, r_admin_login.text)
        admin_token = r_admin_login.json()["token"]
        admin_headers = {"Authorization": f"Bearer {admin_token}"}

        r_roles = await self.client.get("/api/rbac/roles", headers=admin_headers)
        self.assertEqual(r_roles.status_code, 200, r_roles.text)
        roles = r_roles.json().get("roles") or r_roles.json()
        member_role = next((r for r in roles if r.get("name") == "member"), None)
        self.assertIsNotNone(member_role, f"未找到普通成员角色 member: {roles}")

        user_tokens: list[str] = []
        user_ids: list[str] = []
        for idx in (1, 2):
            email = f"worker{idx}@b1-word.test"
            pwd = f"WorkerStrong#{idx}2026"
            r_create = await self.client.post(
                "/api/rbac/users",
                headers=admin_headers,
                json={
                    "email": email,
                    "name": f"测试员工{idx}",
                    "password": pwd,
                    "role_ids": [member_role["id"]],
                },
            )
            self.assertIn(r_create.status_code, (200, 201), r_create.text)
            r_login = await self.client.post("/api/auth/login", json={"email": email, "password": pwd})
            self.assertEqual(r_login.status_code, 200, r_login.text)
            login_body = r_login.json()
            user_tokens.append(login_body["token"])
            user_ids.append(str(login_body["user"]["id"]))

        h_u1 = {"Authorization": f"Bearer {user_tokens[0]}"}
        h_u2 = {"Authorization": f"Bearer {user_tokens[1]}"}

        shared_doc = _make_docx_bytes(["一、共享范本", "两位用户上传完全相同的范本文件。"])
        release_all = asyncio.Event()
        u1_entered = asyncio.Event()
        u2_entered = asyncio.Event()
        call_idx = 0

        async def _hold_doc(task, *, temp_path, template, mode, orig_filename):
            nonlocal call_idx
            call_idx += 1
            if call_idx == 1:
                u1_entered.set()
            else:
                u2_entered.set()
            await release_all.wait()
            return {"success": True, "data": {"temp_path": str(temp_path)}, "tool": mode, "filename": orig_filename}

        with patch.object(format_doc_router, "_do_doc_format_task", side_effect=_hold_doc):
            r_u1 = await self.client.post(
                "/api/format/format",
                headers=h_u1,
                params={"template": "通用标准标书", "mode": "format", "async_mode": "true"},
                files={"file": ("shared.docx", shared_doc, "application/vnd.openxmlformats-officedocument.wordprocessingml.document")},
            )
            self.assertEqual(r_u1.status_code, 200, r_u1.text)
            self.assertFalse(r_u1.json()["already_running"])
            tid_u1 = r_u1.json()["task_id"]
            await asyncio.wait_for(u1_entered.wait(), timeout=3.0)

            # user2 上传完全相同字节 + 同模板 + 同操作，即便单用户并发上限为 1 也绝不复用 user1 任务也不被 409 阻塞
            r_u2 = await self.client.post(
                "/api/format/format",
                headers=h_u2,
                params={"template": "通用标准标书", "mode": "format", "async_mode": "true"},
                files={"file": ("shared.docx", shared_doc, "application/vnd.openxmlformats-officedocument.wordprocessingml.document")},
            )
            self.assertEqual(r_u2.status_code, 200, r_u2.text)
            self.assertFalse(r_u2.json()["already_running"])
            tid_u2 = r_u2.json()["task_id"]
            self.assertNotEqual(tid_u1, tid_u2)
            await asyncio.wait_for(u2_entered.wait(), timeout=3.0)

            # 跨用户查询任务状态必须被 403 拦截
            r_cross = await self.client.get(f"/api/tasks/{tid_u1}", headers=h_u2)
            self.assertEqual(r_cross.status_code, 403, r_cross.text)

            release_all.set()
            t1 = await _wait_for_task_terminal(tid_u1)
            t2 = await _wait_for_task_terminal(tid_u2)
            self.assertEqual(t1.status, TaskStatus.COMPLETED)
            self.assertEqual(t2.status, TaskStatus.COMPLETED)
            self.assertNotEqual(t1.result["data"]["temp_path"], t2.result["data"]["temp_path"])

        # 同一项目下不同用户（普通用户1 与 管理员）发起项目版式检查也绝不跨用户复用
        u1_pid, _ = await self._create_project("员工1项目", "员工1项目正文内容。", user_id=user_ids[0])
        proj_release = asyncio.Event()

        async def _hold_proj(task, *, target_project_id, target_tpl, copy_type):
            await proj_release.wait()
            return {"success": True, "project_id": target_project_id, "template": target_tpl, "data": {}}

        with patch.object(format_doc_router, "_do_project_format_check_task", side_effect=_hold_proj):
            rp_u1 = await self.client.post(
                f"/api/format/project/{u1_pid}/check",
                headers=h_u1,
                params={"async_mode": "true"},
                json={"template": "通用标准标书"},
            )
            rp_admin = await self.client.post(
                f"/api/format/project/{u1_pid}/check",
                headers=admin_headers,
                params={"async_mode": "true"},
                json={"template": "通用标准标书"},
            )
            self.assertEqual(rp_u1.status_code, 200, rp_u1.text)
            self.assertEqual(rp_admin.status_code, 200, rp_admin.text)
            self.assertFalse(rp_u1.json()["already_running"])
            self.assertFalse(rp_admin.json()["already_running"])
            self.assertNotEqual(rp_u1.json()["task_id"], rp_admin.json()["task_id"])

            proj_release.set()
            await _wait_for_task_terminal(rp_u1.json()["task_id"])
            await _wait_for_task_terminal(rp_admin.json()["task_id"])

    async def test_dedup_key_determinism_and_task_manager_exact_lookup(self) -> None:
        """验证 build_word_task_dedup_key 排序序列化确定性与 TaskManager 精确查找接口。"""
        k1 = format_doc_router.build_word_task_dedup_key(
            user_id="u1",
            operation="revision",
            content_hashes={"revised": "hash_b", "original": "hash_a"},
            template="",
            params={"b": "2", "a": " 1 "},
        )
        k2 = format_doc_router.build_word_task_dedup_key(
            user_id="u1",
            operation="revision",
            content_hashes={"original": "hash_a", "revised": "hash_b"},
            template="",
            params={"a": "1", "b": "2"},
        )
        k_diff_op = format_doc_router.build_word_task_dedup_key(
            user_id="u1",
            operation="format",
            content_hashes={"original": "hash_a", "revised": "hash_b"},
            template="",
            params={"a": "1", "b": "2"},
        )
        self.assertEqual(k1, k2)
        self.assertNotEqual(k1, k_diff_op)

        tm = TaskManager.instance()
        gate = asyncio.Event()

        async def _worker(task):
            await gate.wait()
            return {"ok": True}

        t1, reused1 = await tm.submit_deduplicated(
            "doc_format",
            _worker,
            dedup_key=k1,
            pass_task=True,
            owner_id="u1",
            projectless_only=True,
        )
        self.assertFalse(reused1)
        self.assertEqual(tm.get_active_task_by_dedup_key(k1, owner_id="u1").task_id, t1.task_id)
        self.assertIsNone(tm.get_active_task_by_dedup_key(k_diff_op, owner_id="u1"))
        self.assertIsNone(tm.get_active_task_by_dedup_key(k1, owner_id="u2"))

        t1_dup, reused2 = await tm.submit_deduplicated(
            "doc_format",
            _worker,
            dedup_key=k1,
            pass_task=True,
            owner_id="u1",
            projectless_only=True,
        )
        self.assertTrue(reused2)
        self.assertEqual(t1_dup.task_id, t1.task_id)

        gate.set()
        await _wait_for_task_terminal(t1.task_id)
        self.assertIsNone(tm.get_active_task_by_dedup_key(k1, owner_id="u1"))


if __name__ == "__main__":
    unittest.main()
