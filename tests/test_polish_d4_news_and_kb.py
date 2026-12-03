"""D4 回归测试：标讯全源失败退避闭合、一键立项取消清理与缺附件补拉、AI挑标过滤与部分失败提示、知识库提交期防取消/回滚与doc_count精确校准。"""
from __future__ import annotations

import asyncio
import os
import tempfile
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import httpx
from sqlalchemy import select, update

from core.settings import get_settings, reset_settings
from core.skill_engine.base import SkillContext
from core.task_manager import TaskManager
from services.database import async_session, close_db, init_db
from services.main import app
from services.models import CrawlResult, Document, KnowledgeBase, MonitoringTask, Project, User
from services.news.scheduler import NewsMonitorScheduler
from services.news.skills.news_crawler_skill import NewsCrawlerSkill
from services.routers import auth as auth_router
from services.routers import knowledge as knowledge_router
from services.routers import news as news_router
from services.routers.rbac import seed_rbac_defaults


class _FakeClock:
    def __init__(self, initial: datetime) -> None:
        self._now = initial

    def __call__(self) -> datetime:
        return self._now

    @property
    def now(self) -> datetime:
        return self._now

    def advance(self, *, minutes: int = 0, seconds: int = 0) -> datetime:
        self._now = self._now + timedelta(minutes=minutes, seconds=seconds)
        return self._now


class _StubEmbedder:
    def __init__(self, model_name: str = "embed-d4-test", dim: int = 8, batch_size: int = 4) -> None:
        self.model_name = model_name
        self.dim = dim
        self.batch_size = batch_size

    async def embed(self, texts: list[str]) -> list[list[float]]:
        return [[float((len(t) % 7) + 1)] + [1.0] * (self.dim - 1) for t in texts]


def _make_kb_text(tag: str, paragraphs: int = 8) -> bytes:
    blocks = [
        f"第{i}段（{tag}）：我司具备信息安全服务资质及政企项目交付能力。" + "详细技术参数与交付说明。" * 45
        for i in range(paragraphs)
    ]
    return "\n\n".join(blocks).encode("utf-8")


