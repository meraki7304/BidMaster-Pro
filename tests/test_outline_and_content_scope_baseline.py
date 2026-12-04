"""大纲防附件劫持 + 三级大纲优先级 + 指定文件页码召回 + 大纲/正文旧稿保护 全链路回归测试。

覆盖核心场景：
1. 跨文件隔离：主标书文末格式章严禁跨文档边界吞并后续《采购需求附件》《合同范本》中的附件1~N；
2. 裸“附件一~八”跨行/填表说明/Markdown 表格标题行精准提取真实名称，且同章编号主干章不被吞并；
3. 段间择优与层级融合：《投标文件的组成》主章优于纯表单附件段，附件1~N按语义收拢挂载为二级子节点；
4. 纯表单样表清单（附件一~八）强制 is_complete_spec=False，归拢至商务/报价主章且绝不删光技术/实施/售后主章；
5. 无格式要求走通用标准大纲；
6. extract_analysis_context 透传 sections / document_structure / format_spec；
7. 首次生成大纲携带“指定《某文件》第X~Y页标题作为大纲”（is_rewrite=False 但传入 feedback + available_docs + 多文件锚点语料）；
8. 增量修改大纲带入指定范围或关键词召回的招标原文，且异常回退分步/一次性生成时复用稳定 node_id；
9. 正文 Mode A/B/C/D 全模式保留指定文件/页码范围（含 [第 N 页]）；
10. 多子节长章节（>16000字）按意见重写保持逐节流式重写，每节携带自身旧稿且不截断不丢前言与尾节；
11. ContentExpandSkill 对 >8000 字长章按标题/段落分块无损精修不丢尾部，且支持 instruction 指定页码召回；
12. 单小节重生成检索包含小节标题与指定页码、旧正文上限提升至 20000 字并支持 use_existing_content=True；
13. MultiAgentPipelineSkill 写正文透传项目已保存的 chapter_supplements 与 revision_history。
"""

from __future__ import annotations

import asyncio
import json
import os
import tempfile
import unittest
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, patch

import httpx
from sqlalchemy import select

from core.doc_engine.tender_locator import format_multi_doc_tender_text
from core.settings import reset_settings
from core.skill_engine.base import SkillContext
from core.task_manager import TaskManager
from services.check.skills._passage_matcher import (
    _normalize_scoring_points,
    build_matrix_from_scoring_points,
    extract_analysis_context,
    extract_scoring_item_score,
    recover_scores_from_tender_text,
)
from services.interpret.skills.scoring_matrix_skill import (
    build_matrix_from_dimensions,
    build_matrix_from_key_points,
    extract_scoring_item_score as matrix_extract_scoring_item_score,
)
from services.interpret.skills.tender_interpret_skill import DIMENSIONS as INTERPRET_DIMENSIONS
from services.database import async_session, close_db, init_db
from services.generate.skills.content_expand_skill import (
    ContentExpandSkill,
    split_text_into_chunks,
)
from services.generate.skills.content_gen_skill import (
    ContentGenSkill,
    collect_generation_units,
    format_section_heading,
)
from services.generate.skills.multi_agent_pipeline_skill import MultiAgentPipelineSkill
from services.generate.skills.outline_gen_skill import (
    OutlineGenSkill,
    _build_incremental_edit_messages,
    _fix_outline_node,
    _format_outline_summary,
    _format_single_chapter_suboutline,
    _reconcile_incremental_outline,
    _serialize_baseline_tree_for_edit,
    build_outline_context,
    extract_tender_format_spec,
)
from services.generate.skills.structure_template_skill import ScoreCoverageSkill
from services.generate.subsection_ops import (
    collect_subsection_units,
    extract_leaf_unit_existing_contents,
    parse_chapter_subsections,
    replace_or_insert_subsection,
    resolve_target_subsection_units,
)
from services.llm_factory import AgentDisabledError
from services.main import app
from services.models import Analysis, Chapter, Document, DocumentType, Outline, Project, User
from services.routers import auth as auth_router
from services.routers import generate as generate_router
from services.routers.rbac import seed_rbac_defaults


class _ScriptedLLM:
    default_model = "mock-test-llm"

    def __init__(self, handler):
        self._handler = handler
        self.calls: list[dict[str, Any]] = []

    async def collect_json(self, messages: list[dict[str, Any]], **kwargs) -> Any:
        self.calls.append({"messages": messages, "kwargs": kwargs})
        return self._handler(messages, len(self.calls), kwargs)


class TestOutlineFormatPriorityAndAntiHijack(unittest.IsolatedAsyncioTestCase):
    """任务 1：根治大纲退化为“附件一~附件八”与三级大纲优先级测试。"""

    def test_cross_file_isolation_prevents_swallowing_procurement_and_contract_attachments(self) -> None:
        corpus = format_multi_doc_tender_text([
            {
                "doc_id": "doc-main",
                "file_name": "主招标文件.pdf",
                "text": "\n".join([
                    "[[P:1]]",
                    "第一章 招标公告",
                    "某政务云升级项目，预算 500 万元。",
                    "[[P:20]]",
                    "第六章 投标文件格式",
                    "附件1：投标函",
                    "致：采购人",
                    "附件2：开标一览表",
                    "| 项目 | 总价 |",
                ]),
            },
            {
                "doc_id": "doc-req",
                "file_name": "附件1-采购需求附件.pdf",
                "text": "\n".join([
                    "[[P:1]]",
                    "采购需求附件清单",
                    "附件1：核心服务器设备清单",
                    "附件2：网络拓扑部署要求",
                    "附件3：机房改造技术标准",
                    "附件4：验收测试大纲",
                ]),
            },
            {
                "doc_id": "doc-contract",
                "file_name": "附件2-合同范本.pdf",
                "text": "\n".join([
                    "[[P:1]]",
                    "合同附件格式",
                    "附件5：廉政合同模板",
                    "附件6：保密协议范本",
                ]),
            },
        ])

        spec = extract_tender_format_spec(corpus)
        att_titles = [a["full_title"] for a in spec["required_attachments"]]
        self.assertEqual(att_titles, ["附件1：投标函", "附件2：开标一览表"])
        self.assertFalse(any("核心服务器" in t or "廉政合同" in t for t in spec["required_chapters"]))

    def test_bare_attachment_headings_recover_real_names_from_notes_and_markdown_tables(self) -> None:
        text = "\n".join([
            "第六章 投标文件格式",
            "附件一",
            "",
            "（填表说明：本表须加盖投标人公章，格式不得修改）",
            "投标函",
            "致：采购中心",
            "1. 我方正式提交投标文件。",
            "",
            "附件二",
            "| 开标一览表 | 开标一览表 | 开标一览表 |",
            "| --- | --- | --- |",
            "| 项目名称 | 投标总价 | 交货期 |",
            "",
            "附件三",
            "（格式）",
            "法定代表人身份证明",
            "投标人名称：________",
            "",
            "附件四",
            "注：请按以下表格逐项应答",
            "| 商务偏离表 |",
            "| --- |",
            "| 序号 | 招标条款 | 响应情况 |",
        ])

        spec = extract_tender_format_spec(text)
        titles = [n["title"] for n in spec["format_tree"]]
        self.assertEqual(
            titles,
            [
                "附件一 投标函",
                "附件二 开标一览表",
                "附件三 法定代表人身份证明",
                "附件四 商务偏离表",
            ],
        )

    def test_same_segment_main_chapters_preserved_and_attachments_mounted_under_them(self) -> None:
        text = "\n".join([
            "第六章 投标文件组成与格式",
            "一、编制说明",
            "请投标人按以下结构编制标书。",
            "一、投标函",
            "二、资格审查资料",
            "三、商务及报价文件",
            "四、总体技术方案",
            "五、售后服务方案",
            "",
            "附件1：投标函",
            "致：招标人",
            "1. 我方愿按报价履行合同。",
            "附件2：法定代表人身份证明",
            "附件3：法定代表人授权委托书",
            "附件4：开标一览表",
            "附件5：分项报价明细表",
            "附件6：商务条款偏离表",
        ])

        spec = extract_tender_format_spec(text)
        self.assertTrue(spec["has_strict_format"])
        self.assertTrue(spec["is_complete_spec"])
        self.assertFalse(spec["is_form_only_spec"])

        top_titles = [n["title"] for n in spec["format_tree"]]
        self.assertEqual(
            top_titles,
            ["投标函", "资格审查资料", "商务及报价文件", "总体技术方案", "售后服务方案"],
        )
        # 验证附件没有平铺顶层，而是按语义挂载到对应资格/商务报价主章下
        by_top = {n["title"]: [c["title"] for c in n.get("children") or []] for n in spec["format_tree"]}
        self.assertIn("附件2：法定代表人身份证明", by_top["资格审查资料"])
        self.assertIn("附件3：法定代表人授权委托书", by_top["资格审查资料"])
        self.assertIn("附件4：开标一览表", by_top["商务及报价文件"])
        self.assertIn("附件5：分项报价明细表", by_top["商务及报价文件"])
        self.assertIn("附件6：商务条款偏离表", by_top["商务及报价文件"])
        self.assertEqual(by_top["总体技术方案"], [])

    def test_composition_segment_beats_pure_form_attachment_segment(self) -> None:
        text = "\n".join([
            "第二章 投标人须知",
            "三、投标文件的组成",
            "投标文件由以下内容组成：",
            "一、投标函",
            "二、资格审查资料",
            "三、商务响应文件",
            "四、报价文件",
            "五、总体技术方案",
            "六、项目实施方案",
            "七、售后服务方案",
            "四、投标报价",
            "1. 所有报价均以人民币为结算货币。",
            "",
            "第六章 投标文件格式",
            "附件一 投标函",
            "附件二 开标一览表",
            "附件三 分项报价明细表",
            "附件四 法定代表人身份证明",
            "附件五 法定代表人授权委托书",
            "附件六 资格声明函",
            "附件七 商务条款偏离表",
            "附件八 同类项目业绩一览表",
        ])

        spec = extract_tender_format_spec(text)
        self.assertTrue(spec["is_complete_spec"])
        self.assertFalse(spec["is_form_only_spec"])
        top_titles = [n["title"] for n in spec["format_tree"]]
        self.assertEqual(
            top_titles,
            ["投标函", "资格审查资料", "商务响应文件", "报价文件", "总体技术方案", "项目实施方案", "售后服务方案"],
        )
        by_top = {n["title"]: [c["title"] for c in n.get("children") or []] for n in spec["format_tree"]}
        self.assertIn("附件二 开标一览表", by_top["报价文件"])
        self.assertIn("附件三 分项报价明细表", by_top["报价文件"])
        self.assertIn("附件四 法定代表人身份证明", by_top["资格审查资料"])
        self.assertIn("附件五 法定代表人授权委托书", by_top["资格审查资料"])
        self.assertIn("附件七 商务条款偏离表", by_top["商务响应文件"])

    async def test_pure_eight_form_attachments_do_not_hijack_outline_and_keep_tech_chapters(self) -> None:
        tender_text = "\n".join([
            "第一章 采购需求",
            "建设智慧交通感知管控平台，★支持 10000 路视频接入与毫秒级事件分析。",
            "",
            "第五章 评标办法与评分标准",
            "1. 技术方案（50分）：系统架构设计 25 分，核心算法能力 25 分。",
            "2. 实施方案（20分）：进度计划与风险管控。",
            "3. 售后服务（15分）：7x24 运维响应与培训方案。",
            "",
            "第六章 投标文件格式",
            "附件一 投标函",
            "附件二 开标一览表",
            "附件三 分项报价表",
            "附件四 法定代表人身份证明",
            "附件五 授权委托书",
            "附件六 资格声明函",
            "附件七 商务偏离表",
            "附件八 同类项目业绩一览表",
        ])

        spec = extract_tender_format_spec(tender_text)
        self.assertTrue(spec["has_strict_format"])
        self.assertTrue(spec["is_form_only_spec"])
        self.assertFalse(spec["is_complete_spec"])

        step1_prompts: list[str] = []
        step2_targets: list[str] = []

        def fake_handler(messages: list[dict[str, Any]], _call_no: int, _kwargs: dict[str, Any]) -> dict[str, Any]:
            sys_msg = messages[0]["content"]
            if "一级目录" in sys_msg:
                step1_prompts.append(sys_msg)
                # 绝不能出现“严禁在锁定目录之外擅自增设无关一级章节”死命令
                self.assertNotIn("严禁在锁定目录之外擅自增设", sys_msg)
                return {
                    "chapters": [
                        {"title": "投标函及资格商务证明文件", "chapter_type": "business"},
                        {"title": "报价文件", "chapter_type": "pricing"},
                        {"title": "总体技术方案", "chapter_type": "tech", "score_mapping": ["SP-001"]},
                        {"title": "项目实施方案", "chapter_type": "impl", "score_mapping": ["SP-002"]},
                        {"title": "售后服务方案", "chapter_type": "service", "score_mapping": ["SP-003"]},
                    ]
                }
            step2_targets.append(messages[1]["content"])
            return {
                "children": [
                    {"title": "核心设计方案", "children": [{"title": "模块架构"}, {"title": "性能指标"}]},
                    {"title": "保障措施", "children": [{"title": "质量控制"}, {"title": "应急响应"}]},
                ]
            }

        res = await OutlineGenSkill().execute(
            SkillContext(
                project_id="proj-8forms",
                db=None,
                llm=_ScriptedLLM(fake_handler),
                parameters={
                    "mode": "aligned",
                    "document_text": tender_text,
                    "analysis_context": {
                        "scoring_points": [
                            {"id": "SP-001", "category": "技术", "item": "总体技术方案", "score": 50},
                            {"id": "SP-002", "category": "实施", "item": "项目实施方案", "score": 20},
                            {"id": "SP-003", "category": "售后", "item": "售后服务方案", "score": 15},
                        ],
                    },
                },
            )
        )
        self.assertTrue(res.success, res.error)
        outline = res.data["outline"]
        chapters = outline["chapters"]
        top_titles = [c["title"] for c in chapters]

        # 顶层不再退化为裸“附件一~附件八”，且三大叙事主章完整保留
        self.assertIn("投标函及资格商务证明文件", top_titles)
        self.assertIn("报价文件", top_titles)
        self.assertIn("总体技术方案", top_titles)
        self.assertIn("项目实施方案", top_titles)
        self.assertIn("售后服务方案", top_titles)
        self.assertFalse(any(t.startswith("附件") for t in top_titles))

        # 8 个表单样表完整收拢在资格商务与报价主章的二级子节点下，覆盖无遗漏
        child_titles = [
            sub["title"]
            for ch in chapters
            for sub in (ch.get("children") or [])
        ]
        for expected_att in (
            "附件一 投标函",
            "附件二 开标一览表",
            "附件三 分项报价表",
            "附件四 法定代表人身份证明",
            "附件五 授权委托书",
            "附件六 资格声明函",
            "附件七 商务偏离表",
            "附件八 同类项目业绩一览表",
        ):
            self.assertIn(expected_att, child_titles)
        self.assertEqual(outline["coverage"]["format_missing"], [])

        # Step2 只为 3 个叙事主章调用，不在纯表单容器章上浪费调用
        self.assertEqual(len(step2_targets), 3)


