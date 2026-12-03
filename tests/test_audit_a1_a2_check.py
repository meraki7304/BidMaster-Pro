"""审计修复 A1 与 A2 回归及验收测试：

覆盖范围：
A1（审查用错定稿）：
1. 上传外部定稿 A -> 编辑站内章节 B（时间戳更新于 A）-> 验证 HTTP 检查（单项/全面）、MCP 工具（run_compliance_check / run_full_check）、落库与导出报告三处均严格使用定稿 A，且 source/document_id/content_sha256/version 一致；
2. 显式调用 PUT /api/check/bid-source/{project_id} 切换为站内章节 B -> 验证 HTTP、MCP、落库/导出报告三处全部同步切换至 B；
3. 删除已选定的外部定稿 A 且未重新选择 -> 验证 HTTP 检查（单项/全面/自查/风评）全部返回 HTTP 409、MCP 工具返回结构化 BID_SOURCE_INVALID 错误，严禁静默回退到站内章节 B；
4. 显式选定站内章节后若章节全被清空（即便存在外部上传定稿），HTTP 与 MCP 同样报 409 / 结构化错误且不回退；
5. 未显式选稿时：唯一来源自动初始化；同时存在外部定稿与站内章节则报 409 BID_SOURCE_AMBIGUOUS 提示显式选稿。

A2（检查没跑完却给低风险或放行 & 旧报告混入本轮）：
1. 空 JSON `{}` -> 单项、汇总、最新/历史 API 均标 evaluation_status="unevaluated"、risk_level="unrated"（绝非 "low"）、can_release=False、gate_passed=False，且不得出具放行结论；
2. 缺核心字段 / 无依据空列表 -> 同上严格判未评估，且对比验证明确不适用场景（联合体/样品）正确标为 "not_applicable"；
3. 子项超时 / 异常 -> 全面检查（_run_full_check_background 与 FullCheckSkill）记录 failed_checks / missing_mandatory_checks、coverage_complete=False、can_release=False、gate_passed=False、risk_level!="low"，且单项、汇总、最新/历史 API 状态一致；
4. 旧稿通过但新稿失败，以及旧稿通过但新稿部分子项失败 -> 严禁拿旧稿通过报告补本轮缺项（历史报告仅保留在 historical_reports / 历史列表中），新稿汇总、selfcheck、risk_score、MCP run_selfcheck 与 GET /reports 最新状态全部反映未完成/未放行；切换至未检新稿时 latest_report_detail 不被旧稿通过报告顶替；
5. 正常有核查证据的低风险结果 -> 单项、全面体检（HTTP 与 FullCheckSkill）、selfcheck、risk_score、MCP 与 GET /reports 最新/历史 API 全部一致输出 evaluation_status="evaluated"、risk_level="low"、coverage_complete=True、can_release=True、gate_passed=True。
"""

from __future__ import annotations

import asyncio
import json
import os
import tempfile
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any
from unittest.mock import patch

import httpx
from sqlalchemy import select

from core.settings import get_settings, reset_settings
from core.skill_engine.base import SkillContext, SkillResult
from core.task_manager import TaskManager
from core.usage_context import USAGE_CTX
from services.audit import clear_audit_dedupe_cache
from services.check.bid_source import (
    build_bid_source_version,
    compute_content_sha256,
)
from services.check.evaluation import (
    EVAL_EVALUATED,
    EVAL_NOT_APPLICABLE,
    EVAL_UNEVALUATED,
    RISK_LOW,
    RISK_NOT_APPLICABLE,
    RISK_UNRATED,
)
from services.check.skills.full_check_skill import FullCheckSkill
from services.check.skills.joint_bid_check_skill import JointBidCheckSkill
from services.check.skills.sample_report_check_skill import SampleReportCheckSkill
from services.database import async_session, close_db, init_db
from services.main import app
from services.mcp import server as mcp_server
from services.model_hub import init_model_hub
from services.models import Chapter, CheckReport, Document, DocumentType, Project
from services.routers import auth as auth_router
from services.routers import knowledge as knowledge_router
from services.routers.check import _run_full_check_background
from services.routers.rbac import seed_rbac_defaults
from services.skill_bootstrap import register_builtin_skills
from services.usage_log_writer import get_usage_log_writer


SYNTHETIC_TENDER_TEXT = """
第一章 招标公告
项目名称：合成智慧园区一期建设项目
最高投标限价：500万元
投标保证金：人民币 10 万元，须从投标人基本户转出并在开标前到账。
投标有效期：90日历天。
签字盖章要求：投标函及法定代表人授权委托书须加盖单位公章并由法定代表人或授权代表签字。
实质性废标条款：
★1. 系统并发响应能力须不低于 5000 TPS，并支持高可用双活部署。
★2. 项目工期不超过 180 日历天，质保期不少于 3 年。
本项目不接受联合体投标。
本项目无需提供实物样品。
评分标准：技术方案 50 分，商务资质 30 分，报价 20 分。
""".strip()

SYNTHETIC_UPLOAD_BID_A = """
[定稿A-外部上传唯一标识-ALPHA-901]
第一章 投标函
投标总报价：480万元（小写：4800000元）。
投标有效期：90日历天。
投标保证金：已从基本户缴纳人民币10万元，附银行回单。
法定代表人签字：张三，已加盖合成科技有限公司公章及骑缝章。
第二章 技术方案与实质性响应
★1. 我司方案支持 8000 TPS 高并发与同城双活容灾架构，完全满足招标要求。
★2. 项目工期 150 日历天，提供 3 年免费质保与 7x24 运维响应。
我司为独立投标人，具备完整资质证书与近三年同类项目业绩。
""".strip()

SYNTHETIC_CHAPTER_BID_B = """
[站内章节B-编辑正文唯一标识-BETA-204]
投标总报价：482万元（小写：4820000元）。
投标有效期：90日历天。
投标保证金：已按要求缴纳10万元。
法定代表人签字：李四，已加盖合成测试工程公司公章。
★1. 系统支持 6000 TPS 并采用双活架构。
★2. 工期 160 日历天，质保期 3 年。
独立投标人，满足全部资质与业绩要求。
""".strip()

SYNTHETIC_UPLOAD_BID_DRAFT2 = """
[定稿Draft2-新版上传标识-GAMMA-309]
投标总报价：485万元（小写：4850000元）。
投标有效期：90日历天。
投标保证金：已按要求缴纳10万元。
法定代表人签字：王五，已加盖新版测试公司公章。
★1. 系统支持 7200 TPS 并采用双活架构。
★2. 工期 155 日历天，质保期 3 年。
独立投标人，非联合体投标，无需样品。
""".strip()


def _detect_skill_kind(messages: list[dict[str, Any]]) -> str:
    """根据 system prompt 首行精确识别当前调用的检查 Skill 类型，避免关键词交叉误判。"""
    sys_lines: list[str] = []
    for msg in messages or []:
        if str(msg.get("role", "")) == "system":
            content = str(msg.get("content", "")).strip()
            if content:
                sys_lines.append(content.splitlines()[0])
    first_line = "\n".join(sys_lines)

    if "合规性检查专家" in first_line:
        return "compliance"
    if "废标条款提取专家" in first_line:
        return "disqualification_extract"
    if "废标风险检查专家" in first_line:
        return "disqualification"
    if "资质证书核查专家" in first_line:
        return "qualification"
    if "贴合度与针对性评审专家" in first_line:
        return "fit_score"
    if "投标保证金核查专家" in first_line:
        return "deposit"
    if "签字盖章核查专家" in first_line:
        return "signature"
    if "投标有效期核查专家" in first_line:
        return "validity"
    if "一致性校验专家" in first_line:
        return "consistency"
    if "实质性要求" in first_line:
        return "mandatory_req"
    if "投标文件完整性核查专家" in first_line:
        return "doc_integrity"
    if "文本质量检查专家" in first_line:
        return "ai_text"
    if "交叉比对专家" in first_line:
        return "cross_check"
    if "报价逻辑闭环检查专家" in first_line:
        return "pricing_logic"
    if "样品/检测报告核查专家" in first_line:
        return "sample_report"
    if "联合投标协议核查专家" in first_line:
        return "joint_bid"
    if "电子投标提交核查专家" in first_line:
        return "ebid_submit"
    return "generic"


