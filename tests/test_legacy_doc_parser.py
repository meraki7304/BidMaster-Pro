from __future__ import annotations

import asyncio
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
import io
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

from fastapi import HTTPException, UploadFile

from core.doc_engine import get_parser
from core.doc_engine.parsers import legacy_doc
from core.doc_engine.parsers.docx_parser import DocxParser


def _build_real_binary_doc(target_dir: Path) -> Path | None:
    """用本机 LibreOffice 生成一份包含中文、标题与表格的真实 Word 97-2003 二进制 .doc 文件。"""
    soffice = legacy_doc.find_soffice_executable()
    if not soffice:
        return None

    src_html = target_dir / "source_tender.html"
    src_html.write_text(
        """<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body>
<h1>第一章 招标公告</h1>
<p>本项目采购预算金额为 500 万元，投标有效期为 90 日历天。</p>
<h2>1.1 评分标准</h2>
<table border="1" width="100%">
  <tr><th>评分项</th><th>分值</th><th>说明</th></tr>
  <tr><td>技术方案</td><td>50分</td><td>包含系统架构与实施计划</td></tr>
  <tr><td>商务报价</td><td>30分</td><td>低价优先法</td></tr>
</table>
</body>
</html>""",
        encoding="utf-8",
    )

    profile_dir = target_dir / "lo_gen_profile"
    proc = subprocess.run(
        [
            soffice,
            f"-env:UserInstallation={profile_dir.resolve().as_uri()}",
            "--headless",
            "--norestore",
            "--convert-to",
            "doc:MS Word 97",
            "--outdir",
            str(target_dir),
            str(src_html),
        ],
        capture_output=True,
        text=True,
        timeout=90,
    )
    doc_path = target_dir / "source_tender.doc"
    if proc.returncode != 0 or not doc_path.is_file():
        return None
    return doc_path


def _make_docx_file(path: Path) -> None:
    from docx import Document

    doc = Document()
    doc.add_heading("第一章 招标需求", level=1)
    doc.add_paragraph("交货期为合同签订后 30 日历天。")
    tbl = doc.add_table(rows=2, cols=2)
    tbl.cell(0, 0).text = "设备名称"
    tbl.cell(0, 1).text = "数量"
    tbl.cell(1, 0).text = "服务器"
    tbl.cell(1, 1).text = "10台"
    doc.save(path)


class LegacyDocParserTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp_path = Path(self._tmp.name)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_docx_renamed_as_doc_parses_directly(self) -> None:
        fake_doc = self.tmp_path / "renamed.doc"
        _make_docx_file(fake_doc)

        self.assertEqual(legacy_doc.detect_word_file_kind(str(fake_doc)), "ooxml")
        parsed = get_parser(".doc").parse(str(fake_doc))
        self.assertIn("# 第一章 招标需求", parsed.text)
        self.assertIn("交货期为合同签订后 30 日历天。", parsed.text)
        self.assertIn("| 设备名称 | 数量 |", parsed.text)
        self.assertEqual(len(parsed.tables), 1)
        self.assertEqual(parsed.metadata["parser"], "python-docx")

    def test_html_disguised_as_doc_parses_gbk(self) -> None:
        html_str = (
            "<html><head><meta charset='gbk'></head><body>"
            "<h1>资格审查要求</h1>"
            "<p>投标人须具备独立法人资格。</p>"
            "<table><tr><th>条件</th><th>证明材料</th></tr>"
            "<tr><td>营业执照</td><td>复印件加盖公章</td></tr></table>"
            "</body></html>"
        )
        gbk_doc = self.tmp_path / "gov_notice.doc"
        gbk_doc.write_bytes(html_str.encode("gbk"))

        self.assertEqual(legacy_doc.detect_word_file_kind(str(gbk_doc)), "html")
        parsed = DocxParser().parse(str(gbk_doc))
        self.assertIn("# 资格审查要求", parsed.text)
        self.assertIn("投标人须具备独立法人资格。", parsed.text)
        self.assertIn("| 条件 | 证明材料 |", parsed.text)
        self.assertIn("| 营业执照 | 复印件加盖公章 |", parsed.text)
        self.assertEqual(len(parsed.tables), 1)
        self.assertEqual(parsed.metadata["parser"], "html-doc")

    def test_mhtml_disguised_as_doc_parses_tables(self) -> None:
        msg = MIMEMultipart("related")
        msg["MIME-Version"] = "1.0"
        msg["Content-Location"] = "file:///C:/tender.htm"
        html_body = (
            "<html><body><h2>采购清单</h2>"
            "<p>最高限价 280 万元。</p>"
            "<table><tr><th>品目</th><th>预算</th></tr>"
            "<tr><td>云平台</td><td>280万元</td></tr></table></body></html>"
        )
        msg.attach(MIMEText(html_body, "html", "utf-8"))

        mhtml_doc = self.tmp_path / "mhtml_export.doc"
        mhtml_doc.write_bytes(msg.as_bytes())

        self.assertEqual(legacy_doc.detect_word_file_kind(str(mhtml_doc)), "mhtml")
        parsed = DocxParser().parse(str(mhtml_doc))
        self.assertIn("## 采购清单", parsed.text)
        self.assertIn("最高限价 280 万元。", parsed.text)
        self.assertIn("| 品目 | 预算 |", parsed.text)
        self.assertIn("| 云平台 | 280万元 |", parsed.text)
        self.assertEqual(len(parsed.tables), 1)

    def test_wordml_disguised_as_doc_parses_headings_and_tables(self) -> None:
        wordml = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<?mso-application progid="Word.Document"?>
