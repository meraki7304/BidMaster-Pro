"""资讯中心全员同源共享、删除守卫、离职成员资产转移、共享异步刷新与跨用户导出保护单测。"""

from __future__ import annotations

import asyncio
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import httpx
from sqlalchemy import select

from core.settings import get_settings, reset_settings
from core.task_manager import TaskManager
from core.usage_context import USAGE_CTX, usage_scope
from services.audit import clear_audit_dedupe_cache
from services.database import async_session, close_db, init_db
from services.main import app
from services.models import Chapter, CrawlResult, MonitoringTask, Project, ProjectStatus, User
from services.routers import auth as auth_router
from services.routers import news as news_router
from services.routers.generate import _mark_project_completed_on_export
from services.routers.rbac import seed_rbac_defaults
from services.usage_log_writer import get_usage_log_writer


class NewsSharedAndPermissionsTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self._orig_env = os.environ.copy()
        self._tmp_dir = tempfile.TemporaryDirectory()
        base = Path(self._tmp_dir.name)
        self._db_path = base / "test_news_shared.db"

        os.environ["BMP_DEBUG"] = "false"
        os.environ["BMP_DB_TYPE"] = "sqlite"
        os.environ["BMP_SQLITE_PATH"] = str(self._db_path)
        os.environ["BMP_DATA_DIR"] = str(base / "data_root")
        os.environ["BMP_AUTH_ENABLED"] = "true"
        os.environ["BMP_ADMIN_EMAIL"] = "admin@company.com"
        os.environ["BMP_ADMIN_PASSWORD"] = "AdminStrong#2026"
        os.environ["BMP_ADMIN_NAME"] = "系统管理员"
        os.environ["BMP_SESSION_TTL_SECONDS"] = "3600"
        os.environ["BMP_PASSWORD_LOGIN_ENABLED"] = "true"
        os.environ["BMP_FEISHU_ENABLED"] = "false"
        os.environ["BMP_DISABLE_NEWS_SCHEDULER"] = "1"

        await close_db()
        reset_settings()
        auth_router.reset_login_rate_limits()
        clear_audit_dedupe_cache()
        get_usage_log_writer().clear_buffer()
        USAGE_CTX.set(None)

        # 清理 TaskManager 单例中的历史任务，避免跨用例污染全局防重入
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
            settings.get_company_assets_dir(),
        ):
            d.mkdir(parents=True, exist_ok=True)

        await init_db()
        async with async_session()() as db:
            await seed_rbac_defaults(db)

        transport = httpx.ASGITransport(app=app)
        self.client = httpx.AsyncClient(transport=transport, base_url="https://bid.company.com")

    async def asyncTearDown(self) -> None:
        tm = TaskManager.instance()
        for tid in list(tm._tasks.keys()):
            tm.cancel_task(tid)
        tm._tasks.clear()

        await self.client.aclose()
        get_usage_log_writer().clear_buffer()
        clear_audit_dedupe_cache()
        USAGE_CTX.set(None)
        await close_db()
        os.environ.clear()
        os.environ.update(self._orig_env)
        reset_settings()
        auth_router.reset_login_rate_limits()
        self._tmp_dir.cleanup()

    async def _login(self, email: str, password: str) -> tuple[str, dict]:
        resp = await self.client.post(
            "/api/auth/login",
            json={"email": email, "password": password},
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        data = resp.json()
        return data["token"], data["user"]

    async def _create_member(
        self,
        admin_token: str,
        *,
        email: str,
        name: str,
        password: str = "MemberPass#2026",
    ) -> tuple[str, dict[str, str]]:
        admin_headers = {"Authorization": f"Bearer {admin_token}"}
        resp = await self.client.post(
            "/api/rbac/users",
            json={
                "email": email,
                "name": name,
                "password": password,
                "role_name": "member",
            },
            headers=admin_headers,
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        uid = resp.json()["id"]
        token, _ = await self._login(email, password)
        return uid, {"Authorization": f"Bearer {token}"}

    async def test_news_shared_pool_global_dedupe_and_admin_only_delete(self) -> None:
        """A 补录/采集/建任务 -> B 全量可见、全局去重、可编辑不可删，仅管理员可删。"""
        admin_token, _ = await self._login("admin@company.com", "AdminStrong#2026")
        admin_headers = {"Authorization": f"Bearer {admin_token}"}

        _, headers_a = await self._create_member(admin_token, email="a@company.com", name="成员甲")
        _, headers_b = await self._create_member(admin_token, email="b@company.com", name="成员乙")

        # 1) 成员 A 补录一条标讯
        create_a = await self.client.post(
            "/api/news/notices",
            json={
                "title": "某市智慧城市云平台建设项目公开招标公告",
                "url": "https://ccgp.example.com/notice/1001",
                "content": "预算金额：850万元，采购人：某市大数据局，投标截止时间：2026-12-30 09:30",
            },
            headers=headers_a,
        )
        self.assertEqual(create_a.status_code, 200, create_a.text)
        self.assertFalse(create_a.json()["duplicate"])
        notice_id = create_a.json()["notice"]["id"]

        # 2) 成员 B 立即在列表、详情、今日热点与导出中可见
        list_b = await self.client.get("/api/news/notices", headers=headers_b)
        self.assertEqual(list_b.status_code, 200, list_b.text)
        self.assertEqual(list_b.json()["total"], 1)
        self.assertEqual(list_b.json()["items"][0]["id"], notice_id)

        detail_b = await self.client.get(f"/api/news/notices/{notice_id}", headers=headers_b)
        self.assertEqual(detail_b.status_code, 200, detail_b.text)

        hot_b = await self.client.get("/api/news/today-hot", headers=headers_b)
        self.assertEqual(hot_b.status_code, 200, hot_b.text)
        self.assertEqual(hot_b.json()["total"], 1)

        export_b = await self.client.get("/api/news/notices/export", headers=headers_b)
        self.assertEqual(export_b.status_code, 200)

        # 3) 成员 B 补录同一标讯 -> 全局去重命中，返回同一条记录
        dup_b = await self.client.post(
            "/api/news/notices",
            json={
                "title": "某市智慧城市云平台建设项目公开招标公告",
                "url": "https://ccgp.example.com/notice/1001",
                "content": "重复补录内容",
            },
            headers=headers_b,
        )
        self.assertEqual(dup_b.status_code, 200, dup_b.text)
        self.assertTrue(dup_b.json()["duplicate"])
        self.assertEqual(dup_b.json()["notice"]["id"], notice_id)

        # 4) A 和 B 依次执行直采 /crawl：全库仅 1 个默认直采桶，且 B 采集相同公告触发全局去重
        fake_crawl_item = {
            "title": "某省医院信息系统升级改造招标公告",
            "url": "https://ccgp.example.com/notice/2002",
            "source": "中国政府采购网",
            "source_id": "ccgp_gov",
            "content": "招标正文详情",
        }
        fake_skill_result = SimpleNamespace(
            success=True,
            error=None,
            data={"total_crawled": 1, "results": [fake_crawl_item]},
        )
        with patch(
            "services.news.skills.news_crawler_skill.NewsCrawlerSkill.safe_execute",
            new=AsyncMock(return_value=fake_skill_result),
        ):
            crawl_a = await self.client.post("/api/news/crawl", json={"keywords": "医院"}, headers=headers_a)
            self.assertEqual(crawl_a.status_code, 200, crawl_a.text)
            self.assertEqual(crawl_a.json()["saved_count"], 1)

            crawl_b = await self.client.post("/api/news/crawl", json={"keywords": "医院"}, headers=headers_b)
            self.assertEqual(crawl_b.status_code, 200, crawl_b.text)
            self.assertEqual(crawl_b.json()["saved_count"], 0)

        async with async_session()() as db:
            default_buckets = (
                await db.execute(
                    select(MonitoringTask).where(
                        MonitoringTask.name == news_router.DEFAULT_DIRECT_TASK_NAME
                    )
                )
            ).scalars().all()
            self.assertEqual(len(default_buckets), 1)

        # 5) 监控任务管理列表隐藏内部直采桶；A 建任务后 B 可见 creator_name 且可编辑、运行、看结果
        tasks_before = (await self.client.get("/api/news/tasks", headers=headers_b)).json()["tasks"]
        self.assertEqual(tasks_before, [])

        task_a_resp = await self.client.post(
            "/api/news/tasks",
            json={"name": "智慧医疗全国监控", "keywords": "智慧医疗,医院"},
            headers=headers_a,
        )
        self.assertEqual(task_a_resp.status_code, 200, task_a_resp.text)
        task_a = task_a_resp.json()
        task_id = task_a["id"]
        self.assertEqual(task_a["creator_name"], "成员甲")

        tasks_b = (await self.client.get("/api/news/tasks", headers=headers_b)).json()["tasks"]
        self.assertEqual(len(tasks_b), 1)
        self.assertEqual(tasks_b[0]["id"], task_id)
        self.assertEqual(tasks_b[0]["creator_name"], "成员甲")

        sched_b = (await self.client.get("/api/news/scheduler/status", headers=headers_b)).json()
        self.assertEqual(sched_b["active_tasks_count"], 1)

        # B 可修改 A 的监控任务、可修改共享标讯字段、可手动执行 A 的监控任务并查看结果
        patch_task_b = await self.client.patch(
            f"/api/news/tasks/{task_id}",
            json={"keywords": "智慧医疗,三甲医院", "enabled": True},
            headers=headers_b,
        )
        self.assertEqual(patch_task_b.status_code, 200, patch_task_b.text)
        self.assertEqual(patch_task_b.json()["keywords"], "智慧医疗,三甲医院")

        patch_notice_b = await self.client.patch(
            f"/api/news/notices/{notice_id}",
            json={"area": "北京"},
            headers=headers_b,
        )
        self.assertEqual(patch_notice_b.status_code, 200, patch_notice_b.text)
        self.assertEqual(patch_notice_b.json()["notice"]["area"], "北京")

        task_crawl_result = SimpleNamespace(
            success=True,
            error=None,
            data={
                "total_crawled": 1,
                "results": [
                    {
                        "title": "某三甲医院数据中心采购公告",
                        "url": "https://ccgp.example.com/notice/3003",
                        "source": "中国政府采购网",
                        "source_id": "ccgp_gov",
                        "content": "数据中心建设",
                    }
                ],
            },
        )
        with patch(
            "services.news.skills.news_crawler_skill.NewsCrawlerSkill.safe_execute",
            new=AsyncMock(return_value=task_crawl_result),
        ):
            run_b = await self.client.post(f"/api/news/tasks/{task_id}/run", headers=headers_b)
            self.assertEqual(run_b.status_code, 200, run_b.text)
            self.assertTrue(run_b.json()["success"])
            self.assertEqual(run_b.json()["data"]["saved_count"], 1)

        res_b = await self.client.get(f"/api/news/tasks/{task_id}/results", headers=headers_b)
        self.assertEqual(res_b.status_code, 200, res_b.text)
        self.assertEqual(len(res_b.json()["results"]), 1)

        # 6) 删除守卫：普通成员（包括创建者 A 本人和同级 B）删标讯和删监控任务全部 403
        for hdr in (headers_a, headers_b):
            del_n = await self.client.delete(f"/api/news/notices/{notice_id}", headers=hdr)
            self.assertEqual(del_n.status_code, 403)
            self.assertIn("仅管理员可删除共享标讯", del_n.json()["detail"])

            del_t = await self.client.delete(f"/api/news/tasks/{task_id}", headers=hdr)
            self.assertEqual(del_t.status_code, 403)
            self.assertIn("仅管理员可删除监控任务", del_t.json()["detail"])

        # 7) 管理员可以正常删除标讯和监控任务
        del_n_adm = await self.client.delete(f"/api/news/notices/{notice_id}", headers=admin_headers)
        self.assertEqual(del_n_adm.status_code, 200, del_n_adm.text)

        del_t_adm = await self.client.delete(f"/api/news/tasks/{task_id}", headers=admin_headers)
        self.assertEqual(del_t_adm.status_code, 200, del_t_adm.text)

    async def test_delete_member_preserves_shared_news_and_transfers_tasks(self) -> None:
        """删除离职普通成员账号时，其创建的监控任务与标讯绝不被连带删除，归属自动转移给管理员。"""
        admin_token, admin_user = await self._login("admin@company.com", "AdminStrong#2026")
        admin_headers = {"Authorization": f"Bearer {admin_token}"}

        uid_a, headers_a = await self._create_member(admin_token, email="leaving@company.com", name="离职成员")
        _, headers_b = await self._create_member(admin_token, email="stay@company.com", name="在职成员")

        t_resp = await self.client.post(
            "/api/news/tasks",
            json={"name": "离职成员建的团队监控", "keywords": "算力中心"},
            headers=headers_a,
        )
        self.assertEqual(t_resp.status_code, 200)
        tid = t_resp.json()["id"]

        n_resp = await self.client.post(
            "/api/news/notices",
            json={
                "title": "算力中心基础设施采购招标公告",
                "url": "https://ccgp.example.com/notice/keep-9001",
                "content": "预算：2000万元",
            },
            headers=headers_a,
        )
        self.assertEqual(n_resp.status_code, 200)
        nid = n_resp.json()["notice"]["id"]

        # 管理员删除离职成员账号
        del_u = await self.client.delete(f"/api/rbac/users/{uid_a}", headers=admin_headers)
        self.assertEqual(del_u.status_code, 200, del_u.text)

        # 验证监控任务与标讯完整保留，且监控任务已转移给当前管理员
        tasks_b = (await self.client.get("/api/news/tasks", headers=headers_b)).json()["tasks"]
        self.assertEqual([t["id"] for t in tasks_b], [tid])
        self.assertEqual(tasks_b[0]["user_id"], admin_user["id"])
        self.assertEqual(tasks_b[0]["creator_name"], admin_user["name"])

        notice_b = await self.client.get(f"/api/news/notices/{nid}", headers=headers_b)
        self.assertEqual(notice_b.status_code, 200, notice_b.text)
        self.assertEqual(notice_b.json()["notice"]["title"], "算力中心基础设施采购招标公告")

    async def test_shared_notice_to_project_isolated_per_user(self) -> None:
        """成员 A 和成员 B 对同一条共享标讯各自一键立项互不冲突，项目归属各自本人。"""
        admin_token, _ = await self._login("admin@company.com", "AdminStrong#2026")
        uid_a, headers_a = await self._create_member(admin_token, email="pa@company.com", name="投标人甲")
        uid_b, headers_b = await self._create_member(admin_token, email="pb@company.com", name="投标人乙")

        n_resp = await self.client.post(
            "/api/news/notices",
            json={
                "title": "省级政务云安全服务招标项目",
                "url": "https://ccgp.example.com/notice/shared-proj-1",
                "content": "采购内容：政务云等保测评与安全托管服务。",
            },
            headers=headers_a,
        )
        self.assertEqual(n_resp.status_code, 200)
        nid = n_resp.json()["notice"]["id"]

        # A 首次立项
        proj_a1 = await self.client.post(
            f"/api/news/notices/{nid}/to-project",
            json={"download_attachments": False},
            headers=headers_a,
        )
        self.assertEqual(proj_a1.status_code, 200, proj_a1.text)
        self.assertFalse(proj_a1.json()["already_exists"])
        pid_a = proj_a1.json()["project_id"]

        # A 二次点击幂等防重
        proj_a2 = await self.client.post(
            f"/api/news/notices/{nid}/to-project",
            json={"download_attachments": False},
            headers=headers_a,
        )
        self.assertEqual(proj_a2.status_code, 200)
        self.assertTrue(proj_a2.json()["already_exists"])
        self.assertEqual(proj_a2.json()["project_id"], pid_a)

        # B 对同一共享标讯一键立项：创建属于 B 的独立项目，不与 A 冲突
        proj_b1 = await self.client.post(
            f"/api/news/notices/{nid}/to-project",
            json={"download_attachments": False},
            headers=headers_b,
        )
        self.assertEqual(proj_b1.status_code, 200, proj_b1.text)
        self.assertFalse(proj_b1.json()["already_exists"])
        pid_b = proj_b1.json()["project_id"]
        self.assertNotEqual(pid_a, pid_b)

        # 验证各自项目完全隔离
        list_a = (await self.client.get("/api/projects/?scope=mine", headers=headers_a)).json()["projects"]
        list_b = (await self.client.get("/api/projects/?scope=mine", headers=headers_b)).json()["projects"]
        self.assertEqual([p["id"] for p in list_a], [pid_a])
        self.assertEqual(list_a[0]["user_id"], uid_a)
        self.assertEqual([p["id"] for p in list_b], [pid_b])
        self.assertEqual(list_b[0]["user_id"], uid_b)
        self.assertEqual((await self.client.get(f"/api/projects/{pid_a}", headers=headers_b)).status_code, 403)

    async def test_refresh_hot_async_global_reuse_without_403(self) -> None:
        """A 触发全局共享 refresh-hot 后，B 复用同一 task_id 轮询 /api/tasks/{id} 绝不报 403。"""
        admin_token, _ = await self._login("admin@company.com", "AdminStrong#2026")
        _, headers_a = await self._create_member(admin_token, email="ra@company.com", name="刷新者甲")
        _, headers_b = await self._create_member(admin_token, email="rb@company.com", name="轮询者乙")

        # 先建 1 个启用的共享监控任务
        t_resp = await self.client.post(
            "/api/news/tasks",
            json={"name": "共享热点任务", "keywords": "智慧政务"},
            headers=headers_a,
        )
        self.assertEqual(t_resp.status_code, 200)

        release_evt = asyncio.Event()
        entered_evt = asyncio.Event()

        async def _slow_incremental_crawl(**kwargs):
            entered_evt.set()
            await release_evt.wait()
            return {"success": True, "saved_count": 0, "total_crawled": 0}

        with patch.object(news_router, "_run_incremental_crawl", side_effect=_slow_incremental_crawl):
            r_a = await self.client.post("/api/news/refresh-hot?async_mode=true", headers=headers_a)
            self.assertEqual(r_a.status_code, 200, r_a.text)
            self.assertFalse(r_a.json()["already_running"])
            task_id = r_a.json()["task_id"]

            await asyncio.wait_for(entered_evt.wait(), timeout=3.0)

            # B 在后台刷新运行期间触发：命中全局防重入返回同一 task_id
            r_b = await self.client.post("/api/news/refresh-hot?async_mode=true", headers=headers_b)
            self.assertEqual(r_b.status_code, 200, r_b.text)
            self.assertTrue(r_b.json()["already_running"])
            self.assertEqual(r_b.json()["task_id"], task_id)

            # B 直接轮询该共享任务状态 -> 必须 200（绝不可因 owner_id != B 报 403）
            poll_b = await self.client.get(f"/api/tasks/{task_id}", headers=headers_b)
            self.assertEqual(poll_b.status_code, 200, poll_b.text)
            self.assertEqual(poll_b.json()["task_id"], task_id)

            release_evt.set()
            for _ in range(50):
                st = (await self.client.get(f"/api/tasks/{task_id}", headers=headers_b)).json()["status"]
                if st in ("completed", "failed"):
                    break
                await asyncio.sleep(0.02)
            self.assertEqual(st, "completed")

    async def test_today_hot_all_count_and_cleaned_legacy_output(self) -> None:
        """今日热点按分类过滤时 all_count 仍为当日总数；历史脏数据在接口输出时清洗、不改库。"""
        admin_token, admin_user = await self._login("admin@company.com", "AdminStrong#2026")
        headers = {"Authorization": f"Bearer {admin_token}"}
        raw_title = "某中学<em style='color:#FF2626;font-style:normal;'>心理咨询</em>室采购公告"
        raw_content = "收藏\n\n打印\n\n字大+\n\n基本信息\n\n项目名称：******[查看]\n\n一、采购需求：心理设备"

        async with async_session()() as db:
            task = MonitoringTask(user_id=admin_user["id"], name="历史任务", keywords="心理")
            db.add(task)
            await db.flush()
            for idx, category in enumerate(("hot", "business", "general")):
                db.add(
                    CrawlResult(
                        task_id=task.id,
                        title=raw_title if idx == 0 else f"普通公告{idx}",
                        url=f"https://example.com/legacy/{idx}",
                        content=raw_content if idx == 0 else "正文",
                        category=category,
                    )
                )
            await db.commit()

        hot = await self.client.get("/api/news/today-hot?category=hot", headers=headers)
        self.assertEqual(hot.status_code, 200, hot.text)
        data = hot.json()
        self.assertEqual(data["total"], 1)
        self.assertEqual(data["all_count"], 3)
        self.assertEqual(data["hot_count"], 1)
        self.assertEqual(data["business_count"], 1)
        item = data["items"][0]
        self.assertEqual(item["title"], "某中学心理咨询室采购公告")
        self.assertEqual(item["content"], "一、采购需求：心理设备")

        all_hot = (await self.client.get("/api/news/today-hot", headers=headers)).json()
        self.assertEqual(all_hot["all_count"], all_hot["total"])

        listed = (await self.client.get("/api/news/notices?q=采购公告", headers=headers)).json()
        self.assertEqual(listed["items"][0]["title"], "某中学心理咨询室采购公告")
        self.assertEqual(listed["items"][0]["brief_text"], "一、采购需求：心理设备")

        async with async_session()() as db:
            stored = (
                await db.execute(select(CrawlResult).where(CrawlResult.url == "https://example.com/legacy/0"))
            ).scalar_one()
            self.assertEqual(stored.title, raw_title)

    async def test_admin_cross_user_export_does_not_mark_project_completed(self) -> None:
        """管理员跨用户导出审阅普通成员草稿时，不将项目状态静默改为 completed；仅本人导出时推进。"""
        admin_token, admin_user = await self._login("admin@company.com", "AdminStrong#2026")
        uid_member, _ = await self._create_member(admin_token, email="author@company.com", name="标书作者")

        async with async_session()() as db:
            admin_obj = (await db.execute(select(User).where(User.id == admin_user["id"]))).scalar_one()
            member_obj = (await db.execute(select(User).where(User.id == uid_member))).scalar_one()

            proj = Project(
                user_id=member_obj.id,
                name="正在编写中的技术标书",
                status=ProjectStatus.GENERATING.value,
            )
            db.add(proj)
            await db.commit()
            pid = str(proj.id)

            # 0) A3 门禁：项目尚无已完稿章节时，即使本人调用也不推进 completed
            self.assertFalse(await _mark_project_completed_on_export(db, proj, member_obj))
            await db.refresh(proj)
            self.assertEqual(proj.status, ProjectStatus.GENERATING.value)

            # 补齐已完稿章节，满足正式导出前置条件
            db.add(
                Chapter(
                    project_id=proj.id,
                    title="第一章 总体技术方案",
                    content="完整标书正文内容，满足正式导出完稿校验。",
                    mode="A",
                    status="generated",
                    word_count=20,
                    sort_order=0,
                )
            )
            await db.commit()

            # 1) 管理员同步跨用户导出 -> 状态保持 generating
            await _mark_project_completed_on_export(db, proj, admin_obj)
            await db.refresh(proj)
            self.assertEqual(proj.status, ProjectStatus.GENERATING.value)

            # 2) 管理员异步导出上下文（不传 current_user，仅靠 USAGE_CTX.user_id）-> 状态仍保持 generating
            with usage_scope(user_id=str(admin_obj.id), user_name=admin_obj.name):
                await _mark_project_completed_on_export(db, proj)
            await db.refresh(proj)
            self.assertEqual(proj.status, ProjectStatus.GENERATING.value)

            # 3) 成员本人正式导出 -> 自动推进至 completed
            await _mark_project_completed_on_export(db, proj, member_obj)
            await db.refresh(proj)
            self.assertEqual(proj.status, ProjectStatus.COMPLETED.value)

            # 复查持久化
            reloaded = (await db.execute(select(Project).where(Project.id == pid))).scalar_one()
            self.assertEqual(reloaded.status, ProjectStatus.COMPLETED.value)


if __name__ == "__main__":
    unittest.main()
