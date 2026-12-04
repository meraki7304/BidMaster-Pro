"""分册编排上下文聚合与 AI 智能分册（招标要求联动 + 自定义几册/拆法）单元测试与 API 集成测试。"""
from __future__ import annotations

import json
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import httpx

from core.exceptions import LLMGatewayError
from core.settings import reset_settings
from services.database import async_session, close_db, init_db
from services.format.volume_planner import (
    build_template_volume_hint,
    compute_recommended_plan,
    extract_outline_chapter_meta,
    extract_tender_volume_requirements,
    parse_and_validate_ai_volume_plan,
)
from services.llm_factory import reset_llm_gateway
from services.main import app
from services.models import Analysis, Chapter, Outline, Project, User
from services.routers import auth as auth_router
from services.routers.rbac import seed_rbac_defaults


class _FakeVolumePlannerLLM:
    """可控的伪 LLM，记录收到的 messages 并按序返回预设响应或抛出异常。"""

    def __init__(self, response: str | Exception) -> None:
        self.response = response
        self.calls: list[dict] = []

    async def chat(
        self,
        messages: list[dict],
        model: str | None = None,
        temperature: float = 0.7,
        stream: bool = False,
        response_format: dict | None = None,
        max_tokens: int | None = None,
    ) -> str:
        self.calls.append(
            {
                "messages": messages,
                "model": model,
                "temperature": temperature,
                "max_tokens": max_tokens,
            }
        )
        if isinstance(self.response, Exception):
            raise self.response
        return self.response


