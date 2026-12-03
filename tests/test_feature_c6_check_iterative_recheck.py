"""C6 标书合规审查（/check）多轮修订复检、定向多子项重检与前后轮消缺对比回归测试。

覆盖验收场景：
1. 外部上传首轮（V1 含签章与报价 2 项失败、合规等其余项通过）生成 session_id -> 免重传招标书调
   POST /api/check/upload-recheck/{session_id} 上传修订稿 V2 并定向复检 ["signature", "pricing"]
   （V2 修好签章、报价仍超限价）-> 验证自动复用招标文本、精准消缺对比（signature 已消缺、pricing 待继续整改），
   且严守 A2 契约绝不因部分子项定向复检而误给全量放行（包含全部定向子项通过时也绝不给 low/放行）；
2. 第 3 轮全量复检（V3 报价与签章均修复，全部 15 项有证据通过）-> 正确给出低风险放行，并输出与上一轮及首轮的消缺对比；
   同时验证 async_mode=True 异步任务模式与 GET /api/check/upload-sessions/{session_id} 会话查询；
3. 跨用户访问 session_id 返回 403，访问不存在 session_id 返回 404；
4. 项目模式上传定稿 V1（签章与报价失败、合规通过）-> 显式上传新定稿 V2（修好签章、报价仍失败、合规退化为失败）复检 ->
   验证单项响应 previous_round_diff 与 GET /api/check/{project_id}/compare 准确输出前后两稿的子项级与条目级消缺差异。
"""

from __future__ import annotations

import asyncio
import json
import os
import tempfile
import unittest
from pathlib import Path
from typing import Any
from unittest.mock import patch

import httpx

from core.settings import get_settings, reset_settings
from core.task_manager import TaskManager
from core.usage_context import USAGE_CTX
from services.audit import clear_audit_dedupe_cache
from services.check.evaluation import (
    EVAL_EVALUATED,
    EVAL_UNEVALUATED,
    RISK_HIGH,
    RISK_LOW,
    RISK_UNRATED,
)
from services.check.revision_diff import compare_check_rounds
from services.database import async_session, close_db, init_db
from services.main import app
from services.model_hub import init_model_hub
from services.models import Document, DocumentType, User, UserRole
from services.routers import auth as auth_router
from services.routers import check as check_router
from services.routers import knowledge as knowledge_router
from services.routers.rbac import seed_rbac_defaults
from services.skill_bootstrap import register_builtin_skills
from services.usage_log_writer import get_usage_log_writer
from tests.test_audit_a1_a2_check import MockCheckLLM, SYNTHETIC_TENDER_TEXT


TENDER_UNIQUE_MARKER = "SYNTH-TENDER-REUSE-TOKEN-7788"
C6_TENDER_TEXT = f"{SYNTHETIC_TENDER_TEXT}\n招标唯一复检核验标识：{TENDER_UNIQUE_MARKER}"

# V1：报价 520 万元（超 500 万最高限价，pricing 确定性失败）+ 缺签章标识（Mock 判 signature 失败）
BID_V1_TEXT = """
[REV-V1-SIG-FAIL-PRICE-OVER]
第一章 投标函
投标总报价：伍佰贰拾万元整（小写：520万元）。
投标有效期：90日历天。
投标保证金：已从基本户缴纳人民币10万元，附银行回单。
法定代表人签字：待补签，暂未加盖公章。
第二章 技术方案与实质性响应
★1. 我司方案支持 8000 TPS 高并发与同城双活容灾架构，完全满足招标要求。
★2. 项目工期 150 日历天，提供 3 年免费质保与 7x24 运维响应。
独立投标人，具备完整资质证书与近三年同类项目业绩。
""".strip()

# V2：已补全签章（signature 通过），但报价仍为 520 万元（pricing 仍失败）
BID_V2_TEXT = """
[REV-V2-SIG-FIXED-PRICE-STILL-OVER]
第一章 投标函
投标总报价：伍佰贰拾万元整（小写：520万元）。
投标有效期：90日历天。
投标保证金：已从基本户缴纳人民币10万元，附银行回单。
法定代表人签字：张三，已加盖合成科技有限公司公章及骑缝章。
第二章 技术方案与实质性响应
★1. 我司方案支持 8000 TPS 高并发与同城双活容灾架构，完全满足招标要求。
★2. 项目工期 150 日历天，提供 3 年免费质保与 7x24 运维响应。
独立投标人，具备完整资质证书与近三年同类项目业绩。
""".strip()