def _make_valid_low_response(kind: str) -> dict[str, Any]:
    """返回包含明确核查证据的合法低风险结构化结果。"""
    if kind == "disqualification_extract":
        return {
            "clauses": [
                {
                    "id": "DQ-001",
                    "clause_no": "第一章",
                    "content": "签字盖章及投标有效期符合90日历天要求",
                    "category": "形式评审",
                    "evidence_required": "投标函签字盖章",
                }
            ]
        }
    if kind == "disqualification":
        return {
            "items": [
                {
                    "clause_id": "DQ-001",
                    "source_location": "第一章",
                    "clause_content": "签字盖章及投标有效期符合90日历天要求",
                    "response_found": True,
                    "response_content": "投标函已明确90日历天并已签字盖章",
                    "response_location": "第一章 投标函",
                    "response_quality": "明确",
                    "status": "compliant",
                    "severity": "minor",
                    "risk_level": "low",
                    "gap_analysis": "",
                    "suggestion": "",
                }
            ],
            "total_clauses": 1,
            "fully_responded": 1,
            "partial": 0,
            "missing": 0,
            "has_critical_issues": False,
            "risk_level": "low",
        }
    if kind == "compliance":
        return {
            "items": [
                {
                    "requirement": "系统并发响应能力与工期响应",
                    "status": "compliant",
                    "bid_response": "明确响应并发指标及工期要求",
                    "suggestion": "",
                }
            ],
            "summary": {"total": 1, "compliant": 1, "partial": 0, "non_compliant": 0},
            "risk_level": "low",
        }
    if kind == "mandatory_req":
        return {
            "items": [
                {
                    "param_id": "MP-001",
                    "clause_no": "★1",
                    "marker": "★",
                    "requirement": "系统并发响应能力须不低于 5000 TPS",
                    "bid_response": "支持 8000 TPS 与双活部署",
                    "deviation": "正偏离",
                    "status": "pass",
                    "evidence_status": "已提供",
                    "suggestion": "",
                }
            ],
            "risk_level": "low",
        }
    if kind == "fit_score":
        return {
            "fit_score": 92.0,
            "risk_level": "low",
            "dimensions": {
                "content_fit": {"score": 92, "detail": "紧扣招标业务需求"},
                "technical_targeting": {"score": 93, "detail": "技术方案定制化充分"},
                "scoring_coverage": {"score": 91, "detail": "覆盖全部评分项"},
                "disqualification_response": {"score": 95, "detail": "废标条款全面响应"},
            },
            "generic_phrases_found": [],
            "suggestions": [],
        }
    if kind == "ai_text":
        return {
            "total_issues": 0,
            "by_type": {"ai_cliche": 0, "empty_promise": 0, "vague_expression": 0},
            "issues": [],
            "overall_quality": "good",
            "risk_level": "low",
            "summary": "正文表述具体客观，未发现明显套话或空洞承诺。",
        }
    if kind == "cross_check":
        return {
            "items": [
                {
                    "seq": 1,
                    "category": "技术方案",
                    "scoring_item": "系统高并发与双活架构方案",
                    "score": 50,
                    "source_location": "评分标准第1条",
                    "scoring_criteria": "支持5000 TPS及双活容灾",
                    "response_status": "answered",
                    "response_content": "支持8000 TPS与同城双活容灾架构",
                    "response_location": "第二章",
                    "gap_analysis": "",
                    "suggestion": "",
                }
            ],
            "risk_level": "low",
        }
    if kind == "consistency":
        return {
            "checks": [
                {
                    "check_name": "报价金额与工期前后一致",
                    "category": "关键数据",
                    "status": "consistent",
                    "detail": "大小写报价与工期一致",
                    "suggestion": "",
                }
            ],
            "risk_level": "low",
        }
    return {
        "checks": [
            {
                "check_name": f"{kind} 核心条款核查",
                "status": "pass",
                "detail": "投标文件已明确响应招标要求并附佐证",
                "suggestion": "",
            }
        ],
        "risk_level": "low",
        "has_critical_issues": False,
    }


class MockCheckLLM:
    """可编程 Mock LLM：记录每次调用接收到的完整 prompt，并按场景返回合成 JSON / 空对象 / 缺字段 / 超时异常。"""

    def __init__(
        self,
        *,
        mode: str = "valid_low",
        overrides: dict[str, Any] | None = None,
    ) -> None:
        self.mode = mode
        self.overrides = dict(overrides or {})
        self.calls: list[dict[str, Any]] = []

    async def collect_json(
        self,
        messages: list[dict[str, Any]],
        temperature: float = 0.1,
        **kwargs: Any,
    ) -> Any:
        kind = _detect_skill_kind(messages)
        joined = "\n".join(str(m.get("content", "")) for m in (messages or []))
        self.calls.append({"kind": kind, "prompt": joined, "messages": messages})

        if kind in self.overrides:
            action = self.overrides[kind]
            if isinstance(action, BaseException):
                raise action
            if callable(action):
                res = action(kind, messages)
                if isinstance(res, BaseException):
                    raise res
                return res
            return action

        if self.mode == "empty_json":
            return {}
        if self.mode == "missing_fields":
            return {"risk_level": "low", "summary": {"total": 0, "passed": 0}}
        if self.mode == "empty_list_no_reason":
            if kind in ("compliance", "disqualification", "mandatory_req"):
                return {"items": [], "risk_level": "low"}
            if kind == "fit_score":
                return {"dimensions": [], "risk_level": "low"}
            if kind == "ai_text":
                return {"issues": []}
            return {"checks": [], "risk_level": "low"}
        if self.mode == "timeout_all":
            raise asyncio.TimeoutError("simulated llm timeout")
        return _make_valid_low_response(kind)


