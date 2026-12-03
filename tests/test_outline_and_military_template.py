"""招标文件给定目录与附件格式强约束锁定（问题1）+ 部队采购三部分标书模板（问题6）单元测试。"""
from __future__ import annotations

import unittest
from pathlib import Path
from typing import Any

import yaml

from core.skill_engine.base import SkillContext
from services.format.skills.docx_format_skill import DEFAULT_FORMAT_CONFIG, DocxFormatSkill
from services.generate.skills.outline_gen_skill import (
    OutlineGenSkill,
    _extract_anchored_format_section,
    _validate_outline,
    build_outline_context,
    compute_outline_coverage,
    extract_tender_format_spec,
)
from services.generate.skills.structure_template_skill import (
    BID_STRUCTURES,
    StructureTemplateSkill,
    resolve_structure_type,
    sections_to_outline_tree,
)
from services.interpret.skills.tender_interpret_skill import DIMENSIONS, TenderInterpretSkill


def _build_14_attachment_tender_text() -> str:
    """构造含目录点线、正文超 60 行且超 6000 字、带冒号/括号/长标题/跨行标题的 14 附件招标文件。"""
    body_filler = "\n".join(
        [
            "致：某军区采购保障中心",
            "根据贵方招标文件要求，我方正式提交投标文件，并郑重承诺如下：",
            "1. 我方愿以人民币________元（大写：________）的总报价承担本项目全部供货与服务。",
            "2. 我方同意本投标文件自开标之日起 90 日历天内保持有效，否则按无效投标处理。",
            "3. 我方严格遵守国家及军队有关保密、廉洁和质量管理规定，保证所提供材料真实合法。",
            "| 序号 | 项目名称 | 规格型号 | 数量 | 单价(元) | 合价(元) |",
            "| --- | --- | --- | --- | --- | --- |",
            "| 1 | 示教终端设备 | BM-2026 | 10 | 12000 | 120000 |",
            "投标人名称（盖章）：____________________",
            "法定代表人或授权代表（签字）：____________",
            "日期：2026年__月__日",
            "",
        ]
    )
    attachments = [
        "附件1：投标函（格式）",
        "附件2：开标一览表（格式）",
        "附件3：分项报价明细表（货物及服务报价构成）",
        "附件4：法定代表人身份证明书（适用于无委托代理人的情况）",
        "附件5：法定代表人授权委托书（附身份证正反面扫描件）",
        "附件6：投标保证金交纳凭证及退还账户信息表",
        "附件7：资格审查条件逐条响应索引表",
        "附件8：商务条款响应偏离表（含交货期与付款条款）",
        "附件9：技术参数与规格响应偏离表（★/▲条款逐条应答）",
        "附件10：近三年在经营活动中没有重大违法记录的书面声明函（格式）",
        "附件11：总体技术方案",
        "附件12\n军队采购供应商诚信承诺书（格式）",
        "附件13：保密承诺书及涉密资料管理保证书",
        "附件14：反商业贿赂及廉洁自律承诺书（原件盖章）",
    ]
    toc_lines = [
        "目  录",
        "第一章 招标公告 ........................................ 1",
        "第二章 投标人须知 ...................................... 5",
        "第六章 投标文件格式 ................................... 32",
        "附件1：投标函（格式） .................................. 33",
        "附件14：反商业贿赂及廉洁自律承诺书（原件盖章） .......... 68",
        "",
        "第一章 招标公告",
        "项目名称：某部综合保障信息系统建设采购项目（项目编号：2026-JQ01-W1008）。",
        "预算金额：480万元。",
        "",
        "第五章 评标办法与评分标准",
        "1. 价格部分（30分）：低价优先法计算。",
        "2. 商务部分（20分）：近三年同类业绩每项4分，最高12分；体系认证8分。",
        "3. 技术部分（50分）：总体技术方案30分，售后服务与应急保障20分。",
        "",
        "第六章 投标文件格式",
        "说明：投标人必须严格按照以下附件编号、名称与顺序编制投标文件，不得缺漏或擅自更改。",
        "",
    ]
    blocks = list(toc_lines)
    for att in attachments:
        blocks.append(att)
        blocks.append(body_filler)
        # 填充足够行距与字符数，使附件6~14远超第60行和6000字
        blocks.append("注：上述表格须加盖投标人公章，未按规定签署将导致废标。\n" * 6)
    blocks.extend([
        "第七章 合同范本",
        "第一条 合同标的与交付要求。",
        "1. 卖方应在合同签订后 30 日内完成交付。",
    ])
    return "\n".join(blocks)


