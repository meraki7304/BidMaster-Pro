"""D3 回归测试：企业资料库敏感权限越权修复与上传回滚清理 + 停用模型供应商强制止损与自定义 Header 脱敏保留 + 悬浮助手路由白名单与历史防污染。"""
from __future__ import annotations

import io
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import httpx
from PIL import Image
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from core.exceptions import LLMGatewayError
from core.security import hash_password
from core.settings import get_settings, reset_settings
from services.assistant_service import (
    ALLOWED_ASSISTANT_PATHS,
    ALLOWED_QUERY_KEYS_BY_PATH,
    _normalize_history,
    chat_with_assistant,
    sanitize_assistant_route,
)
from services.database import async_session, close_db, init_db
from services.llm_factory import (
    _build_gateway_for_resolved,
    get_llm_gateway,
    get_llm_gateway_for_provider,
    reset_llm_gateway,
)
from services.main import app
from services.model_hub import (
    ResolvedProviderConfig,
    init_model_hub,
    reload_model_hub,
    reset_model_hub_cache,
    resolve_capability,
)
from services.models import (
    AgentConfig,
    CompanyAsset,
    CompanyProfile,
    ModelBinding,
    ModelProvider,
    RBACPermission,
    RBACRole,
    RBACRolePermission,
    RBACUserRole,
    User,
)
from services.routers import auth as auth_router
from services.routers.llm_config import _resolve_effective_custom_headers
from services.routers.rbac import seed_rbac_defaults


def _make_png_bytes(width: int = 320, height: int = 200, color=(235, 242, 250)) -> bytes:
    buf = io.BytesIO()
    img = Image.new("RGB", (width, height), color)
    img.save(buf, format="PNG")
    return buf.getvalue()


