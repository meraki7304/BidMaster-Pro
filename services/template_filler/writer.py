"""Word (.docx) 模板 100% 原格式无损回写器。

核心原则：
1. 永远基于原始上传的 `.docx` 模板副本进行原位替换写入，保留全部表格结构、边框、底纹、列宽、
   合并单元格、页眉页脚与段落对齐格式。
2. 表格单元格整格回写时继承原段落对齐与字体样式（原格无 run 时优先参考同行标签格字号，
   否则默认仿宋/宋体 10.5pt 黑字，绝不覆盖原格边框/底纹/合并属性）。
3. 段落及单元格内联占位（`____`、`{{...}}`、`【...】`、`标签：   `）按字符区间从后往前做
   run 级精准替换，完全保留同行前缀标签的加粗、字号、字体和其余正文。
4. `status == "unfilled"` 或空值字段保持模板原样不动。
"""
from __future__ import annotations

import logging
from collections import defaultdict
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from docx import Document
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Pt, RGBColor
from docx.table import _Cell
from docx.text.paragraph import Paragraph
from docx.text.run import Run

from services.template_filler.models import FilledField

logger = logging.getLogger(__name__)

DEFAULT_FONT_NAME = "宋体"
DEFAULT_FONT_SIZE_PT = 10.5
DEFAULT_TEXT_COLOR = RGBColor(0x00, 0x00, 0x00)


@dataclass
class _RunStyleSnapshot:
    font_name: str | None = None
    east_asia_font: str | None = None
    font_size: Any = None
    bold: bool | None = None
    italic: bool | None = None
    color_rgb: RGBColor | None = None


def _get_east_asia_font(run: Run) -> str | None:
    r_pr = run._r.find(qn("w:rPr"))
    if r_pr is None:
        return None
    r_fonts = r_pr.find(qn("w:rFonts"))
    if r_fonts is None:
        return None
    return r_fonts.get(qn("w:eastAsia"))


def _set_east_asia_font(run: Run, font_name: str) -> None:
    r_pr = run._r.get_or_add_rPr()
    r_fonts = r_pr.find(qn("w:rFonts"))
    if r_fonts is None:
        r_fonts = OxmlElement("w:rFonts")
        r_pr.insert(0, r_fonts)
    r_fonts.set(qn("w:eastAsia"), font_name)


def _snapshot_run_style(run: Run, *, keep_bold: bool = True) -> _RunStyleSnapshot:
    color_rgb = None
    try:
        if run.font.color is not None and run.font.color.rgb is not None:
            color_rgb = run.font.color.rgb
    except Exception:
        color_rgb = None
    return _RunStyleSnapshot(
        font_name=run.font.name,
        east_asia_font=_get_east_asia_font(run),
        font_size=run.font.size,
        bold=run.font.bold if keep_bold else False,
        italic=run.font.italic,
        color_rgb=color_rgb,
    )


def _apply_run_style(
    run: Run,
    snap: _RunStyleSnapshot | None,
    *,
    underline: bool | None = None,
) -> None:
    font_name = (snap.font_name if snap and snap.font_name else None) or (
        snap.east_asia_font if snap and snap.east_asia_font else None
    ) or DEFAULT_FONT_NAME
    east_asia = (snap.east_asia_font if snap and snap.east_asia_font else None) or font_name

    run.font.name = font_name
    _set_east_asia_font(run, east_asia)
    run.font.size = snap.font_size if (snap and snap.font_size is not None) else Pt(DEFAULT_FONT_SIZE_PT)

    if snap is not None and snap.bold is not None:
        run.font.bold = snap.bold
    if snap is not None and snap.italic is not None:
        run.font.italic = snap.italic
    if snap is not None and snap.color_rgb is not None:
        run.font.color.rgb = snap.color_rgb
    else:
        run.font.color.rgb = DEFAULT_TEXT_COLOR

    if underline is not None:
        run.underline = underline


