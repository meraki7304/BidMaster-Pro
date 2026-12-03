"""导出与排版层全自动消解“待填写”测试套件。

覆盖四大根因改造验收：
1. 附件1..N / 格式1..N / 附表1..N 标题纳入目录与索引书签候选池（含 DocxFormatSkill 排版联动）；
2. 索引表/偏离表/响应表扩展列识别、单元格内容反推（备注/说明保留前缀）、招投标领域同义词、
   响应结论自动补齐与低重合度条款零空白保底回填；
3. 全篇正文段落与普通表格单元格行内章节/页码引用占位原位转真实章节 + 原生 PAGEREF 复杂域；
4. 导出期全源已知数据智能消解（Analysis 项目上下文 + 封面 + 企业公开/敏感档案 + 已上传证照元数据），
   同时严守采购人隔离、未知报价不胡编、暗标严格脱敏等安全护栏。
"""
from __future__ import annotations

import io
import os
import re
import tempfile
import unittest
from datetime import date, timedelta
from pathlib import Path
from types import SimpleNamespace

import httpx
from docx import Document
from docx.oxml.ns import qn
from PIL import Image

from core.settings import reset_settings
from core.skill_engine.base import SkillContext
from services.database import async_session, close_db, init_db
from services.format import watermark as wm_mod
from services.format.skills.bid_docx_export_skill import (
    build_bid_document,
    find_toc_sdt_element,
    populate_docx_index_tables,
    update_docx_toc_page_numbers,
)
from services.format.skills.docx_format_skill import DocxFormatSkill
from services.main import app
from services.models import Analysis, Chapter, Outline, Project, User
from services.routers import auth as auth_router
from services.routers.rbac import seed_rbac_defaults


def _make_png_bytes(width: int = 800, height: int = 520, color=(248, 250, 252)) -> bytes:
    buf = io.BytesIO()
    img = Image.new("RGB", (width, height), color)
    img.save(buf, format="PNG")
    return buf.getvalue()


def _extract_all_docx_text(doc: Document) -> str:
    parts = [p.text for p in doc.paragraphs]
    for tbl in doc.tables:
        for row in tbl.rows:
            for cell in row.cells:
                parts.append(cell.text)
    return "\n".join(parts)


def _extract_toc_texts(doc: Document) -> list[str]:
    toc_sdt = find_toc_sdt_element(doc)
    if toc_sdt is None:
        return []
    sc = toc_sdt.find(qn("w:sdtContent"))
    if sc is None:
        return []
    out: list[str] = []
    for p_el in sc.findall(qn("w:p")):
        txt = "".join(t.text or "" for t in p_el.findall(".//" + qn("w:t"))).strip()
        if txt:
            out.append(txt)
    return out


def _collect_bookmarks(doc: Document) -> set[str]:
    names: set[str] = set()
    for bms in doc.element.body.findall(".//" + qn("w:bookmarkStart")):
        nm = (bms.get(qn("w:name")) or "").strip()
        if nm:
            names.add(nm)
    return names


def _extract_para_pageref_fields(para) -> list[tuple[str, str]]:
    """提取段落内全部 PAGEREF 域：(bookmark_name, cached_display_value)。"""
    results: list[tuple[str, str]] = []
    pat = re.compile(r"\bPAGEREF\s+([^\s\\]+)\s+\\h", re.IGNORECASE)
    in_field = False
    seen_sep = False
    cur_bm: str | None = None
    cur_val_parts: list[str] = []
    for r_el in para._p.findall(qn("w:r")):
        for child in r_el:
            if child.tag == qn("w:fldChar"):
                ft = child.get(qn("w:fldCharType"))
                if ft == "begin":
                    in_field = True
                    seen_sep = False
                    cur_bm = None
                    cur_val_parts = []
                elif ft == "separate":
                    seen_sep = True
                elif ft == "end":
                    if cur_bm:
                        results.append((cur_bm, "".join(cur_val_parts).strip()))
                    in_field = False
                    seen_sep = False
                    cur_bm = None
                    cur_val_parts = []
            elif child.tag == qn("w:instrText") and in_field and not seen_sep:
                m = pat.search(child.text or "")
                if m:
                    cur_bm = m.group(1)
            elif child.tag == qn("w:t") and in_field and seen_sep and cur_bm:
                cur_val_parts.append(child.text or "")
    return results


def _extract_cell_pageref_fields(cell) -> list[tuple[str, str]]:
    results: list[tuple[str, str]] = []
    for para in cell.paragraphs:
        results.extend(_extract_para_pageref_fields(para))
    return results