# V3：签章与报价均已修复（480 万元在 95%-98% 安全区间内，且大写小写齐全），全量 15 项通过
BID_V3_TEXT = """
[REV-V3-ALL-FIXED-CLEAN]
第一章 投标函
投标总报价：肆佰捌拾万元整（小写：480万元）。
投标有效期：90日历天。
投标保证金：已从基本户缴纳人民币10万元，附银行回单。
法定代表人签字：张三，已加盖合成科技有限公司公章及骑缝章。
第二章 技术方案与实质性响应
★1. 我司方案支持 8000 TPS 高并发与同城双活容灾架构，完全满足招标要求。
★2. 项目工期 150 日历天，提供 3 年免费质保与 7x24 运维响应。
独立投标人，具备完整资质证书与近三年同类项目业绩。
""".strip()

# 用于项目模式测试退化场景的 V2 修订稿（修好签章、报价仍失败，但误删工期响应导致 compliance 退化）
BID_V2_WITH_REGRESSION_TEXT = """
[REV-V2-SIG-FIXED-COMPLIANCE-REGRESSED]
第一章 投标函
投标总报价：伍佰贰拾万元整（小写：520万元）。
投标有效期：90日历天。
投标保证金：已从基本户缴纳人民币10万元。
法定代表人签字：张三，已加盖合成科技有限公司公章及骑缝章。
第二章 技术方案
系统并发响应能力支持 8000 TPS。
""".strip()


def _signature_fail_payload() -> dict[str, Any]:
    return {
        "checks": [
            {
                "check_name": "法定代表人签字与单位公章核查",
                "status": "fail",
                "severity": "critical",
                "detail": "投标函未见法定代表人签字及单位公章",
                "suggestion": "请补齐法定代表人签字并加盖单位公章与骑缝章",
            }
        ],
        "risk_level": "high",
        "has_critical_issues": True,
    }


def _compliance_fail_payload() -> dict[str, Any]:
    return {
        "items": [
            {
                "requirement": "项目工期不超过 180 日历天与 3 年质保响应",
                "status": "non_compliant",
                "bid_response": "未说明工期与质保期",
                "suggestion": "请补充明确的工期及 3 年质保承诺",
            }
        ],
        "summary": {"total": 1, "compliant": 0, "partial": 0, "non_compliant": 1},
        "risk_level": "high",
    }