def _pick_cell_style(cell: _Cell, fallback_cell: _Cell | None = None) -> _RunStyleSnapshot:
    """提取原单元格字体样式；若为空单元格，参考相邻标签格字号/字体但不继承加粗。"""
    for para in cell.paragraphs:
        for run in para.runs:
            if run.text or run.font.name or run.font.size is not None or _get_east_asia_font(run):
                return _snapshot_run_style(run, keep_bold=True)
    if fallback_cell is not None:
        for para in fallback_cell.paragraphs:
            for run in para.runs:
                if run.font.name or run.font.size is not None or _get_east_asia_font(run):
                    snap = _snapshot_run_style(run, keep_bold=False)
                    snap.color_rgb = DEFAULT_TEXT_COLOR
                    return snap
    return _RunStyleSnapshot(
        font_name=DEFAULT_FONT_NAME,
        east_asia_font=DEFAULT_FONT_NAME,
        font_size=Pt(DEFAULT_FONT_SIZE_PT),
        bold=False,
        color_rgb=DEFAULT_TEXT_COLOR,
    )


def _clear_paragraph_runs(para: Paragraph) -> None:
    """清空段落内的文本 run，完整保留段落属性 <w:pPr>（对齐、行距、缩进、样式）。"""
    p_elem = para._p
    for child in list(p_elem):
        if child.tag != qn("w:pPr"):
            p_elem.remove(child)


def _write_cell_value_preserving_format(
    cell: _Cell,
    value: str,
    *,
    fallback_cell: _Cell | None = None,
) -> None:
    """原位写入单元格文本，100% 保留单元格边框/底纹/列宽/合并属性与段落对齐样式。"""
    style_snap = _pick_cell_style(cell, fallback_cell=fallback_cell)
    lines = value.replace("\r\n", "\n").replace("\r", "\n").split("\n")

    if not cell.paragraphs:
        para = cell.add_paragraph()
        run = para.add_run(lines[0] if lines else "")
        _apply_run_style(run, style_snap)
        for line in lines[1:]:
            p_extra = cell.add_paragraph()
            p_extra.alignment = para.alignment
            r_extra = p_extra.add_run(line)
            _apply_run_style(r_extra, style_snap)
        return

    first_para = cell.paragraphs[0]
    first_alignment = first_para.alignment
    first_style = first_para.style

    # 清除多余的旧占位段落（保留首段及其 <w:pPr>）
    for extra_para in list(cell.paragraphs[1:]):
        extra_p_elem = extra_para._p
        parent = extra_p_elem.getparent()
        if parent is not None:
            parent.remove(extra_p_elem)

    _clear_paragraph_runs(first_para)
    first_run = first_para.add_run(lines[0] if lines else "")
    _apply_run_style(first_run, style_snap)

    for line in lines[1:]:
        new_para = cell.add_paragraph()
        new_para.alignment = first_alignment
        if first_style is not None:
            try:
                new_para.style = first_style
            except Exception:
                pass
        r = new_para.add_run(line)
        _apply_run_style(r, style_snap)