def _build_three_volume_tender_text() -> str:
    """构造含三部分独立分册（资格文件/商务技术文件/价格文件）及 14 个附件的招标文件。"""
    return "\n".join([
        "第一章 采购邀请",
        "某部队物资与集成服务采购项目，响应文件分为资格文件、商务技术文件、价格文件三部分。",
        "",
        "第五章 响应文件格式与组成",
        "第一部分 资格文件",
        "附件1 资格文件封面",
        "项目名称：________  项目编号：________",
        "附件2 资格审查索引表",
        "附件3 营业执照等基本资格证明",
        "附件4 法定代表人身份证明",
        "附件5 法定代表人授权书",
        "附件6 保密承诺书",
        "附件7 廉洁承诺书",
        "",
        "第二部分 商务技术文件",
        "附件8 商务技术文件封面",
        "附件9 商务条款响应偏离表",
        "附件10 技术参数响应偏离表",
        "附件11 总体技术与实施方案",
        "",
        "第三部分 价格文件",
        "附件12 价格文件封面",
        "附件13 报价一览表",
        "附件14 价格构成表（分项报价明细）",
        "",
        "第六章 合同主要条款",
        "一、违约责任与争议解决。",
    ])


class _FakeLLM:
    """记录调用 prompt 并按预设脚本返回 JSON 的测试桩。"""

    def __init__(self, handler):
        self._handler = handler
        self.calls: list[dict[str, Any]] = []

    async def collect_json(self, messages: list[dict[str, Any]], **kwargs) -> Any:
        self.calls.append({"messages": messages, "kwargs": kwargs})
        return self._handler(messages, len(self.calls), kwargs)


