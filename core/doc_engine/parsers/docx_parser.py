from __future__ import annotations

from typing import Any

from core.doc_engine.parsers.base import ParsedDocument
from core.doc_engine.parsers.legacy_doc import (
    clean_cell_text as _clean_cell_text,
    detect_word_file_kind,
    format_paged_blocks,
    heading_prefix_for_style as _heading_prefix,
    infer_chinese_heading_prefix,
    parse_legacy_word_document,
    table_rows_to_markdown as _table_rows_to_markdown,
)


def _extract_cell_text(cell: Any, qn) -> str:
    """提取单元格文本；若单元格内含 w:sdt 内容控件，补全底层 XML 文本。"""
    tc = getattr(cell, "_tc", None)
    if tc is not None and tc.find(".//" + qn("w:sdt")) is not None:
        para_texts: list[str] = []
        for p in tc.iter(qn("w:p")):
            # 跳过嵌套子表里的段落，避免重复拼接
            parent = p.getparent()
            in_nested_tbl = False
            while parent is not None and parent is not tc:
                if parent.tag == qn("w:tbl"):
                    in_nested_tbl = True
                    break
                parent = parent.getparent()
            if in_nested_tbl:
                continue
            pieces = [el.text for el in p.iter(qn("w:t")) if el.text]
            joined = "".join(pieces).strip()
            if joined:
                para_texts.append(joined)
        return _clean_cell_text(" ".join(para_texts))
    return _clean_cell_text(cell.text)


def _extract_table_rows(table: Any) -> list[list[str]]:
    """提取 Word 表格各行单元格文本，按底层 cell._tc 去重避免横向合并单元格重复拼接。"""
    from docx.oxml.ns import qn

    rows: list[list[str]] = []
    for row in table.rows:
        cells: list[str] = []
        seen_tc: set[int] = set()
        for cell in row.cells:
            tc = getattr(cell, "_tc", None)
            tc_key = id(tc) if tc is not None else id(cell)
            if tc_key in seen_tc:
                continue
            seen_tc.add(tc_key)
            cells.append(_extract_cell_text(cell, qn))
        rows.append(cells)
    return rows


def _read_outline_lvl_from_ppr(ppr: Any, qn) -> int | None:
    """从 <w:pPr> 读取 <w:outlineLvl w:val="..."/>；未设置返回 None。"""
    if ppr is None:
        return None
    outline_el = ppr.find(qn("w:outlineLvl"))
    if outline_el is None:
        return None
    val = outline_el.get(qn("w:val"))
    if val is None:
        return None
    try:
        return int(val)
    except (TypeError, ValueError):
        return None


def _resolve_outline_heading_level(p_elem: Any, para: Any, qn) -> int | None:
    """解析段落或其样式继承链中的 <w:outlineLvl>（0~5 映射为 1~6 级标题）。"""
    ppr = p_elem.find(qn("w:pPr"))
    direct_lvl = _read_outline_lvl_from_ppr(ppr, qn)
    if direct_lvl is not None:
        return direct_lvl + 1 if 0 <= direct_lvl <= 5 else None

    style = getattr(para, "style", None)
    visited: set[int] = set()
    while style is not None and id(style) not in visited:
        visited.add(id(style))
        style_el = getattr(style, "element", None)
        if style_el is not None:
            style_ppr = style_el.find(qn("w:pPr"))
            style_lvl = _read_outline_lvl_from_ppr(style_ppr, qn)
            if style_lvl is not None:
                return style_lvl + 1 if 0 <= style_lvl <= 5 else None
        style = getattr(style, "base_style", None)
    return None


def _resolve_heading_prefix(p_elem: Any, para: Any, text: str, qn) -> str:
    """综合样式名、<w:outlineLvl> 与中文章节编号判定 Markdown 标题前缀。"""
    style_name = para.style.name if getattr(para, "style", None) else ""
    prefix = _heading_prefix(style_name)
    if prefix:
        return prefix
    outline_lvl = _resolve_outline_heading_level(p_elem, para, qn)
    if outline_lvl is not None:
        return "#" * max(1, min(6, outline_lvl)) + " "
    return infer_chinese_heading_prefix(text)


