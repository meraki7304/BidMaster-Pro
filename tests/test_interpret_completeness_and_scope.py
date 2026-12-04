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

from core.doc_engine.parsers.pdf_parser import strip_page_anchors
from core.doc_engine.tender_locator import format_multi_doc_tender_text
from core.settings import reset_settings
from core.skill_engine.base import SkillContext
from core.task_manager import TaskManager
from services.database import async_session, close_db, init_db
from services.interpret.persistence import has_valid_interpret_analysis
from services.interpret.skills.interpret_export_skill import InterpretExportSkill
from services.interpret.skills.key_points_skill import (
    TOPIC_SPECS,
    _normalize_commercial_item,
    _normalize_submission_item,
    build_topic_context,
    parse_document_blocks,
    verify_quotes,
)
from services.interpret.skills.risk_alert_skill import RiskAlertSkill
from services.interpret.skills.scoring_matrix_skill import ScoringMatrixSkill
from services.interpret.skills.tender_interpret_skill import (
    DIMENSIONS,
    TenderInterpretSkill,
    _normalize_dimension,
)
from services.interpret.skills.tender_qa_skill import TenderQASkill, retrieve_relevant_passages
from services.interpret.skills.tender_refine_skill import (
    TenderRefineSkill,
    _compact_baseline_for_prompt,
)
from services.main import app
from services.models import Analysis, Document, Project
from services.routers.rbac import seed_rbac_defaults
from services.routers import auth as auth_router
from services.routers import interpret as interpret_router
from services.routers.interpret import (
    build_project_document_structure,
    get_project_tender_text,
)
from sqlalchemy import select


class _FakeLLMGateway:
    def __init__(self, handler=None):
        self.handler = handler
        self.calls: list[list[dict[str, Any]]] = []

    def has_valid_credentials(self) -> bool:
        return True

    async def collect_json(self, messages, temperature=0.0, **kwargs):
        self.calls.append(list(messages))
        if self.handler is not None:
            res = self.handler(messages)
            if asyncio.iscoroutine(res):
                return await res
            return res
        return {}


