"""生成源头零“待填写”改造单元测试：
1. index 类小节（评标索引表/资格审查索引表）注入完整《本项目投标文件目录清单》与零“待填写”硬规则；
2. 全类型小节（cover/form/pricing/business/deviation/impl/service）完整注入招标已知元信息（project_info）与公司专属事实反幻觉红线；
3. 中文企业占位词确定性归一化为标准 {{company.*}} / {{legal_rep.*}} / {{authorized_rep.*}}（暗标模式下绝不注入企业占位符，且不误伤采购人/代理机构/项目经理/商业待补项）；
4. generate.py 上下文打包（_build_chapter_tender_context_bundle）及单章/流式/批量端点全链路验证。
"""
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
from sqlalchemy import select

from core.settings import reset_settings
from core.skill_engine.base import SkillContext
from core.task_manager import TaskManager
from services.database import async_session, close_db, init_db
from services.generate.persistence import upsert_outline
from services.generate.skills.content_gen_skill import (
    COMPANY_FACT_ANTI_HALLUCINATION_RULES,
    OUTLINE_MANIFEST_HEADER,
    PROJECT_FACTS_HEADER,
    ContentGenSkill,
    collect_generation_units,
    extract_known_project_facts,
    format_known_project_facts,
    format_outline_directory_manifest,
    normalize_generated_placeholders,
)
from services.main import app
from services.models import Analysis, Chapter, Document, Outline, Project, User
from services.routers import auth as auth_router
from services.routers import generate as generate_router
from services.routers.rbac import seed_rbac_defaults


SAMPLE_OUTLINE_THREE_VOLUMES: dict = {
    "chapters": [
        {
            "id": "v1",
            "title": "资格文件",
            "is_volume": True,
            "format_locked": True,
            "children": [
                {"id": "v1.1", "title": "附件1 资格文件封面"},
                {"id": "v1.2", "title": "附件2 资格审查索引表"},
                {"id": "v1.3", "title": "附件3 营业执照等基本资格证明"},
                {"id": "v1.4", "title": "附件4 法定代表人身份证明"},
                {"id": "v1.5", "title": "附件5 法定代表人授权书"},
                {"id": "v1.6", "title": "附件6 保密承诺书"},
            ],
        },
        {
            "id": "v2",
            "title": "商务技术文件",
            "is_volume": True,
            "format_locked": True,
            "children": [
                {"id": "v2.1", "title": "商务技术文件封面"},
                {"id": "v2.2", "title": "评标索引表"},
                {"id": "v2.3", "title": "投标函"},
                {"id": "v2.4", "title": "商务条款响应偏离表"},
                {"id": "v2.5", "title": "企业资质与同类业绩"},
                {
                    "id": "v2.6",
                    "title": "总体技术与实施方案",
                    "children": [
                        {"id": "v2.6.1", "title": "1.1 系统总体架构"},
                        {"id": "v2.6.2", "title": "1.2 实施进度计划"},
                    ],
                },
                {"id": "v2.7", "title": "售后服务与质保方案"},
            ],
        },
        {
            "id": "v3",
            "title": "价格文件",
            "is_volume": True,
            "format_locked": True,
            "children": [
                {"id": "v3.1", "title": "价格文件封面"},
                {"id": "v3.2", "title": "报价一览表"},
                {"id": "v3.3", "title": "价格构成表"},
            ],
        },
    ]
}

SAMPLE_FULL_PROJECT_INFO: dict[str, str] = {
    "project_name": "某部智慧后勤保障平台建设项目",
    "project_code": "2026-JQ09-F0088",
    "procurement_unit": "某部物资采购中心",
    "agency_name": "中招国际招标代理有限公司",
    "lot_no": "第1包（核心软件平台）",
    "budget_amount": "人民币560万元",
    "delivery_period": "合同签订后60日历天内交付验收",
    "bid_validity": "自提交投标文件截止之日起90日历天",
    "delivery_location": "采购人指定北京市海淀区营区机房",
    "warranty_period": "验收合格之日起3年免费质保",
}


