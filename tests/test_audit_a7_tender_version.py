"""A7 回归测试：删换招标附件后彻底失效旧评分矩阵、归档只读历史，并全链路防晚到覆写。"""
from __future__ import annotations

import asyncio
import os
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx
from sqlalchemy import select

from core.agent_framework.tool import ToolRegistry
from core.agent_framework.types import AgentContext
from core.doc_engine.parsers.base import ParsedDocument
from core.settings import reset_settings
from core.skill_engine.base import SkillResult
from core.task_manager import AsyncTask, TaskManager
from services.agents import agent_bootstrap
from services.database import async_session, close_db, init_db
from services.interpret.persistence import (
    TENDER_VERSION_KEY,
    get_analysis_tender_version,
    load_project_fresh,
    load_project_tender_docs,
    resolve_current_tender_version,
)
from services.interpret.skills.key_points_skill import KeyPointsExtractSkill
from services.interpret.skills.scoring_matrix_skill import ScoringMatrixSkill
from services.interpret.skills.tender_interpret_skill import TenderInterpretSkill
from services.main import app
from services.models import Analysis, Document, DocumentType, Outline, Project
from services.routers import auth as auth_router
from services.routers import generate as generate_router
from services.routers import interpret as interpret_router
from services.routers.rbac import seed_rbac_defaults


class _MockGateway:
    default_model = "mock-model"

    def has_valid_credentials(self) -> bool:
        return False


def _make_fake_interpret_outputs(label: str, score: float, budget: str) -> tuple[dict, dict, dict]:
    """构造合成招标解读维度、重点提炼与评分矩阵输出。"""
    dims = {
        "project_info": {
            "project_name": f"{label}-智慧政务项目",
            "project_code": f"CODE-{label}",
            "budget_amount": budget,
        },
        "scoring": {
            "scoring_items": [
                {
                    "category": "技术分",
                    "item": f"{label}-核心架构方案",
                    "score": score,
                    "criteria": f"{label}技术架构完整、响应指标满足全部需求得满分",
                }
            ]
        },
    }
    key_points = {
        "mandatory_technical": [
            {
                "id": f"TP-{label}-01",
                "marker": "★",
                "level": "star",
                "module": "系统性能",
                "clause_no": "3.1",
                "requirement": f"★{label}系统并发响应时间不超过200ms",
                "evidence_required": "第三方检测报告",
            }
        ],
        "qualification_redlines": [],
        "scoring_points": [
            {
                "id": f"SP-{label}-01",
                "clause_no": "5.1",
                "category": "技术分",
                "item": f"{label}-核心架构方案",
                "score": score,
                "full_score_criteria": f"{label}技术架构完整且覆盖全部业务场景",
                "evidence_or_focus": "架构图与高可用设计",
                "suggested_section": "技术方案设计",
            }
        ],
        "commercial_contract": [],
        "submission_format": [],
        "risk_clarification": [
            {
                "id": f"RK-{label}-01",
                "clause_no": "6.1",
                "category": "compliance",
                "clause_content": f"{label}特定排他性条款风险",
                "severity": "high",
                "analysis": f"{label}存在潜在排他风险",
                "action_suggestion": "建议在答疑期提出澄清",
            }
        ],
    }
    scoring_matrix = {
        "rows": [
            {
                "seq": 1,
                "clause_no": "5.1",
                "category": "技术分",
                "item": f"{label}-核心架构方案",
                "score": score,
                "max_score": score,
                "criteria": f"{label}技术架构完整且覆盖全部业务场景",
                "response_section": "技术方案设计",
                "evidence_or_focus": "架构图与高可用设计",
                "status": "pending",
            }
        ],
        "total_score": score,
        "category_scores": {"技术分": score},
        "row_count": 1,
        "source": "mock",
    }
    return dims, key_points, scoring_matrix


def _make_tender_bytes(label: str, score: int = 40) -> bytes:
    text = (
        f"第一章 招标公告\n"
        f"项目名称：{label}智慧平台建设项目\n"
        f"预算金额：500万元\n\n"
        f"第二章 技术需求\n"
        f"★3.1 {label}系统并发响应时间不超过200ms。\n\n"
        f"第三章 评标办法与评分标准\n"
        f"5.1 技术分：{label}-核心架构方案（{score}分），方案完整覆盖全部业务场景得满分。\n"
    )
    return text.encode("utf-8")


