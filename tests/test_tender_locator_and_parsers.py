from __future__ import annotations

from pathlib import Path
import tempfile
import unittest
from unittest import mock

from core.doc_engine.parsers.base import EXT_MAP, get_parser
from core.doc_engine.parsers.docx_parser import DocxParser
from core.doc_engine.parsers import legacy_doc
from core.doc_engine.parsers.pdf_parser import (
    DOC_ANCHOR_RE,
    PAGE_ANCHOR_RE,
    PdfParser,
    build_line_page_index,
    get_page_for_line,
    strip_page_anchors,
)
from core.doc_engine.parsers.txt_parser import TxtParser
from core.doc_engine.section_detector import SectionDetector
from core.doc_engine.tender_locator import (
    build_multi_doc_line_index,
    extract_scoped_context,
    format_multi_doc_tender_text,
    parse_multi_doc_corpus,
    parse_user_scope_directives,
    render_page_annotated_text,
)
from core.exceptions import UnsupportedFormatError
from core.rag_engine.retriever import HybridRetriever
from core.rag_engine.vector_store import VectorStore


def _build_pdf_with_table_blank_and_toc(path: Path) -> None:
    """用 PyMuPDF 生成含表格页、空白页、单格伪表框页与内置 TOC 书签的真实 PDF。"""
    import pymupdf

    doc = pymupdf.open()

    # 第 1 页：正文 + 3x3 真实表格
    p1 = doc.new_page(width=595, height=842)
    p1.insert_text((50, 60), "Chapter 1 Tender Overview", fontsize=14)
    p1.insert_text((50, 90), "Project budget is 5000000 RMB.", fontsize=11)

    x_cols = [50, 200, 350, 500]
    y_rows = [120, 155, 190, 225]
    shape = p1.new_shape()
    for y in y_rows:
        shape.draw_line((x_cols[0], y), (x_cols[-1], y))
    for x in x_cols:
        shape.draw_line((x, y_rows[0]), (x, y_rows[-1]))
    shape.finish(color=(0, 0, 0), width=1)
    shape.commit()

    table_data = [
        ["Item", "Score", "Rule"],
        ["Technical", "50", "Architecture and SLA"],
        ["Price", "30", "Lowest price method"],
    ]
    for r_idx, row in enumerate(table_data):
        for c_idx, val in enumerate(row):
            p1.insert_text((x_cols[c_idx] + 8, y_rows[r_idx] + 22), val, fontsize=10)

    # 第 2 页：纯空白页（验证不漏 [[P:2]]）
    doc.new_page(width=595, height=842)

    # 第 3 页：纯单格外框伪表（1x1 边框包裹正文，应过滤伪表但保留正文）
    p3 = doc.new_page(width=595, height=842)
    box = pymupdf.Rect(50, 60, 540, 200)
    s3 = p3.new_shape()
    s3.draw_rect(box)
    s3.finish(color=(0, 0, 0), width=1)
    s3.commit()
    p3.insert_text((70, 110), "Chapter 2 Technical Requirements", fontsize=14)
    p3.insert_text((70, 140), "System availability must exceed 99.99 percent.", fontsize=11)

    doc.set_toc([
        [1, "第一章 招标概况", 1],
        [2, "1.1 评分标准", 1],
        [1, "第二章 技术规范", 3],
    ])
    doc.save(str(path))
    doc.close()


class BaseParserRegistryTest(unittest.TestCase):
    def test_binary_office_formats_removed_from_ext_map(self) -> None:
        self.assertNotIn(".xlsx", EXT_MAP)
        self.assertNotIn(".pptx", EXT_MAP)
        with self.assertRaises(UnsupportedFormatError):
            get_parser(".xlsx")
        with self.assertRaises(UnsupportedFormatError):
            get_parser(".pptx")
        # 常规格式保持兼容
        for ext in (".pdf", ".docx", ".doc", ".wps", ".txt", ".md", ".html", ".rtf"):
            self.assertIn(ext, EXT_MAP)
            self.assertIsNotNone(get_parser(ext))


class PdfParserAndAnchorsTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp_path = Path(self._tmp.name)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_pdf_parser_preserves_tables_with_text_blank_pages_and_toc(self) -> None:
        pdf_path = self.tmp_path / "tender_sample.pdf"
        _build_pdf_with_table_blank_and_toc(pdf_path)

        parsed = PdfParser().parse(str(pdf_path))
        # 逐页锚点完整（包括空白第 2 页）
        self.assertIn("[[P:1]]", parsed.text)
        self.assertIn("[[P:2]]", parsed.text)
        self.assertIn("[[P:3]]", parsed.text)
        self.assertEqual(parsed.metadata["page_count"], 3)
        self.assertEqual(parsed.metadata["table_count"], len(parsed.tables))
        self.assertEqual(len(parsed.tables), 1)

        # 第 1 页同时保留正文与 Markdown 管道表，修复 if not page_text 静默丢表 Bug
        self.assertIn("Chapter 1 Tender Overview", parsed.text)
        self.assertIn("| Item | Score | Rule |", parsed.text)
        self.assertIn("| Technical | 50 | Architecture and SLA |", parsed.text)
        self.assertIn("System availability must exceed 99.99 percent.", parsed.text)

        # 下游 parse_document_blocks 能准确识别 PDF 中的 Markdown 表格块
        from services.interpret.skills.key_points_skill import parse_document_blocks

        blocks = parse_document_blocks(parsed.text)
        self.assertTrue(any(b.kind == "table" and "Technical" in b.text for b in blocks))

        # 内置书签 TOC 正确提取
        toc = parsed.metadata.get("toc")
        self.assertEqual(
            toc,
            [
                {"level": 1, "title": "第一章 招标概况", "page": 1},
                {"level": 2, "title": "1.1 评分标准", "page": 1},
                {"level": 1, "title": "第二章 技术规范", "page": 3},
            ],
        )

    def test_build_line_page_index_resets_at_doc_boundary_and_strip_anchors(self) -> None:
        multi_text = (
            "[[DOC:d1|主招标文件.pdf]]\n"
            "[[P:80]]\n"
            "主文件末页内容\n"
            "[[DOC:d2|补充说明.docx]]\n"
            "无页码文档第一行\n"
            "无页码文档第二行\n"
            "[[DOC:d3|附件2.pdf]]\n"
            "[[P:1]]\n"
            "附件首页内容"
        )
        idx = build_line_page_index(multi_text)
        self.assertIsNone(get_page_for_line(1, idx))
        self.assertEqual(get_page_for_line(2, idx), 80)
        self.assertEqual(get_page_for_line(3, idx), 80)
        # 遇到 [[DOC:d2|...]] 后必须重置 current_page=0，绝不串页成 80
        self.assertIsNone(get_page_for_line(4, idx))
        self.assertIsNone(get_page_for_line(5, idx))
        self.assertIsNone(get_page_for_line(6, idx))
        self.assertIsNone(get_page_for_line(7, idx))
        self.assertEqual(get_page_for_line(8, idx), 1)
        self.assertEqual(get_page_for_line(9, idx), 1)

        stripped = strip_page_anchors(multi_text)
        self.assertNotIn("[[P:", stripped)
        self.assertNotIn("[[DOC:", stripped)
        self.assertIn("主文件末页内容", stripped)
        self.assertIn("无页码文档第一行", stripped)
        self.assertIn("附件首页内容", stripped)
        self.assertIsNotNone(DOC_ANCHOR_RE.match("[[DOC:d1|主招标文件.pdf]]"))
        self.assertIsNotNone(PAGE_ANCHOR_RE.match("[[P:80]]"))


class DocxLegacyAndTxtParserTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp_path = Path(self._tmp.name)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_docx_sdt_outline_lvl_merged_cells_and_page_breaks(self) -> None:
        from docx import Document
        from docx.oxml import OxmlElement, parse_xml
        from docx.oxml.ns import nsdecls, qn

        doc = Document()

        # 1) Heading 1
        doc.add_heading("第一章 招标公告", level=1)

        # 2) 自定义无 Heading 名称的段落，直接带 <w:outlineLvl w:val="1"/>（应映射为 ##）
        p_outline = doc.add_paragraph("一、项目基本情况")
        ppr = p_outline._p.get_or_add_pPr()
        ol = OxmlElement("w:outlineLvl")
        ol.set(qn("w:val"), "1")
        ppr.append(ol)

        # 3) 横向合并单元格表格（验证 cell._tc 去重，不重复 3 遍）
        tbl = doc.add_table(rows=2, cols=3)
        merged_cell = tbl.cell(0, 0).merge(tbl.cell(0, 2))
        merged_cell.text = "综合评分表"
        tbl.cell(1, 0).text = "技术分"
        tbl.cell(1, 1).text = "50分"
        tbl.cell(1, 2).text = "详评"

        # 4) 显式分页符 <w:br w:type="page"/>
        doc.add_page_break()

        # 5) <w:sdt><w:sdtContent> 内容控件包含段落与表格
        sdt_xml = (
            f"<w:sdt {nsdecls('w')}>"
            "  <w:sdtContent>"
            "    <w:p><w:r><w:t>第二章 采购需求</w:t></w:r></w:p>"
            "    <w:tbl>"
            "      <w:tr>"
            "        <w:tc><w:p><w:r><w:t>参数项</w:t></w:r></w:p></w:tc>"
            "        <w:tc><w:p><w:r><w:t>指标值</w:t></w:r></w:p></w:tc>"
            "      </w:tr>"
            "      <w:tr>"
            "        <w:tc><w:p><w:r><w:t>并发数</w:t></w:r></w:p></w:tc>"
            "        <w:tc><w:p><w:r><w:t>10000</w:t></w:r></w:p></w:tc>"
            "      </w:tr>"
            "    </w:tbl>"
            "  </w:sdtContent>"
            "</w:sdt>"
        )
        doc.element.body.sectPr.addprevious(parse_xml(sdt_xml))

        # 6) 渲染分页符 <w:lastRenderedPageBreak/>
        p_lrpb = doc.add_paragraph()
        r_lrpb = p_lrpb.add_run()
        r_lrpb._r.append(OxmlElement("w:lastRenderedPageBreak"))
        p_lrpb.add_run("第三页售后保障内容。")

        docx_path = self.tmp_path / "complex.docx"
        doc.save(docx_path)

        parsed = DocxParser().parse(str(docx_path))
        self.assertEqual(parsed.metadata["page_count"], 3)
        self.assertFalse(parsed.metadata["page_estimated"])
        self.assertEqual(parsed.metadata["table_count"], 2)

        self.assertIn("[[P:1]]", parsed.text)
        self.assertIn("[[P:2]]", parsed.text)
        self.assertIn("[[P:3]]", parsed.text)
        self.assertIn("# 第一章 招标公告", parsed.text)
        self.assertIn("## 一、项目基本情况", parsed.text)
        self.assertIn("# 第二章 采购需求", parsed.text)
        self.assertIn("| 参数项 | 指标值 |", parsed.text)
        self.assertIn("| 并发数 | 10000 |", parsed.text)
        self.assertIn("第三页售后保障内容。", parsed.text)

        # 横向合并表头不重复拼接
        self.assertIn("| 综合评分表 |  |  |", parsed.text)
        self.assertNotIn("综合评分表 | 综合评分表", parsed.text)

        # 验证页码落点准确
        corpus = parse_multi_doc_corpus(parsed.text, default_file_name="complex.docx")
        self.assertEqual(corpus[0]["page_count"], 3)
        self.assertIn("第一章 招标公告", corpus[0]["pages"][1])
        self.assertIn("第二章 采购需求", corpus[0]["pages"][2])
        self.assertIn("第三页售后保障内容", corpus[0]["pages"][3])

    def test_docx_estimated_pagination_for_long_doc_without_breaks(self) -> None:
        from docx import Document

        doc = Document()
        for i in range(1, 31):
            doc.add_paragraph(f"第{i}条技术要求：" + "系统需要支持高可用集群部署并满足国产化信创要求。" * 4)

        docx_path = self.tmp_path / "long_no_break.docx"
        doc.save(docx_path)

        parsed = DocxParser().parse(str(docx_path))
        self.assertTrue(parsed.metadata["page_estimated"])
        self.assertGreaterEqual(parsed.metadata["page_count"], 2)
        self.assertIn("[[P:1]]", parsed.text)
        self.assertIn("[[P:2]]", parsed.text)

    def test_legacy_rtf_wordml_and_msdoc_preserve_page_breaks(self) -> None:
        # 1) RTF \page 分页
        rtf_content = (
            r"{\rtf1\ansi\ansicpg936\deff0"
            r"Page One Content\par\page "
            r"Page Two Content\par}"
        )
        rtf_path = self.tmp_path / "paged.doc"
        rtf_path.write_bytes(rtf_content.encode("ascii"))
        with (
            mock.patch.object(legacy_doc, "convert_to_docx", return_value=(None, "", ["disabled"])),
            mock.patch.object(legacy_doc, "_try_macos_textutil_parse", return_value=(None, "disabled")),
        ):
            parsed_rtf = DocxParser().parse(str(rtf_path))
        self.assertEqual(parsed_rtf.metadata["page_count"], 2)
        self.assertFalse(parsed_rtf.metadata["page_estimated"])
        self.assertIn("[[P:1]]", parsed_rtf.text)
        self.assertIn("[[P:2]]", parsed_rtf.text)

        # 2) MS-DOC 原始文本流 \x0c 分页符保留
        raw_msdoc = "第一页首段\r\x0c第二页首段\r"
        parts, _tables = legacy_doc._format_msdoc_raw_text(raw_msdoc)
        self.assertIn("\x0c", parts)
        paged_txt, pcnt, pest = legacy_doc.format_paged_blocks(parts)
        self.assertEqual(pcnt, 2)
        self.assertFalse(pest)
        self.assertIn("[[P:1]]\n第一页首段", paged_txt)
        self.assertIn("[[P:2]]\n第二页首段", paged_txt)

        # 3) WordML <w:br w:type="page"/> 分页与 <w:outlineLvl>
        wordml = """<?xml version="1.0" encoding="UTF-8"?>
<w:wordDocument xmlns:w="http://schemas.microsoft.com/office/word/2003/wordml">
  <w:body>
    <w:p>
      <w:pPr><w:outlineLvl w:val="0"/></w:pPr>
      <w:r><w:t>第一章 总则</w:t></w:r>
    </w:p>
    <w:p><w:r><w:br w:type="page"/><w:t>第二页细则内容</w:t></w:r></w:p>
  </w:body>
</w:wordDocument>"""
        xml_doc = self.tmp_path / "paged_wordml.doc"
        xml_doc.write_text(wordml, encoding="utf-8")
        parsed_wml = DocxParser().parse(str(xml_doc))
        self.assertEqual(parsed_wml.metadata["page_count"], 2)
        self.assertFalse(parsed_wml.metadata["page_estimated"])
        self.assertIn("# 第一章 总则", parsed_wml.text)
        self.assertIn("[[P:2]]\n第二页细则内容", parsed_wml.text)

    def test_docx_section_break_advances_page(self) -> None:
        from docx import Document
        from docx.enum.section import WD_SECTION

        doc = Document()
        doc.add_paragraph("第一分节正文内容。")
        doc.add_section(WD_SECTION.NEW_PAGE)
        doc.add_paragraph("第二分节新页正文。")
        p = self.tmp_path / "sect_break.docx"
        doc.save(p)
        parsed = DocxParser().parse(str(p))
        self.assertEqual(parsed.metadata["page_count"], 2)
        self.assertFalse(parsed.metadata["page_estimated"])
        self.assertIn("[[P:1]]\n第一分节正文内容。", parsed.text)
        self.assertIn("[[P:2]]\n第二分节新页正文。", parsed.text)

    def test_txt_parser_explicit_and_estimated_pagination(self) -> None:
        explicit_txt = self.tmp_path / "explicit.txt"
        explicit_txt.write_text("第一页内容\x0c第二页内容\n\\page\n第三页内容", encoding="utf-8")
        parsed_exp = TxtParser().parse(str(explicit_txt))
        self.assertEqual(parsed_exp.metadata["page_count"], 3)
        self.assertFalse(parsed_exp.metadata["page_estimated"])
        self.assertIn("[[P:1]]", parsed_exp.text)
        self.assertIn("[[P:2]]", parsed_exp.text)
        self.assertIn("[[P:3]]", parsed_exp.text)

        long_lines = [f"第{i}行说明：" + "本条款明确交付物清单与验收标准规范。" * 4 for i in range(1, 35)]
        long_lines.extend([
            "| 参数 | 指标 |",
            "| --- | --- |",
            "| CPU | 64核 |",
            "| 内存 | 256GB |",
        ])
        long_txt = self.tmp_path / "long.txt"
        long_txt.write_text("\n".join(long_lines), encoding="utf-8")
        parsed_long = TxtParser().parse(str(long_txt))
        self.assertTrue(parsed_long.metadata["page_estimated"])
        self.assertGreaterEqual(parsed_long.metadata["page_count"], 2)
        # Markdown 表格未被页码锚点拆散
        self.assertIn("| 参数 | 指标 |\n| --- | --- |\n| CPU | 64核 |\n| 内存 | 256GB |", parsed_long.text)