class ExportZeroPlaceholdersUnitTest(unittest.TestCase):
    """不依赖数据库的纯函数单元测试：附件书签索引、低重合度保底、佐证/备注反推、行内 PAGEREF 与语义消解。"""

    def test_attachments_in_toc_and_index_table_and_after_docx_format(self) -> None:
        chapters = [
            (
                "第一章 资格审查与投标文件索引表",
                "\n".join([
                    "| 序号 | 响应文件名称 | 我方响应情况 | 所在章节 | 页码 |",
                    "| --- | --- | --- | --- | --- |",
                    "| 1 | 投标函 | 待填写 | 【待补：所在章节】 | 【待补：页码】 |",
                    "| 2 | 法定代表人身份证明 | 【待填写】 | 第X章 | 第XX页 |",
                    "| 3 | 法定代表人授权委托书 | | 待填写 | 待填写 |",
                    "| 4 | 关于资格的声明函 | 待填写 | 待补充 | 待填页码 |",
                    "| 5 | 商务条款偏离表 | | | |",
                    "| 6 | 近三年同类项目业绩表 | 【待补】 | 第__章 | 第__页 |",
                ]),
            ),
            (
                "第二章 投标文件标准附件",
                "\n".join([
                    "附件1：投标函",
                    "致采购人：我方完全响应招标文件全部条款，投标有效期为90日历天。",
                    "",
                    "附件2：法定代表人身份证明",
                    "本节提供法定代表人身份证明书及身份证复印件。",
                    "",
                    "附件3：法定代表人授权委托书",
                    "兹授权本单位员工全权代表我公司参加本项目投标。",
                    "",
                    "附件4：关于资格的声明函",
                    "本公司声明符合政府采购法第二十二条规定，近三年无重大违法记录。",
                    "",
                    "格式5 商务条款偏离表",
                    "我方对招标文件全部商务条款均无偏离。",
                    "",
                    "附表6 近三年同类项目业绩表",
                    "本公司近三年累计完成智慧政务同类项目业绩 8 项，合同总额超 6000 万元。",
                ]),
            ),
        ]

        doc = build_bid_document(
            "智慧政务一期采购项目",
            chapters,
            include_toc=True,
            cover={"bidder_name": "星河科技有限公司", "project_code": "XM-2026-010"},
        )

        # 1) 附件1..4、格式5、附表6 必须全部进入目录（TOC）并挂载书签
        toc_items = _extract_toc_texts(doc)
        expected_attachments = [
            "附件1：投标函",
            "附件2：法定代表人身份证明",
            "附件3：法定代表人授权委托书",
            "附件4：关于资格的声明函",
            "格式5 商务条款偏离表",
            "附表6 近三年同类项目业绩表",
        ]
        for att_title in expected_attachments:
            self.assertTrue(
                any(att_title in item for item in toc_items),
                f"TOC 遗漏附件标题: {att_title}, 实际 TOC={toc_items}",
            )

        bookmarks = _collect_bookmarks(doc)
        idx_tbl = doc.tables[0]
        for row_idx, expected_title in enumerate(expected_attachments, start=1):
            resp_txt = idx_tbl.cell(row_idx, 2).text.strip()
            ch_txt = idx_tbl.cell(row_idx, 3).text.strip()
            pg_cell = idx_tbl.cell(row_idx, 4)
            pg_txt = pg_cell.text.strip()

            self.assertEqual(resp_txt, "完全响应")
            self.assertEqual(ch_txt, expected_title)
            self.assertRegex(pg_txt, r"^第\s*\d+\s*页$")
            refs = _extract_cell_pageref_fields(pg_cell)
            self.assertEqual(len(refs), 1)
            self.assertIn(refs[0][0], bookmarks)
            self.assertNotIn("待填", ch_txt + pg_txt + resp_txt)
            self.assertNotIn("待补", ch_txt + pg_txt + resp_txt)

        # 2) 经过 DocxFormatSkill 部队采购标书模板排版后，附件标签、目录与索引 PAGEREF 保持完整一致
        import asyncio

        with tempfile.TemporaryDirectory() as tmp:
            raw_path = Path(tmp) / "att_test.docx"
            doc.save(str(raw_path))
            fmt_skill = DocxFormatSkill()
            fmt_res = asyncio.run(
                fmt_skill.execute(
                    SkillContext(
                        project_id="test_att",
                        db=None,
                        llm=None,
                        parameters={
                            "file_path": str(raw_path),
                            "template": "部队采购标书",
                            "mode": "format",
                            "config": {"heading_level_shift": 1},
                        },
                    )
                )
            )
            self.assertTrue(fmt_res.success, fmt_res.error)
            formatted_doc = Document(fmt_res.data["output_path"])

            # 确认附件段落被赋予 outlineLvl 且仍在 TOC 中
            att_paras = [p for p in formatted_doc.paragraphs if p.text.strip() == "附件1：投标函"]
            self.assertEqual(len(att_paras), 1)
            p_pr = att_paras[0]._p.find(qn("w:pPr"))
            self.assertIsNotNone(p_pr)
            self.assertIsNotNone(p_pr.find(qn("w:outlineLvl")))

            fmt_toc = _extract_toc_texts(formatted_doc)
            for att_title in expected_attachments:
                self.assertTrue(any(att_title in item for item in fmt_toc), f"排版后 TOC 丢失: {att_title}")

            fmt_tbl = formatted_doc.tables[0]
            fmt_bms = _collect_bookmarks(formatted_doc)
            for row_idx, expected_title in enumerate(expected_attachments, start=1):
                self.assertEqual(fmt_tbl.cell(row_idx, 3).text.strip(), expected_title)
                refs = _extract_cell_pageref_fields(fmt_tbl.cell(row_idx, 4))
                self.assertEqual(len(refs), 1)
                self.assertIn(refs[0][0], fmt_bms)

    def test_low_overlap_regulatory_clauses_domain_synonyms_and_zero_blank_fallback(self) -> None:
        chapters = [
            (
                "一、资格审查索引表",
                "\n".join([
                    "| 序号 | 资格评审条款 | 是否满足 | 所在章节 | 页码 |",
                    "| --- | --- | --- | --- | --- |",
                    "| 1 | 具备《中华人民共和国政府采购法》第二十二条规定的条件 | 待填写 | 待填写 | 待填写 |",
                    "| 2 | 具有独立承担民事责任能力的法人登记主体资格 | 【待补】 | 【待填写】 | 【待补：页码】 |",
                    "| 3 | 近三年无商业贿赂与反腐不良记录 | | 第X章 | 第XX页 |",
                    "| 4 | 依法缴纳税收和社会保障资金良好记录 | 待填写 | — | — |",
                    "| 5 | 特殊定制合规核验项XYZ-999（完全无字面重合测试） | 待填写 | 待填写 | 待填写 |",
                ]),
            ),
            (
                "二、基本资格证明与企业证照",
                "\n".join([
                    "附件1：营业执照副本扫描件",
                    "本企业依法注册成立，具备独立法人资格。",
                    "",
                    "附件2：关于资格的声明函",
                    "我公司承诺严格遵守相关法律法规，近三年经营活动中无重大违法记录。",
                    "",
                    "附件3：廉洁自律承诺书",
                    "我公司郑重承诺绝不发生任何不正当竞争行为。",
                    "",
                    "附件4：完税及社保缴费证明",
                    "本节附近六个月税款缴纳凭证与社保参保证明。",
                ]),
            ),
        ]

        doc = build_bid_document("政府采购资格索引测试", chapters, include_toc=True)
        idx_tbl = doc.tables[0]
        bms = _collect_bookmarks(doc)

        # 验证领域同义词精准对齐
        self.assertEqual(idx_tbl.cell(1, 3).text.strip(), "附件2：关于资格的声明函")
        self.assertEqual(idx_tbl.cell(2, 3).text.strip(), "附件1：营业执照副本扫描件")
        self.assertEqual(idx_tbl.cell(3, 3).text.strip(), "附件3：廉洁自律承诺书")
        self.assertEqual(idx_tbl.cell(4, 3).text.strip(), "附件4：完税及社保缴费证明")

        # 验证极端低重合度行（第 5 行）绝不留白或残余“待填写”，保底命中真实业务章节 + PAGEREF
        ch5 = idx_tbl.cell(5, 3).text.strip()
        pg5_cell = idx_tbl.cell(5, 4)
        self.assertTrue(bool(ch5))
        self.assertNotIn("索引表", ch5)
        self.assertRegex(pg5_cell.text.strip(), r"^第\s*\d+\s*页$")
        refs5 = _extract_cell_pageref_fields(pg5_cell)
        self.assertEqual(len(refs5), 1)
        self.assertIn(refs5[0][0], bms)

        # 验证全表零“待填写”/“待补”/空白，且“是否满足”列全部自动填入“满足要求”
        for r_i in range(1, 6):
            self.assertEqual(idx_tbl.cell(r_i, 2).text.strip(), "满足要求")
            row_joined = " ".join(idx_tbl.cell(r_i, c).text for c in range(5))
            self.assertNotIn("待填", row_joined)
            self.assertNotIn("待补", row_joined)
            self.assertNotIn("第X", row_joined)
            self.assertNotIn("第XX", row_joined)

    def test_evidence_column_remark_inference_prefix_preserve_and_inline_crossref_pageref(self) -> None:
        chapters = [
            (
                "第一章 商务技术响应偏离表与评审说明",
                "\n".join([
                    "（一）商务条款响应偏离表",
                    "| 序号 | 招标条款 | 偏离情况 | 佐证材料 |",
                    "| --- | --- | --- | --- |",
                    "| 1 | 营业执照副本原件扫描件 | 待填写 | 已附营业执照副本，【待补：页码】 |",
                    "| 2 | 免费质保与售后响应承诺 | 【待补】 | 待填写 |",
                    "",
                    "（二）评审自评说明表（表头仅叫备注，通过单元格占位反推）",
                    "| 序号 | 评审要素 | 响应情况 | 备注 |",
                    "| --- | --- | --- | --- |",
                    "| 1 | ISO9001质量管理体系认证 | 待填写 | 已附认证证书，详见第XX页 |",
                    "| 2 | 微服务高可用系统架构设计 | 完全响应 | 待填写 |",
                    "| 3 | 额外增值服务说明 | 完全响应 | 质保期额外延长1年 |",
                    "",
                    "（三）正文行内交叉引用说明",
                    "我公司营业执照复印件详见第【待补】页，售后服务与应急保障方案（详见【待补：页码】）。",
                    "核心微服务架构详细设计见第___页，ISO9001质量管理体系证书位于第XX页。",
                    "",
                    "| 指标项 | 指标说明 |",
                    "| --- | --- |",
                    "| 灾备切换 | 双活容灾切换时间小于30秒，具体方案详见【待补：所在章节及页码】 |",
                ]),
            ),
            (
                "第二章 营业执照与资质证书",
                "\n".join([
                    "附件1：企业营业执照副本",
                    "统一社会信用代码与营业执照原件扫描件。",
                    "",
                    "附件2：ISO9001质量管理体系认证证书",
                    "本公司已通过 ISO9001 质量管理体系认证，证书在有效期内。",
                ]),
            ),
            (
                "第三章 总体技术架构设计",
                "系统采用微服务高可用双活容灾架构，核心节点故障 30 秒内自动切换。",
            ),
            (
                "第四章 售后服务与应急保障方案",
                "提供 3 年免费质保与 7x24 小时售后运维及应急保障响应。",
            ),
        ]

        rep: dict = {}
        doc = build_bid_document(
            "政务云平台升级项目",
            chapters,
            include_toc=True,
            assembly_report=rep,
        )
        bms = _collect_bookmarks(doc)

        # 1) 校验表 1（佐证材料列保留前缀 + 偏离情况补全为“无偏离”）
        tbl_dev = doc.tables[0]
        self.assertEqual(tbl_dev.cell(1, 2).text.strip(), "无偏离")
        self.assertEqual(tbl_dev.cell(2, 2).text.strip(), "无偏离")
        ev1 = tbl_dev.cell(1, 3)
        self.assertTrue(ev1.text.strip().startswith("已附营业执照副本，"))
        self.assertIn("附件1：企业营业执照副本", ev1.text)
        refs_ev1 = _extract_cell_pageref_fields(ev1)
        self.assertEqual(len(refs_ev1), 1)
        self.assertIn(refs_ev1[0][0], bms)

        ev2 = tbl_dev.cell(2, 3)
        self.assertIn("第四章 售后服务与应急保障方案", ev2.text)
        self.assertEqual(len(_extract_cell_pageref_fields(ev2)), 1)

        # 2) 校验表 2（表头为“备注”的单元格内容反推：有占位行保留前缀转 PAGEREF，纯说明行不被误改）
        tbl_rem = doc.tables[1]
        self.assertEqual(tbl_rem.cell(1, 2).text.strip(), "完全响应")
        rem1 = tbl_rem.cell(1, 3)
        self.assertTrue(rem1.text.strip().startswith("已附认证证书，"))
        self.assertIn("附件2：ISO9001质量管理体系认证证书", rem1.text)
        self.assertEqual(len(_extract_cell_pageref_fields(rem1)), 1)

        rem2 = tbl_rem.cell(2, 3)
        self.assertIn("第三章 总体技术架构设计", rem2.text)
        self.assertEqual(len(_extract_cell_pageref_fields(rem2)), 1)

        # 第 3 行非占位备注必须原样保留
        self.assertEqual(tbl_rem.cell(3, 3).text.strip(), "质保期额外延长1年")

        # 3) 校验正文段落行内交叉引用占位全部原位替换为真实章节 + 原生 PAGEREF
        prose1 = next(p for p in doc.paragraphs if "我公司营业执照复印件" in p.text)
        self.assertIn("附件1：企业营业执照副本", prose1.text)
        self.assertIn("第四章 售后服务与应急保障方案", prose1.text)
        self.assertNotIn("待补", prose1.text)
        prose1_refs = _extract_para_pageref_fields(prose1)
        self.assertEqual(len(prose1_refs), 2)
        for bm, _ in prose1_refs:
            self.assertIn(bm, bms)

        prose2 = next(p for p in doc.paragraphs if "核心微服务架构详细设计" in p.text)
        self.assertIn("第三章 总体技术架构设计", prose2.text)
        self.assertIn("附件2：ISO9001质量管理体系认证证书", prose2.text)
        self.assertNotIn("___", prose2.text)
        self.assertNotIn("XX", prose2.text)
        self.assertEqual(len(_extract_para_pageref_fields(prose2)), 2)

        # 4) 校验普通表格单元格内行内占位已转为真实章节 + PAGEREF
        tbl_norm = doc.tables[2]
        cell_norm = tbl_norm.cell(1, 1)
        self.assertIn("第三章 总体技术架构设计", cell_norm.text)
        self.assertNotIn("待补", cell_norm.text)
        self.assertEqual(len(_extract_cell_pageref_fields(cell_norm)), 1)
        self.assertGreaterEqual(rep.get("inline_refs_populated", 0), 4)
        self.assertGreaterEqual(rep.get("index_rows_populated", 0), 5)

        # 5) 校验幂等性：重复调用 populate_docx_index_tables 不重复拼接且书签与文本稳定一致
        before_ev1_bm = _extract_cell_pageref_fields(ev1)[0][0]
        before_rem1_bm = _extract_cell_pageref_fields(rem1)[0][0]
        populate_docx_index_tables(doc)
        after_ev1 = ev1.text
        after_rem1 = rem1.text
        after_prose1 = prose1.text
        self.assertEqual(_extract_cell_pageref_fields(ev1)[0][0], before_ev1_bm)
        self.assertEqual(_extract_cell_pageref_fields(rem1)[0][0], before_rem1_bm)
        self.assertEqual(after_ev1.count("详见「"), 1)
        self.assertEqual(after_rem1.count("详见「"), 1)
        populate_docx_index_tables(doc)
        self.assertEqual(ev1.text, after_ev1)
        self.assertEqual(rem1.text, after_rem1)
        self.assertEqual(prose1.text, after_prose1)

        # 6) 校验 update_docx_toc_page_numbers 同时同步表格与正文段落内的 PAGEREF 缓存页码
        toc_cnt = len(_extract_toc_texts(doc))
        exact_pages = [20 + i for i in range(toc_cnt)]
        self.assertTrue(update_docx_toc_page_numbers(doc, exact_pages))
        synced_prose_refs = _extract_para_pageref_fields(prose1)
        self.assertTrue(all(int(pg) >= 20 for _, pg in synced_prose_refs))

    def test_semantic_known_placeholder_resolution_guardrails_and_dark_bid_isolation(self) -> None:
        profile = SimpleNamespace(
            id="prof-001",
            name="星河数智科技有限公司",
            short_name="星河数智",
            credit_code="91110108MA01888999",
            registered_capital="8000万元人民币",
            established_date="2015-06-18",
            company_type="有限责任公司",
            registered_address="北京市海淀区上地信息路18号",
            business_scope="软件开发与信息系统集成",
            phone="010-62988888",
            email="bid@xinghe.test",
            website="https://www.xinghe.test",
            postal_code="100085",
            bank_name="中国工商银行中关村支行",
            bank_account="0200095619000012345",
            legal_rep_name="王建华",
            legal_rep_title="董事长",
            legal_rep_phone="13800138000",
            legal_rep_id_no="110108197603041234",
            authorized_rep_name="赵明",
            authorized_rep_title="市场总监",
            authorized_rep_phone="",  # 故意留空，验证不串填公司电话
            authorized_rep_id_no="110108198911125678",
            extra_fields={"传真": "010-62988889"},
            shareholders=[],
        )
        assets = [
            SimpleNamespace(
                slot_key="business_license",
                title="营业执照副本",
                cert_no="",
                issued_by="北京市海淀区市场监督管理局",
                issue_date="2015-06-18",
                expires_at="长期",
                page_images=[],
            ),
            SimpleNamespace(
                slot_key="iso_9001",
                title="ISO9001质量管理体系认证",
                cert_no="00124Q31234R2M",
                issued_by="中国质量认证中心",
                issue_date="2024-03-01",
                expires_at="2027-02-28",
                page_images=[],
            ),
        ]
        project_ctx = {
            "project_name": "智慧城市感知平台采购项目",
            "project_code": "ZFCG-2026-8801",
            "lot_no": "第2包",
            "purchaser": "北京市政务数据管理局",
            "agency": "北京国信招标代理有限公司",
            "budget_amount": "450万元",
            "bid_validity": "90日历天",
            "delivery_period": "60日历天",
            "delivery_location": "北京市通州区行政办公区",
            "warranty_period": "3年免费质保",
            "bid_date": "2026年06月15日",
        }

        body_md = "\n".join([
            "附件1：投标函",
            "致：【待补：采购人】",
            "招标代理机构：【待填写：招标代理机构】",
            "项目编号：【待补：项目编号】，标段/包号：待填写。",
            "我方（统一社会信用代码：【待补：统一社会信用代码】）承诺投标有效期为【待补：投标有效期】，交货期：待填写，实施地点：【待填写：实施地点】，质保期：待填写。",
            "法定代表人：【待补：法定代表人】（身份证号：【待补：法定代表人身份证号】），授权代表电话：【待补：授权代表电话】。",
            "基本户开户银行：待填写，银行账号：______，传真：【待填写：传真】。",
            "本次投标总报价为：【待补：投标总价】（绝不能用预算金额450万元胡编）。",
            "我公司持有 ISO9001 质量管理体系认证（证书编号：【待补：证书编号】，有效期至：【待补：有效期】，发证机构：【待填写：发证机构】）。",
            "日期：202X年XX月XX日",
            "____年__月__日",
            "",
            "附件2：投标人基本情况表",
            "| 项目 | 内容 |",
            "| --- | --- |",
            "| 项目编号 | 待填写 |",
            "| 采购人名称 | 【待填写】 |",
            "| 投标人名称 | 待填写 |",
            "| 统一社会信用代码 | ______ |",
            "| 法定代表人身份证号 | 【待补】 |",
            "| 投标有效期 | 待填写 |",
            "| 投标总价 | 待填写 |",
            "",
            "附件3：企业资质清单表",
            "| 序号 | 资质证书名称 | 证书编号 | 发证机构 | 有效期 |",
            "| --- | --- | --- | --- | --- |",
            "| 1 | 营业执照副本 | 待填写 | 【待补】 | 待填写 |",
            "| 2 | ISO9001质量管理体系认证 | 【待补：证书编号】 | 待填写 | 【待补：有效期】 |",
            "| 3 | CMMI5级软件能力成熟度认证 | 【待补：证书编号】 | 待填写 | 待填写 |",
        ])

        rep: dict = {}
        doc = build_bid_document(
            "智慧城市感知平台采购项目",
            [("第一章 商务与资格响应", body_md)],
            include_toc=False,
            cover={"bid_date": "2026年06月15日"},
            company_profile=profile,
            company_assets=assets,
            project_context=project_ctx,
            is_dark_bid=False,
            assembly_report=rep,
        )
        full_text = _extract_all_docx_text(doc)

        # 1) 全部已知项目与企业信息均已自动填平
        self.assertIn("致：北京市政务数据管理局", full_text)
        self.assertIn("招标代理机构：北京国信招标代理有限公司", full_text)
        self.assertIn("项目编号：ZFCG-2026-8801", full_text)
        self.assertIn("标段/包号：第2包", full_text)
        self.assertIn("91110108MA01888999", full_text)
        self.assertIn("投标有效期为90日历天", full_text)
        self.assertIn("交货期：60日历天", full_text)
        self.assertIn("实施地点：北京市通州区行政办公区", full_text)
        self.assertIn("质保期：3年免费质保", full_text)
        self.assertIn("法定代表人：王建华（身份证号：110108197603041234）", full_text)
        self.assertIn("基本户开户银行：中国工商银行中关村支行", full_text)
        self.assertIn("银行账号：0200095619000012345", full_text)
        self.assertIn("传真：010-62988889", full_text)
        self.assertIn("证书编号：00124Q31234R2M", full_text)
        self.assertIn("有效期至：2027-02-28", full_text)
        self.assertIn("发证机构：中国质量认证中心", full_text)
        self.assertIn("日期：2026年06月15日", full_text)
        self.assertNotIn("202X年XX月XX日", full_text)
        self.assertNotIn("____年__月__日", full_text)
        self.assertGreater(rep.get("semantic_placeholders_resolved", 0), 20)

        # 2) 键值表单格自动填充且安全护栏生效
        kv_tbl = doc.tables[0]
        self.assertEqual(kv_tbl.cell(1, 1).text.strip(), "ZFCG-2026-8801")
        self.assertEqual(kv_tbl.cell(2, 1).text.strip(), "北京市政务数据管理局")
        self.assertEqual(kv_tbl.cell(3, 1).text.strip(), "星河数智科技有限公司")
        self.assertEqual(kv_tbl.cell(4, 1).text.strip(), "91110108MA01888999")
        self.assertEqual(kv_tbl.cell(5, 1).text.strip(), "110108197603041234")
        self.assertEqual(kv_tbl.cell(6, 1).text.strip(), "90日历天")
        # 未知投标总价绝不能借用预算金额胡编
        self.assertEqual(kv_tbl.cell(7, 1).text.strip(), "待填写")
        self.assertIn("【待补：投标总价】", full_text)
        # 缺失的授权代表电话不串填公司电话
        self.assertIn("【待补：授权代表电话】", full_text)

        # 3) 《企业资质清单表》按命中 CompanyAsset 自动回填，未上传证照不胡编
        cert_tbl = doc.tables[1]
        # 营业执照 cert_no 自动回退为统一社会信用代码
        self.assertEqual(cert_tbl.cell(1, 2).text.strip(), "91110108MA01888999")
        self.assertEqual(cert_tbl.cell(1, 3).text.strip(), "北京市海淀区市场监督管理局")
        self.assertEqual(cert_tbl.cell(1, 4).text.strip(), "长期")
        # ISO9001 命中真实元数据
        self.assertEqual(cert_tbl.cell(2, 2).text.strip(), "00124Q31234R2M")
        self.assertEqual(cert_tbl.cell(2, 3).text.strip(), "中国质量认证中心")
        self.assertEqual(cert_tbl.cell(2, 4).text.strip(), "2027-02-28")
        # 未上传的 CMMI5 保持原待补状态不胡编
        self.assertEqual(cert_tbl.cell(3, 2).text.strip(), "【待补：证书编号】")

        # 4) 严格验证：采购人未知时，绝不误填我方企业名称
        doc_no_buyer = build_bid_document(
            "无采购人防误填测试",
            [("第一章 投标函", "致：【待补：采购人】\n采购人：待填写\n投标人：【待补：投标人名称】")],
            include_toc=False,
            company_profile=profile,
            project_context={"project_code": "ZB-001"},
        )
        txt_nb = _extract_all_docx_text(doc_no_buyer)
        self.assertIn("致：【待补：采购人】", txt_nb)
        self.assertIn("采购人：待填写", txt_nb)
        self.assertIn("投标人：星河数智科技有限公司", txt_nb)

        # 5) 暗标模式严格脱敏：绝不注入任何企业名称、信用代码、银行账号、法人身份证号或证书编号
        dark_doc = build_bid_document(
            "暗标脱敏测试项目",
            [("第一章 技术方案", body_md + "\n{{company.name}} / {{legal_rep.id_no}}")],
            include_toc=False,
            cover={"bidder_name": "星河数智科技有限公司"},
            company_profile=profile,
            company_assets=assets,
            project_context=project_ctx,
            is_dark_bid=True,
        )
        dark_txt = _extract_all_docx_text(dark_doc)
        for forbidden in (
            "星河数智科技有限公司",
            "91110108MA01888999",
            "0200095619000012345",
            "110108197603041234",
            "00124Q31234R2M",
            "王建华",
        ):
            self.assertNotIn(forbidden, dark_txt)