class GenAutofillPureFunctionsTest(unittest.TestCase):
    """纯函数测试：目录清单格式化、招标已知元信息提取、Prompt 组装与中文占位归一化。"""

    def test_index_prompt_injects_full_outline_manifest_and_zero_placeholder_rules(self) -> None:
        manifest = format_outline_directory_manifest(
            SAMPLE_OUTLINE_THREE_VOLUMES,
            current_chapter_title="资格文件",
        )
        self.assertIn(OUTLINE_MANIFEST_HEADER, manifest)
        self.assertIn("资格文件（当前分册）", manifest)
        self.assertIn("附件3 营业执照等基本资格证明", manifest)
        self.assertIn("附件4 法定代表人身份证明", manifest)
        self.assertIn("二、评标索引表", manifest)
        self.assertIn("1.1 系统总体架构", manifest)
        # 已有“附件N”前缀不双重编号
        self.assertNotIn("一、附件1", manifest)

        # 通过 prepare_leaf_context 验证《资格审查索引表》和《评标索引表》
        qual_units = collect_generation_units(SAMPLE_OUTLINE_THREE_VOLUMES["chapters"][0])
        qual_index_unit = next(u for u in qual_units if "资格审查索引表" in u["title"])
        prep_qual = ContentGenSkill.prepare_leaf_context(
            mode="A",
            chapter_title="资格文件",
            unit=qual_index_unit,
            all_unit_titles=[u["title"] for u in qual_units],
            outline_tree=SAMPLE_OUTLINE_THREE_VOLUMES,
            project_info=SAMPLE_FULL_PROJECT_INFO,
        )
        sys_q = prep_qual["messages"][0]["content"]
        usr_q = prep_qual["messages"][1]["content"]

        self.assertIn(OUTLINE_MANIFEST_HEADER, usr_q)
        self.assertIn("附件3 营业执照等基本资格证明", usr_q)
        self.assertIn("附件6 保密承诺书", usr_q)
        self.assertIn("所在章节", sys_q)
        self.assertIn("完全响应", sys_q)
        self.assertIn("【待补：页码】", sys_q)
        self.assertIn("PAGEREF", sys_q)
        self.assertIn("严禁", sys_q)
        self.assertIn("待填写", sys_q)

        # 评标索引表应额外收到评分细则条目参考且包含完整目录清单
        biz_units = collect_generation_units(SAMPLE_OUTLINE_THREE_VOLUMES["chapters"][1])
        eval_index_unit = next(u for u in biz_units if "评标索引表" in u["title"])
        sample_scores = [
            {"id": "SP-001", "item": "同类项目业绩", "score": 15, "full_score_criteria": "每提供1个得5分"},
            {"id": "SP-002", "item": "总体技术架构", "score": 25, "full_score_criteria": "架构先进合理"},
        ]
        prep_eval = ContentGenSkill.prepare_leaf_context(
            mode="A",
            chapter_title="商务技术文件",
            unit=eval_index_unit,
            all_unit_titles=[u["title"] for u in biz_units],
            outline_tree=SAMPLE_OUTLINE_THREE_VOLUMES,
            score_items=sample_scores,
            project_info=SAMPLE_FULL_PROJECT_INFO,
        )
        usr_e = prep_eval["messages"][1]["content"]
        self.assertIn(OUTLINE_MANIFEST_HEADER, usr_e)
        self.assertIn("1.1 系统总体架构", usr_e)
        self.assertIn("SP-001", usr_e)
        self.assertIn("同类项目业绩", usr_e)

        # deviation 与 business 也应注入目录清单，而 cover 不应被整本目录污染
        dev_unit = next(u for u in biz_units if "偏离表" in u["title"])
        prep_dev = ContentGenSkill.prepare_leaf_context(
            mode="A",
            chapter_title="商务技术文件",
            unit=dev_unit,
            all_unit_titles=[u["title"] for u in biz_units],
            outline_tree=SAMPLE_OUTLINE_THREE_VOLUMES,
            project_info=SAMPLE_FULL_PROJECT_INFO,
        )
        self.assertIn(OUTLINE_MANIFEST_HEADER, prep_dev["messages"][1]["content"])

        cover_unit = next(u for u in biz_units if "封面" in u["title"])
        prep_cover = ContentGenSkill.prepare_leaf_context(
            mode="A",
            chapter_title="商务技术文件",
            unit=cover_unit,
            all_unit_titles=[u["title"] for u in biz_units],
            outline_tree=SAMPLE_OUTLINE_THREE_VOLUMES,
            project_info=SAMPLE_FULL_PROJECT_INFO,
        )
        self.assertNotIn(OUTLINE_MANIFEST_HEADER, prep_cover["messages"][1]["content"])
        self.assertIn(PROJECT_FACTS_HEADER, prep_cover["messages"][1]["content"])

    def test_extract_known_project_facts_merges_project_analysis_and_tender_fallback(self) -> None:
        mock_project = SimpleNamespace(
            name="备用项目名称",
            config={"cover": {"lot_no": "第2包"}},
        )
        mock_analysis = {
            "dimensions": {
                "project_info": {
                    "project_name": "某部智慧后勤保障平台建设项目",
                    "project_code": "2026-JQ09-F0088",
                    "lot_no": "null",  # 应被过滤并回退到 project.config
                    "budget_amount": "560万元",
                },
                "buyer_info": {
                    "unit_name": "某部物资采购中心",
                },
                "contract": {
                    "warranty_period": "3年免费质保",
                },
                "opening": {
                    "submission_deadline": "2026-06-15 09:30",
                    "opening_location": "北京市海淀区开标室A",
                },
                "_key_points": {
                    "commercial_contract": [
                        {"topic": "交货期要求", "value": "合同签订后60日历天", "is_redline": True},
                        {"topic": "投标有效期", "value": "90日历天", "is_redline": True},
                        {"topic": "实施地点", "value": "采购人指定营区机房"},
                    ],
                },
            }
        }
        tender_snippet = (
            "第一章 招标公告\n"
            "项目名称：________\n"  # 模板空白不应覆盖真实值
            "招标代理机构：中招国际招标代理有限公司\n"
        )
        facts = extract_known_project_facts(
            project=mock_project,
            analysis=mock_analysis,
            tender_text=tender_snippet,
        )
        self.assertEqual(facts["project_name"], "某部智慧后勤保障平台建设项目")
        self.assertEqual(facts["project_code"], "2026-JQ09-F0088")
        self.assertEqual(facts["procurement_unit"], "某部物资采购中心")
        self.assertEqual(facts["agency_name"], "中招国际招标代理有限公司")
        self.assertEqual(facts["lot_no"], "第2包")
        self.assertEqual(facts["budget_amount"], "560万元")
        self.assertEqual(facts["delivery_period"], "合同签订后60日历天")
        self.assertEqual(facts["bid_validity"], "90日历天")
        self.assertEqual(facts["delivery_location"], "采购人指定营区机房")
        self.assertEqual(facts["warranty_period"], "3年免费质保")
        self.assertEqual(facts["bid_deadline"], "2026-06-15 09:30")

        formatted = format_known_project_facts(facts)
        self.assertIn(PROJECT_FACTS_HEADER, formatted)
        for expected in (
            "某部智慧后勤保障平台建设项目",
            "2026-JQ09-F0088",
            "某部物资采购中心",
            "中招国际招标代理有限公司",
            "第2包",
            "560万元",
            "合同签订后60日历天",
            "90日历天",
            "采购人指定营区机房",
            "3年免费质保",
        ):
            self.assertIn(expected, formatted)

    def test_all_section_types_and_modes_receive_project_info_and_anti_hallucination_rules(self) -> None:
        cases = [
            ("cover", "资格文件封面"),
            ("form", "投标函"),
            ("form", "法定代表人授权委托书"),
            ("pricing", "报价一览表"),
            ("business", "企业资质与同类业绩"),
            ("deviation", "商务条款响应偏离表"),
            ("impl", "项目实施方案与拟派团队"),
            ("service", "售后服务与质保承诺"),
            ("tech", "总体技术方案"),
        ]
        for ctype, title in cases:
            for mode in ("A", "B", "C", "D"):
                msgs = ContentGenSkill.build_messages(
                    mode=mode,
                    title=title,
                    chapter_outline=json.dumps({"title": title}, ensure_ascii=False),
                    kb_context="知识库参考内容：ISO9001证书编号 00124Q30088R0M" if mode == "B" else "",
                    chapter_type=ctype,
                    project_info=SAMPLE_FULL_PROJECT_INFO,
                    is_dark_bid=False,
                )
                sys_txt = msgs[0]["content"]
                usr_txt = msgs[1]["content"]

                # 全类型 × 全模式均注入【本项目招标已知客观信息】与完整核心元信息
                self.assertIn(PROJECT_FACTS_HEADER, usr_txt, f"{ctype}/{mode} 缺少项目已知客观信息头")
                self.assertIn("2026-JQ09-F0088", usr_txt, f"{ctype}/{mode} 缺少项目编号")
                self.assertIn("某部物资采购中心", usr_txt, f"{ctype}/{mode} 缺少采购人")
                self.assertIn("中招国际招标代理有限公司", usr_txt, f"{ctype}/{mode} 缺少招标代理机构")
                self.assertIn("合同签订后60日历天内交付验收", usr_txt, f"{ctype}/{mode} 缺少工期/交货期")
                self.assertIn("90日历天", usr_txt, f"{ctype}/{mode} 缺少投标有效期")
                self.assertIn("3年免费质保", usr_txt, f"{ctype}/{mode} 缺少质保期")

                # 全类型 × 全模式均注入公司专属事实反幻觉红线（不编造假业绩/假人名/假证书号）
                self.assertIn("公司专属事实反幻觉红线", sys_txt, f"{ctype}/{mode} 缺少公司事实反幻觉红线")
                self.assertIn("严禁编造或杜撰", sys_txt, f"{ctype}/{mode} 缺少禁止编造红线")
                self.assertIn("{{company.credit_code}}", sys_txt, f"{ctype}/{mode} 明标缺少企业占位符规范")

        # 验证暗标模式不注入企业占位符规范，但仍保留公司事实反幻觉红线与客观项目信息
        dark_msgs = ContentGenSkill.build_messages(
            mode="A",
            title="总体技术方案",
            chapter_type="tech",
            project_info=SAMPLE_FULL_PROJECT_INFO,
            company_context="企业全称：绝密不能出现的测试公司",
            is_dark_bid=True,
        )
        self.assertIn("公司专属事实反幻觉红线", dark_msgs[0]["content"])
        self.assertIn("技术标暗标", dark_msgs[0]["content"])
        self.assertNotIn("绝密不能出现的测试公司", dark_msgs[1]["content"])
        self.assertIn("2026-JQ09-F0088", dark_msgs[1]["content"])
        self.assertIn(COMPANY_FACT_ANTI_HALLUCINATION_RULES[:20], dark_msgs[0]["content"])

    def test_normalize_generated_placeholders_normal_and_dark_bid_and_safety_guards(self) -> None:
        raw_text = "\n".join([
            "投标人名称：【待填写：投标人名称】",
            "企业全称：【待补：企业全称】",
            "统一社会信用代码：【待填写：统一社会信用代码】",
            "注册资本：【待补：注册资本】",
            "成立日期：【待补：成立日期】",
            "注册地址：【待填写：注册地址】",
            "联系电话：【待填写：联系电话】",
            "电子邮箱：【待补：电子邮箱】",
            "开户银行：【待补：开户银行】",
            "银行账号：【待补：银行账号】",
            "法定代表人：【待补：法定代表人】",
            "法定代表人身份证号：【待补：法人身份证号】",
            "授权代表：【待补：授权代表】",
            "授权代表身份证号：[待填写：授权代表身份证号]",
            "投标人名称（盖章）：待填写",
            "开户银行：待补",
            "| 统一社会信用代码 | 待填写 | 基本户银行账号 | 【待补】 |",
            "| 1 | 营业执照副本 | 完全响应 | 附件3 营业执照 | 【待填写：页码】 |",
            # 以下非投标人字段及商业/缺失公司事实绝不能被误替！
            "采购人名称：待填写",
            "采购人联系电话：【待填写：联系电话】",
            "招标代理机构开户行：【待补：开户银行】",
            "保证金收款银行账号：【待补：银行账号】",
            "拟派项目经理：【待补：拟派项目经理姓名】，电话：【待补：项目经理联系电话】",
            "投标总报价：【待补：含税总报价】",
            "同类业绩1：【待补：近三年同类项目业绩1-项目名称】",
            "法定代表人（签字）：【待补：法定代表人签字】",
            "投标人（公章）：【待补：加盖公章】",
        ])

        normalized = normalize_generated_placeholders(raw_text, is_dark_bid=False)

        # 所有投标人标准字段均归一化为标准双大括号占位符
        self.assertIn("投标人名称：{{company.name}}", normalized)
        self.assertIn("企业全称：{{company.name}}", normalized)
        self.assertIn("统一社会信用代码：{{company.credit_code}}", normalized)
        self.assertIn("注册资本：{{company.registered_capital}}", normalized)
        self.assertIn("成立日期：{{company.established_date}}", normalized)
        self.assertIn("注册地址：{{company.address}}", normalized)
        self.assertIn("联系电话：{{company.phone}}", normalized)
        self.assertIn("电子邮箱：{{company.email}}", normalized)
        self.assertIn("开户银行：{{company.bank_name}}", normalized)
        self.assertIn("银行账号：{{company.bank_account}}", normalized)
        self.assertIn("法定代表人：{{legal_rep.name}}", normalized)
        self.assertIn("法定代表人身份证号：{{legal_rep.id_no}}", normalized)
        self.assertIn("授权代表：{{authorized_rep.name}}", normalized)
        self.assertIn("授权代表身份证号：{{authorized_rep.id_no}}", normalized)
        self.assertIn("投标人名称（盖章）：{{company.name}}", normalized)
        self.assertIn("开户银行：{{company.bank_name}}", normalized)
        self.assertIn("| 统一社会信用代码 | {{company.credit_code}} | 基本户银行账号 | {{company.bank_account}} |", normalized)
        self.assertIn("| 【待补：页码】 |", normalized)

        # 外部主体（采购人/代理机构/保证金收款/项目经理）与商业决策/缺失业绩/签章必须原样保留
        self.assertIn("采购人名称：待填写", normalized)
        self.assertIn("采购人联系电话：【待填写：联系电话】", normalized)
        self.assertIn("招标代理机构开户行：【待补：开户银行】", normalized)
        self.assertIn("保证金收款银行账号：【待补：银行账号】", normalized)
        self.assertIn("【待补：拟派项目经理姓名】", normalized)
        self.assertIn("【待补：项目经理联系电话】", normalized)
        self.assertIn("【待补：含税总报价】", normalized)
        self.assertIn("【待补：近三年同类项目业绩1-项目名称】", normalized)
        self.assertIn("【待补：法定代表人签字】", normalized)
        self.assertIn("【待补：加盖公章】", normalized)

        # 暗标模式下绝不注入任何 {{company.*}} / {{legal_rep.*}} / {{authorized_rep.*}} 占位符
        dark_out = normalize_generated_placeholders(raw_text, is_dark_bid=True)
        self.assertNotIn("{{company.", dark_out)
        self.assertNotIn("{{legal_rep.", dark_out)
        self.assertNotIn("{{authorized_rep.", dark_out)
        self.assertIn("【待填写：统一社会信用代码】", dark_out)
        # 页码锚点不涉及企业身份，暗标模式仍安全归一化为【待补：页码】
        self.assertIn("| 【待补：页码】 |", dark_out)


