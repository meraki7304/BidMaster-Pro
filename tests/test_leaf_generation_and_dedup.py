"""叶子小节逐节生成、目录边界护栏、附件原表保留与跨章节证照/插图去重单元测试。

兼容 `python -m unittest` 与 `pytest` 双运行方式。
"""
from __future__ import annotations

import asyncio
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx

from core.settings import reset_settings
from core.skill_engine.base import SkillContext
from core.task_manager import TaskManager
from services.database import async_session, close_db, init_db
from services.generate.persistence import upsert_outline
from services.generate.skills.content_gen_skill import (
    ContentGenSkill,
    classify_chapter_type,
    collect_generation_units,
    deduplicate_cert_placeholders_in_text,
    deduplicate_volume_chapters,
    estimate_chapter_target_words,
    extract_tender_attachment_template,
    format_section_heading,
    plan_cert_ownership,
    resolve_volume_scopes,
    strip_disallowed_illustrations,
)
from services.main import app
from services.models import Chapter, Document, Project
from services.routers import auth as auth_router
from services.routers import generate as generate_router
from services.routers.rbac import seed_rbac_defaults


SAMPLE_TENDER_WITH_ATTACHMENTS = """
目  录
第一章 招标公告 ........................................................ 1
第六章 投标文件格式 .................................................... 42
附件1 投标函 ........................................................... 43
附件2 价格一览表 ....................................................... 44
附件3 价格构成表 ....................................................... 45
附件4 廉洁承诺书 ....................................................... 46

第一章 招标公告
项目名称：某部智慧后勤保障物资采购项目
项目编号：2026-JQ01-W1088
采购预算：人民币 480 万元

第六章 投标文件格式

附件1 投标函
致：某采购中心
根据贵方项目编号 2026-JQ01-W1088 的招标文件，我方正式提交投标文件。
投标人名称（盖章）：____________________
法定代表人或授权代表（签字）：____________
日期：____年__月__日

附件2 价格一览表
项目名称：某部智慧后勤保障物资采购项目    项目编号：2026-JQ01-W1088
| 序号 | 装备名称 | 规格型号 | 计量单位 | 采购数量 | 含税单价(元) | 含税合价(元) | 交货期 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 智能盘点终端 | ZN-500 | 台 | 100 | | | 30日历天 |
投标总价（大写）：________________    （小写）：￥________元
投标人（盖章）：________________

附件3 价格构成表
| 费用类别 | 分项明细 | 计价依据 | 金额(元) | 占总价比例(%) | 备注 |
| --- | --- | --- | --- | --- | --- |
| 设备购置费 | 主机及配件 | 市场询价 | | | |
| 运输安装费 | 物流及现场安装调试 | 含税包干 | | | |

附件4 廉洁承诺书
我方郑重承诺，在参与本项目采购活动期间严格遵守廉洁纪律，不向评审专家及采购人员行贿。
承诺人（盖章）：____________________
法定代表人（签字）：________________
日期：____年__月__日
"""