class SectionDetectorTest(unittest.TestCase):
    def test_no_dedup_loss_accurate_levels_noise_filtering_and_page_ranges(self) -> None:
        corpus = (
            "[[DOC:d1|主招标文件.pdf]]\n"
            "[[P:1]]\n"
            "目录\n"
            "第一章 招标公告 .................... 2\n"
            "第二章 技术要求 ············ 4\n"
            "[[P:2]]\n"
            "第一章 招标公告\n"
            "一、项目概况\n"
            "本项目预算为 1.5 万元，需在第3分钟内响应。\n"
            "第一章规定了投标人的全部资格要求。\n"
            "1.1 项目背景\n"
            "1.1.1 建设目标\n"
            "1.1.1.1 核心性能指标\n"
            "[[P:3]]\n"
            "（一）投标人资格要求\n"
            "[[P:4]]\n"
            "第二章 采购需求\n"
            "一、功能需求\n"
            "1.1 系统架构\n"
            "[[P:5]]\n"
            "附件1 投标函格式\n"
            "格式1 开标一览表\n"
            "附表一 技术偏离表\n"
            "[[DOC:d2|补充技术规范.docx]]\n"
            "[[P:1]]\n"
            "# 第一部分 硬件清单\n"
            "## 二、服务器指标\n"
            "### 2.1.1 主板规范\n"
            "#### 2.1.1.1 接口速率\n"
        )
        sections = SectionDetector().detect(corpus)
        titles = [s["title"] for s in sections]

        # 确认不因同编号（一、 / 1.1）去重吞章节
        self.assertIn("一、项目概况", titles)
        self.assertIn("一、功能需求", titles)
        self.assertIn("1.1 项目背景", titles)
        self.assertIn("1.1 系统架构", titles)
        self.assertIn("（一）投标人资格要求", titles)
        self.assertIn("附件1 投标函格式", titles)
        self.assertIn("格式1 开标一览表", titles)
        self.assertIn("附表一 技术偏离表", titles)

        # 噪音行（目录点线、正文长句、1.5 万元、第3分钟）全部被过滤
        self.assertFalse(any("...." in t or "····" in t for t in titles))
        self.assertFalse(any("第一章规定了" in t for t in titles))
        self.assertFalse(any("1.5" in t or "第3分钟" in t for t in titles))

        # 唯一 ID
        ids = [s["id"] for s in sections]
        self.assertEqual(len(ids), len(set(ids)))

        by_title = {s["title"]: s for s in sections}
        # 层级校验
        self.assertEqual(by_title["第一章 招标公告"]["level"], 1)
        self.assertEqual(by_title["一、项目概况"]["level"], 2)
        self.assertEqual(by_title["1.1 项目背景"]["level"], 2)
        self.assertEqual(by_title["1.1.1 建设目标"]["level"], 3)
        self.assertEqual(by_title["1.1.1.1 核心性能指标"]["level"], 4)
        self.assertEqual(by_title["（一）投标人资格要求"]["level"], 2)
        self.assertEqual(by_title["第一部分 硬件清单"]["level"], 1)
        self.assertEqual(by_title["二、服务器指标"]["level"], 2)
        self.assertEqual(by_title["2.1.1 主板规范"]["level"], 3)
        self.assertEqual(by_title["2.1.1.1 接口速率"]["level"], 4)

        # 多文件与起止页码校验
        ch1 = by_title["第一章 招标公告"]
        self.assertEqual(ch1["doc_id"], "d1")
        self.assertEqual(ch1["file_name"], "主招标文件.pdf")
        self.assertEqual(ch1["page_start"], 2)
        self.assertEqual(ch1["page_end"], 3)

        ch2 = by_title["第二章 采购需求"]
        self.assertEqual(ch2["page_start"], 4)
        self.assertEqual(ch2["page_end"], 5)

        doc2_part1 = by_title["第一部分 硬件清单"]
        self.assertEqual(doc2_part1["doc_id"], "d2")
        self.assertEqual(doc2_part1["file_name"], "补充技术规范.docx")
        self.assertEqual(doc2_part1["page_start"], 1)
        self.assertEqual(doc2_part1["page_end"], 1)

    def test_section_detector_merges_pdf_toc_bookmarks(self) -> None:
        text = "[[P:1]]\n封面内容\n[[P:2]]\n评标办法\n评分说明正文\n[[P:5]]\n合同草案\n违约条款正文"
        toc = [
            {"level": 1, "title": "评标办法", "page": 2},
            {"level": 1, "title": "合同草案", "page": 5},
        ]
        sections = SectionDetector().detect(text, toc=toc, default_doc_id="pdf1", default_file_name="标书.pdf")
        self.assertEqual(len(sections), 2)
        self.assertEqual(sections[0]["title"], "评标办法")
        self.assertEqual(sections[0]["page_start"], 2)
        self.assertEqual(sections[0]["page_end"], 2)
        self.assertEqual(sections[1]["title"], "合同草案")
        self.assertEqual(sections[1]["page_start"], 5)
        self.assertEqual(sections[1]["page_end"], 5)