class TestTenderFormatExtraction(unittest.TestCase):
    def test_extract_14_attachments_past_60_lines_and_preserve_full_names(self) -> None:
        text = _build_14_attachment_tender_text()
        spec = extract_tender_format_spec(text)

        self.assertTrue(spec["has_strict_format"])
        self.assertEqual(len(spec["required_attachments"]), 14)
        self.assertEqual(len(spec["format_tree"]), 14)

        titles = [n["title"] for n in spec["format_tree"]]
        expected_titles = [
            "附件1：投标函（格式）",
            "附件2：开标一览表（格式）",
            "附件3：分项报价明细表（货物及服务报价构成）",
            "附件4：法定代表人身份证明书（适用于无委托代理人的情况）",
            "附件5：法定代表人授权委托书（附身份证正反面扫描件）",
            "附件6：投标保证金交纳凭证及退还账户信息表",
            "附件7：资格审查条件逐条响应索引表",
            "附件8：商务条款响应偏离表（含交货期与付款条款）",
            "附件9：技术参数与规格响应偏离表（★/▲条款逐条应答）",
            "附件10：近三年在经营活动中没有重大违法记录的书面声明函（格式）",
            "附件11：总体技术方案",
            "附件12 军队采购供应商诚信承诺书（格式）",
            "附件13：保密承诺书及涉密资料管理保证书",
            "附件14：反商业贿赂及廉洁自律承诺书（原件盖章）",
        ]
        self.assertEqual(titles, expected_titles)

        # 验证所有锁定节点均标记 format_locked=True，且表单附件为 form、叙事技术方案为 tech
        for node in spec["format_tree"]:
            self.assertTrue(node["format_locked"])
        by_title = {n["title"]: n for n in spec["format_tree"]}
        self.assertEqual(by_title["附件1：投标函（格式）"]["chapter_type"], "form")
        self.assertEqual(by_title["附件3：分项报价明细表（货物及服务报价构成）"]["chapter_type"], "form")
        self.assertEqual(by_title["附件10：近三年在经营活动中没有重大违法记录的书面声明函（格式）"]["chapter_type"], "form")
        self.assertEqual(by_title["附件11：总体技术方案"]["chapter_type"], "tech")
        self.assertEqual(by_title["附件14：反商业贿赂及廉洁自律承诺书（原件盖章）"]["chapter_type"], "form")

        # 确认向后兼容函数 _extract_anchored_format_section 同样完整返回 14 项
        fmt_section, req_chapters = _extract_anchored_format_section(text)
        self.assertTrue(fmt_section)
        self.assertEqual(req_chapters, expected_titles)

    def test_extract_chinese_numerals_and_geshi_with_dedup(self) -> None:
        text_cn = "\n".join([
            "第六章 投标文件格式",
            "附件目录",
            "附件一 投标函",
            "附件二 开标一览表",
            "附件三 分项报价明细表（含备品备件）",
            "附件四 法定代表人身份证明",
            "附件五 授权委托书",
            "附件六 资格声明函",
            "附件七 营业执照复印件",
            "附件八 商务偏离表",
            "附件九 技术偏离表",
            "附件十 同类项目业绩一览表",
            "附件十一 售后服务承诺书",
            "附件十二 廉洁自律承诺书",
            "",
            "附件一 投标函",
            "致：招标人",
            "1. 我方愿以人民币____元投标。",
            "附件十二 廉洁自律承诺书",
            "1. 我方承诺严守廉洁纪律。",
        ])
        spec_cn = extract_tender_format_spec(text_cn)
        self.assertTrue(spec_cn["has_strict_format"])
        self.assertEqual(len(spec_cn["required_attachments"]), 12)
        self.assertEqual(spec_cn["required_attachments"][0]["full_title"], "附件一 投标函")
        self.assertEqual(spec_cn["required_attachments"][2]["full_title"], "附件三 分项报价明细表（含备品备件）")
        self.assertEqual(spec_cn["required_attachments"][11]["full_title"], "附件十二 廉洁自律承诺书")

        text_geshi = "第五章 响应文件格式\n" + "\n".join(
            f"格式{i} 标准响应表单第{i}项（盖章版）" for i in range(1, 14)
        )
        spec_g = extract_tender_format_spec(text_geshi)
        self.assertTrue(spec_g["has_strict_format"])
        self.assertEqual(len(spec_g["required_attachments"]), 13)
        self.assertEqual(spec_g["required_attachments"][12]["full_title"], "格式13 标准响应表单第13项（盖章版）")

    def test_extract_three_volume_hierarchy_and_stop_before_next_chapter(self) -> None:
        text = _build_three_volume_tender_text()
        spec = extract_tender_format_spec(text)

        self.assertTrue(spec["has_strict_format"])
        self.assertEqual(spec["volumes"], ["第一部分 资格文件", "第二部分 商务技术文件", "第三部分 价格文件"])
        self.assertEqual(len(spec["format_tree"]), 3)
        self.assertEqual(len(spec["required_attachments"]), 14)

        v1, v2, v3 = spec["format_tree"]
        self.assertTrue(v1["is_volume"])
        self.assertEqual(v1["chapter_type"], "business")
        self.assertEqual(len(v1["children"]), 7)
        self.assertEqual(v1["children"][0]["title"], "附件1 资格文件封面")
        self.assertEqual(v1["children"][6]["title"], "附件7 廉洁承诺书")

        self.assertTrue(v2["is_volume"])
        self.assertEqual(v2["chapter_type"], "tech")
        self.assertEqual(len(v2["children"]), 4)
        self.assertEqual(v2["children"][3]["title"], "附件11 总体技术与实施方案")
        self.assertEqual(v2["children"][3]["chapter_type"], "tech")

        self.assertTrue(v3["is_volume"])
        self.assertEqual(v3["chapter_type"], "form")
        self.assertEqual(len(v3["children"]), 3)
        self.assertEqual(v3["children"][2]["title"], "附件14 价格构成表（分项报价明细）")

        # 第六章合同条款不得混入
        all_titles = spec["required_chapters"]
        self.assertFalse(any("违约责任" in t for t in all_titles))

    def test_extract_chinese_list_composition_stops_at_sibling_heading(self) -> None:
        text = "\n".join([
            "第二章 投标人须知",
            "三、投标文件的组成",
            "投标文件应由以下三部分组成：",
            "一、资格文件",
            "1. 资格文件封面",
            "2. 资格审查索引表",
            "3. 营业执照副本复印件",
            "4. 法定代表人授权书",
            "二、商务技术文件",
            "1. 商务技术文件封面",
            "2. 商务条款偏离表",
            "3. 技术参数偏离表",
            "4. 总体技术方案",
            "三、价格文件",
            "1. 价格文件封面",
            "2. 报价一览表",
            "3. 分项报价明细表",
            "四、投标报价",
            "1. 投标人应按人民币报价，包含运费与税费。",
        ])
        spec = extract_tender_format_spec(text)
        self.assertTrue(spec["has_strict_format"])
        self.assertEqual(spec["volumes"], ["资格文件", "商务技术文件", "价格文件"])
        self.assertEqual([len(v["children"]) for v in spec["format_tree"]], [4, 4, 3])
        self.assertFalse(any("人民币报价" in t for t in spec["required_chapters"]))

    def test_non_strict_tender_returns_false(self) -> None:
        text = "第一章 采购需求\n系统应支持高并发访问，★并发连接数不低于5000。\n第二章 验收标准\n完成压力测试后组织验收。"
        spec = extract_tender_format_spec(text)
        self.assertFalse(spec["has_strict_format"])
        self.assertEqual(spec["format_tree"], [])
        self.assertEqual(spec["required_attachments"], [])

    def test_flat_list_with_qualification_item_not_falsely_nested_and_subcoded_attachments_preserved(self) -> None:
        flat_text = "\n".join([
            "第六章 投标文件格式",
            "一、投标函",
            "二、资格证明文件",
            "三、商务条款偏离表",
            "四、总体技术方案",
            "五、售后服务方案",
        ])
        flat_spec = extract_tender_format_spec(flat_text)
        self.assertTrue(flat_spec["has_strict_format"])
        self.assertEqual(flat_spec["volumes"], [])
        self.assertEqual(
            [n["title"] for n in flat_spec["format_tree"]],
            ["投标函", "资格证明文件", "商务条款偏离表", "总体技术方案", "售后服务方案"],
        )

        subcode_text = "\n".join([
            "第五章 响应文件格式",
            "附件1 响应函",
            "附件2 报价一览表",
            "附件3-1 货物分项报价表",
            "附件3-2 服务分项报价表",
            "附件4 廉洁承诺书",
        ])
        sub_spec = extract_tender_format_spec(subcode_text)
        self.assertTrue(sub_spec["has_strict_format"])
        self.assertEqual(
            [n["title"] for n in sub_spec["format_tree"]],
            ["附件1 响应函", "附件2 报价一览表", "附件3-1 货物分项报价表", "附件3-2 服务分项报价表", "附件4 廉洁承诺书"],
        )

        # 验证多册大纲在 compute_outline_coverage 中识别嵌套子项且 format_missing 为空
        three_vol_text = _build_three_volume_tender_text()
        three_vol_spec = extract_tender_format_spec(three_vol_text)
        cov = compute_outline_coverage(three_vol_spec["format_tree"], document_text=three_vol_text)
        self.assertEqual(cov["format_missing"], [])


