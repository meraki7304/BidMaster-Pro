"""Phase 2 后端全面加固单测：

覆盖：
1. LLMGateway 未配置快速失败、401/404 零重试、空 choices 防护、批量熔断与 /api/llm/readiness；
2. Phase 1 遗留边缘修复（GET /api/tasks 普通成员可见共享任务、RBAC create/update 默认 member 角色绑定与邮箱校验）；
3. 安全与隐私加固（bank_account 脱敏与写保护、expires_at 严格校验、损坏/加密 PDF 400、配图 SSRF/图片校验、/api/skills/{name}/execute 权限）；
4. RAG/知识库文档管理接口、空集合查询、分词保留英文编号、Embedder 预检；
5. Check 损坏 PDF 400、fullCheck 全败判失败 + 致命熔断 + report_id 导出 PDF（含 china-ss 兜底）；
6. Format .docx 前置校验、停用 format Agent 不阻断本地工具、重入不漏临时文件；
7. AI 配图 400/502 状态码、全局 500 生产脱敏与 MCP 异常包装。
"""

from __future__ import annotations

import asyncio
import base64
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import httpx
from PIL import Image
from sqlalchemy import select

from core.exceptions import LLMGatewayError
from core.llm_gateway.gateway import LLMGateway, _ProtocolHTTPError
from core.rag_engine.embedder import Embedder, EmbeddingError
from core.rag_engine.retriever import HybridRetriever
from core.rag_engine.vector_store import VectorStore
from core.settings import get_settings, reset_settings
from core.skill_engine.base import SkillContext, SkillResult
from core.task_manager import TaskManager
from core.usage_context import USAGE_CTX
from services.audit import clear_audit_dedupe_cache
from services.check.skills.check_report_export_skill import CheckReportExportSkill
from services.database import async_session, close_db, init_db
from services.interpret.skills.tender_interpret_skill import TenderInterpretSkill
from services.llm_factory import AgentDisabledError
from services.main import app, global_exception_handler
from services.model_hub import init_model_hub, reload_model_hub
from services.models import (
    AgentConfig,
    KnowledgeBase,
    ModelBinding,
    ModelProvider,
    Project,
    RBACPermission,
    RBACRole,
    RBACRolePermission,
    RBACUserRole,
    User,
)
from services.routers import auth as auth_router
from services.routers import knowledge as knowledge_router
from services.routers.check import _run_full_check_background
from services.routers.generate import _save_illustration_data
from services.routers.rbac import seed_rbac_defaults
from services.skill_bootstrap import register_builtin_skills
from services.usage_log_writer import get_usage_log_writer


def _make_valid_png_bytes() -> bytes:
    img = Image.new("RGB", (16, 16), color=(30, 100, 200))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def _make_valid_docx_bytes(text: str = "第一章 项目概述\n\n本项目为信息化建设投标文件。") -> bytes:
    from docx import Document

    doc = Document()
    doc.add_heading("第一章 项目概述", level=1)
    doc.add_paragraph(text)
    buf = io.BytesIO()
    doc.save(buf)
    return buf.getvalue()


def _make_encrypted_pdf_bytes() -> bytes:
    import pymupdf

    doc = pymupdf.open()
    page = doc.new_page()
    page.insert_text((72, 72), "Confidential Bid Document")
    pdf_bytes = doc.tobytes(
        encryption=pymupdf.PDF_ENCRYPT_AES_256,
        user_pw="secret123",
        owner_pw="owner123",
    )
    doc.close()
    return pdf_bytes