class GenAutofillRouterIntegrationTest(unittest.IsolatedAsyncioTestCase):
    """generate.py 上下文打包与单章/流式/批量端点全链路集成测试。"""

    async def asyncSetUp(self) -> None:
        self._orig_env = os.environ.copy()
        self._tmp_dir = tempfile.TemporaryDirectory()
        root = Path(self._tmp_dir.name)

        os.environ["BMP_DEBUG"] = "false"
        os.environ["BMP_DB_TYPE"] = "sqlite"
        os.environ["BMP_DATA_DIR"] = str(root)
        os.environ["BMP_SQLITE_PATH"] = str(root / "test_gen_autofill.db")
        os.environ["BMP_AUTH_ENABLED"] = "false"
        os.environ["BMP_DISABLE_NEWS_SCHEDULER"] = "1"

        await close_db()
        reset_settings()
        auth_router.reset_login_rate_limits()
        await init_db()
        async with async_session()() as db:
            await seed_rbac_defaults(db)

        self.client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        )

    async def asyncTearDown(self) -> None:
        await self.client.aclose()
        await close_db()
        os.environ.clear()
        os.environ.update(self._orig_env)
        reset_settings()
        auth_router.reset_login_rate_limits()
        self._tmp_dir.cleanup()

    async def _seed_project_with_analysis(
        self,
        *,
        export_template: str = "通用标准标书",
    ) -> tuple[str, list[Chapter]]:
        async with async_session()() as db:
            user = (await db.execute(select(User).limit(1))).scalar_one()
            proj = Project(
                name="某部智慧后勤保障平台建设项目",
                user_id=user.id,
                config={"export_template": export_template},
            )
            db.add(proj)
            await db.flush()

            tender_text = "\n".join([
                "第一章 招标公告",
                "项目名称：某部智慧后勤保障平台建设项目",
                "项目编号：2026-JQ09-F0088",
                "采购人：某部物资采购中心",
                "招标代理机构：中招国际招标代理有限公司",
                "标段/包号：第1包（核心软件平台）",
                "最高限价：人民币560万元",
                "交货期：合同签订后60日历天内交付验收",
                "投标有效期：自提交投标文件截止之日起90日历天",
                "实施地点：采购人指定北京市海淀区营区机房",
                "质保期：验收合格之日起3年免费质保",
            ])
            doc = Document(
                project_id=proj.id,
                original_name="招标文件.docx",
                file_path=str(Path(self._tmp_dir.name) / "招标文件.docx"),
                parsed_content=tender_text,
            )
            db.add(doc)
            await db.flush()
            proj.tender_doc_id = doc.id

            analysis = Analysis(
                project_id=proj.id,
                dimensions={
                    "project_info": {
                        "project_name": "某部智慧后勤保障平台建设项目",
                        "project_code": "2026-JQ09-F0088",
                        "lot_no": "第1包（核心软件平台）",
                        "procurement_unit": "某部物资采购中心",
                        "budget_amount": "人民币560万元",
                    },
                    "buyer_info": {"unit_name": "某部物资采购中心"},
                    "contract": {"warranty_period": "验收合格之日起3年免费质保"},
                    "_key_points": {
                        "commercial_contract": [
                            {"topic": "交货期", "value": "合同签订后60日历天内交付验收", "is_redline": True},
                            {"topic": "投标有效期", "value": "自提交投标文件截止之日起90日历天", "is_redline": True},
                            {"topic": "交货/实施地点", "value": "采购人指定北京市海淀区营区机房"},
                        ],
                        "scoring_points": [
                            {"id": "SP-001", "category": "商务", "item": "同类项目业绩", "score": 15, "full_score_criteria": "每提供1个得5分"},
                            {"id": "SP-002", "category": "技术", "item": "总体架构设计", "score": 30, "full_score_criteria": "架构完整先进"},
                        ],
                    },
                },
            )
            db.add(analysis)
            await upsert_outline(db, proj.id, SAMPLE_OUTLINE_THREE_VOLUMES, mode="aligned")
            await db.commit()

            chs = (
                await db.execute(
                    select(Chapter)
                    .where(Chapter.project_id == proj.id)
                    .order_by(Chapter.sort_order)
                )
            ).scalars().all()
            return str(proj.id), list(chs)

    async def test_context_bundle_extracts_full_project_facts_and_outline_manifest(self) -> None:
        pid, chs = await self._seed_project_with_analysis()
        async with async_session()() as db:
            proj = (await db.execute(select(Project).where(Project.id == pid))).scalar_one()
            outline = (await db.execute(select(Outline).where(Outline.project_id == pid))).scalar_one()

            # 测试顶级评标索引表节点打包
            bundle_idx = await generate_router._build_chapter_tender_context_bundle(
                db,
                proj,
                "评标索引表",
                json.dumps({"title": "评标索引表", "chapter_type": "index"}, ensure_ascii=False),
                outline=outline,
            )
            self.assertEqual(bundle_idx["chapter_type"], "index")
            self.assertIn(PROJECT_FACTS_HEADER, bundle_idx["text"])
            self.assertIn(OUTLINE_MANIFEST_HEADER, bundle_idx["text"])
            self.assertIn("附件3 营业执照等基本资格证明", bundle_idx["outline_manifest"])
            self.assertEqual(bundle_idx["project_info"]["project_code"], "2026-JQ09-F0088")
            self.assertEqual(bundle_idx["project_info"]["procurement_unit"], "某部物资采购中心")
            self.assertEqual(bundle_idx["project_info"]["agency_name"], "中招国际招标代理有限公司")
            self.assertEqual(bundle_idx["project_info"]["delivery_period"], "合同签订后60日历天内交付验收")
            self.assertEqual(bundle_idx["project_info"]["bid_validity"], "自提交投标文件截止之日起90日历天")
            self.assertEqual(bundle_idx["project_info"]["delivery_location"], "采购人指定北京市海淀区营区机房")
            self.assertEqual(bundle_idx["project_info"]["warranty_period"], "验收合格之日起3年免费质保")
            # 评标索引表应包含评分细则条目
            self.assertGreaterEqual(len(bundle_idx["score_items"]), 2)

    async def test_stream_and_single_endpoints_inject_context_and_normalize_placeholders(self) -> None:
        pid, chs = await self._seed_project_with_analysis()
        qual_ch = chs[0]  # 资格文件（含封面、资格审查索引表、营业执照、法人证明、授权书、保密承诺书）

        captured_messages: list[tuple[str, str]] = []

        class _SpyStreamGateway:
            async def stream_chat(self, *, messages, max_tokens=4096, temperature=None):
                sys_p = messages[0]["content"]
                usr_p = messages[1]["content"]
                captured_messages.append((sys_p, usr_p))
                if '"资格文件 - 附件2 资格审查索引表"' in sys_p:
                    yield (
                        "| 序号 | 资格审查项 | 招标要求 | 我方响应情况 | 所在章节 | 页码 |\n"
                        "| --- | --- | --- | --- | --- | --- |\n"
                        "| 1 | 营业执照副本 | 有效营业执照 | 完全响应 | 附件3 营业执照等基本资格证明 | 【待填写：页码】 |"
                    )
                elif '"资格文件 - 附件4 法定代表人身份证明"' in sys_p:
                    yield (
                        "投标人名称：【待填写：投标人名称】\n"
                        "统一社会信用代码：【待填写：统一社会信用代码】\n"
                        "法定代表人：【待补：法定代表人】，身份证号：【待补：法人身份证号】\n"
                        "开户银行：待填写，银行账号：【待补：银行账号】"
                    )
                else:
                    yield "本节严格响应项目 2026-JQ09-F0088 要求，投标人：【待补：企业全称】。"

        with (
            patch.object(generate_router, "get_agent_llm", return_value=_SpyStreamGateway()),
            patch("services.generate.skills.knowledge_assist_skill.search_all_knowledge", return_value=[]),
        ):
            resp = await self.client.post(
                f"/api/generate/{pid}/content/stream/{qual_ch.id}",
                json={"mode": "A"},
            )
            self.assertEqual(resp.status_code, 200, resp.text)

        # 验证捕获到的《资格审查索引表》Prompt 含完整目录清单，封面与表单小节含完整 project_info
        idx_calls = [(s, u) for s, u in captured_messages if '"资格文件 - 附件2 资格审查索引表"' in s]
        self.assertEqual(len(idx_calls), 1)
        self.assertIn(OUTLINE_MANIFEST_HEADER, idx_calls[0][1])
        self.assertIn("附件3 营业执照等基本资格证明", idx_calls[0][1])
        self.assertIn("评标索引表", idx_calls[0][1])

        form_calls = [(s, u) for s, u in captured_messages if '"资格文件 - 附件4 法定代表人身份证明"' in s]
        self.assertEqual(len(form_calls), 1)
        self.assertIn(PROJECT_FACTS_HEADER, form_calls[0][1])
        self.assertIn("2026-JQ09-F0088", form_calls[0][1])
        self.assertIn("中招国际招标代理有限公司", form_calls[0][1])
        self.assertIn("90日历天", form_calls[0][1])

        # 验证落库正文已完成中文企业占位词与页码锚点确定性归一化
        r_get = await self.client.get(f"/api/generate/{pid}/content/{qual_ch.id}")
        self.assertEqual(r_get.status_code, 200)
        saved = r_get.json()["chapter"]["content"]
        self.assertIn("{{company.name}}", saved)
        self.assertIn("{{company.credit_code}}", saved)
        self.assertIn("{{legal_rep.name}}", saved)
        self.assertIn("{{legal_rep.id_no}}", saved)
        self.assertIn("{{company.bank_name}}", saved)
        self.assertIn("{{company.bank_account}}", saved)
        self.assertIn("【待补：页码】", saved)
        self.assertNotIn("【待填写：统一社会信用代码】", saved)
        self.assertNotIn("【待补：法人身份证号】", saved)

    async def test_dark_bid_generation_never_normalizes_to_company_placeholders(self) -> None:
        pid, chs = await self._seed_project_with_analysis(export_template="技术标暗标")
        biz_ch = chs[1]  # 商务技术文件

        class _DarkSpyLLM:
            async def collect_json(self, *, messages, max_tokens=4096, temperature=None):
                return {
                    "content": "项目编号 2026-JQ09-F0088，错误残留：【待填写：统一社会信用代码】与【待补：企业全称】。"
                }

        with (
            patch.object(generate_router, "get_agent_llm", return_value=_DarkSpyLLM()),
            patch("services.generate.skills.knowledge_assist_skill.search_all_knowledge", return_value=[]),
        ):
            resp = await self.client.post(
                f"/api/generate/{pid}/content/{biz_ch.id}",
                params={"mode": "A"},
            )
            self.assertEqual(resp.status_code, 200, resp.text)
            payload = resp.json()
            self.assertTrue(payload["success"], payload)
            content = payload["data"]["content"]
            # 暗标模式下严禁注入 {{company.*}} 占位符
            self.assertNotIn("{{company.", content)
            self.assertNotIn("{{legal_rep.", content)
            self.assertNotIn("{{authorized_rep.", content)

    async def test_batch_endpoint_normalizes_chinese_company_placeholders(self) -> None:
        pid, chs = await self._seed_project_with_analysis()
        price_ch = chs[2]  # 价格文件

        class _BatchMockGateway:
            async def stream_chat(self, *, messages, max_tokens=4096, temperature=None):
                yield (
                    "项目名称：某部智慧后勤保障平台建设项目（编号：2026-JQ09-F0088）\n"
                    "投标人：【待填写：投标人名称】，统一社会信用代码：【待填写：统一社会信用代码】\n"
                    "投标总报价：【待补：含税总报价】"
                )

        with (
            patch.object(generate_router, "get_agent_llm", return_value=_BatchMockGateway()),
            patch("services.generate.skills.knowledge_assist_skill.search_all_knowledge", return_value=[]),
        ):
            r_batch = await self.client.post(
                f"/api/generate/{pid}/chapters/batch",
                json={"mode": "A", "chapter_ids": [str(price_ch.id)], "force": True},
            )
            self.assertEqual(r_batch.status_code, 200, r_batch.text)
            tid = r_batch.json()["task_id"]
            tm = TaskManager.instance()
            final_task = None
            for _ in range(200):
                t = tm.get_task(tid)
                if t and t.status.value not in ("pending", "running"):
                    final_task = t
                    break
                await asyncio.sleep(0.01)

        self.assertIsNotNone(final_task)
        self.assertEqual(final_task.status.value, "completed", final_task.to_dict())
        r_get = await self.client.get(f"/api/generate/{pid}/content/{price_ch.id}")
        saved = r_get.json()["chapter"]["content"]
        self.assertIn("{{company.name}}", saved)
        self.assertIn("{{company.credit_code}}", saved)
        self.assertIn("【待补：含税总报价】", saved)


if __name__ == "__main__":
    unittest.main()