class TestAnalysisContextAndUnitHelpers(unittest.TestCase):
    """验证 _passage_matcher 透传、分块精修切分器、多模式 tender_context 留存与叶子匹配器。"""

    def test_extract_analysis_context_forwards_sections_structure_and_format_spec(self) -> None:
        empty_ctx = extract_analysis_context(None)
        self.assertEqual(empty_ctx["sections"], [])
        self.assertEqual(empty_ctx["document_structure"], {})
        self.assertEqual(empty_ctx["format_spec"], {})

        sample_analysis = {
            "dimensions": {
                "project_info": {"project_name": "测试项目"},
                "_document_structure": {"files": [{"doc_id": "d1", "file_name": "招标文件.pdf", "page_count": 48}]},
                "_format_spec": {"has_strict_format": True, "required_chapters": ["附件1 投标函"]},
            },
            "scoring_matrix": {},
            "risk_flags": {},
            "sections": [{"id": "sec_1", "title": "第一章 招标公告", "level": 1, "page_start": 1, "page_end": 3}],
        }
        ctx = extract_analysis_context(sample_analysis)
        self.assertEqual(len(ctx["sections"]), 1)
        self.assertEqual(ctx["sections"][0]["title"], "第一章 招标公告")
        self.assertEqual(ctx["document_structure"]["files"][0]["file_name"], "招标文件.pdf")
        self.assertTrue(ctx["format_spec"]["has_strict_format"])
        # clean_dims 仍过滤系统 _ 键
        self.assertNotIn("_document_structure", ctx["clean_dims"])
        self.assertNotIn("_format_spec", ctx["clean_dims"])

    def test_content_gen_build_messages_retains_scoped_tender_context_across_all_modes(self) -> None:
        scoped = {
            "has_scope": True,
            "matched": True,
            "summary_label": "《招标文件.pdf》第 30–31 页",
            "scoped_text": "=== 文件：招标文件.pdf ===\n[第 30 页]\n★核心吞吐量必须不低于 8000 TPS。",
        }
        score_items = [{"id": "SP-001", "item": "技术架构", "score": 20, "full_score_criteria": "完整详细"}]
        star_items = [{"id": "TP-001", "marker": "★", "clause_no": "3.1", "requirement": "高可用双活"}]

        for mode in ("A", "B", "C", "D"):
            msgs = ContentGenSkill.build_messages(
                mode=mode,
                title="总体技术方案",
                chapter_outline='{"title": "总体技术方案"}',
                tender_context="",
                kb_context="知识库参考：微服务高并发架构经验",
                score_items=score_items,
                star_items=star_items,
                revision_instruction="按《招标文件.pdf》第30-31页补充核心吞吐量指标",
                scoped_context=scoped,
            )
            user_msg = msgs[1]["content"]
            self.assertIn("[第 30 页]", user_msg, f"Mode {mode} 丢失指定页码标注")
            self.assertIn("8000 TPS", user_msg, f"Mode {mode} 丢失指定页核心参数")

    def test_split_text_into_chunks_preserves_all_sections_past_8000_chars(self) -> None:
        sec_blocks = [
            f"## {i}.1 子节标题{i}\n" + (f"第{i}节详细技术说明与量化参数内容。" * 180)
            for i in range(1, 6)
        ]
        long_text = "\n\n".join(sec_blocks) + "\n\n【文末关键尾部校验标记-TAIL-OK-999】"
        self.assertGreater(len(long_text), 14000)

        chunks = split_text_into_chunks(long_text, threshold_chars=8000, max_chunk_chars=7000)
        self.assertGreaterEqual(len(chunks), 3)
        for ch in chunks:
            self.assertLessEqual(len(ch), 7000)
        joined = "\n\n".join(chunks)
        self.assertIn("## 1.1 子节标题1", joined)
        self.assertIn("## 5.1 子节标题5", joined)
        self.assertIn("【文末关键尾部校验标记-TAIL-OK-999】", joined)

    def test_extract_leaf_unit_existing_contents_matches_long_chapter(self) -> None:
        outline_node = {
            "id": "n1",
            "title": "第三章 技术方案",
            "children": [
                {"id": "s1", "title": "1.1 系统总体架构", "children": []},
                {"id": "s2", "title": "1.2 高并发处理引擎", "children": []},
                {"id": "s3", "title": "1.3 数据安全加密", "children": []},
                {"id": "s4", "title": "1.4 监控运维体系", "children": []},
            ],
        }
        chapter_md = "\n\n".join([
            "本章前言：面向全市政务云的核心技术架构设计。",
            "## 1.1 系统总体架构\n" + ("架构细节说明。" * 600),
            "## 1.2 高并发处理引擎\n" + ("并发引擎原稿：当前支持 5000 QPS。" * 250),
            "## 1.3 数据安全加密\n" + ("国密 SM4 全链路加密方案。" * 600),
            "## 1.4 监控运维体系\n" + ("Prometheus + Grafana 全链路监控，末尾标识TAIL-4。" * 300),
        ])
        res = extract_leaf_unit_existing_contents(chapter_md, outline_node)
        self.assertTrue(res["can_leaf_rewrite"])
        self.assertEqual(res["matched_count"], 4)
        self.assertEqual(res["total_count"], 4)
        self.assertIn("面向全市政务云", res["preamble"])
        self.assertIn("5000 QPS", res["by_index"][1])
        self.assertIn("末尾标识TAIL-4", res["by_index"][3])

    def test_resolve_target_subsection_units_explicit_and_natural_language(self) -> None:
        outline_node = {
            "id": "ch_1",
            "title": "第一章 核心技术方案",
            "children": [
                {"id": "s1", "title": "1.1 系统总体架构", "children": []},
                {"id": "s2", "title": "1.2 高并发处理引擎", "children": []},
                {"id": "s3", "title": "1.3 数据安全防护", "children": []},
                {"id": "s4", "title": "1.4 监控运维体系", "children": []},
            ],
        }

        # 1) 显式 target_sub_node_ids 多选：按大纲顺序返回且 source == "explicit"
        r_exp = resolve_target_subsection_units(
            outline_node,
            target_sub_node_ids=["s3", "s1", "  "],
            revision_instruction="",
        )
        self.assertTrue(r_exp["is_targeted"])
        self.assertEqual(r_exp["source"], "explicit")
        self.assertEqual(r_exp["target_sub_node_ids"], ["s1", "s3"])
        self.assertEqual([u["title"] for u in r_exp["target_units"]], ["1.1 系统总体架构", "1.3 数据安全防护"])

        # 2) 自然语言多小节编号识别（含“分别”不误判为分值单位）
        r_nl = resolve_target_subsection_units(
            outline_node,
            revision_instruction="重写 1.1 和 1.3，分别补充量化指标",
        )
        self.assertTrue(r_nl["is_targeted"])
        self.assertEqual(r_nl["source"], "natural_language")
        self.assertEqual(r_nl["target_sub_node_ids"], ["s1", "s3"])

        # 3) 中文/数字序号小节识别（第2小节和第4小节 / 第二小节）
        r_ord = resolve_target_subsection_units(
            outline_node,
            revision_instruction="只改第2小节和第4小节，补充压测数据",
        )
        self.assertTrue(r_ord["is_targeted"])
        self.assertEqual(r_ord["source"], "natural_language")
        self.assertEqual(r_ord["target_sub_node_ids"], ["s2", "s4"])

        r_cn_ord = resolve_target_subsection_units(
            outline_node,
            revision_instruction="把第二小节补充详细一点，其他不动",
        )
        self.assertTrue(r_cn_ord["is_targeted"])
        self.assertEqual(r_cn_ord["target_sub_node_ids"], ["s2"])

        # 4) 核心小节标题识别（无编号纯标题词 >= 3 字）
        r_title = resolve_target_subsection_units(
            outline_node,
            revision_instruction="将高并发处理引擎和数据安全防护补充国密与QPS指标",
        )
        self.assertTrue(r_title["is_targeted"])
        self.assertEqual(r_title["target_sub_node_ids"], ["s2", "s3"])

        # 5) 参数数值、标准号、版本号、文件页码/条款 绝不误判为小节编号
        for non_target_instr in (
            "响应时间 <= 1.2 秒，吞吐量不低于 1.3 万 TPS，可用性 99.9%",
            "预算控制在 1.2 万元，工期 1.1 天，每项加 1.3 分，耗时不超过 1.4 小时",
            "严格遵循 GB/T 1.1、ISO 1.2、v1.3 标准，参照《招标文件v1.2.pdf》第12页第1.3条补充说明",
        ):
            r_param = resolve_target_subsection_units(
                outline_node,
                revision_instruction=non_target_instr,
            )
            self.assertFalse(r_param["is_targeted"], f"误触发参数数值: {non_target_instr}")
            self.assertEqual(r_param["target_sub_node_ids"], [])
            self.assertEqual(r_param["source"], "none")

        # 6) 含全章词（整章/全文/所有小节等）或命中全部小节时返回 is_targeted=False
        for whole_instr in (
            "整章重写 1.1 和 1.3，统一补充量化指标",
            "全文重写并覆盖 1.2 节指标",
            "更新所有小节的数据口径",
            "把 1.1、1.2、1.3、1.4 全部重写一遍",
        ):
            r_whole = resolve_target_subsection_units(
                outline_node,
                revision_instruction=whole_instr,
            )
            self.assertFalse(r_whole["is_targeted"], f"全章指令不应走局部定向: {whole_instr}")
            self.assertEqual(r_whole["source"], "none")

        # 7) 三级嵌套大纲：支持 parent_id 展开与三级编号/标题精准命中
        nested_node = {
            "id": "ch_2",
            "title": "第二章 平台设计",
            "children": [
                {
                    "id": "g_2_1",
                    "title": "2.1 数据处理",
                    "children": [
                        {"id": "n_2_1_1", "title": "2.1.1 采集子系统", "children": []},
                        {"id": "n_2_1_2", "title": "2.1.2 治理引擎", "children": []},
                    ],
                },
                {"id": "n_2_2", "title": "2.2 验收标准", "children": []},
            ],
        }
        r_nested_nl = resolve_target_subsection_units(
            nested_node,
            revision_instruction="把 2.1.1 采集子系统和 2.2 验收标准补充详细一点，其他不动",
        )
        self.assertTrue(r_nested_nl["is_targeted"])
        self.assertEqual(r_nested_nl["target_sub_node_ids"], ["n_2_1_1", "n_2_2"])

        r_parent_exp = resolve_target_subsection_units(
            nested_node,
            target_sub_node_ids=["g_2_1"],
        )
        self.assertTrue(r_parent_exp["is_targeted"])
        self.assertEqual(r_parent_exp["source"], "explicit")
        self.assertEqual(r_parent_exp["target_sub_node_ids"], ["n_2_1_1", "n_2_1_2"])