class ClassificationAndTemplateTest(unittest.TestCase):
    """问题2/4/7 核心纯函数确定性测试。"""

    def test_classify_chapter_types_and_stale_tech_override(self) -> None:
        # 报价文件及全部 4 个子目录不再落入 tech
        pricing_node = {
            "title": "报价文件",
            "chapter_type": "tech",  # 模拟历史旧大纲误标为 tech
            "children": [
                {"title": "报价文件封面"},
                {"title": "价格一览表"},
                {"title": "价格构成表"},
                {"title": "其他与价格有关的文件"},
            ],
        }
        self.assertEqual(classify_chapter_type("报价文件", pricing_node), "pricing")
        self.assertEqual(classify_chapter_type("报价文件封面", {"title": "报价文件封面", "chapter_type": "tech"}), "cover")
        self.assertEqual(classify_chapter_type("价格一览表"), "pricing")
        self.assertEqual(classify_chapter_type("价格构成表"), "pricing")
        self.assertEqual(classify_chapter_type("其他与价格有关的文件"), "pricing")

        # 封面/索引/偏离表/法定表单/商务资信/技术方案精准分类
        self.assertEqual(classify_chapter_type("资格文件封面"), "cover")
        self.assertEqual(classify_chapter_type("资格审查索引表"), "index")
        self.assertEqual(classify_chapter_type("评标索引表"), "index")
        self.assertEqual(classify_chapter_type("商务技术文件目录"), "index")
        self.assertEqual(classify_chapter_type("技术参数响应偏离表"), "deviation")
        self.assertEqual(classify_chapter_type("商务条款响应偏离表"), "deviation")
        self.assertEqual(classify_chapter_type("廉洁承诺书"), "form")
        self.assertEqual(classify_chapter_type("法定代表人身份证明"), "form")
        self.assertEqual(classify_chapter_type("法定代表人授权书"), "form")
        self.assertEqual(classify_chapter_type("营业执照等基本资格证明"), "form")
        self.assertEqual(classify_chapter_type("附件12 投标人认为需要补充的其他材料"), "form")
        self.assertEqual(classify_chapter_type("附件7 总体技术方案"), "tech")
        # 既有“商务资信与资格证明文件”保持 business 兼容
        self.assertEqual(classify_chapter_type("第一章 商务资信与资格证明文件"), "business")
        # 业绩一览表不误判为 pricing
        self.assertEqual(classify_chapter_type("同类项目业绩一览表"), "business")
        # 封面字数预算不再被强拉到 1200 字
        self.assertLessEqual(estimate_chapter_target_words("报价文件封面"), 400)

    def test_format_section_heading_no_double_numbering(self) -> None:
        self.assertEqual(format_section_heading("报价文件封面", 0), "一、报价文件封面")
        self.assertEqual(format_section_heading("价格一览表", 1), "二、价格一览表")
        self.assertEqual(format_section_heading("补充报价说明", 11), "十二、补充报价说明")
        # 已有编号/附件号直接保留原名，绝不双重编号
        self.assertEqual(format_section_heading("第十二项说明", 11), "第十二项说明")
        self.assertEqual(format_section_heading("附件1 投标函", 0), "附件1 投标函")
        self.assertEqual(format_section_heading("附件12 其他证明材料", 11), "附件12 其他证明材料")
        self.assertEqual(format_section_heading("一、报价说明", 0), "一、报价说明")
        self.assertEqual(format_section_heading("1.1 总体架构", 0), "1.1 总体架构")
        self.assertEqual(format_section_heading("（二）人员配置", 1, depth=3), "（二）人员配置")

    def test_extract_tender_attachment_template_skips_toc_and_preserves_table_headers(self) -> None:
        siblings = ["报价文件封面", "价格一览表", "价格构成表", "其他与价格有关的文件"]
        snippet_list = extract_tender_attachment_template(
            SAMPLE_TENDER_WITH_ATTACHMENTS,
            "价格一览表",
            sibling_titles=siblings,
        )
        self.assertIn("附件2 价格一览表", snippet_list)
        self.assertIn("| 序号 | 装备名称 | 规格型号 | 计量单位 | 采购数量 | 含税单价(元) | 含税合价(元) | 交货期 |", snippet_list)
        self.assertNotIn("附件3 价格构成表", snippet_list)
        self.assertNotIn("..........", snippet_list)

        snippet_comp = extract_tender_attachment_template(
            SAMPLE_TENDER_WITH_ATTACHMENTS,
            "价格构成表",
            sibling_titles=siblings,
        )
        self.assertIn("附件3 价格构成表", snippet_comp)
        self.assertIn("| 费用类别 | 分项明细 | 计价依据 | 金额(元) | 占总价比例(%) | 备注 |", snippet_comp)
        self.assertNotIn("附件4 廉洁承诺书", snippet_comp)

    def test_illustration_placeholder_only_allowed_in_tech_and_impl(self) -> None:
        sample = (
            "本节为具体说明内容。\n\n"
            "[插图位置：总体系统架构图]\n"
            "图1-1 总体系统架构图\n\n"
            "更多补充说明，见[插图位置：流程示意图]所示。"
        )
        # tech / impl 完整保留
        self.assertIn("[插图位置：总体系统架构图]", strip_disallowed_illustrations(sample, "tech"))
        self.assertIn("[插图位置：总体系统架构图]", strip_disallowed_illustrations(sample, "impl"))

        # 非 tech / impl（封面、报价、索引、偏离表、表单、商务、售后）全部剥离
        for ctype in ("cover", "pricing", "index", "deviation", "form", "business", "service"):
            cleaned = strip_disallowed_illustrations(sample, ctype)
            self.assertNotIn("插图位置", cleaned, f"{ctype} 不应保留插图占位符")
            self.assertNotIn("图1-1", cleaned, f"{ctype} 应一并剥离紧随被删插图的孤立图题注")
            self.assertIn("本节为具体说明内容", cleaned)

    def test_volume_scope_cert_dedup_and_cross_volume_isolation(self) -> None:
        # 场景 A：单册多章节 -> 同册跨章节去重转引用
        single_book_outline = {
            "chapters": [
                {
                    "id": "1",
                    "title": "第一章 资格证明文件",
                    "children": [
                        {"id": "1.1", "title": "营业执照等基本资格证明"},
                        {"id": "1.2", "title": "法定代表人身份证明"},
                    ],
                },
                {
                    "id": "2",
                    "title": "第二章 商务资信与企业概况",
                    "children": [
                        {"id": "2.1", "title": "企业基本情况"},
                        {"id": "2.2", "title": "同类项目业绩"},
                    ],
                },
            ]
        }
        is_multi, scopes = resolve_volume_scopes(single_book_outline)
        self.assertFalse(is_multi)
        self.assertEqual(scopes["第一章 资格证明文件"], scopes["第二章 商务资信与企业概况"])

        single_chapters = [
            {
                "id": "c1",
                "title": "第一章 资格证明文件",
                "content": "一、营业执照等基本资格证明\n[[证照:business_license]]\n\n二、法定代表人身份证明\n[[证照:legal_rep_id_front]]",
            },
            {
                "id": "c2",
                "title": "第二章 商务资信与企业概况",
                "content": "一、企业基本情况\n投标人：{{company.name}}。\n[[证照:business_license]]\n法人代表信息如下：\n[[证照:legal_rep_id_front]]",
            },
        ]
        deduped_single = deduplicate_volume_chapters(single_chapters, single_book_outline)
        self.assertIn("[[证照:business_license]]", deduped_single[0]["content"])
        self.assertNotIn("[[证照:business_license]]", deduped_single[1]["content"])
        self.assertIn("原件扫描件详见本册", deduped_single[1]["content"])
        self.assertNotIn("[[证照:legal_rep_id_front]]", deduped_single[1]["content"])

        # 场景 B：部队三部分独立分册 -> 同册内去重，跨独立分册互不误删
        military_outline = {
            "chapters": [
                {
                    "id": "v1",
                    "title": "资格文件",
                    "is_volume": True,
                    "children": [
                        {"id": "v1.1", "title": "资格文件封面"},
                        {"id": "v1.2", "title": "营业执照等基本资格证明"},
                        {"id": "v1.3", "title": "其他资格证明文件"},
                    ],
                },
                {
                    "id": "v2",
                    "title": "商务技术文件",
                    "is_volume": True,
                    "children": [
                        {"id": "v2.1", "title": "商务技术文件封面"},
                        {"id": "v2.2", "title": "企业资质与基本情况"},
                        {"id": "v2.3", "title": "总体技术方案"},
                    ],
                },
                {
                    "id": "v3",
                    "title": "价格文件",
                    "is_volume": True,
                    "children": [
                        {"id": "v3.1", "title": "价格文件封面"},
                        {"id": "v3.2", "title": "报价一览表"},
                    ],
                },
            ]
        }
        is_multi_m, scopes_m = resolve_volume_scopes(military_outline)
        self.assertTrue(is_multi_m)
        self.assertNotEqual(scopes_m["资格文件"], scopes_m["商务技术文件"])

        vol_chapters = [
            {
                "id": "mv1",
                "title": "资格文件",
                "content": (
                    "一、营业执照等基本资格证明\n[[证照:business_license]]\n\n"
                    "二、其他资格证明文件\n补充说明：\n[[证照:business_license]]"
                ),
            },
            {
                "id": "mv2",
                "title": "商务技术文件",
                "content": (
                    "一、企业资质与基本情况\n[[证照:business_license]]\n\n"
                    "二、总体技术方案\n架构说明。\n[[证照:business_license]]"
                ),
            },
        ]
        deduped_vols = deduplicate_volume_chapters(vol_chapters, military_outline)
        # 《资格文件》内部仅保留 1 处 [[证照:business_license]]，第 2 处转交叉引用
        self.assertEqual(deduped_vols[0]["content"].count("[[证照:business_license]]"), 1)
        self.assertIn("原件扫描件详见本册", deduped_vols[0]["content"])
        # 独立分册《商务技术文件》不受《资格文件》影响，自身保留 1 处主挂载，其内部第 2 处转引用
        self.assertEqual(deduped_vols[1]["content"].count("[[证照:business_license]]"), 1)
        self.assertIn("原件扫描件详见本册", deduped_vols[1]["content"])

    def test_three_level_leaf_expansion(self) -> None:
        node = {
            "id": "2",
            "title": "商务技术文件",
            "children": [
                {
                    "id": "2.1",
                    "title": "总体技术方案",
                    "children": [
                        {"id": "2.1.1", "title": "1.1 系统总体架构"},
                        {"id": "2.1.2", "title": "1.2 核心功能模块"},
                    ],
                },
                {
                    "id": "2.2",
                    "title": "售后服务方案",
                    "children": [],
                },
            ],
        }
        units = collect_generation_units(node)
        self.assertEqual(len(units), 3)
        self.assertEqual(units[0]["emit_group_heading"], "一、总体技术方案")
        self.assertEqual(units[0]["formatted_heading"], "1.1 系统总体架构")
        self.assertIsNone(units[1]["emit_group_heading"])
        self.assertEqual(units[1]["formatted_heading"], "1.2 核心功能模块")
        self.assertEqual(units[2]["formatted_heading"], "二、售后服务方案")