class TenderLocatorTest(unittest.TestCase):
    def _sample_multi_doc_corpus(self) -> tuple[str, list[dict]]:
        doc1_pages = []
        for p in range(1, 51):
            if p == 1:
                doc1_pages.append("[[P:1]]\n第一章 招标公告\n项目名称：智慧政务云平台")
            elif p == 15:
                doc1_pages.append("[[P:15]]\n第三章 评标办法\n3.1 综合评分法")
            elif p == 30:
                doc1_pages.append("[[P:30]]\n第四章 采购需求\n4.1 总体架构要求\n4.1.1 云平台底座")
            elif p == 35:
                doc1_pages.append("[[P:35]]\n4.2 安全合规要求\n等保三级要求")
            elif p == 45:
                doc1_pages.append("[[P:45]]\n4.3 运维与售后服务\n7x24小时响应")
            elif p == 46:
                doc1_pages.append("[[P:46]]\n第五章 合同条款\n付款方式")
            else:
                doc1_pages.append(f"[[P:{p}]]\n主文件第{p}页正文内容")

        doc2_pages = [
            f"[[P:{p}]]\n"
            + (f"## {p}.1 技术附件第{p}页模块\n附件第{p}页具体参数" if p in (5, 6, 7, 8) else f"附件第{p}页说明")
            for p in range(1, 13)
        ]

        docs = [
            {"doc_id": "doc_main", "original_name": "招标文件.pdf", "parsed_content": "\n\n".join(doc1_pages)},
            {"id": "doc_att2", "file_name": "附件2_技术需求书.docx", "text": "\n\n".join(doc2_pages)},
        ]
        corpus = format_multi_doc_tender_text(docs)
        return corpus, docs

    def test_format_parse_line_index_and_render(self) -> None:
        corpus, _ = self._sample_multi_doc_corpus()
        parsed_docs = parse_multi_doc_corpus(corpus)
        self.assertEqual(len(parsed_docs), 2)
        self.assertEqual(parsed_docs[0]["doc_id"], "doc_main")
        self.assertEqual(parsed_docs[0]["file_name"], "招标文件.pdf")
        self.assertEqual(parsed_docs[0]["page_count"], 50)
        self.assertEqual(parsed_docs[1]["doc_id"], "doc_att2")
        self.assertEqual(parsed_docs[1]["file_name"], "附件2_技术需求书.docx")
        self.assertEqual(parsed_docs[1]["page_count"], 12)
        self.assertIn("第四章 采购需求", parsed_docs[0]["pages"][30])
        self.assertNotIn("[[P:", parsed_docs[0]["clean_text"])

        # 无页码文档跟在 50 页 PDF 后面，绝不串页
        mixed = format_multi_doc_tender_text([
            {"doc_id": "a", "file_name": "A.pdf", "text": "[[P:50]]\n末页"},
            {"doc_id": "b", "file_name": "B.txt", "text": "纯文本无锚点"},
        ])
        parsed_mixed = parse_multi_doc_corpus(mixed)
        self.assertEqual(parsed_mixed[0]["page_count"], 50)
        self.assertEqual(parsed_mixed[1]["page_count"], 0)
        self.assertEqual(parsed_mixed[1]["pages"], {})

        line_idx = build_multi_doc_line_index(mixed)
        last_line = max(line_idx.keys())
        self.assertEqual(line_idx[last_line]["doc_id"], "b")
        self.assertEqual(line_idx[last_line]["file_name"], "B.txt")
        self.assertIsNone(line_idx[last_line]["page"])

        rendered = render_page_annotated_text("[[DOC:a|A.pdf]]\n[[P:3]]\n正文")
        self.assertEqual(rendered, "=== 文件：A.pdf ===\n[第 3 页]\n正文")
        rendered_no_hdr = render_page_annotated_text("[[DOC:a|A.pdf]]\n[[P:3]]\n正文", include_doc_header=False)
        self.assertEqual(rendered_no_hdr, "[第 3 页]\n正文")

    def test_parse_directives_various_formats(self) -> None:
        corpus, _ = self._sample_multi_doc_corpus()
        avail = [
            {"doc_id": "doc_main", "file_name": "招标文件.pdf", "page_count": 50},
            {"doc_id": "doc_att2", "file_name": "附件2_技术需求书.docx", "page_count": 12},
        ]
        sections = SectionDetector().detect(corpus)

        # 1) 书名号 + 页码范围 + 标题作大纲意图
        d1 = parse_user_scope_directives("请把《招标文件.pdf》第30页到第45页的标题作为大纲", avail, sections)
        self.assertEqual(len(d1), 1)
        self.assertEqual(d1[0]["file_name"], "招标文件.pdf")
        self.assertEqual((d1[0]["page_start"], d1[0]["page_end"]), (30, 45))
        self.assertTrue(d1[0]["use_headings_as_outline"])

        # 2) 序号文件 + P记法
        d2 = parse_user_scope_directives("参考第二个文件 P5-P8 撰写本章", avail, sections)
        self.assertEqual(len(d2), 1)
        self.assertEqual(d2[0]["file_name"], "附件2_技术需求书.docx")
        self.assertEqual((d2[0]["page_start"], d2[0]["page_end"]), (5, 8))
        self.assertFalse(d2[0]["use_headings_as_outline"])

        # 3) 中文数字页码 + 附件序号
        d3 = parse_user_scope_directives("按附件2第五页到第八页提取标题做大纲", avail, sections)
        self.assertEqual(len(d3), 1)
        self.assertEqual(d3[0]["file_name"], "附件2_技术需求书.docx")
        self.assertEqual((d3[0]["page_start"], d3[0]["page_end"]), (5, 8))
        self.assertTrue(d3[0]["use_headings_as_outline"])

        # 4) 主招标文件单页
        d4 = parse_user_scope_directives("查看主招标文件第15页评分说明", avail, sections)
        self.assertEqual(len(d4), 1)
        self.assertEqual(d4[0]["file_name"], "招标文件.pdf")
        self.assertEqual((d4[0]["page_start"], d4[0]["page_end"]), (15, 15))

        # 5) 章节范围（第三章到第五章）与单章（第四章 采购需求）
        d5 = parse_user_scope_directives("根据第三章到第五章整理目录", avail, sections)
        self.assertEqual(len(d5), 1)
        self.assertEqual(d5[0]["scope_type"], "section")
        self.assertEqual(d5[0]["page_start"], 15)
        self.assertEqual(d5[0]["page_end"], 50)

        d6 = parse_user_scope_directives("按第四章 采购需求的标题生成大纲", avail, sections)
        self.assertEqual(len(d6), 1)
        self.assertEqual(d6[0]["page_start"], 30)
        self.assertEqual(d6[0]["page_end"], 45)
        self.assertTrue(d6[0]["use_headings_as_outline"])

        # 6) 多文件多范围同句对比
        d7 = parse_user_scope_directives("请对比《招标文件.pdf》30~35页和《附件2_技术需求书》p5~8", avail, sections)
        self.assertEqual(len(d7), 2)
        self.assertEqual((d7[0]["file_name"], d7[0]["page_start"], d7[0]["page_end"]), ("招标文件.pdf", 30, 35))
        self.assertEqual((d7[1]["file_name"], d7[1]["page_start"], d7[1]["page_end"]), ("附件2_技术需求书.docx", 5, 8))

        # 7) "作为目录" 意图与并列双章节解析
        d8 = parse_user_scope_directives("把《招标文件.pdf》第30-45页作为目录", avail, sections)
        self.assertEqual(len(d8), 1)
        self.assertTrue(d8[0]["use_headings_as_outline"])
        d9 = parse_user_scope_directives("请参考第三章和第五章编写方案", avail, sections)
        self.assertEqual(len(d9), 2)
        self.assertEqual(d9[0]["page_start"], 15)
        self.assertEqual(d9[1]["page_start"], 46)

        # 8) 普通无范围指令
        self.assertEqual(parse_user_scope_directives("请润色本章语言，补充具体量化指标", avail, sections), [])

    def test_extract_scoped_context_matched_and_unmatched_hints(self) -> None:
        corpus, _ = self._sample_multi_doc_corpus()

        # 1) 精准命中页码范围 + 提取标题 + 大纲意图
        res = extract_scoped_context(corpus, "请把《招标文件.pdf》第30-45页的标题就是大纲")
        self.assertTrue(res["has_scope"])
        self.assertTrue(res["use_headings_as_outline"])
        self.assertTrue(res["matched"])
        self.assertEqual(res["summary_label"], "《招标文件.pdf》第 30–45 页")
        self.assertIn("=== 文件：招标文件.pdf ===", res["scoped_text"])
        self.assertIn("[第 30 页]", res["scoped_text"])
        self.assertIn("[第 45 页]", res["scoped_text"])
        self.assertNotIn("[第 29 页]", res["scoped_text"])
        self.assertNotIn("[第 46 页]", res["scoped_text"])
        self.assertEqual(res["unmatched_hint"], "")

        heading_titles = [h["title"] for h in res["extracted_headings"]]
        self.assertIn("第四章 采购需求", heading_titles)
        self.assertIn("4.1 总体架构要求", heading_titles)
        self.assertIn("4.1.1 云平台底座", heading_titles)
        self.assertIn("4.2 安全合规要求", heading_titles)
        self.assertIn("4.3 运维与售后服务", heading_titles)
        h_ch4 = next(h for h in res["extracted_headings"] if h["title"] == "第四章 采购需求")
        self.assertEqual(h_ch4["file_name"], "招标文件.pdf")
        self.assertEqual(h_ch4["page"], 30)

        # 2) 页码超限给出清晰提示（含可用文件名与页数）
        res_oob = extract_scoped_context(corpus, "查看《附件2_技术需求书.docx》第20-30页")
        self.assertTrue(res_oob["has_scope"])
        self.assertFalse(res_oob["matched"])
        self.assertIn("共 12 页", res_oob["unmatched_hint"])
        self.assertIn("招标文件.pdf", res_oob["unmatched_hint"])
        self.assertIn("共 50 页", res_oob["unmatched_hint"])

        # 3) 文件名不存在给出清晰提示
        res_missing = extract_scoped_context(corpus, "按《预算清单.pdf》第1-5页写作")
        self.assertTrue(res_missing["has_scope"])
        self.assertFalse(res_missing["matched"])
        self.assertIn("未找到文件", res_missing["unmatched_hint"])
        self.assertIn("附件2_技术需求书.docx", res_missing["unmatched_hint"])

        # 4) 自动章节检测 + 章节提取（无需预先传 sections）
        res_sec = extract_scoped_context(corpus, "按第四章 采购需求的标题作为目录")
        self.assertTrue(res_sec["has_scope"])
        self.assertTrue(res_sec["matched"])
        self.assertTrue(res_sec["use_headings_as_outline"])
        self.assertIn("4.1 总体架构要求", res_sec["scoped_text"])
        self.assertNotIn("第五章 合同条款", res_sec["scoped_text"])

        # 5) max_chars 截断保护
        res_trunc = extract_scoped_context(corpus, "查看《招标文件.pdf》第1-50页", max_chars=260)
        self.assertTrue(res_trunc["matched"])
        self.assertLessEqual(len(res_trunc["scoped_text"]), 260)
        self.assertIn("已截断", res_trunc["scoped_text"])

    def test_pageless_doc_quoted_section_instruction_from_frontend(self) -> None:
        pageless_text = "\n".join([
            "第一章 招标公告",
            "项目名称：智慧园区综合管理平台",
            "第二章 投标人须知",
            "2.1 投标人资格条件与递交要求",
            "第三章 评标办法",
            "3.1 综合评分法与分值构成",
            "第四章 采购需求",
            "4.1 总体架构与核心功能",
            "4.1.1 物联网感知接入平台",
            "4.2 性能指标与安全合规",
            "第五章 合同条款",
            "5.1 付款进度与违约责任",
        ])
        corpus = format_multi_doc_tender_text([
            {"doc_id": "doc_txt", "file_name": "招标文件.txt", "text": pageless_text},
        ])

        # 前端 buildScopeInstruction 在无页码时生成的原样指令
        instruction = "请按《招标文件.txt》「第四章 采购需求」的章节标题作为大纲"
        res = extract_scoped_context(corpus, instruction)
        self.assertTrue(res["has_scope"])
        self.assertTrue(res["matched"])
        self.assertTrue(res["use_headings_as_outline"])
        self.assertEqual(res["unmatched_hint"], "")
        self.assertEqual(len(res["directives"]), 1)
        self.assertEqual(res["directives"][0]["scope_type"], "section")
        self.assertEqual(res["directives"][0]["file_name"], "招标文件.txt")
        self.assertEqual(res["directives"][0]["section_start"], "第四章 采购需求")
        self.assertEqual(res["directives"][0]["section_titles"], ["第四章 采购需求"])

        self.assertIn("第四章 采购需求", res["scoped_text"])
        self.assertIn("4.1 总体架构与核心功能", res["scoped_text"])
        self.assertIn("4.1.1 物联网感知接入平台", res["scoped_text"])
        self.assertIn("4.2 性能指标与安全合规", res["scoped_text"])
        self.assertNotIn("第一章 招标公告", res["scoped_text"])
        self.assertNotIn("第二章 投标人须知", res["scoped_text"])
        self.assertNotIn("第三章 评标办法", res["scoped_text"])
        self.assertNotIn("第五章 合同条款", res["scoped_text"])

        heading_titles = [h["title"] for h in res["extracted_headings"]]
        self.assertEqual(
            heading_titles,
            ["第四章 采购需求", "4.1 总体架构与核心功能", "4.1.1 物联网感知接入平台", "4.2 性能指标与安全合规"],
        )

        # 兼容 『...』 / 《...》 引号包裹且 title_hint 不带闭合引号脏字符
        res_double_quote = extract_scoped_context(corpus, "参考《招标文件.txt》『第三章 评标办法』")
        self.assertTrue(res_double_quote["matched"])
        self.assertEqual(res_double_quote["unmatched_hint"], "")
        self.assertEqual(res_double_quote["directives"][0]["section_start"], "第三章 评标办法")
        self.assertIn("3.1 综合评分法与分值构成", res_double_quote["scoped_text"])
        self.assertNotIn("第四章 采购需求", res_double_quote["scoped_text"])

        res_book_quote = extract_scoped_context(corpus, "参考《招标文件.txt》《第四章 采购需求》")
        self.assertTrue(res_book_quote["matched"])
        self.assertEqual(res_book_quote["unmatched_hint"], "")
        self.assertEqual(res_book_quote["directives"][0]["section_start"], "第四章 采购需求")

        # 章节范围被直角引号包裹也正常解析
        res_range = extract_scoped_context(corpus, "请按《招标文件.txt》「第三章至第四章」的章节标题作为大纲")
        self.assertTrue(res_range["matched"])
        self.assertEqual(res_range["unmatched_hint"], "")
        self.assertIn("第三章 评标办法", res_range["scoped_text"])
        self.assertIn("第四章 采购需求", res_range["scoped_text"])
        self.assertNotIn("第五章 合同条款", res_range["scoped_text"])

        # 带显式文件扩展名但不存在的文件仍应正常报未找到文件
        res_missing_ext = extract_scoped_context(corpus, "参考《第四章 采购需求.pdf》撰写方案")
        self.assertFalse(res_missing_ext["matched"])
        self.assertIn("未找到文件「第四章 采购需求.pdf」", res_missing_ext["unmatched_hint"])

    def test_colloquial_unquoted_alias_page_ranges_and_outline_intent(self) -> None:
        long_docs_meta = [
            {"doc_id": "d_req", "file_name": "2026年智慧城市项目-采购需求附件(终稿).pdf", "page_count": 30},
            {"doc_id": "d_eval", "file_name": "项目评标办法及评分标准_v2.docx", "page_count": 10},
            {"doc_id": "d_tech", "file_name": "智慧城市二期_技术规范书_202603.pdf", "page_count": 15},
        ]

        # 1) 无书名号长文件名简称匹配 + “标题就是大纲”句式
        d1 = parse_user_scope_directives("把采购需求第12页到第25页的标题就是大纲", long_docs_meta)
        self.assertEqual(len(d1), 1)
        self.assertEqual(d1[0]["doc_id"], "d_req")
        self.assertEqual(d1[0]["file_name"], "2026年智慧城市项目-采购需求附件(终稿).pdf")
        self.assertEqual((d1[0]["page_start"], d1[0]["page_end"]), (12, 25))
        self.assertTrue(d1[0]["use_headings_as_outline"])

        # 2) 无书名号技术规范书简称 + 5-10页简写
        d2 = parse_user_scope_directives("参考技术规范书5-10页编写", long_docs_meta)
        self.assertEqual(len(d2), 1)
        self.assertEqual(d2[0]["doc_id"], "d_tech")
        self.assertEqual(d2[0]["file_name"], "智慧城市二期_技术规范书_202603.pdf")
        self.assertEqual((d2[0]["page_start"], d2[0]["page_end"]), (5, 10))
        self.assertFalse(d2[0]["use_headings_as_outline"])

        # 3) 无书名号跨词重合简称 + 口语“那份文件”（评分办法 -> 项目评标办法及评分标准_v2.docx）
        d3 = parse_user_scope_directives("按评分办法那份文件第3页到第6页", long_docs_meta)
        self.assertEqual(len(d3), 1)
        self.assertEqual(d3[0]["doc_id"], "d_eval")
        self.assertEqual(d3[0]["file_name"], "项目评标办法及评分标准_v2.docx")
        self.assertEqual((d3[0]["page_start"], d3[0]["page_end"]), (3, 6))
        self.assertFalse(d3[0]["use_headings_as_outline"])

        # 4) 口语化页码范围：从第12页开始到第25页 / 第12页起至第25页 / 12页起至25页 / 12页到25页
        for phrase in (
            "把采购需求从第12页开始到第25页的标题就是大纲",
            "把采购需求第12页起至第25页的标题作为大纲",
            "按采购需求文件12页起至25页标题当大纲",
            "用采购需求12页到25页的标题生成",
        ):
            parsed = parse_user_scope_directives(phrase, long_docs_meta)
            self.assertEqual(len(parsed), 1, msg=f"解析失败: {phrase}")
            self.assertEqual(parsed[0]["doc_id"], "d_req", msg=f"文件绑定失败: {phrase}")
            self.assertEqual((parsed[0]["page_start"], parsed[0]["page_end"]), (12, 25), msg=f"页码解析失败: {phrase}")
            self.assertTrue(parsed[0]["use_headings_as_outline"], msg=f"大纲意图识别失败: {phrase}")

        # 5) 用户原话句式（未指明具体文件时也正确解析页码与大纲意图，不误报未找到文件）
        for phrase in (
            "指定某个文件的10页到25页的标题就是大纲",
            "10到25页标题当大纲",
            "按10-25页的标题生成",
        ):
            parsed = parse_user_scope_directives(phrase, long_docs_meta)
            self.assertEqual(len(parsed), 1, msg=f"解析失败: {phrase}")
            self.assertTrue(parsed[0]["file_matched"], msg=f"不应误判文件失配: {phrase}")
            self.assertEqual((parsed[0]["page_start"], parsed[0]["page_end"]), (10, 25), msg=f"页码解析失败: {phrase}")
            self.assertTrue(parsed[0]["use_headings_as_outline"], msg=f"大纲意图识别失败: {phrase}")

        # 6) 同句多文件口语简称对比
        d_multi = parse_user_scope_directives(
            "对比采购需求12页到25页和评分办法那份文件第3页起至第6页",
            long_docs_meta,
        )
        self.assertEqual(len(d_multi), 2)
        self.assertEqual((d_multi[0]["doc_id"], d_multi[0]["page_start"], d_multi[0]["page_end"]), ("d_req", 12, 25))
        self.assertEqual((d_multi[1]["doc_id"], d_multi[1]["page_start"], d_multi[1]["page_end"]), ("d_eval", 3, 6))

        # 7) 多个文件共享的泛化前缀（智慧城市）不强行误绑；无页码/章节的普通意见不误触发
        d_ambig = parse_user_scope_directives("参考智慧城市第3页到第6页", long_docs_meta)
        self.assertEqual(len(d_ambig), 1)
        self.assertEqual(d_ambig[0]["doc_id"], "")
        self.assertEqual(parse_user_scope_directives("请补充采购需求和评分办法的量化承诺细节", long_docs_meta), [])

        # 8) 端到端 extract_scoped_context 验证精准切出目标文档页码与标题
        req_pages = "\n\n".join(
            f"[[P:{p}]]\n"
            + (
                "第一章 业务需求总览\n1.1 智慧交通子系统"
                if p == 12
                else "第二章 安全保障体系\n2.1 数据安全分级"
                if p == 25
                else f"采购需求第{p}页正文"
            )
            for p in range(1, 28)
        )
        eval_pages = "\n\n".join(
            f"[[P:{p}]]\n" + (f"评分细则第{p}页：技术方案占50分" if 3 <= p <= 6 else f"评标办法第{p}页")
            for p in range(1, 10)
        )
        tech_pages = "\n\n".join(f"[[P:{p}]]\n技术规范书第{p}页硬件接口标准" for p in range(1, 13))
        long_corpus = format_multi_doc_tender_text([
            {"doc_id": "d_req", "file_name": "2026年智慧城市项目-采购需求附件(终稿).pdf", "text": req_pages},
            {"doc_id": "d_eval", "file_name": "项目评标办法及评分标准_v2.docx", "text": eval_pages},
            {"doc_id": "d_tech", "file_name": "智慧城市二期_技术规范书_202603.pdf", "text": tech_pages},
        ])

        ctx_req = extract_scoped_context(long_corpus, "把采购需求从第12页开始到第25页的标题就是大纲")
        self.assertTrue(ctx_req["has_scope"])
        self.assertTrue(ctx_req["matched"])
        self.assertTrue(ctx_req["use_headings_as_outline"])
        self.assertEqual(ctx_req["unmatched_hint"], "")
        self.assertEqual(ctx_req["summary_label"], "《2026年智慧城市项目-采购需求附件(终稿).pdf》第 12–25 页")
        self.assertIn("第一章 业务需求总览", ctx_req["scoped_text"])
        self.assertIn("2.1 数据安全分级", ctx_req["scoped_text"])
        self.assertNotIn("采购需求第11页正文", ctx_req["scoped_text"])
        self.assertNotIn("采购需求第26页正文", ctx_req["scoped_text"])
        titles = [h["title"] for h in ctx_req["extracted_headings"]]
        self.assertIn("第一章 业务需求总览", titles)
        self.assertIn("1.1 智慧交通子系统", titles)
        self.assertIn("第二章 安全保障体系", titles)
        self.assertIn("2.1 数据安全分级", titles)

        ctx_eval = extract_scoped_context(long_corpus, "按评分办法那份文件第3页到第6页")
        self.assertTrue(ctx_eval["matched"])
        self.assertEqual(ctx_eval["summary_label"], "《项目评标办法及评分标准_v2.docx》第 3–6 页")
        self.assertIn("评分细则第3页：技术方案占50分", ctx_eval["scoped_text"])
        self.assertNotIn("评标办法第2页", ctx_eval["scoped_text"])

    def test_legacy_unanchored_doc_virtual_pagination_and_shorthand_ranges(self) -> None:
        # 1) 无 [[P:n]] 锚点的历史老文档，通过统一确定性虚拟分页也能按文件名+页码精准引用
        p1_block = "第一章 招标公告\n" + ("本项目建设政务云基础设施与统一运维平台，满足高可用要求。\n" * 45)
        p2_block = "第二章 技术规格与评分要求\n" + ("★核心节点吞吐量不低于 20000 TPS，支持双活容灾与分钟级切换。\n" * 45)
        legacy_corpus = f"[[DOC:old1|招标文件.pdf]]\n{p1_block}\n{p2_block}"

        ctx_legacy = extract_scoped_context(legacy_corpus, "请参考《招标文件.pdf》第2页编写技术方案")
        self.assertTrue(ctx_legacy["has_scope"])
        self.assertTrue(ctx_legacy["matched"], ctx_legacy)
        self.assertFalse(ctx_legacy["use_headings_as_outline"])
        self.assertIn("[第 2 页]", ctx_legacy["scoped_text"])
        self.assertIn("20000 TPS", ctx_legacy["scoped_text"])
        self.assertEqual(ctx_legacy["summary_label"], "《招标文件.pdf》第 2 页（估算页码）")

        # 2) 简写页码范围（第2页-3 / 页码范围：1-2页）与「按…生成大纲」标题意图
        avail = [{"doc_id": "old1", "file_name": "招标文件.pdf", "page_count": 3}]
        dirs_short = parse_user_scope_directives("按《招标文件.pdf》第2页-3生成大纲", available_docs=avail)
        self.assertEqual(len(dirs_short), 1)
        self.assertEqual(dirs_short[0]["page_start"], 2)
        self.assertEqual(dirs_short[0]["page_end"], 3)

        dirs_short2 = parse_user_scope_directives("引用 招标文件.pdf 页码范围：1-2页 核对需求", available_docs=avail)
        self.assertEqual(len(dirs_short2), 1)
        self.assertEqual(dirs_short2[0]["page_start"], 1)
        self.assertEqual(dirs_short2[0]["page_end"], 2)

        ctx_ref = extract_scoped_context(legacy_corpus, "引用 招标文件.pdf 页码范围：1-2页 核对需求")
        self.assertTrue(ctx_ref["matched"])
        self.assertFalse(ctx_ref["use_headings_as_outline"])

        ctx_outline = extract_scoped_context(legacy_corpus, "按《招标文件.pdf》第1页-2生成大纲")
        self.assertTrue(ctx_outline["matched"])
        self.assertTrue(ctx_outline["use_headings_as_outline"])
        self.assertTrue(
            any("第一章 招标公告" in h["title"] or "第二章 技术规格与评分要求" in h["title"] for h in ctx_outline["extracted_headings"]),
            ctx_outline["extracted_headings"],
        )

    def test_section_detector_ai_normalization_fills_page_range(self) -> None:
        corpus = (
            "[[DOC:d1|招标书.pdf]]\n"
            "[[P:1]]\n"
            "第一章 招标公告\n"
            "项目概况说明。\n"
            "[[P:2]]\n"
            "第二章 技术要求\n"
            "系统架构详细指标。\n"
        )
        detector = SectionDetector()
        normalized = detector._normalize_ai_sections(
            [
                {"title": "第一章 招标公告", "level": 1},
                {"title": "第二章 技术要求", "level": 1},
            ],
            corpus,
        )
        self.assertEqual(len(normalized), 2)
        self.assertEqual(normalized[0]["page_start"], 1)
        self.assertEqual(normalized[0]["page_end"], 1)
        self.assertEqual(normalized[0]["doc_id"], "d1")
        self.assertEqual(normalized[0]["file_name"], "招标书.pdf")
        self.assertEqual(normalized[1]["page_start"], 2)
        self.assertEqual(normalized[1]["page_end"], 2)


