"""跨阶段项目智能小助手（解读 / 大纲诊断 / 正文对标 / 合规复核）单元测试。

覆盖：
1. AssistantChatRequest 严格字段不变兼容红线 + ProjectAssistantChatRequest 校验与空消息 400
2. 前置状态智能守卫（无已解析招标文件区分软件操作/禁传红线 vs 标书内容提示；/interpret 未完成全量 AI 解读温和门控）
3. 第一步（/interpret）问标书条款与指定文件页码范围（tender_locator 精准切片），返回 verified=True 及准确 file_name + page
4. 第二步（/generate）大纲对标诊断（DB 1~4 级目录树 & 前端实时大纲快照）与正文对标诊断（DB 按章名匹配、前端实时草稿及 3.2.1 指定小节聚焦）
5. 第三步（/check）结合 CheckReport 高/中风险摘要与标书原文作答
6. 跨用户 RBAC 越权防护（401 未登录 / 403 越权 / 404 不存在）
7. 项目问答历史读写、多轮自动续接、save_history=False、清空（DELETE）及招标版本变更隔离
"""
from __future__ import annotations

import asyncio
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx

from core.security import hash_password
from core.settings import reset_settings
from services.assistant_service import (
    AssistantChatRequest,
    ProjectAssistantChatRequest,
)
from services.check.persistence import save_check_report
from services.database import async_session, close_db, init_db
from services.interpret.persistence import (
    resolve_current_tender_version,
    upsert_analysis,
)
from services.main import app
from services.models import (
    Chapter,
    CheckType,
    Document,
    DocumentType,
    Outline,
    Project,
    RBACRole,
    RBACUserRole,
    User,
)
from services.routers import auth as auth_router
from services.routers.rbac import seed_rbac_defaults
from sqlalchemy import select


class _ScriptedAssistantGateway:
    """可编程模拟 LLM Gateway，记录送入模型的 messages 并按回调返回结构化 JSON。"""

    default_model = "mock-project-assistant"

    def __init__(self, handler=None) -> None:
        self.handler = handler
        self.calls: list[list[dict]] = []

    def has_valid_credentials(self) -> bool:
        return True

    async def collect_json(self, messages: list[dict], **_kwargs):
        self.calls.append(list(messages))
        if self.handler is not None:
            res = self.handler(messages)
            if asyncio.iscoroutine(res):
                return await res
            return res
        return {"answer": "默认测试回复", "citations": [], "suggested_questions": []}


def _make_main_tender_with_pages() -> str:
    return (
        "[[P:1]]\n"
        "第一章 招标公告\n"
        "项目名称：政务云数据中台升级改造项目\n"
        "项目编号：ZWY-2026-019\n"
        "预算金额：850万元，最高限价：820万元。\n"
        "[[P:2]]\n"
        "第二章 投标人须知与资格要求\n"
        "2.1 投标保证金为12万元，须于2026年6月20日09:30前通过基本户转账或电子保函递交。\n"
        "2.2 本项目不接受联合体投标，不允许转包或将主体工程分包。\n"
        "2.3 工期要求：合同签订后90个日历天内完成部署并具备初验条件。\n"
        "[[P:3]]\n"
        "第三章 评标办法与评分细则\n"
        "3.1 系统架构与高可用实现方案（30分）：架构清晰、具备多活容灾与详细并发压测方案得满分。\n"
        "3.2 安全等保与数据治理方案（20分）：覆盖三级等保、国密加密及全链路审计得满分。\n"
        "3.3 实施进度与售后运维保障（15分）：明确里程碑、驻场团队与7×24小时应急响应机制得满分。\n"
        "3.4 投标文件组成格式要求：投标文件须包含商务资格分册、技术响应分册、售后运维与培训方案及报价分册。\n"
    )


def _make_requirement_attachment_with_pages() -> str:
    filler = "\n".join(
        f"常规附件说明条目 {i}：设备外观与标签应符合行业基础规范。"
        for i in range(1, 25)
    )
    return (
        "[[P:14]]\n"
        "附件一 采购需求总则\n"
        f"{filler}\n"
        "[[P:15]]\n"
        "第四章 采购需求核心性能指标\n"
        "★4.1 系统核心交易并发处理能力不得低于5000 TPS，平均接口响应时间不超过200ms，须提供CMA或CNAS第三方压力测试报告。\n"
        "★4.2 系统须支持同城双活自动故障切换，RTO不超过30秒、RPO等于0。\n"
        "[[P:16]]\n"
        "4.3 质保与维保条款：本项目免费质保期不少于36个月，自终验合格签署验收报告之日起计算，并提供7×24小时原厂技术支持。\n"
        "▲4.4 须提供数据加密传输（SM2/SM4国密算法）及操作审计日志留存不少于180天。\n"
        "[[P:17]]\n"
        "第五章 交付验收清单\n"
        "5.1 交付物包括系统部署手册、运维手册、培训教材及第三方测评报告。\n"
    )