class AuditA1A2CheckTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self._orig_env = os.environ.copy()
        self._tmp_dir = tempfile.TemporaryDirectory()
        base = Path(self._tmp_dir.name)
        self._db_path = base / "test_audit_a1_a2.db"

        os.environ["BMP_DEBUG"] = "false"
        os.environ["BMP_DB_TYPE"] = "sqlite"
        os.environ["BMP_SQLITE_PATH"] = str(self._db_path)
        os.environ["BMP_DATA_DIR"] = str(base / "data_root")
        os.environ["BMP_AUTH_ENABLED"] = "true"
        os.environ["BMP_ADMIN_EMAIL"] = "admin@audit.test"
        os.environ["BMP_ADMIN_PASSWORD"] = "AdminStrong#2026"
        os.environ["BMP_ADMIN_NAME"] = "审计管理员"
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
        self.client = httpx.AsyncClient(transport=transport, base_url="https://bid.audit.test")

        token, user = await self._login("admin@audit.test", "AdminStrong#2026")
        self.headers = {"Authorization": f"Bearer {token}"}
        self.user = user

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

    async def _login(self, email: str, password: str) -> tuple[str, dict[str, Any]]:
        resp = await self.client.post(
            "/api/auth/login",
            json={"email": email, "password": password},
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        data = resp.json()
        return data["token"], data["user"]

    async def _create_project_with_tender(
        self,
        name: str,
        *,
        tender_text: str = SYNTHETIC_TENDER_TEXT,
        chapter_title: str | None = None,
        chapter_content: str | None = None,
    ) -> tuple[str, str | None]:
        r = await self.client.post("/api/projects/", headers=self.headers, params={"name": name})
        self.assertEqual(r.status_code, 200, r.text)
        body = r.json()
        project_id = body.get("project_id") or body.get("id")
        self.assertTrue(project_id, body)

        chapter_id: str | None = None
        async with async_session()() as db:
            tender_doc = Document(
                project_id=project_id,
                type=DocumentType.TENDER.value,
                file_path=str(get_settings().get_projects_dir() / project_id / "tender.txt"),
                original_name="synthetic_tender.txt",
                file_size=len(tender_text.encode("utf-8")),
                parsed_content=tender_text,
            )
            db.add(tender_doc)
            if chapter_title is not None:
                ch = Chapter(
                    project_id=project_id,
                    title=chapter_title,
                    content=chapter_content or "",
                    sort_order=1,
                    status="draft",
                )
                db.add(ch)
                await db.flush()
                chapter_id = str(ch.id)
            await db.commit()
        return str(project_id), chapter_id

    async def _upload_bid_txt(self, project_id: str, filename: str, content: str) -> dict[str, Any]:
        resp = await self.client.post(
            f"/api/check/{project_id}/upload-bid",
            headers=self.headers,
            files={"file": (filename, content.encode("utf-8"), "text/plain")},
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        return resp.json()

    async def _run_full_check_sync(
        self,
        project_id: str,
        mock_llm: MockCheckLLM,
        *,
        tender_text: str = SYNTHETIC_TENDER_TEXT,
        bid_text: str,
        bid_source: dict[str, Any],
    ) -> dict[str, Any]:
        tm = TaskManager.instance()
        task = tm.create_task("full_check", owner_id=str(self.user["id"]), project_id=project_id)
        return await _run_full_check_background(
            task,
            project_id=project_id,
            project_name="全面检查测试项目",
            user_id=str(self.user["id"]),
            tender_text=tender_text,
            bid_text=bid_text,
            analysis_ctx={},
            manual_confirmed_ids=[],
            gateway=mock_llm,
            source="project",
            bid_source=bid_source,
        )

    # =========================================================================
    # A1 验收测试：审查定稿来源锁定、显式切换、三端一致与失效报错不静默回退
    # =========================================================================

    async def test_a1_upload_lock_chapter_edit_explicit_switch_and_delete_error(self) -> None:
        project_id, chapter_id = await self._create_project_with_tender(
            "A1 定稿锁定与显式切换测试",
            chapter_title="投标响应正文",
            chapter_content="初始站内章节草稿内容。",
        )
        self.assertIsNotNone(chapter_id)

        # Step 1: 上传外部定稿 A -> 自动锁定项目审查来源为定稿 A
        up_a = await self._upload_bid_txt(project_id, "final_bid_A.txt", SYNTHETIC_UPLOAD_BID_A)
        doc_a_id = up_a["document_id"]
        expected_sha_a = compute_content_sha256(SYNTHETIC_UPLOAD_BID_A)
        expected_ver_a = build_bid_source_version("upload", expected_sha_a, document_id=doc_a_id)
        self.assertEqual(up_a["bid_source"]["source"], "upload")
        self.assertEqual(up_a["bid_source"]["document_id"], doc_a_id)
        self.assertEqual(up_a["bid_source"]["content_sha256"], expected_sha_a)
        self.assertEqual(up_a["bid_source"]["version"], expected_ver_a)

        # Step 2: 编辑站内章节 B，并将 updated_at 推后 10 分钟（模拟编辑章节晚于上传定稿）
        async with async_session()() as db:
            ch = (await db.execute(select(Chapter).where(Chapter.id == chapter_id))).scalar_one()
            ch.content = SYNTHETIC_CHAPTER_BID_B
            ch.updated_at = datetime.now() + timedelta(minutes=10)
            await db.commit()

        # 验证 GET /api/check/bid-source/{project_id} 仍锁定在外部定稿 A，未静默切回章节 B
        r_src = await self.client.get(f"/api/check/bid-source/{project_id}", headers=self.headers)
        self.assertEqual(r_src.status_code, 200, r_src.text)
        src_info = r_src.json()
        self.assertEqual(src_info["status"], "valid")
        self.assertEqual(src_info["effective"]["source"], "upload")
        self.assertEqual(src_info["effective"]["document_id"], doc_a_id)
        self.assertEqual(src_info["effective"]["content_sha256"], expected_sha_a)
        self.assertEqual(src_info["effective"]["version"], expected_ver_a)

        # Step 3: 验证 HTTP 单项检查、MCP 工具、落库与导出报告三处全部使用定稿 A
        llm_http = MockCheckLLM(mode="valid_low")
        with patch("services.routers.check.get_agent_llm", return_value=llm_http):
            r_sig = await self.client.post(f"/api/check/{project_id}/signature", headers=self.headers)
        self.assertEqual(r_sig.status_code, 200, r_sig.text)
        sig_body = r_sig.json()
        self.assertTrue(sig_body["success"])
        self.assertEqual(sig_body["bid_source"]["source"], "upload")
        self.assertEqual(sig_body["bid_source"]["document_id"], doc_a_id)
        self.assertEqual(sig_body["bid_source"]["content_sha256"], expected_sha_a)
        self.assertEqual(sig_body["bid_source"]["version"], expected_ver_a)
        self.assertEqual(len(llm_http.calls), 1)
        self.assertIn("ALPHA-901", llm_http.calls[0]["prompt"])
        self.assertNotIn("BETA-204", llm_http.calls[0]["prompt"])

        # MCP run_compliance_check 与 run_full_check 均须使用外部定稿 A（不再忽略上传定稿！）
        llm_mcp = MockCheckLLM(mode="valid_low")
        with patch("services.llm_factory.get_agent_llm", return_value=llm_mcp):
            mcp_comp_raw = await mcp_server.run_compliance_check(project_id)
            mcp_full_raw = await mcp_server.run_full_check(project_id)
        mcp_comp = json.loads(mcp_comp_raw)
        mcp_full = json.loads(mcp_full_raw)

        self.assertTrue(mcp_comp["success"], mcp_comp)
        self.assertEqual(mcp_comp["bid_source"]["source"], "upload")
        self.assertEqual(mcp_comp["bid_source"]["document_id"], doc_a_id)
        self.assertEqual(mcp_comp["bid_source"]["content_sha256"], expected_sha_a)
        self.assertEqual(mcp_comp["bid_source"]["version"], expected_ver_a)

        self.assertTrue(mcp_full["success"], mcp_full)
        self.assertEqual(mcp_full["bid_source"]["source"], "upload")
        self.assertEqual(mcp_full["bid_source"]["document_id"], doc_a_id)
        self.assertEqual(mcp_full["bid_source"]["content_sha256"], expected_sha_a)
        self.assertEqual(mcp_full["bid_source"]["version"], expected_ver_a)
        self.assertTrue(len(llm_mcp.calls) >= 2)
        for call in llm_mcp.calls:
            # 确认全部 MCP 检查 LLM 输入中均为定稿 A，绝不混入章节 B
            if "ALPHA-901" in call["prompt"] or "BETA-204" in call["prompt"]:
                self.assertIn("ALPHA-901", call["prompt"])
                self.assertNotIn("BETA-204", call["prompt"])

        # 校验落库 CheckReport（DB + HTTP 列表/详情 + 导出 markdown/html/json）全部带有定稿 A 元数据
        sig_report_id = sig_body["report_id"]
        r_det = await self.client.get(
            f"/api/check/{project_id}/reports/{sig_report_id}",
            headers=self.headers,
        )
        self.assertEqual(r_det.status_code, 200, r_det.text)
        det_body = r_det.json()
        self.assertEqual(det_body["bid_source"]["document_id"], doc_a_id)
        self.assertEqual(det_body["bid_source"]["content_sha256"], expected_sha_a)
        self.assertEqual(det_body["results"]["bid_source"]["version"], expected_ver_a)
        self.assertEqual(det_body["summary"]["bid_source"]["version"], expected_ver_a)

        r_md = await self.client.get(
            f"/api/check/{project_id}/reports/{sig_report_id}/export?format=markdown",
            headers=self.headers,
        )
        self.assertEqual(r_md.status_code, 200, r_md.text)
        self.assertIn(expected_sha_a[:12], r_md.text)
        self.assertIn("final_bid_A.txt", r_md.text)
        self.assertIn(expected_ver_a, r_md.text)

        r_json = await self.client.get(
            f"/api/check/{project_id}/reports/{sig_report_id}/export?format=json",
            headers=self.headers,
        )
        self.assertEqual(r_json.status_code, 200, r_json.text)
        exported_json = json.loads(r_json.text)
        self.assertEqual(exported_json["bid_source"]["document_id"], doc_a_id)
        self.assertEqual(exported_json["bid_source"]["content_sha256"], expected_sha_a)

        # Step 4: 显式切换为站内章节 B -> HTTP、MCP、落库/导出三处全部同步切换为 B
        r_switch_b = await self.client.put(
            f"/api/check/bid-source/{project_id}",
            headers=self.headers,
            json={"source": "chapters"},
        )
        self.assertEqual(r_switch_b.status_code, 200, r_switch_b.text)
        switch_b = r_switch_b.json()
        expected_chapter_text = f"## 投标响应正文\n{SYNTHETIC_CHAPTER_BID_B}"
        expected_sha_b = compute_content_sha256(expected_chapter_text)
        expected_ver_b = build_bid_source_version("chapters", expected_sha_b)
        self.assertEqual(switch_b["bid_source"]["source"], "chapters")
        self.assertIsNone(switch_b["bid_source"]["document_id"])
        self.assertEqual(switch_b["bid_source"]["content_sha256"], expected_sha_b)
        self.assertEqual(switch_b["bid_source"]["version"], expected_ver_b)

        llm_http_b = MockCheckLLM(mode="valid_low")
        with patch("services.routers.check.get_agent_llm", return_value=llm_http_b):
            r_sig_b = await self.client.post(f"/api/check/{project_id}/signature", headers=self.headers)
        self.assertEqual(r_sig_b.status_code, 200, r_sig_b.text)
        sig_b_body = r_sig_b.json()
        self.assertEqual(sig_b_body["bid_source"]["source"], "chapters")
        self.assertIsNone(sig_b_body["bid_source"]["document_id"])
        self.assertEqual(sig_b_body["bid_source"]["content_sha256"], expected_sha_b)
        self.assertEqual(sig_b_body["bid_source"]["version"], expected_ver_b)
        self.assertIn("BETA-204", llm_http_b.calls[0]["prompt"])
        self.assertNotIn("ALPHA-901", llm_http_b.calls[0]["prompt"])

        llm_mcp_b = MockCheckLLM(mode="valid_low")
        with patch("services.llm_factory.get_agent_llm", return_value=llm_mcp_b):
            mcp_comp_b = json.loads(await mcp_server.run_compliance_check(project_id))
        self.assertTrue(mcp_comp_b["success"], mcp_comp_b)
        self.assertEqual(mcp_comp_b["bid_source"]["source"], "chapters")
        self.assertIsNone(mcp_comp_b["bid_source"]["document_id"])
        self.assertEqual(mcp_comp_b["bid_source"]["content_sha256"], expected_sha_b)
        self.assertEqual(mcp_comp_b["bid_source"]["version"], expected_ver_b)
        self.assertIn("BETA-204", llm_mcp_b.calls[0]["prompt"])
        self.assertNotIn("ALPHA-901", llm_mcp_b.calls[0]["prompt"])

        r_md_b = await self.client.get(
            f"/api/check/{project_id}/reports/{sig_b_body['report_id']}/export?format=markdown",
            headers=self.headers,
        )
        self.assertEqual(r_md_b.status_code, 200, r_md_b.text)
        self.assertIn(expected_sha_b[:12], r_md_b.text)
        self.assertIn("站内生成章节", r_md_b.text)

        # Step 5: 显式切回外部定稿 A -> 删除 A 且不重新选择 -> 三处均明确报错且绝不静默回退到章节 B
        r_switch_a = await self.client.put(
            f"/api/check/bid-source/{project_id}",
            headers=self.headers,
            json={"source": "upload", "document_id": doc_a_id},
        )
        self.assertEqual(r_switch_a.status_code, 200, r_switch_a.text)

        r_del = await self.client.delete(
            f"/api/check/{project_id}/bid-documents",
            headers=self.headers,
        )
        self.assertEqual(r_del.status_code, 200, r_del.text)
        self.assertTrue(r_del.json()["source_invalidated"])

        async with async_session()() as db:
            reports_before = len(
                (await db.execute(select(CheckReport).where(CheckReport.project_id == project_id)))
                .scalars()
                .all()
            )

        # 检查来源查询显式提示失效
        r_src_inv = await self.client.get(f"/api/check/bid-source/{project_id}", headers=self.headers)
        self.assertEqual(r_src_inv.status_code, 200, r_src_inv.text)
        src_inv = r_src_inv.json()
        self.assertEqual(src_inv["status"], "invalid")
        self.assertEqual(src_inv["code"], "BID_SOURCE_INVALID")

        # HTTP 检查端点全部返回 409 且绝不触发 LLM 或回退至章节 B
        llm_should_not_run = MockCheckLLM(mode="valid_low")
        with patch("services.routers.check.get_agent_llm", return_value=llm_should_not_run):
            for ep in ("signature", "compliance", "full-check", "selfcheck", "risk-score"):
                resp_err = await self.client.post(f"/api/check/{project_id}/{ep}", headers=self.headers)
                self.assertEqual(resp_err.status_code, 409, f"{ep} should return 409, got {resp_err.status_code}: {resp_err.text}")
                self.assertEqual(resp_err.headers.get("x-error-code"), "BID_SOURCE_INVALID")
                self.assertIn("重新选择", resp_err.json()["detail"])

        # MCP 检查工具全部返回结构化 409 / BID_SOURCE_INVALID 错误且不触发 LLM
        with patch("services.llm_factory.get_agent_llm", return_value=llm_should_not_run):
            mcp_err_comp = json.loads(await mcp_server.run_compliance_check(project_id))
            mcp_err_full = json.loads(await mcp_server.run_full_check(project_id))
            mcp_err_sc = json.loads(await mcp_server.run_selfcheck(project_id))

        for name, err_obj in (
            ("run_compliance_check", mcp_err_comp),
            ("run_full_check", mcp_err_full),
            ("run_selfcheck", mcp_err_sc),
        ):
            self.assertFalse(err_obj.get("success", True), f"{name}: {err_obj}")
            self.assertEqual(err_obj.get("code"), "BID_SOURCE_INVALID", f"{name}: {err_obj}")
            self.assertEqual(err_obj.get("status_code"), 409, f"{name}: {err_obj}")
            self.assertEqual(err_obj.get("action_required"), "reselect_bid_source", f"{name}: {err_obj}")

        self.assertEqual(len(llm_should_not_run.calls), 0, "失效来源不应调用 LLM 回退审查")

        # 确认没有新建任何回退到章节 B 的报告
        async with async_session()() as db:
            reports_after = len(
                (await db.execute(select(CheckReport).where(CheckReport.project_id == project_id)))
                .scalars()
                .all()
            )
        self.assertEqual(reports_after, reports_before)

    async def test_a1_chapters_emptied_and_ambiguous_never_fallback(self) -> None:
        # 1) 显式选择站内章节后清空所有章节（同时存在外部上传定稿）-> 报 409 且绝不静默回退到上传定稿
        project_id, chapter_id = await self._create_project_with_tender(
            "A1 章节清空不回退与多来源歧义测试",
            chapter_title="投标正文",
            chapter_content=SYNTHETIC_CHAPTER_BID_B,
        )
        await self._upload_bid_txt(project_id, "backup_upload.txt", SYNTHETIC_UPLOAD_BID_A)
        r_sw = await self.client.put(
            f"/api/check/bid-source/{project_id}",
            headers=self.headers,
            json={"source": "chapters"},
        )
        self.assertEqual(r_sw.status_code, 200, r_sw.text)

        async with async_session()() as db:
            ch = (await db.execute(select(Chapter).where(Chapter.id == chapter_id))).scalar_one()
            ch.content = "   "
            await db.commit()

        r_http = await self.client.post(f"/api/check/{project_id}/signature", headers=self.headers)
        self.assertEqual(r_http.status_code, 409, r_http.text)
        self.assertEqual(r_http.headers.get("x-error-code"), "BID_SOURCE_INVALID")

        mcp_err = json.loads(await mcp_server.run_compliance_check(project_id))
        self.assertFalse(mcp_err["success"])
        self.assertEqual(mcp_err["code"], "BID_SOURCE_INVALID")

        # 2) 从未显式选稿但同时存在外部上传定稿与站内章节 -> 报 409 BID_SOURCE_AMBIGUOUS，不按时间戳猜
        project_amb, _ = await self._create_project_with_tender(
            "A1 未选稿双来源歧义测试",
            chapter_title="技术方案",
            chapter_content=SYNTHETIC_CHAPTER_BID_B,
        )
        async with async_session()() as db:
            db.add(
                Document(
                    project_id=project_amb,
                    type=DocumentType.BID.value,
                    file_path=str(get_settings().get_projects_dir() / project_amb / "legacy.txt"),
                    original_name="legacy_bid.txt",
                    file_size=len(SYNTHETIC_UPLOAD_BID_A.encode("utf-8")),
                    parsed_content=SYNTHETIC_UPLOAD_BID_A,
                )
            )
            await db.commit()

        r_amb_src = await self.client.get(f"/api/check/bid-source/{project_amb}", headers=self.headers)
        self.assertEqual(r_amb_src.status_code, 200)
        self.assertEqual(r_amb_src.json()["status"], "ambiguous")
        self.assertEqual(r_amb_src.json()["code"], "BID_SOURCE_AMBIGUOUS")

        r_amb_check = await self.client.post(f"/api/check/{project_amb}/signature", headers=self.headers)
        self.assertEqual(r_amb_check.status_code, 409, r_amb_check.text)
        self.assertEqual(r_amb_check.headers.get("x-error-code"), "BID_SOURCE_AMBIGUOUS")

        # 3) 从未显式选稿且仅有唯一可用来源（仅章节）-> 首次解析自动初始化并固化
        project_auto, _ = await self._create_project_with_tender(
            "A1 唯一来源自动初始化测试",
            chapter_title="投标章节",
            chapter_content=SYNTHETIC_CHAPTER_BID_B,
        )
        llm_auto = MockCheckLLM(mode="valid_low")
        with patch("services.routers.check.get_agent_llm", return_value=llm_auto):
            r_auto = await self.client.post(f"/api/check/{project_auto}/signature", headers=self.headers)
        self.assertEqual(r_auto.status_code, 200, r_auto.text)
        auto_body = r_auto.json()
        self.assertEqual(auto_body["bid_source"]["source"], "chapters")
        self.assertTrue(auto_body["bid_source"]["content_sha256"])

        async with async_session()() as db:
            proj = (await db.execute(select(Project).where(Project.id == project_auto))).scalar_one()
            self.assertEqual((proj.config or {}).get("check_bid_source", {}).get("source"), "chapters")

    # =========================================================================
    # A2 验收测试 ①：模型返回空 JSON `{}` 严禁给 low 或放行
    # =========================================================================

    async def test_a2_case1_empty_json_never_low_or_release(self) -> None:
        project_id, _ = await self._create_project_with_tender("A2-Case1-空JSON测试")
        up = await self._upload_bid_txt(project_id, "draft_empty_json.txt", SYNTHETIC_UPLOAD_BID_A)
        bid_source = up["bid_source"]

        llm_empty = MockCheckLLM(mode="empty_json")
        with patch("services.routers.check.get_agent_llm", return_value=llm_empty):
            for ep in ("signature", "compliance", "deposit", "fit-score", "ai-text-check"):
                resp = await self.client.post(f"/api/check/{project_id}/{ep}", headers=self.headers)
                self.assertEqual(resp.status_code, 200, f"{ep}: {resp.text}")
                body = resp.json()
                self.assertEqual(body["evaluation_status"], EVAL_UNEVALUATED, f"{ep}: {body}")
                self.assertEqual(body["risk_level"], RISK_UNRATED, f"{ep}: {body}")
                self.assertNotEqual(body["risk_level"], RISK_LOW, f"{ep} must never be low")
                self.assertFalse(body["can_release"], f"{ep}: {body}")
                self.assertFalse(body["gate_passed"], f"{ep}: {body}")
                self.assertEqual(body["data"]["evaluation_status"], EVAL_UNEVALUATED, f"{ep}: {body}")
                self.assertEqual(body["data"]["risk_level"], RISK_UNRATED, f"{ep}: {body}")

                # 详情 API 与单项响应一致
                det = (
                    await self.client.get(
                        f"/api/check/{project_id}/reports/{body['report_id']}",
                        headers=self.headers,
                    )
                ).json()
                self.assertEqual(det["evaluation_status"], EVAL_UNEVALUATED)
                self.assertEqual(det["risk_level"], RISK_UNRATED)
                self.assertFalse(det["can_release"])
                self.assertFalse(det["gate_passed"])

        # 全面体检汇总（_run_full_check_background）面对空 JSON `{}` 也严禁放行或给 low
        full_payload = await self._run_full_check_sync(
            project_id,
            MockCheckLLM(mode="empty_json"),
            bid_text=SYNTHETIC_UPLOAD_BID_A,
            bid_source=bid_source,
        )
        self.assertFalse(full_payload["coverage_complete"], full_payload)
        self.assertFalse(full_payload["can_release"], full_payload)
        self.assertFalse(full_payload["gate_passed"], full_payload)
        self.assertGreater(full_payload["unevaluated_count"], 0, full_payload)
        self.assertNotEqual(full_payload["risk_level"], RISK_LOW, full_payload)
        self.assertNotIn("未发现高风险问题，可进入人工终审确认", full_payload["conclusion"])
        self.assertNotIn("低风险通过", full_payload["conclusion"])
        self.assertIn("未完成有效评估", full_payload["conclusion"])

        # FullCheckSkill 汇总同样一致
        async with async_session()() as db:
            fc_res = await FullCheckSkill().safe_execute(
                SkillContext(
                    project_id=project_id,
                    db=db,
                    llm=MockCheckLLM(mode="empty_json"),
                    parameters={
                        "tender_text": SYNTHETIC_TENDER_TEXT,
                        "bid_text": SYNTHETIC_UPLOAD_BID_A,
                        "bid_source": bid_source,
                        "persist_reports": False,
                    },
                )
            )
        self.assertTrue(fc_res.success)
        fc_data = fc_res.data
        self.assertFalse(fc_data["coverage_complete"])
        self.assertFalse(fc_data["can_release"])
        self.assertFalse(fc_data["gate_passed"])
        self.assertNotEqual(fc_data["risk_level"], RISK_LOW)
        self.assertNotIn("未发现高风险问题，可进入人工终审确认", fc_data["conclusion"])

        # 最新/历史 API 保持一致
        r_reps = await self.client.get(
            f"/api/check/{project_id}/reports?include_latest_detail=true",
            headers=self.headers,
        )
        self.assertEqual(r_reps.status_code, 200)
        reps_body = r_reps.json()
        latest = reps_body["latest_report_detail"]
        self.assertIsNotNone(latest)
        self.assertNotEqual(latest["risk_level"], RISK_LOW)
        self.assertFalse(latest["can_release"])
        self.assertFalse(latest["gate_passed"])

    # =========================================================================
    # A2 验收测试 ②：缺核心字段 / 无依据空列表 -> unevaluated；合法不适用 -> not_applicable
    # =========================================================================

    async def test_a2_case2_missing_fields_unevaluated_and_valid_not_applicable(self) -> None:
        project_id, _ = await self._create_project_with_tender("A2-Case2-缺字段与合法不适用测试")
        await self._upload_bid_txt(project_id, "draft_missing.txt", SYNTHETIC_UPLOAD_BID_A)

        # 缺核心列表字段（模型声称 risk_level="low" 但没给 checks/items）
        for mode_name in ("missing_fields", "empty_list_no_reason"):
            llm_bad = MockCheckLLM(mode=mode_name)
            with patch("services.routers.check.get_agent_llm", return_value=llm_bad):
                for ep in ("signature", "deposit", "compliance"):
                    resp = await self.client.post(f"/api/check/{project_id}/{ep}", headers=self.headers)
                    self.assertEqual(resp.status_code, 200, f"{mode_name}/{ep}: {resp.text}")
                    body = resp.json()
                    self.assertEqual(body["evaluation_status"], EVAL_UNEVALUATED, f"{mode_name}/{ep}: {body}")
                    self.assertEqual(body["risk_level"], RISK_UNRATED, f"{mode_name}/{ep}: {body}")
                    self.assertFalse(body["can_release"], f"{mode_name}/{ep}: {body}")
                    self.assertFalse(body["gate_passed"], f"{mode_name}/{ep}: {body}")

        # 合法不适用场景：非联合体项目（通过 consortium_info 明确不适用）与无样品要求项目（明确 not_applicable + reason）
        na_llm = MockCheckLLM(
            overrides={
                "joint_bid": {
                    "consortium_info": {
                        "is_consortium_bid": False,
                        "allowed_by_tender": False,
                    },
                    "checks": [],
                },
                "sample_report": {
                    "not_applicable": True,
                    "not_applicable_reason": "招标文件明确说明本项目无需提供实物样品或型式检测报告。",
                    "checks": [],
                },
            }
        )
        jb_res = await JointBidCheckSkill().safe_execute(
            SkillContext(
                project_id=project_id,
                db=None,
                llm=na_llm,
                parameters={"tender_text": SYNTHETIC_TENDER_TEXT, "bid_text": SYNTHETIC_UPLOAD_BID_A},
            )
        )
        self.assertTrue(jb_res.success)
        self.assertEqual(jb_res.data["evaluation_status"], EVAL_NOT_APPLICABLE)
        self.assertEqual(jb_res.data["risk_level"], RISK_NOT_APPLICABLE)
        self.assertTrue(jb_res.data["can_release"])
        self.assertTrue(jb_res.data["gate_passed"])

        sr_res = await SampleReportCheckSkill().safe_execute(
            SkillContext(
                project_id=project_id,
                db=None,
                llm=na_llm,
                parameters={"tender_text": SYNTHETIC_TENDER_TEXT, "bid_text": SYNTHETIC_UPLOAD_BID_A},
            )
        )
        self.assertTrue(sr_res.success)
        self.assertEqual(sr_res.data["evaluation_status"], EVAL_NOT_APPLICABLE)
        self.assertEqual(sr_res.data["risk_level"], RISK_NOT_APPLICABLE)
        self.assertTrue(sr_res.data["can_release"])
        self.assertTrue(sr_res.data["gate_passed"])

    # =========================================================================
    # A2 验收测试 ③：子项超时 / 异常 -> 严禁放行或给 low，且汇总与最新/历史 API 一致
    # =========================================================================

    async def test_a2_case3_subcheck_timeout_and_exception_block_release(self) -> None:
        project_id, _ = await self._create_project_with_tender("A2-Case3-子项超时与异常测试")
        up = await self._upload_bid_txt(project_id, "draft_timeout.txt", SYNTHETIC_UPLOAD_BID_A)
        bid_source = up["bid_source"]

        overrides = {
            "signature": asyncio.TimeoutError("signature check timed out"),
            "deposit": RuntimeError("upstream gateway 502 error"),
        }

        # 1) HTTP 全面体检后台汇总（_run_full_check_background）
        payload = await self._run_full_check_sync(
            project_id,
            MockCheckLLM(mode="valid_low", overrides=overrides),
            bid_text=SYNTHETIC_UPLOAD_BID_A,
            bid_source=bid_source,
        )
        self.assertTrue(payload["success"])
        self.assertFalse(payload["coverage_complete"], payload)
        self.assertFalse(payload["can_release"], payload)
        self.assertFalse(payload["gate_passed"], payload)
        self.assertEqual(payload["risk_level"], RISK_UNRATED, payload)
        self.assertGreaterEqual(payload["unevaluated_count"], 2)
        self.assertIn("signature", payload["failed_checks"])
        self.assertIn("deposit", payload["failed_checks"])
        self.assertIn("signature", payload["missing_mandatory_checks"])
        self.assertIn("deposit", payload["missing_mandatory_checks"])
        self.assertNotIn("未发现高风险问题，可进入人工终审确认", payload["conclusion"])
        self.assertNotIn("低风险通过", payload["conclusion"])

        # 自查清单与风险评分同步阻断放行
        self.assertFalse(payload["selfcheck"]["can_release"])
        self.assertFalse(payload["selfcheck"]["gate_passed"])
        self.assertNotEqual(payload["selfcheck"]["risk_level"], RISK_LOW)
        self.assertFalse(payload["risk_score"]["can_release"])
        self.assertFalse(payload["risk_score"]["gate_passed"])
        self.assertNotEqual(payload["risk_score"]["risk_level"], RISK_LOW)

        # 2) 校验 GET /reports?include_latest_detail=true 中单项、汇总、最新状态完全一致
        r_reps = await self.client.get(
            f"/api/check/{project_id}/reports?include_latest_detail=true",
            headers=self.headers,
        )
        self.assertEqual(r_reps.status_code, 200)
        reps_body = r_reps.json()
        latest_by_type = reps_body["latest_by_type"]
        self.assertEqual(latest_by_type["signature"]["evaluation_status"], EVAL_UNEVALUATED)
        self.assertEqual(latest_by_type["signature"]["risk_level"], RISK_UNRATED)
        self.assertFalse(latest_by_type["signature"]["can_release"])
        self.assertEqual(latest_by_type["deposit"]["evaluation_status"], EVAL_UNEVALUATED)
        self.assertEqual(latest_by_type["deposit"]["risk_level"], RISK_UNRATED)
        self.assertFalse(latest_by_type["deposit"]["can_release"])
        self.assertEqual(latest_by_type["risk_score"]["risk_level"], RISK_UNRATED)
        self.assertFalse(latest_by_type["risk_score"]["can_release"])
        self.assertFalse(latest_by_type["selfcheck"]["can_release"])

        latest_detail = reps_body["latest_report_detail"]
        self.assertIsNotNone(latest_detail)
        self.assertEqual(latest_detail["risk_level"], RISK_UNRATED)
        self.assertFalse(latest_detail["can_release"])
        self.assertFalse(latest_detail["gate_passed"])

        # 3) FullCheckSkill（9 项终审聚合）在同样超时/异常下同样拒绝放行
        async with async_session()() as db:
            fc_res = await FullCheckSkill().safe_execute(
                SkillContext(
                    project_id=project_id,
                    db=db,
                    llm=MockCheckLLM(mode="valid_low", overrides=overrides),
                    parameters={
                        "tender_text": SYNTHETIC_TENDER_TEXT,
                        "bid_text": SYNTHETIC_UPLOAD_BID_A,
                        "bid_source": bid_source,
                        "persist_reports": False,
                    },
                )
            )
        self.assertTrue(fc_res.success)
        fc_data = fc_res.data
        self.assertFalse(fc_data["coverage_complete"])
        self.assertFalse(fc_data["can_release"])
        self.assertFalse(fc_data["gate_passed"])
        self.assertEqual(fc_data["risk_level"], RISK_UNRATED)
        self.assertIn("signature", fc_data["failed_checks"])
        self.assertIn("deposit", fc_data["failed_checks"])
        self.assertNotIn("未发现高风险问题，可进入人工终审确认", fc_data["conclusion"])

    # =========================================================================
    # A2 验收测试 ④：旧稿通过但新稿失败 / 新稿子项失败（严禁旧报告混入本轮补缺）
    # =========================================================================

    async def test_a2_case4_old_draft_pass_never_backfills_new_draft_failure(self) -> None:
        project_id, _ = await self._create_project_with_tender("A2-Case4-旧稿通过不补新稿缺项测试")

        # 第一轮：定稿 Draft 1 全面通过（低风险放行）
        up_v1 = await self._upload_bid_txt(project_id, "draft_v1_pass.txt", SYNTHETIC_UPLOAD_BID_A)
        src_v1 = up_v1["bid_source"]
        v1_payload = await self._run_full_check_sync(
            project_id,
            MockCheckLLM(mode="valid_low"),
            bid_text=SYNTHETIC_UPLOAD_BID_A,
            bid_source=src_v1,
        )
        self.assertTrue(v1_payload["success"])
        self.assertEqual(v1_payload["evaluation_status"], EVAL_EVALUATED)
        self.assertEqual(v1_payload["risk_level"], RISK_LOW)
        self.assertTrue(v1_payload["coverage_complete"])
        self.assertTrue(v1_payload["can_release"])
        self.assertTrue(v1_payload["gate_passed"])
        self.assertEqual(v1_payload["unevaluated_count"], 0)
        self.assertEqual(v1_payload["failed_checks"], [])

        # 第二轮（场景 4a）：上传新稿 Draft 2，其中 signature 超时、deposit 返回空 {}，其余子项通过
        up_v2 = await self._upload_bid_txt(project_id, "draft_v2_partial_fail.txt", SYNTHETIC_UPLOAD_BID_DRAFT2)
        src_v2 = up_v2["bid_source"]
        self.assertNotEqual(src_v2["content_sha256"], src_v1["content_sha256"])

        # 刚上传未检 Draft 2 时，GET /reports 的 latest_report_detail 和 latest_by_type 不应被旧稿 Draft 1 顶替
        r_before_v2 = await self.client.get(
            f"/api/check/{project_id}/reports?include_latest_detail=true",
            headers=self.headers,
        )
        self.assertEqual(r_before_v2.status_code, 200)
        before_v2_body = r_before_v2.json()
        self.assertIsNone(before_v2_body["latest_report_detail"], "切换到未检新稿时不应把旧稿报告作为最新详情")
        self.assertEqual(before_v2_body["latest_by_type"], {}, "旧稿报告不应出现在新稿 latest_by_type 中")
        self.assertGreater(len(before_v2_body["reports"]), 0, "历史报告列表仍保留旧稿记录")

        # 对 Draft 2 执行全面检查（signature 超时 + deposit 返回 {}）
        v2_payload = await self._run_full_check_sync(
            project_id,
            MockCheckLLM(
                mode="valid_low",
                overrides={
                    "signature": asyncio.TimeoutError("v2 signature timeout"),
                    "deposit": {},
                },
            ),
            bid_text=SYNTHETIC_UPLOAD_BID_DRAFT2,
            bid_source=src_v2,
        )
        # 核心断言：绝不能拿 Draft 1 的 signature/deposit 通过报告顶替 Draft 2 缺项！
        self.assertFalse(v2_payload["coverage_complete"], v2_payload)
        self.assertFalse(v2_payload["can_release"], v2_payload)
        self.assertFalse(v2_payload["gate_passed"], v2_payload)
        self.assertEqual(v2_payload["risk_level"], RISK_UNRATED, v2_payload)
        self.assertIn("signature", v2_payload["missing_mandatory_checks"])
        self.assertIn("deposit", v2_payload["missing_mandatory_checks"])
        self.assertEqual(v2_payload["bid_source"]["content_sha256"], src_v2["content_sha256"])

        # 旧稿 Draft 1 报告被隔离在 historical_reports 中
        self.assertIsInstance(v2_payload.get("historical_reports"), dict)
        self.assertIn("signature", v2_payload["historical_reports"])
        self.assertEqual(
            v2_payload["historical_reports"]["signature"]["results"]["bid_source"]["content_sha256"],
            src_v1["content_sha256"],
        )

        # 独立调用 HTTP /selfcheck、/risk-score 与 MCP run_selfcheck 均须按 Draft 2 严格计算（绝不混入 Draft 1）
        r_sc_v2 = await self.client.post(f"/api/check/{project_id}/selfcheck", headers=self.headers)
        self.assertEqual(r_sc_v2.status_code, 200, r_sc_v2.text)
        sc_v2 = r_sc_v2.json()
        self.assertFalse(sc_v2["can_release"], sc_v2)
        self.assertFalse(sc_v2["gate_passed"], sc_v2)
        self.assertNotEqual(sc_v2["risk_level"], RISK_LOW, sc_v2)
        self.assertEqual(sc_v2["bid_source"]["content_sha256"], src_v2["content_sha256"])

        r_rs_v2 = await self.client.post(f"/api/check/{project_id}/risk-score", headers=self.headers)
        self.assertEqual(r_rs_v2.status_code, 200, r_rs_v2.text)
        rs_v2 = r_rs_v2.json()
        self.assertFalse(rs_v2["can_release"], rs_v2)
        self.assertFalse(rs_v2["gate_passed"], rs_v2)
        self.assertNotEqual(rs_v2["risk_level"], RISK_LOW, rs_v2)
        self.assertEqual(rs_v2["bid_source"]["content_sha256"], src_v2["content_sha256"])

        mcp_sc_v2 = json.loads(await mcp_server.run_selfcheck(project_id))
        self.assertTrue(mcp_sc_v2["success"], mcp_sc_v2)
        self.assertFalse(mcp_sc_v2["can_release"], mcp_sc_v2)
        self.assertFalse(mcp_sc_v2["gate_passed"], mcp_sc_v2)
        self.assertNotEqual(mcp_sc_v2["risk_level"], RISK_LOW, mcp_sc_v2)
        self.assertEqual(mcp_sc_v2["bid_source"]["content_sha256"], src_v2["content_sha256"])

        # GET /reports 的 latest_by_type 全部属于 Draft 2，不包含 Draft 1
        r_reps_v2 = await self.client.get(
            f"/api/check/{project_id}/reports?include_latest_detail=true",
            headers=self.headers,
        )
        self.assertEqual(r_reps_v2.status_code, 200)
        reps_v2 = r_reps_v2.json()
        for ct_name, item in reps_v2["latest_by_type"].items():
            self.assertEqual(
                item["bid_source"]["content_sha256"],
                src_v2["content_sha256"],
                f"latest_by_type[{ct_name}] 不应混入旧稿 Draft 1",
            )
        self.assertEqual(reps_v2["latest_by_type"]["signature"]["evaluation_status"], EVAL_UNEVALUATED)
        self.assertEqual(reps_v2["latest_by_type"]["deposit"]["evaluation_status"], EVAL_UNEVALUATED)
        self.assertFalse(reps_v2["latest_report_detail"]["can_release"])
        self.assertNotEqual(reps_v2["latest_report_detail"]["risk_level"], RISK_LOW)

        # 第三轮（场景 4b）：上传新稿 Draft 3 且全部子项失败（超时）-> 新稿全面失败，不被 Draft 1 通过结果掩盖
        draft3_text = SYNTHETIC_UPLOAD_BID_DRAFT2.replace("GAMMA-309", "DELTA-412")
        up_v3 = await self._upload_bid_txt(project_id, "draft_v3_all_fail.txt", draft3_text)
        src_v3 = up_v3["bid_source"]

        v3_payload = await self._run_full_check_sync(
            project_id,
            MockCheckLLM(mode="timeout_all"),
            bid_text=draft3_text,
            bid_source=src_v3,
        )
        self.assertFalse(v3_payload["coverage_complete"])
        self.assertFalse(v3_payload["can_release"])
        self.assertFalse(v3_payload["gate_passed"])
        self.assertEqual(v3_payload["risk_level"], RISK_UNRATED)
        self.assertEqual(v3_payload["bid_source"]["content_sha256"], src_v3["content_sha256"])

        r_reps_v3 = await self.client.get(
            f"/api/check/{project_id}/reports?include_latest_detail=true",
            headers=self.headers,
        )
        self.assertEqual(r_reps_v3.status_code, 200)
        reps_v3 = r_reps_v3.json()
        self.assertIsNotNone(reps_v3["latest_report_detail"])
        self.assertEqual(
            reps_v3["latest_report_detail"]["bid_source"]["content_sha256"],
            src_v3["content_sha256"],
        )
        self.assertFalse(reps_v3["latest_report_detail"]["can_release"])
        self.assertEqual(reps_v3["latest_report_detail"]["risk_level"], RISK_UNRATED)

    # =========================================================================
    # A2 验收测试 ⑤：正常有核查证据的低风险结果，全链路一致放行
    # =========================================================================

    async def test_a2_case5_normal_evidenced_low_risk_consistent_across_all_apis(self) -> None:
        project_id, _ = await self._create_project_with_tender("A2-Case5-正常有证据低风险放行测试")
        up = await self._upload_bid_txt(project_id, "draft_clean_pass.txt", SYNTHETIC_UPLOAD_BID_A)
        bid_source = up["bid_source"]

        # 1) 单项检查 API
        llm_ok = MockCheckLLM(mode="valid_low")
        with patch("services.routers.check.get_agent_llm", return_value=llm_ok):
            r_sig = await self.client.post(f"/api/check/{project_id}/signature", headers=self.headers)
        self.assertEqual(r_sig.status_code, 200, r_sig.text)
        sig_body = r_sig.json()
        self.assertTrue(sig_body["success"])
        self.assertEqual(sig_body["evaluation_status"], EVAL_EVALUATED)
        self.assertEqual(sig_body["risk_level"], RISK_LOW)
        self.assertTrue(sig_body["can_release"])
        self.assertTrue(sig_body["gate_passed"])

        # 2) 全面检查后台汇总（15 项全跑）
        full_payload = await self._run_full_check_sync(
            project_id,
            MockCheckLLM(mode="valid_low"),
            bid_text=SYNTHETIC_UPLOAD_BID_A,
            bid_source=bid_source,
        )
        self.assertTrue(full_payload["success"])
        self.assertEqual(full_payload["evaluation_status"], EVAL_EVALUATED)
        self.assertEqual(full_payload["risk_level"], RISK_LOW)
        self.assertTrue(full_payload["coverage_complete"])
        self.assertTrue(full_payload["can_release"])
        self.assertTrue(full_payload["gate_passed"])
        self.assertEqual(full_payload["unevaluated_count"], 0)
        self.assertEqual(full_payload["failed_checks"], [])
        self.assertEqual(full_payload["missing_mandatory_checks"], [])
        self.assertGreater(full_payload["evaluated_count"], 0)

        # 3) HTTP selfcheck 与 risk-score 均一致输出低风险可放行
        r_sc = await self.client.post(f"/api/check/{project_id}/selfcheck", headers=self.headers)
        self.assertEqual(r_sc.status_code, 200, r_sc.text)
        sc_body = r_sc.json()
        self.assertEqual(sc_body["evaluation_status"], EVAL_EVALUATED)
        self.assertEqual(sc_body["risk_level"], RISK_LOW)
        self.assertTrue(sc_body["can_release"])
        self.assertTrue(sc_body["gate_passed"])

        r_rs = await self.client.post(f"/api/check/{project_id}/risk-score", headers=self.headers)
        self.assertEqual(r_rs.status_code, 200, r_rs.text)
        rs_body = r_rs.json()
        self.assertEqual(rs_body["evaluation_status"], EVAL_EVALUATED)
        self.assertEqual(rs_body["risk_level"], RISK_LOW)
        self.assertTrue(rs_body["can_release"])
        self.assertTrue(rs_body["gate_passed"])

        # 4) MCP run_full_check 一致输出低风险放行
        with patch("services.llm_factory.get_agent_llm", return_value=MockCheckLLM(mode="valid_low")):
            mcp_full = json.loads(await mcp_server.run_full_check(project_id))
        self.assertTrue(mcp_full["success"], mcp_full)
        self.assertEqual(mcp_full["evaluation_status"], EVAL_EVALUATED)
        self.assertEqual(mcp_full["risk_level"], RISK_LOW)
        self.assertTrue(mcp_full["coverage_complete"])
        self.assertTrue(mcp_full["can_release"])
        self.assertTrue(mcp_full["gate_passed"])

        # 5) GET /reports 最新详情与历史列表完全一致，导出报告包含正确状态与摘要
        r_reps = await self.client.get(
            f"/api/check/{project_id}/reports?include_latest_detail=true",
            headers=self.headers,
        )
        self.assertEqual(r_reps.status_code, 200)
        reps_body = r_reps.json()
        latest = reps_body["latest_report_detail"]
        self.assertIsNotNone(latest)
        self.assertEqual(latest["evaluation_status"], EVAL_EVALUATED)
        self.assertEqual(latest["risk_level"], RISK_LOW)
        self.assertTrue(latest["can_release"])
        self.assertTrue(latest["gate_passed"])
        self.assertEqual(latest["bid_source"]["content_sha256"], bid_source["content_sha256"])

        r_html = await self.client.get(
            f"/api/check/{project_id}/reports/{latest['id']}/export?format=html",
            headers=self.headers,
        )
        self.assertEqual(r_html.status_code, 200, r_html.text)
        self.assertIn(bid_source["content_sha256"][:12], r_html.text)


if __name__ == "__main__":
    unittest.main()