def _has_page_break_before(ppr: Any, qn) -> bool:
    if ppr is None:
        return False
    el = ppr.find(qn("w:pageBreakBefore"))
    if el is None:
        return False
    val = el.get(qn("w:val"))
    return val is None or str(val).lower() not in ("0", "false", "off")


def _has_section_page_break(ppr: Any, qn) -> bool:
    """检测段落 <w:pPr><w:sectPr> 是否触发非连续分节分页。"""
    if ppr is None:
        return False
    sect_pr = ppr.find(qn("w:sectPr"))
    if sect_pr is None:
        return False
    type_el = sect_pr.find(qn("w:type"))
    if type_el is None:
        return True
    val = str(type_el.get(qn("w:val")) or "").lower()
    return val != "continuous"


def _extract_paragraph_segments(p_elem: Any, qn) -> list[tuple[str | None, str]]:
    """按文档顺序提取段落文本与分页符，返回 [(break_kind_before, segment_text), ...]。

    break_kind_before 取值: None | "explicit" (<w:br w:type="page"/>) | "rendered" (<w:lastRenderedPageBreak/>)
    """
    segments: list[tuple[str | None, str]] = []
    cur_break: str | None = None
    buf: list[str] = []

    tag_ppr = qn("w:pPr")
    tag_del = qn("w:del")
    tag_instr = qn("w:instrText")
    tag_t = qn("w:t")
    tag_tab = qn("w:tab")
    tag_cr = qn("w:cr")
    tag_br = qn("w:br")
    tag_lrpb = qn("w:lastRenderedPageBreak")
    attr_type = qn("w:type")
    tag_fallback = "{http://schemas.openxmlformats.org/markup-compatibility/2006}Fallback"

    def _flush() -> None:
        nonlocal cur_break
        text = "".join(buf)
        buf.clear()
        if text or cur_break is not None:
            segments.append((cur_break, text))
            cur_break = None

    def _walk(node: Any) -> None:
        nonlocal cur_break
        for child in node:
            tag = child.tag
            if tag in (tag_ppr, tag_del, tag_instr, tag_fallback):
                continue
            if tag == tag_t:
                if child.text:
                    buf.append(child.text)
            elif tag == tag_tab:
                buf.append("\t")
            elif tag == tag_cr:
                buf.append("\n")
            elif tag == tag_br:
                if str(child.get(attr_type) or "").lower() == "page":
                    _flush()
                    cur_break = "explicit"
                else:
                    buf.append("\n")
            elif tag == tag_lrpb:
                _flush()
                if cur_break != "explicit":
                    cur_break = "rendered"
            else:
                _walk(child)

    _walk(p_elem)
    _flush()
    return segments


def _table_starts_with_page_break(tbl_elem: Any, qn) -> bool:
    """检测表格首行首格开头是否包含渲染/显式分页符。"""
    first_tr = tbl_elem.find(qn("w:tr"))
    if first_tr is None:
        return False
    first_tc = first_tr.find(qn("w:tc"))
    if first_tc is None:
        return False
    first_p = first_tc.find(qn("w:p"))
    if first_p is None:
        return False
    ppr = first_p.find(qn("w:pPr"))
    if _has_page_break_before(ppr, qn):
        return True
    for el in first_p.iter():
        if el.tag == qn("w:t") and el.text and el.text.strip():
            return False
        if el.tag == qn("w:lastRenderedPageBreak"):
            return True
        if el.tag == qn("w:br") and str(el.get(qn("w:type")) or "").lower() == "page":
            return True
    return False