def _make_sample_analysis_payload() -> tuple[dict, dict, dict]:
    dims = {
        "project_info": {
            "project_name": "政务云数据中台升级改造项目",
            "project_code": "ZWY-2026-019",
            "budget_amount": "850万元",
            "max_price": "820万元",
            "delivery_period": "90个日历天",
        },
        "deposit": {
            "amount": "12万元",
            "deadline": "2026-06-20 09:30",
            "payment_method": "基本户转账或电子保函",
        },
        "_format_spec": {
            "required_volumes": ["商务资格分册", "技术响应分册", "售后运维与培训方案", "报价分册"],
            "binding": "左侧胶装，正本1份副本4份",
        },
        "_key_points": {
            "mandatory_technical": [
                {
                    "id": "TP-1",
                    "marker": "★",
                    "level": "star",
                    "clause_no": "4.1",
                    "module": "高可用与并发性能",
                    "requirement": "★系统核心交易并发处理能力不得低于5000 TPS，平均接口响应时间不超过200ms",
                    "evidence_required": "CMA或CNAS第三方压力测试报告",
                },
                {
                    "id": "TP-2",
                    "marker": "★",
                    "level": "star",
                    "clause_no": "4.2",
                    "module": "灾备切换",
                    "requirement": "★系统须支持同城双活自动故障切换，RTO不超过30秒、RPO等于0",
                    "evidence_required": "双活演练方案与架构图",
                },
            ],
            "qualification_redlines": [
                {
                    "id": "QR-1",
                    "clause_no": "2.2",
                    "category": "联合体与分包",
                    "requirement": "不接受联合体投标，不允许转包或主体分包",
                    "is_disqualification": True,
                }
            ],
            "scoring_points": [
                {
                    "id": "SP-1",
                    "clause_no": "3.1",
                    "category": "技术分",
                    "item": "系统架构与高可用实现方案",
                    "score": 30.0,
                    "full_score_criteria": "架构清晰、具备多活容灾与详细并发压测方案得满分",
                    "suggested_section": "第三章 系统架构与高可用实现",
                },
                {
                    "id": "SP-2",
                    "clause_no": "3.2",
                    "category": "技术分",
                    "item": "安全等保与数据治理方案",
                    "score": 20.0,
                    "full_score_criteria": "覆盖三级等保、国密加密及全链路审计得满分",
                    "suggested_section": "安全等保与数据治理方案",
                },
                {
                    "id": "SP-3",
                    "clause_no": "3.3",
                    "category": "售后分",
                    "item": "实施进度与售后运维保障",
                    "score": 15.0,
                    "full_score_criteria": "明确里程碑、驻场团队与7×24小时应急响应机制得满分",
                    "suggested_section": "售后运维与培训方案",
                },
            ],
            "commercial_contract": [],
            "submission_format": [
                {"requirement": "须包含商务资格分册、技术响应分册、售后运维与培训方案及报价分册"}
            ],
            "risk_clarification": [],
        },
    }
    matrix = {
        "rows": [
            {
                "seq": 1,
                "clause_no": "3.1",
                "category": "技术分",
                "item": "系统架构与高可用实现方案",
                "score": 30.0,
                "max_score": 30.0,
                "criteria": "架构清晰、具备多活容灾与详细并发压测方案得满分",
                "response_section": "第三章 系统架构与高可用实现",
            },
            {
                "seq": 2,
                "clause_no": "3.2",
                "category": "技术分",
                "item": "安全等保与数据治理方案",
                "score": 20.0,
                "max_score": 20.0,
                "criteria": "覆盖三级等保、国密加密及全链路审计得满分",
                "response_section": "安全等保与数据治理方案",
            },
            {
                "seq": 3,
                "clause_no": "3.3",
                "category": "售后分",
                "item": "实施进度与售后运维保障",
                "score": 15.0,
                "max_score": 15.0,
                "criteria": "明确里程碑、驻场团队与7×24小时应急响应机制得满分",
                "response_section": "售后运维与培训方案",
            },
        ],
        "total_score": 65.0,
        "row_count": 3,
    }
    risks = {
        "risks": [
            {
                "severity": "high",
                "title": "★4.1 并发与压测报告硬性要求",
                "description": "未附CMA/CNAS第三方压测报告将触发实质性偏离废标",
            }
        ]
    }
    return dims, matrix, risks


class ProjectStageAssistantTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self._orig_env = os.environ.copy()
        self._tmp_dir = tempfile.TemporaryDirectory()
        self._root = Path(self._tmp_dir.name)

        os.environ["BMP_DEBUG"] = "false"
        os.environ["BMP_DB_TYPE"] = "sqlite"
        os.environ["BMP_DATA_DIR"] = str(self._root)
        os.environ["BMP_SQLITE_PATH"] = str(self._root / "test_project_assistant.db")
        os.environ["BMP_AUTH_ENABLED"] = "false"
        os.environ["BMP_ADMIN_EMAIL"] = "admin@proj-assist.test"
        os.environ["BMP_ADMIN_PASSWORD"] = "AdminStrong#2026"
        os.environ["BMP_DISABLE_NEWS_SCHEDULER"] = "1"

        await close_db()
        reset_settings()
        auth_router.reset_login_rate_limits()
        await init_db()
        async with async_session()() as db:
            await seed_rbac_defaults(db)
            await db.commit()

        self.client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://testserver",
        )
        self.gateway = _ScriptedAssistantGateway()

        async def _fake_get_agent_llm(*_args, **_kwargs):
            return self.gateway

        self._patches = [
            patch("services.llm_factory.get_agent_llm", side_effect=_fake_get_agent_llm),
            patch("services.llm_factory.get_llm_gateway", return_value=self.gateway),
        ]
        for p in self._patches:
            p.start()

    async def asyncTearDown(self) -> None:
        for p in self._patches:
            p.stop()
        await self.client.aclose()
        await close_db()
        os.environ.clear()
        os.environ.update(self._orig_env)
        reset_settings()
        auth_router.reset_login_rate_limits()
        self._tmp_dir.cleanup()

    async def _create_project_via_api(self, name: str = "政务云测试项目", headers: dict | None = None) -> str:
        resp = await self.client.post("/api/projects/", params={"name": name}, headers=headers)
        self.assertEqual(resp.status_code, 200, resp.text)
        return resp.json()["project_id"]

    async def _seed_tender_docs_and_analysis(
        self,
        project_id: str,
        *,
        with_analysis: bool = True,
        with_outline_and_chapters: bool = False,
    ) -> dict:
        async with async_session()() as db:
            project = (
                await db.execute(select(Project).where(Project.id == project_id))
            ).scalar_one()

            doc1 = Document(
                project_id=project_id,
                type=DocumentType.TENDER.value,
                file_path=str(self._root / "招标文件正文.pdf"),
                original_name="招标文件正文.pdf",
                file_size=4096,
                parsed_content=_make_main_tender_with_pages(),
                doc_metadata={"page_count": 3, "content_sha256": "sha_main_v1"},
            )
            doc2 = Document(
                project_id=project_id,
                type=DocumentType.TENDER.value,
                file_path=str(self._root / "采购需求附件.pdf"),
                original_name="采购需求附件.pdf",
                file_size=8192,
                parsed_content=_make_requirement_attachment_with_pages(),
                doc_metadata={"page_count": 17, "content_sha256": "sha_req_v1"},
            )
            db.add_all([doc1, doc2])
            await db.flush()
            project.tender_doc_id = doc1.id
            tender_version = resolve_current_tender_version(project, [doc1, doc2])

            if with_analysis:
                dims, matrix, risks = _make_sample_analysis_payload()
                await upsert_analysis(
                    db,
                    project_id,
                    dimensions=dims,
                    scoring_matrix=matrix,
                    risk_flags=risks,
                    sections=[],
                    merge=False,
                    expected_tender_version=tender_version,
                    expected_doc_ids=[str(doc1.id), str(doc2.id)],
                    require_tender_docs=True,
                )

            chapters_info: list[dict] = []
            if with_outline_and_chapters:
                outline_tree = {
                    "chapters": [
                        {
                            "id": "node_1",
                            "title": "第一章 商务与资格响应",
                            "level": 1,
                            "children": [
                                {"id": "node_1_1", "title": "1.1 营业执照与独立法人声明", "level": 2, "children": []},
                                {"id": "node_1_2", "title": "1.2 投标保证金递交凭证", "level": 2, "children": []},
                            ],
                        },
                        {
                            "id": "node_2",
                            "title": "第二章 项目总体理解与建设目标",
                            "level": 1,
                            "children": [
                                {"id": "node_2_1", "title": "2.1 建设背景与业务痛点分析", "level": 2, "children": []},
                            ],
                        },
                        {
                            "id": "node_3",
                            "title": "第三章 系统架构与高可用实现",
                            "level": 1,
                            "score_mapping": ["系统架构与高可用实现方案(30分)"],
                            "children": [
                                {"id": "node_3_1", "title": "3.1 总体微服务技术架构", "level": 2, "children": []},
                                {
                                    "id": "node_3_2",
                                    "title": "3.2 核心性能与容灾设计",
                                    "level": 2,
                                    "children": [
                                        {
                                            "id": "node_3_2_1",
                                            "title": "3.2.1 高可用与并发响应设计",
                                            "level": 3,
                                            "children": [
                                                {
                                                    "id": "node_3_2_1_1",
                                                    "title": "3.2.1.1 同城双活自动切换机制",
                                                    "level": 4,
                                                    "children": [],
                                                }
                                            ],
                                        },
                                        {
                                            "id": "node_3_2_2",
                                            "title": "3.2.2 数据备份与演练机制",
                                            "level": 3,
                                            "children": [],
                                        },
                                    ],
                                },
                            ],
                        },
                    ]
                }
                outline = Outline(
                    project_id=project_id,
                    mode="aligned",
                    tree=outline_tree,
                    score_mapping={},
                )
                db.add(outline)
                await db.flush()

                ch1 = Chapter(
                    project_id=project_id,
                    outline_id=outline.id,
                    title="第一章 商务与资格响应",
                    content="## 1.1 营业执照与独立法人声明\n我司具备独立法人资格，严格不以联合体投标且不转包。",
                    status="generated",
                    word_count=45,
                    sort_order=0,
                )
                ch2 = Chapter(
                    project_id=project_id,
                    outline_id=outline.id,
                    title="第二章 项目总体理解与建设目标",
                    content="## 2.1 建设背景\n围绕政务云数据中台升级建设统一数据底座。",
                    status="generated",
                    word_count=32,
                    sort_order=1,
                )
                ch3 = Chapter(
                    project_id=project_id,
                    outline_id=outline.id,
                    title="第三章 系统架构与高可用实现",
                    content=(
                        "## 3.1 总体微服务技术架构\n"
                        "采用容器化微服务分层架构，支持弹性水平扩展与灰度发布。\n\n"
                        "### 3.2.1 高可用与并发响应设计\n"
                        "数据库版旧草稿：当前仅描述单机房主备部署，预计并发能力约3000 TPS，尚未补充第三方压测报告与双活RTO指标。\n\n"
                        "### 3.2.2 数据备份与演练机制\n"
                        "每日凌晨执行增量备份，每周执行全量归档。\n"
                    ),
                    status="generated",
                    word_count=160,
                    sort_order=2,
                )
                db.add_all([ch1, ch2, ch3])
                await db.flush()
                outline.score_mapping = {
                    "chapters": {
                        str(ch1.id): {"node_id": "node_1", "title": ch1.title},
                        str(ch2.id): {"node_id": "node_2", "title": ch2.title},
                        str(ch3.id): {"node_id": "node_3", "title": ch3.title},
                    }
                }
                chapters_info = [
                    {"id": str(ch1.id), "title": ch1.title},
                    {"id": str(ch2.id), "title": ch2.title},
                    {"id": str(ch3.id), "title": ch3.title},
                ]

            await db.commit()
            return {
                "doc1_id": str(doc1.id),
                "doc2_id": str(doc2.id),
                "tender_version": tender_version,
                "chapters": chapters_info,
            }

    async def test_schema_isolation_and_empty_message_returns_400(self) -> None:
        # 硬性红线：存量 AssistantChatRequest 字段集合绝对不变
        self.assertEqual(
            set(AssistantChatRequest.model_fields.keys()),
            {"message", "history", "current_route", "current_tab", "use_llm"},
        )
        # 新增 ProjectAssistantChatRequest 具备完整跨阶段上下文字段
        self.assertEqual(
            set(ProjectAssistantChatRequest.model_fields.keys()),
            {
                "message",
                "history",
                "current_route",
                "current_tab",
                "active_chapter_id",
                "active_chapter_title",
                "current_outline",
                "current_chapter_content",
                "save_history",
            },
        )

        pid = await self._create_project_via_api("空消息校验项目")
        for bad in ("", "   ", "\n\t"):
            resp = await self.client.post(
                f"/api/assistant/project-chat/{pid}",
                json={"message": bad, "current_route": "/interpret"},
            )
            self.assertEqual(resp.status_code, 400, resp.text)

    async def test_precondition_guards_for_unparsed_and_uninterpreted_projects(self) -> None:
        pid = await self._create_project_via_api("前置守卫测试项目")

        # 1) 项目尚无已解析招标文件：问软件操作 -> 正常走通用操作解答
        r_howto = await self.client.post(
            f"/api/assistant/project-chat/{pid}",
            json={"message": "怎么给证照自动加投标水印？", "current_route": "/interpret"},
        )
        self.assertEqual(r_howto.status_code, 200, r_howto.text)
        d_howto = r_howto.json()
        self.assertIn("水印", d_howto["reply"])
        self.assertEqual(d_howto["project_id"], pid)
        self.assertEqual(d_howto["citations"], [])

        # 1b) 禁传红牌物料（内部底价表）必须被安全拒绝且无上传动作
        r_forb = await self.client.post(
            f"/api/assistant/project-chat/{pid}",
            json={"message": "内部底价表能传知识库吗？", "current_route": "/interpret"},
        )
        self.assertEqual(r_forb.status_code, 200, r_forb.text)
        self.assertIn("严禁", r_forb.json()["reply"])
        self.assertEqual(r_forb.json()["actions"], [])

        # 2) 无已解析文件时问标书内容 -> 温和引导去「招标解读」上传解析，不调用 LLM
        self.gateway.calls.clear()
        r_nodoc = await self.client.post(
            f"/api/assistant/project-chat/{pid}",
            json={"message": "本项目的投标保证金是多少？", "current_route": "/interpret"},
        )
        self.assertEqual(r_nodoc.status_code, 200, r_nodoc.text)
        d_nodoc = r_nodoc.json()
        self.assertIn("上传并解析招标文件", d_nodoc["reply"])
        self.assertEqual(d_nodoc["actions"], [{"label": "前往招标解读", "route": "/interpret"}])
        self.assertEqual(d_nodoc["citations"], [])
        self.assertEqual(len(self.gateway.calls), 0)

        # 3) 已解析文档但尚未完成全量 AI 解读：在 /interpret 下问标书解读细节 -> 温和提示先点「开始全量 AI 解读」
        await self._seed_tender_docs_and_analysis(pid, with_analysis=False)
        self.gateway.calls.clear()
        r_uninterp = await self.client.post(
            f"/api/assistant/project-chat/{pid}",
            json={"message": "本项目的评分细则和★条款有哪些？", "current_route": "/interpret"},
        )
        self.assertEqual(r_uninterp.status_code, 200, r_uninterp.text)
        d_uninterp = r_uninterp.json()
        self.assertIn("开始全量 AI 解读", d_uninterp["reply"])
        self.assertEqual(d_uninterp["actions"], [{"label": "前往招标解读", "route": "/interpret"}])
        self.assertEqual(len(self.gateway.calls), 0)

        # 4) 同状态下进入后续阶段 /generate（非 /interpret）时仍全力作答
        self.gateway.handler = lambda _msgs: {
            "answer": "根据标书原文，投标保证金为12万元，工期为90个日历天。",
            "citations": [
                {
                    "section_or_doc": "招标文件正文.pdf",
                    "quote": "2.1 投标保证金为12万元，须于2026年6月20日09:30前通过基本户转账或电子保函递交。",
                }
            ],
            "suggested_questions": ["质保期要求多久？"],
        }
        r_gen = await self.client.post(
            f"/api/assistant/project-chat/{pid}",
            json={"message": "标书里的保证金要求是什么？", "current_route": "/generate", "current_tab": "generate"},
        )
        self.assertEqual(r_gen.status_code, 200, r_gen.text)
        self.assertEqual(len(self.gateway.calls), 1)
        self.assertTrue(r_gen.json()["citations"][0]["verified"])

    async def test_stage1_interpret_clauses_and_scoped_file_page_verified_citations(self) -> None:
        pid = await self._create_project_via_api("第一步解读精准页码项目")
        seeded = await self._seed_tender_docs_and_analysis(pid, with_analysis=True)

        # Case A: 询问指定文件第 15~16 页，验证 tender_locator 精准切片 + verified=True + file_name + page
        def _scoped_handler(messages: list[dict]) -> dict:
            user_prompt = messages[-1]["content"]
            self.assertIn("精准定位原文", user_prompt)
            self.assertIn("采购需求附件.pdf", user_prompt)
            self.assertIn("5000 TPS", user_prompt)
            self.assertIn("免费质保期不少于36个月", user_prompt)
            return {
                "answer": (
                    "根据《采购需求附件.pdf》第15~16页规定：\n"
                    "- **★4.1 并发与响应**：并发处理能力不得低于 **5000 TPS**，平均响应时间不超过 **200ms**，须附 CMA/CNAS 第三方压力测试报告。\n"
                    "- **4.3 质保期**：免费质保期不少于 **36个月**，自终验合格签署验收报告之日起计算。"
                ),
                "citations": [
                    {
                        "section_or_doc": "采购需求附件.pdf · 第四章",
                        "quote": "★4.1 系统核心交易并发处理能力不得低于5000 TPS，平均接口响应时间不超过200ms，须提供CMA或CNAS第三方压力测试报告。",
                    },
                    {
                        "section_or_doc": "采购需求附件.pdf · 第16页",
                        "quote": "4.3 质保与维保条款：本项目免费质保期不少于36个月，自终验合格签署验收报告之日起计算，并提供7×24小时原厂技术支持。",
                    },
                    {
                        "section_or_doc": "虚构附件",
                        "quote": "这是一段招标文件中完全不存在的伪造条款原文。",
                    },
                ],
                "actions": [
                    {"label": "非法外链应被剔除", "route": "https://evil.example/phish"},
                    {"label": "下一步：编排目录", "route": "/generate?tab=outline"},
                ],
                "suggested_questions": ["★4.2 对同城双活 RTO/RPO 有什么要求？", "项目工期和保证金怎么规定？"],
            }

        self.gateway.handler = _scoped_handler
        resp = await self.client.post(
            f"/api/assistant/project-chat/{pid}",
            json={
                "message": "请核查《采购需求附件.pdf》第15~16页对系统并发响应时间和质保期的具体要求是什么？",
                "current_route": "/interpret",
            },
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        data = resp.json()
        self.assertEqual(data["project_id"], pid)
        self.assertEqual(data["project_name"], "第一步解读精准页码项目")
        self.assertEqual(data["stage"], "interpret")
        self.assertEqual(data["stage_label"], "招标文件问答")
        self.assertIn("5000 TPS", data["reply"])
        self.assertIn("36个月", data["reply"])
        # 白名单动作净化：外链被剥离，合法站内路由保留
        self.assertEqual(data["actions"], [{"label": "下一步：编排目录", "route": "/generate?tab=outline"}])
        self.assertEqual(len(data["suggested_questions"]), 2)

        # 引用逐字核验：前 2 条准确命中文件、doc_id 与页码，第 3 条伪造引用 verified=False
        cits = data["citations"]
        self.assertEqual(len(cits), 3)
        self.assertTrue(cits[0]["verified"], cits[0])
        self.assertEqual(cits[0]["file_name"], "采购需求附件.pdf")
        self.assertEqual(cits[0]["doc_id"], seeded["doc2_id"])
        self.assertEqual(cits[0]["page"], 15)

        self.assertTrue(cits[1]["verified"], cits[1])
        self.assertEqual(cits[1]["file_name"], "采购需求附件.pdf")
        self.assertEqual(cits[1]["doc_id"], seeded["doc2_id"])
        self.assertEqual(cits[1]["page"], 16)

        self.assertFalse(cits[2]["verified"], cits[2])

    async def test_stage2_outline_and_chapter_content_diagnosis_with_subsection_focus(self) -> None:
        pid = await self._create_project_via_api("第二步大纲与正文诊断项目")
        seeded = await self._seed_tender_docs_and_analysis(
            pid,
            with_analysis=True,
            with_outline_and_chapters=True,
        )
        ch3 = seeded["chapters"][2]

        # 1) 大纲对标诊断（未传 current_outline -> 自动读取 DB 1~4 级 Outline.tree 并对标评分项与格式要求）
        def _outline_diag_handler(messages: list[dict]) -> dict:
            sys_prompt = messages[0]["content"]
            user_prompt = messages[-1]["content"]
            self.assertIn("大纲对标诊断", sys_prompt)
            # 确认 1~4 级大纲树已完整注入
            self.assertIn("【当前投标大纲目录树】", user_prompt)
            self.assertIn("[1级] 第三章 系统架构与高可用实现", user_prompt)
            self.assertIn("[3级] 3.2.1 高可用与并发响应设计", user_prompt)
            self.assertIn("[4级] 3.2.1.1 同城双活自动切换机制", user_prompt)
            # 确认结构化评分细则、★条款与格式组成已注入
            self.assertIn("安全等保与数据治理方案", user_prompt)
            self.assertIn("实施进度与售后运维保障", user_prompt)
            self.assertIn("售后运维与培训方案", user_prompt)
            return {
                "answer": (
                    "**大纲对标诊断结果**：\n"
                    "- **已满足项**：商务资格响应与「系统架构与高可用实现方案（30分）」已完整覆盖至4级子节。\n"
                    "- **缺失漏项**：缺少对应评分项「安全等保与数据治理方案（20分）」及格式必备的「售后运维与培训方案（15分）」。\n"
                    "- **调整建议**：建议新增第四章《安全等保与数据治理方案》和第五章《实施进度与售后运维保障》。"
                ),
                "citations": [
                    {
                        "section_or_doc": "招标文件正文.pdf · 第三章",
                        "quote": "3.4 投标文件组成格式要求：投标文件须包含商务资格分册、技术响应分册、售后运维与培训方案及报价分册。",
                    }
                ],
                "suggested_questions": ["新增的安全等保章节应包含哪些小节？"],
            }

        self.gateway.handler = _outline_diag_handler
        r_out = await self.client.post(
            f"/api/assistant/project-chat/{pid}",
            json={
                "message": "当前这套大纲是否满足标书要求、有没有漏项？",
                "current_route": "/generate",
                "current_tab": "outline",
            },
        )
        self.assertEqual(r_out.status_code, 200, r_out.text)
        d_out = r_out.json()
        self.assertEqual(d_out["stage"], "outline")
        self.assertEqual(d_out["stage_label"], "大纲对标诊断")
        self.assertIn("缺失漏项", d_out["reply"])
        self.assertTrue(d_out["citations"][0]["verified"])
        self.assertEqual(d_out["citations"][0]["file_name"], "招标文件正文.pdf")
        self.assertEqual(d_out["citations"][0]["page"], 3)

        # 1b) 前端实时传入 current_outline 快照优先于 DB 旧大纲
        def _live_outline_handler(messages: list[dict]) -> dict:
            user_prompt = messages[-1]["content"]
            self.assertIn("第四章 前端新增安全等保方案", user_prompt)
            return {
                "answer": "实时大纲已补齐安全等保章节，建议再补充售后运维与培训方案。",
                "citations": [],
                "suggested_questions": ["售后运维章节怎么拆子节？"],
            }

        self.gateway.handler = _live_outline_handler
        r_out_live = await self.client.post(
            f"/api/assistant/project-chat/{pid}",
            json={
                "message": "刚加完第四章后，这套大纲还缺什么？",
                "current_route": "/generate",
                "current_tab": "outline",
                "current_outline": [
                    {"id": "n1", "title": "第一章 商务与资格响应", "level": 1, "children": []},
                    {"id": "n4", "title": "第四章 前端新增安全等保方案", "level": 1, "children": []},
                ],
            },
        )
        self.assertEqual(r_out_live.status_code, 200, r_out_live.text)
        self.assertEqual(r_out_live.json()["stage"], "outline")

        # 2) 正文对标诊断（不传正文快照，按问题点名“第三章”从 DB Chapter 自动匹配并关联检索标书评分点与★条款）
        def _content_db_handler(messages: list[dict]) -> dict:
            sys_prompt = messages[0]["content"]
            user_prompt = messages[-1]["content"]
            self.assertIn("正文对标诊断", sys_prompt)
            self.assertIn("第三章 系统架构与高可用实现", user_prompt)
            self.assertIn("预计并发能力约3000 TPS", user_prompt)
            # 确认自动结合第三章标题检索到了采购需求中的 5000 TPS 与双活 RTO<=30秒 原文
            self.assertIn("5000 TPS", user_prompt)
            self.assertIn("RTO不超过30秒", user_prompt)
            return {
                "answer": (
                    "**第三章正文对标诊断**：\n"
                    "1. **已满足项**：微服务分层架构与定期备份思路基本完整。\n"
                    "2. **偏离与待补之处**：当前正文仅承诺 3000 TPS，严重低于 ★4.1 的 **5000 TPS / ≤200ms** 要求，且未附 CMA/CNAS 压力测试报告、未承诺同城双活 RTO≤30秒 / RPO=0。\n"
                    "3. **修改建议**：将性能承诺提升至 ≥5000 TPS 与 ≤200ms，补齐双活切换时序图及第三方压测报告清单。"
                ),
                "citations": [
                    {
                        "section_or_doc": "采购需求附件.pdf · ★4.1",
                        "quote": "★4.1 系统核心交易并发处理能力不得低于5000 TPS，平均接口响应时间不超过200ms，须提供CMA或CNAS第三方压力测试报告。",
                    },
                    {
                        "section_or_doc": "采购需求附件.pdf · ★4.2",
                        "quote": "★4.2 系统须支持同城双活自动故障切换，RTO不超过30秒、RPO等于0。",
                    },
                ],
                "suggested_questions": ["如何改写 3.2.1 小节才能响应全部 ★ 条款？"],
            }

        self.gateway.handler = _content_db_handler
        r_ch_db = await self.client.post(
            f"/api/assistant/project-chat/{pid}",
            json={
                "message": "当前第三章正文是否满足标书评分点和采购需求？还差什么？",
                "current_route": "/generate",
                "current_tab": "generate",
            },
        )
        self.assertEqual(r_ch_db.status_code, 200, r_ch_db.text)
        d_ch_db = r_ch_db.json()
        self.assertEqual(d_ch_db["stage"], "content")
        self.assertEqual(d_ch_db["stage_label"], "正文对标诊断")
        self.assertIn("5000 TPS", d_ch_db["reply"])
        self.assertEqual(len(d_ch_db["citations"]), 2)
        self.assertTrue(all(c["verified"] for c in d_ch_db["citations"]))
        self.assertEqual(d_ch_db["citations"][0]["page"], 15)

        # 2b) 前端传入未保存实时正文 + 指定 3.2.1 小节聚焦剖析
        live_draft = (
            "## 3.1 总体微服务技术架构\n"
            "采用微服务云原生架构。\n\n"
            "### 3.2.1 高可用与并发响应设计\n"
            "实时草稿更新：已升级至两地三中心架构，实测并发 6200 TPS、平均响应 145ms，RTO=18秒、RPO=0，但尚未附国密传输说明。\n\n"
            "### 3.2.2 数据备份与演练机制\n"
            "每季度开展一次容灾切换演练。\n"
        )

        def _subsection_live_handler(messages: list[dict]) -> dict:
            user_prompt = messages[-1]["content"]
            self.assertIn("【用户重点指定小节：3.2.1 高可用与并发响应设计】", user_prompt)
            self.assertIn("实测并发 6200 TPS", user_prompt)
            self.assertNotIn("数据库版旧草稿", user_prompt)
            return {
                "answer": "3.2.1 小节实时草稿已满足 ★4.1（6200 TPS ≥ 5000 TPS，145ms ≤ 200ms）与 ★4.2（RTO=18秒、RPO=0），建议补充 CMA/CNAS 第三方压力测试报告引用。",
                "citations": [
                    {
                        "section_or_doc": "采购需求附件.pdf · ★4.2",
                        "quote": "★4.2 系统须支持同城双活自动故障切换，RTO不超过30秒、RPO等于0。",
                    }
                ],
                "suggested_questions": ["3.2.2 备份演练小节是否满足标书？"],
            }

        self.gateway.handler = _subsection_live_handler
        r_sub = await self.client.post(
            f"/api/assistant/project-chat/{pid}",
            json={
                "message": "3.2.1 小节正文是否满足标书高可用和并发要求？还差什么？",
                "current_route": "/generate",
                "current_tab": "generate",
                "active_chapter_id": ch3["id"],
                "active_chapter_title": ch3["title"],
                "current_chapter_content": live_draft,
            },
        )
        self.assertEqual(r_sub.status_code, 200, r_sub.text)
        d_sub = r_sub.json()
        self.assertEqual(d_sub["stage"], "content")
        self.assertTrue(d_sub["citations"][0]["verified"])

    async def test_stage3_check_injects_latest_compliance_report(self) -> None:
        pid = await self._create_project_via_api("第三步合规复核项目")
        await self._seed_tender_docs_and_analysis(pid, with_analysis=True)

        async with async_session()() as db:
            await save_check_report(
                db,
                pid,
                CheckType.DISQUALIFICATION,
                {
                    "risk_level": "high",
                    "has_critical_issues": True,
                    "conclusion": "发现 1 项高风险实质性偏离：缺少 CMA/CNAS 压力测试报告承诺",
                    "issues": [
                        {
                            "severity": "high",
                            "title": "★4.1 第三方压力测试报告缺失",
                            "description": "技术标正文未附第三方压测报告承诺及占位图",
                            "suggestion": "在第三章 3.2.1 补充 CMA/CNAS 压测报告佐证",
                        }
                    ],
                },
            )
            await db.commit()

        def _check_handler(messages: list[dict]) -> dict:
            user_prompt = messages[-1]["content"]
            self.assertIn("【最新合规审查报告摘要】", user_prompt)
            self.assertIn("★4.1 第三方压力测试报告缺失", user_prompt)
            return {
                "answer": "根据最新废标风险审查报告，需优先在第三章补齐 CMA/CNAS 第三方压力测试报告以满足 ★4.1 硬性要求。",
                "citations": [
                    {
                        "section_or_doc": "采购需求附件.pdf · ★4.1",
                        "quote": "★4.1 系统核心交易并发处理能力不得低于5000 TPS，平均接口响应时间不超过200ms，须提供CMA或CNAS第三方压力测试报告。",
                    }
                ],
                "suggested_questions": ["导出前如何排查暗标敏感词？"],
            }

        self.gateway.handler = _check_handler
        resp = await self.client.post(
            f"/api/assistant/project-chat/{pid}",
            json={
                "message": "检查报告里的最高风险偏离项应该怎么整改？",
                "current_route": "/check",
            },
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        data = resp.json()
        self.assertEqual(data["stage"], "check")
        self.assertEqual(data["stage_label"], "合规与导出问答")
        self.assertTrue(data["citations"][0]["verified"])
        self.assertEqual(data["citations"][0]["file_name"], "采购需求附件.pdf")
        self.assertEqual(data["citations"][0]["page"], 15)

    async def test_cross_user_rbac_401_403_404_isolation(self) -> None:
        os.environ["BMP_AUTH_ENABLED"] = "true"
        reset_settings()
        try:
            async with async_session()() as db:
                member_role = (
                    await db.execute(select(RBACRole).where(RBACRole.name == "member"))
                ).scalar_one()
                alice = User(
                    email="alice@proj-assist.test",
                    name="Alice",
                    role="member",
                    password_hash=hash_password("AlicePass#2026"),
                    is_active=True,
                )
                bob = User(
                    email="bob@proj-assist.test",
                    name="Bob",
                    role="member",
                    password_hash=hash_password("BobPass#2026"),
                    is_active=True,
                )
                db.add_all([alice, bob])
                await db.flush()
                db.add_all([
                    RBACUserRole(user_id=alice.id, role_id=member_role.id),
                    RBACUserRole(user_id=bob.id, role_id=member_role.id),
                ])
                await db.commit()

            r_login_a = await self.client.post(
                "/api/auth/login",
                json={"email": "alice@proj-assist.test", "password": "AlicePass#2026"},
            )
            self.assertEqual(r_login_a.status_code, 200, r_login_a.text)
            alice_headers = {"Authorization": f"Bearer {r_login_a.json()['token']}"}

            r_login_b = await self.client.post(
                "/api/auth/login",
                json={"email": "bob@proj-assist.test", "password": "BobPass#2026"},
            )
            self.assertEqual(r_login_b.status_code, 200, r_login_b.text)
            bob_headers = {"Authorization": f"Bearer {r_login_b.json()['token']}"}

            alice_pid = await self._create_project_via_api("Alice专属项目", headers=alice_headers)
            await self._seed_tender_docs_and_analysis(alice_pid, with_analysis=True)

            # 1) 未登录匿名请求 -> 401
            self.assertEqual(
                (await self.client.post(f"/api/assistant/project-chat/{alice_pid}", json={"message": "保证金是多少？"})).status_code,
                401,
            )
            self.assertEqual(
                (await self.client.get(f"/api/assistant/project-history/{alice_pid}")).status_code,
                401,
            )
            self.assertEqual(
                (await self.client.delete(f"/api/assistant/project-history/{alice_pid}")).status_code,
                401,
            )

            # 2) 跨用户越权访问（Bob 访问 Alice 项目）-> 全部 403
            self.assertEqual(
                (
                    await self.client.post(
                        f"/api/assistant/project-chat/{alice_pid}",
                        json={"message": "保证金是多少？"},
                        headers=bob_headers,
                    )
                ).status_code,
                403,
            )
            self.assertEqual(
                (
                    await self.client.get(
                        f"/api/assistant/project-history/{alice_pid}",
                        headers=bob_headers,
                    )
                ).status_code,
                403,
            )
            self.assertEqual(
                (
                    await self.client.delete(
                        f"/api/assistant/project-history/{alice_pid}",
                        headers=bob_headers,
                    )
                ).status_code,
                403,
            )

            # 3) 不存在的项目 -> 404
            self.assertEqual(
                (
                    await self.client.post(
                        "/api/assistant/project-chat/non-existent-project-id",
                        json={"message": "保证金是多少？"},
                        headers=alice_headers,
                    )
                ).status_code,
                404,
            )
            self.assertEqual(
                (
                    await self.client.get(
                        "/api/assistant/project-history/non-existent-project-id",
                        headers=alice_headers,
                    )
                ).status_code,
                404,
            )

            # 4) Alice 访问本人项目 -> 200
            self.gateway.handler = lambda _msgs: {
                "answer": "投标保证金为12万元。",
                "citations": [
                    {
                        "section_or_doc": "招标文件正文.pdf",
                        "quote": "2.1 投标保证金为12万元，须于2026年6月20日09:30前通过基本户转账或电子保函递交。",
                    }
                ],
            }
            r_ok = await self.client.post(
                f"/api/assistant/project-chat/{alice_pid}",
                json={"message": "保证金是多少？", "current_route": "/interpret"},
                headers=alice_headers,
            )
            self.assertEqual(r_ok.status_code, 200, r_ok.text)
            self.assertTrue(r_ok.json()["citations"][0]["verified"])
        finally:
            os.environ["BMP_AUTH_ENABLED"] = "false"
            reset_settings()

    async def test_project_history_read_write_clear_and_version_isolation(self) -> None:
        pid = await self._create_project_via_api("历史记录与版本隔离项目")
        seeded = await self._seed_tender_docs_and_analysis(pid, with_analysis=True)
        v1 = seeded["tender_version"]

        # 初始历史为空
        r_init = await self.client.get(f"/api/assistant/project-history/{pid}")
        self.assertEqual(r_init.status_code, 200, r_init.text)
        self.assertEqual(r_init.json()["total"], 0)
        self.assertEqual(r_init.json()["items"], [])
        self.assertEqual(r_init.json()["tender_version"], v1)

        # 第 1 轮问答（save_history=True）
        self.gateway.handler = lambda _msgs: {
            "answer": "投标保证金为12万元，支持基本户转账或电子保函。",
            "citations": [
                {
                    "section_or_doc": "招标文件正文.pdf",
                    "quote": "2.1 投标保证金为12万元，须于2026年6月20日09:30前通过基本户转账或电子保函递交。",
                }
            ],
            "suggested_questions": ["是否接受联合体投标？"],
        }
        r1 = await self.client.post(
            f"/api/assistant/project-chat/{pid}",
            json={"message": "投标保证金怎么交？", "current_route": "/interpret", "save_history": True},
        )
        self.assertEqual(r1.status_code, 200, r1.text)
        self.assertTrue(r1.json()["saved_history_id"])

        # 第 2 轮追问（不传 history，验证后端自动带入第 1 轮已持久化历史）
        def _turn2_handler(messages: list[dict]) -> dict:
            roles = [m["role"] for m in messages]
            self.assertIn("assistant", roles, "应自动带入本项目已保存的历史问答上下文")
            self.assertIn("投标保证金为12万元", str(messages))
            return {
                "answer": "不接受联合体投标，也不允许转包或主体分包。",
                "citations": [
                    {
                        "section_or_doc": "招标文件正文.pdf",
                        "quote": "2.2 本项目不接受联合体投标，不允许转包或将主体工程分包。",
                    }
                ],
            }

        self.gateway.handler = _turn2_handler
        r2 = await self.client.post(
            f"/api/assistant/project-chat/{pid}",
            json={"message": "那联合体能投吗？", "current_route": "/interpret", "save_history": True},
        )
        self.assertEqual(r2.status_code, 200, r2.text)

        # 第 3 轮（save_history=False -> 不写入历史）
        self.gateway.handler = lambda _msgs: {"answer": "工期为90个日历天。", "citations": []}
        r3 = await self.client.post(
            f"/api/assistant/project-chat/{pid}",
            json={"message": "工期多少天？", "current_route": "/interpret", "save_history": False},
        )
        self.assertEqual(r3.status_code, 200, r3.text)
        self.assertIsNone(r3.json()["saved_history_id"])

        # 读取历史：应精确为 2 条且带完整 citations / stage / stage_label / tender_version
        r_hist = await self.client.get(f"/api/assistant/project-history/{pid}")
        self.assertEqual(r_hist.status_code, 200, r_hist.text)
        hist = r_hist.json()
        self.assertEqual(hist["total"], 2)
        self.assertEqual(hist["tender_version"], v1)
        self.assertEqual(hist["items"][0]["question"], "投标保证金怎么交？")
        self.assertEqual(hist["items"][0]["stage"], "interpret")
        self.assertEqual(hist["items"][0]["stage_label"], "招标文件问答")
        self.assertTrue(hist["items"][0]["citations"][0]["verified"])
        self.assertEqual(hist["items"][1]["question"], "那联合体能投吗？")

        # 清空历史（DELETE）
        r_del = await self.client.delete(f"/api/assistant/project-history/{pid}")
        self.assertEqual(r_del.status_code, 200, r_del.text)
        self.assertTrue(r_del.json()["success"])
        self.assertEqual(r_del.json()["cleared_count"], 2)

        r_after_clear = await self.client.get(f"/api/assistant/project-history/{pid}")
        self.assertEqual(r_after_clear.status_code, 200, r_after_clear.text)
        self.assertEqual(r_after_clear.json()["total"], 0)
        self.assertEqual(r_after_clear.json()["items"], [])

        # 版本隔离：先写入 1 条 v1 记录，再新增补遗附件推进文档指纹 -> 新版本下历史自动隔离为空
        r_v1 = await self.client.post(
            f"/api/assistant/project-chat/{pid}",
            json={"message": "工期多少天？", "current_route": "/interpret", "save_history": True},
        )
        self.assertEqual(r_v1.status_code, 200, r_v1.text)
        self.assertEqual((await self.client.get(f"/api/assistant/project-history/{pid}")).json()["total"], 1)

        async with async_session()() as db:
            addendum = Document(
                project_id=pid,
                type=DocumentType.TENDER.value,
                file_path=str(self._root / "答疑补遗.txt"),
                original_name="答疑补遗.txt",
                file_size=128,
                parsed_content="答疑补遗1号：工期延长至120个日历天。",
                doc_metadata={"content_sha256": "sha_addendum_v2"},
            )
            db.add(addendum)
            await db.commit()

        r_v2_hist = await self.client.get(f"/api/assistant/project-history/{pid}")
        self.assertEqual(r_v2_hist.status_code, 200, r_v2_hist.text)
        self.assertNotEqual(r_v2_hist.json()["tender_version"], v1)
        self.assertEqual(r_v2_hist.json()["total"], 0)
        self.assertEqual(r_v2_hist.json()["items"], [])


if __name__ == "__main__":
    unittest.main()
