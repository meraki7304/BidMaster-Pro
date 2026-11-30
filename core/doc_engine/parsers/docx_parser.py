from __future__ import annotations

from core.doc_engine.parsers.base import ParsedDocument
from core.doc_engine.parsers.legacy_doc import (
    clean_cell_text as _clean_cell_text,
    detect_word_file_kind,
    heading_prefix_for_style as _heading_prefix,
    parse_legacy_word_document,
    table_rows_to_markdown as _table_rows_to_markdown,
)


def _extract_table_rows(table) -> list[list[str]]:
    """提取 Word 表格各行单元格文本（保留列对齐）。"""
    rows: list[list[str]] = []
    for row in table.rows:
        cells = [_clean_cell_text(cell.text) for cell in row.cells]
        rows.append(cells)
    return rows


class DocxParser:
    def _parse_ooxml(self, file_path: str) -> ParsedDocument:
        from docx import Document
        from docx.oxml.ns import qn
        from docx.table import Table
        from docx.text.paragraph import Paragraph

        doc = Document(file_path)
        text_parts: list[str] = []
        tables: list[dict] = []
        para_count = 0
        table_idx = 0

        body = doc.element.body
        for child in body.iterchildren():
            tag = child.tag
            if tag == qn("w:p"):
                para_count += 1
                para = Paragraph(child, doc)
                text = para.text.strip()
                if not text:
                    continue
                style_name = para.style.name if para.style else ""
                prefix = _heading_prefix(style_name)
                if prefix and not text.startswith("#"):
                    text_parts.append(f"{prefix}{text}")
                else:
                    text_parts.append(text)
            elif tag == qn("w:tbl"):
                tbl = Table(child, doc)
                rows = _extract_table_rows(tbl)
                tables.append({
                    "index": table_idx,
                    "headers": rows[0] if rows else [],
                    "rows": rows[1:] if len(rows) > 1 else [],
                })
                table_idx += 1
                md_table = _table_rows_to_markdown(rows)
                if md_table:
                    text_parts.append(md_table)

        return ParsedDocument(
            text="\n".join(text_parts),
            tables=tables,
            images=[],
            metadata={
                "paragraph_count": para_count or len(doc.paragraphs),
                "table_count": len(tables),
                "parser": "python-docx",
            },
        )

    def parse(self, file_path: str) -> ParsedDocument:
        if detect_word_file_kind(file_path) == "ooxml":
            return self._parse_ooxml(file_path)
        return parse_legacy_word_document(file_path, self._parse_ooxml)