class _DummyEmbedder:
    model_name = "test-embed-v1"

    async def embed(self, texts: list[str]) -> list[list[float]]:
        out: list[list[float]] = []
        for t in texts:
            v0 = float(len(t) % 7 + 1)
            v1 = float(sum(ord(c) for c in t[:8]) % 11 + 1)
            v2 = 1.0
            v3 = 0.5
            out.append([v0, v1, v2, v3])
        return out


class HybridRetrieverWhereTest(unittest.IsolatedAsyncioTestCase):
    async def test_retrieve_passes_where_to_vector_store_and_filters_bm25(self) -> None:
        captured: dict = {}

        class _MockVS:
            async def query(self, collection_name, query_embedding, top_k=10, where=None):
                captured["collection_name"] = collection_name
                captured["top_k"] = top_k
                captured["where"] = where
                return {
                    "documents": [["目标文件技术参数"]],
                    "distances": [[0.1]],
                    "metadatas": [[{"doc_id": "d1", "page": 30}]],
                }

        retriever = HybridRetriever(vector_store=_MockVS(), embedder=_DummyEmbedder())  # type: ignore[arg-type]
        retriever._documents = ["目标文件技术参数", "其他文件技术参数"]
        retriever._doc_metadatas = [{"doc_id": "d1", "page": 30}, {"doc_id": "d2", "page": 5}]
        retriever._build_tfidf(retriever._documents)

        res = await retriever.retrieve(
            "技术参数",
            "tender_col",
            top_k=5,
            where={"doc_id": "d1"},
        )
        self.assertEqual(captured["where"], {"doc_id": "d1"})
        self.assertEqual(len(res), 1)
        self.assertEqual(res[0]["text"], "目标文件技术参数")

    async def test_retrieve_real_chroma_where_filter(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            vs = VectorStore(persist_dir=tmpdir)
            retriever = HybridRetriever(vector_store=vs, embedder=_DummyEmbedder())  # type: ignore[arg-type]
            await retriever.add_documents(
                collection_name="test_scoped_where",
                texts=[
                    "主招标文件第30页云平台高可用技术架构参数",
                    "技术附件第5页交换机端口与吞吐量参数",
                ],
                metadatas=[
                    {"doc_id": "d1", "file_name": "招标文件.pdf", "page_no": 30},
                    {"doc_id": "d2", "file_name": "技术附件.pdf", "page_no": 5},
                ],
                ids=["c1", "c2"],
            )

            res_d2 = await retriever.retrieve(
                "技术参数",
                "test_scoped_where",
                top_k=5,
                where={"doc_id": "d2"},
            )
            self.assertEqual(len(res_d2), 1)
            self.assertEqual(res_d2[0]["metadata"]["doc_id"], "d2")
            self.assertIn("交换机端口", res_d2[0]["text"])


if __name__ == "__main__":
    unittest.main()