class LeafContentSkillAsyncTest(unittest.IsolatedAsyncioTestCase):
    """ContentGenSkill 逐节生成、目录边界护栏与完整性补齐异步测试。"""

    async def test_pricing_volume_four_children_no_tech_pollution_and_table_preserved(self) -> None:
        recorded_calls: list[list[dict]] = []

        class _SpyPricingLLM:
            async def collect_json(self, *, messages, max_tokens=4096, temperature=None):
                recorded_calls.append(messages)
                sys_p = messages[0]["content"]
                if "报价文件封面" in sys_p:
                    return {
                        "content": (
                            "项目名称：某部智慧后勤保障物资采购项目\n"
                            "项目编号：2026-JQ01-W1088\n"
                            "分册名称：报价文件\n"
                            "投标人（盖章）：{{company.name}}\n"
                            "日期：【待补：投标日期】\n"
                            "[插图位置：多余封面配图]"
                        )
                    }
                if "价格一览表" in sys_p:
                    return {
                        "content": (
                            "| 序号 | 装备名称 | 规格型号 | 计量单位 | 采购数量 | 含税单价(元) | 含税合价(元) | 交货期 |\n"
                            "| --- | --- | --- | --- | --- | --- | --- | --- |\n"
                            "| 1 | 智能盘点终端 | ZN-500 | 台 | 100 | 【待补：含税单价】 | 【待补：含税合价】 | 30日历天 |\n"
                            "[插图位置：违规价格插图]"
                        )
                    }
                if "价格构成表" in sys_p:
                    return {
                        "content": (
                            "| 费用类别 | 分项明细 | 计价依据 | 金额(元) | 占总价比例(%) | 备注 |\n"
                            "| --- | --- | --- | --- | --- | --- |\n"
                            "| 设备购置费 | 主机及配件 | 市场询价 | 【待补：金额】 | 【待补：占比】 | 含税 |"
                        )
                    }
                return {
                    "content": "本报价包含货款、包装运输、安装调试及税费，优惠说明详见【待补：优惠政策说明】。"
                }

        pricing_outline = {
            "id": "price_vol",
            "title": "报价文件",
            "format_locked": True,
            "is_volume": True,
            "children": [
                {"id": "p1", "title": "报价文件封面"},
                {"id": "p2", "title": "价格一览表"},
                {"id": "p3", "title": "价格构成表"},
                {"id": "p4", "title": "其他与价格有关的文件"},
            ],
        }
        skill = ContentGenSkill()
        ctx = SkillContext(
            project_id="proj-pricing",
            db=None,
            llm=_SpyPricingLLM(),
            parameters={
                "mode": "A",
                "chapter_title": "报价文件",
                "chapter_outline": pricing_outline,
                "tender_context": "项目名称：某部智慧后勤保障物资采购项目，项目编号：2026-JQ01-W1088",
                "tender_raw_text": SAMPLE_TENDER_WITH_ATTACHMENTS,
                "kb_context": "智能盘点终端型号 ZN-500，标准交货期 30 日历天。",
                "company_context": "企业全称：测试科技有限公司（推荐写占位符 {{company.name}}）",
            },
        )
        res = await skill.safe_execute(ctx)
        self.assertTrue(res.success, res.error)
        self.assertEqual(len(recorded_calls), 4)
        self.assertEqual(res.data["chapter_type"], "pricing")
        self.assertTrue(res.data["completeness"]["complete"])
        self.assertEqual(res.data["completeness"]["completed_sections"], 4)

        # 断言 4 个子节的 Prompt 均无技术方案骨架污染，且附件原表头已注入
        for idx, msgs in enumerate(recorded_calls):
            sys_txt = msgs[0]["content"]
            self.assertNotIn("需求理解与痛点分析", sys_txt, f"子节{idx+1}误注入技术方案骨架")
            self.assertNotIn("章节类型骨架：技术方案类", sys_txt, f"子节{idx+1}误注入技术方案骨架")
            self.assertNotIn("必须附《核心技术参数响应表》", sys_txt, f"子节{idx+1}误注入核心技术参数表")
            self.assertNotIn("在适当位置标注[插图位置]", sys_txt, f"子节{idx+1}误允许插图占位符")
            self.assertIn("严格目录边界硬约束", sys_txt)

        self.assertIn("装备名称", recorded_calls[1][1]["content"])
        self.assertIn("标准附件内嵌表格结构保留与对位填空硬约束", recorded_calls[1][0]["content"])
        self.assertIn("费用类别", recorded_calls[2][1]["content"])

        content = res.data["content"]
        # 4 个子节严格按序出现且标题规范
        pos1 = content.index("一、报价文件封面")
        pos2 = content.index("二、价格一览表")
        pos3 = content.index("三、价格构成表")
        pos4 = content.index("四、其他与价格有关的文件")
        self.assertTrue(pos1 < pos2 < pos3 < pos4)
        # 违规插图占位符已被确定性剥离
        self.assertNotIn("[插图位置", content)

    async def test_twelve_attachments_completeness_guard_auto_recovers_failures(self) -> None:
        attempts_by_title: dict[str, int] = {}
        progress_events: list[tuple[int, int, str, str]] = []

        class _Flaky12AttachmentsLLM:
            async def collect_json(self, *, messages, max_tokens=4096, temperature=None):
                sys_txt = messages[0]["content"]
                # 从 system prompt 标题（"资格与格式附件 - 附件N ..."）精准识别当前小节编号
                m_idx = None
                for i in range(12, 0, -1):
                    key = f" - 附件{i} "
                    if key in sys_txt:
                        m_idx = i
                        break
                assert m_idx is not None, f"未识别到附件编号: {sys_txt[:160]}"
                tag = f"附件{m_idx}"
                attempts_by_title[tag] = attempts_by_title.get(tag, 0) + 1
                cnt = attempts_by_title[tag]

                # 模拟附件5 首次返回空正文，附件10 首次抛异常；两者均应被完整性对账自动补齐
                if m_idx == 5 and cnt == 1:
                    return {"content": ""}
                if m_idx == 10 and cnt == 1:
                    raise RuntimeError("模拟单节输出截断异常")
                # 模拟附件11 重复首行标题，验证自动去重不双重标题
                if m_idx == 11:
                    return {
                        "content": (
                            f"附件11 廉洁承诺书\n"
                            f"投标人 {{company.name}} 郑重承诺严格遵守采购廉洁纪律，本附件第 {m_idx} 项完整响应。"
                        )
                    }
                # 模拟附件1 与附件8 都输出营业执照证照，验证同册去重
                if m_idx in (1, 8):
                    return {
                        "content": (
                            f"本节为附件{m_idx}标准响应正文，企业信息 {{company.name}}。\n"
                            "[[证照:business_license]]"
                        )
                    }
                return {
                    "content": f"本节为附件{m_idx}标准表格与承诺正文，投标人：{{company.name}}，完整回应招标文件要求。"
                }

        attachments_children = [
            {"id": "a1", "title": "附件1 营业执照及基本资格证明", "format_locked": True},
            {"id": "a2", "title": "附件2 法定代表人身份证明", "format_locked": True},
            {"id": "a3", "title": "附件3 法定代表人授权委托书", "format_locked": True},
            {"id": "a4", "title": "附件4 投标函", "format_locked": True},
            {"id": "a5", "title": "附件5 开标一览表", "format_locked": True},
            {"id": "a6", "title": "附件6 分项报价明细表", "format_locked": True},
            {"id": "a7", "title": "附件7 商务条款偏离表", "format_locked": True},
            {"id": "a8", "title": "附件8 企业信用与资质证明补充", "format_locked": True},
            {"id": "a9", "title": "附件9 近三年无重大违法记录声明", "format_locked": True},
            {"id": "a10", "title": "附件10 保密承诺书", "format_locked": True},
            {"id": "a11", "title": "附件11 廉洁承诺书", "format_locked": True},
            {"id": "a12", "title": "附件12 投标人认为需要补充的其他材料", "format_locked": True},
        ]
        outline_node = {
            "id": "ch_att",
            "title": "资格与格式附件",
            "format_locked": True,
            "children": attachments_children,
        }

        async def _on_prog(k: int, n: int, title: str, st: str) -> None:
            progress_events.append((k, n, title, st))

        skill = ContentGenSkill()
        ctx = SkillContext(
            project_id="proj-12att",
            db=None,
            llm=_Flaky12AttachmentsLLM(),
            parameters={
                "mode": "A",
                "chapter_title": "资格与格式附件",
                "chapter_outline": outline_node,
                "tender_context": "某采购项目资格与格式附件要求",
                "kb_context": "企业档案及历史项目资料",
                "section_progress_callback": _on_prog,
            },
        )
        res = await skill.safe_execute(ctx)
        self.assertTrue(res.success, res.error)

        comp = res.data["completeness"]
        self.assertTrue(comp["complete"])
        self.assertEqual(comp["expected_sections"], 12)
        self.assertEqual(comp["completed_sections"], 12)
        self.assertEqual(comp["missing_sections"], [])
        self.assertIn("附件5 开标一览表", comp["retried_sections"])
        self.assertIn("附件10 保密承诺书", comp["retried_sections"])
        self.assertEqual(attempts_by_title["附件5"], 2)
        self.assertEqual(attempts_by_title["附件10"], 2)

        content = res.data["content"]
        # 12 个附件 100% 严格按序出现，且绝无双重编号
        last_pos = -1
        for child in attachments_children:
            heading = child["title"]
            pos = content.find(heading)
            self.assertGreater(pos, last_pos, f"缺少或乱序：{heading}")
            last_pos = pos
        self.assertNotIn("一、附件1", content)
        self.assertEqual(content.count("附件11 廉洁承诺书"), 1)

        # 营业执照在同章节内仅保留于主挂载节（附件1），附件8 自动转为交叉引用
        self.assertEqual(content.count("[[证照:business_license]]"), 1)
        self.assertIn("原件扫描件详见本册《附件1 营业执照及基本资格证明》", content)

        # 进度回调覆盖 1..12
        self.assertTrue(any(k == 12 and n == 12 for k, n, _, _ in progress_events))