class InterpretUnitLogicTest(unittest.IsolatedAsyncioTestCase):
    """纯单测：15维度扩展、星号预算防饿死、主题归一化、多文件溯源、范围检索、基线阈值与导出。"""

    def test_15_dimensions_schema_expansion_and_chinese_normalization(self) -> None:
        dims_by_id = {d["id"]: d["schema"] for d in DIMENSIONS}
        self.assertEqual(len(dims_by_id), 15)

        expected_new = {
            "project_info": [
                "max_limit_price",
                "agency_name",
                "delivery_period",
                "project_location",
                "sme_policy",
                "consortium_allowed",
                "import_allowed",
                "site_survey",
            ],
            "technical": [
                "procurement_items",
                "deliverables",
                "team_requirements",
                "sla_and_training",
            ],
            "deposit": ["performance_bond", "agency_fee"],
            "opening": ["bid_validity", "copies_and_sealing", "sample_or_demo"],
            "contract": ["delivery_and_schedule", "ip_and_confidentiality"],
        }
        for dim_id, fields in expected_new.items():
            for field in fields:
                self.assertIn(field, dims_by_id[dim_id], f"{dim_id} 缺少新增字段 {field}")

        # 中文键映射校验
        norm_proj = _normalize_dimension(
            "project_info",
            {
                "最高限价": "480万元",
                "招标代理机构": "XX国际招标有限公司",
                "交货期": "60日历天",
                "实施地点": "北京市海淀区",
                "中小企业扶持政策": "小微企业价格扣除10%",
                "是否接受联合体": "不接受联合体投标",
                "是否允许进口": "不允许进口产品",
                "现场踏勘": "不组织现场踏勘",
            },
        )
        self.assertEqual(norm_proj["max_limit_price"], "480万元")
        self.assertEqual(norm_proj["agency_name"], "XX国际招标有限公司")
        self.assertEqual(norm_proj["delivery_period"], "60日历天")
        self.assertEqual(norm_proj["project_location"], "北京市海淀区")
        self.assertEqual(norm_proj["sme_policy"], "小微企业价格扣除10%")
        self.assertEqual(norm_proj["consortium_allowed"], "不接受联合体投标")
        self.assertEqual(norm_proj["import_allowed"], "不允许进口产品")
        self.assertEqual(norm_proj["site_survey"], "不组织现场踏勘")

        norm_dep = _normalize_dimension(
            "deposit",
            {"履约保证金": "中标金额的5%", "招标代理服务费": "由中标人支付"},
        )
        self.assertEqual(norm_dep["performance_bond"], "中标金额的5%")
        self.assertEqual(norm_dep["agency_fee"], "由中标人支付")

        norm_open = _normalize_dimension(
            "opening",
            {"投标有效期": "90日历天", "分册装订": "正本1份副本4份胶装", "样品要求": "开标前递交样机1台"},
        )
        self.assertEqual(norm_open["bid_validity"], "90日历天")
        self.assertEqual(norm_open["copies_and_sealing"], "正本1份副本4份胶装")
        self.assertEqual(norm_open["sample_or_demo"], "开标前递交样机1台")

    def test_budgets_and_star_window_cap_prevent_starvation_with_file_page_prefixes(self) -> None:
        # 校验各 TOPIC_SPECS 预算已提升至 36000~40000
        budgets = {spec["key"]: spec["budget"] for spec in TOPIC_SPECS}
        self.assertGreaterEqual(budgets["mandatory_technical"], 38000)
        for key, val in budgets.items():
            self.assertGreaterEqual(val, 36000, f"{key} budget 应 >= 36000")

        # 构造超长多文件标书：大量 ★ 行（超过 45k 字）+ 非星号核心采购标的清单/驻场人员/SLA 块
        star_lines = [
            f"★ 第{i}项核心硬件参数：单节点吞吐量不低于{100 + i}Gbps，满足工业级冗余与CMA检测报告要求。"
            + ("详细硬件电气规范与接口协议补充说明。" * 8)
            for i in range(1, 260)
        ]
        doc1 = (
            "[[DOC:doc1|主招标文件.pdf]]\n"
            "[[P:1]]\n"
            "第一章 招标公告\n预算金额：500万元。\n"
            "[[P:12]]\n"
            "第四章 采购需求\n"
            + "\n".join(star_lines)
        )
        doc2 = (
            "[[DOC:doc2|附件1_货物清单与SLA.pdf]]\n"
            "[[P:5]]\n"
            "二、核心采购标的货物清单与交付要求\n"
            "| 序号 | 采购标的设备名称 | 数量 | 单位 | 规格要求 |\n"
            "| --- | --- | --- | --- | --- |\n"
            "| 1 | 智能态势感知分析平台核心节点 | 8 | 台 | 支持全流量威胁检测与日志审计 |\n"
            "| 2 | 分布式数据汇聚网关 | 16 | 套 | 双电源热备、支持国密算法 |\n"
            "[[P:6]]\n"
            "三、实施工期与驻场人员配置及售后运维SLA要求\n"
            "1. 实施工期要求：合同签订后90日历天内完成全部货物交付与系统上线。\n"
            "2. 驻场人员配置要求：提供3名专职驻场工程师，7×24小时响应。\n"
            "3. 售后运维SLA要求：一级故障15分钟响应、2小时恢复，年度可用性不低于99.95%。\n"
        )
        corpus = doc1 + "\n\n" + doc2
        self.assertGreater(len(corpus), 42000)

        blocks = parse_document_blocks(corpus)
        doc2_blocks = [b for b in blocks if b.file_name == "附件1_货物清单与SLA.pdf"]
        self.assertTrue(doc2_blocks, "parse_document_blocks 应按 [[DOC:...]] 拆分并保留 file_name")
        self.assertTrue(any(b.page_start == 5 for b in doc2_blocks))
        self.assertTrue(any(b.page_start == 6 for b in doc2_blocks))

        mt_spec = next(s for s in TOPIC_SPECS if s["key"] == "mandatory_technical")
        ctx_text = build_topic_context(
            text=corpus,
            keywords=mt_spec["keywords"],
            heading_keywords=mt_spec["heading_keywords"],
            budget=mt_spec["budget"],
            include_starred=True,
            table_boost=True,
            blocks=blocks,
        )
        # 必须包含非星号采购标的清单和 SLA，说明 ★ 窗口未占满 68% 饿死常规需求块
        self.assertIn("智能态势感知分析平台核心节点", ctx_text)
        self.assertIn("一级故障15分钟响应", ctx_text)
        # 必须保留可读的文件名与页码前缀，且不泄漏原始 [[DOC: / [[P: 锚点
        self.assertIn("[文件：附件1_货物清单与SLA.pdf | 第 5 页]", ctx_text)
        self.assertNotIn("[[DOC:", ctx_text)
        self.assertNotIn("[[P:", ctx_text)

    def test_theme_normalization_independent_topics(self) -> None:
        cc_bond = _normalize_commercial_item(
            {"topic": "履约担保", "value": "合同总价的5%", "detail": "中标人须在签订合同前提交履约保证金或银行保函"}
        )
        self.assertEqual(cc_bond["topic"], "履约保证金")

        cc_fee = _normalize_commercial_item(
            {"topic": "代理费", "value": "按计价格[2002]1980号下浮20%", "detail": "招标代理服务费由中标人承担"}
        )
        self.assertEqual(cc_fee["topic"], "招标代理服务费")

        cc_ip = _normalize_commercial_item(
            {"topic": "保密", "value": "永久保密", "detail": "定制软件知识产权归采购人所有"}
        )
        self.assertEqual(cc_ip["topic"], "知识产权与保密")

        cc_other = _normalize_commercial_item(
            {"topic": "特殊税务说明", "value": "增值税专用发票", "detail": "开具6%税率发票"}
        )
        self.assertNotEqual(cc_other["topic"], "验收标准")

        sf_sample = _normalize_submission_item(
            {"topic": "现场演示", "requirement": "开标后须进行15分钟系统原型现场演示与述标答辩", "deadline_or_location": "评标室2"}
        )
        self.assertEqual(sf_sample["topic"], "样品/演示/述标")

        sf_copies = _normalize_submission_item(
            {"topic": "分册装订", "requirement": "商务技术分册正本1份副本4份，胶装成册", "deadline_or_location": ""}
        )
        self.assertEqual(sf_copies["topic"], "正副本与分册装订")

        sf_validity = _normalize_submission_item(
            {"topic": "有效期", "requirement": "投标有效期自投标截止之日起90日历天", "deadline_or_location": ""}
        )
        self.assertEqual(sf_validity["topic"], "投标有效期")

        sf_other = _normalize_submission_item(
            {"topic": "现场签到说明", "requirement": "授权代表须携带身份证原件核验", "deadline_or_location": ""}
        )
        self.assertNotEqual(sf_other["topic"], "投标截止与开标")

    def test_multi_doc_verify_quotes_no_cross_file_page_bleed(self) -> None:
        corpus = format_multi_doc_tender_text(
            [
                {
                    "doc_id": "d1",
                    "file_name": "主招标文件.pdf",
                    "text": (
                        "[[P:12]]\n"
                        "第三章 资格要求\n"
                        "3.1 投标人须具备信息系统建设和服务能力评估CS3级及以上资质证书。\n"
                        "[[P:80]]\n"
                        "第八章 附则\n"
                        "8.1 主文件末页附则条款内容。\n"
                    ),
                },
                {
                    "doc_id": "d2",
                    "file_name": "补充答疑.docx",
                    "text": (
                        "答疑澄清第1号\n"
                        "1. 原招标文件交货期由60日历天调整为75日历天并允许分批验收。\n"
                    ),
                },
                {
                    "doc_id": "d3",
                    "file_name": "附件2_技术规格.pdf",
                    "text": (
                        "[[P:1]]\n"
                        "附件2 封面\n"
                        "[[P:2]]\n"
                        "2.2 ★核心交换机背板带宽须不低于25.6Tbps，并提供CNAS检测报告。\n"
                    ),
                },
            ]
        )

        kp = {
            "mandatory_technical": [
                {
                    "id": "TP-001",
                    "clause_no": "2.2",
                    "module": "核心交换机",
                    "requirement": "★核心交换机背板带宽须不低于25.6Tbps，并提供CNAS检测报告。",
                    "level": "star",
                    "marker": "★",
                    "source_quote": "2.2 ★核心交换机背板带宽须不低于25.6Tbps，并提供CNAS检测报告。",
                }
            ],
            "qualification_redlines": [
                {
                    "id": "QR-001",
                    "clause_no": "3.1",
                    "category": "特定资质",
                    "requirement": "投标人须具备信息系统建设和服务能力评估CS3级及以上资质证书。",
                    "is_disqualification": True,
                }
            ],
            "scoring_points": [],
            "commercial_contract": [
                {
                    "id": "CC-001",
                    "clause_no": "答疑1",
                    "topic": "工期/交货期",
                    "value": "75日历天",
                    "detail": "原招标文件交货期由60日历天调整为75日历天并允许分批验收。",
                }
            ],
            "submission_format": [],
            "risk_clarification": [],
        }
        verified = verify_quotes(kp, corpus)

        src_qr = verified["qualification_redlines"][0]["source"]
        self.assertTrue(src_qr["verified"])
        self.assertEqual(src_qr["doc_id"], "d1")
        self.assertEqual(src_qr["file_name"], "主招标文件.pdf")
        self.assertEqual(src_qr["page"], 12)
        self.assertIsInstance(src_qr["line_range"], list)

        # 无页码锚点的 DOCX 紧接在 80 页 PDF 之后，绝不能串页污染为第 80 页！
        src_cc = verified["commercial_contract"][0]["source"]
        self.assertTrue(src_cc["verified"])
        self.assertEqual(src_cc["doc_id"], "d2")
        self.assertEqual(src_cc["file_name"], "补充答疑.docx")
        self.assertIsNone(src_cc["page"])

        src_mt = verified["mandatory_technical"][0]["source"]
        self.assertTrue(src_mt["verified"])
        self.assertEqual(src_mt["doc_id"], "d3")
        self.assertEqual(src_mt["file_name"], "附件2_技术规格.pdf")
        self.assertEqual(src_mt["page"], 2)

    async def test_scoring_matrix_risk_alert_and_export_traceability(self) -> None:
        corpus = format_multi_doc_tender_text(
            [
                {
                    "doc_id": "doc_main",
                    "file_name": "政采主标书.pdf",
                    "text": (
                        "[[P:18]]\n"
                        "第五章 评标办法\n"
                        "| 序号 | 评分项 | 分值 | 评分细则 |\n"
                        "| --- | --- | --- | --- |\n"
                        "| 1 | 总体技术架构方案 | 25分 | 架构清晰、容灾设计完整、指标响应全面得25分 |\n"
                        "[[P:24]]\n"
                        "第六章 技术参数\n"
                        "6.4 核心存储设备须指定采用A品牌X9000型号且须提供原厂项目授权函。\n"
                    ),
                }
            ]
        )

        # 1) ScoringMatrixSkill 独立执行应回填 multi-doc source (file_name + page)
        sm_llm = _FakeLLMGateway(
            lambda _msgs: {
                "rows": [
                    {
                        "seq": 1,
                        "clause_no": "第五章 1",
                        "category": "技术",
                        "item": "总体技术架构方案",
                        "score": 25,
                        "criteria": "架构清晰、容灾设计完整、指标响应全面得25分",
                        "source_quote": "架构清晰、容灾设计完整、指标响应全面得25分",
                    }
                ]
            }
        )
        sm_res = await ScoringMatrixSkill().execute(
            SkillContext(project_id="p1", db=None, llm=sm_llm, parameters={"tender_text": corpus})
        )
        self.assertTrue(sm_res.success, sm_res.error)
        sm_src = sm_res.data["rows"][0]["source"]
        self.assertTrue(sm_src["verified"])
        self.assertEqual(sm_src["doc_id"], "doc_main")
        self.assertEqual(sm_src["file_name"], "政采主标书.pdf")
        self.assertEqual(sm_src["page"], 18)

        # 2) RiskAlertSkill 独立执行应回填 multi-doc source (file_name + page)
        ra_llm = _FakeLLMGateway(
            lambda _msgs: {
                "risks": [
                    {
                        "category": "exclusionary",
                        "title": "指定单一品牌与原厂授权",
                        "content": "核心存储设备须指定采用A品牌X9000型号且须提供原厂项目授权函。",
                        "location": "第六章 6.4",
                        "severity": "critical",
                        "analysis": "涉嫌指向特定品牌供应商",
                        "suggestion": "在答疑截止前提出书面质疑",
                    }
                ]
            }
        )
        ra_res = await RiskAlertSkill().execute(
            SkillContext(project_id="p1", db=None, llm=ra_llm, parameters={"tender_text": corpus})
        )
        self.assertTrue(ra_res.success, ra_res.error)
        ra_src = ra_res.data["risks"][0]["source"]
        self.assertTrue(ra_src["verified"])
        self.assertEqual(ra_src["doc_id"], "doc_main")
        self.assertEqual(ra_src["file_name"], "政采主标书.pdf")
        self.assertEqual(ra_src["page"], 24)

        # 3) InterpretExportSkill 应输出要点/评分/风险来源文件名与页码，及新增维度中文标签
        export_res = await InterpretExportSkill().execute(
            SkillContext(
                project_id="p1",
                db=None,
                llm=sm_llm,
                parameters={
                    "format": "markdown",
                    "project_name": "测试导出项目",
                    "interpret_data": {
                        "dimensions": {
                            "project_info": {
                                "project_name": "测试导出项目",
                                "max_limit_price": "450万元",
                                "agency_name": "中招代理",
                            },
                            "deposit": {"performance_bond": "5%", "agency_fee": "中标人承担"},
                            "_document_structure": {"files": []},
                            "_format_spec": {"has_strict_format": True},
                        },
                        "key_points": {
                            "summary": {"total_points": 1},
                            "mandatory_technical": [
                                {
                                    "id": "TP-001",
                                    "level": "star",
                                    "clause_no": "6.4",
                                    "module": "存储",
                                    "requirement": "核心存储设备指标",
                                    "evidence_required": "检测报告",
                                    "source": ra_src,
                                }
                            ],
                        },
                        "scoring_matrix": sm_res.data,
                        "risk_flags": ra_res.data,
                    },
                },
            )
        )
        self.assertTrue(export_res.success)
        md = export_res.data["content"]
        self.assertIn("来源出处", md)
        self.assertIn("政采主标书.pdf · 第18页", md)
        self.assertIn("政采主标书.pdf · 第24页", md)
        self.assertIn("最高限价/控制价", md)
        self.assertIn("履约保证金", md)
        self.assertIn("招标代理服务费", md)
        self.assertNotIn("_document_structure", md)
        self.assertNotIn("_format_spec", md)

    def test_scoped_retrieval_for_qa_and_refine_and_relaxed_baseline_truncation(self) -> None:
        # 构造 40 页双文件语料
        doc1_pages = []
        for p in range(1, 21):
            body = f"主文件常规说明内容第{p}页。" + ("招标通用条款填充说明。" * 35)
            if p == 12:
                body = "第三章 商务要求\n12.1 投标保证金金额为15万元，支持电子保函。"
            elif p == 13:
                body = "12.2 履约保证金为合同金额的5%。"
            doc1_pages.append(f"[[P:{p}]]\n{body}")

        doc2_pages = []
        for p in range(1, 36):
            body = f"附件二第{p}页常规参数说明。" + ("普通硬件接口兼容要求描述。" * 35)
            if p == 30:
                body = "第四章 性能基准测试\n4.1 集群并发查询QPS不低于50000次/秒。"
            elif p == 31:
                body = "4.2 端到端查询平均延迟不超过80毫秒。"
            elif p == 32:
                body = "4.3 容灾切换RTO不超过30秒、RPO等于0。"
            doc2_pages.append(f"[[P:{p}]]\n{body}")

        docs = [
            {"doc_id": "d1", "doc_name": "主招标文件.pdf", "content": "\n".join(doc1_pages)},
            {"doc_id": "d2", "doc_name": "附件2_技术规格.pdf", "content": "\n".join(doc2_pages)},
        ]

        # 1) 按“文件名 + 页码范围”精准置顶召回
        passages_page = retrieve_relevant_passages(
            docs,
            "请核查《附件2_技术规格.pdf》第30页到第32页的性能指标要求",
            budget=16000,
        )
        self.assertTrue(passages_page)
        self.assertTrue(passages_page[0].get("is_scoped"))
        top_text = passages_page[0]["text"]
        self.assertIn("[第 30 页]", top_text)
        self.assertIn("QPS不低于50000", top_text)
        self.assertIn("[第 32 页]", top_text)
        self.assertIn("RTO不超过30秒", top_text)

        # 2) 按英文 P12-13 范围召回
        passages_en = retrieve_relevant_passages(
            docs,
            "请看《主招标文件.pdf》P12-13的保证金规定",
            budget=16000,
        )
        self.assertTrue(passages_en[0].get("is_scoped"))
        self.assertIn("[第 12 页]", passages_en[0]["text"])
        self.assertIn("投标保证金金额为15万元", passages_en[0]["text"])
        self.assertIn("[第 13 页]", passages_en[0]["text"])

        # 3) 按章节（第四章）召回
        passages_ch = retrieve_relevant_passages(
            docs,
            "第四章写了哪些性能测试要求？",
            budget=16000,
        )
        self.assertTrue(passages_ch[0].get("is_scoped"))
        self.assertIn("性能基准测试", passages_ch[0]["text"])
        self.assertIn("[第 30 页]", passages_ch[0]["text"])

        # 4) TenderRefineSkill 基线 JSON 截断阈值放宽（>30 条、>40 评分行、>14000 字不丢失尾部）
        many_kp = {
            "mandatory_technical": [
                {
                    "id": f"TP-{i:03d}",
                    "clause_no": f"4.{i}",
                    "module": f"核心业务子系统{i}",
                    "requirement": f"第{i}条技术指标参数要求内容：" + ("须满足高可用冗余与工业级安全规范标准并附检测报告。" * 4),
                }
                for i in range(1, 61)
            ],
            "qualification_redlines": [],
            "scoring_points": [],
            "commercial_contract": [],
            "submission_format": [],
            "risk_clarification": [],
        }
        many_rows = [
            {
                "seq": i,
                "category": "技术",
                "item": f"评分细则子项{i}",
                "score": 1.0,
                "criteria": f"子项{i}拿满分标准：架构设计清晰、方案完整可行并响应全部采购需求条款。",
            }
            for i in range(1, 76)
        ]
        baseline_str = _compact_baseline_for_prompt(
            {"project_info": {"project_name": "大型标书"}},
            many_kp,
            {"total_score": 75, "rows": many_rows},
            {"risks": [{"title": f"风险{i}", "content": f"条款{i}"} for i in range(1, 31)]},
            ["technical"],
        )
        self.assertGreater(len(baseline_str), 14000)
        self.assertLessEqual(len(baseline_str), 32020)
        self.assertIn("TP-055", baseline_str)
        self.assertIn("评分细则子项75", baseline_str)

    def test_persistence_ignores_all_internal_underscore_keys(self) -> None:
        only_internal = {
            "_tender_version": "v1:abc",
            "_document_structure": {"files": [{"doc_id": "d1", "file_name": "a.pdf", "sections": []}]},
            "_format_spec": {"has_strict_format": True, "volumes": ["商务册"]},
            "_risk_alerts": {"risks": [{"title": "x"}]},
            "_mandatory_extract": {"items": [{"requirement": "★xxx"}]},
        }
        self.assertFalse(has_valid_interpret_analysis(only_internal))


