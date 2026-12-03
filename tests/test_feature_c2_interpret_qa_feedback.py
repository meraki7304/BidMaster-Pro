"""C2 回归测试：招标解读「按建议定向补充/重解 + 同版本历史回退」与「基于招标原文的即时追问问答（Q&A）」。"""
from __future__ import annotations

import asyncio
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx
from sqlalchemy import select

from core.settings import reset_settings
from core.skill_engine.base import SkillResult
from core.task_manager import TaskManager
from services.database import async_session, close_db, init_db
from services.interpret.persistence import (
    TENDER_QA_ARCHIVE_CONFIG_KEY,
    TENDER_QA_HISTORY_CONFIG_KEY,
    load_project_fresh,
)
from services.interpret.skills.key_points_skill import KeyPointsExtractSkill
from services.interpret.skills.tender_interpret_skill import TenderInterpretSkill
from services.interpret.skills.tender_qa_skill import retrieve_relevant_passages
from services.main import app
from services.models import Analysis
from services.routers import auth as auth_router
from services.routers import interpret as interpret_router
from services.routers.rbac import seed_rbac_defaults


class _ScriptedGateway:
    """可编程模拟 LLM Gateway，记录实际送入模型的 messages 并按回调返回结构化 JSON。"""

    default_model = "mock-c2-model"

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
        return {}


def _make_baseline_outputs() -> tuple[dict, dict, dict]:
    dims = {
        "project_info": {
            "project_name": "智慧城市感知平台项目",
            "project_code": "ZC-2026-088",
            "budget_amount": "680万元",
            "procurement_method": "公开招标",
        },
        "deposit": {
            "amount": "10万元",
            "payment_method": "银行转账或电子保函",
            "deadline": "2026-05-10 09:30",
        },
        "scoring": {
            "evaluation_method": "综合评分法",
            "technical_weight": "50%",
            "business_weight": "20%",
            "price_weight": "30%",
            "scoring_items": [
                {
                    "category": "技术分",
                    "item": "总体技术架构方案",
                    "score": 30,
                    "criteria": "架构清晰完整得满分",
                }
            ],
        },
    }
    key_points = {
        "mandatory_technical": [
            {
                "id": "TP-001",
                "marker": "★",
                "level": "star",
                "module": "并发性能",
                "clause_no": "3.1",
                "requirement": "★系统并发响应时间不超过200ms",
                "evidence_required": "第三方检测报告",
            }
        ],
        "qualification_redlines": [
            {
                "id": "QR-001",
                "clause_no": "2.1",
                "category": "营业执照",
                "requirement": "投标人须具备独立法人资格及有效营业执照",
                "is_disqualification": True,
                "evidence_required": "营业执照复印件",
                "consequence": "资格审查不通过",
            }
        ],
        "scoring_points": [
            {
                "id": "SP-001",
                "clause_no": "4.1",
                "category": "技术分",
                "item": "总体技术架构方案",
                "score": 30.0,
                "full_score_criteria": "技术架构设计完整、满足高可用要求得30分",
                "evidence_or_focus": "架构图与高可用说明",
                "suggested_section": "总体技术方案",
            }
        ],
        "commercial_contract": [],
        "submission_format": [],
        "risk_clarification": [
            {
                "id": "RC-001",
                "clause_no": "6.1",
                "category": "compliance",
                "clause_content": "验收周期较紧需提前准备测试环境",
                "severity": "medium",
                "analysis": "存在进度风险",
                "action_suggestion": "提前制定里程碑计划",
            }
        ],
    }
    scoring_matrix = {
        "rows": [
            {
                "seq": 1,
                "clause_no": "4.1",
                "category": "技术分",
                "item": "总体技术架构方案",
                "score": 30.0,
                "max_score": 30.0,
                "criteria": "技术架构设计完整、满足高可用要求得30分",
                "response_section": "总体技术方案",
                "evidence_or_focus": "架构图与高可用说明",
                "status": "pending",
            }
        ],
        "total_score": 30.0,
        "category_scores": {"技术分": 30.0},
        "row_count": 1,
        "source": "mock_baseline",
    }
    return dims, key_points, scoring_matrix