class Phase2HardeningTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self._orig_env = os.environ.copy()
        self._tmp_dir = tempfile.TemporaryDirectory()
        base = Path(self._tmp_dir.name)
        self._db_path = base / "test_phase2.db"

        os.environ["BMP_DEBUG"] = "false"
        os.environ["BMP_DB_TYPE"] = "sqlite"
        os.environ["BMP_SQLITE_PATH"] = str(self._db_path)
        os.environ["BMP_DATA_DIR"] = str(base / "data_root")
        os.environ["BMP_AUTH_ENABLED"] = "true"
        os.environ["BMP_ADMIN_EMAIL"] = "admin@phase2.test"
        os.environ["BMP_ADMIN_PASSWORD"] = "AdminStrong#2026"
        os.environ["BMP_ADMIN_NAME"] = "系统管理员"
        os.environ["BMP_SESSION_TTL_SECONDS"] = "3600"
        os.environ["BMP_PASSWORD_LOGIN_ENABLED"] = "true"
        os.environ["BMP_FEISHU_ENABLED"] = "false"
        os.environ["BMP_DISABLE_NEWS_SCHEDULER"] = "1"

        await close_db()
        reset_settings()
        knowledge_router.reset_embedder()
        knowledge_router.reset_vector_store()
        auth_router.reset_login_rate_limits()
        clear_audit_dedupe_cache()
        get_usage_log_writer().clear_buffer()
        USAGE_CTX.set(None)
        register_builtin_skills()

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
            await init_model_hub(db=db)
            await db.commit()

        transport = httpx.ASGITransport(app=app)
        self.client = httpx.AsyncClient(transport=transport, base_url="https://bid.phase2.test")

    async def asyncTearDown(self) -> None:
        tm = TaskManager.instance()
        for tid in list(tm._tasks.keys()):
            tm.cancel_task(tid)
        tm._tasks.clear()

        await self.client.aclose()
        knowledge_router.reset_embedder()
        knowledge_router.reset_vector_store()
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
        admin_headers: dict[str, str],
        *,
        email: str = "member@phase2.test",
        name: str = "普通成员",
        password: str = "MemberPass#2026",
    ) -> tuple[str, dict[str, str]]:
        resp = await self.client.post(
            "/api/rbac/users",
            headers=admin_headers,
            json={"email": email, "name": name, "password": password, "role_name": "member"},
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        uid = resp.json()["id"]
        token, _ = await self._login(email, password)
        return uid, {"Authorization": f"Bearer {token}"}

    # ==================== Workstream 1: LLM Fail-Fast & Readiness ====================

    async def test_llm_gateway_failfast_empty_choices_and_interpret_abort(self) -> None:
        # 1. 未配置 API Key（空或 sk-placeholder）0ms 直接报错且不发起网络调用
        gw_empty = LLMGateway({"protocol": "openai", "default_model": "deepseek-chat", "providers": [{"api_key": ""}]})
        mock_create = AsyncMock()
        gw_empty._client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=mock_create)))

        with self.assertRaises(LLMGatewayError) as ctx_empty:
            await gw_empty.chat(messages=[{"role": "user", "content": "hi"}])
        self.assertIn("尚未配置", str(ctx_empty.exception))
        self.assertTrue(ctx_empty.exception.fatal)
        self.assertEqual(ctx_empty.exception.code, "unconfigured")
        self.assertEqual(mock_create.await_count, 0)

        with self.assertRaises(LLMGatewayError) as ctx_json_empty:
            await gw_empty.collect_json(messages=[{"role": "user", "content": "hi"}])
        self.assertIn("尚未配置", str(ctx_json_empty.exception))
        self.assertEqual(mock_create.await_count, 0)

        # 2. HTTP 401 鉴权错误不重试（仅调用 1 次）且返回清晰中文提示
        gw_auth = LLMGateway(
            {
                "protocol": "openai",
                "default_model": "deepseek-chat",
                "max_retries": 3,
                "providers": [{"api_key": "sk-bad-key", "api_base": "https://api.deepseek.com"}],
            }
        )
        err_401 = _ProtocolHTTPError(401, '{"error":{"code":"invalid_api_key","message":"Incorrect API key"}}')
        create_401 = AsyncMock(side_effect=err_401)
        gw_auth._client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create_401)))

        with self.assertRaises(LLMGatewayError) as ctx_401:
            await gw_auth.collect_json(messages=[{"role": "user", "content": "hi"}])
        self.assertEqual(create_401.await_count, 1)
        self.assertIn("HTTP 401", str(ctx_401.exception))
        self.assertTrue(ctx_401.exception.fatal)

        # 3. HTTP 404 无 fallback 时不重复请求同一模型（仅调用 1 次）
        create_404 = AsyncMock(side_effect=_ProtocolHTTPError(404, '{"error":"model_not_found"}'))
        gw_auth._client = SimpleNamespace(chat=SimpleNamespace(completions=SimpleNamespace(create=create_404)))
        with self.assertRaises(LLMGatewayError) as ctx_404:
            await gw_auth.chat(messages=[{"role": "user", "content": "hi"}])
        self.assertEqual(create_404.await_count, 1)
        self.assertIn("HTTP 404", str(ctx_404.exception))

        # 4. 空 choices 防护（不再抛 IndexError）
        gw_choices = LLMGateway(
            {
                "protocol": "openai",
                "default_model": "deepseek-chat",
                "max_retries": 1,
                "providers": [{"api_key": "sk-valid"}],
            }
        )
        empty_resp = SimpleNamespace(choices=[], usage=None)
        gw_choices._client = SimpleNamespace(
            chat=SimpleNamespace(completions=SimpleNamespace(create=AsyncMock(return_value=empty_resp)))
        )
        with self.assertRaises(LLMGatewayError) as ctx_choices:
            await gw_choices.chat(messages=[{"role": "user", "content": "hi"}])
        self.assertIn("choices 为空", str(ctx_choices.exception))

        with self.assertRaises(LLMGatewayError) as ctx_tools:
            await gw_choices.chat_with_tools(messages=[{"role": "user", "content": "hi"}])
        self.assertIn("choices 为空", str(ctx_tools.exception))

        # 5. TenderInterpretSkill 遇到致命配置错误时立即熔断（不会跑满 15x3=45 次）
        fake_llm = SimpleNamespace(
            collect_json=AsyncMock(
                side_effect=LLMGatewayError(
                    "尚未配置对话模型 API Key，请由管理员前往「平台设置 → 模型配置」填写后再试",
                    code="unconfigured",
                    fatal=True,
                )
            )
        )
        interp_res = await TenderInterpretSkill().execute(
            SkillContext(project_id="p1", db=None, llm=fake_llm, parameters={"document_text": "招标文件正文内容" * 50})
        )
        self.assertFalse(interp_res.success)
        self.assertIn("尚未配置", interp_res.error or "")
        self.assertLessEqual(fake_llm.collect_json.await_count, 4)

    async def test_llm_readiness_endpoint_for_admin_and_member(self) -> None:
        admin_token, _ = await self._login("admin@phase2.test", "AdminStrong#2026")
        admin_headers = {"Authorization": f"Bearer {admin_token}"}
        _, member_headers = await self._create_member(admin_headers)

        # 默认未配置任何 Key：普通成员与管理员均可读，且全为 False
        r_member = await self.client.get("/api/llm/readiness", headers=member_headers)
        self.assertEqual(r_member.status_code, 200, r_member.text)
        body = r_member.json()
        self.assertFalse(body["llm_ready"])
        self.assertFalse(body["embedding_ready"])
        self.assertFalse(body["image_ready"])
        self.assertNotIn("api_key", json.dumps(body))

        # 为 deepseek 配置真实 API Key 并绑定为默认 llm
        async with async_session()() as db:
            prov = (await db.execute(select(ModelProvider).where(ModelProvider.id == "deepseek"))).scalar_one()
            prov.api_key = "sk-live-secret-999999"
            binding = (await db.execute(select(ModelBinding).where(ModelBinding.capability == "llm"))).scalar_one()
            binding.provider_id = "deepseek"
            binding.model = "deepseek-chat"
            await db.commit()
            await reload_model_hub(db=db)

        r_ready = await self.client.get("/api/llm/readiness", headers=member_headers)
        self.assertEqual(r_ready.status_code, 200)
        body2 = r_ready.json()
        self.assertTrue(body2["llm_ready"])
        self.assertFalse(body2["embedding_ready"])
        self.assertEqual(body2["default_llm_provider"], "deepseek")
        self.assertEqual(body2["default_llm_model"], "deepseek-chat")
        self.assertNotIn("sk-live-secret-999999", r_ready.text)

    # ==================== Workstream 2: Phase 1 Edge-Case Fixes ====================

    async def test_tasks_endpoint_exposes_shared_tasks_to_members_and_rbac_defaults(self) -> None:
        admin_token, admin_user = await self._login("admin@phase2.test", "AdminStrong#2026")
        admin_headers = {"Authorization": f"Bearer {admin_token}"}
        member_id, member_headers = await self._create_member(admin_headers)

        tm = TaskManager.instance()
        shared_done = asyncio.Event()
        private_done = asyncio.Event()

        async def _hold_shared():
            await shared_done.wait()
            return {"ok": True}

        async def _hold_private():
            await private_done.wait()
            return {"ok": True}

        shared_task = await tm.submit("news_refresh_hot", _hold_shared, owner_id=None, project_id=None)
        admin_private = await tm.submit("kb_upload", _hold_private, owner_id=str(admin_user["id"]), project_id=None)
        member_own = await tm.submit("doc_format", _hold_private, owner_id=member_id, project_id=None)

        try:
            r_list = await self.client.get("/api/tasks?projectless_only=true", headers=member_headers)
            self.assertEqual(r_list.status_code, 200, r_list.text)
            active_ids = {t["task_id"] for t in r_list.json()["active_tasks"]}
            self.assertIn(shared_task.task_id, active_ids)
            self.assertIn(member_own.task_id, active_ids)
            self.assertNotIn(admin_private.task_id, active_ids)
        finally:
            shared_done.set()
            private_done.set()
            await asyncio.sleep(0.05)

        # RBAC: 非法邮箱返回 400
        bad_email = await self.client.post(
            "/api/rbac/users",
            headers=admin_headers,
            json={"email": "not-an-email", "name": "非法邮箱", "password": "StrongPassword#1"},
        )
        self.assertEqual(bad_email.status_code, 400)
        self.assertIn("邮箱格式", bad_email.json()["detail"])

        # RBAC: role_ids=[] 创建用户仍自动绑定内置 member 角色
        empty_roles_create = await self.client.post(
            "/api/rbac/users",
            headers=admin_headers,
            json={
                "email": "fallback_member@phase2.test",
                "name": "兜底成员",
                "password": "StrongPassword#1",
                "role_ids": [],
            },
        )
        self.assertEqual(empty_roles_create.status_code, 200, empty_roles_create.text)
        created = empty_roles_create.json()
        self.assertEqual(created["role"], "member")
        self.assertEqual([r["name"] for r in created["roles"]], ["member"])

        # RBAC: update_user 传 role_ids=[] 也不允许出现空角色，自动保底 member；非法邮箱同样 400
        bad_upd = await self.client.put(
            f"/api/rbac/users/{created['id']}",
            headers=admin_headers,
            json={"email": "broken@@email"},
        )
        self.assertEqual(bad_upd.status_code, 400)

        upd_empty = await self.client.put(
            f"/api/rbac/users/{created['id']}",
            headers=admin_headers,
            json={"role_ids": []},
        )
        self.assertEqual(upd_empty.status_code, 200, upd_empty.text)
        self.assertEqual([r["name"] for r in upd_empty.json()["roles"]], ["member"])

    # ==================== Workstream 3: Security & Privacy ====================

    async def test_company_bank_account_masking_expiry_validation_and_corrupt_pdf(self) -> None:
        admin_token, _ = await self._login("admin@phase2.test", "AdminStrong#2026")
        admin_headers = {"Authorization": f"Bearer {admin_token}"}
        _, member_headers = await self._create_member(admin_headers)

        # 管理员创建含 bank_account 的档案
        create_r = await self.client.post(
            "/api/company/profiles",
            headers=admin_headers,
            json={
                "name": "测试信息科技有限公司",
                "bank_name": "中国工商银行北京分行",
                "bank_account": "6222020200012345678",
                "legal_rep_id_no": "110101198501011234",
            },
        )
        self.assertEqual(create_r.status_code, 200, create_r.text)
        pid = create_r.json()["id"]

        # 普通成员（无 company.sensitive）读取时 bank_account 必须打码
        m_get = await self.client.get(f"/api/company/profiles/{pid}", headers=member_headers)
        self.assertEqual(m_get.status_code, 200)
        self.assertIn("****", m_get.json()["profile"]["bank_account"])
        self.assertNotIn("6222020200012345678", m_get.text)

        # 仅具 company.read + company.write（无 company.sensitive）的维护员不能篡改 bank_account，但回传打码值可保真
        async with async_session()() as db:
            role = RBACRole(name="vault_basic_editor", display_name="档案基础维护员", is_system=False)
            db.add(role)
            await db.flush()
            perms = (
                await db.execute(select(RBACPermission).where(RBACPermission.code.in_(["company.read", "company.write"])))
            ).scalars().all()
            for p in perms:
                db.add(RBACRolePermission(role_id=role.id, permission_id=p.id))
            from core.security import hash_password

            ed_user = User(
                email="vault_editor@phase2.test",
                name="基础维护员",
                role="member",
                password_hash=hash_password("EditorPass#2026"),
                is_active=True,
            )
            db.add(ed_user)
            await db.flush()
            db.add(RBACUserRole(user_id=ed_user.id, role_id=role.id))
            await db.commit()

        ed_token, _ = await self._login("vault_editor@phase2.test", "EditorPass#2026")
        ed_headers = {"Authorization": f"Bearer {ed_token}"}
        ed_prof = (await self.client.get(f"/api/company/profiles/{pid}", headers=ed_headers)).json()["profile"]
        self.assertIn("****", ed_prof["bank_account"])

        # 篡改 bank_account 必须 403
        tamper = dict(ed_prof)
        tamper["bank_account"] = "6222999988887777666"
        tamper_r = await self.client.put(f"/api/company/profiles/{pid}", headers=ed_headers, json=tamper)
        self.assertEqual(tamper_r.status_code, 403)

        # 回传脱敏值改公开字段允许 200，且 bank_account 保持原明文
        safe_upd = dict(ed_prof)
        safe_upd["phone"] = "010-88886666"
        safe_r = await self.client.put(f"/api/company/profiles/{pid}", headers=ed_headers, json=safe_upd)
        self.assertEqual(safe_r.status_code, 200, safe_r.text)
        admin_check = (await self.client.get(f"/api/company/profiles/{pid}", headers=admin_headers)).json()["profile"]
        self.assertEqual(admin_check["bank_account"], "6222020200012345678")

        # 证照有效期非法格式 / 非法日期拒绝 400
        png_bytes = _make_valid_png_bytes()
        for bad_exp in ("abc", "2026-02-31"):
            r_bad_exp = await self.client.post(
                f"/api/company/profiles/{pid}/assets",
                headers=admin_headers,
                data={"slot_key": "business_license", "expires_at": bad_exp},
                files={"file": ("lic.png", png_bytes, "image/png")},
            )
            self.assertEqual(r_bad_exp.status_code, 400, f"expected 400 for {bad_exp}, got {r_bad_exp.text}")

        # 损坏 PDF 与加密 PDF 返回 400 而非 500
        r_corrupt = await self.client.post(
            f"/api/company/profiles/{pid}/assets",
            headers=admin_headers,
            data={"slot_key": "business_license", "expires_at": "2030-12-31"},
            files={"file": ("broken.pdf", b"%PDF-1.4\nnot-a-valid-pdf-stream", "application/pdf")},
        )
        self.assertEqual(r_corrupt.status_code, 400, r_corrupt.text)

        r_enc = await self.client.post(
            f"/api/company/profiles/{pid}/assets",
            headers=admin_headers,
            data={"slot_key": "business_license", "expires_at": "长期"},
            files={"file": ("locked.pdf", _make_encrypted_pdf_bytes(), "application/pdf")},
        )
        self.assertEqual(r_enc.status_code, 400, r_enc.text)
        self.assertIn("加密", r_enc.json()["detail"])

    async def test_ssrf_illustration_guard_and_skills_execute_permission(self) -> None:
        # SSRF 内网/元数据/本地协议拦截
        for bad_url in (
            "http://127.0.0.1:8000/secret.png",
            "http://169.254.169.254/latest/meta-data/",
            "http://10.0.0.1/internal.png",
            "http://localhost:8000/img.png",
            "file:///etc/passwd",
        ):
            saved = await _save_illustration_data("proj-ssrf", "ch-1", {"image_url": bad_url})
            self.assertIsNone(saved, f"SSRF URL should be rejected: {bad_url}")

        # 非图片 base64 拒绝落盘
        bad_b64 = base64.b64encode(b"<html>not an image</html>").decode("ascii")
        self.assertIsNone(await _save_illustration_data("proj-ssrf", "ch-1", {"base64": bad_b64}))

        # 合法 PNG base64 成功落盘
        good_b64 = base64.b64encode(_make_valid_png_bytes()).decode("ascii")
        good_path = await _save_illustration_data("proj-ssrf", "ch-1", {"base64": good_b64})
        self.assertIsNotNone(good_path)
        self.assertTrue(good_path.exists())

        # /api/skills/{skill_name}/execute 需要 settings.agent 权限
        admin_token, _ = await self._login("admin@phase2.test", "AdminStrong#2026")
        admin_headers = {"Authorization": f"Bearer {admin_token}"}
        _, member_headers = await self._create_member(admin_headers)

        r_member = await self.client.post(
            "/api/skills/selfcheck_list/execute",
            headers=member_headers,
            json={"check_results": {}},
        )
        self.assertEqual(r_member.status_code, 403, r_member.text)

        r_admin = await self.client.post(
            "/api/skills/selfcheck_list/execute",
            headers=admin_headers,
            json={"check_results": {}},
        )
        self.assertEqual(r_admin.status_code, 200, r_admin.text)
        self.assertTrue(r_admin.json()["success"])

    # ==================== Workstream 4: RAG, Knowledge, Check, Format, AI Image, 500, MCP ====================

    async def test_rag_empty_query_tokenizer_embedder_and_kb_documents_api(self) -> None:
        # 1. VectorStore 空集合与小集合 query 不报 500/ValueError
        vs = VectorStore(persist_dir=str(get_settings().get_chroma_dir()))
        col_empty = "test_empty_col"
        empty_res = await vs.query(col_empty, [0.1, 0.2, 0.3], top_k=15)
        self.assertEqual(empty_res["documents"], [[]])

        col_small = "test_small_col"
        await vs.add_documents(
            collection_name=col_small,
            ids=["c1", "c2"],
            texts=["文档一片段一", "文档一片段二"],
            embeddings=[[1.0, 0.0, 0.0], [0.9, 0.1, 0.0]],
            metadatas=[{"source": "资质手册.pdf", "kb_id": "kb-1"}, {"source": "资质手册.pdf", "kb_id": "kb-1"}],
        )
        small_res = await vs.query(col_small, [1.0, 0.0, 0.0], top_k=15)
        self.assertEqual(len(small_res["documents"][0]), 2)

        # 2. HybridRetriever._tokenize 保留英文与标准编号
        retriever = HybridRetriever(vector_store=vs, embedder=Embedder({"api_key": "sk-test"}))
        tokens = retriever._tokenize("ISO9001 质量管理 GB/T19001-2016")
        self.assertIn("iso9001", tokens)
        self.assertIn("gb/t19001-2016", tokens)
        self.assertIn("质", tokens)

        # 3. Embedder 未配置 API Key 直接抛 EmbeddingError(http_status=400)
        emb_no_key = Embedder({"api_key": ""})
        with self.assertRaises(EmbeddingError) as ctx_emb:
            await emb_no_key.embed(["测试文本"])
        self.assertEqual(ctx_emb.exception.http_status, 400)
        self.assertIn("尚未配置", str(ctx_emb.exception))

        # 4. Knowledge API: GET / DELETE /{kb_id}/documents
        admin_token, _ = await self._login("admin@phase2.test", "AdminStrong#2026")
        admin_headers = {"Authorization": f"Bearer {admin_token}"}
        _, member_headers = await self._create_member(admin_headers)

        create_kb = await self.client.post(
            "/api/knowledge/",
            headers=admin_headers,
            json={"name": "公共资料库"},
        )
        self.assertEqual(create_kb.status_code, 200, create_kb.text)
        kb_id = create_kb.json()["id"]
        kb_col = create_kb.json()["collection_name"]

        # 写入两篇文档切片并同步 doc_count
        await vs.add_documents(
            collection_name=kb_col,
            ids=["d1", "d2", "d3"],
            texts=["A1", "A2", "B1"],
            embeddings=[[1.0, 0.0], [0.9, 0.1], [0.0, 1.0]],
            metadatas=[
                {"source": "公司简介.docx", "kb_id": kb_id},
                {"source": "公司简介.docx", "kb_id": kb_id},
                {"source": "案例集.pdf", "kb_id": kb_id},
            ],
        )
        async with async_session()() as db:
            kb_row = (await db.execute(select(KnowledgeBase).where(KnowledgeBase.id == kb_id))).scalar_one()
            kb_row.doc_count = 3
            await db.commit()

        # 普通成员可读文档清单
        r_docs = await self.client.get(f"/api/knowledge/{kb_id}/documents", headers=member_headers)
        self.assertEqual(r_docs.status_code, 200, r_docs.text)
        docs_map = {d["doc_name"]: d["chunks_count"] for d in r_docs.json()["documents"]}
        self.assertEqual(docs_map, {"公司简介.docx": 2, "案例集.pdf": 1})

        # 普通成员删除文档必须 403
        r_del_member = await self.client.delete(
            f"/api/knowledge/{kb_id}/documents",
            headers=member_headers,
            params={"doc_name": "公司简介.docx"},
        )
        self.assertEqual(r_del_member.status_code, 403)

        # 管理员删除单篇文档成功并更新 doc_count
        r_del_admin = await self.client.delete(
            f"/api/knowledge/{kb_id}/documents",
            headers=admin_headers,
            params={"doc_name": "公司简介.docx"},
        )
        self.assertEqual(r_del_admin.status_code, 200, r_del_admin.text)
        self.assertEqual(r_del_admin.json()["deleted_chunks"], 2)
        self.assertEqual(r_del_admin.json()["doc_count"], 1)

        # 删除不存在文档返回 404
        r_del_missing = await self.client.delete(
            f"/api/knowledge/{kb_id}/documents",
            headers=admin_headers,
            params={"doc_name": "不存在.pdf"},
        )
        self.assertEqual(r_del_missing.status_code, 404)

    async def test_check_corrupt_pdf_full_check_failure_and_report_id_export(self) -> None:
        admin_token, admin_user = await self._login("admin@phase2.test", "AdminStrong#2026")
        admin_headers = {"Authorization": f"Bearer {admin_token}"}

        # 1. 损坏 PDF 与加密 PDF 上传检查返回 400 而非 500
        r_corrupt = await self.client.post(
            "/api/check/upload-check",
            headers=admin_headers,
            data={"check_type": "consistency"},
            files={"bid_file": ("broken.pdf", b"%PDF-1.4\ncorrupted-bytes", "application/pdf")},
        )
        self.assertEqual(r_corrupt.status_code, 400, r_corrupt.text)

        r_encrypted = await self.client.post(
            "/api/check/upload-check",
            headers=admin_headers,
            data={"check_type": "consistency"},
            files={"bid_file": ("locked.pdf", _make_encrypted_pdf_bytes(), "application/pdf")},
        )
        self.assertEqual(r_encrypted.status_code, 400, r_encrypted.text)
        self.assertIn("加密", r_encrypted.json()["detail"])

        # 2. _run_full_check_background 遇到致命配置错误立即中止且 success=False
        tm = TaskManager.instance()
        fake_task_fail = tm.create_task("full_check", owner_id=str(admin_user["id"]), project_id=None)

        class _FatalSkill:
            calls = 0

            async def safe_execute(self, ctx):
                _FatalSkill.calls += 1
                return SkillResult(
                    success=False,
                    error="尚未配置对话模型 API Key，请由管理员前往「平台设置 → 模型配置」填写后再试",
                )

        with patch("services.routers.check.instantiate_check_skill", return_value=_FatalSkill()):
            fail_payload = await _run_full_check_background(
                fake_task_fail,
                project_id=None,
                project_name="测试项目",
                user_id=str(admin_user["id"]),
                tender_text="招标正文",
                bid_text="投标正文",
                analysis_ctx={},
                manual_confirmed_ids=[],
                gateway=None,
            )
        self.assertFalse(fail_payload["success"])
        self.assertIn("尚未配置", fail_payload.get("error") or "")
        self.assertEqual(_FatalSkill.calls, 1)

        # 3. 全面检查成功时落库汇总报告并返回顶层 report_id，且可导出为含中文 PDF（含 china-ss 兜底）
        proj_r = await self.client.post(
            "/api/projects/",
            headers=admin_headers,
            params={"name": "全面体检导出验证项目"},
        )
        self.assertEqual(proj_r.status_code, 200, proj_r.text)
        proj_body = proj_r.json()
        project_id = proj_body.get("project_id") or proj_body.get("id")
        self.assertTrue(project_id, proj_body)

        fake_task_ok = tm.create_task("full_check", owner_id=str(admin_user["id"]), project_id=project_id)

        class _OkSkill:
            async def safe_execute(self, ctx):
                return SkillResult(
                    success=True,
                    data={
                        "risk_level": "low",
                        "has_critical_issues": False,
                        "checks": [{"check_name": "基础校验", "status": "pass", "detail": "符合招标要求"}],
                    },
                )

        with patch("services.routers.check.instantiate_check_skill", return_value=_OkSkill()):
            ok_payload = await _run_full_check_background(
                fake_task_ok,
                project_id=project_id,
                project_name="全面体检导出验证项目",
                user_id=str(admin_user["id"]),
                tender_text="招标正文内容",
                bid_text="投标正文内容",
                analysis_ctx={},
                manual_confirmed_ids=[],
                gateway=None,
            )
        self.assertTrue(ok_payload["success"])
        report_id = ok_payload.get("report_id")
        self.assertTrue(report_id)

        # 导出 PDF 并测试零系统字体时的 china-ss 兜底路径
        with patch("services.check.skills.check_report_export_skill._find_cjk_font", return_value=None):
            pdf_r = await self.client.get(
                f"/api/check/{project_id}/reports/{report_id}/export?format=pdf",
                headers=admin_headers,
            )
        self.assertEqual(pdf_r.status_code, 200, pdf_r.text)
        self.assertTrue(pdf_r.content.startswith(b"%PDF-"))
        self.assertGreater(len(pdf_r.content), 500)

    async def test_format_validation_disabled_agent_and_ai_image_and_500_and_mcp(self) -> None:
        admin_token, _ = await self._login("admin@phase2.test", "AdminStrong#2026")
        admin_headers = {"Authorization": f"Bearer {admin_token}"}

        # 1. format_doc: 拒绝非 .docx 与伪造扩展名文件（返回清晰中文 400）
        r_bad_ext = await self.client.post(
            "/api/format/format",
            headers=admin_headers,
            files={"file": ("legacy.doc", b"not-a-docx", "application/msword")},
        )
        self.assertEqual(r_bad_ext.status_code, 400)
        self.assertIn(".docx", r_bad_ext.json()["detail"])

        r_fake_docx = await self.client.post(
            "/api/format/check-format",
            headers=admin_headers,
            files={"file": ("fake.docx", b"plain text pretending to be docx", "application/octet-stream")},
        )
        self.assertEqual(r_fake_docx.status_code, 400)
        self.assertIn("有效", r_fake_docx.json()["detail"])

        # 2. 停用 format Agent 后，纯本地 check-format 仍可正常执行（不再误报 409）
        async with async_session()() as db:
            db.add(AgentConfig(name="format", workflow_dsl={}, skills=[], config={}, enabled=False))
            await db.commit()

        r_local_ok = await self.client.post(
            "/api/format/check-format",
            headers=admin_headers,
            files={"file": ("valid.docx", _make_valid_docx_bytes(), "application/vnd.openxmlformats-officedocument.wordprocessingml.document")},
        )
        self.assertEqual(r_local_ok.status_code, 200, r_local_ok.text)
        self.assertTrue(r_local_ok.json()["success"])

        # 3. AI Image 同步接口：配置缺失 -> 400；上游异常 -> 502（均非 500）
        with patch(
            "services.generate.skills.ai_image_skill.AiImageSkill.safe_execute",
            new=AsyncMock(return_value=SkillResult(success=False, error="尚未配置生图模型 API Key，请先配置")),
        ):
            r_img_400 = await self.client.post(
                "/api/ai-image/generate",
                headers=admin_headers,
                json={"prompt": "系统架构图"},
            )
        self.assertEqual(r_img_400.status_code, 400, r_img_400.text)

        with patch(
            "services.generate.skills.ai_image_skill.AiImageSkill.safe_execute",
            new=AsyncMock(return_value=SkillResult(success=False, error="upstream provider 503 service unavailable")),
        ):
            r_img_502 = await self.client.post(
                "/api/ai-image/generate",
                headers=admin_headers,
                json={"prompt": "系统架构图"},
            )
        self.assertEqual(r_img_502.status_code, 502, r_img_502.text)

        # 4. global_exception_handler 在 debug=False 时不泄露原始异常与堆栈
        fake_req = SimpleNamespace(method="GET", url=SimpleNamespace(path="/api/boom"))
        resp_500 = await global_exception_handler(fake_req, RuntimeError("SENSITIVE_DB_SECRET_12345"))
        payload_500 = json.loads(resp_500.body.decode("utf-8"))
        self.assertEqual(resp_500.status_code, 500)
        self.assertTrue(payload_500.get("error_id"))
        self.assertIsNone(payload_500.get("error"))
        self.assertIsNone(payload_500.get("traceback"))
        self.assertNotIn("SENSITIVE_DB_SECRET_12345", json.dumps(payload_500))

        # 5. MCP 异常包装：AgentDisabledError / LLMGatewayError 转为结构化中文 JSON
        from services.mcp import server as mcp_server

        @_mcp_wrap_target := mcp_server._mcp_safe_async_tool
        async def _raise_disabled():
            raise AgentDisabledError("interpret", "招标解读Agent")

        out_disabled = json.loads(await _raise_disabled())
        self.assertEqual(out_disabled["code"], "AGENT_DISABLED")
        self.assertIn("已", out_disabled["error"])

        @_mcp_wrap_target
        async def _raise_llm():
            raise LLMGatewayError("尚未配置对话模型 API Key", code="unconfigured", fatal=True)

        out_llm = json.loads(await _raise_llm())
        self.assertEqual(out_llm["code"], "unconfigured")
        self.assertIn("尚未配置", out_llm["error"])


if __name__ == "__main__":
    unittest.main()