class InterpretFullFlowAPITest(unittest.IsolatedAsyncioTestCase):
    """端到端 API 测试：多文件边界、文档统计、带页码预览/按页切片、document_structure & format_spec 落库与历史兜底。"""

    async def asyncSetUp(self) -> None:
        self._orig_env = os.environ.copy()
        self._tmp_dir = tempfile.TemporaryDirectory()
        self._root = Path(self._tmp_dir.name)

        os.environ["BMP_DEBUG"] = "false"
        os.environ["BMP_DB_TYPE"] = "sqlite"
        os.environ["BMP_DATA_DIR"] = str(self._root)
        os.environ["BMP_SQLITE_PATH"] = str(self._root / "test_interpret_upgrade.db")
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

        self.gateway = _FakeLLMGateway()
        self._patch_gw = patch("services.routers.interpret.get_llm_gateway", return_value=self.gateway)
        self._patch_agent_gw = patch("services.routers.interpret.get_agent_llm", side_effect=self._fake_get_agent_llm)
        self._patch_gw.start()
        self._patch_agent_gw.start()

        transport = httpx.ASGITransport(app=app)
        self.client = httpx.AsyncClient(transport=transport, base_url="http://testserver")

    async def _fake_get_agent_llm(self, *args, **kwargs):
        return self.gateway

    async def asyncTearDown(self) -> None:
        await self.client.aclose()
        self._patch_agent_gw.stop()
        self._patch_gw.stop()
        await close_db()
        TaskManager._instance = None
        interpret_router._PROJECT_TASKS.clear()
        os.environ.clear()
        os.environ.update(self._orig_env)
        reset_settings()
        self._tmp_dir.cleanup()

    async def _wait_task(self, task_id: str, timeout: float = 10.0) -> dict[str, Any]:
        loop = asyncio.get_running_loop()
        deadline = loop.time() + timeout
        while loop.time() < deadline:
            resp = await self.client.get(f"/api/interpret/task/{task_id}")
            self.assertEqual(resp.status_code, 200, resp.text)
            payload = resp.json()
            if payload["status"] in ("completed", "failed", "cancelled"):
                return payload
            await asyncio.sleep(0.05)
        self.fail(f"任务 {task_id} 超时未完成")

    async def test_multi_doc_parse_preview_structure_format_spec_and_legacy_fallback(self) -> None:
        r_proj = await self.client.post("/api/projects/", params={"name": "多文件全景解读升级验证"})
        self.assertEqual(r_proj.status_code, 200, r_proj.text)
        project_id = r_proj.json()["project_id"]

        # 两份带分页符 \x0c 的多页文件（含章节、表格、投标文件格式附件）
        main_doc_text = (
            "第一章 招标公告\n"
            "项目名称：智慧政务一期采购项目\n"
            "预算金额：600万元，最高限价：580万元。\n"
            "招标代理机构：中诚招标代理有限公司\n"
            "\x0c"
            "第二章 投标人须知\n"
            "2.1 投标有效期为90日历天，履约保证金为合同金额5%。\n"
            "2.2 投标文件正本1份、副本4份，胶装成册。\n"
            "\x0c"
            "第六章 投标文件格式\n"
            "附件1 投标函\n"
            "附件2 开标一览表\n"
            "附件3 资格证明文件\n"
        )
        attach_doc_text = (
            "第一章 技术规格总则\n"
            "1.1 ★系统并发吞吐能力不低于10000 TPS，须提供CMA检测报告。\n"
            "\x0c"
            "第二章 评分细则表\n"
            "| 序号 | 评分项 | 分值 | 评分细则 |\n"
            "| --- | --- | --- | --- |\n"
            "| 1 | 总体技术方案 | 40 | 架构完整先进、响应全部核心采购标的得40分 |\n"
            "| 2 | 售后运维SLA | 20 | 提供7×24小时驻场与15分钟响应方案得20分 |\n"
        )

        r_up = await self.client.post(
            f"/api/interpret/upload/{project_id}",
            files=[
                ("files", ("主招标文件.txt", main_doc_text.encode("utf-8"), "text/plain")),
                ("files", ("附件2_技术与评分.txt", attach_doc_text.encode("utf-8"), "text/plain")),
            ],
        )
        self.assertEqual(r_up.status_code, 200, r_up.text)
        uploaded = r_up.json()["uploaded"]
        self.assertEqual(len(uploaded), 2)
        main_doc_id = uploaded[0]["document_id"]
        attach_doc_id = uploaded[1]["document_id"]

        # 1) 执行解析
        r_parse = await self.client.post(f"/api/interpret/parse/{project_id}")
        self.assertEqual(r_parse.status_code, 200, r_parse.text)
        parse_task = await self._wait_task(r_parse.json()["task_id"])
        self.assertEqual(parse_task["status"], "completed", parse_task)
        parse_res = parse_task["result"]
        self.assertEqual(parse_res["documents_parsed"], 2)
        self.assertGreaterEqual(len(parse_res["sections"]), 5)
        self.assertEqual(parse_res["document_structure"]["total_files"], 2)
        self.assertEqual(parse_res["document_structure"]["total_pages"], 5)  # 3 + 2 页

        # 2) 验证 get_project_tender_text 保留多文件 [[DOC:...]] 边界且 strip_page_anchors 兼容剥离
        async with async_session()() as db:
            proj = (await db.execute(select(Project).where(Project.id == project_id))).scalar_one()
            corpus = await get_project_tender_text(db, proj)
            self.assertIn(f"[[DOC:{main_doc_id}|主招标文件.txt]]", corpus)
            self.assertIn(f"[[DOC:{attach_doc_id}|附件2_技术与评分.txt]]", corpus)
            stripped = strip_page_anchors(corpus)
            self.assertNotIn("[[DOC:", stripped)
            self.assertNotIn("[[P:", stripped)
            self.assertIn("智慧政务一期采购项目", stripped)

        # 3) 验证 GET /documents 返回每份文件的 page_count / page_estimated / char_count / table_count / section_count
        r_docs = await self.client.get(f"/api/interpret/documents/{project_id}")
        self.assertEqual(r_docs.status_code, 200, r_docs.text)
        docs_by_name = {d["file_name"]: d for d in r_docs.json()["documents"]}
        self.assertEqual(docs_by_name["主招标文件.txt"]["page_count"], 3)
        self.assertGreater(docs_by_name["主招标文件.txt"]["char_count"], 50)
        self.assertGreaterEqual(docs_by_name["主招标文件.txt"]["section_count"], 3)
        self.assertEqual(docs_by_name["附件2_技术与评分.txt"]["page_count"], 2)
        self.assertGreaterEqual(docs_by_name["附件2_技术与评分.txt"]["section_count"], 2)

        # 4) 验证 GET /document/{id} 保留可读页分隔并支持按页切片
        r_prev_full = await self.client.get(f"/api/interpret/document/{main_doc_id}")
        self.assertEqual(r_prev_full.status_code, 200, r_prev_full.text)
        prev_full = r_prev_full.json()
        self.assertEqual(prev_full["page_count"], 3)
        self.assertGreater(prev_full["total_length"], 50)
        self.assertIn("─── 第 1 页 ───", prev_full["content"])
        self.assertIn("─── 第 2 页 ───", prev_full["content"])
        self.assertIn("─── 第 3 页 ───", prev_full["content"])
        self.assertEqual(prev_full["content"], prev_full["parsed_content"])

        r_prev_slice = await self.client.get(
            f"/api/interpret/document/{main_doc_id}",
            params={"page_start": 2, "page_end": 2},
        )
        self.assertEqual(r_prev_slice.status_code, 200, r_prev_slice.text)
        slice_content = r_prev_slice.json()["content"]
        self.assertIn("─── 第 2 页 ───", slice_content)
        self.assertIn("投标有效期为90日历天", slice_content)
        self.assertNotIn("─── 第 1 页 ───", slice_content)
        self.assertNotIn("附件1 投标函", slice_content)

        # 模拟老数据（无 [[P:n]] 锚点的纯文本）兼容原样返回
        async with async_session()() as db:
            d_obj = (await db.execute(select(Document).where(Document.id == attach_doc_id))).scalar_one()
            old_parsed = d_obj.parsed_content
            d_obj.parsed_content = "旧纯文本首行\n旧纯文本次行"
            await db.commit()
        r_legacy_prev = await self.client.get(f"/api/interpret/document/{attach_doc_id}")
        self.assertEqual(r_legacy_prev.json()["content"], "旧纯文本首行\n旧纯文本次行")
        async with async_session()() as db:
            d_obj = (await db.execute(select(Document).where(Document.id == attach_doc_id))).scalar_one()
            d_obj.parsed_content = old_parsed
            # 给两份文档写入不同 table_count 以验证 parse_info.doc_metadata 跨文件汇总
            d_obj.doc_metadata = {**(d_obj.doc_metadata or {}), "table_count": 3}
            d_main = (await db.execute(select(Document).where(Document.id == main_doc_id))).scalar_one()
            d_main.doc_metadata = {**(d_main.doc_metadata or {}), "table_count": 2}
            await db.commit()

        # 5) 执行全量 AI 解读，验证 document_structure / format_spec 持久化与返回，以及多文件 source 溯源
        def _interpret_handler(messages: list[dict[str, Any]]) -> dict[str, Any]:
            sys_prompt = messages[0]["content"]
            if "mandatory_technical" in sys_prompt:
                return {
                    "mandatory_technical": [
                        {
                            "clause_no": "1.1",
                            "module": "核心平台",
                            "requirement": "★系统并发吞吐能力不低于10000 TPS，须提供CMA检测报告。",
                            "level": "star",
                            "marker": "★",
                            "evidence_required": "CMA检测报告",
                            "source_quote": "1.1 ★系统并发吞吐能力不低于10000 TPS，须提供CMA检测报告。",
                        }
                    ]
                }
            if "scoring_points" in sys_prompt:
                return {
                    "scoring_points": [
                        {
                            "clause_no": "第二章 1",
                            "category": "技术",
                            "item": "总体技术方案",
                            "score": 40,
                            "full_score_criteria": "架构完整先进、响应全部核心采购标的得40分",
                            "source_quote": "架构完整先进、响应全部核心采购标的得40分",
                        }
                    ]
                }
            if "commercial_contract" in sys_prompt:
                return {
                    "commercial_contract": [
                        {
                            "clause_no": "2.1",
                            "topic": "履约保证金",
                            "value": "合同金额5%",
                            "detail": "投标有效期为90日历天，履约保证金为合同金额5%。",
                        }
                    ]
                }
            if "qualification_redlines" in sys_prompt:
                return {"qualification_redlines": []}
            if "submission_format" in sys_prompt:
                return {
                    "submission_format": [
                        {
                            "clause_no": "2.2",
                            "topic": "正副本与分册装订",
                            "requirement": "投标文件正本1份、副本4份，胶装成册。",
                            "deadline_or_location": "",
                        }
                    ]
                }
            if "risk_clarification" in sys_prompt:
                return {"risk_clarification": []}
            if "项目信息" in sys_prompt:
                return {
                    "project_name": "智慧政务一期采购项目",
                    "budget_amount": "600万元",
                    "max_limit_price": "580万元",
                    "agency_name": "中诚招标代理有限公司",
                }
            return {}

        self.gateway.handler = _interpret_handler
        r_interp = await self.client.post(f"/api/interpret/interpret/{project_id}")
        self.assertEqual(r_interp.status_code, 200, r_interp.text)
        interp_task = await self._wait_task(r_interp.json()["task_id"])
        self.assertEqual(interp_task["status"], "completed", interp_task)

        interp_res = interp_task["result"]
        self.assertIsInstance(interp_res.get("document_structure"), dict)
        self.assertEqual(interp_res["document_structure"]["total_files"], 2)
        self.assertEqual(interp_res["document_structure"]["total_pages"], 5)
        self.assertIsInstance(interp_res.get("format_spec"), dict)
        self.assertTrue(interp_res["format_spec"]["has_strict_format"])
        self.assertGreaterEqual(len(interp_res["format_spec"]["required_attachments"]), 3)

        # 验证 key_points 跨文件溯源准确
        kp_mt = interp_res["data"]["key_points"]["mandatory_technical"][0]
        self.assertEqual(kp_mt["source"]["file_name"], "附件2_技术与评分.txt")
        self.assertEqual(kp_mt["source"]["page"], 1)
        kp_sp = interp_res["data"]["key_points"]["scoring_points"][0]
        self.assertEqual(kp_sp["source"]["file_name"], "附件2_技术与评分.txt")
        self.assertEqual(kp_sp["source"]["page"], 2)
        kp_cc = interp_res["data"]["key_points"]["commercial_contract"][0]
        self.assertEqual(kp_cc["source"]["file_name"], "主招标文件.txt")
        self.assertEqual(kp_cc["source"]["page"], 2)

        # 6) 验证 GET /analysis 返回顶层及 analysis 内的 document_structure / format_spec，且汇总 parse_info.doc_metadata
        r_ana = await self.client.get(f"/api/interpret/analysis/{project_id}")
        self.assertEqual(r_ana.status_code, 200, r_ana.text)
        ana_json = r_ana.json()
        self.assertTrue(ana_json["has_analysis"])
        self.assertEqual(ana_json["document_structure"]["total_files"], 2)
        self.assertEqual(ana_json["document_structure"]["total_pages"], 5)
        self.assertEqual(ana_json["analysis"]["document_structure"]["total_files"], 2)
        self.assertTrue(ana_json["format_spec"]["has_strict_format"])
        self.assertTrue(ana_json["analysis"]["format_spec"]["has_strict_format"])
        # dimensions 不含 _ 内部键
        for dim_k in (ana_json["analysis"]["dimensions"] or {}).keys():
            self.assertFalse(str(dim_k).startswith("_"), f"dimensions 泄漏内部键 {dim_k}")
        # parse_info.doc_metadata 汇总全部文档总页数 (3+2=5) 与总表格数 (2+3=5)
        pi_meta = ana_json["parse_info"]["doc_metadata"]
        self.assertEqual(pi_meta["page_count"], 5)
        self.assertEqual(pi_meta["table_count"], 5)

        # 7) 历史项目兜底：清空 DB 中 dimensions._document_structure 后，GET /analysis 仍动态构造完整目录结构
        async with async_session()() as db:
            ana_row = (await db.execute(select(Analysis).where(Analysis.project_id == project_id))).scalar_one()
            dims_copy = dict(ana_row.dimensions or {})
            dims_copy.pop("_document_structure", None)
            ana_row.dimensions = dims_copy
            await db.commit()

        r_ana_fallback = await self.client.get(f"/api/interpret/analysis/{project_id}")
        self.assertEqual(r_ana_fallback.status_code, 200, r_ana_fallback.text)
        fb_struct = r_ana_fallback.json()["document_structure"]
        self.assertIsInstance(fb_struct, dict)
        self.assertEqual(fb_struct["total_files"], 2)
        self.assertEqual(fb_struct["total_pages"], 5)
        self.assertGreaterEqual(fb_struct["total_sections"], 5)

        # 8) 端到端验证 /ask 与 /refine 的“按文件名+页码范围”精准召回与多文件溯源
        seen_qa_prompts: list[str] = []

        def _scoped_qa_handler(messages: list[dict[str, Any]]) -> dict[str, Any]:
            seen_qa_prompts.append(messages[-1]["content"])
            return {
                "answer": "《附件2_技术与评分.txt》第2页规定售后运维SLA分值为20分，要求7×24小时驻场与15分钟响应。",
                "not_mentioned": False,
                "citations": [
                    {
                        "section_or_doc": "附件2_技术与评分.txt · 第二章 评分细则表",
                        "quote": "提供7×24小时驻场与15分钟响应方案得20分",
                    }
                ],
            }

        self.gateway.handler = _scoped_qa_handler
        r_ask = await self.client.post(
            f"/api/interpret/ask/{project_id}",
            json={"question": "请核查《附件2_技术与评分.txt》第2页的售后运维SLA要求"},
        )
        self.assertEqual(r_ask.status_code, 200, r_ask.text)
        self.assertTrue(seen_qa_prompts)
        self.assertIn("[第 2 页]", seen_qa_prompts[0])
        self.assertIn("提供7×24小时驻场与15分钟响应方案得20分", seen_qa_prompts[0])
        ask_json = r_ask.json()
        self.assertTrue(ask_json["citations"][0]["verified"])
        self.assertEqual(ask_json["citations"][0].get("file_name"), "附件2_技术与评分.txt")
        self.assertEqual(ask_json["citations"][0].get("page"), 2)

        seen_refine_prompts: list[str] = []

        def _scoped_refine_handler(messages: list[dict[str, Any]]) -> dict[str, Any]:
            seen_refine_prompts.append(messages[-1]["content"])
            return {
                "summary": "已按《附件2_技术与评分.txt》第2页补充售后运维SLA评分项",
                "updated_dimensions": {},
                "key_points_mode": "merge",
                "key_points_patch": {
                    "mandatory_technical": [],
                    "qualification_redlines": [],
                    "scoring_points": [
                        {
                            "clause_no": "第二章 2",
                            "category": "服务",
                            "item": "售后运维SLA",
                            "score": 20,
                            "full_score_criteria": "提供7×24小时驻场与15分钟响应方案得20分",
                            "source_quote": "提供7×24小时驻场与15分钟响应方案得20分",
                        }
                    ],
                    "commercial_contract": [],
                    "submission_format": [],
                    "risk_clarification": [],
                },
                "scoring_matrix_mode": "merge",
                "scoring_matrix_rows": [
                    {
                        "clause_no": "第二章 2",
                        "category": "服务",
                        "item": "售后运维SLA",
                        "score": 20,
                        "criteria": "提供7×24小时驻场与15分钟响应方案得20分",
                        "source_quote": "提供7×24小时驻场与15分钟响应方案得20分",
                    }
                ],
                "risk_flags_mode": "merge",
                "risk_flags": None,
            }

        self.gateway.handler = _scoped_refine_handler
        r_ref = await self.client.post(
            f"/api/interpret/refine/{project_id}",
            json={"feedback": "请按《附件2_技术与评分.txt》第2页补充售后运维SLA评分项"},
        )
        self.assertEqual(r_ref.status_code, 200, r_ref.text)
        ref_json = r_ref.json()
        self.assertTrue(ref_json["success"], ref_json)
        self.assertIn("[第 2 页]", seen_refine_prompts[0])
        sla_rows = [r for r in ref_json["data"]["scoring_matrix"]["rows"] if r["item"] == "售后运维SLA"]
        self.assertEqual(len(sla_rows), 1)
        self.assertEqual(sla_rows[0]["source"]["file_name"], "附件2_技术与评分.txt")
        self.assertEqual(sla_rows[0]["source"]["page"], 2)

        # 9) 老项目无 [[P:n]] 锚点 + 过期 _document_structure：自动估算页码、支持 paginate_fallback/按页切片、重解析同步刷新
        long_p1 = "第一章 采购公告\n" + ("第一部分项目背景与资格要求说明文本。" * 65)
        long_p2 = "第二章 评标办法\n" + ("第二部分技术方案与售后SLA评分细则要求。" * 65)
        legacy_plain = f"{long_p1}\n\n{long_p2}"
        async with async_session()() as db:
            d_main = (await db.execute(select(Document).where(Document.id == main_doc_id))).scalar_one()
            d_main.parsed_content = legacy_plain
            d_main.doc_metadata = {"char_count": len(legacy_plain)}
            ana_row = (await db.execute(select(Analysis).where(Analysis.project_id == project_id))).scalar_one()
            stale_dims = dict(ana_row.dimensions or {})
            stale_dims["_document_structure"] = {
                "total_files": 1,
                "total_pages": 0,
                "total_sections": 1,
                "files": [
                    {
                        "doc_id": main_doc_id,
                        "file_name": "主招标文件.txt",
                        "page_count": None,
                        "sections": [
                            {"id": "stale_1", "title": "第一章 采购公告", "level": 1, "page_start": None, "page_end": None}
                        ],
                    }
                ],
            }
            ana_row.dimensions = stale_dims
            await db.commit()

        # GET /analysis 检测到旧结构缺少页码，动态通过统一估算分页回补页码
        r_ana_legacy = await self.client.get(f"/api/interpret/analysis/{project_id}")
        self.assertEqual(r_ana_legacy.status_code, 200, r_ana_legacy.text)
        legacy_struct = r_ana_legacy.json()["document_structure"]
        main_file_entry = next(f for f in legacy_struct["files"] if f["doc_id"] == main_doc_id)
        self.assertFalse(main_file_entry.get("has_page_anchors", True))
        self.assertTrue(main_file_entry.get("page_estimated"))
        self.assertGreaterEqual(main_file_entry["page_count"], 2)
        self.assertTrue(
            all(sec.get("page_start") is not None for sec in main_file_entry["sections"]),
            main_file_entry["sections"],
        )

        # GET /document/{id}?paginate_fallback=true 渲染可读页分隔，按页切片也能命中第 2 页
        r_fb_full = await self.client.get(
            f"/api/interpret/document/{main_doc_id}",
            params={"paginate_fallback": True},
        )
        self.assertEqual(r_fb_full.status_code, 200, r_fb_full.text)
        fb_full = r_fb_full.json()
        self.assertTrue(fb_full["page_estimated"])
        self.assertFalse(fb_full["has_page_anchors"])
        self.assertIn("─── 第 1 页 ───", fb_full["content"])
        self.assertIn("─── 第 2 页 ───", fb_full["content"])

        r_fb_p2 = await self.client.get(
            f"/api/interpret/document/{main_doc_id}",
            params={"page_start": 2, "page_end": 2},
        )
        self.assertEqual(r_fb_p2.status_code, 200, r_fb_p2.text)
        self.assertIn("─── 第 2 页 ───", r_fb_p2.json()["content"])
        self.assertNotIn("─── 第 1 页 ───", r_fb_p2.json()["content"])

        # 重新解析后立即刷新 Analysis.dimensions._document_structure 恢复精确 [[P:n]] 页码
        r_reparse = await self.client.post(f"/api/interpret/parse/{project_id}")
        self.assertEqual(r_reparse.status_code, 200, r_reparse.text)
        reparse_task = await self._wait_task(r_reparse.json()["task_id"])
        self.assertEqual(reparse_task["status"], "completed", reparse_task)

        r_ana_after = await self.client.get(f"/api/interpret/analysis/{project_id}")
        self.assertEqual(r_ana_after.status_code, 200, r_ana_after.text)
        after_main = next(
            f for f in r_ana_after.json()["document_structure"]["files"] if f["doc_id"] == main_doc_id
        )
        self.assertTrue(after_main["has_page_anchors"])
        self.assertEqual(after_main["page_count"], 3)


if __name__ == "__main__":
    unittest.main()