def _replace_paragraph_spans_preserving_runs(
    para: Paragraph,
    replacements: list[tuple[int, int, str, str]],
) -> None:
    """按字符起止区间 `(span_start, span_end, value, pattern_kind)` 在段落中精准替换。

    从后往前依次替换，确保同一段落有多个填空位时偏移量不失效，同时保留前缀标签与周围文字的 run 样式。
    """
    if not replacements:
        return

    # 按 span_start 降序排序，避免前序替换改变后续索引
    sorted_reps = sorted(replacements, key=lambda x: x[0], reverse=True)

    for span_start, span_end, value, pattern_kind in sorted_reps:
        runs = list(para.runs)
        if not runs:
            # 极端情况：段落无 run（如仅含纯文本 XML），直接追加
            run = para.add_run(value)
            _apply_run_style(run, None, underline=(pattern_kind in ("underline", "date_blank")))
            continue

        # 构建 run 字符区间映射
        run_spans: list[tuple[int, int, Run]] = []
        cursor = 0
        for r in runs:
            r_text = r.text or ""
            r_len = len(r_text)
            run_spans.append((cursor, cursor + r_len, r))
            cursor += r_len

        total_len = cursor
        if span_start < 0 or span_start > total_len:
            continue
        eff_end = min(max(span_end, span_start), total_len)

        # 场景 1：行尾冒号留空（如 "项目名称：   "）——保留冒号前样式，追加干净值 run
        if pattern_kind == "label_trailing_blank":
            # 清除 span_start 之后的尾部空白
            for r_start, r_end, r in run_spans:
                if r_end <= span_start:
                    continue
                if r_start >= span_start:
                    r.text = ""
                else:
                    r.text = (r.text or "")[: span_start - r_start]
            ref_style = _snapshot_run_style(runs[-1], keep_bold=False)
            new_run = para.add_run(value)
            _apply_run_style(new_run, ref_style, underline=False)
            continue

        # 场景 2：下划线 / Mustache / 方括号精准区间替换
        affected: list[tuple[int, int, Run]] = [
            (rs, re_, r)
            for rs, re_, r in run_spans
            if not (re_ <= span_start or rs >= eff_end)
        ]
        if not affected:
            # 零宽度边界回退
            ref_style = _snapshot_run_style(runs[-1], keep_bold=False)
            new_run = para.add_run(value)
            _apply_run_style(new_run, ref_style)
            continue

        first_rs, first_re, first_run = affected[0]
        last_rs, last_re, last_run = affected[-1]
        prefix_in_first = (first_run.text or "")[: max(0, span_start - first_rs)]
        suffix_in_last = (last_run.text or "")[max(0, eff_end - last_rs) :]

        if first_run is last_run:
            # 整个占位符落在单个 run 内部：
            # 若该 run 前后还有非占位标签文字（如 "投标人（盖章）：____" 在同一 run 中），
            # 直接在 run 内部精确替换对应片段以保持前缀原样式不被改动！
            first_run.text = f"{prefix_in_first}{value}{suffix_in_last}"
            if not prefix_in_first and not suffix_in_last and pattern_kind in ("underline", "date_blank"):
                first_run.underline = True
        else:
            # 跨多个 run：首 run 保留前缀 + 填入值，中间 run 清空，末 run 保留后缀
            if prefix_in_first:
                # 尽量把填入值放到第二个 run（即纯占位 run），不污染前缀 run 样式
                first_run.text = prefix_in_first
                second_run = affected[1][2]
                if second_run is last_run:
                    second_run.text = f"{value}{suffix_in_last}"
                else:
                    second_run.text = value
                    for _, _, mid_run in affected[2:-1]:
                        mid_run.text = ""
                    last_run.text = suffix_in_last
                if pattern_kind in ("underline", "date_blank") and not suffix_in_last:
                    second_run.underline = True
            else:
                first_run.text = value
                if pattern_kind in ("underline", "date_blank"):
                    first_run.underline = True
                for _, _, mid_run in affected[1:-1]:
                    mid_run.text = ""
                last_run.text = suffix_in_last


def _resolve_target_paragraph(doc: Document, anchor: dict[str, Any]) -> Paragraph | None:
    kind = str(anchor.get("kind") or "")
    p_idx = anchor.get("paragraph_index")
    if p_idx is None:
        return None
    p_idx = int(p_idx)

    if kind == "paragraph":
        container = str(anchor.get("container") or "body")
        if container == "body":
            if 0 <= p_idx < len(doc.paragraphs):
                return doc.paragraphs[p_idx]
            return None
        sec_idx = int(anchor.get("section_index") or 0)
        if not (0 <= sec_idx < len(doc.sections)):
            return None
        section = doc.sections[sec_idx]
        part = section.header if container == "header" else section.footer
        if part is not None and 0 <= p_idx < len(part.paragraphs):
            return part.paragraphs[p_idx]
        return None

    if kind == "table_cell_inline":
        t_idx = int(anchor.get("table_index", -1))
        r_idx = int(anchor.get("row_index", -1))
        c_idx = int(anchor.get("col_index", -1))
        if not (0 <= t_idx < len(doc.tables)):
            return None
        table = doc.tables[t_idx]
        if not (0 <= r_idx < len(table.rows)):
            return None
        row = table.rows[r_idx]
        if not (0 <= c_idx < len(row.cells)):
            return None
        cell = row.cells[c_idx]
        if 0 <= p_idx < len(cell.paragraphs):
            return cell.paragraphs[p_idx]
        return None

    return None