class PolishD4NewsAndKnowledgeTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self._orig_env = os.environ.copy()
        self._tmp_dir = tempfile.TemporaryDirectory()
        root = Path(self._tmp_dir.name)

        os.environ["BMP_DEBUG"] = "false"
        os.environ["BMP_DB_TYPE"] = "sqlite"
        os.environ["BMP_DATA_DIR"] = str(root / "data")
        os.environ["BMP_SQLITE_PATH"] = str(root / "test_d4_news_kb.db")
        os.environ["BMP_AUTH_ENABLED"] = "false"
        os.environ["BMP_DISABLE_NEWS_SCHEDULER"] = "1"

        await close_db()
        reset_settings()
        knowledge_router.reset_embedder()
        knowledge_router.reset_vector_store()
        auth_router.reset_login_rate_limits()

        tm = TaskManager.instance()
        for tid in list(tm._tasks.keys()):
            tm.cancel_task(tid)
        tm._tasks.clear()

        settings = get_settings()
        for d in (
            settings.get_projects_dir(),
            settings.get_exports_dir(),
            settings.get_uploads_dir(),
            settings.get_checkpoints_dir(),
            settings.get_chroma_dir(),
        ):
            d.mkdir(parents=True, exist_ok=True)

        await init_db()
        async with async_session()() as db:
            await seed_rbac_defaults(db)
            user = (await db.execute(select(User).limit(1))).scalar_one()
            self.user_id = str(user.id)

        self.client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app, raise_app_exceptions=False),
            base_url="http://testserver",
        )
        self.embedder = _StubEmbedder()
        self._kb_patches = [
            patch.object(knowledge_router, "_ensure_embedding_configured", return_value=None),
            patch.object(knowledge_router, "_get_embedder", side_effect=lambda: self.embedder),
        ]
        for p in self._kb_patches:
            p.start()

    async def asyncTearDown(self) -> None:
        for p in self._kb_patches:
            p.stop()
        tm = TaskManager.instance()
        for tid in list(tm._tasks.keys()):
            tm.cancel_task(tid)
        tm._tasks.clear()

        await self.client.aclose()
        await close_db()
        knowledge_router.reset_embedder()
        knowledge_router.reset_vector_store()
        os.environ.clear()
        os.environ.update(self._orig_env)
        reset_settings()
        auth_router.reset_login_rate_limits()
        self._tmp_dir.cleanup()

    async def _wait_task(self, task_id: str, timeout_steps: int = 200) -> dict:
        for _ in range(timeout_steps):
            r = await self.client.get(f"/api/tasks/{task_id}")
            self.assertEqual(r.status_code, 200, r.text)
            task = r.json()
            if task["status"] not in ("pending", "running"):
                return task
            await asyncio.sleep(0.03)
        self.fail(f"后台任务 {task_id} 未在预期时间内结束")

    async def _wait_bg_done(self, task_id: str) -> None:
        tm = TaskManager.instance()
        for _ in range(200):
            bg = tm._bg_tasks.get(task_id)
            if bg is None or bg.done():
                return
            await asyncio.sleep(0.02)
        self.fail(f"后台协程 {task_id} 未完成收尾")

    async def _reload_monitor_task(self, task_id: str) -> MonitoringTask:
        async with async_session()() as db:
            return (
                await db.execute(select(MonitoringTask).where(MonitoringTask.id == task_id))
            ).scalar_one()

    async def _get_kb(self, kb_id: str) -> dict:
        r = await self.client.get("/api/knowledge/")
        self.assertEqual(r.status_code, 200, r.text)
        return next(kb for kb in r.json()["knowledge_bases"] if kb["id"] == kb_id)

    # ==================== 1. 标讯采集全源失败判定闭合 B4 退避 ====================

    async def test_news_crawler_skill_all_sources_failed_vs_partial_or_empty_success(self) -> None:
        """全源错误/拦截返回 success=False 并保留 data；单源或部分源 200 空结果仍返回 success=True。"""
        skill = NewsCrawlerSkill()
        ctx = SkillContext(
            project_id="",
            db=None,
            llm=None,  # type: ignore[arg-type]
            parameters={"sites": ["ccgp_gov", "ggzy_gov"], "keywords": "智慧医疗"},
        )

        # 1) 全源失败（1 个超时报错 + 1 个被验证码拦截）
        all_failed_data = {
            "total_crawled": 0,
            "after_filter": 0,
            "keyword_matched_count": 0,
            "duplicates_skipped": 0,
            "sources_used": ["ccgp_gov", "ggzy_gov"],
            "results": [],
            "errors": [{"source_id": "ccgp_gov", "site": "中国政府采购网", "error": "连接目标站点超时"}],
            "blocked_sites": [{"source_id": "ggzy_gov", "site": "全国公共资源交易平台", "reason": "触发验证码拦截"}],
            "manual_portal_sites": [],
        }
        with patch("services.news.skills.news_crawler_skill.TenderCrawlerEngine.crawl", new=AsyncMock(return_value=all_failed_data)):
            res_fail = await skill.execute(ctx)
        self.assertFalse(res_fail.success)
        self.assertIn("全部 2 个采集源均失败", res_fail.error or "")
        self.assertEqual(res_fail.data["errors"], all_failed_data["errors"])
        self.assertEqual(res_fail.data["blocked_sites"], all_failed_data["blocked_sites"])

        # 2) 部分失败 + 另一源正常返回 200 空结果 -> 视为成功
        partial_ok_data = {
            **all_failed_data,
            "blocked_sites": [],
        }
        with patch("services.news.skills.news_crawler_skill.TenderCrawlerEngine.crawl", new=AsyncMock(return_value=partial_ok_data)):
            res_partial = await skill.execute(ctx)
        self.assertTrue(res_partial.success)
        self.assertIsNone(res_partial.error)

        # 3) 正常连通但当天 0 条匹配标讯且无报错 -> 视为成功
        clean_empty_data = {
            **all_failed_data,
            "errors": [],
            "blocked_sites": [],
        }
        with patch("services.news.skills.news_crawler_skill.TenderCrawlerEngine.crawl", new=AsyncMock(return_value=clean_empty_data)):
            res_empty = await skill.execute(ctx)
        self.assertTrue(res_empty.success)
        self.assertIsNone(res_empty.error)

    async def test_scheduler_backoff_closes_on_all_sources_failure_and_manual_runs_preserve_backoff(self) -> None:
        """真实 NewsCrawlerSkill 全源失败触发 B4 退避持久化；手动运行与刷新热点全源失败时不冲掉退避计数。"""
        t0 = datetime(2026, 12, 3, 10, 0, 0)
        clock = _FakeClock(t0)
        scheduler = NewsMonitorScheduler(clock=clock, base_backoff_minutes=5, max_backoff_minutes=60)

        async with async_session()() as db:
            task = MonitoringTask(
                user_id=self.user_id,
                name="D4全源失败退避监控",
                keywords="信创云",
                sites=["ccgp_gov", "ggzy_gov"],
                interval_minutes=60,
                enabled=True,
            )
            db.add(task)
            await db.commit()
            task_id = str(task.id)

        async def _fake_crawl_all_fail(_self, *, source_ids=None, **_kwargs):
            used = list(source_ids or ["ccgp_gov", "ggzy_gov"])
            errors = []
            blocked = []
            for sid in used:
                if sid == "ggzy_gov":
                    blocked.append({
                        "source_id": "ggzy_gov",
                        "site": "全国公共资源交易平台",
                        "home_url": "https://www.ggzy.gov.cn",
                        "reason": "站点启用动态安全防护",
                    })
                else:
                    errors.append({
                        "source_id": sid,
                        "site": "中国政府采购网" if sid == "ccgp_gov" else sid,
                        "home_url": "https://www.ccgp.gov.cn",
                        "error": "目标站点响应超时",
                    })
            return {
                "total_crawled": 0,
                "after_filter": 0,
                "keyword_matched_count": 0,
                "duplicates_skipped": 0,
                "sources_used": used,
                "results": [],
                "errors": errors,
                "blocked_sites": blocked,
                "manual_portal_sites": [],
                "crawled_at": clock.now.isoformat(),
            }

        with patch("services.news.skills.news_crawler_skill.TenderCrawlerEngine.crawl", new=_fake_crawl_all_fail):
            # ① 调度器首次执行全源失败 -> 持久化第 1 次退避（5 分钟）
            out1 = await scheduler.run_due_tasks_once()
            self.assertEqual(len(out1), 1)
            self.assertEqual(out1[0]["status"], "failed")
            stored1 = await self._reload_monitor_task(task_id)
            self.assertEqual(stored1.consecutive_failures, 1)
            self.assertEqual(stored1.next_retry_at, t0 + timedelta(minutes=5))
            self.assertIsNone(stored1.last_run_at)
            self.assertIn("全部 2 个采集源均失败", stored1.last_error or "")

            # 退避期内不再重跑
            clock.advance(minutes=3)
            self.assertEqual(await scheduler.run_due_tasks_once(), [])

            # 到达 T+5m 再次全源失败 -> 退避翻倍至 10 分钟（next_retry_at = T+15m）
            clock.advance(minutes=2)
            out2 = await scheduler.run_due_tasks_once()
            self.assertEqual(len(out2), 1)
            self.assertEqual(out2[0]["status"], "failed")
            stored2 = await self._reload_monitor_task(task_id)
            self.assertEqual(stored2.consecutive_failures, 2)
            expected_retry = t0 + timedelta(minutes=15)
            self.assertEqual(stored2.next_retry_at, expected_retry)

            # ② 手动同步运行 /tasks/{id}/run 全源失败 -> 返回 success=False、保留 errors/blocked_sites、且不冲掉退避计数
            r_sync = await self.client.post(f"/api/news/tasks/{task_id}/run")
            self.assertEqual(r_sync.status_code, 200, r_sync.text)
            body_sync = r_sync.json()
            self.assertFalse(body_sync["success"])
            self.assertTrue(body_sync["error"])
            self.assertTrue(body_sync["data"]["errors"])
            self.assertTrue(body_sync["data"]["blocked_sites"])
            after_sync = await self._reload_monitor_task(task_id)
            self.assertEqual(after_sync.consecutive_failures, 2)
            self.assertEqual(after_sync.next_retry_at, expected_retry)

            # ③ 手动异步运行 /tasks/{id}/run?async_mode=true 全源失败 -> 不冲掉退避计数
            r_async = await self.client.post(f"/api/news/tasks/{task_id}/run?async_mode=true")
            self.assertEqual(r_async.status_code, 200, r_async.text)
            t_async = await self._wait_task(r_async.json()["task_id"])
            self.assertEqual(t_async["status"], "completed")
            self.assertFalse(t_async["result"]["success"])
            self.assertTrue(t_async["result"]["data"]["errors"])
            self.assertTrue(t_async["result"]["data"]["blocked_sites"])
            after_async = await self._reload_monitor_task(task_id)
            self.assertEqual(after_async.consecutive_failures, 2)
            self.assertEqual(after_async.next_retry_at, expected_retry)

            # ④ 同步刷新热点 /refresh-hot 全源失败 -> 不冲掉退避计数
            r_hot_sync = await self.client.post("/api/news/refresh-hot")
            self.assertEqual(r_hot_sync.status_code, 200, r_hot_sync.text)
            self.assertFalse(r_hot_sync.json()["success"])
            after_hot_sync = await self._reload_monitor_task(task_id)
            self.assertEqual(after_hot_sync.consecutive_failures, 2)
            self.assertEqual(after_hot_sync.next_retry_at, expected_retry)

            # ⑤ 异步刷新热点 /refresh-hot?async_mode=true 全源失败 -> 不冲掉退避计数
            r_hot_async = await self.client.post("/api/news/refresh-hot?async_mode=true")
            self.assertEqual(r_hot_async.status_code, 200, r_hot_async.text)
            t_hot = await self._wait_task(r_hot_async.json()["task_id"])
            self.assertEqual(t_hot["status"], "completed")
            self.assertFalse(t_hot["result"]["success"])
            after_hot_async = await self._reload_monitor_task(task_id)
            self.assertEqual(after_hot_async.consecutive_failures, 2)
            self.assertEqual(after_hot_async.next_retry_at, expected_retry)

        # ⑥ 源站恢复正常连通（返回 200 空结果）-> 到达退避窗口后调度器正常清零退避
        async def _fake_crawl_empty_ok(_self, *, source_ids=None, **_kwargs):
            return {
                "total_crawled": 0,
                "after_filter": 0,
                "keyword_matched_count": 0,
                "duplicates_skipped": 0,
                "sources_used": list(source_ids or ["ccgp_gov", "ggzy_gov"]),
                "results": [],
                "errors": [],
                "blocked_sites": [],
                "manual_portal_sites": [],
                "crawled_at": clock.now.isoformat(),
            }

        clock.advance(minutes=10)  # 推进至 T+15m
        with patch("services.news.skills.news_crawler_skill.TenderCrawlerEngine.crawl", new=_fake_crawl_empty_ok):
            out3 = await scheduler.run_due_tasks_once()
        self.assertEqual(len(out3), 1)
        self.assertEqual(out3[0]["status"], "completed")
        stored3 = await self._reload_monitor_task(task_id)
        self.assertEqual(stored3.consecutive_failures, 0)
        self.assertIsNone(stored3.next_retry_at)
        self.assertEqual(stored3.last_error, "")
        self.assertEqual(stored3.last_run_at, expected_retry)

    # ==================== 2. 一键立项取消清理与缺附件补拉 ====================

    async def test_news_to_project_cancel_rolls_back_new_project_and_files(self) -> None:
        """一键立项在创建项目后、下载附件期间被取消时，必须级联删除半成品项目并清理磁盘目录。"""
        async with async_session()() as db:
            mon = MonitoringTask(user_id=self.user_id, name="立项测试桶", keywords="云平台")
            db.add(mon)
            await db.flush()
            notice = CrawlResult(
                task_id=mon.id,
                title="某市政务大数据平台采购招标公告",
                url="https://ccgp.example.com/notice/cancel-rollback-1",
                source="中国政府采购网",
                source_id="ccgp_gov",
                content="项目概况：建设政务大数据平台，含附件规范。",
                file_urls=["https://files.example.com/tender_spec.txt"],
            )
            db.add(notice)
            await db.commit()
            notice_id = str(notice.id)

        entered_download = asyncio.Event()
        release_download = asyncio.Event()

        async def _slow_get(_self, url, **_kwargs):
            entered_download.set()
            await release_download.wait()
            return httpx.Response(
                200,
                content="附件正文内容".encode("utf-8"),
                headers={"content-type": "text/plain"},
                request=httpx.Request("GET", url),
            )

        with patch.object(httpx.AsyncClient, "get", new=_slow_get):
            r_start = await self.client.post(
                f"/api/news/notices/{notice_id}/to-project?async_mode=true",
                json={"download_attachments": True},
            )
            self.assertEqual(r_start.status_code, 200, r_start.text)
            task_id = r_start.json()["task_id"]

            await asyncio.wait_for(entered_download.wait(), timeout=5.0)

            # 此时半成品项目与主公告文件已写入数据库和磁盘
            async with async_session()() as db:
                projs_mid = (await db.execute(select(Project))).scalars().all()
                self.assertEqual(len(projs_mid), 1)
                mid_pid = str(projs_mid[0].id)
            mid_dir = get_settings().get_projects_dir() / mid_pid
            self.assertTrue(mid_dir.exists())

            # 用户点击取消
            r_cancel = await self.client.post(f"/api/tasks/{task_id}/cancel")
            self.assertEqual(r_cancel.status_code, 200, r_cancel.text)
            self.assertTrue(r_cancel.json()["cancelled"])
            await self._wait_bg_done(task_id)

        # 验证 DB 项目与文档以及磁盘项目目录全部干净回滚
        async with async_session()() as db:
            self.assertEqual((await db.execute(select(Project))).scalars().all(), [])
            self.assertEqual((await db.execute(select(Document))).scalars().all(), [])
        self.assertFalse(mid_dir.exists())

        # 取消后再次点击一键立项应能干净新建成功
        async def _ok_get(_self, url, **_kwargs):
            return httpx.Response(
                200,
                content="招标文件技术需求附件".encode("utf-8"),
                headers={"content-type": "text/plain"},
                request=httpx.Request("GET", url),
            )

        with patch.object(httpx.AsyncClient, "get", new=_ok_get):
            r_retry = await self.client.post(
                f"/api/news/notices/{notice_id}/to-project",
                json={"download_attachments": True},
            )
        self.assertEqual(r_retry.status_code, 200, r_retry.text)
        retry_body = r_retry.json()
        self.assertFalse(retry_body["already_exists"])
        self.assertEqual(retry_body["documents_count"], 2)

    async def test_news_to_project_backfills_missing_attachments_and_cancel_preserves_existing_project(self) -> None:
        """首次立项因网络失败缺失原公告附件时，再次点击一键立项补拉附件；补拉中途取消绝不误删已有项目。"""
        async with async_session()() as db:
            mon = MonitoringTask(user_id=self.user_id, name="补拉附件桶", keywords="安全")
            db.add(mon)
            await db.flush()
            notice = CrawlResult(
                task_id=mon.id,
                title="省级网络安全态势感知系统招标公告",
                url="https://ccgp.example.com/notice/backfill-1",
                source="中国政府采购网",
                source_id="ccgp_gov",
                content="采购网络安全态势感知平台，详见附件。",
                file_urls=["https://files.example.com/security_requirements.txt"],
            )
            db.add(notice)
            await db.commit()
            notice_id = str(notice.id)

        # 1) 首次立项：附件下载失败 -> 仅生成主公告文档
        async def _fail_get(_self, url, **_kwargs):
            raise httpx.ConnectTimeout("simulated timeout")

        with patch.object(httpx.AsyncClient, "get", new=_fail_get):
            r1 = await self.client.post(
                f"/api/news/notices/{notice_id}/to-project",
                json={"download_attachments": True},
            )
        self.assertEqual(r1.status_code, 200, r1.text)
        b1 = r1.json()
        self.assertFalse(b1["already_exists"])
        self.assertEqual(b1["documents_count"], 1)
        self.assertTrue(b1["warnings"])
        existing_pid = b1["project_id"]

        # 2) 对已有项目补拉附件期间取消 -> 绝不删除既有项目，主公告仍完好
        entered_backfill = asyncio.Event()
        block_backfill = asyncio.Event()

        async def _slow_backfill_get(_self, url, **_kwargs):
            entered_backfill.set()
            await block_backfill.wait()
            return httpx.Response(200, content=b"x", request=httpx.Request("GET", url))

        with patch.object(httpx.AsyncClient, "get", new=_slow_backfill_get):
            r_bf_cancel = await self.client.post(
                f"/api/news/notices/{notice_id}/to-project?async_mode=true",
                json={"download_attachments": True},
            )
            self.assertEqual(r_bf_cancel.status_code, 200, r_bf_cancel.text)
            bf_tid = r_bf_cancel.json()["task_id"]
            await asyncio.wait_for(entered_backfill.wait(), timeout=5.0)
            c_res = await self.client.post(f"/api/tasks/{bf_tid}/cancel")
            self.assertTrue(c_res.json()["cancelled"])
            await self._wait_bg_done(bf_tid)

        async with async_session()() as db:
            proj = (await db.execute(select(Project).where(Project.id == existing_pid))).scalar_one_or_none()
            self.assertIsNotNone(proj)
            docs = (await db.execute(select(Document).where(Document.project_id == existing_pid))).scalars().all()
            self.assertEqual(len(docs), 1)

        # 3) 网络恢复后再次点击一键立项 -> 复用已有项目并成功补拉缺失附件
        download_calls = 0

        async def _ok_backfill_get(_self, url, **_kwargs):
            nonlocal download_calls
            download_calls += 1
            return httpx.Response(
                200,
                content="态势感知平台详细技术规格书".encode("utf-8"),
                headers={"content-type": "text/plain"},
                request=httpx.Request("GET", url),
            )

        with patch.object(httpx.AsyncClient, "get", new=_ok_backfill_get):
            r2 = await self.client.post(
                f"/api/news/notices/{notice_id}/to-project",
                json={"download_attachments": True},
            )
            self.assertEqual(r2.status_code, 200, r2.text)
            b2 = r2.json()
            self.assertTrue(b2["already_exists"])
            self.assertEqual(b2["project_id"], existing_pid)
            self.assertEqual(b2["documents_count"], 2)
            self.assertEqual(b2["attachments_added"], 1)
            self.assertEqual(b2["warnings"], [])
            self.assertEqual(download_calls, 1)

            # 4) 附件已齐备后再次点击 -> 直接返回已有项目，不再重复下载附件
            r3 = await self.client.post(
                f"/api/news/notices/{notice_id}/to-project",
                json={"download_attachments": True},
            )
            self.assertEqual(r3.status_code, 200, r3.text)
            b3 = r3.json()
            self.assertTrue(b3["already_exists"])
            self.assertEqual(b3["documents_count"], 2)
            self.assertEqual(b3["attachments_added"], 0)
            self.assertEqual(download_calls, 1)

    # ==================== 3. AI 挑标过滤补齐与部分批次失败提示 ====================

    async def test_ai_pick_respects_has_annex_budget_and_task_id_filters(self) -> None:
        """同步与异步 AI 挑标均正确应用 has_annex / budget_min / budget_max / task_id 筛选。"""
        async with async_session()() as db:
            t_a = MonitoringTask(user_id=self.user_id, name="任务A", keywords="医疗")
            t_b = MonitoringTask(user_id=self.user_id, name="任务B", keywords="医疗")
            db.add_all([t_a, t_b])
            await db.flush()
            task_a_id = str(t_a.id)

            n1 = CrawlResult(
                task_id=t_a.id,
                title="目标命中公告-任务A-有附件-300万",
                url="https://example.com/pick/1",
                budget="300万元",
                file_urls=["https://example.com/a.pdf"],
                content="医疗信息化建设",
            )
            n2 = CrawlResult(
                task_id=t_a.id,
                title="无附件公告-任务A-300万",
                url="https://example.com/pick/2",
                budget="300万元",
                file_urls=[],
                content="医疗信息化建设",
            )
            n3 = CrawlResult(
                task_id=t_a.id,
                title="超预算公告-任务A-有附件-2500万",
                url="https://example.com/pick/3",
                budget="2500万元",
                file_urls=["https://example.com/b.pdf"],
                content="医疗信息化建设",
            )
            n4 = CrawlResult(
                task_id=t_b.id,
                title="非目标任务公告-任务B-有附件-300万",
                url="https://example.com/pick/4",
                budget="300万元",
                file_urls=["https://example.com/c.pdf"],
                content="医疗信息化建设",
            )
            db.add_all([n1, n2, n3, n4])
            await db.commit()
            target_id = str(n1.id)

        class _AlwaysHighLLM:
            async def collect_json(self, *, messages, temperature=0.1):
                user_msg = messages[-1]["content"]
                count = user_msg.count("---标讯")
                return {
                    "results": [
                        {"index": i, "relevant": True, "score": 0.92, "reason": "高度匹配"}
                        for i in range(1, count + 1)
                    ]
                }

        payload = {
            "company_profile": "专注智慧医疗与医院信息化软件研发",
            "threshold": 0.6,
            "limit": 30,
            "has_annex": True,
            "budget_min": 100,
            "budget_max": 500,
            "task_id": task_a_id,
            "only_unexpired": False,
        }

        with patch.object(news_router, "_get_news_llm_gateway", return_value=_AlwaysHighLLM()):
            # 同步模式
            r_sync = await self.client.post("/api/news/notices/ai-pick", json=payload)
            self.assertEqual(r_sync.status_code, 200, r_sync.text)
            b_sync = r_sync.json()
            self.assertTrue(b_sync["success"])
            self.assertEqual(b_sync["scanned_count"], 1)
            self.assertEqual(b_sync["matched_count"], 1)
            self.assertEqual([it["id"] for it in b_sync["items"]], [target_id])
            self.assertEqual(b_sync["failed_batches"], 0)
            self.assertEqual(b_sync["warnings"], [])

            # 异步模式
            r_async = await self.client.post("/api/news/notices/ai-pick?async_mode=true", json=payload)
            self.assertEqual(r_async.status_code, 200, r_async.text)
            t_res = await self._wait_task(r_async.json()["task_id"])
            self.assertEqual(t_res["status"], "completed")
            res_obj = t_res["result"]
            self.assertTrue(res_obj["success"])
            self.assertEqual(res_obj["scanned_count"], 1)
            self.assertEqual(res_obj["matched_count"], 1)
            self.assertEqual([it["id"] for it in res_obj["items"]], [target_id])
            self.assertEqual(res_obj["failed_batches"], 0)
            self.assertEqual(res_obj["warnings"], [])

    async def test_ai_pick_partial_batch_failure_exposes_warnings_and_failed_batches(self) -> None:
        """多批次 AI 挑标中部分批次 LLM 失败时，同步与异步接口均回传 failed_batches 与 warnings 提示。"""
        async with async_session()() as db:
            t_mon = MonitoringTask(user_id=self.user_id, name="部分失败任务", keywords="数据")
            db.add(t_mon)
            await db.flush()
            for idx in range(15):
                db.add(
                    CrawlResult(
                        task_id=t_mon.id,
                        title=f"数据治理平台招标公告-{idx:02d}",
                        url=f"https://example.com/partial/{idx}",
                        content="数据治理与数据中台建设",
                    )
                )
            await db.commit()

        class _PartialFailLLM:
            def __init__(self) -> None:
                self.calls = 0

            async def collect_json(self, *, messages, temperature=0.1):
                self.calls += 1
                if self.calls % 2 == 0:
                    raise RuntimeError("LLM 429 rate limit exceeded")
                user_msg = messages[-1]["content"]
                count = user_msg.count("---标讯")
                return {
                    "results": [
                        {"index": i, "relevant": True, "score": 0.88, "reason": "核心业务吻合"}
                        for i in range(1, count + 1)
                    ]
                }

        payload = {
            "company_profile": "大数据治理与数据中台厂商",
            "threshold": 0.6,
            "limit": 30,
            "only_unexpired": False,
        }

        with patch.object(news_router, "_get_news_llm_gateway", return_value=_PartialFailLLM()):
            r_sync = await self.client.post("/api/news/notices/ai-pick", json=payload)
            self.assertEqual(r_sync.status_code, 200, r_sync.text)
            b_sync = r_sync.json()
            self.assertTrue(b_sync["success"])
            self.assertEqual(b_sync["scanned_count"], 15)
            self.assertEqual(b_sync["failed_batches"], 1)
            self.assertTrue(b_sync["warnings"])
            self.assertIn("失败", b_sync["warnings"][0])
            self.assertGreater(b_sync["matched_count"], 0)

        with patch.object(news_router, "_get_news_llm_gateway", return_value=_PartialFailLLM()):
            r_async = await self.client.post("/api/news/notices/ai-pick?async_mode=true", json=payload)
            self.assertEqual(r_async.status_code, 200, r_async.text)
            t_res = await self._wait_task(r_async.json()["task_id"])
            self.assertEqual(t_res["status"], "completed")
            res_obj = t_res["result"]
            self.assertTrue(res_obj["success"])
            self.assertEqual(res_obj["scanned_count"], 15)
            self.assertEqual(res_obj["failed_batches"], 1)
            self.assertTrue(res_obj["warnings"])
            self.assertIn("失败", res_obj["warnings"][0])
            self.assertGreater(res_obj["matched_count"], 0)

    # ==================== 4. 知识库上传提交期防取消、回滚与 doc_count 精确校准 ====================

    async def test_kb_async_upload_disallows_late_cancel_during_commit_phase(self) -> None:
        """异步上传进入 vs.add_documents 提交阶段前关闭 cancel_allowed，迟到取消被拒绝且完整落库无双份切片。"""
        r_kb = await self.client.post("/api/knowledge/", json={"name": "提交期防取消库"})
        self.assertEqual(r_kb.status_code, 200, r_kb.text)
        kb_id = r_kb.json()["id"]
        collection_name = r_kb.json()["collection_name"]

        # 先同步上传 v1
        r_v1 = await self.client.post(
            f"/api/knowledge/{kb_id}/upload",
            files={"file": ("技术手册.txt", _make_kb_text("v1版本", paragraphs=6), "text/plain")},
        )
        self.assertEqual(r_v1.status_code, 200, r_v1.text)
        v1_chunks = r_v1.json()["chunks_added"]
        vs = knowledge_router._get_vector_store()
        self.assertEqual(await vs.count(collection_name), v1_chunks)

        # 异步上传同名 v2，并在 vs.add_documents 阶段暂停，发起迟到取消
        original_add = vs.add_documents
        entered_add = asyncio.Event()
        release_add = asyncio.Event()

        async def _gated_add(*args, **kwargs):
            entered_add.set()
            await release_add.wait()
            await original_add(*args, **kwargs)

        with patch.object(vs, "add_documents", side_effect=_gated_add):
            r_v2 = await self.client.post(
                f"/api/knowledge/{kb_id}/upload?async_mode=true",
                files={"file": ("技术手册.txt", _make_kb_text("v2新版内容", paragraphs=10), "text/plain")},
            )
            self.assertEqual(r_v2.status_code, 200, r_v2.text)
            task_id = r_v2.json()["task_id"]
            try:
                await asyncio.wait_for(entered_add.wait(), timeout=5.0)

                # 状态查询必须显式返回 cancel_allowed=False，取消接口返回 cancelled=False
                r_poll = await self.client.get(f"/api/tasks/{task_id}")
                self.assertEqual(r_poll.status_code, 200, r_poll.text)
                self.assertFalse(r_poll.json()["cancel_allowed"])

                r_cancel = await self.client.post(f"/api/tasks/{task_id}/cancel")
                self.assertEqual(r_cancel.status_code, 200, r_cancel.text)
                self.assertFalse(r_cancel.json()["cancelled"])
                self.assertEqual(r_cancel.json()["status"], "running")
            finally:
                release_add.set()

            done_task = await self._wait_task(task_id)

        self.assertEqual(done_task["status"], "completed", done_task)
        v2_chunks = done_task["result"]["chunks_added"]
        self.assertGreater(v2_chunks, v1_chunks)
        # 旧切片已删净，只剩 v2 切片，绝不出现 v1 + v2 双份共存
        self.assertEqual(await vs.count(collection_name), v2_chunks)
        kb_after = await self._get_kb(kb_id)
        self.assertEqual(kb_after["doc_count"], v2_chunks)

    async def test_kb_upload_rolls_back_new_chunks_on_delete_old_or_db_commit_failure(self) -> None:
        """add_documents 成功后若删旧切片或写 DB 异常，必须主动回滚删除本次新增 chunk_ids，严防双份切片共存。"""
        r_kb = await self.client.post("/api/knowledge/", json={"name": "异常回滚防双份库"})
        self.assertEqual(r_kb.status_code, 200, r_kb.text)
        kb_id = r_kb.json()["id"]
        collection_name = r_kb.json()["collection_name"]

        r_v1 = await self.client.post(
            f"/api/knowledge/{kb_id}/upload",
            files={"file": ("合规制度.txt", _make_kb_text("原始制度v1", paragraphs=6), "text/plain")},
        )
        self.assertEqual(r_v1.status_code, 200, r_v1.text)
        v1_chunks = r_v1.json()["chunks_added"]
        vs = knowledge_router._get_vector_store()
        self.assertEqual(await vs.count(collection_name), v1_chunks)

        # 1) 异步重传：删旧切片抛异常 -> 回滚删除新增切片，仅保留 v1 原切片
        with patch.object(knowledge_router, "_delete_chunk_ids", side_effect=RuntimeError("模拟删旧切片磁盘异常")):
            r_fail_async = await self.client.post(
                f"/api/knowledge/{kb_id}/upload?async_mode=true",
                files={"file": ("合规制度.txt", _make_kb_text("新版制度v2", paragraphs=9), "text/plain")},
            )
            self.assertEqual(r_fail_async.status_code, 200, r_fail_async.text)
            task_fail = await self._wait_task(r_fail_async.json()["task_id"])
            self.assertEqual(task_fail["status"], "failed", task_fail)

        self.assertEqual(await vs.count(collection_name), v1_chunks)
        self.assertEqual((await self._get_kb(kb_id))["doc_count"], v1_chunks)

        # 2) 同步重传：删旧切片抛异常 -> 同样回滚删除新增切片，不残留双份
        with patch.object(knowledge_router, "_delete_chunk_ids", side_effect=RuntimeError("模拟同步删旧失败")):
            r_fail_sync = await self.client.post(
                f"/api/knowledge/{kb_id}/upload",
                files={"file": ("合规制度.txt", _make_kb_text("新版制度v3", paragraphs=9), "text/plain")},
            )
            self.assertEqual(r_fail_sync.status_code, 502, r_fail_sync.text)

        self.assertEqual(await vs.count(collection_name), v1_chunks)
        self.assertEqual((await self._get_kb(kb_id))["doc_count"], v1_chunks)

        # 3) 异步上传新文件：DB 提交失败 -> 回滚删除本次新增切片，集合切片数保持 v1_chunks
        real_session_factory = async_session()

        class _FailingCommitSession:
            def __init__(self) -> None:
                self._inner = real_session_factory()

            async def __aenter__(self):
                self._sess = await self._inner.__aenter__()
                return self

            async def __aexit__(self, exc_type, exc, tb):
                return await self._inner.__aexit__(exc_type, exc, tb)

            async def execute(self, *args, **kwargs):
                return await self._sess.execute(*args, **kwargs)

            async def commit(self):
                raise RuntimeError("模拟 SQLite 提交失败")

        call_idx = 0

        def _session_factory_fail_on_second():
            def _make():
                nonlocal call_idx
                call_idx += 1
                # 第 1 次为兼容校验只读查询，第 2 次为提交阶段写 DB
                if call_idx >= 2:
                    return _FailingCommitSession()
                return real_session_factory()

            return _make

        with patch.object(knowledge_router, "async_session", side_effect=_session_factory_fail_on_second):
            r_db_fail = await self.client.post(
                f"/api/knowledge/{kb_id}/upload?async_mode=true",
                files={"file": ("新文档.txt", _make_kb_text("应回滚的新文档", paragraphs=5), "text/plain")},
            )
            self.assertEqual(r_db_fail.status_code, 200, r_db_fail.text)
            task_db_fail = await self._wait_task(r_db_fail.json()["task_id"])
            self.assertEqual(task_db_fail["status"], "failed", task_db_fail)

        self.assertEqual(await vs.count(collection_name), v1_chunks)
        self.assertEqual((await self._get_kb(kb_id))["doc_count"], v1_chunks)

    async def test_kb_doc_count_calibrates_from_vector_store_after_sync_async_upload_and_delete(self) -> None:
        """同步上传、异步上传及删除文档后，均以 vs.count(collection_name) 真实切片数校准回写 kb.doc_count。"""
        r_kb = await self.client.post("/api/knowledge/", json={"name": "精确计数校准库"})
        self.assertEqual(r_kb.status_code, 200, r_kb.text)
        kb_id = r_kb.json()["id"]
        collection_name = r_kb.json()["collection_name"]
        vs = knowledge_router._get_vector_store()

        # 1) 初始上传文档 A
        r_a = await self.client.post(
            f"/api/knowledge/{kb_id}/upload",
            files={"file": ("doc_a.txt", _make_kb_text("文档A", paragraphs=5), "text/plain")},
        )
        self.assertEqual(r_a.status_code, 200, r_a.text)
        count_a = await vs.count(collection_name)
        self.assertEqual(r_a.json()["total_docs"], count_a)

        # 人为制造 DB doc_count 漂移 -> 同步上传文档 B 后必须按真实切片数校准
        async with async_session()() as db:
            await db.execute(update(KnowledgeBase).where(KnowledgeBase.id == kb_id).values(doc_count=999))
            await db.commit()

        r_b = await self.client.post(
            f"/api/knowledge/{kb_id}/upload",
            files={"file": ("doc_b.txt", _make_kb_text("文档B", paragraphs=4), "text/plain")},
        )
        self.assertEqual(r_b.status_code, 200, r_b.text)
        count_ab = await vs.count(collection_name)
        self.assertEqual(r_b.json()["total_docs"], count_ab)
        self.assertEqual((await self._get_kb(kb_id))["doc_count"], count_ab)

        # 再次人为制造 DB doc_count 漂移 -> 异步上传文档 C 后必须按真实切片数校准
        async with async_session()() as db:
            await db.execute(update(KnowledgeBase).where(KnowledgeBase.id == kb_id).values(doc_count=777))
            await db.commit()

        r_c = await self.client.post(
            f"/api/knowledge/{kb_id}/upload?async_mode=true",
            files={"file": ("doc_c.txt", _make_kb_text("文档C", paragraphs=4), "text/plain")},
        )
        self.assertEqual(r_c.status_code, 200, r_c.text)
        t_c = await self._wait_task(r_c.json()["task_id"])
        self.assertEqual(t_c["status"], "completed", t_c)
        count_abc = await vs.count(collection_name)
        self.assertEqual(t_c["result"]["total_docs"], count_abc)
        self.assertEqual((await self._get_kb(kb_id))["doc_count"], count_abc)

        # 再次人为制造漂移 -> 删除文档 B 后必须按真实切片数校准
        async with async_session()() as db:
            await db.execute(update(KnowledgeBase).where(KnowledgeBase.id == kb_id).values(doc_count=555))
            await db.commit()

        r_del = await self.client.delete(
            f"/api/knowledge/{kb_id}/documents",
            params={"doc_name": "doc_b.txt"},
        )
        self.assertEqual(r_del.status_code, 200, r_del.text)
        count_ac = await vs.count(collection_name)
        self.assertEqual(r_del.json()["doc_count"], count_ac)
        self.assertEqual(r_del.json()["total_docs"], count_ac)
        self.assertEqual((await self._get_kb(kb_id))["doc_count"], count_ac)


if __name__ == "__main__":
    unittest.main()