def _make_long_synthetic_tender(version_tag: str = "V1", warranty_months: int = 36) -> bytes:
    """构造超过 24,000 字的多章节合成招标文件，验证深层条款召回而非头部盲截。"""
    filler_paragraphs = "\n".join(
        f"3.{i:03d} 通用设备常规外观、包装与运输说明（版本{version_tag}）："
        "设备外壳应平整无划痕，包装符合国家运输防潮防震标准，随箱附带装箱清单、合格证及中文使用手册。"
        for i in range(1, 320)
    )
    text = (
        f"第一章 招标公告\n"
        f"项目名称：智慧城市感知平台项目（{version_tag}）\n"
        f"项目编号：ZC-2026-088\n"
        f"预算金额：680万元\n"
        f"投标保证金：10万元，支持银行转账或电子保函，缴纳截止时间2026-05-10 09:30。\n\n"
        f"第二章 投标人须知与资格要求\n"
        f"2.1 投标人须具备独立法人资格及有效营业执照。\n"
        f"2.3 本项目不接受联合体投标，不允许将主体、关键性工作分包。\n\n"
        f"第三章 通用技术与包装要求\n"
        f"★3.1 系统并发响应时间不超过200ms，须提供CMA或CNAS第三方检测报告。\n"
        f"{filler_paragraphs}\n\n"
        f"第四章 评标办法与业绩加分细则\n"
        f"4.1 技术分：总体技术架构方案（30分），技术架构设计完整、满足高可用要求得30分。\n"
        f"4.2 商务业绩加分（15分）：2023年1月1日以来每提供1个合同金额不低于500万元的智慧城市同类项目业绩得5分，最高得15分，须附合同首页、金额页及验收报告扫描件。\n"
        f"4.3 团队资质加分（5分）：项目经理具备高级信息系统项目管理师证书得3分，架构师具备软考高级证书得2分。\n\n"
        f"第五章 合同主要条款\n"
        f"5.1 付款方式：合同签订后15个工作日内支付30%预付款，初验合格后支付40%，终验合格后支付25%，剩余5%作为质保金。\n"
        f"5.2 本项目质保期为{warranty_months}个月，自项目最终验收合格并签署终验报告之日起计算。\n"
    )
    return text.encode("utf-8")