class PolishD3SecurityAndAssistantTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self._orig_env = os.environ.copy()
        self._tmp_dir = tempfile.TemporaryDirectory()
        self._root = Path(self._tmp_dir.name)

        os.environ["BMP_DEBUG"] = "false"
        os.environ["BMP_DB_TYPE"] = "sqlite"
        os.environ["BMP_DATA_DIR"] = str(self._root)
        os.environ["BMP_SQLITE_PATH"] = str(self._root / "test_d3.db")
        os.environ["BMP_AUTH_ENABLED"] = "true"
        os.environ["BMP_ADMIN_EMAIL"] = "admin@d3.test"
        os.environ["BMP_ADMIN_PASSWORD"] = "AdminStrong#2026"
        os.environ["BMP_DISABLE_NEWS_SCHEDULER"] = "1"

        reset_model_hub_cache()
        reset_llm_gateway()
        await close_db()
        reset_settings()
        auth_router.reset_login_rate_limits()
        await init_db()
        async with async_session()() as db:
            await seed_rbac_defaults(db)
            await init_model_hub(db=db)
            await db.commit()

        transport = httpx.ASGITransport(app=app)
        self.client = httpx.AsyncClient(transport=transport, base_url="http://testserver")

        # 管理员登录
        login_admin = await self.client.post(
            "/api/auth/login",
            json={"email": "admin@d3.test", "password": "AdminStrong#2026"},
        )
        self.assertEqual(login_admin.status_code, 200, login_admin.text)
        self.admin_headers = {"Authorization": f"Bearer {login_admin.json()['token']}"}

        # 创建仅有 company.read + company.write（无 company.sensitive）的基础维护员
        async with async_session()() as db:
            role = RBACRole(name="company_basic_writer", display_name="基础资料维护员", is_system=False)
            db.add(role)
            await db.flush()
            perms = (
                await db.execute(
                    select(RBACPermission).where(
                        RBACPermission.code.in_(["company.read", "company.write"])
                    )
                )
            ).scalars().all()
            for p in perms:
                db.add(RBACRolePermission(role_id=role.id, permission_id=p.id))
            editor = User(
                email="editor@d3.test",
                name="基础资料维护员",
                role="member",
                password_hash=hash_password("EditorPass#2026"),
                is_active=True,
            )
            db.add(editor)
            await db.flush()
            db.add(RBACUserRole(user_id=editor.id, role_id=role.id))
            await db.commit()

        login_ed = await self.client.post(
            "/api/auth/login",
            json={"email": "editor@d3.test", "password": "EditorPass#2026"},
        )
        self.assertEqual(login_ed.status_code, 200, login_ed.text)
        self.editor_headers = {"Authorization": f"Bearer {login_ed.json()['token']}"}

    async def asyncTearDown(self) -> None:
        await self.client.aclose()
        reset_model_hub_cache()
        reset_llm_gateway()
        await close_db()
        os.environ.clear()
        os.environ.update(self._orig_env)
        reset_settings()
        auth_router.reset_login_rate_limits()
        self._tmp_dir.cleanup()

    # ── 1. 企业资料库敏感权限越权漏洞修复 + 上传异常磁盘回滚清理 ─────────

    async def test_delete_profile_blocks_without_sensitive_permission_when_sensitive_data_present(self) -> None:
        # Case A：仅含银行账号敏感字段（无敏感证照）-> 无 company.sensitive 必须 403
        r_bank = await self.client.post(
            "/api/company/profiles",
            headers=self.admin_headers,
            json={"name": "含银行账号公司", "bank_account": "6225880100099988"},
        )
        self.assertEqual(r_bank.status_code, 200, r_bank.text)
        bank_pid = r_bank.json()["profile"]["id"]

        del_bank = await self.client.delete(
            f"/api/company/profiles/{bank_pid}",
            headers=self.editor_headers,
        )
        self.assertEqual(del_bank.status_code, 403, del_bank.text)
        self.assertIn("company.sensitive", del_bank.json()["detail"])

        # Case B：仅含法人身份证号 -> 必须 403
        r_id = await self.client.post(
            "/api/company/profiles",
            headers=self.admin_headers,
            json={"name": "含法人证件号公司", "legal_rep_id_no": "110101198501011234"},
        )
        self.assertEqual(r_id.status_code, 200, r_id.text)
        id_pid = r_id.json()["profile"]["id"]
        del_id = await self.client.delete(
            f"/api/company/profiles/{id_pid}",
            headers=self.editor_headers,
        )
        self.assertEqual(del_id.status_code, 403, del_id.text)

        # Case C：档案自身无敏感字段，但挂有 is_sensitive=True 证照 -> 必须 403
        r_asset_prof = await self.client.post(
            "/api/company/profiles",
            headers=self.admin_headers,
            json={"name": "挂敏感证照公司"},
        )
        self.assertEqual(r_asset_prof.status_code, 200, r_asset_prof.text)
        asset_pid = r_asset_prof.json()["profile"]["id"]

        up_sens = await self.client.post(
            f"/api/company/profiles/{asset_pid}/assets",
            headers=self.admin_headers,
            files={"file": ("id_front.png", _make_png_bytes(), "image/png")},
            data={"slot_key": "legal_rep_id_front", "title": "法人身份证正面"},
        )
        self.assertEqual(up_sens.status_code, 200, up_sens.text)

        del_asset_prof = await self.client.delete(
            f"/api/company/profiles/{asset_pid}",
            headers=self.editor_headers,
        )
        self.assertEqual(del_asset_prof.status_code, 403, del_asset_prof.text)

        # 确认被拒删的档案与证照仍在数据库中完好无损
        check_admin = await self.client.get(
            f"/api/company/profiles/{asset_pid}",
            headers=self.admin_headers,
        )
        self.assertEqual(check_admin.status_code, 200)
        self.assertEqual(len(check_admin.json()["assets"]), 1)

        # Case D：既无敏感字段也无敏感证照的普通档案 -> basic_editor 允许正常删除 200
        r_plain = await self.client.post(
            "/api/company/profiles",
            headers=self.editor_headers,
            json={"name": "纯公开普通档案公司", "credit_code": "91110108MA00PLAIN1"},
        )
        self.assertEqual(r_plain.status_code, 200, r_plain.text)
        plain_pid = r_plain.json()["profile"]["id"]
        up_plain = await self.client.post(
            f"/api/company/profiles/{plain_pid}/assets",
            headers=self.editor_headers,
            files={"file": ("license.png", _make_png_bytes(), "image/png")},
            data={"slot_key": "business_license", "title": "营业执照"},
        )
        self.assertEqual(up_plain.status_code, 200, up_plain.text)

        del_plain = await self.client.delete(
            f"/api/company/profiles/{plain_pid}",
            headers=self.editor_headers,
        )
        self.assertEqual(del_plain.status_code, 200, del_plain.text)

        # Case E：管理员（具备 company.sensitive）可正常删除含敏感证照的档案并清理磁盘
        asset_disk_dir = get_settings().get_company_assets_dir() / asset_pid
        self.assertTrue(asset_disk_dir.is_dir())
        del_by_admin = await self.client.delete(
            f"/api/company/profiles/{asset_pid}",
            headers=self.admin_headers,
        )
        self.assertEqual(del_by_admin.status_code, 200, del_by_admin.text)
        self.assertFalse(asset_disk_dir.exists())

    async def test_upload_asset_prevents_sensitive_overwrite_and_rolls_back_disk_on_db_error(self) -> None:
        r_prof = await self.client.post(
            "/api/company/profiles",
            headers=self.admin_headers,
            json={"name": "证照防越权与回滚测试公司"},
        )
        self.assertEqual(r_prof.status_code, 200, r_prof.text)
        pid = r_prof.json()["profile"]["id"]

        # 管理员上传敏感法人身份证
        up_sens = await self.client.post(
            f"/api/company/profiles/{pid}/assets",
            headers=self.admin_headers,
            files={"file": ("id_front.png", _make_png_bytes(), "image/png")},
            data={"slot_key": "legal_rep_id_front", "title": "法人身份证原件"},
        )
        self.assertEqual(up_sens.status_code, 200, up_sens.text)
        sens_asset_id = up_sens.json()["asset"]["id"]

        profile_disk_dir = get_settings().get_company_assets_dir() / pid
        dirs_before = {p.name for p in profile_disk_dir.iterdir() if p.is_dir()}
        self.assertEqual(dirs_before, {sens_asset_id})

        # 攻击复现：无 company.sensitive 用户传 is_sensitive=false&replace_existing=true 试图覆盖销毁敏感证照
        attack_resp = await self.client.post(
            f"/api/company/profiles/{pid}/assets",
            headers=self.editor_headers,
            files={"file": ("fake.png", _make_png_bytes(), "image/png")},
            data={
                "slot_key": "legal_rep_id_front",
                "title": "伪造非敏感覆盖件",
                "is_sensitive": "false",
                "replace_existing": "true",
            },
        )
        self.assertEqual(attack_resp.status_code, 403, attack_resp.text)
        self.assertIn("company.sensitive", attack_resp.json()["detail"])

        # 断言：原敏感证照仍在，且未产生任何新落盘孤儿目录
        dirs_after_attack = {p.name for p in profile_disk_dir.iterdir() if p.is_dir()}
        self.assertEqual(dirs_after_attack, {sens_asset_id})

        # 同理，普通槽位里若存在手动标记 is_sensitive=True 的证照，也禁止无权限替换
        up_custom_sens = await self.client.post(
            f"/api/company/profiles/{pid}/assets",
            headers=self.admin_headers,
            files={"file": ("secret_biz.png", _make_png_bytes(), "image/png")},
            data={
                "slot_key": "bank_permit",
                "title": "标记敏感的开户许可",
                "is_sensitive": "true",
            },
        )
        self.assertEqual(up_custom_sens.status_code, 200, up_custom_sens.text)
        attack_bank = await self.client.post(
            f"/api/company/profiles/{pid}/assets",
            headers=self.editor_headers,
            files={"file": ("fake_bank.png", _make_png_bytes(), "image/png")},
            data={
                "slot_key": "bank_permit",
                "title": "试图替换敏感开户许可",
                "is_sensitive": "false",
                "replace_existing": "true",
            },
        )
        self.assertEqual(attack_bank.status_code, 403, attack_bank.text)

        # DB 提交异常回滚清理测试：先成功上传普通营业执照，再模拟 DB commit 异常覆盖上传
        up_old = await self.client.post(
            f"/api/company/profiles/{pid}/assets",
            headers=self.admin_headers,
            files={"file": ("biz_v1.png", _make_png_bytes(), "image/png")},
            data={"slot_key": "business_license", "title": "营业执照V1"},
        )
        self.assertEqual(up_old.status_code, 200, up_old.text)
        old_biz_id = up_old.json()["asset"]["id"]
        expected_dirs_before_fail = {p.name for p in profile_disk_dir.iterdir() if p.is_dir()}
        self.assertIn(old_biz_id, expected_dirs_before_fail)

        orig_commit = AsyncSession.commit

        async def _failing_commit(session_self, *args, **kwargs):
            raise RuntimeError("simulated sqlite commit failure")

        with patch.object(AsyncSession, "commit", _failing_commit):
            with self.assertRaises(RuntimeError) as commit_exc:
                await self.client.post(
                    f"/api/company/profiles/{pid}/assets",
                    headers=self.admin_headers,
                    files={"file": ("biz_v2.png", _make_png_bytes(), "image/png")},
                    data={
                        "slot_key": "business_license",
                        "title": "营业执照V2",
                        "replace_existing": "true",
                    },
                )
            self.assertIn("simulated sqlite commit failure", str(commit_exc.exception))

        # 确认原函数恢复，且 DB 中旧营业执照记录完好，磁盘无新孤儿目录且旧文件未删
        self.assertIs(AsyncSession.commit, orig_commit)
        dirs_after_fail = {p.name for p in profile_disk_dir.iterdir() if p.is_dir()}
        self.assertEqual(dirs_after_fail, expected_dirs_before_fail)
        self.assertTrue((profile_disk_dir / old_biz_id / "page_1.png").is_file())

        list_after = await self.client.get(
            f"/api/company/profiles/{pid}/assets",
            headers=self.admin_headers,
        )
        biz_rows = [a for a in list_after.json()["assets"] if a["slot_key"] == "business_license"]
        self.assertEqual(len(biz_rows), 1)
        self.assertEqual(biz_rows[0]["id"], old_biz_id)
        self.assertEqual(biz_rows[0]["title"], "营业执照V1")

    # ── 2. 停用模型供应商强制止损拦截 + custom_headers 敏感值脱敏与保留 ──

    async def test_disabled_or_missing_capability_provider_guard_and_update_ref_blocking(self) -> None:
        # 1) ResolvedProviderConfig 默认 enabled=True 向后兼容
        default_cfg = ResolvedProviderConfig(
            provider_id="p-default",
            provider_name="默认测试",
            api_base="https://api.example.com/v1",
            api_key="sk-valid-123456",
            llm_protocol="openai",
            image_protocol="",
            model="gpt-test",
            capabilities=["llm"],
        )
        self.assertTrue(default_cfg.enabled)
        self.assertTrue(default_cfg.configured)

        disabled_cfg = ResolvedProviderConfig(
            provider_id="p-off",
            provider_name="已停用测试",
            api_base="https://api.example.com/v1",
            api_key="sk-valid-123456",
            llm_protocol="openai",
            image_protocol="",
            model="gpt-test",
            capabilities=["llm"],
            enabled=False,
        )
        self.assertFalse(disabled_cfg.configured)

        wrong_cap_cfg = ResolvedProviderConfig(
            provider_id="p-emb-only",
            provider_name="仅向量测试",
            api_base="https://api.example.com/v1",
            api_key="sk-valid-123456",
            llm_protocol="openai",
            image_protocol="",
            model="emb-1",
            capabilities=["embedding"],
            enabled=True,
            capability="llm",
        )
        self.assertFalse(wrong_cap_cfg.configured)

        # 2) 创建启用中的自定义供应商并绑定为默认 llm + embedding + 某智能体引用
        r_create = await self.client.post(
            "/api/llm/model-providers",
            headers=self.admin_headers,
            json={
                "id": "prov-stop-loss",
                "name": "止损测试平台",
                "api_base": "https://api.stoploss.test/v1",
                "api_key": "sk-stoploss-real-secret-9999",
                "llm_protocol": "openai",
                "capabilities": ["llm", "embedding"],
                "enabled": True,
            },
        )
        self.assertEqual(r_create.status_code, 200, r_create.text)

        r_bind_llm = await self.client.put(
            "/api/llm/model-bindings/llm",
            headers=self.admin_headers,
            json={"provider_id": "prov-stop-loss", "model": "chat-model-1"},
        )
        self.assertEqual(r_bind_llm.status_code, 200, r_bind_llm.text)

        r_bind_emb = await self.client.put(
            "/api/llm/model-bindings/embedding",
            headers=self.admin_headers,
            json={"provider_id": "prov-stop-loss", "model": "emb-model-1"},
        )
        self.assertEqual(r_bind_emb.status_code, 200, r_bind_emb.text)

        # 停用正被默认绑定使用的供应商 -> 400 清晰拦截
        r_disable_bound = await self.client.put(
            "/api/llm/model-providers/prov-stop-loss",
            headers=self.admin_headers,
            json={"enabled": False},
        )
        self.assertEqual(r_disable_bound.status_code, 400, r_disable_bound.text)
        self.assertIn("默认", r_disable_bound.json()["detail"])

        # 移除仍被默认 embedding 绑定使用的能力 -> 400 清晰拦截
        r_remove_emb = await self.client.put(
            "/api/llm/model-providers/prov-stop-loss",
            headers=self.admin_headers,
            json={"capabilities": ["llm"]},
        )
        self.assertEqual(r_remove_emb.status_code, 400, r_remove_emb.text)
        self.assertIn("检索模型", r_remove_emb.json()["detail"])

        # 绑定一个 Agent 到该平台，移除默认绑定后仍应因 Agent 引用而被拦截停用/移除 llm 能力
        r_agent = await self.client.put(
            "/api/llm/agent-models/interpret",
            headers=self.admin_headers,
            json={"provider_id": "prov-stop-loss", "model": "chat-model-1"},
        )
        self.assertEqual(r_agent.status_code, 200, r_agent.text)

        # 切换默认绑定到内置 deepseek/dashscope 以腾出默认绑定引用
        r_switch_llm = await self.client.put(
            "/api/llm/model-bindings/llm",
            headers=self.admin_headers,
            json={"provider_id": "deepseek", "model": "deepseek-chat"},
        )
        self.assertEqual(r_switch_llm.status_code, 200, r_switch_llm.text)
        r_switch_emb = await self.client.put(
            "/api/llm/model-bindings/embedding",
            headers=self.admin_headers,
            json={"provider_id": "dashscope", "model": "text-embedding-v3"},
        )
        self.assertEqual(r_switch_emb.status_code, 200, r_switch_emb.text)

        # 此时仍被 interpret 智能体引用 -> 停用或移除 llm 能力必须 400 拦截
        r_disable_agent_ref = await self.client.put(
            "/api/llm/model-providers/prov-stop-loss",
            headers=self.admin_headers,
            json={"enabled": False},
        )
        self.assertEqual(r_disable_agent_ref.status_code, 400, r_disable_agent_ref.text)
        self.assertIn("智能体", r_disable_agent_ref.json()["detail"])

        r_drop_llm_agent_ref = await self.client.put(
            "/api/llm/model-providers/prov-stop-loss",
            headers=self.admin_headers,
            json={"capabilities": ["embedding"]},
        )
        self.assertEqual(r_drop_llm_agent_ref.status_code, 400, r_drop_llm_agent_ref.text)
        self.assertIn("智能体", r_drop_llm_agent_ref.json()["detail"])

        # 模拟运行时底层强行停用（如历史脏数据或直改 DB 后 reload_model_hub）：必须强制止损拦截！
        async with async_session()() as db:
            prov_row = (
                await db.execute(select(ModelProvider).where(ModelProvider.id == "prov-stop-loss"))
            ).scalar_one()
            prov_row.enabled = False
            b_llm = (
                await db.execute(select(ModelBinding).where(ModelBinding.capability == "llm"))
            ).scalar_one()
            b_llm.provider_id = "prov-stop-loss"
            b_llm.model = "chat-model-1"
            await db.commit()
            await reload_model_hub(db=db)

        resolved_disabled = resolve_capability("llm")
        self.assertFalse(resolved_disabled.enabled)
        self.assertFalse(resolved_disabled.configured)

        # readiness 接口同步返回 False
        ready_r = await self.client.get("/api/llm/readiness", headers=self.admin_headers)
        self.assertEqual(ready_r.status_code, 200)
        self.assertFalse(ready_r.json()["llm_ready"])

        # _build_gateway_for_resolved / get_llm_gateway / get_llm_gateway_for_provider 全部强制抛出不可用配置错误
        for fn in (
            lambda: _build_gateway_for_resolved(),
            lambda: get_llm_gateway(),
            lambda: get_llm_gateway_for_provider("prov-stop-loss", "chat-model-1"),
        ):
            with self.assertRaises(LLMGatewayError) as ctx:
                fn()
            self.assertEqual(ctx.exception.code, "unconfigured")
            self.assertTrue(ctx.exception.fatal)
            self.assertIn("已停用", str(ctx.exception))

        # 若供应商重新启用，但移除 llm 能力（仅保留 embedding）：resolve_capability("llm") 同样 configured=False 且抛错
        async with async_session()() as db:
            prov_row = (
                await db.execute(select(ModelProvider).where(ModelProvider.id == "prov-stop-loss"))
            ).scalar_one()
            prov_row.enabled = True
            prov_row.capabilities = ["embedding"]
            await db.commit()
            await reload_model_hub(db=db)

        resolved_no_llm = resolve_capability("llm")
        self.assertTrue(resolved_no_llm.enabled)
        self.assertFalse(resolved_no_llm.configured)
        with self.assertRaises(LLMGatewayError) as ctx2:
            _build_gateway_for_resolved("prov-stop-loss", "chat-model-1")
        self.assertEqual(ctx2.exception.code, "unconfigured")
        self.assertIn("未启用对话模型", str(ctx2.exception))

    async def test_custom_headers_masking_roundtrip_and_test_model_binding_fixes(self) -> None:
        raw_headers = {
            "Authorization": "Bearer sk-header-secret-99887766",
            "X-Api-Key": "ak-secret-1234567890",
            "X-Auth-Token": "tok-abcdef123456",
            "X-Client-Secret": "sec-qwerty987654",
            "Cookie": "session=supersecretcookievalue",
            "X-Gateway-Pass": "pass-1122334455",
            "X-Tenant-Id": "tenant-acme-01",
        }
        r_create = await self.client.post(
            "/api/llm/model-providers",
            headers=self.admin_headers,
            json={
                "id": "prov-header-mask",
                "name": "自定义鉴权头平台",
                "api_base": "https://gateway.headers.test/v1",
                "api_key": "",
                "llm_protocol": "openai",
                "capabilities": ["llm", "embedding"],
                "custom_headers": raw_headers,
            },
        )
        self.assertEqual(r_create.status_code, 200, r_create.text)
        prov_out = r_create.json()["provider"]
        self.assertTrue(prov_out["configured"])

        # 创建响应与 /model-hub 列表均必须对 6 类敏感键打码，绝不泄露明文
        hub_r = await self.client.get("/api/llm/model-hub", headers=self.admin_headers)
        self.assertEqual(hub_r.status_code, 200, hub_r.text)
        hub_prov = next(p for p in hub_r.json()["providers"] if p["id"] == "prov-header-mask")

        for body_obj in (prov_out, hub_prov):
            for container in (body_obj["custom_headers"], body_obj["extra"]["custom_headers"]):
                self.assertEqual(container["X-Tenant-Id"], "tenant-acme-01")
                for sens_k in (
                    "Authorization",
                    "X-Api-Key",
                    "X-Auth-Token",
                    "X-Client-Secret",
                    "Cookie",
                    "X-Gateway-Pass",
                ):
                    self.assertIn("****", container[sens_k], f"{sens_k} should be masked")
                    self.assertNotIn(raw_headers[sens_k], container[sens_k])
                    # 确保明文片段未泄露
                    self.assertNotIn("99887766", container["Authorization"])
                    self.assertNotIn("supersecretcookievalue", container["Cookie"])

        # 将脱敏后的 custom_headers 原样回传，只修改非敏感头 X-Tenant-Id -> 原真实敏感 Header 必须全部保留！
        masked_to_send = dict(hub_prov["custom_headers"])
        masked_to_send["X-Tenant-Id"] = "tenant-acme-02"
        r_upd = await self.client.put(
            "/api/llm/model-providers/prov-header-mask",
            headers=self.admin_headers,
            json={"custom_headers": masked_to_send},
        )
        self.assertEqual(r_upd.status_code, 200, r_upd.text)

        resolved_after = resolve_capability("llm", provider_id="prov-header-mask")
        self.assertEqual(resolved_after.custom_headers["X-Tenant-Id"], "tenant-acme-02")
        for sens_k in (
            "Authorization",
            "X-Api-Key",
            "X-Auth-Token",
            "X-Client-Secret",
            "Cookie",
            "X-Gateway-Pass",
        ):
            self.assertEqual(
                resolved_after.custom_headers[sens_k],
                raw_headers[sens_k],
                f"{sens_k} real value should be preserved on masked roundtrip",
            )

        # 修改其中某敏感头为新真实值，并删除 Cookie，其余保持掩码
        masked_v2 = dict(r_upd.json()["provider"]["custom_headers"])
        masked_v2["X-Api-Key"] = "ak-rotated-new-77778888"
        masked_v2.pop("Cookie", None)
        r_upd2 = await self.client.put(
            "/api/llm/model-providers/prov-header-mask",
            headers=self.admin_headers,
            json={"custom_headers": masked_v2},
        )
        self.assertEqual(r_upd2.status_code, 200, r_upd2.text)

        resolved_v2 = resolve_capability("llm", provider_id="prov-header-mask")
        self.assertEqual(resolved_v2.custom_headers["X-Api-Key"], "ak-rotated-new-77778888")
        self.assertEqual(resolved_v2.custom_headers["Authorization"], raw_headers["Authorization"])
        self.assertNotIn("Cookie", resolved_v2.custom_headers)

        # 验证 _resolve_effective_custom_headers：同 host 还原掩码，跨 host 绝不泄露旧密钥
        same_host_eff = _resolve_effective_custom_headers(
            {"Authorization": r_upd2.json()["provider"]["custom_headers"]["Authorization"], "X-Tenant-Id": "t3"},
            resolved_v2.custom_headers,
            "https://gateway.headers.test/v1",
            "https://gateway.headers.test/v1",
        )
        self.assertEqual(same_host_eff["Authorization"], raw_headers["Authorization"])
        self.assertEqual(same_host_eff["X-Tenant-Id"], "t3")

        cross_host_eff = _resolve_effective_custom_headers(
            {"Authorization": r_upd2.json()["provider"]["custom_headers"]["Authorization"], "X-Tenant-Id": "t3"},
            resolved_v2.custom_headers,
            "https://evil-other-host.test/v1",
            "https://gateway.headers.test/v1",
        )
        self.assertNotIn("Authorization", cross_host_eff)
        self.assertEqual(cross_host_eff["X-Tenant-Id"], "t3")

        # 验证 test_model_binding: llm 传小 max_tokens(32)，embedding 使用 normalize_embedding_protocol
        captured_chat_kwargs: dict = {}

        async def _fake_chat(self_gw, *args, **kwargs):
            captured_chat_kwargs.update(kwargs)
            return "连接成功"

        with patch("core.llm_gateway.gateway.LLMGateway.chat", new=_fake_chat):
            r_test_llm = await self.client.post(
                "/api/llm/model-bindings/test",
                headers=self.admin_headers,
                json={
                    "capability": "llm",
                    "provider_id": "prov-header-mask",
                    "model": "gpt-4o-mini",
                },
            )
            self.assertEqual(r_test_llm.status_code, 200, r_test_llm.text)
            self.assertTrue(r_test_llm.json()["success"], r_test_llm.text)
            self.assertEqual(captured_chat_kwargs.get("max_tokens"), 32)

        # 构造带非规范协议配置的 embedding 绑定，验证 test_model_binding 使用 normalize_embedding_protocol
        captured_embedder_cfg: dict = {}

        class _FakeEmbedder:
            def __init__(self, cfg: dict):
                captured_embedder_cfg.update(cfg)

            async def embed(self, texts: list[str]) -> list[list[float]]:
                return [[0.1, 0.2, 0.3] for _ in texts]

        with patch("services.routers.llm_config.Embedder", _FakeEmbedder), patch(
            "services.routers.llm_config.resolve_capability",
            return_value=ResolvedProviderConfig(
                provider_id="prov-header-mask",
                provider_name="自定义鉴权头平台",
                api_base="https://gateway.headers.test/v1",
                api_key="sk-emb-123456",
                llm_protocol="openai",
                image_protocol="",
                model="text-embedding-3-small",
                capabilities=["embedding"],
                binding_config={"protocol": "LEGACY_CUSTOM_PROTO"},
                capability="embedding",
            ),
        ):
            r_test_emb = await self.client.post(
                "/api/llm/model-bindings/test",
                headers=self.admin_headers,
                json={"capability": "embedding"},
            )
            self.assertEqual(r_test_emb.status_code, 200, r_test_emb.text)
            data_emb = r_test_emb.json()
            self.assertTrue(data_emb["success"], data_emb)
            self.assertEqual(data_emb["protocol"], "openai")
            self.assertEqual(captured_embedder_cfg.get("protocol"), "openai")

    # ── 3. 全局悬浮助手路由白名单补齐 + 失败消息历史防污染 ────────────────

    async def test_assistant_template_filler_and_admin_routes_and_context_guidance(self) -> None:
        self.assertIn("/template-filler", ALLOWED_ASSISTANT_PATHS)
        self.assertIn("/admin", ALLOWED_ASSISTANT_PATHS)
        self.assertIn("tab", ALLOWED_QUERY_KEYS_BY_PATH["/admin"])

        # 正向路由白名单校验
        self.assertEqual(sanitize_assistant_route("/template-filler"), "/template-filler")
        self.assertEqual(sanitize_assistant_route("/admin"), "/admin")
        for tab in ("overview", "projects", "usage", "members"):
            self.assertEqual(sanitize_assistant_route(f"/admin?tab={tab}"), f"/admin?tab={tab}")
        self.assertEqual(
            sanitize_assistant_route("/admin?tab=MEMBERS&sub=sessions&evil=1"),
            "/admin?tab=members&sub=sessions",
        )
        # 非法 tab 被安全剥离
        self.assertEqual(sanitize_assistant_route("/admin?tab=hack"), "/admin")
        self.assertEqual(sanitize_assistant_route("/admin?tab=../etc"), "")

        # 上下文概览与新增页面 starter 问题离线精准命中
        r_tf = await chat_with_assistant(
            message="当前页怎么用？",
            current_route="/template-filler",
            use_llm=False,
        )
        self.assertIn("需求书填充", r_tf["reply"])
        self.assertTrue(any(a["route"] == "/template-filler" for a in r_tf["actions"]))

        r_tf_q1 = await chat_with_assistant(
            message="需求书填充会修改原模板的表格边框和合并单元格吗？",
            current_route="/template-filler",
            use_llm=False,
        )
        self.assertIn("合并单元格", r_tf_q1["reply"])
        self.assertTrue(any(a["route"] == "/template-filler" for a in r_tf_q1["actions"]))

        r_admin_overview = await chat_with_assistant(
            message="当前页怎么用？",
            current_route="/admin",
            current_tab="usage",
            use_llm=False,
        )
        self.assertIn("用量与费用", r_admin_overview["reply"])
        self.assertIn("模型单价", r_admin_overview["reply"])
        self.assertTrue(any(a["route"] == "/admin?tab=usage" for a in r_admin_overview["actions"]))

        r_admin_price = await chat_with_assistant(
            message="费用账单里的模型单价在哪里配置？",
            current_route="/admin",
            use_llm=False,
        )
        self.assertIn("模型单价", r_admin_price["reply"])
        self.assertTrue(any(a["route"] == "/admin?tab=usage" for a in r_admin_price["actions"]))

        r_admin_prog = await chat_with_assistant(
            message="如何查看全团队项目进度与截标提醒？",
            current_route="/admin",
            use_llm=False,
        )
        self.assertIn("截标提醒", r_admin_prog["reply"])
        self.assertTrue(any(a["route"].startswith("/admin?tab=") for a in r_admin_prog["actions"]))

    async def test_assistant_history_normalization_prevents_orphan_user_pollution(self) -> None:
        # 1) 单元测试 _normalize_history 清洗各种失败孤立 user / 连续同角色场景
        self.assertEqual(
            _normalize_history([
                {"role": "user", "content": "第一问"},
                {"role": "assistant", "content": "第一答"},
                {"role": "user", "content": "失败的孤立提问"},
            ]),
            [
                {"role": "user", "content": "第一问"},
                {"role": "assistant", "content": "第一答"},
            ],
        )

        self.assertEqual(
            _normalize_history([
                {"role": "user", "content": "失败提问1"},
                {"role": "user", "content": "正常提问2"},
                {"role": "assistant", "content": "正常回复2"},
                {"role": "user", "content": "失败提问3"},
                {"role": "user", "content": "失败提问4"},
            ]),
            [
                {"role": "user", "content": "正常提问2"},
                {"role": "assistant", "content": "正常回复2"},
            ],
        )

        self.assertEqual(
            _normalize_history([
                {"role": "user", "content": "只有孤立失败问题1"},
                {"role": "user", "content": "只有孤立失败问题2"},
            ]),
            [],
        )

        # 2) 端到端验证送往 LLM 网关的 messages 严格角色交替（system -> (user, assistant)* -> user）
        captured_messages: list[dict[str, str]] = []

        async def _fake_collect_json(*, messages, **_kwargs):
            captured_messages.clear()
            captured_messages.extend(messages)
            return {
                "reply": "已为您解答：请前往管理中心查看用量与费用，并在页内配置模型单价。",
                "actions": [{"label": "用量与费用", "route": "/admin?tab=usage"}],
                "suggested_questions": ["如何查看全团队项目进度与截标提醒？"],
            }

        fake_gw = SimpleNamespace(collect_json=AsyncMock(side_effect=_fake_collect_json))
        dirty_history = [
            {"role": "user", "content": "旧失败问题0"},
            {"role": "user", "content": "有效问题1"},
            {"role": "assistant", "content": "有效回复1"},
            {"role": "user", "content": "上次请求失败的孤立问题"},
            {"role": "user", "content": "又一次失败的孤立问题"},
        ]

        with patch(
            "services.model_hub.resolve_capability",
            return_value=SimpleNamespace(configured=True),
        ), patch("services.llm_factory.get_llm_gateway", return_value=fake_gw):
            res = await chat_with_assistant(
                message="费用账单里的模型单价在哪里配置？",
                history=dirty_history,
                current_route="/admin?tab=usage",
                use_llm=True,
            )

        self.assertEqual(res["engine_mode"], "llm")
        self.assertEqual(res["actions"], [{"label": "用量与费用", "route": "/admin?tab=usage"}])
        roles = [m["role"] for m in captured_messages]
        self.assertEqual(roles, ["system", "user", "assistant", "user"])
        # 失败孤立 user 消息绝不应出现在发往模型网关的 messages 中
        sent_blob = str(captured_messages)
        self.assertNotIn("旧失败问题0", sent_blob)
        self.assertNotIn("上次请求失败的孤立问题", sent_blob)
        self.assertNotIn("又一次失败的孤立问题", sent_blob)

    def test_frontend_d3_security_and_assistant_contracts(self) -> None:
        repo_root = Path(__file__).resolve().parents[1]
        profile_panel = (
            repo_root / "packages/desktop/renderer/src/components/company/CompanyProfilePanel.tsx"
        ).read_text(encoding="utf-8")
        assets_panel = (
            repo_root / "packages/desktop/renderer/src/components/company/CompanyAssetsPanel.tsx"
        ).read_text(encoding="utf-8")
        helpers_ts = (
            repo_root / "packages/desktop/renderer/src/components/company/companyHelpers.ts"
        ).read_text(encoding="utf-8")
        floating_assistant = (
            repo_root / "packages/desktop/renderer/src/components/company/FloatingAssistant.tsx"
        ).read_text(encoding="utf-8")

        # bank_account 输入框补齐 || !canSensitive 禁用态
        bank_idx = profile_panel.index("company-profile-bank-account")
        bank_snippet = profile_panel[bank_idx : bank_idx + 300]
        self.assertIn("disabled={!canWrite || !canSensitive}", bank_snippet)

        # CompanyAssetsPanel 无 canSensitive 时对敏感证照限制编辑/删除/替换
        self.assertIn("const canManageAsset = canWrite && (!asset.is_sensitive || canSensitive)", assets_panel)
        self.assertIn("uploadBlockedBySensitive", assets_panel)

        # companyHelpers.ts 同步补齐 /template-filler 与 /admin 白名单及历史清洗函数
        self.assertIn("'/template-filler'", helpers_ts)
        self.assertIn("'/admin'", helpers_ts)
        self.assertIn("'/admin:tab'", helpers_ts)
        self.assertIn("export function buildCleanAssistantHistory", helpers_ts)

        # FloatingAssistant.tsx 标记失败态并在发送新消息时过滤失败/孤立 user 消息
        self.assertIn("failed?: boolean", floating_assistant)
        self.assertIn("buildCleanAssistantHistory", floating_assistant)
        self.assertIn("failed: true", floating_assistant)


if __name__ == "__main__":
    unittest.main()