class PureVolumePlannerUnitTest(unittest.IsolatedAsyncioTestCase):
    """不依赖数据库的纯函数单元测试：招标要求抽取、大纲对齐、模板提示与 AI 输出严格校验。"""

    def test_extract_outline_chapter_meta_and_explicit_volumes(self) -> None:
        chapters = [
            SimpleNamespace(id="c1", title="第一部分 资格文件", word_count=1200, status="completed"),
            SimpleNamespace(id="c2", title="第二部分 商务技术文件", word_count=6500, status="completed"),
            SimpleNamespace(id="c3", title="第三部分 价格文件", word_count=800, status="completed"),
        ]
        outline_tree = {
            "chapters": [
                {
                    "id": "n1",
                    "title": "资格文件",
                    "is_volume": True,
                    "format_locked": True,
                    "chapter_type": "business",
                    "children": [{"title": "营业执照"}, {"title": "法定代表人授权书"}],
                },
                {
                    "id": "n2",
                    "title": "商务技术文件",
                    "is_volume": True,
                    "format_locked": True,
                    "chapter_type": "tech",
                    "children": [{"title": "技术方案"}, {"title": "售后服务"}],
                },
                {
                    "id": "n3",
                    "title": "价格文件",
                    "is_volume": True,
                    "format_locked": True,
                    "chapter_type": "pricing",
                    "children": [{"title": "开标一览表"}],
                },
            ]
        }

        meta, has_explicit = extract_outline_chapter_meta(outline_tree, chapters)
        self.assertTrue(has_explicit)
        self.assertEqual(len(meta), 3)
        self.assertEqual(meta[0]["chapter_type"], "business")
        self.assertTrue(meta[0]["is_volume"])
        self.assertEqual(meta[0]["children_titles"], ["营业执照", "法定代表人授权书"])
        self.assertEqual(meta[2]["chapter_type"], "pricing")

    def test_extract_tender_volume_requirements_merges_format_spec_opening_and_keypoints(self) -> None:
        dimensions = {
            "_format_spec": {
                "has_strict_format": True,
                "volumes": ["资格审查文件", "商务技术文件", "报价文件"],
                "required_chapters": ["投标函", "开标一览表", "技术响应方案"],
            },
            "opening": {
                "copies_and_sealing": "正本1份，副本4份，按资格审查文件、商务技术文件、报价文件分别胶装成册。",
                "sealing_requirements": "报价文件须单独密封包装。",
            },
            "_key_points": {
                "submission_format": [
                    {
                        "clause_no": "前附表 3.7.3",
                        "topic": "正副本与分册装订",
                        "requirement": "投标文件须分为三册分别胶装，不得活页装订。",
                    },
                    {
                        "clause_no": "前附表 5.1",
                        "topic": "投标有效期",
                        "requirement": "90日历天。",
                    },
                ]
            },
        }
        req = extract_tender_volume_requirements(dimensions)
        self.assertTrue(req["has_explicit_requirements"])
        self.assertTrue(req["has_strict_format"])
        self.assertEqual(req["detected_volumes"], ["资格审查文件", "商务技术文件", "报价文件"])
        self.assertIn("分别胶装成册", req["copies_and_sealing"])
        self.assertIn("单独密封", req["sealing_requirements"])
        self.assertEqual(len(req["submission_notes"]), 1)
        self.assertEqual(req["submission_notes"][0]["topic"], "正副本与分册装订")
        self.assertIn("资格审查文件", req["summary"])

    def test_template_volume_hints_and_recommendation_priority(self) -> None:
        dark = build_template_volume_hint("技术标暗标")
        self.assertTrue(dark["is_dark_bid"])
        self.assertEqual(dark["recommended_mode"], "two_volumes")
        self.assertIn("技术标暗标", dark["hint"])

        mil = build_template_volume_hint("部队采购标书")
        self.assertFalse(mil["is_dark_bid"])
        self.assertEqual(mil["recommended_mode"], "three_volumes")

        std = build_template_volume_hint("通用标准标书")
        self.assertIsNone(std["recommended_mode"])
        self.assertEqual(std["hint"], "")

        rec = compute_recommended_plan(
            chapters_count=6,
            outline_has_explicit_volumes=False,
            tender_requirements={"has_explicit_requirements": True, "detected_volumes": ["第一册", "第二册"]},
            template_hint=mil,
        )
        self.assertEqual(rec["source"], "tender_format_spec")

    async def test_parse_and_validate_ai_volume_plan_dedup_unassigned_and_think_tags(self) -> None:
        chapters_meta = [
            {"id": "ch-1", "title": "投标函与资格证明"},
            {"id": "ch-2", "title": "商务偏离表"},
            {"id": "ch-3", "title": "总体技术方案"},
            {"id": "ch-4", "title": "售后服务方案"},
            {"id": "ch-5", "title": "投标报价一览表"},
        ]
        raw = (
            "<think>先分析章节归属</think>\n"
            "```json\n"
            "{\n"
            '  "basis_summary": "按用户要求分为3册",\n'
            '  "volumes": [\n'
            '    {"title": "资格与商务册", "chapter_indices": [1, 2, 99], "reason": "主体资质与商务条款"},\n'
            '    {"title": "技术与服务册", "chapter_indices": [2, 3], "reason": "核心技术方案"},\n'
            '    {"title": "空分组测试", "chapter_indices": [88], "reason": "无效编号"},\n'
            '    {"title": "报价册", "chapter_ids": ["ch-5"], "reason": "价格报价表"}\n'
            "  ]\n"
            "}\n"
            "```"
        )
        plan = await parse_and_validate_ai_volume_plan(raw, chapters_meta, target_volume_count=4)
        self.assertEqual(plan["basis_summary"], "按用户要求分为3册")
        self.assertEqual(len(plan["volume_groups"]), 3)
        self.assertEqual(plan["volume_groups"][0]["chapter_ids"], ["ch-1", "ch-2"])
        # ch-2 重复分配被自动去重
        self.assertEqual(plan["volume_groups"][1]["chapter_ids"], ["ch-3"])
        self.assertEqual(plan["volume_groups"][2]["chapter_ids"], ["ch-5"])
        # ch-4 未分配被准确检出
        self.assertEqual(plan["unassigned_chapter_ids"], ["ch-4"])
        joined_warn = "\n".join(plan["warnings"])
        self.assertIn("商务偏离表", joined_warn)
        self.assertIn("售后服务方案", joined_warn)
        self.assertIn("分为 4 册", joined_warn)

        with self.assertRaises(ValueError):
            await parse_and_validate_ai_volume_plan('{"volumes": [{"title": "空", "chapter_indices": [999]}]}', chapters_meta)