class AuditA7TenderVersionTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self._orig_env = os.environ.copy()
        self._tmp_dir = tempfile.TemporaryDirectory()
        root = Path(self._tmp_dir.name)

        os.environ["BMP_DEBUG"] = "false"
        os.environ["BMP_DB_TYPE"] = "sqlite"
        os.environ["BMP_DATA_DIR"] = str(root)
        os.environ["BMP_SQLITE_PATH"] = str(root / "test_a7.db")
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
        self.mock_gateway = _MockGateway()
        self._patches = [
            patch.object(interpret_router, "get_agent_llm", side_effect=self._fake_get_agent_llm),
            patch.object(interpret_router, "get_llm_gateway", return_value=self.mock_gateway),
            patch.object(generate_router, "get_llm_gateway", return_value=self.mock_gateway),
        ]
        for p in self._patches:
            p.start()

    async def asyncTearDown(self) -> None:
        # 确保清理所有可能残留的后台任务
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
        return self.mock_gateway

    async def _create_project(self, name: str = "A7测试项目") -> str:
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

    async def _wait_interpret_task(self, task_id: str, timeout_steps: int = 200) -> dict:
        for _ in range(timeout_steps):
            resp = await self.client.get(f"/api/interpret/task/{task_id}")
            self.assertEqual(resp.status_code, 200, resp.text)
            payload = resp.json()
            if payload["status"] not in ("pending", "running"):
                return payload
            await asyncio.sleep(0.02)
        self.fail(f"后台任务未在预期时间内结束: {task_id}")

    async def _parse_and_interpret(self, project_id: str, label: str, score: float, budget: str) -> dict:
        r_parse = await self.client.post(f"/api/interpret/parse/{project_id}")
        self.assertEqual(r_parse.status_code, 200, r_parse.text)
        parse_task = await self._wait_interpret_task(r_parse.json()["task_id"])
        self.assertEqual(parse_task["status"], "completed", parse_task)
        self.assertTrue(parse_task["result"]["success"], parse_task)

        dims, key_points, scoring_matrix = _make_fake_interpret_outputs(label, score, budget)

        async def _fake_dims(_self, _ctx):
            return SkillResult(
                success=True,
                data={"dimensions": dims, "scoring_matrix": scoring_matrix},
            )

        async def _fake_kp(_self, _ctx):
            return SkillResult(success=True, data=key_points)

        with (
            patch.object(TenderInterpretSkill, "execute", _fake_dims),
            patch.object(KeyPointsExtractSkill, "execute", _fake_kp),
        ):
            r_interp = await self.client.post(f"/api/interpret/interpret/{project_id}")
            self.assertEqual(r_interp.status_code, 200, r_interp.text)
            interp_task = await self._wait_interpret_task(r_interp.json()["task_id"])
            self.assertEqual(interp_task["status"], "completed", interp_task)
            self.assertTrue(interp_task["result"]["success"], interp_task)
            return interp_task["result"]

    async def _get_doc_file_path(self, doc_id: str) -> Path:
        async with async_session()() as db:
            doc = (await db.execute(select(Document).where(Document.id == doc_id))).scalar_one()
            return Path(doc.file_path)

    async def _load_analysis_row(self, project_id: str) -> Analysis | None:
        async with async_session()() as db:
            return (
                await db.execute(select(Analysis).where(Analysis.project_id == project_id))
            ).scalar_one_or_none()

    async def _read_generation_context(self, project_id: str) -> tuple[dict, dict]:
        async with async_session()() as db:
            project = (await db.execute(select(Project).where(Project.id == project_id))).scalar_one()
            analysis = (
                await db.execute(select(Analysis).where(Analysis.project_id == project_id))
            ).scalar_one_or_none()
            hints = generate_router._build_chapter_hints(analysis, "技术方案设计")
            bundle = await generate_router._build_chapter_tender_context_bundle(
                db,
                project,
                "技术方案设计",
            )
            return hints, bundle

    async def test_scene1_delete_sole_tender_invalidates_analysis_and_archives_history(self) -> None:
        """场景 1：删除唯一招标附件 -> interpret/analysis、score-coverage 与生成上下文均无法读到旧矩阵，仅历史接口可查。"""
        project_id = await self._create_project("场景1-删除唯一招标文件")
        up = await self._upload_tender(project_id, "唯一招标文件.txt", _make_tender_bytes("OLD_V1", 40))
        doc_id = up["uploaded"][0]["document_id"]
        v1 = up["tender_version"]
        old_disk_path = await self._get_doc_file_path(doc_id)
        self.assertTrue(old_disk_path.is_file())

        await self._parse_and_interpret(project_id, "OLD_V1", 40.0, "500万元")

        # 保存一份含 coverage 缓存的大纲，验证删除附件后旧 coverage 一并清理
        r_save_outline = await self.client.put(
            f"/api/generate/{project_id}/outline",
            json={
                "mode": "aligned",
                "nodes": [
                    {"id": "ch-1", "title": "技术方案设计", "level": 1, "children": []},
                ],
            },
        )
        self.assertEqual(r_save_outline.status_code, 200, r_save_outline.text)
        async with async_session()() as db:
            outline_before = (
                await db.execute(select(Outline).where(Outline.project_id == project_id))
            ).scalar_one()
            self.assertIn("coverage", outline_before.tree)

        # 删除前：状态接口、score-coverage、生成上下文均能读到 OLD_V1 矩阵
        r_status_before = await self.client.get(f"/api/interpret/analysis/{project_id}")
        self.assertEqual(r_status_before.status_code, 200, r_status_before.text)
        status_before = r_status_before.json()
        self.assertTrue(status_before["has_documents"])
        self.assertTrue(status_before["has_analysis"])
        self.assertEqual(status_before["tender_version"], v1)
        self.assertEqual(
            status_before["analysis"]["scoring_matrix"]["rows"][0]["item"],
            "OLD_V1-核心架构方案",
        )

        r_cov_before = await self.client.get(f"/api/generate/{project_id}/score-coverage")
        self.assertEqual(r_cov_before.status_code, 200, r_cov_before.text)
        self.assertTrue(r_cov_before.json()["success"])

        hints_before, bundle_before = await self._read_generation_context(project_id)
        self.assertTrue(any("OLD_V1" in h["item"] for h in hints_before["scoring_points"]))
        self.assertIn("OLD_V1-核心架构方案", bundle_before["text"])

        # 删除唯一招标附件
        r_del = await self.client.delete(f"/api/interpret/document/{doc_id}")
        self.assertEqual(r_del.status_code, 200, r_del.text)
        del_data = r_del.json()
        self.assertTrue(del_data["success"])
        self.assertIsNone(del_data["tender_doc_id"])
        self.assertTrue(del_data["analysis_invalidated"])
        self.assertTrue(del_data["archived_history_id"])
        self.assertNotEqual(del_data["tender_version"], v1)
        self.assertFalse(old_disk_path.exists())

        # 1) interpret 状态接口彻底失效
        r_status_after = await self.client.get(f"/api/interpret/analysis/{project_id}")
        self.assertEqual(r_status_after.status_code, 200, r_status_after.text)
        status_after = r_status_after.json()
        self.assertFalse(status_after["has_documents"])
        self.assertFalse(status_after["has_parsed"])
        self.assertFalse(status_after["has_analysis"])
        self.assertIsNone(status_after["analysis"])
        self.assertEqual(status_after["history_count"], 1)

        # 2) DB 层面当前生效 Analysis 已清空，Outline.tree 旧 coverage 已清理
        ana_after = await self._load_analysis_row(project_id)
        self.assertIsNotNone(ana_after)
        self.assertEqual(ana_after.dimensions, {})
        self.assertEqual(ana_after.scoring_matrix, {})
        self.assertEqual(ana_after.risk_flags, {})
        self.assertEqual(ana_after.sections, [])
        async with async_session()() as db:
            outline_after = (
                await db.execute(select(Outline).where(Outline.project_id == project_id))
            ).scalar_one()
            self.assertNotIn("coverage", outline_after.tree or {})

        # 3) score-coverage（GET/POST）与生成分析上下文均无法再读到旧评分矩阵
        r_cov_get = await self.client.get(f"/api/generate/{project_id}/score-coverage")
        self.assertEqual(r_cov_get.status_code, 400, r_cov_get.text)
        r_cov_post = await self.client.post(
            f"/api/generate/{project_id}/score-coverage",
            json={"nodes": [{"id": "ch-1", "title": "技术方案设计", "level": 1, "children": []}]},
        )
        self.assertEqual(r_cov_post.status_code, 400, r_cov_post.text)

        hints_after, bundle_after = await self._read_generation_context(project_id)
        self.assertEqual(hints_after["scoring_points"], [])
        self.assertEqual(hints_after["mandatory_params"], [])
        self.assertEqual(bundle_after["score_items"], [])
        self.assertNotIn("OLD_V1", bundle_after["text"])

        # 4) 导出接口也拒绝导出已失效解读
        r_exp = await self.client.post(f"/api/interpret/export/{project_id}")
        self.assertEqual(r_exp.status_code, 400, r_exp.text)

        # 5) 历史接口仍可只读查阅归档的旧评分矩阵与附件快照
        r_hist = await self.client.get(f"/api/interpret/history/{project_id}")
        self.assertEqual(r_hist.status_code, 200, r_hist.text)
        hist = r_hist.json()
        self.assertEqual(hist["total"], 1)
        entry = hist["history"][0]
        self.assertEqual(entry["id"], del_data["archived_history_id"])
        self.assertEqual(entry["tender_version"], v1)
        self.assertEqual(entry["reason"], "deleted")
        self.assertEqual(entry["document_names"], ["唯一招标文件.txt"])
        self.assertEqual(
            entry["analysis"]["scoring_matrix"]["rows"][0]["item"],
            "OLD_V1-核心架构方案",
        )

    async def test_scene2_replace_same_name_tender_invalidates_until_reinterpreted(self) -> None:
        """场景 2：上传同名招标附件替换 -> 旧矩阵立即失效，仅历史可查；重新解析解读后才产出新版本矩阵。"""
        project_id = await self._create_project("场景2-同名替换招标文件")
        up1 = await self._upload_tender(project_id, "政府采购招标文件.txt", _make_tender_bytes("ALPHA_V1", 30))
        doc_id_1 = up1["uploaded"][0]["document_id"]
        v1 = up1["tender_version"]
        disk_path_1 = await self._get_doc_file_path(doc_id_1)

        await self._parse_and_interpret(project_id, "ALPHA_V1", 30.0, "300万元")
        r_cov1 = await self.client.get(f"/api/generate/{project_id}/score-coverage")
        self.assertEqual(r_cov1.status_code, 200, r_cov1.text)

        # 上传同名附件替换
        up2 = await self._upload_tender(project_id, "政府采购招标文件.txt", _make_tender_bytes("BETA_V2", 55))
        self.assertEqual(up2["replaced_count"], 1)
        self.assertEqual(up2["replaced_document_ids"], [doc_id_1])
        self.assertTrue(up2["analysis_invalidated"])
        self.assertTrue(up2["archived_history_id"])
        doc_id_2 = up2["uploaded"][0]["document_id"]
        v2 = up2["tender_version"]
        self.assertNotEqual(doc_id_2, doc_id_1)
        self.assertNotEqual(v2, v1)
        self.assertFalse(disk_path_1.exists(), "被替换的旧同名物理文件应在事务提交后清理")

        # 文档列表仅剩新附件且处于待解析状态，project.tender_doc_id 同步更新
        r_docs = await self.client.get(f"/api/interpret/documents/{project_id}")
        self.assertEqual(r_docs.status_code, 200, r_docs.text)
        docs = r_docs.json()["documents"]
        self.assertEqual(len(docs), 1)
        self.assertEqual(docs[0]["id"], doc_id_2)
        self.assertFalse(docs[0]["parsed"])

        async with async_session()() as db:
            proj = await load_project_fresh(db, project_id)
            self.assertEqual(str(proj.tender_doc_id), doc_id_2)
            self.assertEqual(proj.config["tender_version"], v2)

        # 替换后、未重新解析解读前：状态接口与 score-coverage、生成上下文均不返回旧矩阵
        r_status_mid = await self.client.get(f"/api/interpret/analysis/{project_id}")
        self.assertEqual(r_status_mid.status_code, 200, r_status_mid.text)
        mid = r_status_mid.json()
        self.assertTrue(mid["has_documents"])
        self.assertFalse(mid["has_parsed"])
        self.assertFalse(mid["has_analysis"])
        self.assertIsNone(mid["analysis"])
        self.assertEqual(mid["tender_version"], v2)

        r_cov_mid = await self.client.get(f"/api/generate/{project_id}/score-coverage")
        self.assertEqual(r_cov_mid.status_code, 400, r_cov_mid.text)
        hints_mid, bundle_mid = await self._read_generation_context(project_id)
        self.assertEqual(hints_mid["scoring_points"], [])
        self.assertNotIn("ALPHA_V1", bundle_mid["text"])

        # 历史接口可查被替换前的 ALPHA_V1 矩阵
        r_hist = await self.client.get(f"/api/interpret/history/{project_id}")
        self.assertEqual(r_hist.status_code, 200, r_hist.text)
        self.assertEqual(r_hist.json()["total"], 1)
        self.assertEqual(r_hist.json()["history"][0]["reason"], "replaced")
        self.assertEqual(r_hist.json()["history"][0]["tender_version"], v1)
        self.assertEqual(
            r_hist.json()["history"][0]["analysis"]["scoring_matrix"]["rows"][0]["item"],
            "ALPHA_V1-核心架构方案",
        )

        # 重新解析并解读新附件后，产出绑定 v2 的新版本评分矩阵
        await self._parse_and_interpret(project_id, "BETA_V2", 55.0, "800万元")
        r_status_v2 = await self.client.get(f"/api/interpret/analysis/{project_id}")
        self.assertEqual(r_status_v2.status_code, 200, r_status_v2.text)
        st_v2 = r_status_v2.json()
        self.assertTrue(st_v2["has_analysis"])
        self.assertEqual(st_v2["tender_version"], v2)
        self.assertEqual(st_v2["analysis"]["tender_version"], v2)
        rows_v2 = st_v2["analysis"]["scoring_matrix"]["rows"]
        self.assertEqual(len(rows_v2), 1)
        self.assertEqual(rows_v2[0]["item"], "BETA_V2-核心架构方案")
        self.assertEqual(rows_v2[0]["score"], 55.0)

        r_cov_v2 = await self.client.get(f"/api/generate/{project_id}/score-coverage")
        self.assertEqual(r_cov_v2.status_code, 200, r_cov_v2.text)
        cov_str = str(r_cov_v2.json())
        self.assertIn("BETA_V2-核心架构方案", cov_str)
        self.assertNotIn("ALPHA_V1", cov_str)

    async def test_scene3a_suspended_async_interpret_cancelled_on_delete(self) -> None:
        """场景 3a：挂起后台全量解读任务，中途删除附件 -> 任务被取消且放行后绝不把旧矩阵写回 Analysis。"""
        project_id = await self._create_project("场景3a-异步解读中途删除")
        up = await self._upload_tender(project_id, "待删招标文件.txt", _make_tender_bytes("STALE_DEL", 45))
        doc_id = up["uploaded"][0]["document_id"]

        r_parse = await self.client.post(f"/api/interpret/parse/{project_id}")
        parse_task = await self._wait_interpret_task(r_parse.json()["task_id"])
        self.assertEqual(parse_task["status"], "completed")

        dims, key_points, scoring_matrix = _make_fake_interpret_outputs("STALE_DEL", 45.0, "450万元")
        started = asyncio.Event()
        release = asyncio.Event()

        async def _slow_dims(_self, _ctx):
            started.set()
            await release.wait()
            return SkillResult(success=True, data={"dimensions": dims, "scoring_matrix": scoring_matrix})

        async def _fake_kp(_self, _ctx):
            return SkillResult(success=True, data=key_points)

        with (
            patch.object(TenderInterpretSkill, "execute", _slow_dims),
            patch.object(KeyPointsExtractSkill, "execute", _fake_kp),
        ):
            r_interp = await self.client.post(f"/api/interpret/interpret/{project_id}")
            self.assertEqual(r_interp.status_code, 200, r_interp.text)
            task_id = r_interp.json()["task_id"]
            await asyncio.wait_for(started.wait(), timeout=5.0)

            # 在解读运行中途删除唯一招标附件
            r_del = await self.client.delete(f"/api/interpret/document/{doc_id}")
            self.assertEqual(r_del.status_code, 200, r_del.text)
            self.assertGreaterEqual(r_del.json()["cancelled_tasks"], 1)

            # 放行挂起事件，等待后台协程收尾
            release.set()
            task_state = await self._wait_interpret_task(task_id)
            self.assertEqual(task_state["status"], "cancelled")

        # 验证当前 Analysis 为空，status 与 score-coverage 均读不到旧矩阵
        ana = await self._load_analysis_row(project_id)
        self.assertTrue(ana is None or ana.scoring_matrix == {})
        self.assertTrue(ana is None or ana.dimensions == {})
        r_status = await self.client.get(f"/api/interpret/analysis/{project_id}")
        self.assertFalse(r_status.json()["has_analysis"])
        self.assertIsNone(r_status.json()["analysis"])
        r_cov = await self.client.get(f"/api/generate/{project_id}/score-coverage")
        self.assertEqual(r_cov.status_code, 400)

    async def test_scene3b_late_uncancelled_tasks_blocked_by_tender_version_guard(self) -> None:
        """场景 3b：模拟晚到的旧解析/解读/评分矩阵/Agent落库任务在中途删除或替换后放行完成，版本锁严禁覆写当前 Analysis。"""
        project_id = await self._create_project("场景3b-晚到任务版本防覆写")
        up1 = await self._upload_tender(project_id, "竞态标书.txt", _make_tender_bytes("RACE_OLD", 60))
        old_doc_id = up1["uploaded"][0]["document_id"]
        old_version = up1["tender_version"]

        # ── 子场景 1：同步 HTTP scoring-matrix 在途挂起 -> 中途同名替换 -> 放行旧任务完成 ──
        r_parse = await self.client.post(f"/api/interpret/parse/{project_id}")
        self.assertEqual((await self._wait_interpret_task(r_parse.json()["task_id"]))["status"], "completed")

        _, _, old_matrix = _make_fake_interpret_outputs("RACE_OLD", 60.0, "600万元")
        sm_started = asyncio.Event()
        sm_release = asyncio.Event()

        async def _slow_scoring_matrix(_self, _ctx):
            sm_started.set()
            await sm_release.wait()
            return SkillResult(success=True, data=old_matrix)

        with patch.object(ScoringMatrixSkill, "execute", _slow_scoring_matrix):
            inflight_req = asyncio.create_task(
                self.client.post(f"/api/interpret/scoring-matrix/{project_id}?async_mode=false")
            )
            await asyncio.wait_for(sm_started.wait(), timeout=5.0)

            # 在旧评分矩阵构建中途上传同名附件替换
            up2 = await self._upload_tender(project_id, "竞态标书.txt", _make_tender_bytes("RACE_NEW", 70))
            new_version = up2["tender_version"]
            new_doc_id = up2["uploaded"][0]["document_id"]
            self.assertNotEqual(new_version, old_version)

            # 放行旧请求完成并尝试落库
            sm_release.set()
            resp_old_sm = await inflight_req
            self.assertEqual(resp_old_sm.status_code, 200, resp_old_sm.text)
            body_old_sm = resp_old_sm.json()
            self.assertFalse(body_old_sm["success"])
            self.assertTrue(body_old_sm["stale"])
            self.assertTrue(body_old_sm["discarded"])
            self.assertEqual(body_old_sm["expected_tender_version"], old_version)
            self.assertEqual(body_old_sm["current_tender_version"], new_version)

        # 验证当前 Analysis 绝未被旧矩阵覆写
        ana = await self._load_analysis_row(project_id)
        self.assertTrue(ana is None or ana.scoring_matrix == {})
        r_cov = await self.client.get(f"/api/generate/{project_id}/score-coverage")
        self.assertEqual(r_cov.status_code, 400)

        # ── 子场景 2：旧 _do_parse 在线程阻塞期间发生删除 -> 线程放行后绝不写回旧 sections/parsed_content ──
        parse_started = threading.Event()
        parse_release = threading.Event()

        class _SlowParser:
            def parse(self, _file_path: str) -> ParsedDocument:
                parse_started.set()
                parse_release.wait(timeout=5.0)
                return ParsedDocument(
                    text="第一章 旧解析正文\n第二章 旧评标标准\n",
                    metadata={"page_count": 3},
                    tables=[],
                )

        with patch("core.doc_engine.get_parser", return_value=_SlowParser()):
            # 直接驱动未设 cancel_event 的 _do_parse，严格验证事务级 tender_version 校验（而非仅依赖 cancel）
            un_cancelled_parse_task = AsyncTask(task_id="late-parse", task_type="tender_parse")
            parse_coro = asyncio.create_task(
                interpret_router._do_parse(
                    un_cancelled_parse_task,
                    project_id,
                    expected_tender_version=new_version,
                    expected_doc_ids=[new_doc_id],
                )
            )
            await asyncio.to_thread(parse_started.wait, 5.0)

            # 线程解析进行到一半时，删除新附件
            r_del2 = await self.client.delete(f"/api/interpret/document/{new_doc_id}")
            self.assertEqual(r_del2.status_code, 200, r_del2.text)

            parse_release.set()
            late_parse_res = await parse_coro
            self.assertFalse(late_parse_res["success"])
            self.assertTrue(late_parse_res.get("stale"))
            self.assertTrue(late_parse_res.get("discarded"))

        ana_after_parse = await self._load_analysis_row(project_id)
        self.assertTrue(ana_after_parse is None or ana_after_parse.sections == [])

        # ── 子场景 3：未取消的晚到 _do_interpret（中途替换附件后放行完成）绝不覆写当前 Analysis ──
        up3 = await self._upload_tender(project_id, "竞态标书.txt", _make_tender_bytes("RACE_V3", 80))
        v3 = up3["tender_version"]
        doc_id_3 = up3["uploaded"][0]["document_id"]
        r_parse3 = await self.client.post(f"/api/interpret/parse/{project_id}")
        self.assertEqual((await self._wait_interpret_task(r_parse3.json()["task_id"]))["status"], "completed")

        dims_v3, kp_v3, mat_v3 = _make_fake_interpret_outputs("RACE_V3", 80.0, "800万元")
        interp_started = asyncio.Event()
        interp_release = asyncio.Event()

        async def _slow_dims_v3(_self, _ctx):
            interp_started.set()
            await interp_release.wait()
            return SkillResult(success=True, data={"dimensions": dims_v3, "scoring_matrix": mat_v3})

        async def _fake_kp_v3(_self, _ctx):
            return SkillResult(success=True, data=kp_v3)

        with (
            patch.object(TenderInterpretSkill, "execute", _slow_dims_v3),
            patch.object(KeyPointsExtractSkill, "execute", _fake_kp_v3),
        ):
            late_interp_task = AsyncTask(task_id="late-interp", task_type="tender_interpret")
            interp_coro = asyncio.create_task(
                interpret_router._do_interpret(
                    late_interp_task,
                    project_id,
                    replace=False,
                    expected_tender_version=v3,
                    expected_doc_ids=[doc_id_3],
                )
            )
            await asyncio.wait_for(interp_started.wait(), timeout=5.0)

            # 中途再次上传同名附件替换 -> 推进到 v4
            up4 = await self._upload_tender(project_id, "竞态标书.txt", _make_tender_bytes("RACE_V4", 90))
            v4 = up4["tender_version"]
            doc_id_4 = up4["uploaded"][0]["document_id"]
            self.assertNotEqual(v4, v3)

            # 放行旧 _do_interpret，让其尝试落库
            interp_release.set()
            late_interp_res = await interp_coro
            self.assertFalse(late_interp_res["success"])
            self.assertTrue(late_interp_res.get("stale"))
            self.assertTrue(late_interp_res.get("discarded"))
            self.assertEqual(late_interp_res["expected_tender_version"], v3)
            self.assertEqual(late_interp_res["current_tender_version"], v4)

        ana_after_interp = await self._load_analysis_row(project_id)
        self.assertTrue(ana_after_interp is None or ana_after_interp.scoring_matrix == {})
        self.assertTrue(ana_after_interp is None or ana_after_interp.dimensions == {})
        r_status_v4 = await self.client.get(f"/api/interpret/analysis/{project_id}")
        self.assertFalse(r_status_v4.json()["has_analysis"])
        self.assertIsNone(r_status_v4.json()["analysis"])

        # ── 子场景 4：agent_bootstrap._persist_scoring_matrix 与包装后的 scoring_matrix_build 工具也受版本校验保护 ──
        async with async_session()() as agent_db:
            stale_ctx = AgentContext(
                agent_id="a1",
                agent_name="tender_interpret_agent",
                project_id=project_id,
                db=agent_db,
                llm=self.mock_gateway,
                parameters={"expected_tender_version": v3},
            )
            await agent_bootstrap._persist_scoring_matrix(stale_ctx, {}, mat_v3)
            await agent_db.commit()

        ana_after_agent_stale = await self._load_analysis_row(project_id)
        self.assertTrue(ana_after_agent_stale is None or ana_after_agent_stale.scoring_matrix == {})

        # 模拟 Agent 工具执行中途删除附件（且 Agent 会话持有旧 WAL 读快照）
        tool_started = asyncio.Event()
        tool_release = asyncio.Event()

        async def _slow_agent_sm(_self, _ctx):
            tool_started.set()
            await tool_release.wait()
            return SkillResult(success=True, data=mat_v3)

        registry = ToolRegistry()
        agent_bootstrap.register_all_skill_tools(registry)
        sm_tool = registry.get_global("scoring_matrix_build")
        self.assertIsNotNone(sm_tool)

        with patch.object(ScoringMatrixSkill, "execute", _slow_agent_sm):
            async with async_session()() as tool_db:
                tool_ctx = AgentContext(
                    agent_id="a2",
                    agent_name="tender_interpret_agent",
                    project_id=project_id,
                    db=tool_db,
                    llm=self.mock_gateway,
                )
                sm_tool.ctx_provider(tool_ctx)
                tool_call = asyncio.create_task(sm_tool.handler(scoring_data="评分细则"))
                await asyncio.wait_for(tool_started.wait(), timeout=5.0)

                # 中途在另一个 HTTP 会话中删除 v4 附件
                r_del4 = await self.client.delete(f"/api/interpret/document/{doc_id_4}")
                self.assertEqual(r_del4.status_code, 200, r_del4.text)

                tool_release.set()
                await tool_call
                await tool_db.commit()

        ana_final = await self._load_analysis_row(project_id)
        self.assertTrue(ana_final is None or ana_final.scoring_matrix == {})
        r_cov_final = await self.client.get(f"/api/generate/{project_id}/score-coverage")
        self.assertEqual(r_cov_final.status_code, 400)

    async def test_status_endpoint_rejects_mismatched_version_and_non_tender_delete_preserves_analysis(self) -> None:
        """额外边界校验：状态接口拒绝返回版本不匹配的 Analysis；删除非招标(bid)文档不影响当前招标分析。"""
        project_id = await self._create_project("边界校验项目")
        up = await self._upload_tender(project_id, "正式招标书.txt", _make_tender_bytes("VALID_V1", 50))
        v1 = up["tender_version"]
        await self._parse_and_interpret(project_id, "VALID_V1", 50.0, "500万元")

        # 插入一份 type="bid" 文档并删除之，不应破坏当前招标 Analysis 与 tender_version
        bid_file = Path(self._tmp_dir.name) / "bid_draft.txt"
        bid_file.write_text("投标书正文", encoding="utf-8")
        async with async_session()() as db:
            bid_doc = Document(
                project_id=project_id,
                type=DocumentType.BID.value,
                file_path=str(bid_file),
                original_name="投标定稿.txt",
                file_size=15,
            )
            db.add(bid_doc)
            await db.commit()
            bid_doc_id = str(bid_doc.id)

        r_del_bid = await self.client.delete(f"/api/interpret/document/{bid_doc_id}")
        self.assertEqual(r_del_bid.status_code, 200, r_del_bid.text)

        r_status_ok = await self.client.get(f"/api/interpret/analysis/{project_id}")
        self.assertEqual(r_status_ok.status_code, 200, r_status_ok.text)
        self.assertTrue(r_status_ok.json()["has_analysis"])
        self.assertEqual(r_status_ok.json()["tender_version"], v1)
        self.assertEqual(
            r_status_ok.json()["analysis"]["scoring_matrix"]["rows"][0]["item"],
            "VALID_V1-核心架构方案",
        )

        # 模拟 DB 中残留一个 _tender_version 不一致的脏 Analysis，状态接口绝不将其作为当前结果返回
        async with async_session()() as db:
            ana = (await db.execute(select(Analysis).where(Analysis.project_id == project_id))).scalar_one()
            self.assertEqual(get_analysis_tender_version(ana), v1)
            tampered_dims = dict(ana.dimensions)
            tampered_dims[TENDER_VERSION_KEY] = "v0:stale_mismatch"
            ana.dimensions = tampered_dims
            await db.commit()

        r_status_mismatch = await self.client.get(f"/api/interpret/analysis/{project_id}")
        self.assertEqual(r_status_mismatch.status_code, 200, r_status_mismatch.text)
        self.assertTrue(r_status_mismatch.json()["has_documents"])
        self.assertFalse(r_status_mismatch.json()["has_analysis"])
        self.assertIsNone(r_status_mismatch.json()["analysis"])

        r_export_mismatch = await self.client.post(f"/api/interpret/export/{project_id}")
        self.assertEqual(r_export_mismatch.status_code, 400, r_export_mismatch.text)

    async def test_additional_attachment_and_async_scoring_matrix_and_key_points_races(self) -> None:
        """补充校验：新增第二份招标附件同样推进版本并失效旧矩阵；异步 scoring-matrix 与同步 key-points 中途换档均防晚到覆写。"""
        project_id = await self._create_project("补充竞态与增补校验")
        up1 = await self._upload_tender(project_id, "招标主文件.txt", _make_tender_bytes("MAIN_V1", 40))
        v1 = up1["tender_version"]
        await self._parse_and_interpret(project_id, "MAIN_V1", 40.0, "400万元")

        # 新增第二份不同名招标附件 -> 推进 tender_version、归档旧矩阵并清空当前 Analysis
        up2 = await self._upload_tender(project_id, "补充答疑文件.txt", _make_tender_bytes("SUPP_V2", 50))
        v2 = up2["tender_version"]
        self.assertEqual(up2["replaced_count"], 0)
        self.assertTrue(up2["analysis_invalidated"])
        self.assertTrue(up2["archived_history_id"])
        self.assertNotEqual(v2, v1)

        r_docs = await self.client.get(f"/api/interpret/documents/{project_id}")
        self.assertEqual(len(r_docs.json()["documents"]), 2)
        r_status = await self.client.get(f"/api/interpret/analysis/{project_id}")
        self.assertFalse(r_status.json()["has_analysis"])
        self.assertIsNone(r_status.json()["analysis"])
        r_cov = await self.client.get(f"/api/generate/{project_id}/score-coverage")
        self.assertEqual(r_cov.status_code, 400)

        r_hist = await self.client.get(f"/api/interpret/history/{project_id}")
        self.assertEqual(r_hist.json()["total"], 1)
        self.assertEqual(r_hist.json()["history"][0]["reason"], "uploaded")
        self.assertEqual(r_hist.json()["history"][0]["tender_version"], v1)

        # 解析当前 2 份文档后，启动异步 scoring-matrix 任务挂起，中途替换其中一份文件 -> 任务取消且不写回
        r_parse = await self.client.post(f"/api/interpret/parse/{project_id}")
        self.assertEqual((await self._wait_interpret_task(r_parse.json()["task_id"]))["status"], "completed")

        _, kp_old, mat_old = _make_fake_interpret_outputs("ASYNC_SM_OLD", 66.0, "660万元")
        sm_started = asyncio.Event()
        sm_release = asyncio.Event()

        async def _slow_sm(_self, _ctx):
            sm_started.set()
            await sm_release.wait()
            return SkillResult(success=True, data=mat_old)

        with patch.object(ScoringMatrixSkill, "execute", _slow_sm):
            r_sm = await self.client.post(f"/api/interpret/scoring-matrix/{project_id}?async_mode=true")
            self.assertEqual(r_sm.status_code, 200, r_sm.text)
            sm_task_id = r_sm.json()["task_id"]
            await asyncio.wait_for(sm_started.wait(), timeout=5.0)

            up3 = await self._upload_tender(project_id, "补充答疑文件.txt", _make_tender_bytes("SUPP_V3", 75))
            self.assertEqual(up3["replaced_count"], 1)
            self.assertGreaterEqual(up3["cancelled_tasks"], 1)

            sm_release.set()
            sm_state = await self._wait_interpret_task(sm_task_id)
            self.assertEqual(sm_state["status"], "cancelled")

        ana_after_sm = await self._load_analysis_row(project_id)
        self.assertTrue(ana_after_sm is None or ana_after_sm.scoring_matrix == {})

        # 解析后同步 key-points 挂起，中途同名替换 -> 放行后返回 stale/discarded 且绝不写回旧矩阵
        r_parse2 = await self.client.post(f"/api/interpret/parse/{project_id}")
        self.assertEqual((await self._wait_interpret_task(r_parse2.json()["task_id"]))["status"], "completed")

        kp_started = asyncio.Event()
        kp_release = asyncio.Event()

        async def _slow_kp(_self, _ctx):
            kp_started.set()
            await kp_release.wait()
            return SkillResult(success=True, data=kp_old)

        with patch.object(KeyPointsExtractSkill, "execute", _slow_kp):
            inflight_kp = asyncio.create_task(
                self.client.post(f"/api/interpret/key-points/{project_id}?async_mode=false")
            )
            await asyncio.wait_for(kp_started.wait(), timeout=5.0)

            up4 = await self._upload_tender(project_id, "招标主文件.txt", _make_tender_bytes("MAIN_V4", 85))
            self.assertEqual(up4["replaced_count"], 1)

            kp_release.set()
            kp_resp = await inflight_kp
            self.assertEqual(kp_resp.status_code, 200, kp_resp.text)
            self.assertFalse(kp_resp.json()["success"])
            self.assertTrue(kp_resp.json()["stale"])
            self.assertTrue(kp_resp.json()["discarded"])

        ana_after_kp = await self._load_analysis_row(project_id)
        self.assertTrue(ana_after_kp is None or ana_after_kp.scoring_matrix == {})
        self.assertTrue(ana_after_kp is None or ana_after_kp.dimensions == {})
        r_cov_end = await self.client.get(f"/api/generate/{project_id}/score-coverage")
        self.assertEqual(r_cov_end.status_code, 400)


if __name__ == "__main__":
    unittest.main()