def write_filled_docx(
    original_docx_path: str | Path,
    output_docx_path: str | Path,
    fields: list[FilledField],
) -> Path:
    """基于原始 `.docx` 模板副本原位回写全部已填字段，输出格式 100% 无损的 `.docx`。"""
    doc = Document(str(original_docx_path))

    # 1. 按目标段落聚合内联占位替换（避免同一段落多个替换互相破坏字符偏移）
    inline_groups: dict[tuple[Any, ...], list[tuple[int, int, str, str]]] = defaultdict(list)
    inline_anchors: dict[tuple[Any, ...], dict[str, Any]] = {}

    # 2. 记录已写入的物理单元格 _tc（直接存底层元素引用而非 id()，避免 lxml 代理回收后地址复用误跳过）
    written_tcs: set[Any] = set()

    for fld in fields:
        if fld.status != "filled" or not str(fld.filled_value or "").strip():
            continue
        val = str(fld.filled_value).strip()
        anchor = fld.anchor or {}
        kind = str(anchor.get("kind") or "")

        if kind == "table_cell":
            t_idx = int(anchor.get("table_index", -1))
            r_idx = int(anchor.get("row_index", -1))
            c_idx = int(anchor.get("col_index", -1))
            if not (0 <= t_idx < len(doc.tables)):
                continue
            table = doc.tables[t_idx]
            if not (0 <= r_idx < len(table.rows)):
                continue
            row = table.rows[r_idx]
            if not (0 <= c_idx < len(row.cells)):
                continue
            cell = row.cells[c_idx]
            tc_elem = cell._tc
            if tc_elem in written_tcs:
                continue
            written_tcs.add(tc_elem)

            fallback_cell = row.cells[c_idx - 1] if c_idx > 0 else None
            if fallback_cell is not None and fallback_cell._tc == tc_elem:
                fallback_cell = None
            _write_cell_value_preserving_format(cell, val, fallback_cell=fallback_cell)

        elif kind in ("paragraph", "table_cell_inline"):
            span_start = anchor.get("span_start")
            span_end = anchor.get("span_end")
            if span_start is None or span_end is None:
                continue
            if kind == "paragraph":
                group_key: tuple[Any, ...] = (
                    "paragraph",
                    str(anchor.get("container") or "body"),
                    anchor.get("section_index"),
                    int(anchor.get("paragraph_index", -1)),
                )
            else:
                group_key = (
                    "table_cell_inline",
                    int(anchor.get("table_index", -1)),
                    int(anchor.get("row_index", -1)),
                    int(anchor.get("col_index", -1)),
                    int(anchor.get("paragraph_index", -1)),
                )
            inline_anchors[group_key] = anchor
            inline_groups[group_key].append(
                (int(span_start), int(span_end), val, str(anchor.get("pattern_kind") or "underline"))
            )

    for group_key, replacements in inline_groups.items():
        para = _resolve_target_paragraph(doc, inline_anchors[group_key])
        if para is not None:
            _replace_paragraph_spans_preserving_runs(para, replacements)

    out_path = Path(output_docx_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = out_path.with_suffix(".tmp.docx")
    doc.save(str(tmp_path))
    tmp_path.replace(out_path)
    return out_path