class VolumePlannerApiTest(unittest.IsolatedAsyncioTestCase):
    """端到端 API 测试：分册上下文读取、AI 智能分册（招标要求 + 自定义要求）、错误传播与权限隔离。"""

    async def asyncSetUp(self) -> None:
        self._orig_env = os.environ.copy()
        self._tmp_dir = tempfile.TemporaryDirectory()
        self._root = Path(self._tmp_dir.name)

        os.environ["BMP_DEBUG"] = "false"
        os.environ["BMP_DB_TYPE"] = "sqlite"
        os.environ["BMP_DATA_DIR"] = str(self._root)
        os.environ["BMP_SQLITE_PATH"] = str(self._root / "test_vol_planner.db")
        os.environ["BMP_AUTH_ENABLED"] = "false"
        os.environ["BMP_ADMIN_EMAIL"] = "admin@volplanner.test"
        os.environ["BMP_ADMIN_PASSWORD"] = "AdminStrong#2026"
        os.environ["BMP_DISABLE_NEWS_SCHEDULER"] = "1"

        await close_db()
        reset_settings()
        reset_llm_gateway()
        auth_router.reset_login_rate_limits()
        await init_db()
        async with async_session()() as db:
            await seed_rbac_defaults(db)

        transport = httpx.ASGITransport(app=app)
        self.client = httpx.AsyncClient(transport=transport, base_url="http://testserver")

    async def asyncTearDown(self) -> None:
        await self.client.aclose()
        await close_db()
        reset_llm_gateway()
        os.environ.clear()
        os.environ.update(self._orig_env)
        reset_settings()
        self._tmp_dir.cleanup()

    async def _seed_project(
        self,
        *,
        name: str = "政务云平台建设项目",
        with_analysis: bool = True,
        with_chapters: bool = True,
        export_template: str = "通用标准标书",
    ) -> tuple[str, list[str]]:
        async with async_session()() as db:
            user = (await db.execute(User.__table__.select().limit(1))).first()
            if user is None:
                u = User(
                    id="user-planner-1",
                    email="admin@volplanner.test",
                    username="admin",
                    password_hash="x",
                    role="admin",
                )
                db.add(u)
                await db.flush()
                user_id = u.id
            else:
                user_id = user.id

            proj = Project(
                name=name,
                user_id=user_id,
                config={"export_template": export_template},
            )
            db.add(proj)
            await db.flush()

            chapter_ids: list[str] = []
            if with_chapters:
                specs = [
                    ("第一章 投标函及授权书", "form", ["投标函", "法定代表人授权委托书"]),
                    ("第二章 资格审查材料", "business", ["营业执照", "社保与纳税证明"]),
                    ("第三章 商务条款偏离表", "deviation", ["交货期与付款偏离表"]),
                    ("第四章 总体技术方案", "tech", ["系统架构设计", "安全防护体系"]),
                    ("第五章 项目实施与售后", "service", ["实施里程碑", "7×24小时运维"]),
                    ("第六章 投标报价明细", "pricing", ["开标一览表", "分项报价表"]),
                ]
                outline_nodes = []
                for idx, (title, ctype, sub_titles) in enumerate(specs):
                    ch = Chapter(
                        project_id=proj.id,
                        title=title,
                        content=f"# {title}\n完整正文内容。",
                        status="completed",
                        word_count=1500,
                        sort_order=idx,
                    )
                    db.add(ch)
                    await db.flush()
                    chapter_ids.append(str(ch.id))
                    outline_nodes.append(
                        {
                            "id": str(ch.id),
                            "title": title,
                            "chapter_type": ctype,
                            "is_volume": False,
                            "children": [{"title": st} for st in sub_titles],
                        }
                    )
                db.add(Outline(project_id=proj.id, tree={"chapters": outline_nodes}))

            if with_analysis:
                db.add(
                    Analysis(
                        project_id=proj.id,
                        dimensions={
                            "_format_spec": {
                                "has_strict_format": True,
                                "volumes": ["第一册 资格与商务文件", "第二册 技术方案文件", "第三册 报价文件"],
                                "required_chapters": ["投标函", "资格审查材料", "总体技术方案", "开标一览表"],
                            },
                            "opening": {
                                "copies_and_sealing": "正本1份、副本3份，按资格商务、技术方案、报价三册分别胶装成册。",
                                "sealing_requirements": "报价文件单独信封密封。",
                            },
                            "_key_points": {
                                "submission_format": [
                                    {
                                        "clause_no": "3.7.2",
                                        "topic": "正副本与分册装订",
                                        "requirement": "技术方案文件实行暗标评审，须单独装订成册。",
                                    }
                                ]
                            },
                        },
                    )
                )
            await db.commit()
            return str(proj.id), chapter_ids

    async def test_get_volume_plan_context_returns_tender_requirements_and_template_hint(self) -> None:
        project_id, chapter_ids = await self._seed_project()

        resp = await self.client.get(f"/api/format/volume-plan-context/{project_id}?template=技术标暗标")
        self.assertEqual(resp.status_code, 200, resp.text)
        data = resp.json()

        self.assertEqual(data["project_id"], project_id)
        self.assertTrue(data["has_analysis"])
        self.assertFalse(data["outline_has_explicit_volumes"])
        self.assertTrue(data["tender_requirements"]["has_explicit_requirements"])
        self.assertEqual(
            data["tender_requirements"]["detected_volumes"],
            ["第一册 资格与商务文件", "第二册 技术方案文件", "第三册 报价文件"],
        )
        self.assertTrue(data["template_hint"]["is_dark_bid"])
        self.assertEqual(data["recommended_plan"]["source"], "tender_format_spec")
        self.assertEqual(len(data["chapters"]), len(chapter_ids))
        self.assertEqual(data["chapters"][3]["chapter_type"], "tech")
        self.assertEqual(data["chapters"][3]["children_titles"], ["系统架构设计", "安全防护体系"])

    async def test_plan_volumes_with_ai_uses_tender_requirements_and_custom_instruction(self) -> None:
        project_id, chapter_ids = await self._seed_project()

        fake_reply = json.dumps(
            {
                "basis_summary": "按您要求的4册拆法并参考招标文件分册条款完成编排",
                "volumes": [
                    {"title": "第一册 资格文件", "chapter_indices": [1, 2], "reason": "投标函、授权书与主体资格证明"},
                    {"title": "第二册 商务文件", "chapter_indices": [3], "reason": "商务条款响应与偏离表"},
                    {"title": "第三册 技术方案", "chapter_indices": [4, 5], "reason": "技术架构、实施与售后服务"},
                    {"title": "第四册 报价文件", "chapter_indices": [6], "reason": "开标一览表与分项报价"},
                ],
            },
            ensure_ascii=False,
        )
        fake_llm = _FakeVolumePlannerLLM(fake_reply)

        with patch("services.routers.format_doc._get_export_llm", return_value=fake_llm):
            resp = await self.client.post(
                f"/api/format/plan-volumes/{project_id}",
                json={
                    "user_instruction": "分成4册：第一册资格文件、第二册商务文件、第三册技术方案、第四册报价文件",
                    "target_volume_count": 4,
                    "template": "政府采购标书",
                },
            )

        self.assertEqual(resp.status_code, 200, resp.text)
        data = resp.json()
        self.assertEqual(data["source"], "ai")
        self.assertTrue(data["applied_tender_requirements"])
        self.assertTrue(data["applied_user_instruction"])
        self.assertEqual(len(data["volume_groups"]), 4)
        self.assertEqual(data["volume_groups"][0]["title"], "第一册 资格文件")
        self.assertEqual(data["volume_groups"][0]["chapter_ids"], [chapter_ids[0], chapter_ids[1]])
        self.assertEqual(data["volume_groups"][2]["chapter_ids"], [chapter_ids[3], chapter_ids[4]])
        self.assertEqual(data["volume_groups"][3]["chapter_ids"], [chapter_ids[5]])
        self.assertEqual(data["unassigned_chapter_ids"], [])
        self.assertEqual(data["warnings"], [])

        # 确认传给 LLM 的 user prompt 包含招标分册要求、用户指令、目标册数以及章节子节
        self.assertEqual(len(fake_llm.calls), 1)
        user_prompt = fake_llm.calls[0]["messages"][1]["content"]
        self.assertIn("第一册 资格与商务文件", user_prompt)
        self.assertIn("用户指定目标分册数：4 册", user_prompt)
        self.assertIn("分成4册：第一册资格文件", user_prompt)
        self.assertIn("系统架构设计", user_prompt)

    async def test_plan_volumes_validation_and_unconfigured_llm_error_propagation(self) -> None:
        project_id, _ = await self._seed_project()
        empty_project_id, _ = await self._seed_project(name="无章节项目", with_chapters=False)

        fake_llm = _FakeVolumePlannerLLM("{}")
        with patch("services.routers.format_doc._get_export_llm", return_value=fake_llm):
            # 目标册数超过章节数 -> 400
            r_too_many = await self.client.post(
                f"/api/format/plan-volumes/{project_id}",
                json={"target_volume_count": 10},
            )
            self.assertEqual(r_too_many.status_code, 400)
            self.assertIn("无法拆分", r_too_many.json()["detail"])

            # 无章节项目 -> 400
            r_empty = await self.client.post(
                f"/api/format/plan-volumes/{empty_project_id}",
                json={},
            )
            self.assertEqual(r_empty.status_code, 400)
            self.assertIn("暂无顶层章节", r_empty.json()["detail"])

        # 未配置大模型 -> 必须明确返回 400 错误，不能伪造成功
        unconfigured_llm = _FakeVolumePlannerLLM(
            LLMGatewayError("尚未配置 AI 模型 API Key", code="unconfigured", fatal=True, retryable=False)
        )
        with patch("services.routers.format_doc._get_export_llm", return_value=unconfigured_llm):
            r_unconf = await self.client.post(
                f"/api/format/plan-volumes/{project_id}",
                json={"user_instruction": "按招标要求拆分"},
            )
            self.assertEqual(r_unconf.status_code, 400)
            self.assertIn("尚未配置 AI 模型", r_unconf.json()["detail"])


if __name__ == "__main__":
    unittest.main()