<w:wordDocument xmlns:w="http://schemas.microsoft.com/office/word/2003/wordml">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:r><w:t>第二章 技术规格书</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>系统需支持 7x24 小时高可用运行。</w:t></w:r>
    </w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:p><w:r><w:t>指标</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>要求</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>可用性</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>99.99%</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
  </w:body>
</w:wordDocument>"""
        xml_doc = self.tmp_path / "word2003.doc"
        xml_doc.write_text(wordml, encoding="utf-8")

        self.assertEqual(legacy_doc.detect_word_file_kind(str(xml_doc)), "wordml")
        parsed = DocxParser().parse(str(xml_doc))
        self.assertIn("# 第二章 技术规格书", parsed.text)
        self.assertIn("系统需支持 7x24 小时高可用运行。", parsed.text)
        self.assertIn("| 指标 | 要求 |", parsed.text)
        self.assertIn("| 可用性 | 99.99% |", parsed.text)
        self.assertEqual(len(parsed.tables), 1)

    def test_rtf_disguised_as_doc_pure_python_fallback(self) -> None:
        gbk_hex = "".join(f"\\'{b:02x}" for b in "质保期三年".encode("gb18030"))
        rtf_content = (
            r"{\rtf1\ansi\ansicpg936\deff0"
            r"{\fonttbl{\f0 SimSun;}}"
            r"{\*\generator Test;}"
            r"\uc1\u25307?\u26631?\u25991?\u20214?\par "
            + gbk_hex
            + r"\par}"
        )
        rtf_doc = self.tmp_path / "legacy_rtf.doc"
        rtf_doc.write_bytes(rtf_content.encode("ascii"))

        self.assertEqual(legacy_doc.detect_word_file_kind(str(rtf_doc)), "rtf")

        with (
            mock.patch.object(legacy_doc, "convert_to_docx", return_value=(None, "", ["mock disabled"])),
            mock.patch.object(legacy_doc, "_try_macos_textutil_parse", return_value=(None, "mock disabled")),
        ):
            parsed = DocxParser().parse(str(rtf_doc))

        self.assertIn("招标文件", parsed.text)
        self.assertIn("质保期三年", parsed.text)
        self.assertEqual(parsed.metadata["parser"], "rtf-pure-python")

    def test_real_binary_doc_all_tiers_and_misnamed_docx(self) -> None:
        bin_doc = _build_real_binary_doc(self.tmp_path)
        if bin_doc is None:
            self.skipTest("当前环境未安装 LibreOffice，跳过真实二进制 .doc 样本生成")

        self.assertEqual(legacy_doc.detect_word_file_kind(str(bin_doc)), "ole2")

        # Tier 1: LibreOffice 主路径
        parsed_lo = DocxParser().parse(str(bin_doc))
        self.assertIn("第一章 招标公告", parsed_lo.text)
        self.assertIn("500 万元", parsed_lo.text)
        self.assertIn("技术方案", parsed_lo.text)
        self.assertIn("| 评分项 | 分值 | 说明 |", parsed_lo.text)
        self.assertEqual(len(parsed_lo.tables), 1)
        self.assertIn("libreoffice", parsed_lo.metadata["parser"])

        # 用户把老 .doc 手改后缀名为 .docx 也能正常解析
        misnamed_docx = self.tmp_path / "hand_renamed.docx"
        misnamed_docx.write_bytes(bin_doc.read_bytes())
        parsed_misnamed = DocxParser().parse(str(misnamed_docx))
        self.assertIn("第一章 招标公告", parsed_misnamed.text)
        self.assertIn("| 评分项 | 分值 | 说明 |", parsed_misnamed.text)

        # Tier 2: 关闭 LibreOffice，验证 macOS textutil(HTML) 保留表格
        if sys.platform == "darwin":
            with mock.patch.object(legacy_doc, "convert_to_docx", return_value=(None, "", ["mock disabled"])):
                parsed_tu = DocxParser().parse(str(bin_doc))
            self.assertIn("第一章 招标公告", parsed_tu.text)
            self.assertIn("500 万元", parsed_tu.text)
            self.assertIn("| 评分项 | 分值 | 说明 |", parsed_tu.text)
            self.assertEqual(len(parsed_tu.tables), 1)
            self.assertEqual(parsed_tu.metadata["parser"], "textutil-html")

        # Tier 3: 同时关闭 LibreOffice 和 textutil，强制验证纯 Python OLE2 MS-DOC 解析器
        with (
            mock.patch.object(legacy_doc, "convert_to_docx", return_value=(None, "", ["mock disabled"])),
            mock.patch.object(legacy_doc, "_try_macos_textutil_parse", return_value=(None, "mock disabled")),
        ):
            parsed_py = DocxParser().parse(str(bin_doc))
        self.assertIn("第一章 招标公告", parsed_py.text)
        self.assertIn("500 万元", parsed_py.text)
        self.assertIn("技术方案", parsed_py.text)
        self.assertIn("低价优先法", parsed_py.text)
        self.assertIn("| 评分项 | 分值 | 说明 |", parsed_py.text)
        self.assertEqual(len(parsed_py.tables), 1)
        self.assertEqual(parsed_py.metadata["parser"], "ole2-msdoc")

    def test_encrypted_ole2_doc_raises_clear_error(self) -> None:
        bin_doc = _build_real_binary_doc(self.tmp_path)
        if bin_doc is None:
            self.skipTest("当前环境未安装 LibreOffice，跳过加密 .doc 样本构造")

        raw = bytearray(bin_doc.read_bytes())
        ole = legacy_doc._Ole2Reader(bytes(raw))
        word_entry = next(e for e in ole.entries if e["type"] == 2 and e["name"].lower() == "worddocument")
        word_offset = (word_entry["start"] + 1) * ole.sector_size
        self.assertEqual(struct.unpack_from("<H", raw, word_offset)[0], 0xA5EC)
        flags = struct.unpack_from("<H", raw, word_offset + 10)[0]
        struct.pack_into("<H", raw, word_offset + 10, flags | 0x0100)

        enc_doc = self.tmp_path / "encrypted.doc"
        enc_doc.write_bytes(raw)

        self.assertTrue(legacy_doc.is_encrypted_ole2_doc(str(enc_doc)))
        with self.assertRaisesRegex(ValueError, "加密"):
            DocxParser().parse(str(enc_doc))

    def test_corrupted_binary_doc_raises_error_instead_of_garbage(self) -> None:
        bad_doc = self.tmp_path / "corrupt.doc"
        bad_doc.write_bytes(b"\x00\x01\x02\x03\x04\xff\xfe\x88corrupt_binary_payload")

        with (
            mock.patch.object(legacy_doc, "convert_to_docx", return_value=(None, "", ["mock disabled"])),
            self.assertRaisesRegex(ValueError, "无法解析"),
        ):
            DocxParser().parse(str(bad_doc))

    def test_check_router_parse_uploaded_doc_file(self) -> None:
        from services.routers.check import _parse_uploaded_file

        bin_doc = _build_real_binary_doc(self.tmp_path)
        if bin_doc is not None:
            upload = UploadFile(filename="bid_tender.doc", file=io.BytesIO(bin_doc.read_bytes()))
            text = asyncio.run(_parse_uploaded_file(upload))
            self.assertIn("第一章 招标公告", text)
            self.assertIn("500 万元", text)
            self.assertIn("| 评分项 | 分值 | 说明 |", text)

            upload2 = UploadFile(filename="bid_tender.doc", file=io.BytesIO(bin_doc.read_bytes()))
            with (
                mock.patch.object(legacy_doc, "convert_to_docx", return_value=(None, "", ["mock disabled"])),
                mock.patch.object(legacy_doc, "_try_macos_textutil_parse", return_value=(None, "mock disabled")),
            ):
                text_fallback = asyncio.run(_parse_uploaded_file(upload2))
            self.assertIn("第一章 招标公告", text_fallback)
            self.assertIn("| 评分项 | 分值 | 说明 |", text_fallback)

        html_bytes = "<html><body><h1>投标函</h1><p>投标总价 450 万元。</p></body></html>".encode("utf-8")
        upload_html = UploadFile(filename="bid_html.doc", file=io.BytesIO(html_bytes))
        html_text = asyncio.run(_parse_uploaded_file(upload_html))
        self.assertIn("# 投标函", html_text)
        self.assertIn("450 万元", html_text)

        upload_bad = UploadFile(filename="archive.zip", file=io.BytesIO(b"PK\x03\x04"))
        with self.assertRaises(HTTPException) as cm:
            asyncio.run(_parse_uploaded_file(upload_bad))
        self.assertEqual(cm.exception.status_code, 400)
        self.assertIn(".doc", cm.exception.detail)

    def test_interpret_error_message_avoids_duplicate_hint(self) -> None:
        from services.routers.interpret import _doc_parse_error_message

        msg_enc = _doc_parse_error_message("a.doc", ValueError("该 .doc 文档已加密或受密码保护"))
        self.assertIn("加密", msg_enc)
        self.assertNotIn("另存为 .docx", msg_enc)

        msg_generic = _doc_parse_error_message("a.doc", ValueError("未知错误"))
        self.assertIn("另存为 .docx", msg_generic)

    def test_msdoc_formatter_handles_empty_cells_and_fields(self) -> None:
        raw = (
            "表前段落\r"
            "\x13 HYPERLINK \"https://example.com\" \x14点此查看公告\x15\r"
            "项\x07要求\x07备注\x07\x07"
            "第一项\x07\x07留空测试\x07\x07"
            "第二项\x07满足\x07\x07\x07"
            "表后段落\r"
        )
        parts, tables = legacy_doc._format_msdoc_raw_text(raw)
        self.assertEqual(parts[0], "表前段落")
        self.assertEqual(parts[1], "点此查看公告")
        self.assertEqual(parts[-1], "表后段落")
        self.assertEqual(len(tables), 1)
        self.assertEqual(tables[0]["headers"], ["项", "要求", "备注"])
        self.assertEqual(
            tables[0]["rows"],
            [["第一项", "", "留空测试"], ["第二项", "满足", ""]],
        )

    def test_knowledge_upload_task_rejects_corrupt_binary_doc_instead_of_indexing_garbage(self) -> None:
        from core.task_manager import AsyncTask
        from services.routers.knowledge import _do_kb_upload_task

        task = AsyncTask(task_id="t-kb-doc-1", task_type="kb_upload")
        corrupt_bytes = b"\x00\x01\x02\x03\x04\xff\xfeASCII_GARBAGE_SHOULD_NOT_INDEX"

        with (
            mock.patch.object(legacy_doc, "convert_to_docx", return_value=(None, "", ["mock disabled"])),
            self.assertRaisesRegex(RuntimeError, "文档内容为空"),
        ):
            asyncio.run(
                _do_kb_upload_task(
                    task,
                    kb_id="kb-1",
                    collection_name="kb_test",
                    source_name="broken.doc",
                    file_ext=".doc",
                    content=corrupt_bytes,
                )
            )


if __name__ == "__main__":
    unittest.main()
