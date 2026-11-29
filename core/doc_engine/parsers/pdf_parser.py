from __future__ import annotations

import re

from core.doc_engine.parsers.base import ParsedDocument

PAGE_ANCHOR_RE = re.compile(r"^\[\[P:(\d+)\]\]\s*$")


def build_line_page_index(text: str) -> dict[int, int]:
    """解析文本中的 `[[P:n]]` 页码锚点，返回 1-based 行号 -> 页码 的映射。

    若文本中不包含任何 `[[P:n]]` 锚点，返回空字典 `{}`。
    """
    if not text or "[[P:" not in text:
        return {}
    mapping: dict[int, int] = {}
    current_page = 0
    for idx, line in enumerate(text.splitlines(), start=1):
        m = PAGE_ANCHOR_RE.match(line.strip())
        if m:
            current_page = int(m.group(1))
            mapping[idx] = current_page
        elif current_page > 0:
            mapping[idx] = current_page
    return mapping


def get_page_for_line(
    line_no: int,
    page_index: dict[int, int],
    *,
    one_based: bool = True,
) -> int | None:
    """根据行号与 build_line_page_index 结果查询对应页码。"""
    if not page_index:
        return None
    key = line_no if one_based else line_no + 1
    return page_index.get(key)


_INLINE_PAGE_ANCHOR_RE = re.compile(r"(?m)^\s*\[\[P:\d+\]\]\s*\n?")


def strip_page_anchors(text: str) -> str:
    """剥离仅用于溯源页码定位的 `[[P:n]]` 锚点行，避免进入 Prompt 或前端原文展示。"""
    if not text or "[[P:" not in text:
        return text or ""
    return _INLINE_PAGE_ANCHOR_RE.sub("", text)


def _clean_pdf_cell(val) -> str:
    if val is None:
        return ""
    return re.sub(r"\s+", " ", str(val).replace("\r", " ").replace("\n", " ")).strip().replace("|", "｜")


def _pdf_table_to_markdown(table: list) -> str:
    rows = [[_clean_pdf_cell(c) for c in (r or [])] for r in (table or [])]
    non_empty = [r for r in rows if any(c for c in r)]
    if not non_empty:
        return ""
    ncols = max(len(r) for r in non_empty)
    if ncols == 0:
        return ""
    padded = [r + [""] * (ncols - len(r)) for r in non_empty]
    lines = [
        "| " + " | ".join(padded[0]) + " |",
        "| " + " | ".join(["---"] * ncols) + " |",
    ]
    for r in padded[1:]:
        lines.append("| " + " | ".join(r) + " |")
    return "\n".join(lines)


class PdfParser:
    def parse(self, file_path: str) -> ParsedDocument:
        import pdfplumber

        text_parts: list[str] = []
        tables: list[dict] = []
        raw_text_len = 0

        with pdfplumber.open(file_path) as pdf:
            page_count = len(pdf.pages)
            for page_num, page in enumerate(pdf.pages):
                pno = page_num + 1
                page_text = (page.extract_text() or "").strip()
                raw_text_len += len(page_text)

                page_tables = page.extract_tables() or []
                md_tables: list[str] = []
                for table in page_tables:
                    cleaned_rows = [[_clean_pdf_cell(c) for c in (r or [])] for r in (table or [])]
                    tables.append({
                        "page": pno,
                        "headers": cleaned_rows[0] if cleaned_rows else [],
                        "rows": cleaned_rows[1:] if len(cleaned_rows) > 1 else [],
                    })
                    if not page_text:
                        md = _pdf_table_to_markdown(table)
                        if md:
                            md_tables.append(md)

                body_text = page_text or "\n\n".join(md_tables)
                if body_text:
                    text_parts.append(f"[[P:{pno}]]\n{body_text}")

        full_text = "\n\n".join(text_parts)
        is_scanned = raw_text_len < page_count * 50 if page_count > 0 else False

        return ParsedDocument(
            text=full_text,
            tables=tables,
            images=[],
            metadata={
                "page_count": page_count,
                "is_scanned": is_scanned,
                "has_page_anchors": bool(text_parts),
                "parser": "pdfplumber",
            },
        )
