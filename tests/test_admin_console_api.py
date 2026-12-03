from __future__ import annotations

import os
import tempfile
import unittest
from datetime import date, datetime, timedelta
from pathlib import Path

import httpx
from sqlalchemy import select

from core.settings import get_settings, reset_settings
from services.audit import clear_audit_dedupe_cache
from services.database import async_session, close_db, init_db
from services.main import app
from services.models import (
    Analysis,
    Chapter,
    CheckReport,
    CheckType,
    CrawlResult,
    Document,
    DocumentType,
    ModelPrice,
    MonitoringTask,
    Outline,
    Project,
    ProjectStatus,
    RBACPermission,
    RBACRole,
    RBACRolePermission,
    RBACUserRole,
    UsageLog,
    User,
)
from services.project_ops import parse_deadline_date
from services.routers import auth as auth_router
from services.routers.rbac import seed_rbac_defaults
from services.usage_log_writer import get_usage_log_writer


class AdminConsoleApiTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self._orig_env = os.environ.copy()
        self._tmp_dir = tempfile.TemporaryDirectory()
        base = Path(self._tmp_dir.name)
        self._db_path = base / "test_admin_console.db"

        os.environ["BMP_DEBUG"] = "false"
        os.environ["BMP_DB_TYPE"] = "sqlite"
        os.environ["BMP_SQLITE_PATH"] = str(self._db_path)
        os.environ["BMP_DATA_DIR"] = str(base / "data_root")
        os.environ["BMP_AUTH_ENABLED"] = "true"
        os.environ["BMP_ADMIN_EMAIL"] = "admin@company.com"
        os.environ["BMP_ADMIN_PASSWORD"] = "AdminStrong#2026"
        os.environ["BMP_ADMIN_NAME"] = "超级管理员"
        os.environ["BMP_SESSION_TTL_SECONDS"] = "3600"
        os.environ["BMP_PASSWORD_LOGIN_ENABLED"] = "true"
        os.environ["BMP_FEISHU_ENABLED"] = "false"
        os.environ["BMP_DISABLE_NEWS_SCHEDULER"] = "1"

        await close_db()
        reset_settings()
        auth_router.reset_login_rate_limits()
        clear_audit_dedupe_cache()
        get_usage_log_writer().clear_buffer()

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
        self.client = httpx.AsyncClient(
            transport=transport,
            base_url="https://bid.company.com",
            headers={"User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) Chrome/126.0"},
        )

    async def asyncTearDown(self) -> None:
        await self.client.aclose()
        get_usage_log_writer().clear_buffer()
        clear_audit_dedupe_cache()
        await close_db()
        os.environ.clear()
        os.environ.update(self._orig_env)
        reset_settings()
        auth_router.reset_login_rate_limits()
        self._tmp_dir.cleanup()

    async def _login(self, email: str, password: str, ua: str | None = None) -> tuple[str, dict]:
        headers = {"User-Agent": ua} if ua else None
        resp = await self.client.post(
            "/api/auth/login",
            json={"email": email, "password": password},
            headers=headers,
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        data = resp.json()
        return data["token"], data["user"]

    async def _create_user_with_role(
        self,
        admin_token: str,
        *,
        email: str,
        name: str,
        password: str,
        role_name: str,
    ) -> tuple[str, str]:
        admin_headers = {"Authorization": f"Bearer {admin_token}"}
        roles = (await self.client.get("/api/rbac/roles", headers=admin_headers)).json()["roles"]
        role_id = next(r["id"] for r in roles if r["name"] == role_name)
        resp = await self.client.post(
            "/api/rbac/users",
            json={
                "email": email,
                "name": name,
                "password": password,
                "role_ids": [role_id],
            },
            headers=admin_headers,
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        uid = resp.json()["id"]
        token, _ = await self._login(email, password)
        return uid, token

    async def _create_custom_role_user(
        self,
        *,
        email: str,
        name: str,
        password: str,
        role_name: str,
        perm_codes: list[str],
    ) -> tuple[str, str]:
        from core.security import hash_password

        async with async_session()() as db:
            role = RBACRole(name=role_name, display_name=role_name, is_system=False)
            db.add(role)
            await db.flush()

            perms = (
                await db.execute(select(RBACPermission).where(RBACPermission.code.in_(perm_codes)))
            ).scalars().all()
            for p in perms:
                db.add(RBACRolePermission(role_id=role.id, permission_id=p.id))

            user = User(
                email=email,
                name=name,
                role="member",
                password_hash=hash_password(password),
                is_active=True,
            )
            db.add(user)
            await db.flush()
            db.add(RBACUserRole(user_id=user.id, role_id=role.id))
            await db.commit()
            uid = str(user.id)

        token, _ = await self._login(email, password)
        return uid, token

    async def test_parse_deadline_date_formats(self) -> None:
        self.assertEqual(parse_deadline_date("2026-05-10"), date(2026, 5, 10))
        self.assertEqual(parse_deadline_date("2026/5/1 09:30"), date(2026, 5, 1))
        self.assertEqual(parse_deadline_date("2026.05.09"), date(2026, 5, 9))
        self.assertEqual(parse_deadline_date("开标截止时间：2026年12月31日 14时00分"), date(2026, 12, 31))
        self.assertIsNone(parse_deadline_date("详见招标公告"))
        self.assertIsNone(parse_deadline_date("2026-02-31"))
        self.assertIsNone(parse_deadline_date(""))

    async def test_deprecated_v1_endpoints_are_removed(self) -> None:
        admin_token, _ = await self._login("admin@company.com", "AdminStrong#2026")
        admin_headers = {"Authorization": f"Bearer {admin_token}"}

        for method, path in (
            ("GET", "/api/admin/quotas"),
            ("PUT", "/api/admin/quotas/default/global"),
            ("DELETE", "/api/admin/quotas/default/global"),
            ("GET", "/api/usage/me"),
            ("GET", "/api/admin/resources/monitor-tasks"),
            ("GET", "/api/admin/resources/storage"),
            ("GET", "/api/admin/resources/knowledge-bases"),
            ("GET", "/api/admin/resources/certificates"),
            ("POST", "/api/admin/resources/orphans/cleanup"),
            ("POST", "/api/admin/projects/batch-transfer"),
        ):
            r = await self.client.request(method, path, headers=admin_headers)
            self.assertIn(
                r.status_code,
                (404, 405),
                f"deprecated {method} {path} expected 404/405, got {r.status_code}: {r.text}",
            )

    async def test_rbac_v2_matrix_implied_permissions_and_news_manage_fallback(self) -> None:
        admin_token, _ = await self._login("admin@company.com", "AdminStrong#2026")
        admin_headers = {"Authorization": f"Bearer {admin_token}"}

        member_id, member_token = await self._create_user_with_role(
            admin_token,
            email="member1@company.com",
            name="标书成员",
            password="MemberStrong#2026",
            role_name="member",
        )
        member_headers = {"Authorization": f"Bearer {member_token}"}

        _, readonly_mgr_token = await self._create_custom_role_user(
            email="readonly1@company.com",
            name="只读审阅专员",
            password="ReadonlyStrong#2026",
            role_name="readonly_reviewer",
            perm_codes=["admin.console.view", "admin.projects.read", "admin.members.read"],
        )
        ro_headers = {"Authorization": f"Bearer {readonly_mgr_token}"}

        # 普通成员建项目、章节、标讯与监控任务
        p_resp = await self.client.post("/api/projects/?name=智慧政务一期", headers=member_headers)
        self.assertEqual(p_resp.status_code, 200, p_resp.text)
        pid = p_resp.json()["project_id"]
        async with async_session()() as db:
            ch = Chapter(
                project_id=pid,
                title="第一章 总体设计",
                content="正文内容详情",
                status="generated",
                word_count=6,
            )
            db.add(ch)
            mt = MonitoringTask(user_id=member_id, name="团队标讯监控", keywords="政务")
            db.add(mt)
            await db.flush()
            notice = CrawlResult(
                task_id=str(mt.id),
                title="共享标讯条目",
                url="https://example.com/shared-notice-1",
            )
            db.add(notice)
            await db.commit()
            cid = str(ch.id)
            tid = str(mt.id)
            nid = str(notice.id)

        # 0) 项目列表与详情携带 owner_name / owner_email；普通成员不能删除自己的项目，但可归档/恢复
        mine_list = (await self.client.get("/api/projects/?scope=mine", headers=member_headers)).json()["projects"]
        self.assertEqual(len(mine_list), 1)
        self.assertEqual(mine_list[0]["owner_name"], "标书成员")
        self.assertEqual(mine_list[0]["owner_email"], "member1@company.com")

        all_list = (await self.client.get("/api/projects/?scope=all", headers=admin_headers)).json()["projects"]
        target_proj = next(x for x in all_list if x["id"] == pid)
        self.assertEqual(target_proj["owner_name"], "标书成员")
        self.assertEqual(target_proj["owner_email"], "member1@company.com")

        det_proj = (await self.client.get(f"/api/projects/{pid}", headers=admin_headers)).json()
        self.assertEqual(det_proj["owner_name"], "标书成员")
        self.assertEqual(det_proj["owner_email"], "member1@company.com")

        # 普通成员无 project.delete 权限：删除自己的项目必须返回 403
        self_del_proj = await self.client.delete(f"/api/projects/{pid}", headers=member_headers)
        self.assertEqual(self_del_proj.status_code, 403, self_del_proj.text)

        # 普通成员可归档与恢复自己的项目
        self_arch = await self.client.patch(f"/api/projects/{pid}/status?status=archived", headers=member_headers)
        self.assertEqual(self_arch.status_code, 200, self_arch.text)
        self_restore = await self.client.patch(f"/api/projects/{pid}/status?status=created", headers=member_headers)
        self.assertEqual(self_restore.status_code, 200, self_restore.text)

        # 1) member 访问管理中心端点与全平台模型用量全被 403 拒绝
        for path in (
            "/api/admin/overview",
            "/api/admin/projects",
            "/api/admin/usage/summary",
            "/api/admin/usage/logs",
            "/api/admin/usage/pricing",
            "/api/admin/members",
            "/api/admin/sessions",
            "/api/admin/audit-logs",
            "/api/llm/usage",
        ):
            r = await self.client.get(path, headers=member_headers)
            self.assertEqual(r.status_code, 403, f"member GET {path} expected 403, got {r.status_code}")

        # 知识库写/删接口对 member 均 403
        kb_create_adm = await self.client.post("/api/knowledge/", json={"name": "公共案例库"}, headers=admin_headers)
        self.assertEqual(kb_create_adm.status_code, 200, kb_create_adm.text)
        kb_id = kb_create_adm.json()["id"]
        self.assertEqual((await self.client.get("/api/knowledge/", headers=member_headers)).status_code, 200)
        self.assertEqual(
            (await self.client.post("/api/knowledge/", json={"name": "越权新建"}, headers=member_headers)).status_code,
            403,
        )
        self.assertEqual(
            (await self.client.delete(f"/api/knowledge/{kb_id}", headers=member_headers)).status_code,
            403,
        )
        self.assertEqual(
            (
                await self.client.post(
                    f"/api/knowledge/{kb_id}/upload",
                    files={"file": ("doc.txt", b"hello", "text/plain")},
                    headers=member_headers,
                )
            ).status_code,
            403,
        )
        self.assertEqual((await self.client.delete(f"/api/knowledge/{kb_id}", headers=admin_headers)).status_code, 200)

        # 2) 自定义只读审阅角色（console.view / projects.read / members.read）可只读审阅
        for path in (
            "/api/admin/overview?range=7d",
            "/api/admin/projects",
            f"/api/admin/projects/{pid}",
            "/api/projects/?scope=all",
            f"/api/projects/{pid}",
            f"/api/generate/{pid}/content/{cid}",  # 章节只读预览复用已有接口
            "/api/admin/members",
            "/api/tasks",
            f"/api/news/notices/{nid}",
        ):
            r = await self.client.get(path, headers=ro_headers)
            self.assertEqual(r.status_code, 200, f"RO GET {path} expected 200, got {r.status_code}: {r.text}")

        # 3) 只读审阅角色无管理写权限、无用量/会话/审计权限、无资讯删除权限
        for method, path, body in (
            ("POST", f"/api/admin/projects/{pid}/transfer", {"new_owner_id": member_id}),
            ("POST", f"/api/admin/projects/{pid}/archive", None),
            ("DELETE", f"/api/admin/projects/{pid}?confirm_name=智慧政务一期", None),
            ("PATCH", f"/api/projects/{pid}/status?status=archived", None),
            ("DELETE", f"/api/projects/{pid}", None),
            ("GET", f"/api/generate/{pid}/content/stream/{cid}", None),
            ("GET", "/api/admin/usage/summary", None),
            ("GET", "/api/admin/usage/pricing", None),
            ("GET", "/api/llm/usage", None),
            ("GET", "/api/admin/sessions", None),
            ("GET", "/api/admin/audit-logs", None),
            ("DELETE", f"/api/news/notices/{nid}", None),
            ("DELETE", f"/api/news/tasks/{tid}", None),
        ):
            r = await self.client.request(method, path, json=body, headers=ro_headers)
            self.assertEqual(r.status_code, 403, f"RO {method} {path} expected 403, got {r.status_code}: {r.text}")

        # 4) 资讯中心全员共享读/编，但无 news.manage 的普通成员绝不可删除（哪怕是自己创建的）
        _, peer_member_token = await self._create_user_with_role(
            admin_token,
            email="peer@company.com",
            name="普通同级成员",
            password="PeerStrong#2026",
            role_name="member",
        )
        peer_headers = {"Authorization": f"Bearer {peer_member_token}"}
        self.assertEqual((await self.client.get(f"/api/news/notices/{nid}", headers=peer_headers)).status_code, 200)
        self.assertEqual(
            (await self.client.patch(f"/api/news/notices/{nid}", json={"area": "深圳"}, headers=peer_headers)).status_code,
            200,
        )
        self.assertEqual(
            (await self.client.patch(f"/api/news/tasks/{tid}", json={"enabled": False}, headers=peer_headers)).status_code,
            200,
        )
        for method, path in (
            ("DELETE", f"/api/news/notices/{nid}"),
            ("DELETE", f"/api/news/tasks/{tid}"),
        ):
            r_peer = await self.client.request(method, path, headers=peer_headers)
            self.assertEqual(r_peer.status_code, 403, f"peer {method} {path} expected 403, got {r_peer.status_code}")
            r_self = await self.client.request(method, path, headers=member_headers)
            self.assertEqual(r_self.status_code, 403, f"self member {method} {path} expected 403, got {r_self.status_code}")

        # 5) 2 组隐含关系验证 + 单价读写权分离验证 + /api/llm/usage 权限放行
        _, proj_mgr_token = await self._create_custom_role_user(
            email="projmgr@company.com",
            name="项目治理专员",
            password="ProjMgrStrong#2026",
            role_name="proj_manager_only",
            perm_codes=["admin.projects.manage"],
        )
        self.assertEqual(
            (await self.client.get("/api/admin/projects", headers={"Authorization": f"Bearer {proj_mgr_token}"})).status_code,
            200,
        )

        _, sess_mgr_token = await self._create_custom_role_user(
            email="sessmgr@company.com",
            name="会话专员",
            password="SessMgrStrong#2026",
            role_name="sess_manager_only",
            perm_codes=["admin.sessions.manage"],
        )
        self.assertEqual(
            (await self.client.get("/api/admin/members", headers={"Authorization": f"Bearer {sess_mgr_token}"})).status_code,
            200,
        )

        _, usage_reader_token = await self._create_custom_role_user(
            email="billing@company.com",
            name="财务只读",
            password="BillingStrong#2026",
            role_name="billing_viewer",
            perm_codes=["admin.usage.read"],
        )
        ur_headers = {"Authorization": f"Bearer {usage_reader_token}"}
        self.assertEqual((await self.client.get("/api/admin/usage/pricing", headers=ur_headers)).status_code, 200)
        self.assertEqual((await self.client.get("/api/llm/usage", headers=ur_headers)).status_code, 200)
        self.assertEqual((await self.client.get("/api/llm/usage", headers=admin_headers)).status_code, 200)
        self.assertEqual(
            (
                await self.client.put(
                    "/api/admin/usage/pricing",
                    json={"items": [{"provider_id": "deepseek", "model": "deepseek-chat", "input_price_per_mtok": 2.0}]},
                    headers=ur_headers,
                )
            ).status_code,
            403,
        )

        # 验证审计日志记录了越权拒绝事件
        audit_resp = await self.client.get(
            "/api/admin/audit-logs",
            params={"category": "system", "action": "permission.denied", "result": "denied"},
            headers=admin_headers,
        )
        self.assertEqual(audit_resp.status_code, 200)
        self.assertGreaterEqual(audit_resp.json()["total"], 1)

    async def test_projects_tender_check_cost_governance_and_safe_delete(self) -> None:
        admin_token, _ = await self._login("admin@company.com", "AdminStrong#2026")
        admin_headers = {"Authorization": f"Bearer {admin_token}"}

        u1_id, u1_token = await self._create_user_with_role(
            admin_token,
            email="u1@company.com",
            name="张三",
            password="User1Strong#2026",
            role_name="member",
        )
        u2_id, _ = await self._create_user_with_role(
            admin_token,
            email="u2@company.com",
            name="李四",
            password="User2Strong#2026",
            role_name="member",
        )
        u1_headers = {"Authorization": f"Bearer {u1_token}"}

        p1 = (await self.client.post("/api/projects/?name=轨道交通标书", headers=u1_headers)).json()["project_id"]
        p2 = (await self.client.post("/api/projects/?name=智慧医疗标书", headers=u1_headers)).json()["project_id"]

        settings = get_settings()
        p1_dir = settings.get_projects_dir() / p1
        p1_dir.mkdir(parents=True, exist_ok=True)
        (p1_dir / "tender.pdf").write_bytes(b"X" * 2048)

        deadline_3d = date.today() + timedelta(days=3)
        now = datetime.now()

        async with async_session()() as db:
            db.add(
                Document(
                    project_id=p1,
                    type=DocumentType.TENDER.value,
                    file_path=str(p1_dir / "tender.pdf"),
                    original_name="tender.pdf",
                    file_size=2048,
                    parsed_content="招标正文内容",
                )
            )
            db.add(
                Analysis(
                    project_id=p1,
                    dimensions={
                        "project_info": {
                            "procurement_unit": "市轨道交通集团",
                            "project_code": "GD-2026-001",
                            "procurement_method": "公开招标",
                            "budget_amount": "1200万元",
                            "project_overview": "A" * 450,
                        },
                        "timeline": {
                            "bid_deadline": f"{deadline_3d.isoformat()} 09:30",
                        },
                    },
                )
            )
            # 先旧低风险、后新高风险，验证仅取最新一条 risk_score
            db.add(
                CheckReport(
                    project_id=p1,
                    type=CheckType.RISK_SCORE.value,
                    risk_level="low",
                    results={"composite_score": 18.0, "risk_level": "low", "veto": False, "veto_reasons": []},
                    created_at=now - timedelta(hours=2),
                )
            )
            db.add(
                CheckReport(
                    project_id=p1,
                    type=CheckType.RISK_SCORE.value,
                    risk_level="high",
                    results={
                        "composite_score": 82.5,
                        "risk_level": "high",
                        "veto": True,
                        "veto_reasons": [
                            "缺少ISO9001资质",
                            "投标报价超出最高限价",
                            "工期未响应实质性条款",
                            "授权委托书未签字",
                            "保证金金额不足",
                            "第6条应被截断",
                        ],
                        "coverage": {
                            "assessed": 4,
                            "total": 5,
                            "assessed_dimensions": ["veto", "qualification", "scoring", "format"],
                            "missing_dimensions": ["consistency"],
                            "missing_types": ["consistency"],
                        },
                    },
                    created_at=now - timedelta(minutes=5),
                )
            )
            db.add(
                Chapter(
                    project_id=p1,
                    title="技术方案",
                    content="详细技术实施方案大文本内容不应在管理中心详情接口返回",
                    status="generated",
                    word_count=1200,
                    sort_order=1,
                )
            )
            db.add(
                ModelPrice(
                    provider_id="deepseek",
                    model="deepseek-chat",
                    input_price_per_mtok=2.0,
                    output_price_per_mtok=8.0,
                    currency="CNY",
                )
            )
            db.add(
                UsageLog(
                    user_id=u1_id,
                    user_name="张三",
                    project_id=p1,
                    project_name="轨道交通标书",
                    scene="generate",
                    capability="llm",
                    provider_id="deepseek",
                    provider_name="DeepSeek",
                    model="deepseek-chat",
                    prompt_tokens=500_000,
                    completion_tokens=250_000,
                    total_tokens=750_000,
                    latency_ms=420,
                )
            )
            await db.commit()

        # 列表聚合、招标摘要、风险状态与费用
        list_resp = await self.client.get(
            "/api/admin/projects",
            params={"sort": "tokens", "order": "desc"},
            headers=admin_headers,
        )
        self.assertEqual(list_resp.status_code, 200, list_resp.text)
        ldata = list_resp.json()
        self.assertEqual(ldata["total"], 2)
        self.assertEqual(ldata["summary"]["high_risk_count"], 1)
        self.assertEqual(ldata["summary"]["projects_in_progress"], 2)
        self.assertAlmostEqual(ldata["summary"]["cost_total"], 3.0, places=4)

        item = ldata["items"][0]
        self.assertEqual(item["id"], p1)
        self.assertEqual(item["words_total"], 1200)
        self.assertEqual(item["tokens_total"], 750_000)
        self.assertAlmostEqual(item["cost"], 3.0, places=4)
        self.assertEqual(item["tender"]["procurement_unit"], "市轨道交通集团")
        self.assertEqual(item["tender"]["project_code"], "GD-2026-001")
        self.assertEqual(item["tender"]["budget_display"], "1200万元")
        self.assertEqual(item["tender"]["bid_deadline_date"], deadline_3d.isoformat())
        self.assertEqual(item["tender"]["days_left"], 3)
        self.assertEqual(item["check"]["risk_level"], "high")
        self.assertEqual(item["check"]["composite_score"], 82.5)
        self.assertTrue(item["check"]["veto"])
        self.assertEqual(item["check"]["veto_count"], 6)

        # risk_level 筛选（high / none / 无效值）
        high_only = (
            await self.client.get("/api/admin/projects", params={"risk_level": "high"}, headers=admin_headers)
        ).json()
        self.assertEqual([x["id"] for x in high_only["items"]], [p1])

        none_only = (
            await self.client.get("/api/admin/projects", params={"risk_level": "none"}, headers=admin_headers)
        ).json()
        self.assertEqual([x["id"] for x in none_only["items"]], [p2])

        bad_risk = await self.client.get(
            "/api/admin/projects", params={"risk_level": "critical"}, headers=admin_headers
        )
        self.assertEqual(bad_risk.status_code, 400)

        # 详情接口：完整 tender（overview 截断 <= 300）、latest_check（veto_reasons <= 5）、无 content / 无 disk_bytes
        det_resp = await self.client.get(f"/api/admin/projects/{p1}", headers=admin_headers)
        self.assertEqual(det_resp.status_code, 200, det_resp.text)
        det = det_resp.json()
        self.assertNotIn("disk_bytes", det)
        self.assertEqual(det["tender"]["procurement_method"], "公开招标")
        self.assertLessEqual(len(det["tender"]["project_overview"]), 300)
        self.assertEqual(len(det["latest_check"]["veto_reasons"]), 5)
        self.assertEqual(det["latest_check"]["coverage"]["assessed"], 4)
        self.assertEqual(det["latest_check"]["coverage"]["total"], 5)
        self.assertEqual(len(det["chapters"]), 1)
        self.assertNotIn("content", det["chapters"][0])
        self.assertAlmostEqual(det["cost"], 3.0, places=4)
        self.assertEqual(det["unpriced_tokens"], 0)
        self.assertAlmostEqual(det["usage_by_scene"][0]["cost"], 3.0, places=4)

        # 归档 & 恢复
        arch_resp = await self.client.post(f"/api/admin/projects/{p1}/archive", headers=admin_headers)
        self.assertEqual(arch_resp.status_code, 200)
        self.assertEqual(arch_resp.json()["status"], ProjectStatus.ARCHIVED.value)

        rest_resp = await self.client.post(f"/api/admin/projects/{p1}/restore", headers=admin_headers)
        self.assertEqual(rest_resp.status_code, 200)
        self.assertEqual(rest_resp.json()["status"], ProjectStatus.GENERATING.value)

        bad_rest = await self.client.post(f"/api/admin/projects/{p1}/restore", headers=admin_headers)
        self.assertEqual(bad_rest.status_code, 400)

        # 单项目变更负责人
        tr_resp = await self.client.post(
            f"/api/admin/projects/{p1}/transfer",
            json={"new_owner_id": u2_id, "reason": "项目交接"},
            headers=admin_headers,
        )
        self.assertEqual(tr_resp.status_code, 200, tr_resp.text)
        self.assertEqual(tr_resp.json()["to_user"]["id"], u2_id)

        # 二次名称确认安全删除
        bad_del = await self.client.delete(
            f"/api/admin/projects/{p1}",
            params={"confirm_name": "错误名称"},
            headers=admin_headers,
        )
        self.assertEqual(bad_del.status_code, 400)

        ok_del = await self.client.delete(
            f"/api/admin/projects/{p1}",
            params={"confirm_name": "轨道交通标书"},
            headers=admin_headers,
        )
        self.assertEqual(ok_del.status_code, 200, ok_del.text)
        self.assertEqual(ok_del.json()["freed_bytes"], 2048)
        self.assertFalse(p1_dir.exists())

    async def test_usage_summary_pricing_cost_and_csv_export(self) -> None:
        admin_token, admin_user = await self._login("admin@company.com", "AdminStrong#2026")
        admin_headers = {"Authorization": f"Bearer {admin_token}"}
        u1_id, _ = await self._create_user_with_role(
            admin_token,
            email="dev@company.com",
            name="=赵六",  # 测试 CSV 公式注入转义
            password="DevStrong#2026",
            role_name="member",
        )

        async with async_session()() as db:
            now = datetime.now()
            db.add_all(
                [
                    UsageLog(
                        created_at=now,
                        user_id=u1_id,
                        user_name="=赵六",
                        project_id="proj-a",
                        project_name="项目A",
                        scene="interpret",
                        capability="llm",
                        provider_id="deepseek",
                        provider_name="DeepSeek",
                        model="deepseek-chat",
                        prompt_tokens=400_000,
                        completion_tokens=600_000,
                        total_tokens=1_000_000,
                        latency_ms=300,
                        is_stream=True,
                        estimated=False,
                    ),
                    UsageLog(
                        created_at=now,
                        user_id=u1_id,
                        user_name="=赵六",
                        project_id="proj-a",
                        project_name="项目A",
                        scene="knowledge",
                        capability="embedding",
                        provider_id="openai",
                        provider_name="OpenAI",
                        model="text-embedding-3-small",
                        prompt_tokens=0,
                        completion_tokens=0,
                        total_tokens=500_000,
                        input_texts=10,
                        latency_ms=120,
                    ),
                    UsageLog(
                        created_at=now,
                        user_id=admin_user["id"],
                        user_name=admin_user["name"],
                        project_id="proj-b",
                        project_name="项目B",
                        scene="ai_image",
                        capability="image",
                        provider_id="volcengine",
                        provider_name="火山方舟",
                        model="seedream",
                        images_count=2,
                        image_size="1792x1024",
                        latency_ms=2500,
                    ),
                ]
            )
            await db.commit()

        # 1) 未配置任何单价前：所有维度 cost=None，unpriced_tokens=1_500_000
        for gb in ("user", "project", "scene", "provider", "model", "capability", "day"):
            r = await self.client.get(
                "/api/admin/usage/summary",
                params={"group_by": gb},
                headers=admin_headers,
            )
            self.assertEqual(r.status_code, 200, f"group_by={gb}: {r.text}")
            body = r.json()
            self.assertEqual(body["group_by"], gb)
            self.assertEqual(body["totals"]["total_tokens"], 1_500_000)
            self.assertEqual(body["totals"]["images"], 2)
            self.assertIsNone(body["totals"]["cost"])
            self.assertEqual(body["totals"]["unpriced_tokens"], 1_500_000)
            self.assertEqual(body["totals"]["projects_with_usage"], 2)
            self.assertEqual(body["totals"]["avg_tokens_per_project"], 750_000)
            self.assertIsNone(body["totals"]["avg_cost_per_project"])
            self.assertIn("legacy_global_overview", body)

        # GET /pricing 自动发现 usage_logs 中的全部 3 个模型
        p_init = await self.client.get("/api/admin/usage/pricing", headers=admin_headers)
        self.assertEqual(p_init.status_code, 200, p_init.text)
        self.assertEqual(p_init.json()["currency"], "CNY")
        self.assertEqual(len(p_init.json()["items"]), 3)
        for pitem in p_init.json()["items"]:
            self.assertIsNone(pitem["input_price_per_mtok"])
            self.assertIsNone(pitem["output_price_per_mtok"])
            self.assertIsNone(pitem["image_price"])

        # 2) 非法单价校验（负数 / 超过 1_000_000 / 空模型名 -> 422）
        for bad_item in (
            {"provider_id": "deepseek", "model": "deepseek-chat", "input_price_per_mtok": -1.0},
            {"provider_id": "deepseek", "model": "deepseek-chat", "output_price_per_mtok": 1_000_001.0},
            {"provider_id": "volcengine", "model": "seedream", "image_price": -0.1},
            {"provider_id": "deepseek", "model": "   ", "input_price_per_mtok": 1.0},
        ):
            bad_p = await self.client.put(
                "/api/admin/usage/pricing",
                json={"items": [bad_item]},
                headers=admin_headers,
            )
            self.assertEqual(bad_p.status_code, 422, f"item={bad_item}: {bad_p.text}")

        # 3) 配置 llm 与 image 单价，留 embedding 未定价 -> 校验部分定价折算口径
        put_p = await self.client.put(
            "/api/admin/usage/pricing",
            json={
                "items": [
                    {
                        "provider_id": "deepseek",
                        "model": "deepseek-chat",
                        "input_price_per_mtok": 2.0,
                        "output_price_per_mtok": 8.0,
                    },
                    {
                        "provider_id": "volcengine",
                        "model": "seedream",
                        "image_price": 0.25,
                    },
                ]
            },
            headers=admin_headers,
        )
        self.assertEqual(put_p.status_code, 200, put_p.text)
        self.assertEqual(put_p.json()["currency"], "CNY")
        self.assertEqual(put_p.json()["updated"], 2)

        # 400k * 2/1M + 600k * 8/1M = 0.8 + 4.8 = 5.6；2 * 0.25 = 0.5 => total = 6.1
        sum_priced = (
            await self.client.get(
                "/api/admin/usage/summary",
                params={"group_by": "project"},
                headers=admin_headers,
            )
        ).json()
        self.assertAlmostEqual(sum_priced["totals"]["cost"], 6.1, places=4)
        self.assertAlmostEqual(sum_priced["totals"]["cost_total"], 6.1, places=4)
        self.assertEqual(sum_priced["totals"]["priced_tokens"], 1_000_000)
        self.assertEqual(sum_priced["totals"]["unpriced_tokens"], 500_000)
        self.assertAlmostEqual(sum_priced["totals"]["avg_cost_per_project"], 3.05, places=4)

        # 再给 embedding 配单价（prompt_tokens=0 时回退 total_tokens=500k -> 500k * 1/1M = 0.5）
        await self.client.put(
            "/api/admin/usage/pricing",
            json={
                "items": [
                    {
                        "provider_id": "openai",
                        "model": "text-embedding-3-small",
                        "input_price_per_mtok": 1.0,
                    }
                ]
            },
            headers=admin_headers,
        )
        sum_all_priced = (
            await self.client.get("/api/admin/usage/summary", params={"group_by": "model"}, headers=admin_headers)
        ).json()
        self.assertAlmostEqual(sum_all_priced["totals"]["cost"], 6.6, places=4)
        self.assertEqual(sum_all_priced["totals"]["unpriced_tokens"], 0)

        # 明细流水带单行 cost
        logs_resp = await self.client.get(
            "/api/admin/usage/logs",
            params={"capability": "llm", "user_id": u1_id},
            headers=admin_headers,
        )
        self.assertEqual(logs_resp.status_code, 200)
        self.assertEqual(logs_resp.json()["total"], 1)
        self.assertAlmostEqual(logs_resp.json()["items"][0]["cost"], 5.6, places=4)

        # CSV 导出（UTF-8 BOM + 公式字符防护 + 参考费用列）
        csv_resp = await self.client.get("/api/admin/usage/export.csv", headers=admin_headers)
        self.assertEqual(csv_resp.status_code, 200)
        csv_text = csv_resp.content.decode("utf-8")
        self.assertTrue(csv_text.startswith("\ufeff"))
        self.assertIn("参考费用(元)", csv_text)
        self.assertIn("'=赵六", csv_text)
        self.assertIn("5.6000", csv_text)

        csv_sum_resp = await self.client.get(
            "/api/admin/usage/export.csv",
            params={"group_by": "user"},
            headers=admin_headers,
        )
        self.assertEqual(csv_sum_resp.status_code, 200)
        csv_sum_text = csv_sum_resp.content.decode("utf-8")
        self.assertTrue(csv_sum_text.startswith("\ufeff"))
        self.assertIn("参考费用(元)", csv_sum_text)

        # 审计日志记录了 usage.pricing.update（category=llm_config）
        pricing_audit = await self.client.get(
            "/api/admin/audit-logs",
            params={"category": "llm_config", "action": "usage.pricing.update"},
            headers=admin_headers,
        )
        self.assertEqual(pricing_audit.status_code, 200)
        self.assertGreaterEqual(pricing_audit.json()["total"], 2)

        # 用 null 清空所有单价 -> cost 恢复为 None
        await self.client.put(
            "/api/admin/usage/pricing",
            json={
                "items": [
                    {
                        "provider_id": "deepseek",
                        "model": "deepseek-chat",
                        "input_price_per_mtok": None,
                        "output_price_per_mtok": None,
                        "image_price": None,
                    },
                    {
                        "provider_id": "openai",
                        "model": "text-embedding-3-small",
                        "input_price_per_mtok": None,
                        "output_price_per_mtok": None,
                        "image_price": None,
                    },
                    {
                        "provider_id": "volcengine",
                        "model": "seedream",
                        "input_price_per_mtok": None,
                        "output_price_per_mtok": None,
                        "image_price": None,
                    },
                ]
            },
            headers=admin_headers,
        )
        sum_cleared = (await self.client.get("/api/admin/usage/summary", headers=admin_headers)).json()
        self.assertIsNone(sum_cleared["totals"]["cost"])
        self.assertEqual(sum_cleared["totals"]["unpriced_tokens"], 1_500_000)

        # 超大分页参数 -> 422
        for paged_path in (
            "/api/admin/usage/logs",
            "/api/admin/audit-logs",
            "/api/admin/projects",
            "/api/admin/members",
        ):
            bad_page = await self.client.get(
                paged_path,
                params={"page": 999999999999999},
                headers=admin_headers,
            )
            self.assertEqual(bad_page.status_code, 422, f"{paged_path}: {bad_page.text}")

    async def test_overview_v2_deadlines_members_sessions_and_audits(self) -> None:
        admin_token, admin_user = await self._login(
            "admin@company.com",
            "AdminStrong#2026",
            ua="Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) Electron/28.0 Chrome/120.0",
        )
        admin_headers = {"Authorization": f"Bearer {admin_token}"}
        admin_token_2, _ = await self._login("admin@company.com", "AdminStrong#2026")
        admin_headers_2 = {"Authorization": f"Bearer {admin_token_2}"}

        u_id, u_token = await self._create_user_with_role(
            admin_token,
            email="member@company.com",
            name="王五",
            password="MemberStrong#2026",
            role_name="member",
        )
        u_headers = {"Authorization": f"Bearer {u_token}"}

        today = date.today()
        d_in_2d = today + timedelta(days=2)
        d_in_15d = today + timedelta(days=15)
        d_overdue = today - timedelta(days=2)

        async with async_session()() as db:
            p_due = Project(user_id=u_id, name="近期截标项目", status=ProjectStatus.GENERATING.value)
            p_done = Project(user_id=u_id, name="已完结项目", status=ProjectStatus.COMPLETED.value)
            p_arch = Project(user_id=u_id, name="已归档项目", status=ProjectStatus.ARCHIVED.value)
            p_far = Project(user_id=u_id, name="远期项目", status=ProjectStatus.INTERPRETING.value)
            p_past = Project(user_id=u_id, name="已过截标期项目", status=ProjectStatus.INTERPRETING.value)
            db.add_all([p_due, p_done, p_arch, p_far, p_past])
            await db.flush()

            db.add_all(
                [
                    Analysis(
                        project_id=p_due.id,
                        dimensions={
                            "project_info": {
                                "procurement_unit": "市大数据中心",
                                "budget_amount": "500万元",
                            },
                            "timeline": {
                                "bid_deadline": f"{d_in_2d.year}年{d_in_2d.month}月{d_in_2d.day}日 10:00",
                            },
                        },
                    ),
                    Analysis(
                        project_id=p_done.id,
                        dimensions={"timeline": {"bid_deadline": d_in_2d.isoformat()}},
                    ),
                    Analysis(
                        project_id=p_arch.id,
                        dimensions={"timeline": {"bid_deadline": d_in_2d.isoformat()}},
                    ),
                    Analysis(
                        project_id=p_far.id,
                        dimensions={"timeline": {"bid_deadline": d_in_15d.isoformat()}},
                    ),
                    Analysis(
                        project_id=p_past.id,
                        dimensions={"timeline": {"bid_deadline": d_overdue.isoformat()}},
                    ),
                    ModelPrice(
                        provider_id="deepseek",
                        model="deepseek-chat",
                        input_price_per_mtok=2.0,
                        output_price_per_mtok=6.0,
                        currency="CNY",
                    ),
                    UsageLog(
                        created_at=datetime.now(),
                        user_id=u_id,
                        user_name="王五",
                        project_id=p_due.id,
                        project_name="近期截标项目",
                        scene="generate",
                        capability="llm",
                        provider_id="deepseek",
                        provider_name="DeepSeek",
                        model="deepseek-chat",
                        prompt_tokens=500_000,
                        completion_tokens=500_000,
                        total_tokens=1_000_000,
                    ),
                ]
            )
            await db.commit()
            due_pid = str(p_due.id)

        # 1) 总览接口 v2：无 alerts/top_models，含参考费用与 7 天内截标提醒
        ov_resp = await self.client.get("/api/admin/overview", params={"range": "7d"}, headers=admin_headers)
        self.assertEqual(ov_resp.status_code, 200, ov_resp.text)
        ov = ov_resp.json()
        self.assertNotIn("alerts", ov)
        self.assertNotIn("top_models", ov)
        self.assertEqual(len(ov["trend"]["points"]), 7)
        self.assertEqual(ov["kpi"]["projects_total"], 5)
        self.assertEqual(ov["kpi"]["projects_in_progress"], 3)
        self.assertEqual(ov["kpi"]["projects_completed"], 1)
        self.assertAlmostEqual(ov["kpi"]["cost_total"], 4.0, places=4)
        self.assertEqual(ov["kpi"]["unpriced_tokens"], 0)

        # 仅命中未完结、未归档且 days_left in [0, 7] 的项目
        self.assertEqual([x["project_id"] for x in ov["upcoming_deadlines"]], [due_pid])
        self.assertEqual(ov["upcoming_deadlines"][0]["days_left"], 2)
        self.assertEqual(ov["upcoming_deadlines"][0]["owner_name"], "王五")
        self.assertEqual(ov["upcoming_deadlines"][0]["procurement_unit"], "市大数据中心")

        # 2) 成员画像列表 & 详情：无 quota 字段，带 cost，且支持双角色筛选（含旧名兼容归一化）
        m_resp = await self.client.get("/api/admin/members", headers=admin_headers)
        self.assertEqual(m_resp.status_code, 200, m_resp.text)
        target_m = next(x for x in m_resp.json()["items"] if x["user_id"] == u_id)
        self.assertEqual(target_m["role"], "member")
        self.assertIn("password", target_m["auth_providers"])
        self.assertAlmostEqual(target_m["cost"], 4.0, places=4)
        for removed_key in ("quota_status", "quota_month_ratio", "quota_max_ratio"):
            self.assertNotIn(removed_key, target_m)

        m_only = (await self.client.get("/api/admin/members", params={"role": "member"}, headers=admin_headers)).json()
        self.assertEqual([x["user_id"] for x in m_only["items"]], [u_id])
        m_legacy_alias = (await self.client.get("/api/admin/members", params={"role": "writer"}, headers=admin_headers)).json()
        self.assertEqual([x["user_id"] for x in m_legacy_alias["items"]], [u_id])
        a_only = (await self.client.get("/api/admin/members", params={"role": "admin"}, headers=admin_headers)).json()
        self.assertEqual([x["user_id"] for x in a_only["items"]], [admin_user["id"]])

        md_resp = await self.client.get(f"/api/admin/members/{u_id}", headers=admin_headers)
        self.assertEqual(md_resp.status_code, 200, md_resp.text)
        md = md_resp.json()
        self.assertNotIn("quota", md)
        self.assertAlmostEqual(md["member"]["cost"], 4.0, places=4)
        self.assertAlmostEqual(md["usage_by_scene"][0]["cost"], 4.0, places=4)

        # 3) 在线会话监控 & 踢出 & 保留当前会话吊销其他会话
        s_resp = await self.client.get("/api/admin/sessions", headers=admin_headers)
        self.assertEqual(s_resp.status_code, 200, s_resp.text)
        sessions = s_resp.json()["items"]
        current_sess = next(s for s in sessions if s["is_current"])
        self.assertIn("Electron", current_sess["device"])
        self.assertIn("macOS", current_sess["device"])
        self.assertNotEqual(current_sess["session_id"], admin_token)

        self_kick = await self.client.delete(
            f"/api/admin/sessions/{current_sess['session_id']}",
            headers=admin_headers,
        )
        self.assertEqual(self_kick.status_code, 400)

        u_sess = next(s for s in sessions if s["user_id"] == u_id)
        kick_u = await self.client.delete(
            f"/api/admin/sessions/{u_sess['session_id']}",
            headers=admin_headers,
        )
        self.assertEqual(kick_u.status_code, 200)
        self.assertEqual((await self.client.get("/api/auth/me", headers=u_headers)).status_code, 401)

        rev_self = await self.client.post(
            f"/api/admin/users/{admin_user['id']}/revoke-sessions",
            headers=admin_headers,
        )
        self.assertEqual(rev_self.status_code, 200, rev_self.text)
        self.assertTrue(rev_self.json()["kept_current"])
        self.assertGreaterEqual(rev_self.json()["revoked_count"], 1)
        self.assertEqual((await self.client.get("/api/auth/me", headers=admin_headers)).status_code, 200)
        self.assertEqual((await self.client.get("/api/auth/me", headers=admin_headers_2)).status_code, 401)

        # 4) 审计 meta 字典已清理 quota / resources.orphans.cleanup / project.batch_transfer，含 usage.pricing.update
        meta_resp = await self.client.get("/api/admin/audit-logs/meta", headers=admin_headers)
        self.assertEqual(meta_resp.status_code, 200, meta_resp.text)
        meta = meta_resp.json()
        cat_codes = {c["code"] for c in meta["categories"]}
        act_codes = {a["code"] for a in meta["actions"]}
        self.assertNotIn("quota", cat_codes)
        self.assertNotIn("quota.update", act_codes)
        self.assertNotIn("resources.orphans.cleanup", act_codes)
        self.assertNotIn("project.batch_transfer", act_codes)
        self.assertIn("usage.pricing.update", act_codes)

        # 5) 业务路由审计埋点（登录失败脱敏、DELETE /api/llm/usage）
        fail_login = await self.client.post(
            "/api/auth/login",
            json={"email": "admin@company.com", "password": "WrongPassword!"},
        )
        self.assertEqual(fail_login.status_code, 401)

        reset_usage = await self.client.delete("/api/llm/usage", headers=admin_headers)
        self.assertEqual(reset_usage.status_code, 200)

        audit_reset = await self.client.get(
            "/api/admin/audit-logs",
            params={"action": "llm.usage.reset"},
            headers=admin_headers,
        )
        self.assertEqual(audit_reset.status_code, 200)
        self.assertGreaterEqual(audit_reset.json()["total"], 1)

        audit_fail = await self.client.get(
            "/api/admin/audit-logs",
            params={"action": "auth.login.failure"},
            headers=admin_headers,
        )
        self.assertEqual(audit_fail.status_code, 200)
        self.assertGreaterEqual(audit_fail.json()["total"], 1)
        self.assertIn("***", audit_fail.json()["items"][0]["detail"]["email"])

    async def test_standalone_no_auth_mode_allows_admin_console_v2(self) -> None:
        os.environ["BMP_AUTH_ENABLED"] = "false"
        reset_settings()

        for path in (
            "/api/admin/overview",
            "/api/admin/projects",
            "/api/admin/usage/summary",
            "/api/admin/usage/logs",
            "/api/admin/usage/pricing",
            "/api/admin/members",
            "/api/admin/sessions",
            "/api/admin/audit-logs",
            "/api/admin/audit-logs/meta",
        ):
            r = await self.client.get(path)
            self.assertEqual(r.status_code, 200, f"no-auth GET {path} failed: {r.status_code} {r.text}")

        sess_resp = await self.client.get("/api/admin/sessions")
        self.assertFalse(sess_resp.json()["auth_required"])

    async def test_projects_last_activity_sorting_and_updated_at(self) -> None:
        """验证跨设备接续：子表（章节/大纲/解读/文档）更新反映到 updated_at 并使项目自动排在首位。"""
        admin_token, admin_user = await self._login("admin@company.com", "AdminStrong#2026")
        headers = {"Authorization": f"Bearer {admin_token}"}

        base_ts = datetime(2026, 5, 1, 9, 0, 0)
        t_old = base_ts
        t_new = base_ts + timedelta(hours=1)
        t_ch = base_ts + timedelta(hours=2)
        t_out = base_ts + timedelta(hours=3)
        t_ana = base_ts + timedelta(hours=4)
        t_doc = base_ts + timedelta(hours=5)

        async with async_session()() as db:
            p_old = Project(
                user_id=admin_user["id"],
                name="早建但在编项目",
                status=ProjectStatus.CREATED.value,
                created_at=t_old,
                updated_at=t_old,
            )
            p_new = Project(
                user_id=admin_user["id"],
                name="新立项项目",
                status=ProjectStatus.CREATED.value,
                created_at=t_new,
                updated_at=t_new,
            )
            db.add_all([p_old, p_new])
            await db.commit()
            pid_old = str(p_old.id)
            pid_new = str(p_new.id)

        # 1) 无子表改动时：顺序与 created_at desc 完全一致，且返回 updated_at
        r0 = await self.client.get("/api/projects/", headers=headers)
        self.assertEqual(r0.status_code, 200, r0.text)
        list0 = r0.json()["projects"]
        self.assertEqual([p["id"] for p in list0], [pid_new, pid_old])
        self.assertEqual(list0[0]["updated_at"], t_new.isoformat())
        self.assertEqual(list0[1]["updated_at"], t_old.isoformat())

        # 2) 在 PC 端修改 p_old 的章节（Project.updated_at 不变）-> p_old updated_at 更新且自动排在首位
        async with async_session()() as db:
            db.add(
                Chapter(
                    project_id=pid_old,
                    title="第一章 实施路线",
                    content="手机接续正文",
                    status="generated",
                    word_count=6,
                    created_at=t_old,
                    updated_at=t_ch,
                )
            )
            await db.commit()

        r1 = await self.client.get("/api/projects/", headers=headers)
        self.assertEqual(r1.status_code, 200, r1.text)
        list1 = r1.json()["projects"]
        self.assertEqual([p["id"] for p in list1], [pid_old, pid_new])
        self.assertEqual(list1[0]["updated_at"], t_ch.isoformat())

        # 单项目详情接口同步返回聚合后的 updated_at
        det_old = await self.client.get(f"/api/projects/{pid_old}", headers=headers)
        self.assertEqual(det_old.status_code, 200, det_old.text)
        self.assertEqual(det_old.json()["updated_at"], t_ch.isoformat())

        # 3) 修改 p_new 的大纲 -> p_new 跃居首位
        async with async_session()() as db:
            db.add(
                Outline(
                    project_id=pid_new,
                    tree={"chapters": [{"title": "第一章"}]},
                    created_at=t_new,
                    updated_at=t_out,
                )
            )
            await db.commit()

        r2 = (await self.client.get("/api/projects/", headers=headers)).json()["projects"]
        self.assertEqual([p["id"] for p in r2], [pid_new, pid_old])
        self.assertEqual(r2[0]["updated_at"], t_out.isoformat())

        # 4) 更新 p_old 的招标解读 -> p_old 再次跃居首位
        async with async_session()() as db:
            db.add(
                Analysis(
                    project_id=pid_old,
                    dimensions={"project_info": {"project_name": "早建但在编项目"}},
                    created_at=t_old,
                    updated_at=t_ana,
                )
            )
            await db.commit()

        r3 = (await self.client.get("/api/projects/", headers=headers)).json()["projects"]
        self.assertEqual([p["id"] for p in r3], [pid_old, pid_new])
        self.assertEqual(r3[0]["updated_at"], t_ana.isoformat())

        # 5) p_new 上传文档 -> p_new 跃居首位
        async with async_session()() as db:
            db.add(
                Document(
                    project_id=pid_new,
                    type=DocumentType.TENDER.value,
                    file_path="/tmp/dummy.pdf",
                    original_name="dummy.pdf",
                    file_size=128,
                    created_at=t_doc,
                )
            )
            await db.commit()

        r4 = (await self.client.get("/api/projects/", headers=headers)).json()["projects"]
        self.assertEqual([p["id"] for p in r4], [pid_new, pid_old])
        self.assertEqual(r4[0]["updated_at"], t_doc.isoformat())


if __name__ == "__main__":
    unittest.main()