class TestScopedOutlineAndContentEndToEnd(unittest.IsolatedAsyncioTestCase):
    """任务 2 & 3：端到端测试指定文件页码生成大纲/正文、长章逐节重写、分块扩写、单小节与流水线基线透传。"""

    async def asyncSetUp(self) -> None:
        self._orig_env = os.environ.copy()
        self._tmp_dir = tempfile.TemporaryDirectory()
        root = Path(self._tmp_dir.name)

        os.environ["BMP_DEBUG"] = "false"
        os.environ["BMP_DB_TYPE"] = "sqlite"
        os.environ["BMP_DATA_DIR"] = str(root)
        os.environ["BMP_SQLITE_PATH"] = str(root / "test_scope_baseline.db")
        os.environ["BMP_AUTH_ENABLED"] = "false"
        os.environ["BMP_DISABLE_NEWS_SCHEDULER"] = "1"

        await close_db()
        reset_settings()
        auth_router.reset_login_rate_limits()
        TaskManager._instance = None
        generate_router._ACTIVE_CHAPTER_SYNC_GEN.clear()
        generate_router._ACTIVE_SUBSECTION_SYNC_GEN.clear()
        await init_db()
        async with async_session()() as db:
            await seed_rbac_defaults(db)

        self.client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://testserver",
        )

    async def asyncTearDown(self) -> None:
        tm = TaskManager.instance()
        for tid in list(tm._tasks.keys()):
            tm.cancel_task(tid)
        if tm._background_tasks:
            await asyncio.gather(*list(tm._background_tasks), return_exceptions=True)
        await self.client.aclose()
        generate_router._ACTIVE_CHAPTER_SYNC_GEN.clear()
        generate_router._ACTIVE_SUBSECTION_SYNC_GEN.clear()
        await close_db()
        TaskManager._instance = None
        os.environ.clear()
        os.environ.update(self._orig_env)
        reset_settings()
        auth_router.reset_login_rate_limits()
        self._tmp_dir.cleanup()

    async def _create_project_with_multi_docs(self, name: str = "多文件范围基线测试项目") -> str:
        main_pdf_content = "\n".join([
            "[[P:1]]",
            "第一章 招标公告",
            "项目名称：智慧城市一网统管平台建设项目",
            "项目编号：ZC-2026-8801",
            "[[P:12]]",
            "第三章 核心性能指标",
            "★系统并发能力不低于 12000 QPS，核心接口 P99 响应时间 ≤ 80ms。",
            "[[P:13]]",
            "★数据库主备切换 RTO ≤ 15 秒，RPO = 0。",
            "[[P:30]]",
            "一、总体架构设计要求",
            "1.1 云原生微服务底座",
            "1.2 多级级联数据总线",
            "[[P:31]]",
            "二、核心业务子系统要求",
            "2.1 城市态势感知中心",
            "2.2 应急联动指挥调度",
            "[[P:32]]",
            "三、安全合规与运维保障要求",
            "3.1 等保三级密码应用",
            "3.2 7x24 驻场运维体系",
            "[[P:45]]",
            "第六章 投标文件格式",
            "附件一 投标函",
            "附件二 开标一览表",
            "附件三 分项报价表",
            "附件四 法定代表人身份证明",
        ])
        attach_pdf_content = "\n".join([
            "[[P:1]]",
            "附件1 硬件设备清单",
            "GPU 推理服务器 16 台。",
            "[[P:8]]",
            "专项接口对接规范",
            "所有对外 API 须遵循 GB/T 35273-2020 与国密 SM2/SM4 签名加密标准。",
        ])
        async with async_session()() as db:
            user = (await db.execute(select(User).limit(1))).scalar_one()
            proj = Project(name=name, user_id=user.id, config={})
            db.add(proj)
            await db.flush()
            d1 = Document(
                project_id=proj.id,
                type=DocumentType.TENDER.value,
                file_path="/tmp/招标文件.pdf",
                original_name="招标文件.pdf",
                parsed_content=main_pdf_content,
                doc_metadata={"page_count": 45},
            )
            d2 = Document(
                project_id=proj.id,
                type=DocumentType.TENDER.value,
                file_path="/tmp/附件2-接口规范.pdf",
                original_name="附件2-接口规范.pdf",
                parsed_content=attach_pdf_content,
                doc_metadata={"page_count": 8},
            )
            db.add_all([d1, d2])
            await db.commit()
            return str(proj.id)

    async def _poll_task(self, task_id: str, timeout_s: float = 10.0) -> dict:
        deadline = asyncio.get_running_loop().time() + timeout_s
        while asyncio.get_running_loop().time() < deadline:
            resp = await self.client.get(f"/api/generate/task/{task_id}")
            self.assertEqual(resp.status_code, 200, resp.text)
            data = resp.json()
            if data.get("status") in ("completed", "failed", "cancelled"):
                return data
            await asyncio.sleep(0.05)
        self.fail(f"任务超时: {task_id}")

    async def test_first_time_outline_with_scoped_page_headings_and_not_marked_rewrite(self) -> None:
        pid = await self._create_project_with_multi_docs("首次大纲指定页码标题测试")
        captured_calls: list[list[dict[str, Any]]] = []

        class _ScopedOutlineLLM:
            default_model = "mock-scoped-outline"

            async def collect_json(self, *, messages, temperature=None, max_tokens=None):
                captured_calls.append(messages)
                sys_msg = messages[0]["content"]
                if "一级目录" in sys_msg:
                    return {
                        "chapters": [
                            {"title": "一、总体架构设计要求", "chapter_type": "tech"},
                            {"title": "二、核心业务子系统要求", "chapter_type": "tech"},
                            {"title": "三、安全合规与运维保障要求", "chapter_type": "service"},
                        ]
                    }
                return {
                    "children": [
                        {"title": "子模块A", "children": []},
                        {"title": "子模块B", "children": []},
                    ]
                }

        with patch.object(generate_router, "get_agent_llm", new=AsyncMock(return_value=_ScopedOutlineLLM())):
            resp = await self.client.post(
                f"/api/generate/{pid}/outline?mode=aligned",
                json={"feedback": "请按《招标文件.pdf》第30页至第32页的标题作为大纲"},
            )
            self.assertEqual(resp.status_code, 200, resp.text)
            body = resp.json()
            # 首次无旧大纲：is_rewrite 必须为 False，文案为生成而非重写
            self.assertFalse(body["rewritten"])
            self.assertIn("大纲生成任务已提交", body["message"])

            task_data = await self._poll_task(body["task_id"])
            self.assertEqual(task_data["status"], "completed", task_data)
            self.assertTrue(task_data["result"]["success"], task_data)

        # 验证 Step1 Prompt 收到指定文件第30-32页原文与提取出的标题，且禁用默认附件格式锁定
        step1_msgs = captured_calls[0]
        step1_joined = "\n".join(m["content"] for m in step1_msgs)
        self.assertIn("严格按用户指定文件/页码范围的章节标题构建大纲", step1_msgs[0]["content"])
        self.assertIn("=== 文件：招标文件.pdf ===", step1_joined)
        self.assertIn("[第 30 页]", step1_joined)
        self.assertIn("[第 32 页]", step1_joined)
        self.assertIn("一、总体架构设计要求", step1_joined)
        self.assertIn("二、核心业务子系统要求", step1_joined)
        self.assertIn("三、安全合规与运维保障要求", step1_joined)

        ol = (await self.client.get(f"/api/generate/{pid}/outline")).json()["outline"]
        self.assertEqual(
            [c["title"] for c in ol["chapters"]],
            ["一、总体架构设计要求", "二、核心业务子系统要求", "三、安全合规与运维保障要求"],
        )
        self.assertTrue(ol.get("scoped_outline_applied"))

    async def test_incremental_outline_edit_gets_tender_context_and_fallback_preserves_stable_ids(self) -> None:
        corpus = format_multi_doc_tender_text([
            {
                "doc_id": "d1",
                "file_name": "招标文件.pdf",
                "text": "\n".join([
                    "[[P:30]]",
                    "一、总体架构设计",
                    "1.1 云原生底座",
                    "[[P:31]]",
                    "二、灾备与安全方案",
                    "2.1 双活容灾",
                    "[[P:40]]",
                    "第六章 投标文件格式",
                    "附件一 投标函",
                    "附件二 开标一览表",
                ]),
            }
        ])

        # (A) 指定页码改大纲：Prompt 必须包含指定页码原文与提取标题（不再是 0 字符招标原文）
        shell_baseline = [
            {"id": "nid_f1", "title": "附件一 投标函", "level": 1, "chapter_type": "form", "children": []},
            {"id": "nid_f2", "title": "附件二 开标一览表", "level": 1, "chapter_type": "form", "children": []},
        ]
        ctx_scoped = build_outline_context(
            corpus,
            feedback="把当前附件大纲改为按《招标文件.pdf》第30页至第31页的标题作为大纲",
        )
        inc_msgs_scoped = _build_incremental_edit_messages(
            ctx_scoped,
            "aligned",
            feedback="把当前附件大纲改为按《招标文件.pdf》第30页至第31页的标题作为大纲",
            baseline_chapters=shell_baseline,
        )
        self.assertEqual(len(inc_msgs_scoped), 2)
        self.assertIn("零散表单附件空壳", inc_msgs_scoped[0]["content"])
        self.assertIn("[第 30 页]", inc_msgs_scoped[1]["content"])
        self.assertIn("一、总体架构设计", inc_msgs_scoped[1]["content"])
        self.assertIn("二、灾备与安全方案", inc_msgs_scoped[1]["content"])

        # (B) 未指定页码的普通改大纲：Prompt 也必须包含关键词召回原文 + format_section
        ctx_kw = build_outline_context(corpus, feedback="请根据招标文件补充双活容灾和云原生底座小节")
        inc_msgs_kw = _build_incremental_edit_messages(
            ctx_kw,
            "aligned",
            feedback="请根据招标文件补充双活容灾和云原生底座小节",
            baseline_chapters=shell_baseline,
        )
        self.assertEqual(len(inc_msgs_kw), 2)
        self.assertIn("双活容灾", inc_msgs_kw[1]["content"])
        self.assertIn("附件一 投标函", inc_msgs_kw[1]["content"])

        # (C) 增量编辑抛异常降级到分步生成 -> 返回大纲仍复用既有稳定 node_id，不脱钩已写正文
        baseline_with_stable_ids = [
            {"id": "stable_tech_id", "title": "第一章 总体技术方案", "level": 1, "chapter_type": "tech", "children": []},
            {"id": "stable_srv_id", "title": "第二章 售后服务保障", "level": 1, "chapter_type": "service", "children": []},
        ]

        def fallback_handler(messages: list[dict[str, Any]], call_no: int, _kwargs: dict[str, Any]) -> dict[str, Any]:
            if call_no == 1:
                raise RuntimeError("模拟增量编辑偶发 JSON 解析异常")
            sys_msg = messages[0]["content"]
            if "一级目录" in sys_msg:
                return {
                    "chapters": [
                        {"title": "第一章 总体技术方案", "chapter_type": "tech"},
                        {"title": "第二章 售后服务保障", "chapter_type": "service"},
                        {"title": "第三章 应急预案", "chapter_type": "impl"},
                    ]
                }
            return {"children": [{"title": "子节1", "children": []}]}

        res = await OutlineGenSkill().execute(
            SkillContext(
                project_id="proj-fallback-id",
                db=None,
                llm=_ScriptedLLM(fallback_handler),
                parameters={
                    "mode": "aligned",
                    "document_text": corpus,
                    "feedback": "新增第三章应急预案，其余保留",
                    "current_outline": baseline_with_stable_ids,
                },
            )
        )
        self.assertTrue(res.success, res.error)
        chs = res.data["outline"]["chapters"]
        self.assertEqual(chs[0]["id"], "stable_tech_id")
        self.assertEqual(chs[1]["id"], "stable_srv_id")
        self.assertEqual(chs[2]["title"], "第三章 应急预案")

    async def test_long_multi_subsection_chapter_revision_stays_leaf_stream_without_truncation(self) -> None:
        pid = await self._create_project_with_multi_docs("长章逐节重写保护测试")
        nodes = [
            {
                "id": "nid_long",
                "title": "第三章 核心技术方案",
                "level": 1,
                "chapter_type": "tech",
                "children": [
                    {"id": "sub_1", "title": "1.1 总体架构设计", "level": 2, "children": []},
                    {"id": "sub_2", "title": "1.2 高并发处理引擎", "level": 2, "children": []},
                    {"id": "sub_3", "title": "1.3 数据安全防护", "level": 2, "children": []},
                    {"id": "sub_4", "title": "1.4 运维监控与容灾", "level": 2, "children": []},
                ],
            }
        ]
        await self.client.put(f"/api/generate/{pid}/outline", json={"nodes": nodes})
        ol_resp = (await self.client.get(f"/api/generate/{pid}/outline")).json()
        ch_meta = (ol_resp.get("score_mapping") or {}).get("chapters") or {}
        cid = next(str(k) for k, v in ch_meta.items() if isinstance(v, dict) and v.get("node_id") == "nid_long")

        # 构造 >16,000 字长章（远超旧版 12,000 字截断线）
        old_content = "\n\n".join([
            "本章前言：严格保护的章节导语。",
            "## 1.1 总体架构设计\n" + ("1.1架构旧稿核心段落。" * 350) + "【SUB1-KEEP】",
            "## 1.2 高并发处理引擎\n" + ("1.2引擎旧稿：当前支持 5000 QPS。" * 260) + "【SUB2-OLD】",
            "## 1.3 数据安全防护\n" + ("1.3安全旧稿国密SM4实现。" * 320) + "【SUB3-KEEP】",
            "## 1.4 运维监控与容灾\n" + ("1.4容灾旧稿双活巡检体系。" * 320) + "【SUB4-TAIL-KEEP】",
        ])
        self.assertGreater(len(old_content), 16000)
        await self.client.put(f"/api/generate/{pid}/content/{cid}", json={"content": old_content})

        leaf_prompts: list[tuple[str, str]] = []

        class _LeafRewriteGateway:
            default_model = "mock-leaf-rewrite"

            async def stream_chat(self, *, messages, max_tokens=2048, temperature=None):
                sys_m = messages[0]["content"]
                usr_m = messages[1]["content"]
                leaf_prompts.append((sys_m, usr_m))
                if "本次仅撰写「1.1 总体架构设计」" in sys_m:
                    yield "1.1修订保留内容：沿用全部架构设计并保留【SUB1-KEEP】核心技术细节。"
                elif "本次仅撰写「1.2 高并发处理引擎」" in sys_m:
                    yield "1.2按第12页升级内容：核心并发能力升级至 12000 QPS，P99 ≤ 80ms。"
                elif "本次仅撰写「1.3 数据安全防护」" in sys_m:
                    yield "1.3修订保留内容：沿用全部安全设计并保留【SUB3-KEEP】加密体系。"
                else:
                    yield "1.4修订保留内容：沿用全部运维容灾方案并保留【SUB4-TAIL-KEEP】与 RTO ≤ 15 秒指标。"

        with patch.object(generate_router, "get_agent_llm", new=AsyncMock(return_value=_LeafRewriteGateway())):
            resp = await self.client.post(
                f"/api/generate/{pid}/content/stream/{cid}",
                json={
                    "mode": "C",
                    "use_existing_content": True,
                    "revision_instruction": "参照《招标文件.pdf》第12页至第13页对整章补充 12000 QPS 并发能力与 RTO ≤ 15 秒容灾量化指标，各小节保持原有架构核心内容不变",
                },
            )
            self.assertEqual(resp.status_code, 200, resp.text)
            # 消费完 SSE 流
            _ = resp.text

        # 验证保持了逐节流式重写（调用 4 次，而非坍缩为 1 次 12,000 字截断调用）
        self.assertEqual(len(leaf_prompts), 4)
        # 验证第 4 节（位于原稿 15,000+ 字符后）拿到了自身完整旧稿、未涉及小节保留指令及第 12-13 页指定原文
        self.assertIn("【SUB1-KEEP】", leaf_prompts[0][1])
        self.assertIn("【SUB2-OLD】", leaf_prompts[1][1])
        self.assertIn("[第 12 页]", leaf_prompts[1][1])
        self.assertIn("12000 QPS", leaf_prompts[1][1])
        self.assertIn("【SUB4-TAIL-KEEP】", leaf_prompts[3][1])
        self.assertIn("若修改建议未涉及本小节", leaf_prompts[3][0])

        saved = (await self.client.get(f"/api/generate/{pid}/content/{cid}")).json()["chapter"]["content"]
        self.assertIn("本章前言：严格保护的章节导语。", saved)
        self.assertIn("【SUB1-KEEP】", saved)
        self.assertIn("12000 QPS", saved)
        self.assertIn("【SUB3-KEEP】", saved)
        self.assertIn("【SUB4-TAIL-KEEP】", saved)

    async def test_content_expand_chunks_long_text_and_injects_scoped_pages(self) -> None:
        pid = await self._create_project_with_multi_docs("长章分块精修与指定页码测试")
        nodes = [{"id": "nid_exp", "title": "第一章 技术方案", "level": 1, "children": []}]
        await self.client.put(f"/api/generate/{pid}/outline", json={"nodes": nodes})
        ch_meta = ((await self.client.get(f"/api/generate/{pid}/outline")).json().get("score_mapping") or {}).get("chapters") or {}
        cid = next(str(k) for k, v in ch_meta.items() if isinstance(v, dict) and v.get("node_id") == "nid_exp")

        long_chapter = "\n\n".join([
            f"## {i}.1 技术模块{i}\n" + (f"模块{i}详细技术说明内容与参数配置。" * 190)
            for i in range(1, 6)
        ]) + "\n\n【末段核心保真标记-END-CHUNK-OK】"
        self.assertGreater(len(long_chapter), 14000)
        await self.client.put(f"/api/generate/{pid}/content/{cid}", json={"content": long_chapter})

        expand_calls: list[list[dict[str, Any]]] = []

        class _ExpandGateway:
            default_model = "mock-expand"

            async def collect_json(self, *, messages, temperature=None, max_tokens=None):
                expand_calls.append(messages)
                idx = len(expand_calls)
                user_txt = messages[1]["content"]
                tail_keep = "【末段核心保真标记-END-CHUNK-OK】" if "【末段核心保真标记-END-CHUNK-OK】" in user_txt else ""
                return {
                    "content": f"【已精修分块{idx}】{tail_keep}",
                    "changes_summary": f"精修第{idx}块",
                }

        with patch.object(generate_router, "get_agent_llm", new=AsyncMock(return_value=_ExpandGateway())):
            resp = await self.client.post(
                f"/api/generate/{pid}/content/{cid}/expand",
                json={
                    "mode": "quantify",
                    "instruction": "对照《招标文件.pdf》第12页至第13页补齐并发与容灾量化指标",
                    "target_words": 15000,
                },
            )
            self.assertEqual(resp.status_code, 200, resp.text)
            body = resp.json()
            self.assertTrue(body["success"], body)

        # 验证自动分块（>=3块）且未丢尾部，且每块均带入了指定第12-13页原文
        self.assertGreaterEqual(len(expand_calls), 3)
        self.assertIn("[第 12 页]", expand_calls[0][1]["content"])
        self.assertIn("12000 QPS", expand_calls[0][1]["content"])
        self.assertIn("【末段核心保真标记-END-CHUNK-OK】", body["data"]["revised"])

    async def test_single_subsection_recalls_subtitle_scoped_page_and_20k_existing_limit(self) -> None:
        pid = await self._create_project_with_multi_docs("单小节范围召回与2万字旧稿测试")
        nodes = [
            {
                "id": "nid_s",
                "title": "第四章 系统集成与接口设计",
                "level": 1,
                "children": [
                    {"id": "sub_a", "title": "4.1 接口安全加密规范", "level": 2, "children": []},
                    {"id": "sub_b", "title": "4.2 运维保障机制", "level": 2, "children": []},
                ],
            }
        ]
        await self.client.put(f"/api/generate/{pid}/outline", json={"nodes": nodes})
        ch_meta = ((await self.client.get(f"/api/generate/{pid}/outline")).json().get("score_mapping") or {}).get("chapters") or {}
        cid = next(str(k) for k, v in ch_meta.items() if isinstance(v, dict) and v.get("node_id") == "nid_s")

        # 构造 15,000 字旧小节正文（超过旧 10,000 字截断上限，验证 20,000 上限保留尾部）
        long_sub_a = ("4.1旧小节安全规范详细描述。" * 950) + "【SUB-A-15K-TAIL】"
        self.assertGreater(len(long_sub_a), 12000)
        await self.client.put(
            f"/api/generate/{pid}/content/{cid}",
            json={"content": f"## 4.1 接口安全加密规范\n{long_sub_a}\n\n## 4.2 运维保障机制\n4.2原稿不动。"},
        )

        captured_prompts: list[str] = []

        class _SubGateway:
            default_model = "mock-sub"

            async def stream_chat(self, *, messages, max_tokens=2048, temperature=None):
                captured_prompts.append(messages[1]["content"])
                yield "4.1更新后内容：严格遵循 GB/T 35273-2020 与国密 SM2/SM4 加密规范。"

        with patch.object(generate_router, "get_agent_llm", new=AsyncMock(return_value=_SubGateway())):
            r1 = await self.client.post(
                f"/api/generate/{pid}/content/{cid}/subsection/sub_a/generate",
                json={
                    "mode": "C",
                    "revision_instruction": "参照《附件2-接口规范.pdf》第8页补充国密加密标准",
                },
            )
            self.assertEqual(r1.status_code, 200, r1.text)

            # 无 revision_instruction 但显式 use_existing_content=True 也保留旧小节参考
            r2 = await self.client.post(
                f"/api/generate/{pid}/content/{cid}/subsection/sub_b/generate",
                json={"mode": "A", "use_existing_content": True},
            )
            self.assertEqual(r2.status_code, 200, r2.text)

        self.assertIn("[第 8 页]", captured_prompts[0])
        self.assertIn("GB/T 35273-2020", captured_prompts[0])
        self.assertIn("【SUB-A-15K-TAIL】", captured_prompts[0])
        self.assertIn("4.2原稿不动。", captured_prompts[1])

    async def test_pipeline_content_stage_passes_saved_supplements_and_revisions(self) -> None:
        pid = await self._create_project_with_multi_docs("流水线补充素材与修订历史透传测试")
        nodes = [{"id": "nid_p1", "title": "第一章 技术响应方案", "level": 1, "children": []}]
        await self.client.put(f"/api/generate/{pid}/outline", json={"nodes": nodes})
        ch_meta = ((await self.client.get(f"/api/generate/{pid}/outline")).json().get("score_mapping") or {}).get("chapters") or {}
        cid = next(str(k) for k, v in ch_meta.items() if isinstance(v, dict) and v.get("node_id") == "nid_p1")

        # 预先保存本章 supplement 与 revision_history 到 Project.config
        async with async_session()() as db:
            proj = (await db.execute(select(Project).where(Project.id == pid))).scalar_one()
            generate_router._set_chapter_supplement(
                proj,
                cid,
                "【专属补充素材】对照《招标文件.pdf》第12页突出自研分布式调度引擎。",
            )
            generate_router._append_chapter_revision(proj, cid, "【历史修订约束】必须附带压测数据对比表")
            await db.commit()

        captured_user_prompts: list[str] = []

        class _PipeContentLLM:
            default_model = "mock-pipe-content"

            async def collect_json(self, *, messages, temperature=None, max_tokens=None):
                captured_user_prompts.append(messages[1]["content"])
                return {"content": "流水线生成的完整技术响应方案正文，包含分布式调度引擎与压测对比表。", "word_count": 38}

        from core.skill_engine.registry import SkillRegistry

        SkillRegistry.instance().register(ContentGenSkill)
        with patch(
            "services.generate.skills.multi_agent_pipeline_skill.MultiAgentPipelineSkill._resolve_stage_llm",
            new=AsyncMock(return_value=_PipeContentLLM()),
        ):
            async with async_session()() as db:
                pipe = MultiAgentPipelineSkill()
                stage_res = await pipe._execute_stage(
                    {"id": "content", "name": "正文生成", "skill": "content_gen"},
                    SkillContext(
                        project_id=pid,
                        db=db,
                        llm=_PipeContentLLM(),
                        parameters={
                            "project_id": pid,
                            "mode": "C",
                            "commit_each_stage": False,
                        },
                    ),
                    {},
                )
                self.assertTrue(stage_res["success"], stage_res)

        self.assertEqual(len(captured_user_prompts), 1)
        self.assertIn("【专属补充素材】", captured_user_prompts[0])
        self.assertIn("【历史修订约束】必须附带压测数据对比表", captured_user_prompts[0])
        self.assertIn("[第 12 页]", captured_user_prompts[0])
        self.assertIn("12000 QPS", captured_user_prompts[0])

    async def test_non_streaming_content_gen_skill_keeps_sectioned_leaf_rewrite_for_long_chapter(self) -> None:
        outline_node = {
            "id": "n_sync",
            "title": "第二章 平台架构与性能设计",
            "chapter_type": "tech",
            "children": [
                {"id": "s1", "title": "2.1 微服务架构", "children": []},
                {"id": "s2", "title": "2.2 高可用集群", "children": []},
                {"id": "s3", "title": "2.3 灾备切换策略", "children": []},
            ],
        }
        old_md = "\n\n".join([
            "前言段落：保持不丢失。",
            "## 2.1 微服务架构\n" + ("微服务旧稿说明。" * 700) + "【SYNC-S1-TAIL】",
            "## 2.2 高可用集群\n" + ("高可用旧稿说明。" * 700) + "【SYNC-S2-TAIL】",
            "## 2.3 灾备切换策略\n" + ("灾备旧稿说明。" * 700) + "【SYNC-S3-TAIL】",
        ])
        self.assertGreater(len(old_md), 14000)

        seen_calls: list[str] = []

        def _sync_handler(messages: list[dict[str, Any]], _call_no: int, _kwargs: dict[str, Any]) -> dict[str, Any]:
            sys_m = messages[0]["content"]
            usr_m = messages[1]["content"]
            seen_calls.append(usr_m)
            if "本次仅撰写「2.1 微服务架构」" in sys_m:
                return {"content": "2.1微调结果，保留【SYNC-S1-TAIL】与服务网格治理设计。"}
            if "本次仅撰写「2.2 高可用集群」" in sys_m:
                return {"content": "2.2按意见升级结果，双活集群吞吐量达 15000 TPS，保留【SYNC-S2-TAIL】。"}
            return {"content": "2.3保留结果，沿用原稿RTO指标并保留【SYNC-S3-TAIL】。"}

        res = await ContentGenSkill().execute(
            SkillContext(
                project_id="proj-sync-leaf",
                db=None,
                llm=_ScriptedLLM(_sync_handler),
                parameters={
                    "mode": "C",
                    "chapter_title": "第二章 平台架构与性能设计",
                    "chapter_outline": outline_node,
                    "existing_content": old_md,
                    "revision_instruction": "对整章补充 15000 TPS 双活集群吞吐量与容灾量化表述，原有各节架构核心内容保持不变",
                },
            )
        )
        self.assertTrue(res.success, res.error)
        self.assertEqual(len(seen_calls), 3)
        self.assertIn("【SYNC-S1-TAIL】", seen_calls[0])
        self.assertIn("【SYNC-S2-TAIL】", seen_calls[1])
        self.assertIn("【SYNC-S3-TAIL】", seen_calls[2])
        content = res.data["content"]
        self.assertIn("前言段落：保持不丢失。", content)
        self.assertIn("【SYNC-S1-TAIL】", content)
        self.assertIn("15000 TPS", content)
        self.assertIn("【SYNC-S3-TAIL】", content)

    @staticmethod
    def _parse_sse_events(raw_sse: str) -> list[dict[str, Any]]:
        events: list[dict[str, Any]] = []
        for line in raw_sse.splitlines():
            s = line.strip()
            if not s.startswith("data:"):
                continue
            payload = s[5:].strip()
            if not payload:
                continue
            events.append(json.loads(payload))
        return events

    async def test_stream_targeted_multi_subsection_explicit_and_natural_language(self) -> None:
        pid = await self._create_project_with_multi_docs("多小节定向重写端到端测试")
        nodes = [
            {
                "id": "nid_multi",
                "title": "第一章 核心技术方案",
                "level": 1,
                "chapter_type": "tech",
                "children": [
                    {"id": "s1", "title": "1.1 系统总体架构", "level": 2, "children": []},
                    {"id": "s2", "title": "1.2 高并发处理引擎", "level": 2, "children": []},
                    {"id": "s3", "title": "1.3 数据安全防护", "level": 2, "children": []},
                ],
            }
        ]
        await self.client.put(f"/api/generate/{pid}/outline", json={"nodes": nodes})
        ch_meta = ((await self.client.get(f"/api/generate/{pid}/outline")).json().get("score_mapping") or {}).get("chapters") or {}
        cid = next(str(k) for k, v in ch_meta.items() if isinstance(v, dict) and v.get("node_id") == "nid_multi")

        untouched_preamble = "本章前言：严禁改动的原始导语（含特异标记 PREAMBLE-VERBATIM-001）。"
        untouched_s2_block = (
            "## 1.2 高并发处理引擎\n"
            "【UNTOUCHED-1.2-START】本小节逐字锁定，含特定标点与数值 5000 QPS / P99=95ms，严禁任何字符变化！【UNTOUCHED-1.2-END】"
        )
        initial_md = "\n\n".join([
            untouched_preamble,
            "## 1.1 系统总体架构\n1.1原始架构草稿内容（OLD-S1-TEXT）。",
            untouched_s2_block,
            "## 1.3 数据安全防护\n1.3原始安全草稿内容（OLD-S3-TEXT）。",
        ])
        await self.client.put(f"/api/generate/{pid}/content/{cid}", json={"content": initial_md})

        # ── 场景 A：显式 target_sub_node_ids=["s1", "s3"] 定向重写 1.1 和 1.3 ──
        calls_a: list[tuple[str, str]] = []

        class _TargetedStreamGatewayA:
            default_model = "mock-targeted-stream-a"

            async def stream_chat(self, *, messages, max_tokens=2048, temperature=None):
                sys_m = messages[0]["content"]
                usr_m = messages[1]["content"]
                calls_a.append((sys_m, usr_m))
                if "本次仅撰写「1.1 系统总体架构」" in sys_m:
                    yield "1.1定向重写新稿：云原生多活微服务架构，并发支撑 12000 QPS，P99 ≤ 80ms（NEW-S1-A）。"
                elif "本次仅撰写「1.3 数据安全防护」" in sys_m:
                    yield "1.3定向重写新稿：国密 SM2/SM4 全链路加密与双活容灾 RTO ≤ 15 秒（NEW-S3-A）。"
                else:
                    raise AssertionError(f"不应调用未选中小节: {sys_m[:120]}")

        with patch.object(generate_router, "get_agent_llm", new=AsyncMock(return_value=_TargetedStreamGatewayA())):
            resp_a = await self.client.post(
                f"/api/generate/{pid}/content/stream/{cid}",
                json={
                    "mode": "C",
                    "target_sub_node_ids": ["s3", "s1"],
                    "use_existing_content": True,
                    "current_content": initial_md,
                    "revision_instruction": "参照《招标文件.pdf》第12页至第13页补充并发与容灾量化指标",
                },
            )
            self.assertEqual(resp_a.status_code, 200, resp_a.text)
            events_a = self._parse_sse_events(resp_a.text)

        # 断言 LLM 仅被调用 2 次（1.1 与 1.3），绝不调用 1.2
        self.assertEqual(len(calls_a), 2)
        self.assertIn("OLD-S1-TEXT", calls_a[0][1])
        self.assertIn("[第 12 页]", calls_a[0][1])
        self.assertIn("12000 QPS", calls_a[0][1])
        self.assertIn("OLD-S3-TEXT", calls_a[1][1])
        self.assertIn("[第 13 页]", calls_a[1][1])

        # 断言 SSE 进度事件、逐小节实时 replace 完整章节快照与 done 元数据
        progress_msgs_a = [str(ev.get("progress_message") or "") for ev in events_a if ev.get("progress_message")]
        self.assertTrue(any("1/2" in m and "1.1 系统总体架构" in m for m in progress_msgs_a), progress_msgs_a)
        self.assertTrue(any("2/2" in m and "1.3 数据安全防护" in m for m in progress_msgs_a), progress_msgs_a)
        replace_events_a = [ev for ev in events_a if ev.get("replace") and isinstance(ev.get("content"), str)]
        self.assertEqual(len(replace_events_a), 2)
        # 第 1 个小节完成后即实时推送完整章节快照（1.1 已更新，1.2 未变，1.3 仍保持旧稿）
        self.assertIn("NEW-S1-A", replace_events_a[0]["content"])
        self.assertIn(untouched_s2_block, replace_events_a[0]["content"])
        self.assertIn("OLD-S3-TEXT", replace_events_a[0]["content"])
        # 按前端 streamChapterPost 消费协议（replace 整章替换 / chunk 累加）还原最终展示正文
        streamed_content_a = ""
        for ev in events_a:
            if ev.get("replace") and isinstance(ev.get("content"), str):
                streamed_content_a = ev["content"]
            elif isinstance(ev.get("content"), str):
                streamed_content_a += ev["content"]
        done_ev_a = next((ev for ev in events_a if ev.get("done")), None)
        self.assertIsNotNone(done_ev_a)
        self.assertEqual(done_ev_a["targeted_subsections"], ["s1", "s3"])
        self.assertEqual(done_ev_a["targeted_source"], "explicit")

        ch_after_a = (await self.client.get(f"/api/generate/{pid}/content/{cid}")).json()["chapter"]
        saved_a = ch_after_a["content"]
        # SSE 推送拼接后的编辑器内容与 DB 持久化整章内容完全一致（绝不截断为局部 2 节，也不重复拼接）
        self.assertEqual(streamed_content_a, saved_a)
        self.assertIn(untouched_preamble, saved_a)
        self.assertIn(untouched_s2_block, saved_a)
        self.assertEqual(saved_a.count("## 1.2 高并发处理引擎"), 1)
        self.assertIn("NEW-S1-A", saved_a)
        self.assertIn("NEW-S3-A", saved_a)
        self.assertNotIn("OLD-S1-TEXT", saved_a)
        self.assertNotIn("OLD-S3-TEXT", saved_a)
        self.assertEqual(ch_after_a["status"], "generated")
        self.assertTrue(
            any("定向更新 2 个小节前备份" in str(v.get("note") or "") for v in (ch_after_a.get("versions") or [])),
            ch_after_a.get("versions"),
        )
        self.assertTrue(
            any("第12页至第13页" in str(r.get("instruction") or "") for r in (ch_after_a.get("revision_history") or [])),
            ch_after_a.get("revision_history"),
        )

        # ── 场景 B：不传 target_sub_node_ids，纯自然语言点名重写 1.1 和 1.3 ──
        calls_b: list[tuple[str, str]] = []

        class _TargetedStreamGatewayB:
            default_model = "mock-targeted-stream-b"

            async def stream_chat(self, *, messages, max_tokens=2048, temperature=None):
                sys_m = messages[0]["content"]
                usr_m = messages[1]["content"]
                calls_b.append((sys_m, usr_m))
                if "本次仅撰写「1.1 系统总体架构」" in sys_m:
                    yield "1.1自然语言定向重写版（NEW-S1-NL），强化容器编排与服务网格。"
                elif "本次仅撰写「1.3 数据安全防护」" in sys_m:
                    yield "1.3自然语言定向重写版（NEW-S3-NL），严格遵循 GB/T 35273-2020 加密规范。"
                else:
                    raise AssertionError(f"自然语言定向模式不应调用未点名小节: {sys_m[:120]}")

        with patch.object(generate_router, "get_agent_llm", new=AsyncMock(return_value=_TargetedStreamGatewayB())):
            resp_b = await self.client.post(
                f"/api/generate/{pid}/content/stream/{cid}",
                json={
                    "mode": "C",
                    "use_existing_content": True,
                    "revision_instruction": "重写 1.1 和 1.3，参照《附件2-接口规范.pdf》第8页补充国密合规要求，其余不动",
                },
            )
            self.assertEqual(resp_b.status_code, 200, resp_b.text)
            events_b = self._parse_sse_events(resp_b.text)

        self.assertEqual(len(calls_b), 2)
        self.assertIn("[第 8 页]", calls_b[1][1])
        self.assertIn("GB/T 35273-2020", calls_b[1][1])
        done_ev_b = next((ev for ev in events_b if ev.get("done")), None)
        self.assertIsNotNone(done_ev_b)
        self.assertEqual(done_ev_b["targeted_subsections"], ["s1", "s3"])
        self.assertEqual(done_ev_b["targeted_source"], "natural_language")

        saved_b = (await self.client.get(f"/api/generate/{pid}/content/{cid}")).json()["chapter"]["content"]
        self.assertIn(untouched_preamble, saved_b)
        self.assertIn(untouched_s2_block, saved_b)
        self.assertIn("NEW-S1-NL", saved_b)
        self.assertIn("NEW-S3-NL", saved_b)

    async def test_stream_targeted_fill_missing_subsections_and_status_transitions(self) -> None:
        pid = await self._create_project_with_multi_docs("多小节补写缺失小节测试")
        nodes = [
            {
                "id": "nid_fill",
                "title": "第二章 平台架构",
                "level": 1,
                "chapter_type": "tech",
                "children": [
                    {"id": "s1", "title": "1.1 系统总体架构", "level": 2, "children": []},
                    {"id": "s2", "title": "1.2 高并发处理引擎", "level": 2, "children": []},
                    {"id": "s3", "title": "1.3 数据安全防护", "level": 2, "children": []},
                ],
            }
        ]
        await self.client.put(f"/api/generate/{pid}/outline", json={"nodes": nodes})
        ch_meta = ((await self.client.get(f"/api/generate/{pid}/outline")).json().get("score_mapping") or {}).get("chapters") or {}
        cid = next(str(k) for k, v in ch_meta.items() if isinstance(v, dict) and v.get("node_id") == "nid_fill")

        # 1) 空章节先行定向生成 1.1 -> 状态应为 partial
        first_calls: list[str] = []

        class _FillFirstGateway:
            default_model = "mock-fill-1"

            async def stream_chat(self, *, messages, max_tokens=2048, temperature=None):
                first_calls.append(messages[0]["content"])
                yield "1.1首写固定正文（KEEP-S1-VERBATIM），采用分布式云原生底座。"

        with patch.object(generate_router, "get_agent_llm", new=AsyncMock(return_value=_FillFirstGateway())):
            r1 = await self.client.post(
                f"/api/generate/{pid}/content/stream/{cid}",
                json={"mode": "C", "target_sub_node_ids": ["s1"]},
            )
            self.assertEqual(r1.status_code, 200, r1.text)
            _ = r1.text

        self.assertEqual(len(first_calls), 1)
        ch1 = (await self.client.get(f"/api/generate/{pid}/content/{cid}")).json()["chapter"]
        self.assertEqual(ch1["status"], "partial")
        self.assertIn("KEEP-S1-VERBATIM", ch1["content"])

        # 2) 无修改意见（revision_instruction=""）定向补齐缺失的 1.2 和 1.3 -> 仅调用 2 次 LLM，1.1 逐字不变，状态转为 generated
        fill_calls: list[str] = []

        class _FillRestGateway:
            default_model = "mock-fill-rest"

            async def stream_chat(self, *, messages, max_tokens=2048, temperature=None):
                sys_m = messages[0]["content"]
                fill_calls.append(sys_m)
                if "本次仅撰写「1.2 高并发处理引擎」" in sys_m:
                    yield "1.2补写正文：异步事件驱动引擎支撑万级并发请求处理。"
                elif "本次仅撰写「1.3 数据安全防护」" in sys_m:
                    yield "1.3补写正文：等保三级全链路加密与数据脱敏审计体系。"
                else:
                    raise AssertionError(f"不应重新生成已有 1.1: {sys_m[:120]}")

        with patch.object(generate_router, "get_agent_llm", new=AsyncMock(return_value=_FillRestGateway())):
            r2 = await self.client.post(
                f"/api/generate/{pid}/content/stream/{cid}",
                json={
                    "mode": "C",
                    "target_sub_node_ids": ["s2", "s3"],
                    "use_existing_content": True,
                    "current_content": ch1["content"],
                    "revision_instruction": "",
                },
            )
            self.assertEqual(r2.status_code, 200, r2.text)
            _ = r2.text

        self.assertEqual(len(fill_calls), 2)
        ch2 = (await self.client.get(f"/api/generate/{pid}/content/{cid}")).json()["chapter"]
        self.assertEqual(ch2["status"], "generated")
        final_md = ch2["content"]
        self.assertIn("KEEP-S1-VERBATIM", final_md)
        self.assertIn("1.2补写正文", final_md)
        self.assertIn("1.3补写正文", final_md)
        # 验证大纲顺序严格为 1.1 -> 1.2 -> 1.3
        self.assertLess(final_md.index("1.1 系统总体架构"), final_md.index("1.2 高并发处理引擎"))
        self.assertLess(final_md.index("1.2 高并发处理引擎"), final_md.index("1.3 数据安全防护"))

    async def test_sync_generate_chapter_targeted_multi_subsection_preserves_untouched(self) -> None:
        pid = await self._create_project_with_multi_docs("同步接口多小节定向重写测试")
        nodes = [
            {
                "id": "nid_sync_multi",
                "title": "第三章 实施与保障方案",
                "level": 1,
                "chapter_type": "impl",
                "children": [
                    {"id": "s1", "title": "3.1 项目实施计划", "level": 2, "children": []},
                    {"id": "s2", "title": "3.2 质量控制体系", "level": 2, "children": []},
                    {"id": "s3", "title": "3.3 验收交付标准", "level": 2, "children": []},
                ],
            }
        ]
        await self.client.put(f"/api/generate/{pid}/outline", json={"nodes": nodes})
        ch_meta = ((await self.client.get(f"/api/generate/{pid}/outline")).json().get("score_mapping") or {}).get("chapters") or {}
        cid = next(str(k) for k, v in ch_meta.items() if isinstance(v, dict) and v.get("node_id") == "nid_sync_multi")

        untouched_s2 = "## 3.2 质量控制体系\n3.2逐字锁定质量保障原稿（SYNC-KEEP-3.2）。"
        orig_md = "\n\n".join([
            "第三章前言：逐字锁定导语（SYNC-PREAMBLE）。",
            "## 3.1 项目实施计划\n3.1旧稿计划。",
            untouched_s2,
            "## 3.3 验收交付标准\n3.3旧稿标准。",
        ])
        await self.client.put(f"/api/generate/{pid}/content/{cid}", json={"content": orig_md})

        sync_calls: list[str] = []

        def _sync_targeted_handler(messages: list[dict[str, Any]], _call_no: int, _kwargs: dict[str, Any]) -> dict[str, Any]:
            sys_m = messages[0]["content"]
            sync_calls.append(sys_m)
            if "本次仅撰写「3.1 项目实施计划」" in sys_m:
                return {"content": "3.1同步定向新稿：细化 T+15 至 T+60 里程碑交付节点。"}
            if "本次仅撰写「3.3 验收交付标准」" in sys_m:
                return {"content": "3.3同步定向新稿：明确三级验收流程与量化通过指标。"}
            raise AssertionError(f"同步接口定向模式不应调用 3.2: {sys_m[:120]}")

        with patch.object(generate_router, "get_agent_llm", new=AsyncMock(return_value=_ScriptedLLM(_sync_targeted_handler))):
            resp = await self.client.post(
                f"/api/generate/{pid}/content/{cid}?mode=C",
                json={
                    "target_sub_node_ids": ["s1", "s3"],
                    "revision_instruction": "补充量化里程碑与三级验收标准",
                },
            )
            self.assertEqual(resp.status_code, 200, resp.text)
            body = resp.json()
            self.assertTrue(body["success"], body)
            self.assertEqual(body["data"]["targeted_subsections"], ["s1", "s3"])

        self.assertEqual(len(sync_calls), 2)
        ch = (await self.client.get(f"/api/generate/{pid}/content/{cid}")).json()["chapter"]
        self.assertIn("第三章前言：逐字锁定导语（SYNC-PREAMBLE）。", ch["content"])
        self.assertIn(untouched_s2, ch["content"])
        self.assertIn("3.1同步定向新稿", ch["content"])
        self.assertIn("3.3同步定向新稿", ch["content"])
        self.assertTrue(
            any("定向更新 2 个小节前备份" in str(v.get("note") or "") for v in (ch.get("versions") or [])),
            ch.get("versions"),
        )

    async def test_score_coverage_dual_layer_ai_cache_writeback_and_graceful_degrade(self) -> None:
        pid = await self._create_project_with_multi_docs("评分漏项双层AI核对与缓存回写测试")
        scoring_points = [
            {
                "id": "SP-001",
                "category": "技术",
                "item": "信息安全等级保护设计",
                "score": 20,
                "full_score_criteria": "明确等保三级测评、密码应用与安全加固措施",
            },
            {
                "id": "SP-002",
                "category": "团队",
                "item": "拟派项目负责人资历",
                "score": 15,
                "full_score_criteria": "项目经理具备高级职称与同类大型项目经验",
            },
            {
                "id": "SP-003",
                "category": "售后",
                "item": "本地化售后网点证明",
                "score": 10,
                "full_score_criteria": "提供本地常驻服务网点房产证明或租赁合同",
            },
            {
                "id": "SP-004",
                "category": "实施",
                "item": "故障恢复",
                "score": 15,
                "full_score_criteria": "提供双活容灾备份方案与故障恢复演练",
            },
        ]
        scoring_matrix = {
            "rows": [
                {"item": sp["item"], "category": sp["category"], "score": sp["score"], "criteria": sp["full_score_criteria"]}
                for sp in scoring_points
            ]
        }
        async with async_session()() as db:
            db.add(
                Analysis(
                    project_id=pid,
                    dimensions={"_key_points": {"scoring_points": scoring_points}},
                    scoring_matrix=scoring_matrix,
                    risk_flags={},
                )
            )
            await db.commit()

        outline_nodes = [
            {
                "id": "ch_1",
                "title": "第一章 项目基本信息",
                "level": 1,
                "children": [],
            },
            {
                "id": "ch_3",
                "title": "第三章 实施组织与灾备保障",
                "level": 1,
                "children": [
                    {"id": "n_3_4", "title": "3.4 核心团队与项目经理配置", "level": 2, "children": []},
                    {"id": "n_3_5", "title": "3.5 容灾备份与应急预案", "level": 2, "children": []},
                ],
            },
            {
                "id": "ch_5",
                "title": "第五章 售后服务方案",
                "level": 1,
                "children": [],
            },
        ]
        r_save = await self.client.put(f"/api/generate/{pid}/outline", json={"nodes": outline_nodes})
        self.assertEqual(r_save.status_code, 200, r_save.text)

        # 1) 默认 use_ai=False：拒绝《项目基本信息》单泛词假覆盖《信息安全等级保护设计》
        r_rule = await self.client.get(f"/api/generate/{pid}/score-coverage")
        self.assertEqual(r_rule.status_code, 200, r_rule.text)
        rule_data = r_rule.json()["data"]
        self.assertFalse(rule_data["used_ai"])
        self.assertNotIn("信息安全等级保护设计", rule_data["coverage_map"])
        self.assertNotIn("拟派项目负责人资历", rule_data["coverage_map"])
        self.assertEqual(rule_data["covered_items"], 0)
        self.assertEqual(rule_data["uncovered_items"], 4)

        # 2) POST use_ai=True：AI 语义识别同义章节并给出漏项挂靠父章，且自动将映射回写至 Outline.tree
        ai_calls: list[list[dict[str, Any]]] = []

        def _ai_cov_handler(messages: list[dict[str, Any]], _call_no: int, _kwargs: dict[str, Any]) -> dict[str, Any]:
            ai_calls.append(messages)
            return {
                "results": [
                    {
                        "idx": 1,
                        "covered": False,
                        "matched_node_id": "",
                        "matched_section": "",
                        "suggested_section": "信息安全等级保护专项设计方案",
                        "suggested_parent_id": "",
                        "suggested_parent_title": "",
                    },
                    {
                        "idx": 2,
                        "covered": True,
                        "matched_node_id": "n_3_4",
                        "matched_section": "3.4 核心团队与项目经理配置",
                        "suggested_section": "",
                        "suggested_parent_id": "",
                        "suggested_parent_title": "",
                    },
                    {
                        "idx": 3,
                        "covered": False,
                        "matched_node_id": "",
                        "matched_section": "",
                        "suggested_section": "本地化售后网点及驻场证明",
                        "suggested_parent_id": "ch_5",
                        "suggested_parent_title": "第五章 售后服务方案",
                    },
                    {
                        "idx": 4,
                        "covered": True,
                        "matched_node_id": "n_3_5",
                        "matched_section": "3.5 容灾备份与应急预案",
                        "suggested_section": "",
                        "suggested_parent_id": "",
                        "suggested_parent_title": "",
                    },
                ]
            }

        with patch.object(generate_router, "get_agent_llm", new=AsyncMock(return_value=_ScriptedLLM(_ai_cov_handler))):
            r_ai = await self.client.post(
                f"/api/generate/{pid}/score-coverage",
                json={"use_ai": True},
            )
            self.assertEqual(r_ai.status_code, 200, r_ai.text)

        self.assertEqual(len(ai_calls), 1)
        ai_data = r_ai.json()["data"]
        self.assertTrue(ai_data["used_ai"])
        self.assertEqual(ai_data["covered_items"], 2)
        self.assertEqual(ai_data["uncovered_items"], 2)
        self.assertEqual(ai_data["coverage_map"]["拟派项目负责人资历"], "3.4 核心团队与项目经理配置")
        self.assertEqual(ai_data["coverage_map"]["故障恢复"], "3.5 容灾备份与应急预案")
        self.assertIn("n_3_4", ai_data["node_score_mappings"])
        self.assertIn("n_3_5", ai_data["node_score_mappings"])

        uncovered_by_name = {u["score_item"]: u for u in ai_data["uncovered_detail"]}
        self.assertEqual(uncovered_by_name["本地化售后网点证明"]["suggested_parent_id"], "ch_5")
        self.assertEqual(uncovered_by_name["本地化售后网点证明"]["suggested_parent_title"], "第五章 售后服务方案")
        self.assertEqual(uncovered_by_name["信息安全等级保护设计"]["suggested_parent_id"], "")
        self.assertEqual(uncovered_by_name["信息安全等级保护设计"]["suggested_parent_title"], "")

        # 3) 验证 Outline.tree 已回写节点 score_mapping，再次普通 GET（use_ai=False）0 延迟直读命中
        with patch.object(
            generate_router,
            "get_agent_llm",
            new=AsyncMock(side_effect=AssertionError("use_ai=False 不应触发 LLM")),
        ):
            r_cached = await self.client.get(f"/api/generate/{pid}/score-coverage")
            self.assertEqual(r_cached.status_code, 200, r_cached.text)
        cached_data = r_cached.json()["data"]
        self.assertFalse(cached_data["used_ai"])
        self.assertEqual(cached_data["covered_items"], 2)
        self.assertEqual(cached_data["coverage_map"]["拟派项目负责人资历"], "3.4 核心团队与项目经理配置")
        self.assertEqual(cached_data["coverage_map"]["故障恢复"], "3.5 容灾备份与应急预案")
        self.assertNotIn("信息安全等级保护设计", cached_data["coverage_map"])

        # 4) AgentDisabledError 时优雅降级为高精度规则核对，绝不抛 500
        with patch.object(
            generate_router,
            "get_agent_llm",
            new=AsyncMock(side_effect=AgentDisabledError("outline", "目录生成智能体")),
        ):
            r_degrade = await self.client.get(f"/api/generate/{pid}/score-coverage?use_ai=true")
            self.assertEqual(r_degrade.status_code, 200, r_degrade.text)
        degrade_data = r_degrade.json()["data"]
        self.assertFalse(degrade_data["used_ai"])
        self.assertEqual(degrade_data["covered_items"], 2)

    async def test_score_coverage_api_refreshes_stale_zero_matrix_and_handles_unscored_table(self) -> None:
        # 场景 A：库内旧 scoring_matrix 全 0 分，从 _key_points 自动提取满分并回写 DB
        pid_kp = await self._create_project_with_multi_docs("旧0分矩阵-key_points自动修复")
        async with async_session()() as db:
            db.add(
                Analysis(
                    project_id=pid_kp,
                    dimensions={
                        "_key_points": {
                            "scoring_points": [
                                {
                                    "id": "SP-001",
                                    "category": "技术",
                                    "item": "总体架构设计",
                                    "score": 0,
                                    "full_score_criteria": "本项满分20分，系统架构完整、高可用",
                                },
                                {
                                    "id": "SP-002",
                                    "category": "售后",
                                    "item": "运维保障方案",
                                    "score": 0,
                                    "score_tiers": [
                                        {"level": "优", "range": [8, 10]},
                                        {"level": "良", "range": [4, 7]},
                                    ],
                                },
                            ]
                        }
                    },
                    scoring_matrix={
                        "rows": [
                            {"item": "总体架构设计", "category": "技术", "score": 0},
                            {"item": "运维保障方案", "category": "售后", "score": 0},
                        ],
                        "total_score": 0,
                    },
                    risk_flags={},
                )
            )
            await db.commit()

        await self.client.put(
            f"/api/generate/{pid_kp}/outline",
            json={
                "nodes": [
                    {
                        "id": "ch_arch",
                        "title": "第一章 总体架构设计方案",
                        "level": 1,
                        "score_mapping": ["SP-001"],
                        "children": [],
                    }
                ]
            },
        )
        r_kp = await self.client.get(f"/api/generate/{pid_kp}/score-coverage")
        self.assertEqual(r_kp.status_code, 200, r_kp.text)
        d_kp = r_kp.json()["data"]
        self.assertEqual(d_kp["total_score"], 30.0)
        self.assertEqual(d_kp["covered_score"], 20.0)
        self.assertEqual(d_kp["coverage_rate"], 66.7)
        self.assertTrue(d_kp["has_scores"])
        self.assertEqual(d_kp["score_mode"], "weighted")

        async with async_session()() as db:
            saved_analysis = (
                await db.execute(select(Analysis).where(Analysis.project_id == pid_kp))
            ).scalar_one()
            self.assertEqual(saved_analysis.scoring_matrix["total_score"], 30.0)
            self.assertEqual(
                [r["score"] for r in saved_analysis.scoring_matrix["rows"]],
                [20.0, 10.0],
            )

        # 场景 B：无 _key_points，旧 scoring_matrix 全 0 分，从 dimensions['scoring'] 自动修复并回写 DB
        pid_dim = await self._create_project_with_multi_docs("旧0分矩阵-dimensions自动修复")
        async with async_session()() as db:
            db.add(
                Analysis(
                    project_id=pid_dim,
                    dimensions={
                        "scoring": {
                            "scoring_items": [
                                {
                                    "name": "云原生底座设计（10分）",
                                    "description": "近3年成熟架构方案，安全可靠",
                                },
                                {
                                    "name": "项目业绩证明",
                                    "description": "近3年同类业绩不少于5个，每提供一个得2分，最高得6分",
                                },
                            ]
                        }
                    },
                    scoring_matrix={
                        "rows": [
                            {"item": "云原生底座设计", "score": 0},
                            {"item": "项目业绩证明", "score": 0},
                        ],
                        "total_score": 0,
                    },
                    risk_flags={},
                )
            )
            await db.commit()

        await self.client.put(
            f"/api/generate/{pid_dim}/outline",
            json={
                "nodes": [
                    {
                        "id": "ch_cloud",
                        "title": "第一章 云原生底座设计方案",
                        "level": 1,
                        "children": [],
                    }
                ]
            },
        )
        r_dim = await self.client.get(f"/api/generate/{pid_dim}/score-coverage")
        self.assertEqual(r_dim.status_code, 200, r_dim.text)
        d_dim = r_dim.json()["data"]
        self.assertEqual(d_dim["total_score"], 16.0)
        self.assertEqual(d_dim["covered_score"], 10.0)
        self.assertEqual(d_dim["coverage_rate"], 62.5)
        self.assertTrue(d_dim["has_scores"])
        self.assertEqual(d_dim["score_mode"], "weighted")

        async with async_session()() as db:
            saved_dim_analysis = (
                await db.execute(select(Analysis).where(Analysis.project_id == pid_dim))
            ).scalar_one()
            self.assertEqual(saved_dim_analysis.scoring_matrix["total_score"], 16.0)
            self.assertEqual(
                [r["score"] for r in saved_dim_analysis.scoring_matrix["rows"]],
                [10.0, 6.0],
            )

        # 场景 C：定性/无分值评分表（31 项全 0 分，覆盖 28 项）返回 90.3% 且不出现 0分 提示
        pid_zero = await self._create_project_with_multi_docs("无分值31项覆盖28项API测试")
        rows_31 = [
            {"id": f"SP-{i:03d}", "item": f"专项评审指标{i:02d}", "category": "技术", "score": 0}
            for i in range(1, 29)
        ] + [
            {"id": "SP-029", "item": "本地化售后网点证明", "category": "售后", "score": 0},
            {"id": "SP-030", "item": "等保三级密码应用", "category": "安全", "score": 0},
            {"id": "SP-031", "item": "应急演练灾备能力", "category": "实施", "score": 0},
        ]
        async with async_session()() as db:
            db.add(
                Analysis(
                    project_id=pid_zero,
                    dimensions={},
                    scoring_matrix={"rows": rows_31, "total_score": 0},
                    risk_flags={},
                )
            )
            await db.commit()

        outline_28 = [
            {
                "id": f"ch_{i}",
                "title": f"第{i}章 专项评审指标{i:02d}应答",
                "level": 1,
                "score_mapping": [f"SP-{i:03d}"],
                "children": [],
            }
            for i in range(1, 29)
        ]
        await self.client.put(f"/api/generate/{pid_zero}/outline", json={"nodes": outline_28})
        r_zero = await self.client.get(f"/api/generate/{pid_zero}/score-coverage")
        self.assertEqual(r_zero.status_code, 200, r_zero.text)
        d_zero = r_zero.json()["data"]
        self.assertEqual(d_zero["total_items"], 31)
        self.assertEqual(d_zero["covered_items"], 28)
        self.assertEqual(d_zero["uncovered_items"], 3)
        self.assertEqual(d_zero["total_score"], 0.0)
        self.assertEqual(d_zero["covered_score"], 0.0)
        self.assertEqual(d_zero["coverage_rate"], 90.3)
        self.assertFalse(d_zero["has_scores"])
        self.assertEqual(d_zero["score_mode"], "item_count")
        for u in d_zero["uncovered_detail"]:
            self.assertNotIn("0分", u["suggestion"])

    async def test_score_coverage_api_recovers_zero_scores_from_tender_table_and_ai_with_db_persistence(self) -> None:
        # 场景 1：历史项目 31 项评分项在 Analysis 中全为 0 且 description 不含数字，
        # 但项目 Document.parsed_content 含跨页 Markdown 评分表 -> 规则表格恢复 31 项真实分值并持久化回写 DB
        table_lines_p1 = [
            "[[P:18]]",
            "第五章 评标办法与评分标准",
            "| 序号 | 评审因素 | 分值 | 评审标准 |",
            "| --- | --- | --- | --- |",
        ]
        table_lines_p2 = ["[[P:19]]"]
        expected_scores_31: list[float] = []
        raw_rows_31: list[dict[str, Any]] = []
        raw_kp_31: list[dict[str, Any]] = []

        for i in range(1, 32):
            if i <= 28:
                item_name = f"核心评审指标{i:02d}"
                cat = "技术" if i <= 20 else "商务"
                true_sc = 3.0
            elif i == 29:
                item_name = "本地化售后网点证明"
                cat = "售后"
                true_sc = 5.0
            elif i == 30:
                item_name = "等保三级密码应用"
                cat = "技术"
                true_sc = 5.0
            else:
                item_name = "应急演练灾备能力"
                cat = "售后"
                true_sc = 6.0

            expected_scores_31.append(true_sc)
            row_line = f"| {i} | {item_name} | {true_sc:g} | 响应完整且措施切实可行 |"
            if i <= 15:
                table_lines_p1.append(row_line)
            else:
                table_lines_p2.append(row_line)
            raw_rows_31.append({
                "seq": i,
                "id": f"SP-{i:03d}",
                "item": item_name,
                "category": cat,
                "score": 0,
                "max_score": 0,
                "criteria": "响应完整且措施切实可行",
            })
            raw_kp_31.append({
                "id": f"SP-{i:03d}",
                "item": item_name,
                "category": cat,
                "score": 0,
                "max_score": 0,
                "full_score_criteria": "响应完整且措施切实可行",
            })

        self.assertEqual(sum(expected_scores_31), 100.0)
        tender_table_doc = "\n".join(
            [
                "[[P:1]]",
                "第一章 招标公告",
                "某省智慧政务一期采购项目。",
                "[[P:5]]",
                "第二章 硬件设备清单",
                "| 序号 | 设备名称 | 数量 | 单位 |",
                "| --- | --- | --- | --- |",
                "| 1 | 核心评审指标01演示设备 | 16 | 台 |",
            ]
            + table_lines_p1
            + table_lines_p2
        )

        async with async_session()() as db:
            user = (await db.execute(select(User).limit(1))).scalar_one()
            proj_tbl = Project(name="历史31项0分表格自动恢复项目", user_id=user.id, config={})
            db.add(proj_tbl)
            await db.flush()
            pid_tbl = str(proj_tbl.id)
            db.add(
                Document(
                    project_id=proj_tbl.id,
                    type=DocumentType.TENDER.value,
                    file_path="/tmp/评分表招标文件.pdf",
                    original_name="评分表招标文件.pdf",
                    parsed_content=tender_table_doc,
                    doc_metadata={"page_count": 20},
                )
            )
            db.add(
                Analysis(
                    project_id=proj_tbl.id,
                    dimensions={
                        "_key_points": {
                            "scoring_points": raw_kp_31,
                            "summary": {
                                "total_points": 31,
                                "scoring_items_count": 31,
                                "total_score": 0.0,
                            },
                        }
                    },
                    scoring_matrix={
                        "rows": raw_rows_31,
                        "total_score": 0.0,
                        "category_scores": {"技术": 0.0, "商务": 0.0, "售后": 0.0},
                        "row_count": 31,
                    },
                    risk_flags={},
                )
            )
            await db.commit()

        outline_28 = [
            {
                "id": f"ch_{i}",
                "title": f"第{i}章 核心评审指标{i:02d}方案",
                "level": 1,
                "score_mapping": [f"SP-{i:03d}"],
                "children": [],
            }
            for i in range(1, 29)
        ]
        await self.client.put(f"/api/generate/{pid_tbl}/outline", json={"nodes": outline_28})

        with patch.object(
            generate_router,
            "get_agent_llm",
            new=AsyncMock(side_effect=AssertionError("规则表格补分不应调用 LLM")),
        ):
            r_tbl = await self.client.get(f"/api/generate/{pid_tbl}/score-coverage")
        self.assertEqual(r_tbl.status_code, 200, r_tbl.text)
        d_tbl = r_tbl.json()["data"]
        self.assertEqual(d_tbl["total_items"], 31)
        self.assertEqual(d_tbl["covered_items"], 28)
        self.assertEqual(d_tbl["uncovered_items"], 3)
        self.assertEqual(d_tbl["total_score"], 100.0)
        self.assertEqual(d_tbl["covered_score"], 84.0)
        self.assertEqual(d_tbl["coverage_rate"], 84.0)
        self.assertTrue(d_tbl["has_scores"])
        self.assertEqual(d_tbl["score_mode"], "weighted")
        self.assertEqual(len(d_tbl["recovered_scores"]), 31)

        uncov_map = {u["score_item"]: u for u in d_tbl["uncovered_detail"]}
        self.assertEqual(uncov_map["本地化售后网点证明"]["score"], 5.0)
        self.assertEqual(uncov_map["等保三级密码应用"]["score"], 5.0)
        self.assertEqual(uncov_map["应急演练灾备能力"]["score"], 6.0)
        self.assertIn("（6分）", uncov_map["应急演练灾备能力"]["suggestion"])

        # 验证真实分值已持久化回写至 Analysis.scoring_matrix 与 Analysis.dimensions["_key_points"]
        async with async_session()() as db:
            saved_tbl = (
                await db.execute(select(Analysis).where(Analysis.project_id == pid_tbl))
            ).scalar_one()
            self.assertEqual(saved_tbl.scoring_matrix["total_score"], 100.0)
            self.assertEqual(
                [r["score"] for r in saved_tbl.scoring_matrix["rows"]],
                expected_scores_31,
            )
            self.assertEqual(
                saved_tbl.scoring_matrix["category_scores"],
                {"技术": 65.0, "商务": 24.0, "售后": 11.0},
            )
            saved_kp = saved_tbl.dimensions["_key_points"]
            self.assertEqual(
                [sp["score"] for sp in saved_kp["scoring_points"]],
                expected_scores_31,
            )
            self.assertEqual(
                [sp["max_score"] for sp in saved_kp["scoring_points"]],
                expected_scores_31,
            )
            self.assertEqual(saved_kp["summary"]["total_score"], 100.0)

        # 场景 2：原文非标准数字表格（大类总分×权重百分比表述）+ 部分条目已有正分 -> 单次 use_ai=True 同源补分并落库
        prose_tender_doc = "\n".join([
            "[[P:1]]",
            "第五章 评标办法与评分标准",
            "本项目采用综合评分法，评标总分100分。",
            "技术大类总分60分，包含核心架构设计与核心算法研发两项，各占技术大类权重50%。",
            "售后大类总分40分，包含全天候驻场服务与应急备件储备两项，各占售后大类权重50%。",
        ])

        async with async_session()() as db:
            user = (await db.execute(select(User).limit(1))).scalar_one()
            proj_ai = Project(name="历史0分AI单次核对顺带补分项目", user_id=user.id, config={})
            db.add(proj_ai)
            await db.flush()
            pid_ai = str(proj_ai.id)
            db.add(
                Document(
                    project_id=proj_ai.id,
                    type=DocumentType.TENDER.value,
                    file_path="/tmp/权重法招标文件.pdf",
                    original_name="权重法招标文件.pdf",
                    parsed_content=prose_tender_doc,
                    doc_metadata={"page_count": 5},
                )
            )
            db.add(
                Analysis(
                    project_id=proj_ai.id,
                    dimensions={
                        "_key_points": {
                            "scoring_points": [
                                {"id": "SP-001", "item": "核心架构设计", "category": "技术", "score": 30, "max_score": 30, "full_score_criteria": "架构先进合理"},
                                {"id": "SP-002", "item": "核心算法研发", "category": "技术", "score": 0, "max_score": 0, "full_score_criteria": "算法指标领先"},
                                {"id": "SP-003", "item": "全天候驻场服务", "category": "售后", "score": 0, "max_score": 0, "full_score_criteria": "响应及时可靠"},
                                {"id": "SP-004", "item": "应急备件储备", "category": "售后", "score": 0, "max_score": 0, "full_score_criteria": "备件储备充足"},
                            ],
                            "summary": {"total_points": 4, "scoring_items_count": 4, "total_score": 30.0},
                        }
                    },
                    scoring_matrix={
                        "rows": [
                            {"seq": 1, "id": "SP-001", "item": "核心架构设计", "category": "技术", "score": 30, "max_score": 30, "criteria": "架构先进合理"},
                            {"seq": 2, "id": "SP-002", "item": "核心算法研发", "category": "技术", "score": 0, "max_score": 0, "criteria": "算法指标领先"},
                            {"seq": 3, "id": "SP-003", "item": "全天候驻场服务", "category": "售后", "score": 0, "max_score": 0, "criteria": "响应及时可靠"},
                            {"seq": 4, "id": "SP-004", "item": "应急备件储备", "category": "售后", "score": 0, "max_score": 0, "criteria": "备件储备充足"},
                        ],
                        "total_score": 30.0,
                        "category_scores": {"技术": 30.0, "售后": 0.0},
                        "row_count": 4,
                    },
                    risk_flags={},
                )
            )
            await db.commit()

        await self.client.put(
            f"/api/generate/{pid_ai}/outline",
            json={
                "nodes": [
                    {"id": "n_arch", "title": "第一章 核心架构设计方案", "level": 1, "children": []},
                    {"id": "n_ops", "title": "第二章 现场维保与响应承诺", "level": 1, "children": []},
                ]
            },
        )

        ai_seen_messages: list[list[dict[str, Any]]] = []

        def _ai_recover_handler(messages: list[dict[str, Any]], _call_no: int, _kwargs: dict[str, Any]) -> dict[str, Any]:
            ai_seen_messages.append(messages)
            return {
                "results": [
                    {"idx": 1, "covered": True, "matched_node_id": "n_arch", "matched_section": "第一章 核心架构设计方案", "score": 30},
                    {"idx": 2, "covered": False, "suggested_section": "核心算法研发方案", "suggested_parent_id": "", "suggested_parent_title": "", "score": 30},
                    {"idx": 3, "covered": True, "matched_node_id": "n_ops", "matched_section": "第二章 现场维保与响应承诺", "score": 20},
                    {"idx": 4, "covered": False, "suggested_section": "应急备件储备保障", "suggested_parent_id": "n_ops", "suggested_parent_title": "第二章 现场维保与响应承诺", "score": 20},
                ]
            }

        with patch.object(generate_router, "get_agent_llm", new=AsyncMock(return_value=_ScriptedLLM(_ai_recover_handler))):
            r_ai = await self.client.post(
                f"/api/generate/{pid_ai}/score-coverage",
                json={"use_ai": True},
            )
        self.assertEqual(r_ai.status_code, 200, r_ai.text)
        # 仅单次 LLM 请求，同时附带招标评分原文片段与缺失分值回溯指令
        self.assertEqual(len(ai_seen_messages), 1)
        self.assertIn("真实满分数字", ai_seen_messages[0][0]["content"])
        self.assertIn("【招标文件评标办法与评分标准原文片段】", ai_seen_messages[0][1]["content"])
        self.assertIn("技术大类总分60分", ai_seen_messages[0][1]["content"])

        d_ai = r_ai.json()["data"]
        self.assertTrue(d_ai["used_ai"])
        self.assertEqual(d_ai["total_score"], 100.0)
        self.assertEqual(d_ai["covered_score"], 50.0)
        self.assertEqual(d_ai["coverage_rate"], 50.0)
        self.assertTrue(d_ai["has_scores"])
        self.assertEqual(d_ai["score_mode"], "weighted")
        self.assertEqual(len(d_ai["recovered_scores"]), 3)
        self.assertEqual(d_ai["node_score_mappings"]["n_ops"][0]["score"], 20.0)

        # 验证 AI 补回的分值持久化回写至 Analysis.scoring_matrix 与 _key_points
        async with async_session()() as db:
            saved_ai = (
                await db.execute(select(Analysis).where(Analysis.project_id == pid_ai))
            ).scalar_one()
            self.assertEqual(saved_ai.scoring_matrix["total_score"], 100.0)
            self.assertEqual(
                [r["score"] for r in saved_ai.scoring_matrix["rows"]],
                [30.0, 30.0, 20.0, 20.0],
            )
            self.assertEqual(
                saved_ai.scoring_matrix["category_scores"],
                {"技术": 60.0, "售后": 40.0},
            )
            saved_ai_kp = saved_ai.dimensions["_key_points"]
            self.assertEqual(
                [sp["score"] for sp in saved_ai_kp["scoring_points"]],
                [30.0, 30.0, 20.0, 20.0],
            )
            self.assertEqual(
                [sp["max_score"] for sp in saved_ai_kp["scoring_points"]],
                [30.0, 30.0, 20.0, 20.0],
            )
            self.assertEqual(saved_ai_kp["summary"]["total_score"], 100.0)

    async def test_four_level_subsection_e2e_targeted_rewrite_and_insert(self) -> None:
        pid = await self._create_project_with_multi_docs("四级小节全链路定向重写与补写测试")
        nodes = [
            {
                "id": "nid_ch2",
                "title": "第二章 平台架构设计",
                "level": 1,
                "chapter_type": "tech",
                "children": [
                    {
                        "id": "n_2_1",
                        "title": "2.1 数据处理中心",
                        "level": 2,
                        "children": [
                            {
                                "id": "n_2_1_1",
                                "title": "2.1.1 采集子系统",
                                "level": 3,
                                "children": [
                                    {"id": "n_2_1_1_1", "title": "2.1.1.1 协议适配引擎", "level": 4, "children": []},
                                    {"id": "n_2_1_1_2", "title": "2.1.1.2 边缘缓存机制", "level": 4, "children": []},
                                ],
                            },
                            {
                                "id": "n_2_1_2",
                                "title": "2.1.2 数据治理引擎",
                                "level": 3,
                                "children": [],
                            },
                        ],
                    },
                    {
                        "id": "n_2_2",
                        "title": "2.2 安全合规保障",
                        "level": 2,
                        "children": [],
                    },
                ],
            }
        ]
        r_put = await self.client.put(f"/api/generate/{pid}/outline", json={"nodes": nodes})
        self.assertEqual(r_put.status_code, 200, r_put.text)
        ch_meta = ((await self.client.get(f"/api/generate/{pid}/outline")).json().get("score_mapping") or {}).get("chapters") or {}
        cid = next(str(k) for k, v in ch_meta.items() if isinstance(v, dict) and v.get("node_id") == "nid_ch2")

        # 初始状态故意缺失四级小节 2.1.1.2，验证精准补写且不重复输出 ## 2.1 / ### 2.1.1
        block_2_1_1_1 = "#### 2.1.1.1 协议适配引擎\n【KEEP-L4-1】支持 MQTT/Modbus/GB28181 并发协议解析，严禁改动。"
        block_2_1_2 = "### 2.1.2 数据治理引擎\n【KEEP-L3-2】元数据血缘追踪与质量评分规则，严禁改动。"
        block_2_2 = "## 2.2 安全合规保障\n【KEEP-L2-2】通过等保三级与国密 SM4 加密认证，严禁改动。"
        partial_md = "\n\n".join([
            "## 2.1 数据处理中心",
            "### 2.1.1 采集子系统",
            block_2_1_1_1,
            block_2_1_2,
            block_2_2,
        ])
        await self.client.put(f"/api/generate/{pid}/content/{cid}", json={"content": partial_md})

        # 1) 单独补写缺失的四级小节 2.1.1.2
        fill_calls: list[str] = []

        class _FillL4Gateway:
            default_model = "mock-l4-fill"

            async def stream_chat(self, *, messages, max_tokens=2048, temperature=None):
                fill_calls.append(messages[0]["content"])
                yield "2.1.1.2补写内容：本地环形队列与断网续传缓存，零丢包保障（L4-FILLED-2）。"

        with patch.object(generate_router, "get_agent_llm", new=AsyncMock(return_value=_FillL4Gateway())):
            r_fill = await self.client.post(
                f"/api/generate/{pid}/content/{cid}/subsection/n_2_1_1_2/generate",
                json={"mode": "C"},
            )
            self.assertEqual(r_fill.status_code, 200, r_fill.text)
            fill_body = r_fill.json()

        self.assertEqual(len(fill_calls), 1)
        self.assertEqual(fill_body["action"], "inserted")
        self.assertEqual(fill_body["chapter"]["status"], "generated")
        filled_md = fill_body["chapter"]["content"]
        self.assertEqual(filled_md.count("## 2.1 数据处理中心"), 1)
        self.assertEqual(filled_md.count("### 2.1.1 采集子系统"), 1)
        self.assertIn("#### 2.1.1.2 边缘缓存机制\n2.1.1.2补写内容：", filled_md)
        self.assertIn(block_2_1_1_1, filled_md)
        self.assertIn(block_2_1_2, filled_md)
        self.assertIn(block_2_2, filled_md)
        self.assertLess(filled_md.index("#### 2.1.1.1 协议适配引擎"), filled_md.index("#### 2.1.1.2 边缘缓存机制"))
        self.assertLess(filled_md.index("#### 2.1.1.2 边缘缓存机制"), filled_md.index("### 2.1.2 数据治理引擎"))

        # 2) 流式端点传入三级父节点 ID ["n_2_1_1"] 定向重写其下全部四级细项（2.1.1.1 & 2.1.1.2）
        parent_rewrite_calls: list[str] = []

        class _ParentL3RewriteGateway:
            default_model = "mock-l3-parent-rewrite"

            async def stream_chat(self, *, messages, max_tokens=2048, temperature=None):
                sys_m = messages[0]["content"]
                parent_rewrite_calls.append(sys_m)
                if "本次仅撰写「2.1.1.1 协议适配引擎」" in sys_m:
                    yield "2.1.1.1升级版：支持 12000 QPS 协议解析（L4-REWRITTEN-1）。"
                elif "本次仅撰写「2.1.1.2 边缘缓存机制」" in sys_m:
                    yield "2.1.1.2升级版：断网续传缓存容量 72 小时（L4-REWRITTEN-2）。"
                else:
                    raise AssertionError(f"不应触及父节 2.1.1 之外的小节: {sys_m[:120]}")

        with patch.object(generate_router, "get_agent_llm", new=AsyncMock(return_value=_ParentL3RewriteGateway())):
            r_stream = await self.client.post(
                f"/api/generate/{pid}/content/stream/{cid}",
                json={
                    "mode": "C",
                    "target_sub_node_ids": ["n_2_1_1"],
                    "use_existing_content": True,
                    "revision_instruction": "全面升级 2.1.1 采集子系统的吞吐与缓存指标",
                },
            )
            self.assertEqual(r_stream.status_code, 200, r_stream.text)
            events = self._parse_sse_events(r_stream.text)

        self.assertEqual(len(parent_rewrite_calls), 2)
        done_ev = next((ev for ev in events if ev.get("done")), None)
        self.assertIsNotNone(done_ev)
        self.assertEqual(done_ev["targeted_subsections"], ["n_2_1_1_1", "n_2_1_1_2"])

        final_md = (await self.client.get(f"/api/generate/{pid}/content/{cid}")).json()["chapter"]["content"]
        self.assertEqual(final_md.count("## 2.1 数据处理中心"), 1)
        self.assertEqual(final_md.count("### 2.1.1 采集子系统"), 1)
        self.assertIn("#### 2.1.1.1 协议适配引擎\n2.1.1.1升级版", final_md)
        self.assertIn("#### 2.1.1.2 边缘缓存机制\n2.1.1.2升级版", final_md)
        # 未涉及的三级兄弟 2.1.2 与二级兄弟 2.2 逐字保留
        self.assertIn(block_2_1_2, final_md)
        self.assertIn(block_2_2, final_md)

    async def _poll_global_task(self, task_id: str, timeout_s: float = 10.0) -> dict:
        deadline = asyncio.get_running_loop().time() + timeout_s
        while asyncio.get_running_loop().time() < deadline:
            resp = await self.client.get(f"/api/tasks/{task_id}")
            self.assertEqual(resp.status_code, 200, resp.text)
            data = resp.json()
            if data.get("status") in ("completed", "failed", "cancelled"):
                return data
            await asyncio.sleep(0.03)
        self.fail(f"全局任务超时: {task_id}")

    async def test_score_coverage_async_task_persistence_stale_and_tender_delete_guard(self) -> None:
        pid = await self._create_project_with_multi_docs("评分核对异步持久化与过期隔离全链路测试")
        scoring_points = [
            {
                "id": "SP-001",
                "category": "技术",
                "item": "核心架构与高可用设计",
                "score": 30,
                "full_score_criteria": "完整阐述微服务底座及高可用双活方案",
            },
            {
                "id": "SP-002",
                "category": "安全",
                "item": "等保三级与国密合规",
                "score": 20,
                "full_score_criteria": "覆盖等保三级测评及国密 SM2/SM4 加密",
            },
        ]
        scoring_matrix = {
            "rows": [
                {
                    "seq": 1,
                    "id": "SP-001",
                    "item": "核心架构与高可用设计",
                    "category": "技术",
                    "score": 30,
                    "max_score": 30,
                    "criteria": "完整阐述微服务底座及高可用双活方案",
                },
                {
                    "seq": 2,
                    "id": "SP-002",
                    "item": "等保三级与国密合规",
                    "category": "安全",
                    "score": 20,
                    "max_score": 20,
                    "criteria": "覆盖等保三级测评及国密 SM2/SM4 加密",
                },
            ],
            "total_score": 50.0,
        }
        async with async_session()() as db:
            db.add(
                Analysis(
                    project_id=pid,
                    dimensions={"_key_points": {"scoring_points": scoring_points}},
                    scoring_matrix=scoring_matrix,
                    risk_flags={},
                )
            )
            await db.commit()

        initial_nodes = [
            {
                "id": "ch_1",
                "title": "第一章 总体架构方案",
                "level": 1,
                "children": [
                    {"id": "ch_1_1", "title": "1.1 微服务与双活高可用设计", "level": 2, "children": []},
                ],
            },
            {
                "id": "ch_2",
                "title": "第二章 运维保障方案",
                "level": 1,
                "children": [],
            },
        ]
        r_save = await self.client.put(f"/api/generate/{pid}/outline", json={"nodes": initial_nodes})
        self.assertEqual(r_save.status_code, 200, r_save.text)

        # 未核对前 GET /outline 返回 score_coverage_result=None, score_coverage_stale=False
        r_ol_init = await self.client.get(f"/api/generate/{pid}/outline")
        self.assertEqual(r_ol_init.status_code, 200, r_ol_init.text)
        ol_init = r_ol_init.json()
        self.assertIsNone(ol_init["score_coverage_result"])
        self.assertFalse(ol_init["score_coverage_stale"])

        ai_started = asyncio.Event()
        ai_release = asyncio.Event()

        class _GatedAICoverageLLM:
            default_model = "mock-async-cov-llm"

            async def collect_json(self, messages: list[dict[str, Any]], **kwargs) -> Any:
                ai_started.set()
                await ai_release.wait()
                return {
                    "results": [
                        {
                            "idx": 1,
                            "covered": True,
                            "matched_node_id": "ch_1_1",
                            "matched_section": "1.1 微服务与双活高可用设计",
                            "suggested_section": "",
                            "suggested_parent_id": "",
                            "suggested_parent_title": "",
                        },
                        {
                            "idx": 2,
                            "covered": False,
                            "matched_node_id": "",
                            "matched_section": "",
                            "suggested_section": "等保三级与国密合规专节",
                            "suggested_parent_id": "ch_1",
                            "suggested_parent_title": "第一章 总体架构方案",
                        },
                    ]
                }

        with patch.object(
            generate_router,
            "get_agent_llm",
            new=AsyncMock(return_value=_GatedAICoverageLLM()),
        ):
            # 1) 提交异步核对任务
            r_sub = await self.client.post(
                f"/api/generate/{pid}/score-coverage?async_mode=true",
                json={"use_ai": True},
            )
            self.assertEqual(r_sub.status_code, 200, r_sub.text)
            sub_body = r_sub.json()
            self.assertEqual(sub_body["task_type"], "score_coverage_check")
            self.assertFalse(sub_body["already_running"])
            task_id = sub_body["task_id"]
            self.assertTrue(task_id)

            # 等待进入阶段 3（AI 语义核对中）并轮询 /api/tasks/{task_id} 验证实时阶段进度
            await asyncio.wait_for(ai_started.wait(), timeout=5.0)
            r_running = await self.client.get(f"/api/tasks/{task_id}")
            self.assertEqual(r_running.status_code, 200, r_running.text)
            running_task = r_running.json()
            self.assertEqual(running_task["status"], "running")
            self.assertGreaterEqual(running_task["progress"], 0.45)
            self.assertIn("1~4 级目录", running_task["progress_message"])

            # 同项目重复发起非 auto_save 请求直接复用活跃任务
            r_dup = await self.client.post(
                f"/api/generate/{pid}/score-coverage",
                json={"use_ai": True, "async_mode": True},
            )
            self.assertEqual(r_dup.status_code, 200, r_dup.text)
            dup_body = r_dup.json()
            self.assertTrue(dup_body["already_running"])
            self.assertEqual(dup_body["task_id"], task_id)

            # 放行并等待终态
            ai_release.set()
            done_task = await self._poll_global_task(task_id)

        self.assertEqual(done_task["status"], "completed", done_task)
        self.assertEqual(done_task["progress"], 1.0)
        self.assertIn("评分项 AI 核对完成", done_task["progress_message"])
        self.assertIn("60.0%", done_task["progress_message"])
        self.assertTrue(done_task["result"]["success"])
        task_data = done_task["result"]["data"]
        self.assertTrue(task_data["used_ai"])
        self.assertEqual(task_data["coverage_rate"], 60.0)
        self.assertTrue(task_data["checked_at"])
        expected_fp = generate_router._compute_outline_structure_signature(initial_nodes)
        self.assertEqual(task_data["outline_fingerprint"], expected_fp)
        self.assertTrue(task_data["tender_version"])

        # 2) 刷新页面（GET /outline）秒级返回已持久化结果，且 score_coverage_stale == False
        r_ol_saved = await self.client.get(f"/api/generate/{pid}/outline")
        self.assertEqual(r_ol_saved.status_code, 200, r_ol_saved.text)
        ol_saved = r_ol_saved.json()
        saved_cov = ol_saved["score_coverage_result"]
        self.assertIsInstance(saved_cov, dict)
        self.assertEqual(saved_cov["coverage_rate"], 60.0)
        self.assertEqual(saved_cov["checked_at"], task_data["checked_at"])
        self.assertEqual(saved_cov["outline_fingerprint"], expected_fp)
        self.assertEqual(saved_cov["tender_version"], task_data["tender_version"])
        self.assertTrue(saved_cov["used_ai"])
        self.assertFalse(ol_saved["score_coverage_stale"])

        # 普通只读 GET /score-coverage（use_ai=False）绝不覆写已保存的 AI 核对结果
        r_readonly = await self.client.get(f"/api/generate/{pid}/score-coverage")
        self.assertEqual(r_readonly.status_code, 200, r_readonly.text)
        self.assertFalse(r_readonly.json()["data"]["used_ai"])
        r_ol_after_get = await self.client.get(f"/api/generate/{pid}/outline")
        self.assertEqual(r_ol_after_get.status_code, 200, r_ol_after_get.text)
        self.assertTrue(r_ol_after_get.json()["score_coverage_result"]["used_ai"])
        self.assertEqual(
            r_ol_after_get.json()["score_coverage_result"]["checked_at"],
            task_data["checked_at"],
        )

        # 3) 用户手动修改目录标题并 PUT /outline 保存 -> 保留上次核对结果且自动标记 score_coverage_stale == True
        edited_nodes = [
            {
                "id": "ch_1",
                "title": "第一章 总体架构方案（修订版）",
                "level": 1,
                "children": [
                    {"id": "ch_1_1", "title": "1.1 微服务与双活高可用设计", "level": 2, "children": []},
                ],
            },
            {
                "id": "ch_2",
                "title": "第二章 运维保障方案",
                "level": 1,
                "children": [],
            },
        ]
        r_edit = await self.client.put(f"/api/generate/{pid}/outline", json={"nodes": edited_nodes})
        self.assertEqual(r_edit.status_code, 200, r_edit.text)

        r_ol_stale = await self.client.get(f"/api/generate/{pid}/outline")
        self.assertEqual(r_ol_stale.status_code, 200, r_ol_stale.text)
        ol_stale = r_ol_stale.json()
        self.assertIsInstance(ol_stale["score_coverage_result"], dict)
        self.assertEqual(ol_stale["score_coverage_result"]["coverage_rate"], 60.0)
        self.assertEqual(ol_stale["score_coverage_result"]["checked_at"], task_data["checked_at"])
        self.assertTrue(ol_stale["score_coverage_stale"])

        # 4) 删除项目全部招标文件 -> GET /outline 不再泄露旧版本的 score_coverage_result
        async with async_session()() as db:
            doc_ids = [
                str(d.id)
                for d in (
                    await db.execute(
                        select(Document).where(
                            Document.project_id == pid,
                            Document.type == DocumentType.TENDER.value,
                        )
                    )
                ).scalars().all()
            ]
        self.assertGreaterEqual(len(doc_ids), 1)
        for did in doc_ids:
            r_del = await self.client.delete(f"/api/interpret/document/{did}")
            self.assertEqual(r_del.status_code, 200, r_del.text)

        r_ol_after_del = await self.client.get(f"/api/generate/{pid}/outline")
        self.assertEqual(r_ol_after_del.status_code, 200, r_ol_after_del.text)
        ol_after_del = r_ol_after_del.json()
        self.assertIsNone(ol_after_del["score_coverage_result"])
        self.assertFalse(ol_after_del["score_coverage_stale"])
        self.assertNotIn("score_coverage_result", ol_after_del["outline"] or {})

    async def test_score_coverage_async_preflight_cancel_and_autosave_preempt(self) -> None:
        # 1) 无评分数据项目调用 async_mode=true 秒级返回 400
        pid_empty = await self._create_project_with_multi_docs("无评分矩阵异步预检测试")
        r_no_matrix = await self.client.post(
            f"/api/generate/{pid_empty}/score-coverage?async_mode=true",
            json={"use_ai": True},
        )
        self.assertEqual(r_no_matrix.status_code, 400, r_no_matrix.text)
        self.assertIn("暂无评分矩阵数据", r_no_matrix.text)

        # 2) 准备有评分矩阵与已保存核对结果的项目，验证取消任务与 auto_save 抢占取消旧任务
        pid = await self._create_project_with_multi_docs("评分核对取消与自动保存抢占测试")
        async with async_session()() as db:
            db.add(
                Analysis(
                    project_id=pid,
                    dimensions={
                        "_key_points": {
                            "scoring_points": [
                                {"id": "SP-101", "category": "技术", "item": "平台总体架构", "score": 50},
                                {"id": "SP-102", "category": "售后", "item": "驻场应急保障", "score": 50},
                            ]
                        }
                    },
                    scoring_matrix={
                        "rows": [
                            {"seq": 1, "id": "SP-101", "item": "平台总体架构", "category": "技术", "score": 50},
                            {"seq": 2, "id": "SP-102", "item": "驻场应急保障", "category": "售后", "score": 50},
                        ],
                        "total_score": 100.0,
                    },
                    risk_flags={},
                )
            )
            await db.commit()

        base_nodes = [
            {"id": "c1", "title": "第一章 平台总体架构设计", "level": 1, "score_mapping": ["SP-101"], "children": []},
        ]
        await self.client.put(f"/api/generate/{pid}/outline", json={"nodes": base_nodes})
        # 先同步持久化一版 50% 基准结果
        r_sync = await self.client.post(
            f"/api/generate/{pid}/score-coverage",
            json={"use_ai": False, "persist": True},
        )
        self.assertEqual(r_sync.status_code, 200, r_sync.text)
        baseline_checked_at = r_sync.json()["data"]["checked_at"]

        # 2a) 启动可挂起异步核对并通过 /api/tasks/{id}/cancel 取消 -> 任务取消且不污染已保存基准结果
        started_cancel = asyncio.Event()
        never_release = asyncio.Event()

        class _SlowCancelLLM:
            default_model = "mock-slow-cancel"

            async def collect_json(self, messages: list[dict[str, Any]], **kwargs) -> Any:
                started_cancel.set()
                await never_release.wait()
                return {"results": []}

        with patch.object(
            generate_router,
            "get_agent_llm",
            new=AsyncMock(return_value=_SlowCancelLLM()),
        ):
            r_t1 = await self.client.post(
                f"/api/generate/{pid}/score-coverage?async_mode=true",
                json={"use_ai": True},
            )
            self.assertEqual(r_t1.status_code, 200, r_t1.text)
            tid_1 = r_t1.json()["task_id"]
            await asyncio.wait_for(started_cancel.wait(), timeout=5.0)

            r_cancel = await self.client.post(f"/api/tasks/{tid_1}/cancel")
            self.assertEqual(r_cancel.status_code, 200, r_cancel.text)
            self.assertTrue(r_cancel.json()["cancelled"])
            self.assertEqual(r_cancel.json()["status"], "cancelled")

            done_1 = await self._poll_global_task(tid_1)
            self.assertEqual(done_1["status"], "cancelled")

        ol_after_cancel = (await self.client.get(f"/api/generate/{pid}/outline")).json()
        self.assertEqual(ol_after_cancel["score_coverage_result"]["coverage_rate"], 50.0)
        self.assertEqual(ol_after_cancel["score_coverage_result"]["checked_at"], baseline_checked_at)
        self.assertFalse(ol_after_cancel["score_coverage_stale"])

        # 2b) 旧任务仍在跑时，发起 auto_save=True 补齐缺漏章节 -> 取消旧任务、新目录落库、结果更新为 100%
        started_old = asyncio.Event()
        call_counter = {"n": 0}

        class _PreemptLLM:
            default_model = "mock-preempt"

            async def collect_json(self, messages: list[dict[str, Any]], **kwargs) -> Any:
                call_counter["n"] += 1
                if call_counter["n"] == 1:
                    started_old.set()
                    await never_release.wait()
                return {
                    "results": [
                        {"idx": 1, "covered": True, "matched_node_id": "c1", "matched_section": "第一章 平台总体架构设计"},
                        {"idx": 2, "covered": True, "matched_node_id": "c2", "matched_section": "第二章 驻场应急保障方案"},
                    ]
                }

        with patch.object(
            generate_router,
            "get_agent_llm",
            new=AsyncMock(return_value=_PreemptLLM()),
        ):
            r_old = await self.client.post(
                f"/api/generate/{pid}/score-coverage?async_mode=true",
                json={"use_ai": True},
            )
            self.assertEqual(r_old.status_code, 200, r_old.text)
            old_tid = r_old.json()["task_id"]
            await asyncio.wait_for(started_old.wait(), timeout=5.0)

            expanded_nodes = [
                *base_nodes,
                {"id": "c2", "title": "第二章 驻场应急保障方案", "level": 1, "children": []},
            ]
            r_new = await self.client.post(
                f"/api/generate/{pid}/score-coverage?async_mode=true",
                json={"nodes": expanded_nodes, "auto_save": True, "use_ai": True},
            )
            self.assertEqual(r_new.status_code, 200, r_new.text)
            new_body = r_new.json()
            self.assertFalse(new_body["already_running"])
            self.assertNotEqual(new_body["task_id"], old_tid)

            old_final = await self._poll_global_task(old_tid)
            self.assertEqual(old_final["status"], "cancelled")

            new_final = await self._poll_global_task(new_body["task_id"])
            self.assertEqual(new_final["status"], "completed", new_final)
            self.assertTrue(new_final["result"]["saved"])
            self.assertEqual(new_final["result"]["data"]["coverage_rate"], 100.0)

        ol_final = (await self.client.get(f"/api/generate/{pid}/outline")).json()
        self.assertEqual(ol_final["score_coverage_result"]["coverage_rate"], 100.0)
        self.assertFalse(ol_final["score_coverage_stale"])
        self.assertEqual(len(ol_final["outline"]["chapters"]), 2)

    async def test_multi_doc_corpus_counts_multiline_page_anchors_and_outline_surfaces_scope_warnings(self) -> None:
        # 1) 验证 _get_project_multi_doc_corpus 在缺少 doc_metadata.page_count 时，能正确从多行文本 [[P:n]] 统计总页数
        pid = await self._create_project_with_multi_docs("多行页码锚点计数与引用提示验证")
        async with async_session()() as db:
            docs_rows = list((await db.execute(select(Document).where(Document.project_id == pid))).scalars().all())
            for d_row in docs_rows:
                d_row.doc_metadata = {}
            await db.commit()
            proj = (await db.execute(select(Project).where(Project.id == pid))).scalar_one()
            corpus_text, avail_docs = await generate_router._get_project_multi_doc_corpus(db, proj)
        self.assertTrue(avail_docs)
        by_name = {d["file_name"]: d for d in avail_docs}
        self.assertGreaterEqual(by_name["招标文件.pdf"]["page_count"], 12)

        # 2) 验证 OutlineGenSkill 命中指定页码时返回 scoped_summary_label，未命中时把提示透传至 warnings
        def _ok_handler(messages: list[dict[str, Any]], _call_idx: int, _kwargs: dict[str, Any]) -> dict[str, Any]:
            sys_m = messages[0]["content"]
            if "一级目录" in sys_m:
                return {"chapters": [{"title": "第一章 核心技术要求", "chapter_type": "tech"}]}
            return {"children": [{"title": "1.1 系统性能指标", "children": []}]}

        res_hit = await OutlineGenSkill().execute(
            SkillContext(
                project_id=pid,
                db=None,
                llm=_ScriptedLLM(_ok_handler),
                parameters={
                    "mode": "aligned",
                    "document_text": corpus_text,
                    "available_docs": avail_docs,
                    "feedback": "按《招标文件.pdf》第12-13页生成大纲",
                },
            )
        )
        self.assertTrue(res_hit.success, res_hit.error)
        self.assertIn("招标文件.pdf", res_hit.data.get("scoped_summary_label") or "")

        res_miss = await OutlineGenSkill().execute(
            SkillContext(
                project_id=pid,
                db=None,
                llm=_ScriptedLLM(_ok_handler),
                parameters={
                    "mode": "aligned",
                    "document_text": corpus_text,
                    "available_docs": avail_docs,
                    "feedback": "按《不存在的文件.pdf》第999页生成大纲",
                },
            )
        )
        self.assertTrue(res_miss.success, res_miss.error)
        self.assertTrue(
            any("不存在的文件.pdf" in w or "未匹配" in w or "未能" in w for w in (res_miss.warnings or [])),
            res_miss.warnings,
        )