class TestOutlineStrictFormatLocking(unittest.IsolatedAsyncioTestCase):
    async def test_step_by_step_locks_reorders_renames_and_completes_14_attachments(self) -> None:
        tender_text = _build_14_attachment_tender_text()
        step2_chapters: list[str] = []

        def fake_handler(messages: list[dict[str, Any]], call_no: int, _kwargs: dict[str, Any]) -> dict[str, Any]:
            sys_msg = messages[0]["content"]
            if "一级目录" in sys_msg:
                # 校验最高优先级硬约束已注入 Prompt，且全部 14 个附件无截断
                self.assertIn("最高优先级硬约束", sys_msg)
                self.assertIn("附件14：反商业贿赂及廉洁自律承诺书（原件盖章）", sys_msg)
                # 模拟 LLM 严重违规：乱序、改名、漏掉4个附件、编号顺移、多编2个无关章节
                return {
                    "chapters": [
                        {"title": "公司简介与核心优势", "chapter_type": "business"},
                        {"title": "附件9 技术偏离表", "chapter_type": "deviation"},
                        {"title": "报价明细", "chapter_type": "form"},  # 改名且丢编号（原附件3）
                        {"title": "附件1：投标函", "chapter_type": "form"},
                        {"title": "附件2 开标一览表", "chapter_type": "form"},
                        {"title": "附件5：法定代表人授权委托书", "chapter_type": "form"},
                        {"title": "附件6：保证金凭证", "chapter_type": "form"},
                        {"title": "附件7 资格审查索引表", "chapter_type": "business"},
                        {"title": "附件10 近三年无重大违法记录声明", "chapter_type": "form"},
                        {"title": "附件11：总体技术方案", "chapter_type": "tech", "score_mapping": ["SP-001"]},
                        # 故意把“保密承诺书”错编为附件12，且完全遗漏附件4、8、12(诚信承诺书)、14
                        {"title": "附件12 保密承诺书及涉密资料管理保证书", "chapter_type": "form"},
                        {"title": "企业社会责任报告", "chapter_type": "business"},
                    ]
                }
            # Step2 仅应对叙事类章（附件11：总体技术方案）触发，不应浪费在13个表单附件上
            user_head = messages[1]["content"]
            step2_chapters.append(user_head)
            return {
                "children": [
                    {
                        "title": "系统总体架构设计",
                        "children": [{"title": "微服务架构"}, {"title": "高可用部署"}],
                    },
                    {
                        "title": "关键技术实现路径",
                        "children": [{"title": "数据安全加密"}, {"title": "性能优化"}],
                    },
                ]
            }

        llm = _FakeLLM(fake_handler)
        ctx = SkillContext(
            project_id="test-proj",
            db=None,
            llm=llm,
            parameters={
                "mode": "aligned",
                "document_text": tender_text,
                "analysis_context": {
                    "scoring_points": [
                        {"id": "SP-001", "category": "技术", "item": "总体技术方案", "score": 30},
                    ],
                },
            },
        )
        res = await OutlineGenSkill().execute(ctx)
        self.assertTrue(res.success, res.error)
        outline = res.data["outline"]
        chapters = outline["chapters"]

        self.assertTrue(outline.get("has_strict_format"))
        self.assertTrue(outline.get("format_locked"))
        self.assertEqual(len(chapters), 14)
        self.assertEqual(outline["coverage"]["format_missing"], [])

        # 验证严格按原顺序与完整原名锁定，且两个无关章节已被剔除
        titles = [c["title"] for c in chapters]
        self.assertEqual(titles[0], "附件1：投标函（格式）")
        self.assertEqual(titles[2], "附件3：分项报价明细表（货物及服务报价构成）")
        self.assertEqual(titles[3], "附件4：法定代表人身份证明书（适用于无委托代理人的情况）")
        self.assertEqual(titles[7], "附件8：商务条款响应偏离表（含交货期与付款条款）")
        self.assertEqual(titles[9], "附件10：近三年在经营活动中没有重大违法记录的书面声明函（格式）")
        self.assertEqual(titles[10], "附件11：总体技术方案")
        self.assertEqual(titles[11], "附件12 军队采购供应商诚信承诺书（格式）")
        self.assertEqual(titles[12], "附件13：保密承诺书及涉密资料管理保证书")
        self.assertEqual(titles[13], "附件14：反商业贿赂及廉洁自律承诺书（原件盖章）")
        self.assertNotIn("公司简介与核心优势", titles)
        self.assertNotIn("企业社会责任报告", titles)

        # 验证节点锁定标记与 chapter_type
        for idx, ch in enumerate(chapters, start=1):
            self.assertEqual(ch["id"], str(idx))
            self.assertTrue(ch.get("format_locked"))
            if idx == 11:
                self.assertEqual(ch["chapter_type"], "tech")
                self.assertEqual(len(ch["children"]), 2)
            else:
                self.assertEqual(ch["chapter_type"], "form")
                self.assertEqual(ch["children"], [])

        # Step2 只为非表单叙事章节（附件11）调用了 1 次
        self.assertEqual(len(step2_chapters), 1)
        self.assertIn("附件11：总体技术方案", step2_chapters[0])
        self.assertIsNone(_validate_outline(outline))

    async def test_multi_volume_recovers_scrambled_and_flattened_llm_output(self) -> None:
        tender_text = _build_three_volume_tender_text()

        def fake_handler(messages: list[dict[str, Any]], _call_no: int, _kwargs: dict[str, Any]) -> dict[str, Any]:
            sys_msg = messages[0]["content"]
            if "一级目录" in sys_msg:
                # 模拟 LLM 把三部分倒序且丢掉资格文件
                return {
                    "chapters": [
                        {"title": "价格文件", "chapter_type": "form"},
                        {"title": "商务技术文件", "chapter_type": "tech"},
                    ]
                }
            # Step2 为商务技术文件返回乱序、缺少附件9且多塞了无关子节
            return {
                "children": [
                    {
                        "title": "附件11 总体技术与实施方案",
                        "children": [{"title": "总体技术架构"}, {"title": "项目实施里程碑"}],
                    },
                    {"title": "无关的公司荣誉展示", "children": []},
                    {"title": "附件8 商务技术文件封面", "children": [{"title": "虚构三级"}]},
                ]
            }

        res = await OutlineGenSkill().execute(
            SkillContext(project_id="test-proj", db=None, llm=_FakeLLM(fake_handler), parameters={"mode": "free", "document_text": tender_text})
        )
        self.assertTrue(res.success, res.error)
        outline = res.data["outline"]
        volumes = outline["chapters"]

        self.assertEqual([v["title"] for v in volumes], ["第一部分 资格文件", "第二部分 商务技术文件", "第三部分 价格文件"])
        for vol in volumes:
            self.assertTrue(vol.get("is_volume"))
            self.assertTrue(vol.get("format_locked"))

        # 第一部分 7 个锁定表单附件完整补齐
        self.assertEqual(len(volumes[0]["children"]), 7)
        self.assertEqual(volumes[0]["children"][0]["title"], "附件1 资格文件封面")
        self.assertEqual(volumes[0]["children"][6]["title"], "附件7 廉洁承诺书")
        for c in volumes[0]["children"]:
            self.assertTrue(c.get("format_locked"))
            self.assertEqual(c.get("chapter_type"), "form")

        # 第二部分 4 个锁定子节按原序还原，且附件8虚构三级被清空、附件11合理三级保留、无关子节被剔除
        v2_children = volumes[1]["children"]
        self.assertEqual(
            [c["title"] for c in v2_children],
            ["附件8 商务技术文件封面", "附件9 商务条款响应偏离表", "附件10 技术参数响应偏离表", "附件11 总体技术与实施方案"],
        )
        self.assertEqual(v2_children[0]["children"], [])
        self.assertEqual(v2_children[0]["chapter_type"], "form")
        self.assertEqual(v2_children[3]["chapter_type"], "tech")
        self.assertEqual([g["title"] for g in v2_children[3]["children"]], ["总体技术架构", "项目实施里程碑"])

        # 第三部分 3 个价格附件完整补齐
        self.assertEqual(
            [c["title"] for c in volumes[2]["children"]],
            ["附件12 价格文件封面", "附件13 报价一览表", "附件14 价格构成表（分项报价明细）"],
        )
        self.assertEqual(outline["coverage"]["format_missing"], [])

    async def test_one_shot_fallback_locks_and_completes_12_plus_attachments(self) -> None:
        tender_text = _build_14_attachment_tender_text()
        one_shot_sys_prompts: list[str] = []

        def fake_handler(messages: list[dict[str, Any]], call_no: int, _kwargs: dict[str, Any]) -> dict[str, Any]:
            if call_no == 1:
                raise RuntimeError("模拟 Step1 超时，触发一次性生成降级")
            one_shot_sys_prompts.append(messages[0]["content"])
            # 模拟 one-shot 仅返回 3 个乱序章节
            return {
                "chapters": [
                    {"id": "1", "title": "附件14：反商业贿赂及廉洁自律承诺书（原件盖章）", "level": 1, "children": []},
                    {"id": "2", "title": "附件1：投标函（格式）", "level": 1, "children": []},
                    {"id": "3", "title": "附件11：总体技术方案", "level": 1, "children": [{"title": "系统架构", "children": []}]},
                ]
            }

        res = await OutlineGenSkill().execute(
            SkillContext(project_id="test-proj", db=None, llm=_FakeLLM(fake_handler), parameters={"mode": "free", "document_text": tender_text})
        )
        self.assertTrue(res.success)
        self.assertEqual(len(one_shot_sys_prompts), 1)
        self.assertIn("最高优先级硬约束", one_shot_sys_prompts[0])
        outline = res.data["outline"]
        self.assertEqual(len(outline["chapters"]), 14)
        self.assertEqual(outline["chapters"][0]["title"], "附件1：投标函（格式）")
        self.assertEqual(outline["chapters"][13]["title"], "附件14：反商业贿赂及廉洁自律承诺书（原件盖章）")
        self.assertTrue(all(c.get("format_locked") for c in outline["chapters"]))
        self.assertEqual(len(outline["chapters"][10]["children"]), 1)

    async def test_non_strict_tender_keeps_normal_behavior(self) -> None:
        tender_text = "第一章 项目概况\n建设智慧校园数据中台，预算300万元。\n★核心数据库须支持双活容灾。"

        def fake_handler(messages: list[dict[str, Any]], _call_no: int, _kwargs: dict[str, Any]) -> dict[str, Any]:
            if "一级目录" in messages[0]["content"]:
                self.assertNotIn("最高优先级硬约束", messages[0]["content"])
                return {
                    "chapters": [
                        {"title": "投标函与资格声明", "chapter_type": "form"},
                        {"title": "总体技术方案", "chapter_type": "tech"},
                        {"title": "售后服务方案", "chapter_type": "service"},
                    ]
                }
            return {"children": [{"title": "子节A", "children": [{"title": "细项1"}]}]}

        res = await OutlineGenSkill().execute(
            SkillContext(project_id="test-proj", db=None, llm=_FakeLLM(fake_handler), parameters={"mode": "free", "document_text": tender_text})
        )
        self.assertTrue(res.success)
        outline = res.data["outline"]
        self.assertFalse(outline.get("has_strict_format", False))
        self.assertEqual(len(outline["chapters"]), 3)
        self.assertTrue(all(not c.get("format_locked") for c in outline["chapters"]))