class ExportZeroPlaceholdersE2ETest(unittest.IsolatedAsyncioTestCase):
    """端到端数据库与路由测试：单本导出与分册导出自动读取 Analysis 上下文与企业证照库消解占位。"""

    async def asyncSetUp(self) -> None:
        self._orig_env = os.environ.copy()
        self._tmp_dir = tempfile.TemporaryDirectory()
        self._root = Path(self._tmp_dir.name)

        os.environ["BMP_DEBUG"] = "false"
        os.environ["BMP_DB_TYPE"] = "sqlite"
        os.environ["BMP_DATA_DIR"] = str(self._root)
        os.environ["BMP_SQLITE_PATH"] = str(self._root / "test_zero_ph.db")
        os.environ["BMP_AUTH_ENABLED"] = "false"
        os.environ["BMP_ADMIN_EMAIL"] = "admin@zeroph.test"
        os.environ["BMP_ADMIN_PASSWORD"] = "AdminStrong#2026"
        os.environ["BMP_DISABLE_NEWS_SCHEDULER"] = "1"

        await close_db()
        reset_settings()
        auth_router.reset_login_rate_limits()
        await init_db()
        async with async_session()() as db:
            await seed_rbac_defaults(db)

        transport = httpx.ASGITransport(app=app)
        self.client = httpx.AsyncClient(transport=transport, base_url="http://testserver")

    async def asyncTearDown(self) -> None:
        await self.client.aclose()
        await close_db()
        os.environ.clear()
        os.environ.update(self._orig_env)
        reset_settings()
        auth_router.reset_login_rate_limits()
        wm_mod.clear_watermark_font_cache()
        self._tmp_dir.cleanup()

    async def test_e2e_single_and_volume_export_autofills_analysis_profile_assets_and_indexes(self) -> None:
        valid_exp = (date.today() + timedelta(days=400)).strftime("%Y-%m-%d")

        # 1) 创建企业档案与 ISO9001 证照（带证书编号/发证机构/有效期）
        r_prof = await self.client.post(
            "/api/company/profiles",
            json={
                "name": "天穹信息技术有限公司",
                "credit_code": "91110105MA01777666",
                "legal_rep_name": "刘志强",
                "legal_rep_id_no": "110105197704051122",
                "bank_name": "招商银行北京分行",
                "bank_account": "110900123456789",
            },
        )
        self.assertEqual(r_prof.status_code, 200, r_prof.text)
        prof_id = r_prof.json()["profile"]["id"]

        up_iso = await self.client.post(
            f"/api/company/profiles/{prof_id}/assets",
            files={"file": ("iso9001.png", _make_png_bytes(), "image/png")},
            data={
                "slot_key": "iso_9001",
                "title": "ISO9001质量管理体系认证",
                "cert_no": "CN-ISO9001-202688",
                "issued_by": "方圆标志认证集团",
                "expires_at": valid_exp,
            },
        )
        self.assertEqual(up_iso.status_code, 200, up_iso.text)

        # 2) 写入 Project + Analysis（含 project_info/buyer_info/contract/_key_points）+ Chapters
        async with async_session()() as db:
            from sqlalchemy import select

            user = (await db.execute(select(User).limit(1))).scalar_one()
            proj = Project(user_id=user.id, name="某省应急指挥信息系统采购项目", status="generating", config={})
            db.add(proj)
            await db.flush()

            analysis = Analysis(
                project_id=proj.id,
                dimensions={
                    "project_info": {
                        "project_name": "某省应急指挥信息系统采购项目",
                        "project_code": "YJZH-2026-066",
                        "lot_no": "第1标段",
                        "procurement_unit": "某省应急管理厅",
                        "agency": "某省政府采购中心",
                        "budget_amount": "320万元",
                        "bid_validity": "90日历天",
                    },
                    "buyer_info": {"unit_name": "某省应急管理厅"},
                    "contract": {
                        "warranty_period": "3年",
                        "delivery_period": "90日历天",
                        "delivery_location": "省应急管理厅指挥中心",
                    },
                    "_key_points": {
                        "commercial_contract": [
                            {"topic": "投标有效期", "value": "90日历天"},
                            {"topic": "交货期", "value": "90日历天"},
                        ]
                    },
                },
            )
            db.add(analysis)

            outline = Outline(
                project_id=proj.id,
                mode="aligned",
                tree={
                    "chapters": [
                        {
                            "id": "v1",
                            "title": "资格与商务文件",
                            "is_volume": True,
                            "children": [
                                {"id": "s1", "title": "资格审查索引表"},
                                {"id": "s2", "title": "附件1：投标函"},
                                {"id": "s3", "title": "附件2：企业资质清单"},
                            ],
                        }
                    ]
                },
            )
            db.add(outline)
            await db.flush()

            ch_content = "\n".join([
                "一、资格审查索引表",
                "| 序号 | 评审事项 | 我方响应情况 | 所在章节 | 页码 |",
                "| --- | --- | --- | --- | --- |",
                "| 1 | 投标函及有效期承诺 | 待填写 | 待填写 | 待填写 |",
                "| 2 | ISO9001质量管理体系资质 | 待填写 | 【待补：所在章节】 | 【待补：页码】 |",
                "",
                "二、附件1：投标函",
                "致：【待补：采购人】",
                "项目编号：待填写，代理机构：【待补：代理机构】，投标有效期：【待补：投标有效期】，交货期：待填写，质保期：待填写。",
                "投标人：【待补：投标人名称】，统一社会信用代码：【待补：统一社会信用代码】，法定代表人：【待补：法定代表人】（身份证号：【待补：法人身份证号】）。",
                "投标总报价：【待补：投标总价】。",
                "质量认证详情详见第【待补】页。",
                "日期：202X年XX月XX日",
                "",
                "三、附件2：企业资质清单",
                "| 序号 | 证书名称 | 证书编号 | 发证机构 | 有效期 |",
                "| --- | --- | --- | --- | --- |",
                "| 1 | ISO9001质量管理体系认证 | 待填写 | 待填写 | 待填写 |",
            ])
            ch = Chapter(
                project_id=proj.id,
                outline_id=outline.id,
                title="资格与商务文件",
                content=ch_content,
                mode="A",
                status="generated",
                word_count=len(ch_content),
                sort_order=0,
            )
            db.add(ch)
            await db.commit()
            project_id = str(proj.id)

        # 3) 校验单本导出 Word
        r_docx = await self.client.get(
            f"/api/generate/{project_id}/export/docx",
            params={"template": "通用标准标书"},
        )
        self.assertEqual(r_docx.status_code, 200, r_docx.text)
        doc_single = Document(io.BytesIO(r_docx.content))
        txt_single = _extract_all_docx_text(doc_single)

        self.assertIn("致：某省应急管理厅", txt_single)
        self.assertIn("项目编号：YJZH-2026-066", txt_single)
        self.assertIn("代理机构：某省政府采购中心", txt_single)
        self.assertIn("投标有效期：90日历天", txt_single)
        self.assertIn("交货期：90日历天", txt_single)
        self.assertIn("质保期：3年", txt_single)
        self.assertIn("天穹信息技术有限公司", txt_single)
        self.assertIn("91110105MA01777666", txt_single)
        self.assertIn("110105197704051122", txt_single)
        self.assertIn("CN-ISO9001-202688", txt_single)
        self.assertIn("方圆标志认证集团", txt_single)
        self.assertIn(valid_exp, txt_single)
        self.assertNotIn("202X年XX月XX日", txt_single)
        # 未知报价绝不用预算金额 320万元 胡编
        self.assertIn("【待补：投标总价】", txt_single)

        # 索引表零待填写且具备原生 PAGEREF
        idx_tbl = doc_single.tables[0]
        self.assertEqual(idx_tbl.cell(1, 2).text.strip(), "完全响应")
        self.assertIn("附件1：投标函", idx_tbl.cell(1, 3).text)
        self.assertIn("附件2：企业资质清单", idx_tbl.cell(2, 3).text)
        self.assertEqual(len(_extract_cell_pageref_fields(idx_tbl.cell(1, 4))), 1)
        self.assertEqual(len(_extract_cell_pageref_fields(idx_tbl.cell(2, 4))), 1)

        # 正文行内“详见第【待补】页”已转为真实章节 + PAGEREF
        ref_para = next(p for p in doc_single.paragraphs if "质量认证详情" in p.text)
        self.assertIn("附件2：企业资质清单", ref_para.text)
        self.assertEqual(len(_extract_para_pageref_fields(ref_para)), 1)

        # 4) 校验分册导出同样自动注入 Analysis 上下文并消解全部已知占位
        r_vol = await self.client.post(
            f"/api/format/export-volumes/{project_id}",
            json={"template": "通用标准标书", "include_pdf": False},
        )
        self.assertEqual(r_vol.status_code, 200, r_vol.text)
        vol_doc = Document(r_vol.json()["volumes"][0]["docx_path"])
        vol_txt = _extract_all_docx_text(vol_doc)
        self.assertIn("致：某省应急管理厅", vol_txt)
        self.assertIn("项目编号：YJZH-2026-066", vol_txt)
        self.assertIn("CN-ISO9001-202688", vol_txt)
        self.assertIn("【待补：投标总价】", vol_txt)
        self.assertNotIn("待填写", vol_txt)


if __name__ == "__main__":
    unittest.main()