class TestScoreCoverageAndFourLevelUnitSpecs(unittest.IsolatedAsyncioTestCase):
    """任务 1 & 任务 2 核心单测：评分覆盖双层引擎 + 1~4 级大纲与四级小节递归切分/替换/点名。"""

    async def test_score_coverage_rule_layer_reads_bindings_and_rejects_generic_false_positive(self) -> None:
        outline_sections = [
            {"id": "n1", "title": "第一章 项目基本信息", "level": 1, "children": []},
            {"id": "n2", "title": "第二章 安全管理方案", "level": 1, "children": []},
            {
                "id": "n3",
                "title": "第三章 项目实施与团队",
                "level": 1,
                "children": [
                    {
                        "id": "n3_1",
                        "title": "3.1 组织架构",
                        "level": 2,
                        "children": [
                            {
                                "id": "n3_1_1",
                                "title": "3.1.1 核心人员配置",
                                "level": 3,
                                "children": [
                                    {
                                        "id": "n3_1_1_1",
                                        "title": "3.1.1.1 项目经理与技术负责人履历",
                                        "level": 4,
                                        "score_mapping": [{"sp_id": "SP-2", "score": 15}],
                                        "children": [],
                                    }
                                ],
                            }
                        ],
                    }
                ],
            },
            {
                "id": "n4",
                "title": "第四章 同类项目业绩及证明",
                "level": 1,
                "children": [],
            },
            {
                "id": "n5",
                "title": "第五章 售后服务方案",
                "level": 1,
                "score_mapping": ["sp_4"],
                "children": [],
            },
        ]
        scoring_points = [
            {"id": "SP-001", "category": "技术", "item": "信息安全等级保护设计", "score": 20},
            {"id": "SP-002", "category": "团队", "item": "拟派项目负责人资历", "score": 15},
            {"id": "SP-003", "category": "商务", "item": "类似项目业绩", "score": 10},
            {"id": "SP-004", "category": "售后", "item": "运维响应与培训承诺", "score": 15},
        ]

        res = await ScoreCoverageSkill().execute(
            SkillContext(
                project_id="proj-cov-rule",
                db=None,
                llm=None,
                parameters={
                    "scoring_points": scoring_points,
                    "outline_sections": outline_sections,
                    "use_ai": False,
                },
            )
        )
        self.assertTrue(res.success, res.error)
        data = res.data
        self.assertFalse(data["used_ai"])
        # 严格拒绝《项目基本信息》/《安全管理方案》对《信息安全等级保护设计》的单泛词假覆盖！
        self.assertNotIn("信息安全等级保护设计", data["coverage_map"])
        # 精确直读四级节点 score_mapping（SP-2 <-> SP-002）与一级节点 score_mapping（sp_4 <-> SP-004）
        self.assertEqual(data["coverage_map"]["拟派项目负责人资历"], "3.1.1.1 项目经理与技术负责人履历")
        self.assertEqual(data["coverage_map"]["运维响应与培训承诺"], "第五章 售后服务方案")
        # 未绑定但高置信专业词重合（类似项目业绩 <-> 同类项目业绩及证明）精准命中
        self.assertEqual(data["coverage_map"]["类似项目业绩"], "第四章 同类项目业绩及证明")
        self.assertEqual(data["covered_items"], 3)
        self.assertEqual(data["uncovered_items"], 1)
        self.assertEqual(data["uncovered_detail"][0]["score_item"], "信息安全等级保护设计")
        self.assertEqual(data["uncovered_detail"][0]["suggested_parent_id"], "")
        self.assertEqual(data["uncovered_detail"][0]["suggested_parent_title"], "")

    async def test_score_coverage_ai_timeout_gracefully_falls_back_to_rule_layer(self) -> None:
        def _timeout_handler(_messages, _call_no, _kwargs):
            raise TimeoutError("模拟 AI 语义核对超时")

        res = await ScoreCoverageSkill().execute(
            SkillContext(
                project_id="proj-cov-timeout",
                db=None,
                llm=_ScriptedLLM(_timeout_handler),
                parameters={
                    "scoring_points": [
                        {"id": "SP-001", "category": "技术", "item": "信息安全等级保护设计", "score": 20},
                        {"id": "SP-002", "category": "售后", "item": "售后服务方案", "score": 10},
                    ],
                    "outline_sections": [
                        {"id": "n1", "title": "项目基本信息", "level": 1, "children": []},
                        {"id": "n2", "title": "售后服务方案", "level": 1, "children": []},
                    ],
                    "use_ai": True,
                },
            )
        )
        self.assertTrue(res.success, res.error)
        self.assertFalse(res.data["used_ai"])
        self.assertNotIn("信息安全等级保护设计", res.data["coverage_map"])
        self.assertEqual(res.data["coverage_map"]["售后服务方案"], "售后服务方案")

    async def test_outline_gen_preserves_four_levels_end_to_end(self) -> None:
        def _four_level_handler(messages: list[dict[str, Any]], _call_no: int, _kwargs: dict[str, Any]) -> dict[str, Any]:
            sys_m = messages[0]["content"]
            if "一级目录" in sys_m:
                return {
                    "chapters": [
                        {"id": "ch_1", "title": "第一章 总体架构", "chapter_type": "tech"},
                        {"id": "ch_2", "title": "第二章 实施方案", "chapter_type": "impl"},
                        {"id": "ch_3", "title": "第三章 售后服务", "chapter_type": "service"},
                    ]
                }
            return {
                "children": [
                    {
                        "id": "sec_1",
                        "title": "1.1 数据处理中心",
                        "children": [
                            {
                                "id": "sub_1",
                                "title": "1.1.1 采集子系统",
                                "children": [
                                    {"id": "leaf_1", "title": "1.1.1.1 协议适配引擎", "children": []},
                                    {"id": "leaf_2", "title": "1.1.1.2 边缘缓存机制", "children": []},
                                ],
                            }
                        ],
                    }
                ]
            }

        res = await OutlineGenSkill().execute(
            SkillContext(
                project_id="proj-l4-outline",
                db=None,
                llm=_ScriptedLLM(_four_level_handler),
                parameters={"mode": "free", "document_text": "智慧城市平台建设招标文件正文内容。"},
            )
        )
        self.assertTrue(res.success, res.error)
        ch0 = res.data["outline"]["chapters"][0]
        l2 = ch0["children"][0]
        l3 = l2["children"][0]
        l4_list = l3["children"]
        self.assertEqual(l2["level"], 2)
        self.assertEqual(l3["level"], 3)
        self.assertEqual(len(l4_list), 2)
        self.assertEqual([n["level"] for n in l4_list], [4, 4])
        self.assertEqual([n["id"] for n in l4_list], ["leaf_1", "leaf_2"])
        self.assertEqual([n["title"] for n in l4_list], ["1.1.1.1 协议适配引擎", "1.1.1.2 边缘缓存机制"])

        # 验证 _fix_outline_node / _format_outline_summary / _format_single_chapter_suboutline / 增量序列化与对齐均无损保留四级
        fixed = _fix_outline_node(ch0, "", 1, 1)
        self.assertEqual(len(fixed["children"][0]["children"][0]["children"]), 2)
        summary = _format_outline_summary([fixed])
        self.assertIn("1.1.1.1 协议适配引擎", summary)
        self.assertIn("1.1.1.2 边缘缓存机制", summary)
        sub_summary = _format_single_chapter_suboutline(fixed)
        self.assertIn("1.1.1.1 协议适配引擎", sub_summary)
        serialized = _serialize_baseline_tree_for_edit([fixed])
        self.assertEqual(len(serialized[0]["children"][0]["children"][0]["children"]), 2)
        reconciled, _ = _reconcile_incremental_outline(serialized, [fixed])
        self.assertEqual(
            [n["id"] for n in reconciled[0]["children"][0]["children"][0]["children"]],
            ["leaf_1", "leaf_2"],
        )

    async def test_four_level_subsection_ops_and_content_gen_headings(self) -> None:
        # 1) format_section_heading 2/3/4 级编号与原编号保留
        self.assertEqual(format_section_heading("协议适配引擎", 0, depth=4), "1. 协议适配引擎")
        self.assertEqual(format_section_heading("边缘缓存机制", 1, depth=4), "2. 边缘缓存机制")
        self.assertEqual(format_section_heading("2.1.1.1 协议适配引擎", 0, depth=4), "2.1.1.1 协议适配引擎")
        self.assertEqual(format_section_heading("1. 协议适配引擎", 0, depth=4), "1. 协议适配引擎")

        outline_node = {
            "id": "ch_2",
            "title": "第二章 平台设计",
            "level": 1,
            "chapter_type": "tech",
            "children": [
                {
                    "id": "n_2_1",
                    "title": "2.1 数据处理中心",
                    "level": 2,
                    "children": [
                        {
                            "id": "n_2_1_1",
                            "title": "2.1.1 采集子系统",
                            "level": 3,
                            "children": [
                                {"id": "n_2_1_1_1", "title": "2.1.1.1 协议适配引擎", "level": 4, "children": []},
                                {"id": "n_2_1_1_2", "title": "2.1.1.2 边缘缓存机制", "level": 4, "children": []},
                            ],
                        },
                        {"id": "n_2_1_2", "title": "2.1.2 数据治理引擎", "level": 3, "children": []},
                    ],
                },
                {"id": "n_2_2", "title": "2.2 安全合规保障", "level": 2, "children": []},
            ],
        }

        # 2) collect_subsection_units 与 collect_generation_units 完整祖先链与组头
        units = collect_subsection_units(outline_node)
        gen_units = collect_generation_units(outline_node)
        self.assertEqual([u["sub_node_id"] for u in units], ["n_2_1_1_1", "n_2_1_1_2", "n_2_1_2", "n_2_2"])
        self.assertEqual([u["sub_node_id"] for u in gen_units], ["n_2_1_1_1", "n_2_1_1_2", "n_2_1_2", "n_2_2"])
        self.assertEqual([u["level"] for u in units], [4, 4, 3, 2])
        self.assertEqual(units[0]["ancestor_ids"], ["n_2_1", "n_2_1_1"])
        self.assertEqual(units[0]["ancestor_titles"], ["2.1 数据处理中心", "2.1.1 采集子系统"])
        self.assertEqual(units[0]["ancestor_headings"], ["## 2.1 数据处理中心", "### 2.1.1 采集子系统"])
        self.assertEqual(units[0]["emit_group_headings"], ["## 2.1 数据处理中心", "### 2.1.1 采集子系统"])
        self.assertEqual(units[1]["emit_group_headings"], [])
        self.assertEqual(units[0]["markdown_heading"], "#### 2.1.1.1 协议适配引擎")
        self.assertEqual(units[2]["markdown_heading"], "### 2.1.2 数据治理引擎")
        self.assertEqual(units[3]["markdown_heading"], "## 2.2 安全合规保障")

        # 3) resolve_target_subsection_units：显式四级叶子/三级父节/二级父节 + 自然语言四级/三级编号展开
        r_l4 = resolve_target_subsection_units(outline_node, target_sub_node_ids=["n_2_1_1_2"])
        self.assertTrue(r_l4["is_targeted"])
        self.assertEqual(r_l4["target_sub_node_ids"], ["n_2_1_1_2"])

        r_l3_parent = resolve_target_subsection_units(outline_node, target_sub_node_ids=["n_2_1_1"])
        self.assertEqual(r_l3_parent["target_sub_node_ids"], ["n_2_1_1_1", "n_2_1_1_2"])

        r_l2_parent = resolve_target_subsection_units(outline_node, target_sub_node_ids=["n_2_1"])
        self.assertEqual(r_l2_parent["target_sub_node_ids"], ["n_2_1_1_1", "n_2_1_1_2", "n_2_1_2"])

        r_nl_l4 = resolve_target_subsection_units(
            outline_node,
            revision_instruction="重写 2.1.1.1 和 2.1.1.2，补充并发指标",
        )
        self.assertTrue(r_nl_l4["is_targeted"])
        self.assertEqual(r_nl_l4["target_sub_node_ids"], ["n_2_1_1_1", "n_2_1_1_2"])

        r_nl_l3 = resolve_target_subsection_units(
            outline_node,
            revision_instruction="把 2.1.1 重写一遍，强化断网续传说明",
        )
        self.assertTrue(r_nl_l3["is_targeted"])
        self.assertEqual(r_nl_l3["target_sub_node_ids"], ["n_2_1_1_1", "n_2_1_1_2"])

        # 4) 缺失三级祖先标题时插入四级小节：仅补齐缺失的 ### 2.1.1，不重复 ## 2.1，兄弟 2.1.2/2.2 逐字不变
        partial_without_l3_header = "\n\n".join([
            "## 2.1 数据处理中心",
            "### 2.1.2 数据治理引擎\n治理引擎逐字锁定（VERBATIM-2.1.2）。",
            "## 2.2 安全合规保障\n安全合规逐字锁定（VERBATIM-2.2）。",
        ])
        ins_res = replace_or_insert_subsection(
            partial_without_l3_header,
            outline_node,
            "n_2_1_1_1",
            "协议适配补写正文（NEW-2.1.1.1）。",
        )
        self.assertEqual(ins_res["action"], "inserted")
        merged = ins_res["content"]
        self.assertEqual(merged.count("## 2.1 数据处理中心"), 1)
        self.assertEqual(merged.count("### 2.1.1 采集子系统"), 1)
        self.assertIn("#### 2.1.1.1 协议适配引擎\n协议适配补写正文（NEW-2.1.1.1）。", merged)
        self.assertIn("### 2.1.2 数据治理引擎\n治理引擎逐字锁定（VERBATIM-2.1.2）。", merged)
        self.assertIn("## 2.2 安全合规保障\n安全合规逐字锁定（VERBATIM-2.2）。", merged)
        self.assertLess(merged.index("## 2.1 数据处理中心"), merged.index("### 2.1.1 采集子系统"))
        self.assertLess(merged.index("### 2.1.1 采集子系统"), merged.index("#### 2.1.1.1 协议适配引擎"))
        self.assertLess(merged.index("#### 2.1.1.1 协议适配引擎"), merged.index("### 2.1.2 数据治理引擎"))

        # 5) 整章首次生成产出严格 ## / ### / #### 树形 Markdown 且无重复祖先标题
        def _l4_gen_handler(messages: list[dict[str, Any]], _call_no: int, _kwargs: dict[str, Any]) -> dict[str, Any]:
            sys_m = messages[0]["content"]
            if "2.1.1.1 协议适配引擎" in sys_m:
                return {"content": "协议适配引擎支持主流工业与视频协议高并发接入，延迟低于 10ms。"}
            if "2.1.1.2 边缘缓存机制" in sys_m:
                return {"content": "边缘缓存支持 72 小时离线缓存与断点续传机制，丢包率为 0%。"}
            if "2.1.2 数据治理引擎" in sys_m:
                return {"content": "数据治理引擎内置 200 条清洗校验规则，准确率不低于 99.9%。"}
            return {"content": "安全合规保障严格遵循 GB/T 22239 等保三级与国密 SM4 全链路加密。"}

        gen_res = await ContentGenSkill().execute(
            SkillContext(
                project_id="proj-l4-gen",
                db=None,
                llm=_ScriptedLLM(_l4_gen_handler),
                parameters={
                    "mode": "C",
                    "chapter_title": "第二章 平台设计",
                    "chapter_outline": outline_node,
                },
            )
        )
        self.assertTrue(gen_res.success, gen_res.error)
        md = gen_res.data["content"]
        self.assertEqual(md.count("## 2.1 数据处理中心"), 1)
        self.assertEqual(md.count("### 2.1.1 采集子系统"), 1)
        self.assertIn("#### 2.1.1.1 协议适配引擎\n", md)
        self.assertIn("#### 2.1.1.2 边缘缓存机制\n", md)
        self.assertIn("### 2.1.2 数据治理引擎\n", md)
        self.assertIn("## 2.2 安全合规保障\n", md)
        # 解析回校验全部 4 个叶子小节 100% 命中
        parsed_back = parse_chapter_subsections(md, outline_node)
        self.assertEqual(len(parsed_back["subsections"]), 4)
        self.assertTrue(all(s["matched"] and s["has_content"] for s in parsed_back["subsections"]))
        self.assertIn("n_2_1", parsed_back["group_boundaries"])
        self.assertIn("n_2_1_1", parsed_back["group_boundaries"])

    async def test_extract_scoring_item_score_multi_source_and_anti_false_positive(self) -> None:
        # 1) 验证源头 scoring schema 明确要求 name、score 与 description
        scoring_dim_def = next(d for d in INTERPRET_DIMENSIONS if d["id"] == "scoring")
        self.assertEqual(
            scoring_dim_def["schema"]["scoring_items"],
            "各项评分细则列表（每项含name、score数字满分值和description评判细则）",
        )
        self.assertIs(extract_scoring_item_score, matrix_extract_scoring_item_score)

        # 2) 显式分值字段（0 / 0.0 / None / "" 绝不提前短路）+ weight 百分比过滤
        self.assertEqual(extract_scoring_item_score({"score": 0, "max_score": 12}), 12.0)
        self.assertEqual(extract_scoring_item_score({"score": 0.0, "full_score": "15分"}), 15.0)
        self.assertEqual(extract_scoring_item_score({"score": None, "points": "7.5"}), 7.5)
        self.assertEqual(extract_scoring_item_score({"score": "", "分值": "9.5分"}), 9.5)
        self.assertEqual(extract_scoring_item_score({"score": 0, "满分": 8}), 8.0)
        self.assertEqual(extract_scoring_item_score({"score": 0, "standard_score": 5}), 5.0)
        self.assertEqual(extract_scoring_item_score({"score": 0, "item_score": "6.5分"}), 6.5)
        self.assertEqual(extract_scoring_item_score({"score": 0, "sub_score": 4}), 4.0)
        self.assertEqual(extract_scoring_item_score({"score": 0, "标准分": "5分"}), 5.0)
        self.assertEqual(extract_scoring_item_score({"score": 0, "配分": "6分"}), 6.0)
        self.assertEqual(extract_scoring_item_score({"score": 0, "赋分": 7}), 7.0)
        self.assertEqual(extract_scoring_item_score({"score": 0, "得分": "3分"}), 3.0)
        self.assertEqual(extract_scoring_item_score({"score": 0, "weight": "30%"}), 0.0)
        self.assertEqual(extract_scoring_item_score({"score": 0, "权重": "40%"}), 0.0)
        self.assertEqual(extract_scoring_item_score({"score": 0, "weight": "20%（10分）"}), 10.0)

        # 3) score_tiers 分档数组取最高正分值
        self.assertEqual(
            extract_scoring_item_score({
                "score": 0,
                "score_tiers": [
                    {"level": "优", "range": [7, 10]},
                    {"level": "良", "range": [4, 6]},
                    {"level": "差", "range": [0, 3]},
                ],
            }),
            10.0,
        )
        self.assertEqual(
            extract_scoring_item_score({
                "score": None,
                "score_tiers": [
                    {"level": "一档", "max_score": 8.5},
                    {"level": "二档", "score": 5},
                ],
            }),
            8.5,
        )

        # 4) 标题末尾括号、明确上限锚点、零起点区间、句首分值声明、多档位并列
        self.assertEqual(
            extract_scoring_item_score({
                "score": 0,
                "item": "总体架构设计（10分）",
                "criteria": "近3年成熟案例不少于5个",
            }),
            10.0,
        )
        self.assertEqual(
            extract_scoring_item_score({
                "score": 0,
                "item": "同类项目业绩",
                "criteria": "近3年业绩，每提供一个得2分，最高得6分",
            }),
            6.0,
        )
        self.assertEqual(
            extract_scoring_item_score({
                "score": 0,
                "item": "应急响应预案",
                "criteria": "根据响应速度与演练完备性得0-8分",
            }),
            8.0,
        )
        self.assertEqual(
            extract_scoring_item_score({
                "score": 0,
                "item": "运维保障（0～5分）",
                "criteria": "提供驻场服务承诺",
            }),
            5.0,
        )
        self.assertEqual(
            extract_scoring_item_score({
                "score": 0,
                "name": "培训方案",
                "description": "5分，方案科学合理、课时安排完整",
            }),
            5.0,
        )
        self.assertEqual(
            extract_scoring_item_score({
                "score": 0,
                "name": "现场演示",
                "description": "优得10分，良得7分，一般得4分，差得1分",
            }),
            10.0,
        )
        self.assertEqual(
            extract_scoring_item_score({
                "score": 0,
                "name": "系统扩展性",
                "description": "第一档（8-10分）；第二档（4-7分）；第三档（0-3分）",
            }),
            10.0,
        )

        # 4.5) 扩展中文评分表述：单条件得X分、非零区间、前导基准+扣分、criteria末尾括号、扩展锚点、source.quote 管道表格行
        self.assertEqual(
            extract_scoring_item_score({
                "score": 0,
                "item": "质量体系认证",
                "criteria": "提供ISO9001证书得2分",
            }),
            2.0,
        )
        self.assertEqual(
            extract_scoring_item_score({
                "score": 0,
                "item": "总体实施方案",
                "criteria": "方案科学合理得5-6分；基本可行得3-4分；一般得1-2分",
            }),
            6.0,
        )
        self.assertEqual(
            extract_scoring_item_score({
                "score": 0,
                "item": "项目组织方案",
                "criteria": "方案科学合理得5-6分；基本可行得3-4分；不满足得0-1分",
            }),
            6.0,
        )
        self.assertEqual(
            extract_scoring_item_score({
                "score": 0,
                "item": "响应程度",
                "criteria": "完全满足得4分，部分满足得2分，不满足得0分",
            }),
            4.0,
        )
        self.assertEqual(
            extract_scoring_item_score({
                "score": 0,
                "item": "技术参数偏离",
                "criteria": "完全满足得10分，每缺一项扣2分",
            }),
            10.0,
        )
        self.assertEqual(
            extract_scoring_item_score({
                "score": 0,
                "item": "关键条款偏离",
                "criteria": "完全满足要求得10分，每有一项负偏离扣2分",
            }),
            10.0,
        )
        self.assertEqual(
            extract_scoring_item_score({
                "score": 0,
                "item": "偏离扣分项",
                "criteria": "优得10分，每出现1项负偏离扣2分",
            }),
            10.0,
        )
        self.assertEqual(
            extract_scoring_item_score({
                "score": 0,
                "item": "完整性扣分项",
                "criteria": "每缺一项扣1分，扣完为止（5分）",
            }),
            5.0,
        )
        self.assertEqual(
            extract_scoring_item_score({
                "score": 0,
                "item": "多档括号项",
                "criteria": "优（10分）；良（7分）；差（1分）",
            }),
            10.0,
        )
        for anchor_expr, exp_val in (
            ("标准分5分，方案完整", 5.0),
            ("配分5分，提供相关证明", 5.0),
            ("赋分5分，满足全部需求", 5.0),
            ("基础分5分，按偏离扣分", 5.0),
            ("基准分5分，按偏离扣分", 5.0),
            ("每提供一项得2分，封顶6分", 6.0),
            ("每提供一项得2分，限得6分", 6.0),
            ("每提供一项得2分，累计不超过6分", 6.0),
            ("每提供一项得2分，合计不超过6分", 6.0),
            ("共计6分，分项考核", 6.0),
            ("满分：6，方案科学可行", 6.0),
            ("标准分: 7.5，响应完整", 7.5),
        ):
            self.assertEqual(
                extract_scoring_item_score({"score": 0, "item": "测试项", "criteria": anchor_expr}),
                exp_val,
                f"锚点提取失败: {anchor_expr}",
            )

        # source.quote / source_quote 管道表格行分值提取与序号列排除
        self.assertEqual(
            extract_scoring_item_score({
                "seq": 1,
                "item": "总体方案",
                "score": 0,
                "criteria": "方案科学合理",
                "source": {"quote": "| 1 | 总体方案 | 5 | 方案科学合理 |"},
            }),
            5.0,
        )
        self.assertEqual(
            extract_scoring_item_score({
                "seq": 5,
                "item": "总体方案",
                "score": 0,
                "source_quote": "| 5 | 总体方案 | 5 | 方案科学合理 |",
            }),
            5.0,
        )
        self.assertEqual(
            extract_scoring_item_score({
                "seq": 2,
                "item": "项目团队",
                "score": 0,
                "source": {"quote": "| 2 | 项目团队 | 人员配置齐全 | 8分 |"},
            }),
            8.0,
        )
        self.assertEqual(
            extract_scoring_item_score({
                "seq": 3,
                "item": "定性审查项",
                "score": 0,
                "source": {"quote": "| 3 | 定性审查项 | 满足基本需求即可 |"},
            }),
            0.0,
        )
        self.assertEqual(
            extract_scoring_item_score({
                "seq": 4,
                "item": "纯权重占比项",
                "score": 0,
                "source": {"quote": "| 4 | 纯权重占比项 | 30% | 满足需求 |"},
            }),
            0.0,
        )

        # 5) 严格防误提：“近3年”“不少于5人”“每提供一个得2分（无上限）”“纯扣分”“无上限加分”“百分比”“分钟/分贝/分包”均不得误判为满分
        self.assertEqual(
            extract_scoring_item_score({
                "score": 0,
                "item": "企业业绩",
                "criteria": "近3年完成类似项目不少于5个，团队不少于8人",
            }),
            0.0,
        )
        self.assertEqual(
            extract_scoring_item_score({
                "score": 0,
                "item": "认证证书",
                "criteria": "每提供一个有效资质证书得2分",
            }),
            0.0,
        )
        self.assertEqual(
            extract_scoring_item_score({
                "score": 0,
                "item": "纯扣分项",
                "criteria": "提供基础方案，每出现1项负偏离扣2分",
            }),
            0.0,
        )
        self.assertEqual(
            extract_scoring_item_score({
                "score": 0,
                "item": "无上限加分项",
                "criteria": "基本满足要求得5分，每多提供一个证书加2分",
            }),
            0.0,
        )
        self.assertEqual(
            extract_scoring_item_score({
                "score": 0,
                "item": "百分比分值项",
                "criteria": "分值：30%",
            }),
            0.0,
        )
        self.assertEqual(
            extract_scoring_item_score({
                "score": 0,
                "item": "非分值单位项",
                "criteria": "响应时间5-10分钟，噪音控制在30-40分贝，覆盖1-3分包",
            }),
            0.0,
        )

        # 5.5) recover_scores_from_tender_text 确定性表格匹配（带表头/跨页/无表头回退）与防误提测试
        sample_tender_tables = "\n".join([
            "## 设备清单表",
            "| 序号 | 设备名称 | 数量 | 单位 |",
            "| --- | --- | --- | --- |",
            "| 1 | GPU推理服务器 | 16 | 台 |",
            "",
            "## 评分权重说明表",
            "| 序号 | 评审因素 | 权重 | 评审标准 |",
            "| --- | --- | --- | --- |",
            "| 1 | 纯百分比项 | 30% | 仅展示百分比权重 |",
            "",
            "## 综合评分标准表",
            "| 序号 | 评审因素 | 分值 | 评审标准 |",
            "| --- | --- | --- | --- |",
            "| 1 | 总体技术方案 | 12 | 架构完整、性能达标 |",
            "[[P:19]]",
            "| 2 | 售后服务与应急响应 | 8分 | 7x24小时响应 |",
            "| 合计 | | 20 | |",
        ])
        recovered_tbl = recover_scores_from_tender_text(
            [
                {"idx": 1, "item_name": "总体技术方案", "score": 0},
                {"idx": 2, "item_name": "售后服务与应急响应", "score": 0},
                {"idx": 3, "item_name": "纯百分比项", "score": 0},
                {"idx": 4, "item_name": "GPU推理服务器", "score": 0},
            ],
            sample_tender_tables,
        )
        self.assertEqual(recovered_tbl, {1: 12.0, 2: 8.0})

        # 无表头管道表格回退：读取标题列紧邻右侧纯数字分值列，支持按列表 0-based 下标返回
        headerless_tbl = "| 1 | 培训与知识转移 | 4 | 培训计划清晰完整 |"
        self.assertEqual(
            recover_scores_from_tender_text([{"item": "培训与知识转移", "score": 0}], headerless_tbl),
            {0: 4.0},
        )

        # 6) 各构建器统一接入验证
        dim_matrix = build_matrix_from_dimensions({
            "scoring": {
                "scoring_items": [
                    {"name": "总体架构设计（10分）", "description": "架构完整"},
                    {"name": "业绩加分", "description": "每提供一个得2分，最高得6分"},
                    "售后服务方案（8分）",
                ]
            }
        })
        self.assertEqual(dim_matrix["total_score"], 24.0)
        self.assertEqual([r["score"] for r in dim_matrix["rows"]], [10.0, 6.0, 8.0])

        kp_matrix = build_matrix_from_key_points({
            "scoring_points": [
                {"item": "安全设计", "score": 0, "max_score": 12},
                {"item": "培训计划", "score": 0, "full_score_criteria": "得0-8分"},
            ]
        })
        self.assertEqual(kp_matrix["total_score"], 20.0)
        self.assertEqual([r["score"] for r in kp_matrix["rows"]], [12.0, 8.0])

        sp_matrix = build_matrix_from_scoring_points([
            {"item": "应急方案", "score": 0, "full_score_criteria": "5分，方案完整可行"},
        ])
        self.assertEqual(sp_matrix["total_score"], 5.0)

        norm_from_dims = _normalize_scoring_points(
            None,
            None,
            {"scoring": {"scoring_items": [{"name": "数据治理（9分）", "description": "规范清晰"}]}},
        )
        self.assertEqual(norm_from_dims[0]["score"], 9.0)

    async def test_score_coverage_unscored_mixed_and_enrich_score_backfill(self) -> None:
        # 1) 全无分值评分表（31 项全 0 分，覆盖 28 项、未覆盖 3 项）
        rows_31 = [
            {"id": f"SP-{i:03d}", "item": f"评审细则项{i:02d}", "category": "技术", "score": 0}
            for i in range(1, 29)
        ] + [
            {"id": "SP-029", "item": "本地化售后网点证明", "category": "售后", "score": 0},
            {"id": "SP-030", "item": "等保三级密码应用", "category": "安全", "score": 0},
            {"id": "SP-031", "item": "应急演练灾备能力", "category": "实施", "score": 0},
        ]
        outline_28 = [
            {
                "id": f"n_{i}",
                "title": f"第{i}章 评审细则项{i:02d}方案",
                "level": 1,
                "score_mapping": [f"SP-{i:03d}"],
                "children": [],
            }
            for i in range(1, 29)
        ]
        res_zero = await ScoreCoverageSkill().execute(
            SkillContext(
                project_id="proj-zero-31",
                db=None,
                llm=None,
                parameters={
                    "scoring_matrix": {"rows": rows_31},
                    "outline_sections": outline_28,
                    "use_ai": False,
                },
            )
        )
        self.assertTrue(res_zero.success, res_zero.error)
        dz = res_zero.data
        self.assertEqual(dz["total_items"], 31)
        self.assertEqual(dz["covered_items"], 28)
        self.assertEqual(dz["uncovered_items"], 3)
        self.assertEqual(dz["total_score"], 0.0)
        self.assertEqual(dz["covered_score"], 0.0)
        self.assertEqual(dz["coverage_rate"], 90.3)
        self.assertFalse(dz["has_scores"])
        self.assertEqual(dz["score_mode"], "item_count")
        for u in dz["uncovered_detail"]:
            self.assertNotIn("0分", u["suggestion"])

        # 2) 混合分值场景（2 项有分值：30分已覆盖 + 10分未覆盖；2 项无分值：1项已覆盖 + 1项未覆盖）
        # 平滑混合覆盖率 = (2/4)*(30/40) + (2/4)*(1/2) = 0.375 + 0.25 = 0.625 -> 62.5%
        res_mixed = await ScoreCoverageSkill().execute(
            SkillContext(
                project_id="proj-mixed",
                db=None,
                llm=None,
                parameters={
                    "scoring_points": [
                        {"id": "SP-001", "item": "核心架构设计", "category": "技术", "score": 30},
                        {"id": "SP-002", "item": "数据容灾备份", "category": "技术", "score": 10},
                        {"id": "SP-003", "item": "项目组织管理", "category": "实施", "score": 0},
                        {"id": "SP-004", "item": "保密合规承诺", "category": "商务", "score": 0},
                    ],
                    "outline_sections": [
                        {"id": "c1", "title": "第一章 核心架构设计", "level": 1, "score_mapping": ["SP-001"], "children": []},
                        {"id": "c2", "title": "第二章 项目组织管理", "level": 1, "score_mapping": ["SP-003"], "children": []},
                    ],
                    "use_ai": False,
                },
            )
        )
        self.assertTrue(res_mixed.success, res_mixed.error)
        dm = res_mixed.data
        self.assertEqual(dm["coverage_rate"], 62.5)
        self.assertTrue(dm["has_scores"])
        self.assertEqual(dm["score_mode"], "mixed")
        self.assertEqual(dm["total_score"], 40.0)
        self.assertEqual(dm["covered_score"], 30.0)
        uncov_by_item = {u["score_item"]: u for u in dm["uncovered_detail"]}
        self.assertIn("（10分）", uncov_by_item["数据容灾备份"]["suggestion"])
        self.assertNotIn("0分", uncov_by_item["保密合规承诺"]["suggestion"])

        # 3) _enrich_with_scoring_points 回填 matrix 漏失分值
        res_enrich = await ScoreCoverageSkill().execute(
            SkillContext(
                project_id="proj-enrich-score",
                db=None,
                llm=None,
                parameters={
                    "scoring_matrix": {
                        "rows": [
                            {"item": "信息安全防护", "category": "技术", "score": 0},
                            {"item": "驻场运维保障", "category": "售后", "score": 0},
                        ]
                    },
                    "scoring_points": [
                        {"id": "SP-001", "item": "信息安全防护", "score": 15},
                        {"id": "SP-002", "item": "驻场运维保障", "score": 0, "full_score_criteria": "本项满分5分"},
                    ],
                    "outline_sections": [
                        {"id": "s1", "title": "第一章 信息安全防护方案", "level": 1, "score_mapping": ["SP-001"], "children": []},
                    ],
                    "use_ai": False,
                },
            )
        )
        self.assertTrue(res_enrich.success, res_enrich.error)
        de = res_enrich.data
        self.assertEqual(de["total_score"], 20.0)
        self.assertEqual(de["covered_score"], 15.0)
        self.assertEqual(de["coverage_rate"], 75.0)
        self.assertTrue(de["has_scores"])
        self.assertEqual(de["score_mode"], "weighted")
        self.assertIn("（5分）", de["uncovered_detail"][0]["suggestion"])

    def test_compute_outline_structure_signature_contract(self) -> None:
        self.assertEqual(generate_router._compute_outline_structure_signature([]), "")
        self.assertEqual(generate_router._compute_outline_structure_signature(None), "")

        chapters = [
            {
                "id": "c1",
                "title": "  第一章 API 接口方案  ",
                "children": [
                    {"id": "c1_1", "title": "1.1 RESTful 架构", "children": []},
                    {"id": "c1_empty", "title": "   ", "children": [{"id": "c1_deep", "title": "1.1.1 鉴权"}]},
                ],
            },
            {
                "id": "c2",
                "title": "第二章 运维保障",
                "children": [],
            },
        ]
        self.assertEqual(
            generate_router._compute_outline_structure_signature(chapters),
            "1:第一章 api 接口方案|2:1.1 restful 架构|3:1.1.1 鉴权|1:第二章 运维保障",
        )


if __name__ == "__main__":
    unittest.main()
