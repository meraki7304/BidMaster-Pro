from __future__ import annotations

import re

from core.doc_engine.parsers.base import ParsedDocument

_HEADING_STYLE_RE = re.compile(r"^(?:heading|标题)\s*(\d+)$", re.IGNORECASE)


def _heading_prefix(style_name: str) -> str:
    """将 Word Heading / 标题 样式映射为 Markdown 标题前缀。"""
    s = (style_name or "").strip()
    if not s:
        return ""
    if s.lower() == "title" or s == "标题":
        return "# "
    m = _HEADING_STYLE_RE.match(s)
    if m:
        level = max(1, min(6, int(m.group(1))))
        return "#" * level + " "
    return ""


def _clean_cell_text(raw: str) -> str:
    """清洗表格单元格文本：折叠换行为空格，转义管道符以保证 Markdown 表格结构完整。"""
    text = re.sub(r"\s+", " ", (raw or "").replace("\r", " ").replace("\n", " ")).strip()
    return text.replace("|", "｜")


def _table_rows_to_markdown(rows: list[list[str]]) -> str:
    """将二维单元格数组渲染为标准 Markdown 管道表（| col1 | col2 |）。"""
    non_empty_rows = [r for r in rows if any(c.strip() for c in r)]
    if not non_empty_rows:
        return ""

    ncols = max(len(r) for r in non_empty_rows)
    if ncols == 0:
        return ""

    padded = [r + [""] * (ncols - len(r)) for r in non_empty_rows]
    md_lines = [
        "| " + " | ".join(padded[0]) + " |",
        "| " + " | ".join(["---"] * ncols) + " |",
    ]
    for r in padded[1:]:
        md_lines.append("| " + " | ".join(r) + " |")
    return "\n".join(md_lines)


def _extract_table_rows(table) -> list[list[str]]:
    """提取 Word 表格各行单元格文本（保留列对齐）。"""
    rows: list[list[str]] = []
    for row in table.rows:
        cells = [_clean_cell_text(cell.text) for cell in row.cells]
        rows.append(cells)
    return rows


class DocxParser:
    def parse(self, file_path: str) -> ParsedDocument:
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
