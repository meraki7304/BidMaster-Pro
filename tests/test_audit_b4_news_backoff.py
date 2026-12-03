"""B4 回归测试：资讯定时监控抓取失败指数退避、异常回滚后持久化、恢复常规调度与老库补列迁移。"""
from __future__ import annotations

import os
import sqlite3
import tempfile
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import AsyncMock, patch

import httpx
from sqlalchemy import inspect, select

from core.settings import reset_settings
from core.skill_engine.base import SkillResult
from services.database import async_session, close_db, get_engine, init_db
from services.main import app
from services.models import CrawlResult, MonitoringTask, User
from services.news.scheduler import (
    DEFAULT_BASE_BACKOFF_MINUTES,
    DEFAULT_MAX_BACKOFF_MINUTES,
    NewsMonitorScheduler,
    calculate_retry_backoff,
    is_task_due,
)
from services.routers import auth as auth_router
from services.routers.rbac import seed_rbac_defaults


class FakeClock:
    """可控测试时钟，支持按分钟/秒精确推进而不依赖 sleep。"""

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

    def set(self, dt: datetime) -> datetime:
        self._now = dt
        return self._now


class NewsSchedulerBackoffAuditTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self._orig_env = os.environ.copy()
        self._tmp_dir = tempfile.TemporaryDirectory()
        root = Path(self._tmp_dir.name)
        self._db_path = root / "test_b4_news_backoff.db"

        os.environ["BMP_DEBUG"] = "false"
        os.environ["BMP_DB_TYPE"] = "sqlite"
        os.environ["BMP_DATA_DIR"] = str(root / "data")
        os.environ["BMP_SQLITE_PATH"] = str(self._db_path)
        os.environ["BMP_AUTH_ENABLED"] = "false"
        os.environ["BMP_DISABLE_NEWS_SCHEDULER"] = "1"

        await close_db()
        reset_settings()
        auth_router.reset_login_rate_limits()
        await init_db()

        async with async_session()() as db:
            await seed_rbac_defaults(db)
            user = (await db.execute(select(User).limit(1))).scalar_one()
            self.user_id = str(user.id)

        self.client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app, raise_app_exceptions=False),
            base_url="http://testserver",
        )

    async def asyncTearDown(self) -> None:
        await self.client.aclose()
        await close_db()
        os.environ.clear()
        os.environ.update(self._orig_env)
        reset_settings()
        auth_router.reset_login_rate_limits()
        self._tmp_dir.cleanup()

    async def _create_task(
        self,
        *,
        name: str = "B4 监控任务",
        keywords: str = "智慧医疗",
        interval_minutes: int = 60,
        enabled: bool = True,
        last_run_at: datetime | None = None,
    ) -> str:
        async with async_session()() as db:
            task = MonitoringTask(
                user_id=self.user_id,
                name=name,
                keywords=keywords,
                interval_minutes=interval_minutes,
                enabled=enabled,
                last_run_at=last_run_at,
            )
            db.add(task)
            await db.commit()
            return str(task.id)

    async def _reload_task(self, task_id: str) -> MonitoringTask:
        """每次开启全新的数据库会话读取持久化状态，避免命中会话缓存。"""
        async with async_session()() as db:
            return (
                await db.execute(select(MonitoringTask).where(MonitoringTask.id == task_id))
            ).scalar_one()

    async def test_backoff_lifecycle_skill_failure_cap_and_recovery(self) -> None:
        """验证 SkillResult(success=False) 失败退避持久化、未到期不重跑、指数封顶及成功后恢复 60 分钟周期。"""
        t0 = datetime(2026, 12, 3, 10, 0, 0)
        clock = FakeClock(t0)
        scheduler = NewsMonitorScheduler(
            poll_interval_seconds=45.0,
            clock=clock,
            base_backoff_minutes=5,
            max_backoff_minutes=360,
        )
        task_id = await self._create_task(name="60分钟周期监控", interval_minutes=60)

        call_count = 0
        fail_result = SkillResult(success=False, error="上游站点返回 503 Service Unavailable")

        async def _fake_crawl(_self, _ctx):
            nonlocal call_count
            call_count += 1
            return fail_result

        with patch(
            "services.news.skills.news_crawler_skill.NewsCrawlerSkill.safe_execute",
            new=_fake_crawl,
        ):
            # ① T=0 首次轮询失败 -> 退避字段必须持久化落库
            res_0 = await scheduler.run_due_tasks_once()
            self.assertEqual(len(res_0), 1)
            self.assertEqual(res_0[0]["status"], "failed")
            self.assertEqual(call_count, 1)

            stored = await self._reload_task(task_id)
            self.assertIsNone(stored.last_run_at)
            self.assertEqual(stored.last_attempt_at, t0)
            self.assertEqual(stored.consecutive_failures, 1)
            self.assertEqual(stored.next_retry_at, t0 + timedelta(minutes=5))
            self.assertIn("503", stored.last_error or "")

            # ② 在 next_retry_at (T+5m) 到期前多次轮询 -> 绝不重跑爬虫
            for delta_sec in (60, 60, 179):  # T+1m, T+2m, T+4m59s
                clock.advance(seconds=delta_sec)
                res_early = await scheduler.run_due_tasks_once()
                self.assertEqual(res_early, [])
                self.assertEqual(call_count, 1)

            # ③ 推进到 T+5m 到达重试点 -> 第 2 次失败，退避翻倍至 10m；继续连续失败验证指数增长与封顶 360m
            expected_delays = [10, 20, 40, 80, 160, 320, 360, 360, 360]
            clock.advance(seconds=1)  # 恰好到达 T+5m
            for idx, expected_delay_min in enumerate(expected_delays, start=2):
                attempt_ts = clock.now
                res_retry = await scheduler.run_due_tasks_once()
                self.assertEqual(len(res_retry), 1)
                self.assertEqual(res_retry[0]["status"], "failed")
                self.assertEqual(call_count, idx)

                stored = await self._reload_task(task_id)
                self.assertEqual(stored.consecutive_failures, idx)
                self.assertEqual(stored.last_attempt_at, attempt_ts)
                self.assertEqual(
                    stored.next_retry_at,
                    attempt_ts + timedelta(minutes=expected_delay_min),
                )
                self.assertLessEqual(
                    (stored.next_retry_at - stored.last_attempt_at).total_seconds(),
                    360 * 60,
                )

                # 在下次退避到期前 1 秒轮询 -> 不重跑
                clock.advance(minutes=expected_delay_min - 1, seconds=59)
                self.assertEqual(await scheduler.run_due_tasks_once(), [])
                self.assertEqual(call_count, idx)

                # 再推进 1 秒恰好到期，准备下一轮重试
                clock.advance(seconds=1)

        # ④ 到达下次重试点时模拟抓取成功 -> 清零退避并恢复按 60 分钟常规间隔调度
        success_time = clock.now
        success_result = SkillResult(
            success=True,
            data={
                "total_crawled": 1,
                "results": [
                    {
                        "title": "某市智慧医疗数据平台公开招标公告",
                        "url": "https://ccgp.example.com/notice/b4-recover-1",
                        "source": "中国政府采购网",
                        "source_id": "ccgp_gov",
                        "content": "预算 500 万元",
                    }
                ],
            },
        )

        async def _fake_crawl_ok(_self, _ctx):
            nonlocal call_count
            call_count += 1
            return success_result

        with patch(
            "services.news.skills.news_crawler_skill.NewsCrawlerSkill.safe_execute",
            new=_fake_crawl_ok,
        ):
            res_ok = await scheduler.run_due_tasks_once()
            self.assertEqual(len(res_ok), 1)
            self.assertEqual(res_ok[0]["status"], "completed")
            self.assertEqual(res_ok[0]["saved_count"], 1)
            calls_after_recovery = call_count

            stored = await self._reload_task(task_id)
            self.assertEqual(stored.consecutive_failures, 0)
            self.assertIsNone(stored.next_retry_at)
            self.assertEqual(stored.last_error, "")
            self.assertEqual(stored.last_attempt_at, success_time)
            self.assertEqual(stored.last_run_at, success_time)

            # 成功后在 now + 59m（及 59m59s）内绝不重跑
            clock.advance(minutes=59)
            self.assertEqual(await scheduler.run_due_tasks_once(), [])
            self.assertEqual(call_count, calls_after_recovery)

            clock.advance(seconds=59)
            self.assertEqual(await scheduler.run_due_tasks_once(), [])
            self.assertEqual(call_count, calls_after_recovery)

            # 推进 1 秒恰好到达 now + 60m -> 恢复常规 60 分钟调度
            clock.advance(seconds=1)
            res_next = await scheduler.run_due_tasks_once()
            self.assertEqual(len(res_next), 1)
            self.assertEqual(res_next[0]["status"], "completed")
            self.assertEqual(call_count, calls_after_recovery + 1)

            stored_next = await self._reload_task(task_id)
            self.assertEqual(stored_next.last_run_at, success_time + timedelta(minutes=60))
            self.assertEqual(stored_next.last_attempt_at, success_time + timedelta(minutes=60))
            self.assertEqual(stored_next.consecutive_failures, 0)
            self.assertIsNone(stored_next.next_retry_at)

    async def test_exception_path_persists_backoff_after_rollback_and_isolates_other_tasks(self) -> None:
        """验证异常路径（含事务脏写回滚场景）在干净事务中持久化退避，且不影响同轮其他到期任务。"""
        t0 = datetime(2026, 12, 3, 12, 0, 0)
        clock = FakeClock(t0)
        scheduler = NewsMonitorScheduler(clock=clock, base_backoff_minutes=5, max_backoff_minutes=60)

        # 任务 A：模拟 safe_execute 直接抛出未捕获异常
        task_exc_id = await self._create_task(name="异常抛出任务", interval_minutes=60)
        # 任务 B：模拟写库后通知阶段抛异常（触发 rollback），验证部分写库回滚且退避仍成功落库
        task_rb_id = await self._create_task(name="回滚异常任务", interval_minutes=60)
        # 任务 C：同轮正常成功任务，验证不受前两个任务回滚影响（无 MissingGreenlet / 会话污染）
        task_ok_id = await self._create_task(name="同轮正常任务", interval_minutes=60)

        invoked_ids: list[str] = []

        async def _fake_crawl(_self, ctx):
            tid = str(ctx.parameters["task_id"])
            invoked_ids.append(tid)
            if tid == task_exc_id:
                raise RuntimeError("socket timeout: connection reset by peer" * 20)
            if tid == task_rb_id:
                return SkillResult(
                    success=True,
                    data={
                        "total_crawled": 1,
                        "results": [
                            {
                                "title": "应被回滚的半成品标讯",
                                "url": "https://ccgp.example.com/notice/should-rollback",
                                "source": "测试站点",
                                "source_id": "ccgp_gov",
                                "content": "正文",
                            }
                        ],
                    },
                )
            return SkillResult(
                success=True,
                data={
                    "total_crawled": 1,
                    "results": [
                        {
                            "title": "正常落库标讯",
                            "url": "https://ccgp.example.com/notice/normal-ok",
                            "source": "测试站点",
                            "source_id": "ccgp_gov",
                            "content": "正文",
                        }
                    ],
                },
            )

        async def _flaky_notify(db, user_id, *, title, content, project_id=""):
            if "回滚异常任务" in title:
                raise RuntimeError("notification table write failure")
            return None

        with (
            patch(
                "services.news.skills.news_crawler_skill.NewsCrawlerSkill.safe_execute",
                new=_fake_crawl,
            ),
            patch(
                "services.news.scheduler.send_in_app_notification",
                new=_flaky_notify,
            ),
        ):
            results = await scheduler.run_due_tasks_once()
            status_by_id = {r["task_id"]: r["status"] for r in results}
            self.assertEqual(status_by_id[task_exc_id], "error")
            self.assertEqual(status_by_id[task_rb_id], "error")
            self.assertEqual(status_by_id[task_ok_id], "completed")

            # 验证异常任务退避持久化 & last_error 截断至 <= 500 字符
            stored_exc = await self._reload_task(task_exc_id)
            self.assertEqual(stored_exc.consecutive_failures, 1)
            self.assertEqual(stored_exc.last_attempt_at, t0)
            self.assertEqual(stored_exc.next_retry_at, t0 + timedelta(minutes=5))
            self.assertIsNone(stored_exc.last_run_at)
            self.assertLessEqual(len(stored_exc.last_error or ""), 500)
            self.assertIn("socket timeout", stored_exc.last_error or "")

            # 验证回滚任务：脏标讯已回滚，同时退避状态在新干净事务中持久化落库
            stored_rb = await self._reload_task(task_rb_id)
            self.assertEqual(stored_rb.consecutive_failures, 1)
            self.assertEqual(stored_rb.last_attempt_at, t0)
            self.assertEqual(stored_rb.next_retry_at, t0 + timedelta(minutes=5))
            self.assertIsNone(stored_rb.last_run_at)
            self.assertIn("notification table write failure", stored_rb.last_error or "")

            async with async_session()() as db:
                urls = {
                    row[0]
                    for row in (await db.execute(select(CrawlResult.url))).all()
                }
                self.assertNotIn("https://ccgp.example.com/notice/should-rollback", urls)
                self.assertIn("https://ccgp.example.com/notice/normal-ok", urls)

            # 验证正常任务已完成且退避为 0
            stored_ok = await self._reload_task(task_ok_id)
            self.assertEqual(stored_ok.consecutive_failures, 0)
            self.assertIsNone(stored_ok.next_retry_at)
            self.assertEqual(stored_ok.last_run_at, t0)

            # 在 T+2m 再次轮询 -> 三个任务都不应重跑
            invoked_ids.clear()
            clock.advance(minutes=2)
            self.assertEqual(await scheduler.run_due_tasks_once(), [])
            self.assertEqual(invoked_ids, [])

            # 在 T+5m 再次轮询 -> 仅两个失败任务重试，正常任务（60m周期）不跑
            clock.advance(minutes=3)
            await scheduler.run_due_tasks_once()
            self.assertEqual(set(invoked_ids), {task_exc_id, task_rb_id})
            self.assertEqual((await self._reload_task(task_exc_id)).consecutive_failures, 2)
            self.assertEqual(
                (await self._reload_task(task_exc_id)).next_retry_at,
                t0 + timedelta(minutes=15),  # T+5m + 10m
            )

    async def test_previously_succeeded_task_respects_backoff_over_stale_last_run_at(self) -> None:
        """历史曾成功过（last_run_at 已超过 interval_minutes）的任务失败后，必须受 next_retry_at 约束不再每轮重跑。"""
        t_prev = datetime(2026, 12, 3, 8, 0, 0)
        t_due = t_prev + timedelta(minutes=60)
        clock = FakeClock(t_due)
        scheduler = NewsMonitorScheduler(clock=clock, base_backoff_minutes=5, max_backoff_minutes=360)

        task_id = await self._create_task(
            name="历史成功过但本轮失败的任务",
            interval_minutes=60,
            last_run_at=t_prev,
        )

        calls = 0

        async def _always_fail(_self, _ctx):
            nonlocal calls
            calls += 1
            return SkillResult(success=False, error="DNS lookup failed")

        with patch(
            "services.news.skills.news_crawler_skill.NewsCrawlerSkill.safe_execute",
            new=_always_fail,
        ):
            # T=09:00 到期尝试并失败
            res = await scheduler.run_due_tasks_once()
            self.assertEqual(len(res), 1)
            self.assertEqual(calls, 1)

            stored = await self._reload_task(task_id)
            # last_run_at 保持历史成功时间 08:00，不被失败污染
            self.assertEqual(stored.last_run_at, t_prev)
            self.assertEqual(stored.last_attempt_at, t_due)
            self.assertEqual(stored.next_retry_at, t_due + timedelta(minutes=5))

            # T=09:01 / 09:02：虽然 now - last_run_at >= 60m，但因处于退避窗内绝不重跑
            for _ in range(4):
                clock.advance(minutes=1)
                self.assertEqual(await scheduler.run_due_tasks_once(), [])
                self.assertEqual(calls, 1)

            # T=09:05 到达退避重试点 -> 允许重试
            clock.advance(minutes=1)
            res_retry = await scheduler.run_due_tasks_once()
            self.assertEqual(len(res_retry), 1)
            self.assertEqual(calls, 2)

    async def test_router_exposes_backoff_fields_and_clears_on_reenable_or_config_edit(self) -> None:
        """验证接口透出退避状态字段，重命名保留退避，重新启用或修改采集配置时清理过期 next_retry_at。"""
        t0 = datetime(2026, 12, 3, 14, 0, 0)
        clock = FakeClock(t0)
        scheduler = NewsMonitorScheduler(clock=clock, base_backoff_minutes=10, max_backoff_minutes=60)

        create_resp = await self.client.post(
            "/api/news/tasks",
            json={"name": "接口透出验证任务", "keywords": "政务云", "interval_minutes": 60},
        )
        self.assertEqual(create_resp.status_code, 200, create_resp.text)
        created = create_resp.json()
        task_id = created["id"]
        self.assertIsNone(created["last_attempt_at"])
        self.assertIsNone(created["next_retry_at"])
        self.assertEqual(created["consecutive_failures"], 0)
        self.assertEqual(created["last_error"], "")

        # 触发一次失败进入退避（next_retry_at = T0 + 10m）
        with patch(
            "services.news.skills.news_crawler_skill.NewsCrawlerSkill.safe_execute",
            new=AsyncMock(return_value=SkillResult(success=False, error="源站维护中")),
        ):
            await scheduler.run_due_tasks_once()

        # GET /api/news/tasks 透出失败与退避字段
        list_resp = await self.client.get("/api/news/tasks")
        self.assertEqual(list_resp.status_code, 200, list_resp.text)
        item = next(t for t in list_resp.json()["tasks"] if t["id"] == task_id)
        self.assertEqual(item["last_attempt_at"], t0.isoformat())
        self.assertEqual(item["next_retry_at"], (t0 + timedelta(minutes=10)).isoformat())
        self.assertEqual(item["consecutive_failures"], 1)
        self.assertIn("源站维护中", item["last_error"])

        # 仅改名不清理退避，防止绕过退避机制
        rename_resp = await self.client.patch(
            f"/api/news/tasks/{task_id}",
            json={"name": "接口透出验证任务-改名"},
        )
        self.assertEqual(rename_resp.status_code, 200, rename_resp.text)
        renamed = rename_resp.json()
        self.assertEqual(renamed["consecutive_failures"], 1)
        self.assertEqual(renamed["next_retry_at"], (t0 + timedelta(minutes=10)).isoformat())

        # 关闭任务后保留历史错误便于排查；重新启用时清理过期退避状态
        disable_resp = await self.client.patch(
            f"/api/news/tasks/{task_id}",
            json={"enabled": False},
        )
        self.assertEqual(disable_resp.status_code, 200, disable_resp.text)
        self.assertEqual(disable_resp.json()["consecutive_failures"], 1)

        reenable_resp = await self.client.patch(
            f"/api/news/tasks/{task_id}",
            json={"enabled": True},
        )
        self.assertEqual(reenable_resp.status_code, 200, reenable_resp.text)
        reenabled = reenable_resp.json()
        self.assertIsNone(reenabled["next_retry_at"])
        self.assertEqual(reenabled["consecutive_failures"], 0)
        self.assertEqual(reenabled["last_error"], "")
        self.assertEqual(reenabled["last_attempt_at"], t0.isoformat())

        # 再次失败后，修改采集关键词也应清理过期退避，便于修复配置后立即可跑
        clock.advance(minutes=1)
        with patch(
            "services.news.skills.news_crawler_skill.NewsCrawlerSkill.safe_execute",
            new=AsyncMock(return_value=SkillResult(success=False, error="关键词无效")),
        ):
            await scheduler.run_due_tasks_once()
        self.assertEqual((await self._reload_task(task_id)).consecutive_failures, 1)

        edit_kw_resp = await self.client.patch(
            f"/api/news/tasks/{task_id}",
            json={"keywords": "政务云,信创"},
        )
        self.assertEqual(edit_kw_resp.status_code, 200, edit_kw_resp.text)
        edited = edit_kw_resp.json()
        self.assertIsNone(edited["next_retry_at"])
        self.assertEqual(edited["consecutive_failures"], 0)
        self.assertEqual(edited["last_error"], "")

        # 再次失败后，手动立即执行成功也会清零退避并同步更新 last_run_at / last_attempt_at
        clock.advance(minutes=1)
        with patch(
            "services.news.skills.news_crawler_skill.NewsCrawlerSkill.safe_execute",
            new=AsyncMock(return_value=SkillResult(success=False, error="临时超时")),
        ):
            await scheduler.run_due_tasks_once()
        self.assertEqual((await self._reload_task(task_id)).consecutive_failures, 1)

        with patch(
            "services.news.skills.news_crawler_skill.NewsCrawlerSkill.safe_execute",
            new=AsyncMock(return_value=SkillResult(success=True, data={"total_crawled": 0, "results": []})),
        ):
            manual_run = await self.client.post(f"/api/news/tasks/{task_id}/run")
            self.assertEqual(manual_run.status_code, 200, manual_run.text)
            self.assertTrue(manual_run.json()["success"])

        stored_after_manual = await self._reload_task(task_id)
        self.assertEqual(stored_after_manual.consecutive_failures, 0)
        self.assertIsNone(stored_after_manual.next_retry_at)
        self.assertEqual(stored_after_manual.last_error, "")
        self.assertIsNotNone(stored_after_manual.last_run_at)
        self.assertEqual(stored_after_manual.last_attempt_at, stored_after_manual.last_run_at)

    async def test_legacy_sqlite_migration_adds_backoff_columns_idempotently(self) -> None:
        """模拟不含 4 个退避字段的老库，运行 init_db 后应平滑补列且兼容既有历史任务。"""
        await close_db()
        legacy_db = Path(self._tmp_dir.name) / "legacy_monitoring.db"
        conn = sqlite3.connect(legacy_db)
        try:
            conn.execute(
                """
                CREATE TABLE users (
                    id VARCHAR(36) PRIMARY KEY,
                    email VARCHAR(255) NOT NULL UNIQUE,
                    name VARCHAR(100) NOT NULL,
                    role VARCHAR(20) DEFAULT 'member',
                    avatar VARCHAR(500),
                    password_hash VARCHAR(255),
                    is_active BOOLEAN NOT NULL DEFAULT 1,
                    created_at DATETIME,
                    updated_at DATETIME
                )
                """
            )
            conn.execute(
                "INSERT INTO users (id, email, name, role, is_active) VALUES ('u-legacy', 'legacy@test.local', '老用户', 'admin', 1)"
            )
            conn.execute(
                """
                CREATE TABLE monitoring_tasks (
                    id VARCHAR(36) PRIMARY KEY,
                    user_id VARCHAR(36) NOT NULL,
                    name VARCHAR(200) NOT NULL,
                    keywords TEXT NOT NULL,
                    exclude_keywords TEXT DEFAULT '',
                    must_contain_keywords TEXT DEFAULT '',
                    sites JSON DEFAULT '[]',
                    interval_minutes INTEGER DEFAULT 60,
                    enabled BOOLEAN DEFAULT 1,
                    last_run_at DATETIME,
                    created_at DATETIME
                )
                """
            )
            conn.execute(
                """
                INSERT INTO monitoring_tasks (id, user_id, name, keywords, interval_minutes, enabled)
                VALUES ('t-legacy', 'u-legacy', '老版本监控任务', '医疗', 60, 1)
                """
            )
            conn.commit()
        finally:
            conn.close()

        os.environ["BMP_SQLITE_PATH"] = str(legacy_db)
        reset_settings()
        await init_db()
        # 二次调用验证幂等性
        await init_db()

        engine = get_engine()
        async with engine.connect() as aconn:
            cols = await aconn.run_sync(
                lambda sync_conn: {c["name"] for c in inspect(sync_conn).get_columns("monitoring_tasks")}
            )
        for required_col in ("last_attempt_at", "next_retry_at", "consecutive_failures", "last_error"):
            self.assertIn(required_col, cols)

        async with async_session()() as db:
            legacy_task = (
                await db.execute(select(MonitoringTask).where(MonitoringTask.id == "t-legacy"))
            ).scalar_one()
            self.assertIsNone(legacy_task.last_attempt_at)
            self.assertIsNone(legacy_task.next_retry_at)
            self.assertEqual(legacy_task.consecutive_failures, 0)
            self.assertEqual(legacy_task.last_error, "")
            self.assertTrue(is_task_due(legacy_task, datetime(2026, 12, 3, 15, 0, 0)))

    def test_calculate_retry_backoff_bounds_and_overflow_safety(self) -> None:
        """纯函数边界校验：默认指数递增、封顶上限与超大失败次数不溢出。"""
        self.assertEqual(
            calculate_retry_backoff(1),
            timedelta(minutes=DEFAULT_BASE_BACKOFF_MINUTES),
        )
        self.assertEqual(calculate_retry_backoff(2), timedelta(minutes=10))
        self.assertEqual(calculate_retry_backoff(7), timedelta(minutes=320))
        self.assertEqual(
            calculate_retry_backoff(8),
            timedelta(minutes=DEFAULT_MAX_BACKOFF_MINUTES),
        )
        self.assertEqual(
            calculate_retry_backoff(9999),
            timedelta(minutes=DEFAULT_MAX_BACKOFF_MINUTES),
        )
        self.assertEqual(
            calculate_retry_backoff(3, base_backoff_minutes=3, max_backoff_minutes=10),
            timedelta(minutes=10),
        )


if __name__ == "__main__":
    unittest.main()