class GenerateRouterLeafStreamAndBatchTest(unittest.IsolatedAsyncioTestCase):
    """generate.py 流式 SSE 与批量并发端点的逐节生成、进度播报与跨章去重端到端测试。"""

    async def asyncSetUp(self) -> None:
        self._orig_env = os.environ.copy()
        self._tmp_dir = tempfile.TemporaryDirectory()
        root = Path(self._tmp_dir.name)

        os.environ["BMP_DEBUG"] = "false"
        os.environ["BMP_DB_TYPE"] = "sqlite"
        os.environ["BMP_DATA_DIR"] = str(root)
        os.environ["BMP_SQLITE_PATH"] = str(root / "test_leaf_gen.db")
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

    async def _seed_project(self, outline_tree: dict) -> tuple[str, list[Chapter]]:
        from sqlalchemy import select
        from services.models import User

        async with async_session()() as db:
            user = (await db.execute(select(User).limit(1))).scalar_one()
            proj = Project(name="部队三册逐节生成测试项目", user_id=user.id)
            db.add(proj)
            await db.flush()
            doc = Document(
                project_id=proj.id,
                original_name="招标文件.docx",
                file_path=str(Path(self._tmp_dir.name) / "招标文件.docx"),
                parsed_content=SAMPLE_TENDER_WITH_ATTACHMENTS,
            )
            db.add(doc)
            await db.flush()
            proj.tender_doc_id = doc.id
            await upsert_outline(db, proj.id, outline_tree, mode="aligned")
            await db.commit()

            chs = (
                await db.execute(
                    select(Chapter)
                    .where(Chapter.project_id == proj.id)
                    .order_by(Chapter.sort_order)
                )
            ).scalars().all()
            return str(proj.id), list(chs)

    async def test_stream_endpoint_leaf_generation_with_retry_and_progress(self) -> None:
        outline_tree = {
            "chapters": [
                {
                    "id": "v_price",
                    "title": "报价文件",
                    "format_locked": True,
                    "is_volume": True,
                    "children": [
                        {"id": "p1", "title": "报价文件封面"},
                        {"id": "p2", "title": "价格一览表"},
                        {"id": "p3", "title": "价格构成表"},
                        {"id": "p4", "title": "其他与价格有关的文件"},
                    ],
                }
            ]
        }
        pid, chs = await self._seed_project(outline_tree)
        cid = str(chs[0].id)

        stream_calls: list[str] = []
        fail_once = {"done": False}

        class _MockStreamGateway:
            async def stream_chat(self, *, messages, max_tokens=4096, temperature=None):
                sys_txt = messages[0]["content"]
                stream_calls.append(sys_txt)
                if '"报价文件 - 价格构成表"' in sys_txt and not fail_once["done"]:
                    fail_once["done"] = True
                    # 模拟子节首次异常，验证流式路径自动重试补齐
                    raise RuntimeError("模拟流式单节瞬时失败")
                if '"报价文件 - 报价文件封面"' in sys_txt:
                    yield "项目名称：某部智慧后勤保障物资采购项目\n分册名称：报价文件\n投标人：{{company.name}}"
                elif '"报价文件 - 价格一览表"' in sys_txt:
                    yield "| 序号 | 装备名称 | 规格型号 | 含税单价(元) |\n| --- | --- | --- | --- |\n| 1 | 智能盘点终端 | ZN-500 | 【待补：单价】 |"
                elif '"报价文件 - 价格构成表"' in sys_txt:
                    yield "| 费用类别 | 分项明细 | 金额(元) |\n| --- | --- | --- |\n| 设备购置费 | 主机及配件 | 【待补：金额】 |"
                else:
                    yield "其他价格说明：本项目采用固定总价包干方式，详见【待补：报价说明】。"

        with (
            patch.object(generate_router, "get_agent_llm", return_value=_MockStreamGateway()),
            patch("services.generate.skills.knowledge_assist_skill.search_all_knowledge", return_value=[]),
        ):
            resp = await self.client.post(
                f"/api/generate/{pid}/content/stream/{cid}",
                json={"mode": "A"},
            )
            self.assertEqual(resp.status_code, 200, resp.text)
            sse_lines = [
                json.loads(ln[6:])
                for ln in resp.text.splitlines()
                if ln.startswith("data: ")
            ]

        done_events = [ev for ev in sse_lines if ev.get("done")]
        self.assertEqual(len(done_events), 1, sse_lines)
        done_ev = done_events[0]
        self.assertTrue(done_ev["completeness"]["complete"])
        self.assertEqual(done_ev["completeness"]["completed_sections"], 4)
        self.assertIn("价格构成表", done_ev["completeness"]["retried_sections"])
        # 4 个子节 + 1 次重试 = 5 次调用
        self.assertEqual(len(stream_calls), 5)

        # 验证数据库落库正文包含全部 4 个有序小节且无技术套话
        r_get = await self.client.get(f"/api/generate/{pid}/content/{cid}")
        self.assertEqual(r_get.status_code, 200)
        saved_content = r_get.json()["chapter"]["content"]
        for heading in ("一、报价文件封面", "二、价格一览表", "三、价格构成表", "四、其他与价格有关的文件"):
            self.assertIn(heading, saved_content)
        self.assertNotIn("总体架构与技术路线", saved_content)

    async def test_batch_endpoint_leaf_progress_and_volume_scoped_cert_dedup(self) -> None:
        # 构造两本独立分册：《资格文件》和《商务技术文件》，验证批量生成：
        # 1) 逐子节生成并写入子节进度；2) 同册内去重，跨独立分册保留各自营业执照
        outline_tree = {
            "chapters": [
                {
                    "id": "vol_qual",
                    "title": "资格文件",
                    "is_volume": True,
                    "children": [
                        {"id": "q1", "title": "营业执照等基本资格证明"},
                        {"id": "q2", "title": "其他资格证明文件"},
                    ],
                },
                {
                    "id": "vol_tech",
                    "title": "商务技术文件",
                    "is_volume": True,
                    "children": [
                        {"id": "t1", "title": "企业资质与基本情况"},
                        {"id": "t2", "title": "总体技术方案"},
                    ],
                },
            ]
        }
        pid, chs = await self._seed_project(outline_tree)
        observed_progress_msgs: list[str] = []

        class _MockBatchGateway:
            async def stream_chat(self, *, messages, max_tokens=4096, temperature=None):
                sys_txt = messages[0]["content"]
                await asyncio.sleep(0.03)
                # 故意在每个子节都输出 [[证照:business_license]]，检验分册内去重与跨册隔离
                if '"商务技术文件 - 总体技术方案"' in sys_txt:
                    yield (
                        "本方案采用微服务高可用架构，响应延迟低于 20ms，符合 GB/T 22239 标准。\n"
                        "[插图位置：系统总体架构图]\n"
                        "[[证照:business_license]]"
                    )
                else:
                    yield (
                        "投标人 {{company.name}} 提交本小节证明材料如下：\n"
                        "[[证照:business_license]]\n"
                        "[插图位置：非法非技术插图]"
                    )

        with (
            patch.object(generate_router, "get_agent_llm", return_value=_MockBatchGateway()),
            patch("services.generate.skills.knowledge_assist_skill.search_all_knowledge", return_value=[]),
        ):
            r_batch = await self.client.post(
                f"/api/generate/{pid}/chapters/batch",
                json={"mode": "A", "concurrency": 2, "force": True},
            )
            self.assertEqual(r_batch.status_code, 200, r_batch.text)
            task_id = r_batch.json()["task_id"]

            tm = TaskManager.instance()
            final_task = None
            for _ in range(200):
                t = tm.get_task(task_id)
                if t and t.progress_message:
                    observed_progress_msgs.append(t.progress_message)
                if t and t.status.value not in ("pending", "running"):
                    final_task = t
                    break
                await asyncio.sleep(0.01)

        self.assertIsNotNone(final_task)
        self.assertEqual(final_task.status.value, "completed", final_task.to_dict())
        self.assertEqual(final_task.result["completed"], 2)
        self.assertTrue(
            any("子节 " in msg for msg in observed_progress_msgs),
            f"任务进度文案应包含小节进度: {observed_progress_msgs}",
        )

        # 读取两册落库结果
        r_q = await self.client.get(f"/api/generate/{pid}/content/{chs[0].id}")
        r_t = await self.client.get(f"/api/generate/{pid}/content/{chs[1].id}")
        qual_body = r_q.json()["chapter"]["content"]
        tech_body = r_t.json()["chapter"]["content"]

        # 资格文件内：营业执照保留 1 处，其他资格证明转为交叉引用，且无违规插图
        self.assertEqual(qual_body.count("[[证照:business_license]]"), 1)
        self.assertIn("原件扫描件详见本册《营业执照等基本资格证明》", qual_body)
        self.assertNotIn("非法非技术插图", qual_body)

        # 商务技术文件（独立分册）：未被资格文件误删，保留 1 处（企业资质与基本情况），总体技术方案中转引用，且保留技术插图
        self.assertEqual(tech_body.count("[[证照:business_license]]"), 1)
        self.assertIn("原件扫描件详见本册《企业资质与基本情况》", tech_body)
        self.assertIn("[插图位置：系统总体架构图]", tech_body)
        self.assertNotIn("非法非技术插图", tech_body)

    async def test_batch_single_book_cross_chapter_cert_dedup(self) -> None:
        # 构造单册多章节（非独立分册）：跨章节营业执照应仅在主挂载章保留 1 处
        outline_tree = {
            "chapters": [
                {
                    "id": "ch1",
                    "title": "第一章 资格证明材料",
                    "children": [
                        {"id": "c1.1", "title": "营业执照"},
                        {"id": "c1.2", "title": "信用声明"},
                    ],
                },
                {
                    "id": "ch2",
                    "title": "第二章 商务资信文件",
                    "children": [
                        {"id": "c2.1", "title": "企业概况"},
                        {"id": "c2.2", "title": "同类项目业绩"},
                    ],
                },
            ]
        }
        pid, chs = await self._seed_project(outline_tree)

        class _DupCertGateway:
            async def stream_chat(self, *, messages, max_tokens=4096, temperature=None):
                yield "投标人 {{company.name}} 相关材料说明如下：\n[[证照:business_license]]"

        with (
            patch.object(generate_router, "get_agent_llm", return_value=_DupCertGateway()),
            patch("services.generate.skills.knowledge_assist_skill.search_all_knowledge", return_value=[]),
        ):
            r_batch = await self.client.post(
                f"/api/generate/{pid}/chapters/batch",
                json={"mode": "A", "concurrency": 2, "force": True},
            )
            self.assertEqual(r_batch.status_code, 200, r_batch.text)
            task_id = r_batch.json()["task_id"]
            tm = TaskManager.instance()
            for _ in range(200):
                t = tm.get_task(task_id)
                if t and t.status.value not in ("pending", "running"):
                    break
                await asyncio.sleep(0.01)

        r_c1 = await self.client.get(f"/api/generate/{pid}/content/{chs[0].id}")
        r_c2 = await self.client.get(f"/api/generate/{pid}/content/{chs[1].id}")
        c1_body = r_c1.json()["chapter"]["content"]
        c2_body = r_c2.json()["chapter"]["content"]
        self.assertEqual(c1_body.count("[[证照:business_license]]"), 1)
        self.assertEqual(c2_body.count("[[证照:business_license]]"), 0)
        self.assertIn("原件扫描件详见本册《营业执照》", c2_body)

    async def test_pipeline_content_stage_leaf_generation_and_cert_dedup(self) -> None:
        from services.generate.skills.multi_agent_pipeline_skill import (
            PIPELINE_STAGES,
            MultiAgentPipelineSkill,
        )
        from services.skill_bootstrap import register_builtin_skills

        register_builtin_skills()
        outline_tree = {
            "chapters": [
                {
                    "id": "p_ch1",
                    "title": "第一章 资格证明材料",
                    "children": [
                        {"id": "p_c1.1", "title": "营业执照"},
                        {"id": "p_c1.2", "title": "廉洁承诺书"},
                    ],
                },
                {
                    "id": "p_ch2",
                    "title": "第二章 商务资信文件",
                    "children": [
                        {"id": "p_c2.1", "title": "企业简介"},
                        {"id": "p_c2.2", "title": "同类项目业绩"},
                    ],
                },
            ]
        }
        pid, chs = await self._seed_project(outline_tree)
        progress_payloads: list[dict] = []

        class _MockPipelineLLM:
            async def collect_json(self, *, messages, max_tokens=4096, temperature=None):
                return {
                    "content": "投标人 {{company.name}} 严格按招标要求提交材料：\n[[证照:business_license]]"
                }

        async def _progress_cb(_skill: str, _ev: str, payload: dict) -> None:
            progress_payloads.append(dict(payload))

        content_stage = next(s for s in PIPELINE_STAGES if s["id"] == "content")
        skill = MultiAgentPipelineSkill()
        async with async_session()() as db:
            ctx = SkillContext(
                project_id=pid,
                db=db,
                llm=_MockPipelineLLM(),
                parameters={
                    "project_id": pid,
                    "mode": "A",
                    "tender_text": SAMPLE_TENDER_WITH_ATTACHMENTS,
                    "commit_each_stage": False,
                    "progress_callback": _progress_cb,
                },
            )
            with (
                patch.object(skill, "_resolve_stage_llm", return_value=_MockPipelineLLM()),
                patch("services.generate.skills.knowledge_assist_skill.search_all_knowledge", return_value=[]),
            ):
                res = await skill._execute_stage(content_stage, ctx, {})
            await db.commit()

        self.assertTrue(res["success"], res)
        self.assertEqual(res["data"]["generated_count"], 2)
        self.assertTrue(
            any("子节 " in str(p.get("stage_name") or "") for p in progress_payloads),
            f"流水线进度应含子节信息: {progress_payloads}",
        )
        r_c1 = await self.client.get(f"/api/generate/{pid}/content/{chs[0].id}")
        r_c2 = await self.client.get(f"/api/generate/{pid}/content/{chs[1].id}")
        c1_body = r_c1.json()["chapter"]["content"]
        c2_body = r_c2.json()["chapter"]["content"]
        self.assertIn("一、营业执照", c1_body)
        self.assertIn("二、廉洁承诺书", c1_body)
        self.assertEqual(c1_body.count("[[证照:business_license]]"), 1)
        self.assertEqual(c2_body.count("[[证照:business_license]]"), 0)
        self.assertIn("原件扫描件详见本册《营业执照》", c2_body)


if __name__ == "__main__":
    unittest.main()
