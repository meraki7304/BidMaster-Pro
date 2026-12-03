"""C4 需求书填充多轮定向 AI 优化重填与版本回退回归测试（兼容 unittest 与 pytest）。

覆盖：
1. 初填（v1）-> 人工手改字段 A 应用保存（v2）-> 仅针对字段 B 调 refill-fields 带指令（v3）：
   - 验证仅目标字段 B 被送往 AI 并更新，字段 A 的人工修改值 100% 锁定不被覆盖（即使 LLM 越界返回字段 A 也拦截）；
   - 验证物理输出 .docx 同时包含字段 A 人工值与字段 B 优化值，原合并单元格/底纹无损；
   - 验证 GET /sessions/{sid}/versions 与 POST /restore 回退至 v2 后，字段值与物理 .docx 准确恢复为 v2，且 v3 仍保留可切回。
2. refill-fields 附带 current_values 先同步锁定未保存手改值 + restore 回退前自动保护未保存修改为独立快照。
3. 版本栈 20 轮上限裁剪 + 无 LLM 配置时本地字数精简规则优雅回退。
4. 跨用户 session_id 访问（refill-fields / versions / restore）返回 403、不存在会话返回 404，以及无 company.sensitive 权限时敏感字段绝不泄露/外发 LLM。
"""
from __future__ import annotations

import io
import json
import os
import tempfile
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import patch

import httpx
from docx import Document

from core.rag_engine.vector_store import VectorStore
from core.settings import get_settings, reset_settings
from services.database import async_session, close_db, init_db
from services.main import app
from services.models import CompanyAsset, CompanyProfile, KnowledgeBase, User, UserSession
from services.routers import auth as auth_router
from services.routers import knowledge as knowledge_router
from services.routers.rbac import seed_rbac_defaults
from tests.test_template_filler import (
    _SpyLLMGateway,
    _build_realistic_template_docx,
    _get_cell_grid_span,
    _get_cell_shading_fill,
)


def _extract_json_array_after_marker(text: str, marker: str) -> list[dict]:
    idx = text.rfind(marker)
    if idx == -1:
        return []
    tail = text[idx + len(marker) :]
    end_idx = tail.rfind("]")
    if end_idx == -1:
        return []
    return json.loads(tail[: end_idx + 1])


class TemplateFillerIterativeTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self._orig_env = os.environ.copy()
        self._tmp_dir = tempfile.TemporaryDirectory()
        root = Path(self._tmp_dir.name)

        os.environ["BMP_DEBUG"] = "false"
        os.environ["BMP_DB_TYPE"] = "sqlite"
        os.environ["BMP_DATA_DIR"] = str(root)
        os.environ["BMP_SQLITE_PATH"] = str(root / "test_template_filler_c4.db")
        os.environ["BMP_AUTH_ENABLED"] = "false"
        os.environ["BMP_DISABLE_NEWS_SCHEDULER"] = "1"

        await close_db()
        reset_settings()
        knowledge_router.reset_vector_store()
        auth_router.reset_login_rate_limits()
        await init_db()
        async with async_session()() as db:
            await seed_rbac_defaults(db)

        self.client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://testserver",
        )

    async def asyncTearDown(self) -> None:
        await self.client.aclose()
        await close_db()
        knowledge_router.reset_vector_store()
        os.environ.clear()
        os.environ.update(self._orig_env)
        reset_settings()
        auth_router.reset_login_rate_limits()
        self._tmp_dir.cleanup()

    async def _seed_company_vault(self) -> CompanyProfile:
        async with async_session()() as db:
            profile = CompanyProfile(
                name="星辰智联科技有限公司",
                short_name="星辰智联",
                credit_code="91110108MA01ABCD99",
                registered_capital="5000万元人民币",
                established_date="2018-06-15",
                company_type="有限责任公司",
                registered_address="北京市海淀区中关村软件园二期18号楼",
                phone="010-88886666",
                email="bid@starlink-tech.cn",
                bank_name="中国工商银行北京海淀支行",
                bank_account="6222020200012345678",
                legal_rep_name="张明远",
                legal_rep_title="董事长兼总经理",
                legal_rep_phone="13800001111",
                legal_rep_id_no="110101198001011234",
                authorized_rep_name="李思涵",
                authorized_rep_title="政企事业部总监",
                authorized_rep_phone="13900002222",
                authorized_rep_id_no="310101199002025678",
                is_default=True,
            )
            db.add(profile)
            await db.flush()
            db.add(
                CompanyAsset(
                    profile_id=profile.id,
                    slot_key="iso_27001",
                    title="ISO27001信息安全管理体系认证证书",
                    cert_no="ISO27001-2025-GOV01",
                    issued_by="中国网络安全审查认证中心",
                    issue_date="2024-03-01",
                    expires_at="2027-02-28",
                    is_sensitive=False,
                )
            )
            await db.commit()
            await db.refresh(profile)
            return profile

    async def _seed_knowledge_bases(self) -> None:
        vs = VectorStore(persist_dir=str(get_settings().get_chroma_dir()))
        async with async_session()() as db:
            db.add(
                KnowledgeBase(
                    name="产品库",
                    doc_count=2,
                    embedding_model="fake-emb",
                    collection_name="kb_c4_prod",
                )
            )
            await db.commit()

        await vs.add_documents(
            collection_name="kb_c4_prod",
            ids=["p1", "p2"],
            texts=[
                (
                    "星辰政企云数据中台 V5.0 技术白皮书：\n"
                    "- 并发处理能力：支持50000并发连接，平均响应延迟小于15ms，已通过等保三级与政企云安全认证。\n"
                    "- 售后服务响应时间：提供7×24小时技术支持，30分钟内远程响应，4小时内到达现场。"
                ),
                "政企云安全资质说明：具备等保三级、ISO27001信息安全管理体系认证与信创适配证书。",
            ],
            embeddings=[[1.0, 0.0, 0.0], [0.0, 1.0, 0.0]],
            metadatas=[
                {"source": "政企云白皮书.docx", "kb_id": "prod"},
                {"source": "安全资质清单.docx", "kb_id": "prod"},
            ],
        )

    async def test_iterative_refill_locks_manual_edits_and_restores_versions_losslessly(
        self,
    ) -> None:
        """v1 初填 -> v2 手改字段 A -> v3 定向 AI 重填字段 B（锁定 A）-> 回退 v2 验证字段与物理 docx 一致。"""
        await self._seed_company_vault()
        await self._seed_knowledge_bases()
        docx_bytes = _build_realistic_template_docx()

        # ── Step 1：初填（v1）──
        initial_spy = _SpyLLMGateway(configured=True)

        async def _initial_collect(messages: list[dict], **kwargs) -> dict:
            initial_spy.captured_messages.append(messages)
            payload = _extract_json_array_after_marker(
                messages[-1]["content"], "【待填字段列表（JSON）】\n"
            )
            out = []
            for item in payload:
                fid = item["field_id"]
                lbl = item["label"]
                if "并发处理能力 - 我方响应" in lbl:
                    out.append(
                        {
                            "field_id": fid,
                            "found": True,
                            "value": "支持50000并发连接，平均响应延迟小于15ms，满足招标要求",
                            "source": "知识库",
                            "evidence": "政企云白皮书.docx",
                        }
                    )
                elif "售后服务响应时间 - 我方响应" in lbl:
                    out.append(
                        {
                            "field_id": fid,
                            "found": True,
                            "value": "提供7×24小时技术支持，30分钟内远程响应，4小时内到场",
                            "source": "知识库",
                            "evidence": "政企云白皮书.docx",
                        }
                    )
                else:
                    out.append({"field_id": fid, "found": False, "value": ""})
            return {"results": out}

        initial_spy.collect_json = _initial_collect  # type: ignore[assignment]

        with patch("services.template_filler.matcher.get_llm_gateway", return_value=initial_spy):
            r_v1 = await self.client.post(
                "/api/template-filler/analyze-and-fill",
                files={
                    "file": (
                        "需求响应模板.docx",
                        docx_bytes,
                        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                    )
                },
                data={"kb_names": json.dumps(["产品库"], ensure_ascii=False)},
            )
        self.assertEqual(r_v1.status_code, 200, r_v1.text)
        v1 = r_v1.json()
        sid = v1["session_id"]
        self.assertEqual(v1["current_version_no"], 1)
        self.assertEqual(v1["version_count"], 1)
        self.assertEqual(len(v1["versions"]), 1)
        self.assertEqual(v1["versions"][0]["source"], "initial")

        fields_v1 = {f["label"]: f for f in v1["fields"]}
        field_a = fields_v1["项目名称"]
        field_b = fields_v1["并发处理能力 - 我方响应"]
        fid_a = field_a["field_id"]
        fid_b = field_b["field_id"]
        v1_b_val = field_b["filled_value"]
        self.assertEqual(v1_b_val, "支持50000并发连接，平均响应延迟小于15ms，满足招标要求")

        # ── Step 2：人工手改字段 A 应用保存（v2）──
        manual_a_value = "2026年省级政企云安全底座升级项目（人工终审版）"
        r_v2 = await self.client.post(
            "/api/template-filler/apply-edits",
            json={
                "session_id": sid,
                "updates": {fid_a: manual_a_value},
            },
        )
        self.assertEqual(r_v2.status_code, 200, r_v2.text)
        v2 = r_v2.json()
        self.assertEqual(v2["current_version_no"], 2)
        self.assertEqual(v2["version_count"], 2)
        v2_version_id = v2["current_version_id"]
        self.assertEqual(v2["versions"][-1]["source"], "manual_edit")
        self.assertEqual(v2["versions"][-1]["changed_field_ids"], [fid_a])
        self.assertEqual(v2["versions"][-1]["values_snapshot"][fid_a], manual_a_value)

        # ── Step 3：仅针对字段 B 调 refill-fields 带优化指令（v3），并模拟 LLM 试图越界改写字段 A ──
        refill_instruction = "精简至35字以内，突出政企云安全资质"
        ai_b_new_value = "支持5万并发（延迟<15ms），具备等保三级与ISO27001政企云安全资质"
        refill_spy = _SpyLLMGateway(configured=True)

        async def _refill_collect(messages: list[dict], **kwargs) -> dict:
            refill_spy.captured_messages.append(messages)
            user_prompt = messages[-1]["content"]
            sent_targets = _extract_json_array_after_marker(
                user_prompt, "【待定向优化字段列表（JSON）】\n"
            )
            # 断言：只把字段 B 送给 LLM，绝未把字段 A 或敏感字段送进待优化列表
            self.assertEqual([item["field_id"] for item in sent_targets], [fid_b])
            self.assertIn(refill_instruction, user_prompt)
            # 故意在 LLM 返回中混入未授权的 fid_a，验证后端锁定层 100% 拒绝覆盖
            return {
                "results": [
                    {
                        "field_id": fid_b,
                        "found": True,
                        "value": ai_b_new_value,
                        "source": "AI定向优化",
                        "evidence": "依据政企云白皮书与安全资质清单精简优化",
                    },
                    {
                        "field_id": fid_a,
                        "found": True,
                        "value": "LLM试图越权篡改字段A",
                        "source": "AI定向优化",
                        "evidence": "越权测试",
                    },
                ]
            }

        refill_spy.collect_json = _refill_collect  # type: ignore[assignment]

        with patch("services.template_filler.matcher.get_llm_gateway", return_value=refill_spy):
            r_v3 = await self.client.post(
                "/api/template-filler/refill-fields",
                json={
                    "session_id": sid,
                    "field_ids": [fid_b],
                    "instruction": refill_instruction,
                    "kb_names": ["产品库"],
                },
            )
        self.assertEqual(r_v3.status_code, 200, r_v3.text)
        v3 = r_v3.json()
        self.assertEqual(v3["current_version_no"], 3)
        self.assertEqual(v3["version_count"], 3)
        self.assertEqual(v3["refilled_field_ids"], [fid_b])
        self.assertEqual(v3["locked_field_count"], len(v3["fields"]) - 1)
        self.assertEqual(v3["versions"][-1]["source"], "ai_refill")
        self.assertEqual(v3["versions"][-1]["changed_field_ids"], [fid_b])

        # 验证隐私红线：发往 LLM 的消息中绝不包含任何敏感身份证/银行账号明文
        sent_dump = json.dumps(refill_spy.captured_messages, ensure_ascii=False)
        self.assertNotIn("110101198001011234", sent_dump)
        self.assertNotIn("310101199002025678", sent_dump)
        self.assertNotIn("6222020200012345678", sent_dump)

        v3_map = {f["field_id"]: f for f in v3["fields"]}
        self.assertEqual(v3_map[fid_b]["filled_value"], ai_b_new_value)
        self.assertEqual(v3_map[fid_b]["source"], "AI定向优化")
        # 字段 A 的人工修改值与来源 100% 锁定未被覆盖
        self.assertEqual(v3_map[fid_a]["filled_value"], manual_a_value)
        self.assertEqual(v3_map[fid_a]["source"], "人工编辑")

        # 下载 v3 物理 .docx 并核验内容与格式无损
        dl_v3 = await self.client.get("/api/template-filler/download", params={"session_id": sid})
        self.assertEqual(dl_v3.status_code, 200)
        doc_v3 = Document(io.BytesIO(dl_v3.content))
        self.assertIn(manual_a_value, doc_v3.paragraphs[1].text)
        self.assertEqual(doc_v3.tables[1].cell(1, 3).text.strip(), ai_b_new_value)
        self.assertEqual(_get_cell_grid_span(doc_v3.tables[0].cell(0, 0)), 4)
        self.assertEqual(_get_cell_shading_fill(doc_v3.tables[0].cell(0, 0)), "D9E2F3")

        # ── Step 4：查询版本历史 ──
        r_vers = await self.client.get(f"/api/template-filler/sessions/{sid}/versions")
        self.assertEqual(r_vers.status_code, 200, r_vers.text)
        vers_data = r_vers.json()
        self.assertEqual(vers_data["session_id"], sid)
        self.assertEqual(vers_data["current_version_no"], 3)
        self.assertEqual(vers_data["version_count"], 3)
        self.assertEqual([v["source"] for v in vers_data["versions"]], ["initial", "manual_edit", "ai_refill"])

        # ── Step 5：一键回退到 v2，断言字段值与下载物理 .docx 准确恢复为 v2 ──
        r_restore = await self.client.post(
            f"/api/template-filler/sessions/{sid}/versions/{v2_version_id}/restore"
        )
        self.assertEqual(r_restore.status_code, 200, r_restore.text)
        restored = r_restore.json()
        self.assertEqual(restored["current_version_id"], v2_version_id)
        self.assertEqual(restored["current_version_no"], 2)
        # v3 仍安全保留在版本栈中（可随时切回）
        self.assertEqual(restored["version_count"], 3)

        restored_map = {f["field_id"]: f for f in restored["fields"]}
        self.assertEqual(restored_map[fid_a]["filled_value"], manual_a_value)
        self.assertEqual(restored_map[fid_a]["source"], "人工编辑")
        self.assertEqual(restored_map[fid_b]["filled_value"], v1_b_val)
        self.assertEqual(restored_map[fid_b]["source"], "知识库")

        dl_v2 = await self.client.get("/api/template-filler/download", params={"session_id": sid})
        self.assertEqual(dl_v2.status_code, 200)
        doc_v2 = Document(io.BytesIO(dl_v2.content))
        self.assertIn(manual_a_value, doc_v2.paragraphs[1].text)
        self.assertEqual(doc_v2.tables[1].cell(1, 3).text.strip(), v1_b_val)
        self.assertNotIn(ai_b_new_value, doc_v2.tables[1].cell(1, 3).text)

    async def test_refill_syncs_current_values_and_restore_auto_protects_unsaved_edits(
        self,
    ) -> None:
        """验证 refill-fields 先同步锁定未保存 current_values，以及 restore 前自动保护未保存修改。"""
        await self._seed_company_vault()
        await self._seed_knowledge_bases()
        docx_bytes = _build_realistic_template_docx()

        offline_spy = _SpyLLMGateway(configured=False)
        with patch("services.template_filler.matcher.get_llm_gateway", return_value=offline_spy):
            r_init = await self.client.post(
                "/api/template-filler/analyze-and-fill",
                files={
                    "file": (
                        "同步保护测试.docx",
                        docx_bytes,
                        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                    )
                },
            )
        self.assertEqual(r_init.status_code, 200, r_init.text)
        v1 = r_init.json()
        sid = v1["session_id"]
        v1_id = v1["current_version_id"]
        by_label = {f["label"]: f for f in v1["fields"]}
        fid_proj = by_label["项目名称"]["field_id"]
        fid_conc = by_label["并发处理能力 - 我方响应"]["field_id"]

        # 不先调 apply-edits，直接通过 current_values 传入前端未保存的「项目名称」手改值，同时 AI 重填并发响应
        unsaved_proj = "前端未保存手改项目名称"
        spy = _SpyLLMGateway(
            responses=[
                {
                    "results": [
                        {
                            "field_id": fid_conc,
                            "found": True,
                            "value": "支持5万高并发，低延迟<15ms",
                            "source": "AI定向优化",
                            "evidence": "白皮书要点提炼",
                        }
                    ]
                }
            ],
            configured=True,
        )
        with patch("services.template_filler.matcher.get_llm_gateway", return_value=spy):
            r_refill = await self.client.post(
                "/api/template-filler/refill-fields",
                json={
                    "session_id": sid,
                    "field_ids": [fid_conc],
                    "instruction": "精简表述",
                    "current_values": {fid_proj: unsaved_proj},
                },
            )
        self.assertEqual(r_refill.status_code, 200, r_refill.text)
        v2 = r_refill.json()
        v2_map = {f["field_id"]: f for f in v2["fields"]}
        self.assertEqual(v2_map[fid_proj]["filled_value"], unsaved_proj)
        self.assertEqual(v2_map[fid_proj]["source"], "人工编辑")
        self.assertEqual(v2_map[fid_conc]["filled_value"], "支持5万高并发，低延迟<15ms")

        # 回退到 v1 时附带新的未保存修改，验证系统自动将其存为保护版本后再恢复 v1
        unsaved_before_restore = "回退前刚敲的草稿名称"
        r_rest = await self.client.post(
            f"/api/template-filler/sessions/{sid}/versions/{v1_id}/restore",
            json={"current_values": {fid_proj: unsaved_before_restore}},
        )
        self.assertEqual(r_rest.status_code, 200, r_rest.text)
        rest = r_rest.json()
        self.assertEqual(rest["current_version_id"], v1_id)
        self.assertEqual(rest["current_version_no"], 1)
        # 应自动追加了一轮保护快照（共 3 轮：v1 初填、v2 AI优化、v3 回退前保护）
        self.assertEqual(rest["version_count"], 3)
        protected_ver = rest["versions"][-1]
        self.assertEqual(protected_ver["values_snapshot"][fid_proj], unsaved_before_restore)
        self.assertIn("自动保护", protected_ver["note"])
        # 当前工作态已恢复为 v1（项目名称为空）
        rest_map = {f["field_id"]: f for f in rest["fields"]}
        self.assertEqual(rest_map[fid_proj]["filled_value"], "")

        # 再回退到自动保护快照，未保存草稿完整找回
        r_recover = await self.client.post(
            f"/api/template-filler/sessions/{sid}/versions/{protected_ver['version_id']}/restore"
        )
        self.assertEqual(r_recover.status_code, 200, r_recover.text)
        rec_map = {f["field_id"]: f for f in r_recover.json()["fields"]}
        self.assertEqual(rec_map[fid_proj]["filled_value"], unsaved_before_restore)

    async def test_version_cap_20_and_offline_local_fallback(self) -> None:
        """验证版本栈最多保留 20 轮，以及无 LLM 时本地字数精简规则可独立工作。"""
        await self._seed_company_vault()
        await self._seed_knowledge_bases()
        docx_bytes = _build_realistic_template_docx()

        offline_spy = _SpyLLMGateway(configured=False)
        with patch("services.template_filler.matcher.get_llm_gateway", return_value=offline_spy):
            r_init = await self.client.post(
                "/api/template-filler/analyze-and-fill",
                files={
                    "file": (
                        "版本上限测试.docx",
                        docx_bytes,
                        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                    )
                },
            )
            self.assertEqual(r_init.status_code, 200, r_init.text)
            data = r_init.json()
            sid = data["session_id"]
            by_label = {f["label"]: f for f in data["fields"]}
            fid_proj = by_label["项目名称"]["field_id"]
            fid_conc = by_label["并发处理能力 - 我方响应"]["field_id"]

            # 连续执行 22 次人工修改（加上初填共 23 轮），验证最多保留最近 20 轮
            for i in range(1, 23):
                r_edit = await self.client.post(
                    "/api/template-filler/apply-edits",
                    json={"session_id": sid, "updates": {fid_proj: f"迭代项目名第{i}版"}},
                )
                self.assertEqual(r_edit.status_code, 200)

            r_vers = await self.client.get(f"/api/template-filler/sessions/{sid}/versions")
            self.assertEqual(r_vers.status_code, 200)
            vers_payload = r_vers.json()
            self.assertEqual(vers_payload["version_count"], 20)
            self.assertEqual(len(vers_payload["versions"]), 20)
            self.assertEqual(vers_payload["versions"][-1]["version_no"], 23)
            self.assertEqual(vers_payload["versions"][0]["version_no"], 4)

            # 无 LLM 场景下对较长字段执行 "精简至18字以内" 规则回退
            r_local = await self.client.post(
                "/api/template-filler/refill-fields",
                json={
                    "session_id": sid,
                    "field_ids": [fid_conc],
                    "instruction": "精简至18字以内",
                },
            )
            self.assertEqual(r_local.status_code, 200, r_local.text)
            local_map = {f["field_id"]: f for f in r_local.json()["fields"]}
            self.assertLessEqual(len(local_map[fid_conc]["filled_value"]), 18)
            self.assertGreater(len(local_map[fid_conc]["filled_value"]), 0)
            # 非目标字段依然锁定不变
            self.assertEqual(local_map[fid_proj]["filled_value"], "迭代项目名第22版")

    async def test_cross_user_isolation_and_sensitive_permission_guard(self) -> None:
        """团队鉴权模式下：跨用户访问 refill-fields / versions / restore 返回 403，无 company.sensitive 不泄露敏感明文。"""
        os.environ["BMP_AUTH_ENABLED"] = "true"
        reset_settings()

        await self._seed_company_vault()
        await self._seed_knowledge_bases()

        token_a = "tok_c4_user_a_0001"
        token_b = "tok_c4_user_b_0002"
        async with async_session()() as db:
            user_a = User(email="c4_alice@example.com", name="Alice", role="member", is_active=True)
            user_b = User(email="c4_bob@example.com", name="Bob", role="member", is_active=True)
            db.add_all([user_a, user_b])
            await db.flush()
            expires = datetime.now() + timedelta(hours=2)
            db.add_all(
                [
                    UserSession(
                        token_hash=auth_router.hash_secret_token(token_a),
                        user_id=user_a.id,
                        auth_method="password",
                        expires_at=expires,
                    ),
                    UserSession(
                        token_hash=auth_router.hash_secret_token(token_b),
                        user_id=user_b.id,
                        auth_method="password",
                        expires_at=expires,
                    ),
                ]
            )
            await db.commit()

        headers_a = {"Authorization": f"Bearer {token_a}"}
        headers_b = {"Authorization": f"Bearer {token_b}"}
        docx_bytes = _build_realistic_template_docx()

        offline_spy = _SpyLLMGateway(configured=False)
        with patch("services.template_filler.matcher.get_llm_gateway", return_value=offline_spy):
            r_init = await self.client.post(
                "/api/template-filler/analyze-and-fill",
                headers=headers_a,
                files={"file": ("权限校验模板.docx", docx_bytes, "application/octet-stream")},
            )
        self.assertEqual(r_init.status_code, 200, r_init.text)
        res_a = r_init.json()
        sid_a = res_a["session_id"]
        v1_id = res_a["current_version_id"]
        by_label = {f["label"]: f for f in res_a["fields"]}
        fid_bank = by_label["银行账号"]["field_id"]
        fid_idcard = by_label["法定代表人身份证号"]["field_id"]
        fid_conc = by_label["并发处理能力 - 我方响应"]["field_id"]

        # 1. 无 company.sensitive 权限的用户 A 对敏感字段 + 普通字段调 refill-fields：
        #    敏感字段绝不从档案直填、绝不发给 LLM，普通字段正常优化
        spy = _SpyLLMGateway(
            responses=[
                {
                    "results": [
                        {
                            "field_id": fid_conc,
                            "found": True,
                            "value": "支持5万并发连接（已通过等保三级）",
                            "source": "AI定向优化",
                            "evidence": "政企云白皮书.docx",
                        }
                    ]
                }
            ],
            configured=True,
        )
        with patch("services.template_filler.matcher.get_llm_gateway", return_value=spy):
            r_sens = await self.client.post(
                "/api/template-filler/refill-fields",
                headers=headers_a,
                json={
                    "session_id": sid_a,
                    "field_ids": [fid_bank, fid_idcard, fid_conc],
                    "instruction": "补充银行账号、身份证号并突出并发能力",
                },
            )
        self.assertEqual(r_sens.status_code, 200, r_sens.text)
        sens_map = {f["field_id"]: f for f in r_sens.json()["fields"]}
        self.assertEqual(sens_map[fid_bank]["status"], "unfilled")
        self.assertEqual(sens_map[fid_bank]["filled_value"], "")
        self.assertEqual(sens_map[fid_idcard]["status"], "unfilled")
        self.assertEqual(sens_map[fid_idcard]["filled_value"], "")
        self.assertEqual(sens_map[fid_conc]["filled_value"], "支持5万并发连接（已通过等保三级）")

        # 断言敏感槽位与敏感明文均未进入 LLM 请求
        sent_text = json.dumps(spy.captured_messages, ensure_ascii=False)
        self.assertNotIn("6222020200012345678", sent_text)
        self.assertNotIn("110101198001011234", sent_text)
        sent_targets = _extract_json_array_after_marker(
            spy.captured_messages[0][-1]["content"], "【待定向优化字段列表（JSON）】\n"
        )
        self.assertEqual([item["field_id"] for item in sent_targets], [fid_conc])

        # 2. 用户 B 跨用户访问用户 A 的所有新增接口均返回 403
        r_b_refill = await self.client.post(
            "/api/template-filler/refill-fields",
            headers=headers_b,
            json={"session_id": sid_a, "field_ids": [fid_conc], "instruction": "越权重填"},
        )
        self.assertEqual(r_b_refill.status_code, 403)

        r_b_versions = await self.client.get(
            f"/api/template-filler/sessions/{sid_a}/versions",
            headers=headers_b,
        )
        self.assertEqual(r_b_versions.status_code, 403)

        r_b_restore = await self.client.post(
            f"/api/template-filler/sessions/{sid_a}/versions/{v1_id}/restore",
            headers=headers_b,
        )
        self.assertEqual(r_b_restore.status_code, 403)

        # 3. 不存在的 session_id 返回 404，空 field_ids 返回 400，不存在的 version_id 返回 404
        missing_sid = "tf_0000000000000000"
        self.assertEqual(
            (
                await self.client.get(
                    f"/api/template-filler/sessions/{missing_sid}/versions", headers=headers_a
                )
            ).status_code,
            404,
        )
        self.assertEqual(
            (
                await self.client.post(
                    "/api/template-filler/refill-fields",
                    headers=headers_a,
                    json={"session_id": missing_sid, "field_ids": [fid_conc], "instruction": "test"},
                )
            ).status_code,
            404,
        )
        self.assertEqual(
            (
                await self.client.post(
                    f"/api/template-filler/sessions/{missing_sid}/versions/{v1_id}/restore",
                    headers=headers_a,
                )
            ).status_code,
            404,
        )
        self.assertEqual(
            (
                await self.client.post(
                    "/api/template-filler/refill-fields",
                    headers=headers_a,
                    json={"session_id": sid_a, "field_ids": [], "instruction": "空目标"},
                )
            ).status_code,
            400,
        )
        self.assertEqual(
            (
                await self.client.post(
                    f"/api/template-filler/sessions/{sid_a}/versions/v999_deadbeef/restore",
                    headers=headers_a,
                )
            ).status_code,
            404,
        )


if __name__ == "__main__":
    unittest.main()