class FeatureC6CheckIterativeRecheckTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self._orig_env = os.environ.copy()
        self._tmp_dir = tempfile.TemporaryDirectory()
        base = Path(self._tmp_dir.name)
        self._db_path = base / "test_c6_check.db"

        os.environ["BMP_DEBUG"] = "false"
        os.environ["BMP_DB_TYPE"] = "sqlite"
        os.environ["BMP_SQLITE_PATH"] = str(self._db_path)
        os.environ["BMP_DATA_DIR"] = str(base / "data_root")
        os.environ["BMP_AUTH_ENABLED"] = "true"
        os.environ["BMP_ADMIN_EMAIL"] = "owner@c6.test"
        os.environ["BMP_ADMIN_PASSWORD"] = "OwnerStrong#2026"
        os.environ["BMP_ADMIN_NAME"] = "C6审查主账号"
        os.environ["BMP_SESSION_TTL_SECONDS"] = "3600"
        os.environ["BMP_PASSWORD_LOGIN_ENABLED"] = "true"
        os.environ["BMP_FEISHU_ENABLED"] = "false"
        os.environ["BMP_DISABLE_NEWS_SCHEDULER"] = "1"

        await close_db()
        reset_settings()
        knowledge_router.reset_embedder()
        knowledge_router.reset_vector_store()
        auth_router.reset_login_rate_limits()
        check_router.reset_upload_check_sessions()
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
            # 创建第二个隔离用户，验证跨用户 session_id 访问拒绝
            other_user = User(
                email="other@c6.test",
                name="其他测试用户",
                role=UserRole.MEMBER.value,
                password_hash=auth_router.hash_password("OtherStrong#2026"),
                is_active=True,
            )
            db.add(other_user)
            await db.commit()

        transport = httpx.ASGITransport(app=app)
        self.client = httpx.AsyncClient(transport=transport, base_url="https://bid.c6.test")

        token, user = await self._login("owner@c6.test", "OwnerStrong#2026")
        self.headers = {"Authorization": f"Bearer {token}"}
        self.user = user

        other_token, other_user_info = await self._login("other@c6.test", "OtherStrong#2026")
        self.other_headers = {"Authorization": f"Bearer {other_token}"}
        self.other_user = other_user_info

    async def asyncTearDown(self) -> None:
        tm = TaskManager.instance()
        for tid in list(tm._tasks.keys()):
            tm.cancel_task(tid)
        tm._tasks.clear()
        check_router.reset_upload_check_sessions()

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

    async def _login(self, email: str, password: str) -> tuple[str, dict[str, Any]]:
        resp = await self.client.post(
            "/api/auth/login",
            json={"email": email, "password": password},
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        data = resp.json()
        return data["token"], data["user"]

    async def _poll_task_until_done(self, task_id: str, headers: dict[str, str] | None = None) -> dict[str, Any]:
        req_headers = headers or self.headers
        for _ in range(100):
            resp = await self.client.get(f"/api/check/task/{task_id}", headers=req_headers)
            self.assertEqual(resp.status_code, 200, resp.text)
            body = resp.json()
            if body["status"] in ("completed", "failed", "cancelled"):
                return body
            await asyncio.sleep(0.05)
        self.fail(f"任务 {task_id} 轮询超时未结束")

    async def _create_project_with_tender(self, name: str) -> str:
        r = await self.client.post("/api/projects/", headers=self.headers, params={"name": name})
        self.assertEqual(r.status_code, 200, r.text)
        pid = r.json().get("project_id") or r.json().get("id")
        self.assertTrue(pid)
        async with async_session()() as db:
            db.add(
                Document(
                    project_id=pid,
                    type=DocumentType.TENDER.value,
                    file_path=str(get_settings().get_projects_dir() / pid / "tender.txt"),
                    original_name="c6_tender.txt",
                    file_size=len(C6_TENDER_TEXT.encode("utf-8")),
                    parsed_content=C6_TENDER_TEXT,
                )
            )
            await db.commit()
        return str(pid)

    # =========================================================================
    # 验收 ① & ②：外部上传首轮 -> 免重传招标书定向复检 -> 全量复检低风险放行
    # =========================================================================

    async def test_c6_upload_iterative_recheck_targeted_then_full_release(self) -> None:
        # ── 第 1 轮（V1）：全量上传检查，签章失败 + 报价超限价失败，合规及另外 12 项通过 ──
        llm_v1 = MockCheckLLM(
            mode="valid_low",
            overrides={"signature": _signature_fail_payload()},
        )
        with patch("services.routers.check.get_agent_llm", return_value=llm_v1):
            r1 = await self.client.post(
                "/api/check/upload-check",
                headers=self.headers,
                files={
                    "bid_file": ("bid_v1.txt", BID_V1_TEXT.encode("utf-8"), "text/plain"),
                    "tender_file": ("tender.txt", C6_TENDER_TEXT.encode("utf-8"), "text/plain"),
                },
                data={"check_type": "fullCheck"},
            )
            self.assertEqual(r1.status_code, 200, r1.text)
            r1_init = r1.json()
            session_id = r1_init.get("session_id")
            self.assertTrue(session_id, f"首轮上传应返回 session_id: {r1_init}")
            r1_task = await self._poll_task_until_done(r1_init["task_id"])

        self.assertEqual(r1_task["status"], "completed", r1_task)
        r1_res = r1_task["result"]
        self.assertTrue(r1_res["success"])
        self.assertEqual(r1_res["session_id"], session_id)
        self.assertEqual(r1_res["round_no"], 1)
        self.assertEqual(r1_res["scope"], "full_check")
        self.assertFalse(r1_res["can_release"])
        self.assertFalse(r1_res["gate_passed"])
        self.assertEqual(r1_res["risk_level"], RISK_HIGH)
        self.assertIn("signature", r1_res["problem_checks"])
        self.assertIn("pricing", r1_res["problem_checks"])
        self.assertNotIn("compliance", r1_res["problem_checks"])

        # ── 第 2 轮（V2）：免重传招标书，定向仅复检 ["signature", "pricing"]（签章已修好，报价仍超限价）──
        llm_v2 = MockCheckLLM(mode="valid_low")
        with patch("services.routers.check.get_agent_llm", return_value=llm_v2):
            r2 = await self.client.post(
                f"/api/check/upload-recheck/{session_id}",
                headers=self.headers,
                files={
                    "bid_file": ("bid_v2.txt", BID_V2_TEXT.encode("utf-8"), "text/plain"),
                },
                data={
                    "check_types": json.dumps(["signature", "pricing"]),
                },
            )
        self.assertEqual(r2.status_code, 200, r2.text)
        r2_body = r2.json()

        # 验证自动复用招标文本且 LLM 实际收到了首轮招标正文与新版投标正文
        self.assertTrue(r2_body["success"])
        self.assertEqual(r2_body["session_id"], session_id)
        self.assertEqual(r2_body["round_no"], 2)
        self.assertTrue(r2_body["tender_reused"])
        self.assertEqual(r2_body["tender_filename"], "tender.txt")
        self.assertEqual(r2_body["scope"], "targeted_recheck")
        self.assertEqual(set(r2_body["data"].keys()), {"signature", "pricing"})
        # 仅 signature 调用了 LLM（pricing 为纯规则检查），且 prompt 含首轮招标唯一标记与 V2 正文
        self.assertEqual(len(llm_v2.calls), 1)
        self.assertEqual(llm_v2.calls[0]["kind"], "signature")
        self.assertIn(TENDER_UNIQUE_MARKER, llm_v2.calls[0]["prompt"])
        self.assertIn("REV-V2-SIG-FIXED-PRICE-STILL-OVER", llm_v2.calls[0]["prompt"])

        # 验证 A2 铁律：定向复检绝不可标为覆盖完整、低风险或可放行，且不得把 V1 的 compliance 混入 V2 data
        self.assertNotIn("compliance", r2_body["data"])
        self.assertFalse(r2_body["coverage_complete"])
        self.assertFalse(r2_body["can_release"])
        self.assertFalse(r2_body["gate_passed"])
        self.assertEqual(r2_body["evaluation_status"], EVAL_UNEVALUATED)
        self.assertEqual(r2_body["risk_level"], RISK_HIGH)
        self.assertIn("compliance", r2_body["missing_mandatory_checks"])

        # 验证精准消缺对比（signature 已消缺，pricing 待继续整改，compliance 明确记在 not_rechecked_checks）
        comp2 = r2_body["comparison"]
        self.assertTrue(comp2["has_previous"])
        self.assertEqual(comp2["resolved_checks"], ["signature"])
        self.assertEqual(comp2["persisting_checks"], ["pricing"])
        self.assertEqual(comp2["regressed_checks"], [])
        self.assertIn("compliance", comp2["not_rechecked_checks"])
        self.assertEqual(comp2["counts"]["resolved_checks"], 1)
        self.assertEqual(comp2["counts"]["persisting_checks"], 1)
        self.assertEqual(comp2["counts"]["regressed_checks"], 0)
        resolved_titles = [it["title"] for it in comp2["resolved_items"]]
        remaining_titles = [it["title"] for it in comp2["remaining_items"]]
        self.assertTrue(any("签字" in t or "公章" in t for t in resolved_titles), resolved_titles)
        self.assertTrue(any("最高限价" in t for t in remaining_titles), remaining_titles)

        # ── A2 补充强校验：即便定向复检的所有子项都通过，也绝不可给出 low 或全量放行！──
        llm_v2_pass = MockCheckLLM(mode="valid_low")
        with patch("services.routers.check.get_agent_llm", return_value=llm_v2_pass):
            r2b = await self.client.post(
                f"/api/check/upload-recheck/{session_id}",
                headers=self.headers,
                files={
                    "bid_file": ("bid_v3_targeted_only.txt", BID_V3_TEXT.encode("utf-8"), "text/plain"),
                },
                data={"check_types": ["signature", "pricing"]},
            )
        self.assertEqual(r2b.status_code, 200, r2b.text)
        r2b_body = r2b.json()
        self.assertEqual(r2b_body["scope"], "targeted_recheck")
        self.assertTrue(r2b_body["targeted_summary"]["all_targeted_passed"])
        self.assertFalse(r2b_body["coverage_complete"])
        self.assertFalse(r2b_body["can_release"])
        self.assertFalse(r2b_body["gate_passed"])
        self.assertEqual(r2b_body["risk_level"], RISK_UNRATED)
        self.assertNotEqual(r2b_body["risk_level"], RISK_LOW)
        self.assertEqual(r2b_body["comparison"]["resolved_checks"], ["pricing"])
        self.assertEqual(r2b_body["comparison"]["persisting_checks"], [])

        # ── 第 4 轮（V3 全量复检，走 async_mode=True 验证异步任务闭环）：全部 15 项有证据通过 -> 低风险放行！──
        llm_v3 = MockCheckLLM(mode="valid_low")
        with patch("services.routers.check.get_agent_llm", return_value=llm_v3):
            r3 = await self.client.post(
                f"/api/check/upload-recheck/{session_id}?async_mode=true",
                headers=self.headers,
                files={
                    "bid_file": ("bid_v3_final.txt", BID_V3_TEXT.encode("utf-8"), "text/plain"),
                },
                data={"mode": "full"},
            )
            self.assertEqual(r3.status_code, 200, r3.text)
            r3_init = r3.json()
            self.assertEqual(r3_init["task_type"], "upload_recheck")
            self.assertTrue(r3_init["tender_reused"])
            r3_task = await self._poll_task_until_done(r3_init["task_id"])

        self.assertEqual(r3_task["status"], "completed", r3_task)
        r3_res = r3_task["result"]
        self.assertTrue(r3_res["success"])
        self.assertEqual(r3_res["scope"], "full_check")
        self.assertTrue(r3_res["tender_reused"])
        self.assertEqual(r3_res["evaluation_status"], EVAL_EVALUATED)
        self.assertEqual(r3_res["risk_level"], RISK_LOW)
        self.assertTrue(r3_res["coverage_complete"])
        self.assertTrue(r3_res["can_release"])
        self.assertTrue(r3_res["gate_passed"])
        self.assertEqual(r3_res["problem_checks"], [])
        # 与首轮全量基线对比：signature 与 pricing 均已消缺清零
        base_comp = r3_res.get("baseline_comparison")
        self.assertIsNotNone(base_comp)
        self.assertIn("signature", base_comp["resolved_checks"])
        self.assertIn("pricing", base_comp["resolved_checks"])
        self.assertEqual(base_comp["persisting_checks"], [])
        self.assertEqual(base_comp["regressed_checks"], [])

        # 会话详情接口正确返回全部轮次历史
        sess_resp = await self.client.get(f"/api/check/upload-sessions/{session_id}", headers=self.headers)
        self.assertEqual(sess_resp.status_code, 200, sess_resp.text)
        sess_body = sess_resp.json()
        self.assertEqual(sess_body["round_count"], 4)
        self.assertTrue(sess_body["has_tender"])
        self.assertEqual(sess_body["tender_filename"], "tender.txt")

    # =========================================================================
    # 验收 ③：跨用户访问 session_id 返回 403，不存在会话返回 404
    # =========================================================================

    async def test_c6_upload_session_cross_user_isolation_and_not_found(self) -> None:
        llm = MockCheckLLM(mode="valid_low")
        with patch("services.routers.check.get_agent_llm", return_value=llm):
            r1 = await self.client.post(
                "/api/check/upload-check",
                headers=self.headers,
                files={
                    "bid_file": ("owner_v1.txt", BID_V1_TEXT.encode("utf-8"), "text/plain"),
                    "tender_file": ("tender.txt", C6_TENDER_TEXT.encode("utf-8"), "text/plain"),
                },
                data={"check_type": "signature"},
            )
        self.assertEqual(r1.status_code, 200, r1.text)
        session_id = r1.json()["session_id"]

        # 另一用户访问 GET /upload-sessions/{session_id} -> 403
        r_other_get = await self.client.get(
            f"/api/check/upload-sessions/{session_id}",
            headers=self.other_headers,
        )
        self.assertEqual(r_other_get.status_code, 403, r_other_get.text)

        # 另一用户发起 POST /upload-recheck/{session_id} -> 403
        r_other_post = await self.client.post(
            f"/api/check/upload-recheck/{session_id}",
            headers=self.other_headers,
            files={"bid_file": ("stolen_v2.txt", BID_V2_TEXT.encode("utf-8"), "text/plain")},
            data={"check_types": ["signature"]},
        )
        self.assertEqual(r_other_post.status_code, 403, r_other_post.text)

        # 不存在的 session_id -> 404
        r_missing_get = await self.client.get(
            "/api/check/upload-sessions/nonexistent-session-id",
            headers=self.headers,
        )
        self.assertEqual(r_missing_get.status_code, 404)

        r_missing_post = await self.client.post(
            "/api/check/upload-recheck/nonexistent-session-id",
            headers=self.headers,
            files={"bid_file": ("v2.txt", BID_V2_TEXT.encode("utf-8"), "text/plain")},
            data={"check_types": ["signature"]},
        )
        self.assertEqual(r_missing_post.status_code, 404)

    # =========================================================================
    # 验收 ④：项目模式上传定稿 V1 失败 -> 显式上传新定稿 V2 复检 -> 对比接口精准输出消缺差异
    # =========================================================================

    async def test_c6_project_mode_v1_vs_v2_revision_compare(self) -> None:
        project_id = await self._create_project_with_tender("C6 项目模式前后定稿消缺对比测试")

        # Step 1: 上传定稿 V1（签章失败、报价超限失败、合规通过）
        up_v1 = await self.client.post(
            f"/api/check/{project_id}/upload-bid",
            headers=self.headers,
            files={"file": ("project_bid_v1.txt", BID_V1_TEXT.encode("utf-8"), "text/plain")},
        )
        self.assertEqual(up_v1.status_code, 200, up_v1.text)
        v1_ver = up_v1.json()["bid_source"]["version"]

        llm_v1 = MockCheckLLM(
            mode="valid_low",
            overrides={"signature": _signature_fail_payload()},
        )
        with patch("services.routers.check.get_agent_llm", return_value=llm_v1):
            r_v1_sig = await self.client.post(f"/api/check/{project_id}/signature", headers=self.headers)
            r_v1_price = await self.client.post(f"/api/check/{project_id}/pricing", headers=self.headers)
            r_v1_comp = await self.client.post(f"/api/check/{project_id}/compliance", headers=self.headers)

        self.assertEqual(r_v1_sig.status_code, 200, r_v1_sig.text)
        self.assertEqual(r_v1_sig.json()["risk_level"], RISK_HIGH)
        self.assertEqual(r_v1_price.status_code, 200, r_v1_price.text)
        self.assertEqual(r_v1_price.json()["risk_level"], RISK_HIGH)
        self.assertEqual(r_v1_comp.status_code, 200, r_v1_comp.text)
        self.assertEqual(r_v1_comp.json()["risk_level"], RISK_LOW)

        # 仅有 V1 单稿单轮时，compare 接口返回 has_previous=False
        r_cmp_single = await self.client.get(f"/api/check/{project_id}/compare", headers=self.headers)
        self.assertEqual(r_cmp_single.status_code, 200, r_cmp_single.text)
        self.assertFalse(r_cmp_single.json()["has_previous"])

        # Step 2: 显式上传新定稿 V2（签章已修复，报价仍超限，合规退化失败）
        up_v2 = await self.client.post(
            f"/api/check/{project_id}/upload-bid",
            headers=self.headers,
            files={"file": ("project_bid_v2.txt", BID_V2_WITH_REGRESSION_TEXT.encode("utf-8"), "text/plain")},
        )
        self.assertEqual(up_v2.status_code, 200, up_v2.text)
        v2_ver = up_v2.json()["bid_source"]["version"]
        self.assertNotEqual(v1_ver, v2_ver)

        llm_v2 = MockCheckLLM(
            mode="valid_low",
            overrides={"compliance": _compliance_fail_payload()},
        )
        with patch("services.routers.check.get_agent_llm", return_value=llm_v2):
            r_v2_sig = await self.client.post(f"/api/check/{project_id}/signature", headers=self.headers)
            r_v2_price = await self.client.post(f"/api/check/{project_id}/pricing", headers=self.headers)
            r_v2_comp = await self.client.post(f"/api/check/{project_id}/compliance", headers=self.headers)

        self.assertEqual(r_v2_sig.status_code, 200, r_v2_sig.text)
        # 单项复检响应即附带 previous_round_diff
        sig_diff = r_v2_sig.json().get("previous_round_diff")
        self.assertIsNotNone(sig_diff)
        self.assertEqual(sig_diff["resolved_checks"], ["signature"])

        self.assertEqual(r_v2_price.status_code, 200, r_v2_price.text)
        self.assertEqual(r_v2_comp.status_code, 200, r_v2_comp.text)

        # Step 3: 调用 GET /api/check/{project_id}/compare 核验前后两稿完整消缺差异
        r_cmp = await self.client.get(f"/api/check/{project_id}/compare", headers=self.headers)
        self.assertEqual(r_cmp.status_code, 200, r_cmp.text)
        cmp_body = r_cmp.json()
        self.assertTrue(cmp_body["has_previous"])
        self.assertEqual(cmp_body["comparison_mode"], "cross_version")
        self.assertEqual(cmp_body["from_version"], v1_ver)
        self.assertEqual(cmp_body["to_version"], v2_ver)
        self.assertEqual(cmp_body["resolved_checks"], ["signature"])
        self.assertEqual(cmp_body["persisting_checks"], ["pricing"])
        self.assertEqual(cmp_body["regressed_checks"], ["compliance"])
        self.assertEqual(cmp_body["counts"]["resolved_checks"], 1)
        self.assertEqual(cmp_body["counts"]["persisting_checks"], 1)
        self.assertEqual(cmp_body["counts"]["regressed_checks"], 1)
        self.assertIn("已消缺 1 项 · 待继续优化 1 项 · 新增风险 1 项", cmp_body["summary_text"])

        resolved_titles = [it["title"] for it in cmp_body["resolved_items"]]
        new_titles = [it["title"] for it in cmp_body["new_items"]]
        persisting_titles = [it["title"] for it in cmp_body["persisting_items"]]
        self.assertTrue(any("签字" in t or "公章" in t for t in resolved_titles), resolved_titles)
        self.assertTrue(any("最高限价" in t for t in persisting_titles), persisting_titles)
        self.assertTrue(any("工期" in t or "质保" in t for t in new_titles), new_titles)

    # =========================================================================
    # 对比引擎单元测试：newly_evaluated 与未重检项绝不误判为消缺
    # =========================================================================

    def test_revision_diff_engine_newly_evaluated_and_unrechecked_guard(self) -> None:
        prev = {
            "signature": {
                "success": True,
                "data": _signature_fail_payload(),
            },
            "deposit": {
                "success": False,
                "error": "timeout",
                "data": {"evaluation_status": EVAL_UNEVALUATED, "risk_level": RISK_UNRATED, "execution_failed": True},
            },
            "qualification": {
                "success": True,
                "data": {
                    "checks": [{"check_name": "营业执照有效期", "status": "fail", "detail": "已过期"}],
                    "risk_level": "high",
                    "evaluation_status": EVAL_EVALUATED,
                },
            },
        }
        curr = {
            "signature": {
                "success": True,
                "data": {
                    "checks": [{"check_name": "法定代表人签字与单位公章核查", "status": "pass", "detail": "已签章"}],
                    "risk_level": "low",
                    "evaluation_status": EVAL_EVALUATED,
                },
            },
            "deposit": {
                "success": True,
                "data": {
                    "checks": [{"check_name": "保证金到账核查", "status": "pass", "detail": "已到账"}],
                    "risk_level": "low",
                    "evaluation_status": EVAL_EVALUATED,
                },
            },
        }
        diff = compare_check_rounds(prev, curr, scope="targeted_recheck")
        self.assertEqual(diff["resolved_checks"], ["signature"])
        self.assertEqual(diff["newly_evaluated_checks"], ["deposit"])
        self.assertEqual(diff["persisting_checks"], [])
        self.assertEqual(diff["regressed_checks"], [])
        # qualification 上轮失败、本轮未重跑：严禁判为 resolved，必须留在 not_rechecked & unverified_previous_problem_checks
        self.assertEqual(diff["not_rechecked_checks"], ["qualification"])
        self.assertEqual(diff["unverified_previous_problem_checks"], ["qualification"])
        self.assertEqual(len(diff["unverified_previous_items"]), 1)
        self.assertEqual(diff["unverified_previous_items"][0]["title"], "营业执照有效期")


if __name__ == "__main__":
    unittest.main()