class TestMilitaryTemplate(unittest.IsolatedAsyncioTestCase):
    def test_military_yaml_template_exists_and_is_100_percent_compatible(self) -> None:
        repo_root = Path(__file__).resolve().parent.parent
        military_path = repo_root / "templates" / "部队采购标书.yaml"
        gov_path = repo_root / "templates" / "政府采购标书.yaml"
        self.assertTrue(military_path.is_file(), "templates/部队采购标书.yaml 必须存在")

        military_cfg = yaml.safe_load(military_path.read_text(encoding="utf-8"))
        gov_cfg = yaml.safe_load(gov_path.read_text(encoding="utf-8"))
        self.assertIsInstance(military_cfg, dict)

        # 与政府采购标书模板及 DEFAULT_FORMAT_CONFIG 字段完全兼容
        self.assertEqual(set(military_cfg.keys()), set(gov_cfg.keys()))
        self.assertTrue(set(military_cfg.keys()).issubset(set(DEFAULT_FORMAT_CONFIG.keys())))

        # 校验 A4 版心、跨平台安全字体、表格与附件规范
        self.assertTrue(military_cfg["force_a4"])
        self.assertEqual(military_cfg["heading_number_format"], "chinese")
        self.assertEqual(military_cfg["english_font"], "Times New Roman")
        self.assertTrue(military_cfg["enable_table_formatting"])
        self.assertTrue(military_cfg["enable_attachment_formatting"])
        safe_cn_fonts = {"宋体", "黑体", "仿宋", "楷体"}
        for font_key in (
            "title_font", "subtitle_font", "h1_font", "h2_font", "h3_font", "h4_font",
            "h5_font", "h6_font", "h7_font", "h8_font", "body_font", "page_number_font",
            "table_header_font", "table_font", "table_caption_font", "figure_caption_font",
            "attachment_font",
        ):
            self.assertIn(military_cfg[font_key], safe_cn_fonts, f"{font_key}={military_cfg[font_key]} 不是安全中文字体")

        # 验证现有 DocxFormatSkill YAML 解析器可直接加载
        loaded = DocxFormatSkill._load_template_config("部队采购标书")
        self.assertEqual(loaded, military_cfg)

    async def test_military_structure_template_aliases_and_three_volumes(self) -> None:
        self.assertIn("military", BID_STRUCTURES)
        self.assertIn("部队采购", BID_STRUCTURES)
        self.assertIn("部队采购标书", BID_STRUCTURES)
        # 别名不污染规范键迭代列表
        self.assertEqual(
            list(BID_STRUCTURES.keys()),
            ["bid_letter", "qualification", "technical", "commercial", "service", "military"],
        )
        self.assertEqual(resolve_structure_type("部队采购"), "military")
        self.assertEqual(resolve_structure_type("部队采购标书"), "military")

        skill = StructureTemplateSkill()
        for query_type in ("military", "部队采购", "部队采购标书"):
            res = await skill.execute(
                SkillContext(project_id="test-proj", db=None, llm=None, parameters={"structure_type": query_type})
            )
            self.assertTrue(res.success, f"type={query_type} failed: {res.error}")
            self.assertEqual(res.data["resolved_type"], "military")
            # 同时支持规范键和请求别名键查找（兼容 services/routers/generate.py）
            entry = res.data["structures"][query_type]
            self.assertIs(entry, res.data["structures"]["military"])
            self.assertTrue(entry["is_multi_volume"])

            chapters = entry["chapters"]
            self.assertEqual(len(chapters), 3)
            self.assertEqual([c["title"] for c in chapters], ["资格文件", "商务技术文件", "价格文件"])

            # 顶层分册均标注 is_volume=True 与合理 chapter_type
            for vol, expected_ctype in zip(chapters, ("business", "tech", "pricing")):
                self.assertTrue(vol.get("is_volume"))
                self.assertEqual(vol.get("chapter_type"), expected_ctype)
            # 封面/索引表/价格子节与 content_gen_skill 专用骨架精确对齐
            self.assertEqual(chapters[0]["children"][0]["chapter_type"], "cover")
            self.assertEqual(chapters[0]["children"][1]["chapter_type"], "index")
            self.assertEqual(chapters[1]["children"][0]["chapter_type"], "cover")
            self.assertEqual(chapters[1]["children"][1]["chapter_type"], "index")
            self.assertEqual(chapters[2]["children"][0]["chapter_type"], "cover")
            self.assertEqual(chapters[2]["children"][1]["chapter_type"], "pricing")
            self.assertEqual(chapters[2]["children"][2]["chapter_type"], "pricing")
            self.assertEqual(chapters[2]["children"][3]["chapter_type"], "pricing")

            # 校验三部分全部必备子目录完整精确
            self.assertEqual(
                [c["title"] for c in chapters[0]["children"]],
                [
                    "资格文件封面",
                    "资格审查索引表",
                    "营业执照等基本资格证明",
                    "法定代表人身份证明",
                    "法定代表人授权书",
                    "保密承诺书",
                    "廉洁承诺书",
                    "军队采购供应商诚信承诺书",
                    "近三年无重大违法记录声明",
                    "其他资格证明文件",
                ],
            )
            self.assertEqual(
                [c["title"] for c in chapters[1]["children"]],
                [
                    "商务技术文件封面",
                    "评标索引表",
                    "商务条款响应偏离表",
                    "同类项目业绩及证明",
                    "技术参数响应偏离表",
                    "总体技术与实施方案",
                    "质量保障与售后服务方案",
                    "应急保障方案",
                    "其他商务技术文件",
                ],
            )
            self.assertEqual(
                [c["title"] for c in chapters[2]["children"]],
                [
                    "价格文件封面",
                    "报价一览表",
                    "价格构成表/分项报价表",
                    "报价说明及其他与价格有关的文件",
                ],
            )

            # 扁平 sections 转大纲树与 chapters 一致
            rebuilt = sections_to_outline_tree(entry["sections"])
            self.assertEqual([r["title"] for r in rebuilt], ["资格文件", "商务技术文件", "价格文件"])
            self.assertTrue(all(r.get("is_volume") for r in rebuilt))

    async def test_military_customize_with_tender_preserves_volumes(self) -> None:
        # 若 LLM 返回缺少顶层分册的残缺结果，自动保护回退完整三部分骨架
        bad_llm = _FakeLLM(lambda _m, _n, _k: [{"id": "x1", "title": "仅有技术方案", "level": 1, "page_target": 5}])
        res = await StructureTemplateSkill().execute(
            SkillContext(
                project_id="test-proj",
                db=None,
                llm=bad_llm,
                parameters={
                    "structure_type": "military",
                    "tender_text": "部队采购招标文件" * 30,
                },
            )
        )
        self.assertTrue(res.success)
        chapters = res.data["structures"]["military"]["chapters"]
        self.assertEqual([c["title"] for c in chapters], ["资格文件", "商务技术文件", "价格文件"])
        self.assertTrue(all(c.get("is_volume") for c in chapters))

    async def test_tender_interpret_skill_exposes_backward_compatible_format_spec(self) -> None:
        tender_text = _build_14_attachment_tender_text()
        fake_llm = _FakeLLM(lambda _m, _n, _k: {"project_name": "某部综合保障信息系统建设采购项目"})
        res = await TenderInterpretSkill().execute(
            SkillContext(project_id="test-proj", db=None, llm=fake_llm, parameters={"document_text": tender_text, "max_concurrent": 5})
        )
        self.assertTrue(res.success, res.error)
        # 15 维度结构保持 100% 向后兼容
        self.assertEqual(set(res.data["dimensions"].keys()), {d["id"] for d in DIMENSIONS})
        # 同时附带确定性提取的 format_spec
        fmt_spec = res.data.get("format_spec")
        self.assertIsInstance(fmt_spec, dict)
        self.assertTrue(fmt_spec["has_strict_format"])
        self.assertEqual(len(fmt_spec["required_attachments"]), 14)

        # build_outline_context 在 document_text 缺失时也可从 actx['format_spec'] 兜底恢复
        ctx_from_actx = build_outline_context("", actx={"format_spec": fmt_spec})
        self.assertTrue(ctx_from_actx["has_strict_format"])
        self.assertEqual(len(ctx_from_actx["required_attachments"]), 14)


if __name__ == "__main__":
    unittest.main()