class FeatureC2InterpretQAFeedbackTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self._orig_env = os.environ.copy()
        self._tmp_dir = tempfile.TemporaryDirectory()
        root = Path(self._tmp_dir.name)

        os.environ["BMP_DEBUG"] = "false"
        os.environ["BMP_DB_TYPE"] = "sqlite"
        os.environ["BMP_DATA_DIR"] = str(root)
        os.environ["BMP_SQLITE_PATH"] = str(root / "test_c2.db")
        os.environ["BMP_AUTH_ENABLED"] = "false"
        os.environ["BMP_DISABLE_NEWS_SCHEDULER"] = "1"

        await close_db()
        reset_settings()
        auth_router.reset_login_rate_limits()
        TaskManager._instance = None
        interpret_router._PROJECT_TASKS.clear()

        await init_db()
        async with async_session()() as db:
            await seed_rbac_defaults(db)

        self.client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://testserver",
        )
        self.gateway = _ScriptedGateway()
        self._patches = [
            patch.object(interpret_router, "get_agent_llm", side_effect=self._fake_get_agent_llm),
            patch.object(interpret_router, "get_llm_gateway", return_value=self.gateway),
        ]
        for p in self._patches:
            p.start()

    async def asyncTearDown(self) -> None:
        tm = TaskManager.instance()
        for tid in list(tm._tasks.keys()):
            tm.cancel_task(tid)
        if tm._background_tasks:
            await asyncio.gather(*list(tm._background_tasks), return_exceptions=True)

        for p in self._patches:
            p.stop()
        await self.client.aclose()
        await close_db()
        TaskManager._instance = None
        interpret_router._PROJECT_TASKS.clear()
        os.environ.clear()
        os.environ.update(self._orig_env)
        reset_settings()
        auth_router.reset_login_rate_limits()
        self._tmp_dir.cleanup()

    async def _fake_get_agent_llm(self, *_args, **_kwargs):
        return self.gateway

    async def _create_project(self, name: str = "C2测试项目") -> str:
        resp = await self.client.post("/api/projects/", params={"name": name})
        self.assertEqual(resp.status_code, 200, resp.text)
        return resp.json()["project_id"]

    async def _upload_tender(self, project_id: str, filename: str, content: bytes) -> dict:
        resp = await self.client.post(
            f"/api/interpret/upload/{project_id}",
            files=[("files", (filename, content, "text/plain"))],
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        return resp.json()

    async def _wait_task(self, task_id: str, timeout_steps: int = 200) -> dict:
        for _ in range(timeout_steps):
            resp = await self.client.get(f"/api/interpret/task/{task_id}")
            self.assertEqual(resp.status_code, 200, resp.text)
            payload = resp.json()
            if payload["status"] not in ("pending", "running"):
                return payload
            await asyncio.sleep(0.02)
        self.fail(f"后台任务未在预期时间内结束: {task_id}")

    async def _parse_and_seed_baseline(self, project_id: str) -> dict:
        r_parse = await self.client.post(f"/api/interpret/parse/{project_id}")
        self.assertEqual(r_parse.status_code, 200, r_parse.text)
        parse_task = await self._wait_task(r_parse.json()["task_id"])
        self.assertEqual(parse_task["status"], "completed", parse_task)
        self.assertTrue(parse_task["result"]["success"], parse_task)

        dims, kp, matrix = _make_baseline_outputs()

        async def _fake_dims(_self, _ctx):
            return SkillResult(success=True, data={"dimensions": dims, "scoring_matrix": matrix})

        async def _fake_kp(_self, _ctx):
            return SkillResult(success=True, data=kp)

        with (
            patch.object(TenderInterpretSkill, "execute", _fake_dims),
            patch.object(KeyPointsExtractSkill, "execute", _fake_kp),
        ):
            r_interp = await self.client.post(f"/api/interpret/interpret/{project_id}")
            self.assertEqual(r_interp.status_code, 200, r_interp.text)
            interp_task = await self._wait_task(r_interp.json()["task_id"])
            self.assertEqual(interp_task["status"], "completed", interp_task)
            self.assertTrue(interp_task["result"]["success"], interp_task)
            return interp_task["result"]

    async def test_refine_targeted_backup_merge_and_same_version_restore(self) -> None:
        """按建议定向重解：自动归档 refine_backup、增量更新目标维度与评分项且保留未改动维度，同版本快照可一键回退。"""
        project_id = await self._create_project("C2-定向重解与回退")
        up = await self._upload_tender(project_id, "智慧城市招标书.txt", _make_long_synthetic_tender("V1", 36))
        v1 = up["tender_version"]
        await self._parse_and_seed_baseline(project_id)

        def _refine_handler(messages: list[dict]) -> dict:
            user_content = messages[-1]["content"]
            # 确认长文本中第四章业绩加分片段已被召回送入模型
            self.assertIn("商务业绩加分", user_content)
            return {
                "summary": "已按建议补充第四章商务业绩加分（15分）与团队资质加分（5分）",
                "updated_dimensions": {
                    "commercial": {
                        "performance_score": "2023年1月1日以来每提供1个≥500万元智慧城市业绩得5分，最高15分",
                    },
                    "scoring": {
                        "business_weight": "20%（含业绩15分、团队5分）",
                    },
                },
                "key_points_mode": "merge",
                "key_points_patch": {
                    "scoring_points": [
                        {
                            "clause_no": "4.2",
                            "category": "商务分",
                            "item": "商务业绩加分",
                            "score": 15.0,
                            "full_score_criteria": "2023年1月1日以来每提供1个≥500万元智慧城市同类项目业绩得5分，最高15分",
                            "evidence_or_focus": "合同首页、金额页及验收报告扫描件",
                            "suggested_section": "类似项目业绩",
                            "source_quote": "2023年1月1日以来每提供1个合同金额不低于500万元的智慧城市同类项目业绩得5分，最高得15分",
                        },
                        {
                            "clause_no": "4.3",
                            "category": "商务分",
                            "item": "团队资质加分",
                            "score": 5.0,
                            "full_score_criteria": "项目经理高级信息系统项目管理师3分，架构师软考高级2分",
                            "evidence_or_focus": "资格证书扫描件",
                            "suggested_section": "项目团队配置",
                        },
                    ]
                },
                "scoring_matrix_mode": "merge",
                "scoring_matrix_rows": [
                    {
                        "clause_no": "4.2",
                        "category": "商务分",
                        "item": "商务业绩加分",
                        "score": 15.0,
                        "criteria": "每提供1个≥500万元智慧城市业绩得5分，最高15分",
                        "evidence_or_focus": "合同首页、金额页及验收报告扫描件",
                        "response_section": "类似项目业绩",
                    },
                    {
                        "clause_no": "4.3",
                        "category": "商务分",
                        "item": "团队资质加分",
                        "score": 5.0,
                        "criteria": "项目经理高级信息系统项目管理师3分，架构师软考高级2分",
                        "evidence_or_focus": "资格证书扫描件",
                        "response_section": "项目团队配置",
                    },
                ],
            }

        self.gateway.handler = _refine_handler

        # 1) 同步定向补充/重解
        r_ref = await self.client.post(
            f"/api/interpret/refine/{project_id}",
            json={
                "feedback": "按意见重点重新梳理第四章业绩加分要求，并细化评分表加分项",
                "focus_dimensions": ["scoring", "commercial"],
            },
        )
        self.assertEqual(r_ref.status_code, 200, r_ref.text)
        ref_body = r_ref.json()
        self.assertTrue(ref_body["success"])
        self.assertEqual(ref_body["tender_version"], v1)
        backup_id = ref_body["archived_history_id"]
        self.assertTrue(backup_id)
        self.assertIn("commercial", ref_body["updated_dimensions"])
        self.assertIn("scoring", ref_body["updated_dimensions"])

        # 未提及维度（project_info、deposit）完整保留，目标维度与评分矩阵完成增量更新
        r_status = await self.client.get(f"/api/interpret/analysis/{project_id}")
        self.assertEqual(r_status.status_code, 200, r_status.text)
        ana = r_status.json()["analysis"]
        self.assertEqual(ana["dimensions"]["project_info"]["project_name"], "智慧城市感知平台项目")
        self.assertEqual(ana["dimensions"]["deposit"]["amount"], "10万元")
        self.assertIn("最高15分", ana["dimensions"]["commercial"]["performance_score"])
        self.assertEqual(ana["scoring_matrix"]["row_count"], 3)
        self.assertEqual(ana["scoring_matrix"]["total_score"], 50.0)
        row_items = [r["item"] for r in ana["scoring_matrix"]["rows"]]
        self.assertIn("总体技术架构方案", row_items)
        self.assertIn("商务业绩加分", row_items)
        self.assertIn("团队资质加分", row_items)

        # 历史接口可查自动归档的 refine_backup，且因同 tender_version 标记 restorable=True
        r_hist = await self.client.get(f"/api/interpret/history/{project_id}")
        self.assertEqual(r_hist.status_code, 200, r_hist.text)
        hist = r_hist.json()
        self.assertEqual(hist["total"], 1)
        entry = hist["history"][0]
        self.assertEqual(entry["id"], backup_id)
        self.assertEqual(entry["reason"], "refine_backup")
        self.assertEqual(entry["tender_version"], v1)
        self.assertTrue(entry["restorable"])
        self.assertIn("第四章业绩加分", entry["feedback_summary"])
        self.assertEqual(entry["analysis"]["scoring_matrix"]["row_count"], 1)
        self.assertEqual(entry["analysis"]["scoring_matrix"]["total_score"], 30.0)

        # 2) 测试异步模式 async_mode=true + instruction 字段兼容
        self.gateway.handler = lambda _msgs: {
            "summary": "已补充第五章合同质保期起算条款",
            "updated_dimensions": {
                "contract": {
                    "warranty_period": "36个月，自最终验收合格并签署终验报告之日起计算",
                }
            },
        }
        r_async = await self.client.post(
            f"/api/interpret/refine/{project_id}?async_mode=true",
            json={"instruction": "补充合同质保期起算说明"},
        )
        self.assertEqual(r_async.status_code, 200, r_async.text)
        self.assertEqual(r_async.json()["task_type"], "interpret_refine")
        task_done = await self._wait_task(r_async.json()["task_id"])
        self.assertEqual(task_done["status"], "completed", task_done)
        self.assertTrue(task_done["result"]["success"])

        r_after_async = await self.client.get(f"/api/interpret/analysis/{project_id}")
        dims_after_async = r_after_async.json()["analysis"]["dimensions"]
        self.assertIn("36个月", dims_after_async["contract"]["warranty_period"])
        self.assertEqual(dims_after_async["project_info"]["budget_amount"], "680万元")

        # 3) 一键回退恢复至最早的同版本 refine_backup 快照
        r_restore = await self.client.post(f"/api/interpret/history/{project_id}/{backup_id}/restore")
        self.assertEqual(r_restore.status_code, 200, r_restore.text)
        restore_body = r_restore.json()
        self.assertTrue(restore_body["success"])
        self.assertEqual(restore_body["restored_history_id"], backup_id)
        self.assertTrue(restore_body["backup_history_id"])
        self.assertEqual(restore_body["tender_version"], v1)

        r_after_restore = await self.client.get(f"/api/interpret/analysis/{project_id}")
        restored_ana = r_after_restore.json()["analysis"]
        self.assertEqual(restored_ana["scoring_matrix"]["row_count"], 1)
        self.assertEqual(restored_ana["scoring_matrix"]["total_score"], 30.0)
        self.assertNotIn("commercial", restored_ana["dimensions"])
        self.assertEqual(restored_ana["dimensions"]["project_info"]["project_name"], "智慧城市感知平台项目")

        # 验证可通过下标 "0" 再次回撤恢复到刚自动生成的 restore_backup（50分版本）
        r_restore_idx = await self.client.post(f"/api/interpret/history/{project_id}/0/restore")
        self.assertEqual(r_restore_idx.status_code, 200, r_restore_idx.text)
        r_after_undo = await self.client.get(f"/api/interpret/analysis/{project_id}")
        self.assertEqual(r_after_undo.json()["analysis"]["scoring_matrix"]["total_score"], 50.0)

    async def test_cross_version_restore_forbidden_and_inflight_refine_stale_guard(self) -> None:
        """守住 A7 底线：删换附件后旧 tender_version 历史快照严格禁止恢复；在途定向重解中途换附件结果被丢弃。"""
        project_id = await self._create_project("C2-A7跨版本门禁校验")
        up1 = await self._upload_tender(project_id, "标书.txt", _make_long_synthetic_tender("V1", 36))
        v1 = up1["tender_version"]
        await self._parse_and_seed_baseline(project_id)

        # 先在 v1 做一次定向补充，产生 v1 的 refine_backup
        self.gateway.handler = lambda _msgs: {
            "summary": "补充质保期",
            "updated_dimensions": {"contract": {"warranty_period": "36个月"}},
        }
        r_ref = await self.client.post(
            f"/api/interpret/refine/{project_id}",
            json={"feedback": "补充质保期条款"},
        )
        self.assertEqual(r_ref.status_code, 200, r_ref.text)
        v1_backup_id = r_ref.json()["archived_history_id"]

        # 挂起一轮在途定向重解，中途上传同名附件替换推进到 v2
        started = asyncio.Event()
        release = asyncio.Event()

        async def _slow_refine(_msgs):
            started.set()
            await release.wait()
            return {
                "summary": "迟到的旧版本定向修改",
                "updated_dimensions": {"contract": {"warranty_period": "STALE_V1_SHOULD_NOT_WRITE"}},
            }

        self.gateway.handler = _slow_refine
        inflight = asyncio.create_task(
            self.client.post(
                f"/api/interpret/refine/{project_id}",
                json={"feedback": "补充付款条款"},
            )
        )
        await asyncio.wait_for(started.wait(), timeout=5.0)

        # 中途替换同名附件 -> 推进到 v2，清空当前 Analysis 并归档 v1
        up2 = await self._upload_tender(project_id, "标书.txt", _make_long_synthetic_tender("V2", 24))
        v2 = up2["tender_version"]
        v2_doc_id = up2["uploaded"][0]["document_id"]
        self.assertNotEqual(v2, v1)

        release.set()
        late_resp = await inflight
        self.assertEqual(late_resp.status_code, 200, late_resp.text)
        late_body = late_resp.json()
        self.assertFalse(late_body["success"])
        self.assertTrue(late_body["stale"])
        self.assertTrue(late_body["discarded"])
        self.assertEqual(late_body["expected_tender_version"], v1)
        self.assertEqual(late_body["current_tender_version"], v2)

        # 确认当前 Analysis 仍为空，未遭旧在途定向重解污染
        r_st_v2 = await self.client.get(f"/api/interpret/analysis/{project_id}")
        self.assertFalse(r_st_v2.json()["has_analysis"])
        self.assertIsNone(r_st_v2.json()["analysis"])

        # 历史列表中所有 v1 快照均必须标记 restorable=False
        r_hist_v2 = await self.client.get(f"/api/interpret/history/{project_id}")
        self.assertEqual(r_hist_v2.status_code, 200, r_hist_v2.text)
        hist_v2 = r_hist_v2.json()["history"]
        self.assertGreaterEqual(len(hist_v2), 2)
        for item in hist_v2:
            self.assertEqual(item["tender_version"], v1)
            self.assertFalse(item["restorable"], f"跨版本旧快照不可恢复: {item['id']}")

        # 尝试按 ID 或下标恢复旧 v1 快照 -> 严格拒绝 409 Conflict
        r_forbid_id = await self.client.post(f"/api/interpret/history/{project_id}/{v1_backup_id}/restore")
        self.assertEqual(r_forbid_id.status_code, 409, r_forbid_id.text)
        r_forbid_idx = await self.client.post(f"/api/interpret/history/{project_id}/0/restore")
        self.assertEqual(r_forbid_idx.status_code, 409, r_forbid_idx.text)

        # 再次确认 DB 中当前 Analysis 依然为空
        async with async_session()() as db:
            ana_row = (
                await db.execute(select(Analysis).where(Analysis.project_id == project_id))
            ).scalar_one_or_none()
            self.assertTrue(ana_row is None or ana_row.dimensions == {})
            self.assertTrue(ana_row is None or ana_row.scoring_matrix == {})

        # 删除全部招标附件后同样禁止恢复任何历史快照
        r_del = await self.client.delete(f"/api/interpret/document/{v2_doc_id}")
        self.assertEqual(r_del.status_code, 200, r_del.text)
        r_forbid_empty = await self.client.post(f"/api/interpret/history/{project_id}/{v1_backup_id}/restore")
        self.assertEqual(r_forbid_empty.status_code, 409, r_forbid_empty.text)

    async def test_tender_qa_grounded_citations_not_mentioned_and_version_isolation(self) -> None:
        """招标原文问答：深层条款精准召回、引用原文子串核验、未提及明确提示、多轮持久化与换附件隔离。"""
        project_id = await self._create_project("C2-招标原文追问问答")
        tender_v1_bytes = _make_long_synthetic_tender("V1", 36)
        self.assertGreater(len(tender_v1_bytes.decode("utf-8")), 22000, "测试招标文本应超过常规截断阈值")

        # 单元测试召回逻辑：针对文末第五章质保期提问，必须精准召回 5.2 条款
        passages = retrieve_relevant_passages(
            [{"doc_name": "长标书.txt", "content": tender_v1_bytes.decode("utf-8")}],
            "质保期从哪天起算？",
            budget=12000,
        )
        combined_passages = "\n".join(p["text"] for p in passages)
        self.assertIn("本项目质保期为36个月", combined_passages)

        up1 = await self._upload_tender(project_id, "长标书.txt", tender_v1_bytes)
        v1 = up1["tender_version"]
        r_parse = await self.client.post(f"/api/interpret/parse/{project_id}")
        self.assertEqual((await self._wait_task(r_parse.json()["task_id"]))["status"], "completed")

        # 1) 命中条款提问 + 同时混入 1 条捏造引用，验证原文子串核验真伪分明
        def _qa_hit_handler(messages: list[dict]) -> dict:
            user_prompt = messages[-1]["content"]
            self.assertIn("不接受联合体投标", user_prompt)
            self.assertIn("质保期为36个月", user_prompt)
            return {
                "answer": "本项目不接受联合体投标；质保期为36个月，自项目最终验收合格并签署终验报告之日起计算。",
                "not_mentioned": False,
                "citations": [
                    {
                        "section_or_doc": "第二章 投标人须知与资格要求",
                        "quote": "2.3 本项目不接受联合体投标，不允许将主体、关键性工作分包。",
                    },
                    {
                        "section_or_doc": "第五章 合同主要条款",
                        "quote": "5.2 本项目质保期为36个月，自项目最终验收合格并签署终验报告之日起计算。",
                    },
                    {
                        "section_or_doc": "虚构章节",
                        "quote": "这是一段招标文件中完全不存在的编造原文条款内容。",
                    },
                ],
            }

        self.gateway.handler = _qa_hit_handler
        r_ask1 = await self.client.post(
            f"/api/interpret/ask/{project_id}",
            json={"question": "是否接受联合体？质保期从哪天起算？"},
        )
        self.assertEqual(r_ask1.status_code, 200, r_ask1.text)
        qa1 = r_ask1.json()
        self.assertEqual(qa1["tender_version"], v1)
        self.assertFalse(qa1["not_mentioned"])
        self.assertIn("不接受联合体投标", qa1["answer"])
        self.assertIn("36个月", qa1["answer"])
        self.assertTrue(qa1["created_at"])
        self.assertEqual(len(qa1["citations"]), 3)
        self.assertTrue(qa1["citations"][0]["verified"], qa1["citations"][0])
        self.assertTrue(qa1["citations"][1]["verified"], qa1["citations"][1])
        self.assertFalse(qa1["citations"][2]["verified"], qa1["citations"][2])

        # 2) 未提及条款追问：模型应收到首轮对话上下文，且明确提示“招标文件未提及”
        def _qa_missing_handler(messages: list[dict]) -> dict:
            # 系统消息 + 首轮 user/assistant + 当前 user
            roles = [m["role"] for m in messages]
            self.assertIn("assistant", roles, "多轮追问应自动带上同版本历史对话")
            return {
                "answer": "招标文件未提及须在西藏拉萨设立常驻售后办事处的相关要求。",
                "not_mentioned": True,
                "citations": [],
            }

        self.gateway.handler = _qa_missing_handler
        r_ask2 = await self.client.post(
            f"/api/interpret/ask/{project_id}",
            json={"question": "招标文件是否要求在西藏拉萨设立本地常驻售后办事处？"},
        )
        self.assertEqual(r_ask2.status_code, 200, r_ask2.text)
        qa2 = r_ask2.json()
        self.assertTrue(qa2["not_mentioned"])
        self.assertIn("招标文件未提及", qa2["answer"])
        self.assertEqual(qa2["citations"], [])

        # 3) 校验持久化问答历史
        r_qh1 = await self.client.get(f"/api/interpret/qa-history/{project_id}")
        self.assertEqual(r_qh1.status_code, 200, r_qh1.text)
        qh1 = r_qh1.json()
        self.assertEqual(qh1["tender_version"], v1)
        self.assertEqual(qh1["total"], 2)
        self.assertEqual(qh1["items"][0]["id"], qa1["id"])
        self.assertEqual(qh1["items"][1]["id"], qa2["id"])

        # 4) 模拟在途提问期间附件替换 -> 必须返回 409 且绝不把旧回答写入新版本
        ask_started = asyncio.Event()
        ask_release = asyncio.Event()

        async def _slow_qa(_msgs):
            ask_started.set()
            await ask_release.wait()
            return {
                "answer": "基于V1旧文件的迟到回答（质保期36个月）",
                "not_mentioned": False,
                "citations": [],
            }

        self.gateway.handler = _slow_qa
        inflight_ask = asyncio.create_task(
            self.client.post(
                f"/api/interpret/ask/{project_id}",
                json={"question": "付款比例怎么分期？"},
            )
        )
        await asyncio.wait_for(ask_started.wait(), timeout=5.0)

        # 中途替换同名附件为 V2（质保期改为 24 个月）
        up2 = await self._upload_tender(project_id, "长标书.txt", _make_long_synthetic_tender("V2", 24))
        v2 = up2["tender_version"]
        self.assertNotEqual(v2, v1)

        ask_release.set()
        late_ask_resp = await inflight_ask
        self.assertEqual(late_ask_resp.status_code, 409, late_ask_resp.text)

        # 替换附件后，当前版本问答历史已清空，旧版 v1 问答自动归档，绝不混入 v2
        r_qh_v2_empty = await self.client.get(f"/api/interpret/qa-history/{project_id}")
        self.assertEqual(r_qh_v2_empty.status_code, 200, r_qh_v2_empty.text)
        self.assertEqual(r_qh_v2_empty.json()["tender_version"], v2)
        self.assertEqual(r_qh_v2_empty.json()["total"], 0)
        self.assertEqual(r_qh_v2_empty.json()["items"], [])

        async with async_session()() as db:
            proj = await load_project_fresh(db, project_id)
            self.assertEqual(proj.config.get(TENDER_QA_HISTORY_CONFIG_KEY), [])
            archived_qa = proj.config.get(TENDER_QA_ARCHIVE_CONFIG_KEY) or []
            self.assertEqual(len(archived_qa), 2)
            self.assertTrue(all(x["tender_version"] == v1 for x in archived_qa))

        # 解析 V2 后提问并清空会话
        r_parse2 = await self.client.post(f"/api/interpret/parse/{project_id}")
        self.assertEqual((await self._wait_task(r_parse2.json()["task_id"]))["status"], "completed")

        self.gateway.handler = lambda _msgs: {
            "answer": "新版招标文件规定质保期为24个月。",
            "not_mentioned": False,
            "citations": [
                {
                    "section_or_doc": "第五章 合同主要条款",
                    "quote": "5.2 本项目质保期为24个月，自项目最终验收合格并签署终验报告之日起计算。",
                }
            ],
        }
        r_ask_v2 = await self.client.post(
            f"/api/interpret/ask/{project_id}",
            json={"question": "新版质保期多长？"},
        )
        self.assertEqual(r_ask_v2.status_code, 200, r_ask_v2.text)
        self.assertEqual(r_ask_v2.json()["tender_version"], v2)
        self.assertTrue(r_ask_v2.json()["citations"][0]["verified"])

        r_qh_v2 = await self.client.get(f"/api/interpret/qa-history/{project_id}")
        self.assertEqual(r_qh_v2.json()["total"], 1)
        self.assertIn("24个月", r_qh_v2.json()["items"][0]["answer"])

        # 清空当前会话
        r_clear = await self.client.delete(f"/api/interpret/qa-history/{project_id}")
        self.assertEqual(r_clear.status_code, 200, r_clear.text)
        self.assertTrue(r_clear.json()["success"])
        self.assertEqual(r_clear.json()["cleared_count"], 1)

        r_qh_cleared = await self.client.get(f"/api/interpret/qa-history/{project_id}")
        self.assertEqual(r_qh_cleared.json()["total"], 0)
        self.assertEqual(r_qh_cleared.json()["items"], [])

    async def test_multi_doc_qa_validation_and_async_refine_cancel_on_delete(self) -> None:
        """补充边界：多份招标附件联合检索问答、非法入参 400/404 校验、删除附件取消在途异步定向重解任务。"""
        project_id = await self._create_project("C2-多文档问答与异步取消边界")

        # 未上传文件时提问与定向重解均应明确返回 400
        r_no_doc_ask = await self.client.post(
            f"/api/interpret/ask/{project_id}",
            json={"question": "是否接受联合体？"},
        )
        self.assertEqual(r_no_doc_ask.status_code, 400)
        r_empty_fb = await self.client.post(
            f"/api/interpret/refine/{project_id}",
            json={"feedback": "   "},
        )
        self.assertEqual(r_empty_fb.status_code, 400)
        r_no_hist = await self.client.post(
            f"/api/interpret/history/{project_id}/hist_not_exist/restore"
        )
        self.assertEqual(r_no_hist.status_code, 404)

        # 同时上传主招标文件与补遗答疑文件
        main_bytes = "第一章 招标公告\n预算金额：680万元。\n".encode("utf-8")
        addendum_bytes = (
            "补遗答疑第1号\n"
            "1. 原招标文件投标截止时间顺延至2026年6月18日09:30。\n"
        ).encode("utf-8")
        r_up = await self.client.post(
            f"/api/interpret/upload/{project_id}",
            files=[
                ("files", ("主招标文件.txt", main_bytes, "text/plain")),
                ("files", ("答疑补遗1号.txt", addendum_bytes, "text/plain")),
            ],
        )
        self.assertEqual(r_up.status_code, 200, r_up.text)
        doc_ids = [u["document_id"] for u in r_up.json()["uploaded"]]

        await self._parse_and_seed_baseline(project_id)

        # 提问命中第二份附件（答疑补遗1号.txt）
        def _multi_doc_qa(messages: list[dict]) -> dict:
            user_prompt = messages[-1]["content"]
            self.assertIn("答疑补遗1号.txt", user_prompt)
            self.assertIn("2026年6月18日09:30", user_prompt)
            return {
                "answer": "根据答疑补遗第1号，投标截止时间已顺延至2026年6月18日09:30。",
                "not_mentioned": False,
                "citations": [
                    {
                        "section_or_doc": "",
                        "quote": "1. 原招标文件投标截止时间顺延至2026年6月18日09:30。",
                    }
                ],
            }

        self.gateway.handler = _multi_doc_qa
        r_ask = await self.client.post(
            f"/api/interpret/ask/{project_id}",
            json={"question": "最新投标截止时间是什么时候？"},
        )
        self.assertEqual(r_ask.status_code, 200, r_ask.text)
        cit = r_ask.json()["citations"][0]
        self.assertTrue(cit["verified"])
        self.assertIn("答疑补遗1号.txt", cit["section_or_doc"])

        # 挂起异步定向重解任务，中途删除附件 -> 后台任务应被自动取消且不污染 Analysis
        started = asyncio.Event()
        release = asyncio.Event()

        async def _slow_async_refine(_msgs):
            started.set()
            await release.wait()
            return {"summary": "迟到异步修改", "updated_dimensions": {"deposit": {"amount": "999万元"}}}

        self.gateway.handler = _slow_async_refine
        r_async_ref = await self.client.post(
            f"/api/interpret/refine/{project_id}?async_mode=true",
            json={"feedback": "重新核查保证金金额"},
        )
        self.assertEqual(r_async_ref.status_code, 200, r_async_ref.text)
        task_id = r_async_ref.json()["task_id"]
        await asyncio.wait_for(started.wait(), timeout=5.0)

        r_del = await self.client.delete(f"/api/interpret/document/{doc_ids[0]}")
        self.assertEqual(r_del.status_code, 200, r_del.text)
        self.assertGreaterEqual(r_del.json()["cancelled_tasks"], 1)

        release.set()
        done_task = await self._wait_task(task_id)
        self.assertEqual(done_task["status"], "cancelled")


if __name__ == "__main__":
    unittest.main()