class DocxParser:
    def _parse_ooxml(self, file_path: str) -> ParsedDocument:
        from docx import Document
        from docx.oxml.ns import qn
        from docx.table import Table
        from docx.text.paragraph import Paragraph

        doc = Document(file_path)
        pages: list[list[str]] = [[]]
        tables: list[dict[str, Any]] = []
        para_count = 0
        table_idx = 0
        pending_sect_break = False
        just_broke_page = False

        tag_p = qn("w:p")
        tag_tbl = qn("w:tbl")
        tag_sdt = qn("w:sdt")
        tag_sdt_content = qn("w:sdtContent")
        tag_ppr = qn("w:pPr")

        def _advance_page(*, explicit: bool) -> None:
            nonlocal just_broke_page
            if explicit:
                pages.append([])
                just_broke_page = True
            elif pages[-1] and not just_broke_page:
                pages.append([])
                just_broke_page = True

        def _flush_pending_sect_break() -> None:
            nonlocal pending_sect_break
            if pending_sect_break:
                _advance_page(explicit=False)
                pending_sect_break = False

        def _handle_paragraph(p_elem: Any) -> None:
            nonlocal para_count, pending_sect_break, just_broke_page
            para_count += 1
            para = Paragraph(p_elem, doc)
            ppr = p_elem.find(tag_ppr)
            br_before = _has_page_break_before(ppr, qn)
            sect_break_after = _has_section_page_break(ppr, qn)
            segments = _extract_paragraph_segments(p_elem, qn)

            _flush_pending_sect_break()
            if br_before:
                _advance_page(explicit=False)

            full_text = "".join(seg_txt for _, seg_txt in segments).strip()
            prefix = _resolve_heading_prefix(p_elem, para, full_text, qn) if full_text else ""
            prefix_applied = False

            for br_kind, seg_txt in segments:
                if br_kind == "explicit":
                    _advance_page(explicit=True)
                elif br_kind == "rendered":
                    _advance_page(explicit=False)

                cleaned = seg_txt.strip()
                if cleaned:
                    if prefix and not prefix_applied and not cleaned.startswith("#"):
                        pages[-1].append(f"{prefix}{cleaned}")
                        prefix_applied = True
                    else:
                        pages[-1].append(cleaned)
                    just_broke_page = False

            if sect_break_after:
                pending_sect_break = True

        def _handle_table(tbl_elem: Any) -> None:
            nonlocal table_idx, just_broke_page
            _flush_pending_sect_break()
            if _table_starts_with_page_break(tbl_elem, qn):
                _advance_page(explicit=False)

            tbl = Table(tbl_elem, doc)
            rows = _extract_table_rows(tbl)
            tables.append({
                "index": table_idx,
                "headers": rows[0] if rows else [],
                "rows": rows[1:] if len(rows) > 1 else [],
            })
            table_idx += 1
            md_table = _table_rows_to_markdown(rows)
            if md_table:
                pages[-1].append(md_table)
                just_broke_page = False

        def _walk_container(container: Any) -> None:
            for child in container.iterchildren():
                tag = child.tag
                if tag == tag_p:
                    _handle_paragraph(child)
                elif tag == tag_tbl:
                    _handle_table(child)
                elif tag == tag_sdt:
                    sdt_content = child.find(tag_sdt_content)
                    if sdt_content is not None:
                        _walk_container(sdt_content)
                    else:
                        _walk_container(child)
                elif tag == tag_sdt_content:
                    _walk_container(child)

        _walk_container(doc.element.body)

        while len(pages) > 1 and not pages[-1]:
            pages.pop()

        if not any(pages):
            return ParsedDocument(
                text="",
                tables=tables,
                images=[],
                metadata={
                    "paragraph_count": para_count or len(doc.paragraphs),
                    "table_count": len(tables),
                    "page_count": 0,
                    "page_estimated": False,
                    "has_page_anchors": False,
                    "parser": "python-docx",
                },
            )

        if len(pages) > 1:
            rendered_pages = [
                (f"[[P:{idx}]]\n" + "\n".join(pg)) if pg else f"[[P:{idx}]]"
                for idx, pg in enumerate(pages, start=1)
            ]
            full_text = "\n\n".join(rendered_pages)
            total_pages = len(pages)
            page_estimated = False
        else:
            full_text, total_pages, page_estimated = format_paged_blocks(
                pages[0],
                estimate_threshold=1200,
                target_page_chars=1000,
            )

        return ParsedDocument(
            text=full_text,
            tables=tables,
            images=[],
            metadata={
                "paragraph_count": para_count or len(doc.paragraphs),
                "table_count": len(tables),
                "page_count": total_pages,
                "page_estimated": page_estimated,
                "has_page_anchors": total_pages > 0,
                "parser": "python-docx",
            },
        )

    def parse(self, file_path: str) -> ParsedDocument:
        if detect_word_file_kind(file_path) == "ooxml":
            return self._parse_ooxml(file_path)
        return parse_legacy_word_document(file_path, self._parse_ooxml)
