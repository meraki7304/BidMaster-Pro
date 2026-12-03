from __future__ import annotations

import re
from typing import Any

from core.doc_engine.parsers.base import ParsedDocument

PAGE_ANCHOR_RE = re.compile(r"^\[\[P:(\d+)\]\]\s*$")
DOC_ANCHOR_RE = re.compile(r"^\[\[DOC:([^|\]]*)\|([^\]]+)\]\]\s*$")


def build_line_page_index(text: str) -> dict[int, int]:
    """解析文本中的 `[[P:n]]` 页码锚点，返回 1-based 行号 -> 页码 的映射。

    遇到多文件边界 `[[DOC:id|name]]` 时立即重置页码状态，防止跨文档串页污染。
    若文本中不包含任何 `[[P:n]]` 锚点，返回空字典 `{}`。
    """
    if not text or "[[P:" not in text:
        return {}
    mapping: dict[int, int] = {}
    current_page = 0
    for idx, line in enumerate(text.splitlines(), start=1):
        stripped = line.strip()
        if DOC_ANCHOR_RE.match(stripped):
            current_page = 0
            continue
        m = PAGE_ANCHOR_RE.match(stripped)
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


_INLINE_PAGE_ANCHOR_RE = re.compile(r"(?m)^[ \t]*\[\[(?:P:\d+|DOC:[^\]]+)\]\][ \t]*\r?\n?")


def strip_page_anchors(text: str) -> str:
    """剥离仅用于溯源页码与文档边界定位的 `[[P:n]]` / `[[DOC:...]]` 锚点行。"""
    if not text or ("[[P:" not in text and "[[DOC:" not in text):
        return text or ""
    return _INLINE_PAGE_ANCHOR_RE.sub("", text)


def _clean_pdf_cell(val: Any) -> str:
    if val is None:
        return ""
    return re.sub(r"\s+", " ", str(val).replace("\r", " ").replace("\n", " ")).strip().replace("|", "｜")


def _is_valid_pdf_table(cleaned_rows: list[list[str]]) -> bool:
    """过滤纯空表与单格边框伪表，保留至少含 2 行非空或明确多列表结构的真实表格。"""
    non_empty = [r for r in cleaned_rows if any(c for c in r)]
    if not non_empty:
        return False
    ncols = max(len(r) for r in non_empty)
    if ncols == 0:
        return False
    effective_cols = sum(
        1 for col in range(ncols) if any(col < len(r) and r[col] for r in non_empty)
    )
    # 过滤纯单格伪表（例如整页外框线被 pdfplumber 误检成 1x1 表格）
    if len(non_empty) <= 1 and effective_cols <= 1:
        return False
    if len(non_empty) == 1:
        non_empty_cells = sum(1 for c in non_empty[0] if c)
        return non_empty_cells >= 2
    return effective_cols >= 1


def _pdf_table_to_markdown(table: list) -> str:
    rows = [[_clean_pdf_cell(c) for c in (r or [])] for r in (table or [])]
    if not _is_valid_pdf_table(rows):
        return ""
    non_empty = [r for r in rows if any(c for c in r)]
    ncols = max(len(r) for r in non_empty)
    padded = [r + [""] * (ncols - len(r)) for r in non_empty]
    lines = [
        "| " + " | ".join(padded[0]) + " |",
        "| " + " | ".join(["---"] * ncols) + " |",
    ]
    for r in padded[1:]:
        lines.append("| " + " | ".join(r) + " |")
    return "\n".join(lines)


def _extract_pdf_toc(file_path: str) -> list[dict[str, Any]]:
    """安全读取 PDF 内置书签目录（依赖 PyMuPDF），失败或未安装时静默返回空列表。"""
    try:
        try:
            import pymupdf as fitz  # type: ignore
        except ImportError:
            import fitz  # type: ignore
        doc = fitz.open(file_path)
        try:
            raw_toc = doc.get_toc() or []
        finally:
            doc.close()
    except Exception:
        return []

    toc: list[dict[str, Any]] = []
    for item in raw_toc:
        if not isinstance(item, (list, tuple)) or len(item) < 3:
            continue
        try:
            lvl = max(1, int(item[0]))
            title = str(item[1] or "").strip()
            page_no = int(item[2])
        except (TypeError, ValueError):
            continue
        if not title:
            continue
        toc.append({
            "level": lvl,
            "title": title,
            "page": page_no if page_no > 0 else None,
        })
    return toc


class PdfParser:
    def parse(self, file_path: str) -> ParsedDocument:
        import pdfplumber

        text_parts: list[str] = []
        tables: list[dict[str, Any]] = []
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
                    if not _is_valid_pdf_table(cleaned_rows):
                        continue
                    non_empty_rows = [r for r in cleaned_rows if any(c for c in r)]
                    tables.append({
                        "page": pno,
                        "headers": non_empty_rows[0] if non_empty_rows else [],
                        "rows": non_empty_rows[1:] if len(non_empty_rows) > 1 else [],
                    })
                    md = _pdf_table_to_markdown(non_empty_rows)
                    if md and md not in page_text and md not in md_tables:
                        md_tables.append(md)

                if not page_text and md_tables:
                    raw_text_len += sum(len(m) for m in md_tables)

                page_sections: list[str] = []
                if page_text:
                    page_sections.append(page_text)
                if md_tables:
                    page_sections.extend(md_tables)

                body_text = "\n\n".join(page_sections)
                if body_text:
                    text_parts.append(f"[[P:{pno}]]\n{body_text}")
                else:
                    text_parts.append(f"[[P:{pno}]]")

        full_text = "\n\n".join(text_parts)
        is_scanned = raw_text_len < page_count * 50 if page_count > 0 else False
        toc = _extract_pdf_toc(file_path)

        return ParsedDocument(
            text=full_text,
            tables=tables,
            images=[],
            metadata={
                "page_count": page_count,
                "table_count": len(tables),
                "is_scanned": is_scanned,
                "has_page_anchors": bool(text_parts),
                "toc": toc,
                "parser": "pdfplumber",
            },
        )
