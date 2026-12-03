from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch
from urllib.parse import parse_qs, urlparse

import httpx
from sqlalchemy import select

from core.settings import reset_settings
from services.database import async_session, close_db, init_db
from services.main import app
from services.models import RBACRole, User, UserSession
from services.routers import auth as auth_router
from services.routers.rbac import seed_rbac_defaults


class FeishuAuthAndSecurityTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self._orig_env = os.environ.copy()
        self._tmp_dir = tempfile.TemporaryDirectory()
        self._db_path = Path(self._tmp_dir.name) / "test_auth.db"

        os.environ["BMP_DEBUG"] = "false"
        os.environ["BMP_DB_TYPE"] = "sqlite"
        os.environ["BMP_SQLITE_PATH"] = str(self._db_path)
        os.environ["BMP_AUTH_ENABLED"] = "true"
        os.environ["BMP_ADMIN_EMAIL"] = "admin@company.com"
        os.environ["BMP_ADMIN_PASSWORD"] = "AdminStrong#2026"
        os.environ["BMP_ADMIN_NAME"] = "系统管理员"
        os.environ["BMP_SESSION_TTL_SECONDS"] = "3600"
        os.environ["BMP_PASSWORD_LOGIN_ENABLED"] = "true"
        os.environ["BMP_FEISHU_ENABLED"] = "true"
        os.environ["BMP_FEISHU_APP_ID"] = "cli_test_app_id"
        os.environ["BMP_FEISHU_APP_SECRET"] = "sec_test_app_secret"
        os.environ["BMP_FEISHU_REDIRECT_URI"] = "https://bid.company.com/api/auth/feishu/callback"
        os.environ["BMP_FEISHU_ALLOWED_TENANT_KEY"] = "tenant_corp_001"
        os.environ["BMP_FEISHU_AUTO_PROVISION"] = "true"
        os.environ["BMP_FEISHU_AUTO_LINK_EMAIL"] = "false"
        os.environ["BMP_FEISHU_DEFAULT_ROLE"] = "member"
        os.environ["BMP_DISABLE_NEWS_SCHEDULER"] = "1"

        await close_db()
        reset_settings()
        auth_router.reset_login_rate_limits()
        await init_db()
        async with async_session()() as db:
            await seed_rbac_defaults(db)

        transport = httpx.ASGITransport(app=app)
        self.client = httpx.AsyncClient(transport=transport, base_url="https://bid.company.com")

    async def asyncTearDown(self) -> None:
        await self.client.aclose()
        await close_db()
        os.environ.clear()
        os.environ.update(self._orig_env)
        reset_settings()
        auth_router.reset_login_rate_limits()
        self._tmp_dir.cleanup()

    async def _login_admin(self) -> str:
        resp = await self.client.post(
            "/api/auth/login",
            json={"email": "admin@company.com", "password": "AdminStrong#2026"},
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        return resp.json()["token"]

    async def _feishu_web_login(self, feishu_user: dict) -> tuple[httpx.Response, str | None, str | None]:
        start_resp = await self.client.post("/api/auth/feishu/start", json={"client_type": "web"})
        self.assertEqual(start_resp.status_code, 200, start_resp.text)
        start_data = start_resp.json()
        auth_url = urlparse(start_data["authorize_url"])
        qs = parse_qs(auth_url.query)
        self.assertEqual(qs["client_id"], ["cli_test_app_id"])
        self.assertEqual(qs["code_challenge_method"], ["S256"])
        self.assertTrue(qs["code_challenge"][0])

        with patch.object(
            auth_router,
            "_exchange_feishu_code_and_fetch_user",
            new=AsyncMock(return_value=feishu_user),
        ):
            cb_resp = await self.client.get(
                "/api/auth/feishu/callback",
                params={"code": "fake_code_123", "state": start_data["state"]},
                follow_redirects=False,
            )

        location = cb_resp.headers.get("location", "")
        fragment = urlparse(location).fragment
        frag_qs = parse_qs(fragment.split("?", 1)[1]) if "?" in fragment else {}
        ticket = frag_qs.get("feishu_ticket", [None])[0]
        err = frag_qs.get("feishu_error", [None])[0]
        return cb_resp, ticket, err

    async def test_providers_and_security_headers(self) -> None:
        resp = await self.client.get("/api/auth/providers")
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertTrue(data["auth_required"])
        self.assertTrue(data["feishu_enabled"])
        self.assertTrue(data["password_enabled"])
        self.assertEqual(resp.headers.get("x-content-type-options"), "nosniff")
        self.assertEqual(resp.headers.get("x-frame-options"), "DENY")
        self.assertEqual(resp.headers.get("cache-control"), "no-store")

        # 仅当飞书有效启用时才允许关闭密码登录
        os.environ["BMP_PASSWORD_LOGIN_ENABLED"] = "false"
        reset_settings()
        resp2 = await self.client.get("/api/auth/providers")
        self.assertFalse(resp2.json()["password_enabled"])
        denied = await self.client.post(
            "/api/auth/login",
            json={"email": "admin@company.com", "password": "AdminStrong#2026"},
        )
        self.assertEqual(denied.status_code, 403)

        # 若同时关闭飞书，密码登录必须自动兜底开启，防管理员锁死
        os.environ["BMP_FEISHU_ENABLED"] = "false"
        reset_settings()
        resp3 = await self.client.get("/api/auth/providers")
        self.assertTrue(resp3.json()["password_enabled"])

    async def test_feishu_web_flow_replay_protection_and_permissions(self) -> None:
        # 即使误配 BMP_FEISHU_DEFAULT_ROLE=admin，自动建号也必须回退 member；旧角色名 writer 也应归一化为 member
        os.environ["BMP_FEISHU_DEFAULT_ROLE"] = "writer"
        reset_settings()
        self.assertEqual(auth_router._resolve_feishu_default_role_name(), "member")

        os.environ["BMP_FEISHU_DEFAULT_ROLE"] = "admin"
        reset_settings()
        self.assertEqual(auth_router._resolve_feishu_default_role_name(), "member")

        feishu_user = {
            "open_id": "ou_worker_001",
            "union_id": "on_worker_001",
            "tenant_key": "tenant_corp_001",
            "name": "张飞书",
            "avatar_url": "https://s1-imfile.feishucdn.com/avatar.png",
        }
        cb_resp, ticket, err = await self._feishu_web_login(feishu_user)
        self.assertEqual(cb_resp.status_code, 302)
        self.assertIsNone(err)
        self.assertIsNotNone(ticket)
        self.assertTrue(cb_resp.headers["location"].startswith("https://bid.company.com/#/login?"))

        # 用一次性 ticket 换正式 token
        ex_resp = await self.client.post("/api/auth/feishu/exchange", json={"ticket": ticket})
        self.assertEqual(ex_resp.status_code, 200, ex_resp.text)
        ex_data = ex_resp.json()
        token = ex_data["token"]
        user = ex_data["user"]
        self.assertEqual(user["name"], "张飞书")
        self.assertEqual(user["role"], "member")
        self.assertFalse(user["has_password"])
        self.assertEqual(user["auth_providers"], ["feishu"])
        self.assertEqual(
            set(user["permissions"]),
            {"project.create", "project.update", "knowledge.search", "company.read"},
        )
        self.assertNotIn("project.delete", user["permissions"])
        self.assertNotIn("news.manage", user["permissions"])
        self.assertNotIn("settings.llm", user["permissions"])
        self.assertNotIn("settings.rbac", user["permissions"])

        # 验证数据库不存明文 token，仅存 SHA-256 哈希
        async with async_session()() as db:
            sessions = (await db.execute(select(UserSession))).scalars().all()
            self.assertEqual(len(sessions), 1)
            self.assertNotEqual(sessions[0].token_hash, token)
            self.assertEqual(sessions[0].token_hash, auth_router.hash_secret_token(token))

        # 同一 ticket 二次重放必须被拒绝
        replay = await self.client.post("/api/auth/feishu/exchange", json={"ticket": ticket})
        self.assertEqual(replay.status_code, 401)

        headers = {"Authorization": f"Bearer {token}"}

        # 无密码飞书用户调用修改密码应返回 400 而非 500
        cp_resp = await self.client.put(
            "/api/auth/change-password",
            json={"old_password": "old", "new_password": "NewPassword#123"},
            headers=headers,
        )
        self.assertEqual(cp_resp.status_code, 400)

        # 外网高危接口权限检查：普通 member 全部 403
        for method, path, body in (
            ("GET", "/api/llm/model-hub", None),
            ("GET", "/api/llm/usage", None),
            ("POST", "/api/llm/model-providers", {"name": "hack", "api_base": "http://127.0.0.1"}),
            ("PUT", "/api/llm/agent-models/interpret", {"model": "x"}),
            ("PUT", "/api/ai-image/config", {"provider": "volcengine", "api_key": "k"}),
            ("POST", "/api/knowledge/", {"name": "hack-kb"}),
            ("GET", "/api/rbac/users", None),
            ("GET", "/api/projects/?scope=all", None),
        ):
            r = await self.client.request(method, path, json=body, headers=headers)
            self.assertEqual(r.status_code, 403, f"{method} {path} expected 403, got {r.status_code}: {r.text}")

        # 常规业务（创建自己的项目）应允许，但不能删除自己的项目
        proj_resp = await self.client.post("/api/projects/?name=飞书测试项目", headers=headers)
        self.assertEqual(proj_resp.status_code, 200, proj_resp.text)
        pid = proj_resp.json()["project_id"]
        del_self_proj = await self.client.delete(f"/api/projects/{pid}", headers=headers)
        self.assertEqual(del_self_proj.status_code, 403)

    async def test_tenant_isolation_and_anti_account_takeover(self) -> None:
        # 1) 非白名单企业登录被拒绝
        _, ticket, err = await self._feishu_web_login({
            "open_id": "ou_outsider",
            "union_id": "on_outsider",
            "tenant_key": "tenant_evil_999",
            "name": "外部人员",
        })
        self.assertIsNone(ticket)
        self.assertIn("无权访问", err or "")

        # 2) 默认不开启自动邮箱关联时，绝不静默接管已有管理员账号
        _, ticket2, err2 = await self._feishu_web_login({
            "open_id": "ou_attacker",
            "union_id": "on_attacker",
            "tenant_key": "tenant_corp_001",
            "name": "同名邮箱者",
            "email": "admin@company.com",
        })
        self.assertIsNone(ticket2)
        self.assertIn("禁止自动接管", err2 or "")

    async def test_desktop_polling_flow(self) -> None:
        start_resp = await self.client.post("/api/auth/feishu/start", json={"client_type": "desktop"})
        self.assertEqual(start_resp.status_code, 200)
        start_data = start_resp.json()
        state = start_data["state"]
        poll_secret = start_data["poll_secret"]

        # 错误 poll_secret 被 401 拦截
        bad_poll = await self.client.post(
            "/api/auth/feishu/poll",
            json={"state": state, "poll_secret": "wrong_secret"},
        )
        self.assertEqual(bad_poll.status_code, 401)

        # 未回调前返回 pending
        pending = await self.client.post(
            "/api/auth/feishu/poll",
            json={"state": state, "poll_secret": poll_secret},
        )
        self.assertEqual(pending.json()["status"], "pending")

        # 模拟浏览器完成飞书回调
        with patch.object(
            auth_router,
            "_exchange_feishu_code_and_fetch_user",
            new=AsyncMock(return_value={
                "open_id": "ou_desktop_001",
                "union_id": "on_desktop_001",
                "tenant_key": "tenant_corp_001",
                "name": "桌面飞书用户",
            }),
        ):
            cb_resp = await self.client.get(
                "/api/auth/feishu/callback",
                params={"code": "desktop_code", "state": state},
            )
        self.assertEqual(cb_resp.status_code, 200)
        self.assertIn("default-src 'none'", cb_resp.headers.get("content-security-policy", ""))

        # 桌面端轮询拿到 token
        done = await self.client.post(
            "/api/auth/feishu/poll",
            json={"state": state, "poll_secret": poll_secret},
        )
        done_data = done.json()
        self.assertEqual(done_data["status"], "completed")
        self.assertTrue(done_data["token"])
        self.assertEqual(done_data["user"]["name"], "桌面飞书用户")

        # 二次轮询不可重复签发
        again = await self.client.post(
            "/api/auth/feishu/poll",
            json={"state": state, "poll_secret": poll_secret},
        )
        self.assertEqual(again.json()["status"], "expired")

    async def test_role_sync_disable_revoke_and_rate_limit(self) -> None:
        admin_token = await self._login_admin()
        admin_headers = {"Authorization": f"Bearer {admin_token}"}

        # 飞书新用户登录
        _, ticket, _ = await self._feishu_web_login({
            "open_id": "ou_sync_001",
            "union_id": "on_sync_001",
            "tenant_key": "tenant_corp_001",
            "name": "待提权成员",
        })
        ex_data = (await self.client.post("/api/auth/feishu/exchange", json={"ticket": ticket})).json()
        worker_token = ex_data["token"]
        worker_id = ex_data["user"]["id"]
        worker_headers = {"Authorization": f"Bearer {worker_token}"}

        # 查出 admin / member 角色 ID，验证两个内置系统角色均不可删除
        roles = (await self.client.get("/api/rbac/roles", headers=admin_headers)).json()["roles"]
        role_id_by_name = {r["name"]: r["id"] for r in roles}
        self.assertEqual(set(role_id_by_name.keys()), {"admin", "member"})
        for sys_rname in ("admin", "member"):
            del_sys = await self.client.delete(
                f"/api/rbac/roles/{role_id_by_name[sys_rname]}",
                headers=admin_headers,
            )
            self.assertEqual(del_sys.status_code, 400)

        # 1) 管理员给飞书用户提升为 admin → 验证 User.role 同步更新且可查看全部项目
        up_resp = await self.client.put(
            f"/api/rbac/users/{worker_id}",
            json={"role_ids": [role_id_by_name["admin"]]},
            headers=admin_headers,
        )
        self.assertEqual(up_resp.status_code, 200, up_resp.text)
        self.assertEqual(up_resp.json()["role"], "admin")
        all_proj = await self.client.get("/api/projects/?scope=all", headers=worker_headers)
        self.assertEqual(all_proj.status_code, 200)

        # 2) 再降回 member → User.role 同步变回 member，无法再访问 scope=all
        down_resp = await self.client.put(
            f"/api/rbac/users/{worker_id}",
            json={"role_ids": [role_id_by_name["member"]]},
            headers=admin_headers,
        )
        self.assertEqual(down_resp.status_code, 200)
        self.assertEqual(down_resp.json()["role"], "member")
        denied_all = await self.client.get("/api/projects/?scope=all", headers=worker_headers)
        self.assertEqual(denied_all.status_code, 403)

        # 3) 保护最后一个启用管理员：不能停用自己、不能把自己降级
        me_admin = (await self.client.get("/api/auth/me", headers=admin_headers)).json()
        self_disable = await self.client.put(
            f"/api/rbac/users/{me_admin['id']}",
            json={"is_active": False},
            headers=admin_headers,
        )
        self.assertEqual(self_disable.status_code, 400)
        last_admin_demote = await self.client.put(
            f"/api/rbac/users/{me_admin['id']}",
            json={"role_ids": [role_id_by_name["member"]]},
            headers=admin_headers,
        )
        self.assertEqual(last_admin_demote.status_code, 400)

        # 4) 停用飞书用户立即吊销会话，旧 token 401，重新飞书登录亦被拦截
        disable_resp = await self.client.put(
            f"/api/rbac/users/{worker_id}",
            json={"is_active": False},
            headers=admin_headers,
        )
        self.assertEqual(disable_resp.status_code, 200)
        self.assertGreaterEqual(disable_resp.json()["revoked_sessions"], 1)
        self.assertEqual((await self.client.get("/api/auth/me", headers=worker_headers)).status_code, 401)

        _, disabled_ticket, disabled_err = await self._feishu_web_login({
            "open_id": "ou_sync_001",
            "union_id": "on_sync_001",
            "tenant_key": "tenant_corp_001",
            "name": "待提权成员",
        })
        self.assertIsNone(disabled_ticket)
        self.assertIn("停用", disabled_err or "")

        # 5) 密码暴力破解限流：同一邮箱连续错误 5 次后第 6 次触发 429
        for _ in range(5):
            r = await self.client.post(
                "/api/auth/login",
                json={"email": "admin@company.com", "password": "wrong_password"},
            )
            self.assertEqual(r.status_code, 401)
        rate_limited = await self.client.post(
            "/api/auth/login",
            json={"email": "admin@company.com", "password": "wrong_password"},
        )
        self.assertEqual(rate_limited.status_code, 429)

    async def test_local_sqlite_mode_regression(self) -> None:
        os.environ["BMP_AUTH_ENABLED"] = "auto"
        reset_settings()
        me_resp = await self.client.get("/api/auth/me")
        self.assertEqual(me_resp.status_code, 200)
        self.assertFalse(me_resp.json()["auth_required"])
        hub_resp = await self.client.get("/api/llm/model-hub")
        self.assertEqual(hub_resp.status_code, 200)

    async def test_feishu_api_exchange_payload_and_session_revocation(self) -> None:
        # 1) 验证真实 _exchange_feishu_code_and_fetch_user 发往飞书 v2/token 与 v1/user_info 的请求与解析
        captured_calls: list[tuple[str, str, dict | None, dict | None]] = []

        class _FakeResp:
            def __init__(self, status_code: int, payload: dict):
                self.status_code = status_code
                self._payload = payload

            def json(self) -> dict:
                return self._payload

        class _FakeAsyncClient:
            def __init__(self, *args, **kwargs):
                pass

            async def __aenter__(self):
                return self

            async def __aexit__(self, exc_type, exc, tb):
                return False

            async def post(self, url: str, json: dict | None = None, headers: dict | None = None):
                captured_calls.append(("POST", url, json, headers))
                return _FakeResp(200, {"code": 0, "access_token": "u-mock-feishu-token", "expires_in": 7200})

            async def get(self, url: str, headers: dict | None = None):
                captured_calls.append(("GET", url, None, headers))
                return _FakeResp(
                    200,
                    {
                        "code": 0,
                        "msg": "success",
                        "data": {
                            "open_id": "ou_real_payload",
                            "union_id": "on_real_payload",
                            "tenant_key": "tenant_corp_001",
                            "name": "真实协议测试",
                        },
                    },
                )

        with patch.object(auth_router.httpx, "AsyncClient", _FakeAsyncClient):
            info = await auth_router._exchange_feishu_code_and_fetch_user(
                code="code_abc",
                code_verifier="verifier_xyz",
            )
        self.assertEqual(info["open_id"], "ou_real_payload")
        self.assertEqual(len(captured_calls), 2)
        self.assertEqual(captured_calls[0][1], "https://open.feishu.cn/open-apis/authen/v2/oauth/token")
        self.assertEqual(captured_calls[0][2]["code_verifier"], "verifier_xyz")
        self.assertEqual(captured_calls[0][2]["redirect_uri"], "https://bid.company.com/api/auth/feishu/callback")
        self.assertEqual(captured_calls[1][1], "https://open.feishu.cn/open-apis/authen/v1/user_info")
        self.assertEqual(captured_calls[1][3]["Authorization"], "Bearer u-mock-feishu-token")

        # 2) 修改密码后吊销其他终端会话（保留当前会话）
        tok1 = await self._login_admin()
        tok2 = await self._login_admin()
        cp = await self.client.put(
            "/api/auth/change-password",
            json={"old_password": "AdminStrong#2026", "new_password": "AdminStrong#2027"},
            headers={"Authorization": f"Bearer {tok1}"},
        )
        self.assertEqual(cp.status_code, 200, cp.text)
        self.assertEqual((await self.client.get("/api/auth/me", headers={"Authorization": f"Bearer {tok1}"})).status_code, 200)
        self.assertEqual((await self.client.get("/api/auth/me", headers={"Authorization": f"Bearer {tok2}"})).status_code, 401)

        # 3) 已有启用状态的飞书管理员时，删掉旧本地密码管理员后重启 seed_rbac_defaults 不再复活旧账号也不报缺配置
        _, ticket, _ = await self._feishu_web_login({
            "open_id": "ou_feishu_admin_001",
            "union_id": "on_feishu_admin_001",
            "tenant_key": "tenant_corp_001",
            "name": "飞书主管理员",
        })
        ex_data = (await self.client.post("/api/auth/feishu/exchange", json={"ticket": ticket})).json()
        feishu_admin_tok = ex_data["token"]
        feishu_admin_id = ex_data["user"]["id"]

        roles = (await self.client.get("/api/rbac/roles", headers={"Authorization": f"Bearer {tok1}"})).json()["roles"]
        admin_role_id = next(r["id"] for r in roles if r["name"] == "admin")
        up = await self.client.put(
            f"/api/rbac/users/{feishu_admin_id}",
            json={"role_ids": [admin_role_id]},
            headers={"Authorization": f"Bearer {tok1}"},
        )
        self.assertEqual(up.status_code, 200)

        # 用飞书管理员删除旧本地密码管理员
        me_local = (await self.client.get("/api/auth/me", headers={"Authorization": f"Bearer {tok1}"})).json()
        del_local = await self.client.delete(
            f"/api/rbac/users/{me_local['id']}",
            headers={"Authorization": f"Bearer {feishu_admin_tok}"},
        )
        self.assertEqual(del_local.status_code, 200)

        # 即使 .env 还留着旧管理员密码，重启 seed_rbac_defaults 也不会复活旧账号
        async with async_session()() as db:
            seed_res1 = await seed_rbac_defaults(db)
            self.assertFalse(seed_res1["admin_seeded"])
            self.assertFalse(seed_res1["admin_config_missing"])
            revived = (
                await db.execute(select(User).where(User.email == "admin@company.com"))
            ).scalar_one_or_none()
            self.assertIsNone(revived)

        # 删掉 .env 中旧管理员变量后重启，同样不报 admin_config_missing
        os.environ.pop("BMP_ADMIN_EMAIL", None)
        os.environ.pop("BMP_ADMIN_PASSWORD", None)
        async with async_session()() as db:
            seed_res2 = await seed_rbac_defaults(db)
            self.assertFalse(seed_res2["admin_seeded"])
            self.assertFalse(seed_res2["admin_config_missing"])

    async def test_legacy_sqlite_users_table_migration(self) -> None:
        import sqlite3

        legacy_path = Path(self._tmp_dir.name) / "legacy.db"
        conn = sqlite3.connect(legacy_path)
        conn.execute(
            """
            CREATE TABLE users (
                id VARCHAR(36) PRIMARY KEY,
                email VARCHAR(255) UNIQUE NOT NULL,
                name VARCHAR(100) NOT NULL,
                role VARCHAR(20) DEFAULT 'writer',
                avatar VARCHAR(500),
                password_hash VARCHAR(255),
                created_at TIMESTAMP,
                updated_at TIMESTAMP
            )
            """
        )
        conn.execute(
            "INSERT INTO users (id, email, name, role, password_hash) VALUES ('u-legacy-1', 'old@company.com', '老用户', 'writer', '')"
        )
        conn.commit()
        conn.close()

        await close_db()
        os.environ["BMP_SQLITE_PATH"] = str(legacy_path)
        reset_settings()
        await init_db()

        async with async_session()() as db:
            legacy_user = (await db.execute(select(User).where(User.id == "u-legacy-1"))).scalar_one()
            self.assertTrue(bool(legacy_user.is_active))


if __name__ == "__main__":
    unittest.main()
