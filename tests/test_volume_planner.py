"""分册编排上下文聚合、标书样式模板智能推荐与 AI 多轮分册微调单元测试及 API 集成测试。"""
from __future__ import annotations

import asyncio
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
    extract_outline_chapter_meta,
    extract_tender_volume_requirements,
    parse_and_validate_ai_volume_plan,
    recommend_export_template_from_analysis,
)
from services.llm_factory import reset_llm_gateway
from services.main import app
from services.models import Analysis, Chapter, Outline, Project, User
from services.routers import auth as auth_router
from services.routers.rbac import seed_rbac_defaults


class _FakeVolumePlannerLLM:
    """可控的伪 LLM，记录收到的 messages 并返回预设响应或抛出异常。"""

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
    """不依赖数据库的纯函数单元测试：招标要求抽取、样式模板智能推荐、大纲对齐与 AI 输出严格校验。"""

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

    def test_recommend_export_template_from_analysis_covers_all_bid_types_and_negation(self) -> None:
        # 1. 暗标要求 -> 技术标暗标
        dark_rec = recommend_export_template_from_analysis(
            {
                "opening": {"copies_and_sealing": "技术标实行暗标盲评，正文统一小四宋体、不得出现投标人名称。"},
            },
            project_name="某市政道路建设工程",
        )
        self.assertEqual(dark_rec["recommended_template"], "技术标暗标")
        self.assertTrue(dark_rec["is_dark_bid_required"])
        self.assertTrue(len(dark_rec["explicit_format_notes"]) >= 1)

        # 2. 否定语境（不采用暗标）绝不误判为技术标暗标
        non_dark_rec = recommend_export_template_from_analysis(
            {
                "project_info": {"procurement_unit": "某市财政局"},
                "opening": {"copies_and_sealing": "本项目不采用暗标评审，正本1份副本2份胶装。"},
            },
            project_name="市财政局物业服务政府采购项目",
        )
        self.assertEqual(non_dark_rec["recommended_template"], "政府采购标书")
        self.assertFalse(non_dark_rec["is_dark_bid_required"])

        # 3. 部队采购 -> 部队采购标书
        mil_rec = recommend_export_template_from_analysis(
            {
                "buyer_info": {"unit_name": "中国人民解放军某部保障处"},
                "_format_spec": {"volumes": ["资格文件", "商务技术文件", "价格文件"]},
            },
            project_name="某部营区物资采购",
        )
        self.assertEqual(mil_rec["recommended_template"], "部队采购标书")

        # 4. 工程建设 -> 工程建设标书
        eng_rec = recommend_export_template_from_analysis(
            {
                "technical": {"deliverables": "施工组织设计、工程量清单与竣工验收资料"},
            },
            project_name="科技园二期厂房施工总承包工程",
        )
        self.assertEqual(eng_rec["recommended_template"], "工程建设标书")

        # 5. 信息化软件电子标 -> 信息化现代标书
        it_rec = recommend_export_template_from_analysis(
            {
                "technical": {"procurement_items": "大数据中台与人工智能算力调度软件开发"},
                "opening": {"submission_method": "全流程电子投标"},
            },
            project_name="企业级AI数据中台平台建设",
        )
        self.assertEqual(it_rec["recommended_template"], "信息化现代标书")

        # 6. 模板合规提示
        dark_hint = build_template_volume_hint("技术标暗标")
        self.assertTrue(dark_hint["is_dark_bid"])
        self.assertIn("技术标暗标", dark_hint["hint"])

    async def test_parse_and_validate_ai_volume_plan_dedup_unassigned_and_template_whitelist(self) -> None:
        chapters_meta = [
            {"id": "ch-1", "title": "投标函与资格证明"},
            {"id": "ch-2", "title": "商务偏离表"},
            {"id": "ch-3", "title": "总体技术方案"},
            {"id": "ch-4", "title": "售后服务方案"},
            {"id": "ch-5", "title": "投标报价一览表"},
        ]
        raw = (
            "<think>先分析章节归属与模板匹配</think>\n"
            "```json\n"
            "{\n"
            '  "basis_summary": "按用户要求分为3册",\n'
            '  "recommended_template": "政府采购标书",\n'
            '  "recommended_template_reason": "采购人为市级政务单位，符合GB/T 9704公文版心要求",\n'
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
        self.assertEqual(plan["recommended_template"], "政府采购标书")
        self.assertIn("GB/T 9704", plan["recommended_template_reason"])
        self.assertEqual(len(plan["volume_groups"]), 3)
        self.assertEqual(plan["volume_groups"][0]["chapter_ids"], ["ch-1", "ch-2"])
        self.assertEqual(plan["volume_groups"][1]["chapter_ids"], ["ch-3"])
        self.assertEqual(plan["volume_groups"][2]["chapter_ids"], ["ch-5"])
        self.assertEqual(plan["unassigned_chapter_ids"], ["ch-4"])
        joined_warn = "\n".join(plan["warnings"])
        self.assertIn("商务偏离表", joined_warn)
        self.assertIn("售后服务方案", joined_warn)
        self.assertIn("分为 4 册", joined_warn)

        # 不在可选清单中的虚构模板名必须被过滤为空，避免幻觉污染
        hallucinated = await parse_and_validate_ai_volume_plan(
            json.dumps(
                {
                    "recommended_template": "不存在的超级豪华模板",
                    "recommended_template_reason": "编造理由",
                    "volumes": [{"title": "综合册", "chapter_indices": [1, 2, 3, 4, 5]}],
                },
                ensure_ascii=False,
            ),
            chapters_meta,
        )
        self.assertEqual(hallucinated["recommended_template"], "")
        self.assertEqual(hallucinated["recommended_template_reason"], "")

        with self.assertRaises(ValueError):
            await parse_and_validate_ai_volume_plan(
                '{"volumes": [{"title": "空", "chapter_indices": [999]}]}',
                chapters_meta,
            )


class VolumePlannerApiTest(unittest.IsolatedAsyncioTestCase):
    """端到端 API 测试：上下文/模板推荐读取、AI 初次分册 + 多轮增量微调、错误传播。"""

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

    async def test_get_volume_plan_context_returns_tender_requirements_and_template_recommendation(self) -> None:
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
        # 招标要求暗标评审 -> 即时推荐「技术标暗标」
        self.assertEqual(data["template_recommendation"]["recommended_template"], "技术标暗标")
        self.assertTrue(data["template_recommendation"]["is_dark_bid_required"])
        self.assertTrue(len(data["available_templates"]) >= 6)
        self.assertEqual(len(data["chapters"]), len(chapter_ids))
        self.assertEqual(data["chapters"][3]["chapter_type"], "tech")
        self.assertEqual(data["chapters"][3]["children_titles"], ["系统架构设计", "安全防护体系"])

    async def test_plan_volumes_initial_and_iterative_refinement_with_template_recommendation(self) -> None:
        project_id, chapter_ids = await self._seed_project()

        # 第一轮：全新编排为 4 册 + AI 复核推荐模板
        first_reply = json.dumps(
            {
                "basis_summary": "按您要求的4册拆法并参考招标文件分册条款完成编排",
                "recommended_template": "技术标暗标",
                "recommended_template_reason": "招标第3.7.2条要求技术方案实行暗标评审，技术册建议用技术标暗标模板",
                "volumes": [
                    {"title": "第一册 资格文件", "chapter_indices": [1, 2], "reason": "投标函、授权书与主体资格证明"},
                    {"title": "第二册 商务文件", "chapter_indices": [3], "reason": "商务条款响应与偏离表"},
                    {"title": "第三册 技术方案", "chapter_indices": [4, 5], "reason": "技术架构、实施与售后服务"},
                    {"title": "第四册 报价文件", "chapter_indices": [6], "reason": "开标一览表与分项报价"},
                ],
            },
            ensure_ascii=False,
        )
        fake_llm_1 = _FakeVolumePlannerLLM(first_reply)

        with patch("services.routers.format_doc._get_export_llm", return_value=fake_llm_1):
            resp1 = await self.client.post(
                f"/api/format/plan-volumes/{project_id}",
                json={
                    "user_instruction": "分成4册：第一册资格文件、第二册商务文件、第三册技术方案、第四册报价文件",
                    "target_volume_count": 4,
                    "template": "政府采购标书",
                },
            )

        self.assertEqual(resp1.status_code, 200, resp1.text)
        data1 = resp1.json()
        self.assertEqual(data1["source"], "ai")
        self.assertFalse(data1["is_refinement"])
        self.assertTrue(data1["applied_tender_requirements"])
        self.assertTrue(data1["applied_user_instruction"])
        self.assertEqual(len(data1["volume_groups"]), 4)
        self.assertEqual(data1["template_recommendation"]["recommended_template"], "技术标暗标")
        self.assertEqual(data1["template_recommendation"]["source"], "ai")

        # 第二轮：传入当前分册方案做多轮局部微调（把第5章售后移回商务册，其余保持不变）
        second_reply = json.dumps(
            {
                "basis_summary": "已将第五章项目实施与售后调整至第二册商务文件，其余分册保持不变",
                "recommended_template": "技术标暗标",
                "recommended_template_reason": "技术方案分册仍建议保持技术标暗标模板",
                "volumes": [
                    {"title": "第一册 资格文件", "chapter_indices": [1, 2], "reason": "保持原资格分册不变"},
                    {"title": "第二册 商务文件", "chapter_indices": [3, 5], "reason": "按要求移入项目实施与售后"},
                    {"title": "第三册 技术方案", "chapter_indices": [4], "reason": "仅保留总体技术方案"},
                    {"title": "第四册 报价文件", "chapter_indices": [6], "reason": "保持原报价分册不变"},
                ],
            },
            ensure_ascii=False,
        )
        fake_llm_2 = _FakeVolumePlannerLLM(second_reply)

        with patch("services.routers.format_doc._get_export_llm", return_value=fake_llm_2):
            resp2 = await self.client.post(
                f"/api/format/plan-volumes/{project_id}",
                json={
                    "user_instruction": "把第五章移到商务文件里，其他别动",
                    "current_volume_groups": [
                        {"title": g["title"], "chapter_ids": g["chapter_ids"]}
                        for g in data1["volume_groups"]
                    ],
                },
            )

        self.assertEqual(resp2.status_code, 200, resp2.text)
        data2 = resp2.json()
        self.assertTrue(data2["is_refinement"])
        self.assertEqual(data2["volume_groups"][1]["chapter_ids"], [chapter_ids[2], chapter_ids[4]])
        self.assertEqual(data2["volume_groups"][2]["chapter_ids"], [chapter_ids[3]])

        # 确认第二轮 Prompt 明确进入了增量微调模式并带上当前分册方案
        self.assertEqual(len(fake_llm_2.calls), 1)
        sys_prompt_2 = fake_llm_2.calls[0]["messages"][0]["content"]
        user_prompt_2 = fake_llm_2.calls[0]["messages"][1]["content"]
        self.assertIn("多轮增量微调模式", sys_prompt_2)
        self.assertIn("当前已有分册方案（共 4 册", user_prompt_2)
        self.assertIn("把第五章移到商务文件里，其他别动", user_prompt_2)
        self.assertIn("可选样式模板清单", user_prompt_2)

    async def test_plan_volumes_validation_and_unconfigured_llm_error_propagation(self) -> None:
        project_id, _ = await self._seed_project()
        empty_project_id, _ = await self._seed_project(name="无章节项目", with_chapters=False)

        fake_llm = _FakeVolumePlannerLLM("{}")
        with patch("services.routers.format_doc._get_export_llm", return_value=fake_llm):
            r_too_many = await self.client.post(
                f"/api/format/plan-volumes/{project_id}",
                json={"target_volume_count": 10},
            )
            self.assertEqual(r_too_many.status_code, 400)
            self.assertIn("无法拆分", r_too_many.json()["detail"])

            r_empty = await self.client.post(
                f"/api/format/plan-volumes/{empty_project_id}",
                json={},
            )
            self.assertEqual(r_empty.status_code, 400)
            self.assertIn("暂无顶层章节", r_empty.json()["detail"])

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

    async def test_volume_plan_persistence_auto_save_manual_save_and_clear(self) -> None:
        project_id, chapter_ids = await self._seed_project()

        # 初始无已保存方案
        ctx0 = (await self.client.get(f"/api/format/volume-plan-context/{project_id}")).json()
        self.assertIsNone(ctx0["saved_volume_plan"])

        # AI 生成后自动落库保存
        ai_reply = json.dumps(
            {
                "basis_summary": "按招标三部分要求自动分册",
                "recommended_template": "技术标暗标",
                "recommended_template_reason": "技术标需暗标盲评",
                "volumes": [
                    {"title": "第一册 资格与商务", "chapter_indices": [1, 2, 3], "reason": "主体资质与商务偏离"},
                    {"title": "第二册 技术方案", "chapter_indices": [4, 5], "reason": "核心技术与售后"},
                    {"title": "第三册 报价文件", "chapter_indices": [6], "reason": "开标一览与分项报价"},
                ],
            },
            ensure_ascii=False,
        )
        fake_llm = _FakeVolumePlannerLLM(ai_reply)
        with patch("services.routers.format_doc._get_export_llm", return_value=fake_llm):
            plan_res = await self.client.post(f"/api/format/plan-volumes/{project_id}", json={})
        self.assertEqual(plan_res.status_code, 200, plan_res.text)
        plan_data = plan_res.json()
        self.assertTrue(plan_data["saved"])
        self.assertTrue(bool(plan_data["updated_at"]))

        # 重新查询上下文（模拟刷新页面/下次导出）-> 完整回显已保存方案
        ctx1 = (await self.client.get(f"/api/format/volume-plan-context/{project_id}")).json()
        saved1 = ctx1["saved_volume_plan"]
        self.assertIsNotNone(saved1)
        self.assertEqual(saved1["origin"], "ai")
        self.assertEqual(len(saved1["volume_groups"]), 3)
        self.assertEqual(saved1["volume_groups"][0]["title"], "第一册 资格与商务")
        self.assertEqual(saved1["volume_groups"][0]["chapter_ids"], chapter_ids[:3])
        self.assertEqual(saved1["template_recommendation"]["recommended_template"], "技术标暗标")

        # 人工修改后 PUT 保存 -> 持久化更新
        put_res = await self.client.put(
            f"/api/format/volume-plan/{project_id}",
            json={
                "origin": "custom",
                "volume_groups": [
                    {"title": "商务资格册（人工重命名）", "chapter_ids": chapter_ids[:3]},
                    {"title": "技术与报价合册", "chapter_ids": chapter_ids[3:]},
                ],
                "basis_summary": "已按招标三部分要求自动分册",
            },
        )
        self.assertEqual(put_res.status_code, 200, put_res.text)
        ctx2 = (await self.client.get(f"/api/format/volume-plan-context/{project_id}")).json()
        saved2 = ctx2["saved_volume_plan"]
        self.assertEqual(saved2["origin"], "custom")
        self.assertEqual(len(saved2["volume_groups"]), 2)
        self.assertEqual(saved2["volume_groups"][0]["title"], "商务资格册（人工重命名）")

        # 清空方案 -> 数据库同步清空
        clear_res = await self.client.put(
            f"/api/format/volume-plan/{project_id}",
            json={"origin": "custom", "volume_groups": []},
        )
        self.assertEqual(clear_res.status_code, 200, clear_res.text)
        self.assertIsNone(clear_res.json()["saved_volume_plan"])
        ctx3 = (await self.client.get(f"/api/format/volume-plan-context/{project_id}")).json()
        self.assertIsNone(ctx3["saved_volume_plan"])

    async def test_async_volume_plan_and_async_volume_export_progress_tasks(self) -> None:
        project_id, chapter_ids = await self._seed_project()

        # 1. 异步 AI 智能分册（async_mode=true）+ 轮询任务进度与自动落库
        ai_reply = json.dumps(
            {
                "basis_summary": "异步 AI 分册完成",
                "recommended_template": "政府采购标书",
                "recommended_template_reason": "适配政务项目公文版式",
                "volumes": [
                    {"title": "资格与商务册", "chapter_indices": [1, 2, 3], "reason": "资格商务响应"},
                    {"title": "技术与报价册", "chapter_indices": [4, 5, 6], "reason": "技术实施及报价"},
                ],
            },
            ensure_ascii=False,
        )
        fake_llm = _FakeVolumePlannerLLM(ai_reply)
        with patch("services.routers.format_doc._get_export_llm", return_value=fake_llm):
            submit_plan = await self.client.post(
                f"/api/format/plan-volumes/{project_id}?async_mode=true",
                json={"user_instruction": "分成两册"},
            )
            self.assertEqual(submit_plan.status_code, 200, submit_plan.text)
            plan_task_meta = submit_plan.json()
            self.assertEqual(plan_task_meta["task_type"], "volume_plan")
            plan_task_id = plan_task_meta["task_id"]

            plan_task_data = None
            for _ in range(50):
                t_res = await self.client.get(f"/api/tasks/{plan_task_id}")
                self.assertEqual(t_res.status_code, 200)
                plan_task_data = t_res.json()
                if plan_task_data["status"] in ("completed", "failed", "cancelled"):
                    break
                await asyncio.sleep(0.05)

        self.assertIsNotNone(plan_task_data)
        self.assertEqual(plan_task_data["status"], "completed", plan_task_data)
        self.assertEqual(plan_task_data["progress"], 1.0)
        self.assertEqual(len(plan_task_data["result"]["volume_groups"]), 2)
        self.assertTrue(plan_task_data["result"]["saved"])

        # 确认后台任务完成后自动落库
        ctx_after = (await self.client.get(f"/api/format/volume-plan-context/{project_id}")).json()
        self.assertIsNotNone(ctx_after["saved_volume_plan"])
        self.assertEqual(len(ctx_after["saved_volume_plan"]["volume_groups"]), 2)

        # 2. 异步分册独立导出（async_mode=true）+ 逐册进度追踪与结果完整
        submit_exp = await self.client.post(
            f"/api/format/export-volumes/{project_id}?async_mode=true",
            json={
                "template": "通用标准标书",
                "include_pdf": False,
                "volume_groups": [
                    {"title": "资格与商务册", "chapter_ids": chapter_ids[:3]},
                    {"title": "技术与报价册", "chapter_ids": chapter_ids[3:]},
                ],
            },
        )
        self.assertEqual(submit_exp.status_code, 200, submit_exp.text)
        exp_task_meta = submit_exp.json()
        self.assertEqual(exp_task_meta["task_type"], "volume_export")
        exp_task_id = exp_task_meta["task_id"]

        exp_task_data = None
        for _ in range(100):
            t_res = await self.client.get(f"/api/tasks/{exp_task_id}")
            self.assertEqual(t_res.status_code, 200)
            exp_task_data = t_res.json()
            if exp_task_data["status"] in ("completed", "failed", "cancelled"):
                break
            await asyncio.sleep(0.05)

        self.assertIsNotNone(exp_task_data)
        self.assertEqual(exp_task_data["status"], "completed", exp_task_data)
        self.assertEqual(exp_task_data["progress"], 1.0)
        exp_res = exp_task_data["result"]
        self.assertEqual(len(exp_res["volumes"]), 2)
        self.assertTrue(Path(exp_res["zip_path"]).is_file())


if __name__ == "__main__":
    unittest.main()
