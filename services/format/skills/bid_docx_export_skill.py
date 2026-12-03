"""投标文件 Word 导出技能。

把项目已生成正文的章节组装为 Word 文档（.docx）并按模板排版。
文档结构用 Title / Heading 1..5 样式标记，包含首页大标题、自动目录域（TOC）
与各章正文（支持 Markdown 表格、行内加粗、章节配图自动嵌入及重复章标题剔除）。
"""
from __future__ import annotations

import logging
import re
from datetime import datetime
from pathlib import Path
from typing import Any

from core.settings import get_settings
from core.skill_engine.base import Skill, SkillContext, SkillResult

logger = logging.getLogger(__name__)

_RE_DUP_PREFIX = re.compile(
    r"^(?:第[一二三四五六七八九十百千万\d]+[章节篇部分]\s*|[一二三四五六七八九十]+、\s*|\d+(?:\.\d+)*[\.．、\s]+)"
)
_RE_INLINE_FIG_PLACEHOLDER = re.compile(r"[\[【]插图(?:位置)?[：:]\s*([^\]】]+)[\]】]")
_RE_STANDALONE_FIG_PLACEHOLDER = re.compile(r"^[\[【]插图(?:位置)?(?:[：:]\s*([^\]】]*))?[\]】]$")

_EXTRA_TEMPLATE_ALIASES: dict[str, str] = {
    "military": "部队采购标书",
    "部队采购": "部队采购标书",
    "部队标书": "部队采购标书",
    "军队采购": "部队采购标书",
    "军队采购标书": "部队采购标书",
}

_NON_ILLUSTRATION_TITLE_KEYWORDS: tuple[str, ...] = (
    "封面",
    "扉页",
    "目录",
    "索引表",
    "评标索引",
    "评审索引",
    "资格审查索引",
    "内容索引",
    "投标函",
    "报价一览",
    "价格一览",
    "开标一览",
    "价格构成",
    "报价构成",
    "分项报价",
    "报价表",
    "报价说明",
    "报价文件",
    "价格文件",
    "偏离表",
    "响应表",
    "授权委托",
    "授权书",
    "法定代表人身份证明",
    "法人身份证明",
    "承诺书",
    "廉洁承诺",
    "保密承诺",
    "诚信承诺",
    "声明函",
    "无重大违法",
    "保证金",
    "营业执照",
    "开户许可",
    "资格证明",
    "资格审查",
    "资格文件",
    "资质证明",
    "信用记录",
    "完税",
    "社保",
    "审计报告",
)

_ILLUSTRATION_ALLOW_HINTS: tuple[str, ...] = (
    "技术方案",
    "实施方案",
    "架构",
    "系统设计",
    "总体设计",
    "部署方案",
    "施工组织",
    "运维方案",
    "培训方案",
    "应急方案",
    "应急保障",
    "质量保障",
    "售后服务",
    "安全方案",
    "网络拓扑",
    "流程图",
)


def normalize_export_template(raw_template: str | None) -> str:
    """规范化导出模板名称（兼容内置别名与部队采购标书别名）。"""
    from services.format.skills.docx_format_skill import normalize_template_name

    raw = (raw_template or "").strip()
    if not raw:
        return normalize_template_name(raw)
    mapped = _EXTRA_TEMPLATE_ALIASES.get(raw.lower(), _EXTRA_TEMPLATE_ALIASES.get(raw, raw))
    if mapped == "none":
        return "none"
    return normalize_template_name(mapped)


def _is_non_illustration_section(title: str) -> bool:
    """判断章节/小节是否属于封面、索引、报价或标准表单附件（严禁在其中插入 AI 章节配图）。"""
    clean = re.sub(r"\s+", "", (title or "").strip())
    if not clean:
        return False
    # 明确含技术/实施方案关键词的章节（如“附件8 总体技术方案”）允许在 [插图位置] 处插图
    if any(kw in clean for kw in _ILLUSTRATION_ALLOW_HINTS) and not any(
        hard in clean for hard in ("封面", "索引表", "偏离表", "报价表", "一览表", "构成表")
    ):
        return False
    return any(kw in clean for kw in _NON_ILLUSTRATION_TITLE_KEYWORDS)


def _normalize_export_text(text: str) -> str:
    """规范化易引发 PDF/Word 缺字方块（\ufffd）的特殊连字符与零宽字符。"""
    if not text:
        return ""
    return (
        text.replace("\u2010", "-")
        .replace("\u2011", "-")
        .replace("\u2012", "-")
        .replace("\u2212", "-")
        .replace("\u200b", "")
        .replace("\ufeff", "")
    )


def _style_run(run, name: str, size: float, bold: bool = False, color=None, en_font: str = "Times New Roman"):
    from docx.oxml.ns import qn
    from docx.shared import Pt, RGBColor

    run.font.name = en_font or name
    run.font.size = Pt(size)
    run.font.bold = bold
    run.font.color.rgb = color if color is not None else RGBColor(0, 0, 0)
    rPr = run._element.get_or_add_rPr()
    rFonts = rPr.get_or_add_rFonts()
    for theme_attr in ("w:eastAsiaTheme", "w:asciiTheme", "w:hAnsiTheme", "w:cstheme", "w:csTheme"):
        rFonts.attrib.pop(qn(theme_attr), None)
    rFonts.set(qn("w:eastAsia"), name)
    rFonts.set(qn("w:ascii"), en_font or name)
    rFonts.set(qn("w:hAnsi"), en_font or name)


def _clean_inline(text: str) -> str:
    """去掉 LLM 偶发残留的行内 Markdown 标记（反引号/加粗星号/链接）并规范化连字符"""
    text = _normalize_export_text(text)
    text = re.sub(r"!\[([^\]]*)\]\([^)]+\)", r"【插图】", text)
    text = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", text)
    return text.replace("**", "").replace("`", "")


def _add_runs_with_bold(p, text: str, font_name: str, size: float):
    """把 **加粗** 片段转成真正的粗体 run，其余为常规 run"""
    text = _normalize_export_text(text)
    for part in re.split(r"(\*\*[^*]+\*\*)", text):
        if not part:
            continue
        if part.startswith("**") and part.endswith("**") and len(part) >= 5:
            _style_run(p.add_run(_clean_inline(part[2:-2])), font_name, size, bold=True)
        else:
            _style_run(p.add_run(_clean_inline(part)), font_name, size)


def _normalize_title_for_cmp(title: str) -> str:
    t = re.sub(r"^[#*\s]+", "", (title or "").strip()).rstrip("*# ")
    t_no_prefix = _RE_DUP_PREFIX.sub("", t).strip()
    return re.sub(r"\s+", "", t_no_prefix or t)


def _is_duplicate_chapter_title(first_line: str, ch_title: str) -> bool:
    if not first_line or not ch_title:
        return False
    clean_line = _clean_inline(re.sub(r"^#+\s*", "", first_line.strip())).strip()
    clean_title = _clean_inline(ch_title.strip()).strip()
    if clean_line == clean_title:
        return True
    norm_line = _normalize_title_for_cmp(clean_line)
    norm_title = _normalize_title_for_cmp(clean_title)
    return bool(norm_line and norm_title and norm_line == norm_title and len(clean_line) <= len(clean_title) + 12)


def _neutralize_builtin_styles(doc):
    """清除 Word 内置 Title / Heading 样式自带的蓝色主题色和底边框，保证公文/标书黑字纯正"""
    from docx.oxml.ns import qn

    target_styles = ["Title"] + [f"Heading {i}" for i in range(1, 9)]
    for sname in target_styles:
        if sname not in doc.styles:
            continue
        style_el = doc.styles[sname].element
        pPr = style_el.find(qn("w:pPr"))
        if pPr is not None:
            pBdr = pPr.find(qn("w:pBdr"))
            if pBdr is not None:
                pPr.remove(pBdr)
        rPr = style_el.find(qn("w:rPr"))
        if rPr is not None:
            for tag in ("w:color", "w:spacing", "w:i", "w:iCs"):
                el = rPr.find(qn(tag))
                if el is not None:
                    rPr.remove(el)


def _enable_update_fields_on_open(doc):
    """写入 w:updateFields，使 Word / LibreOffice 打开或导出 PDF 时自动刷新目录页码与页码域"""
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn

    settings_el = doc.settings.element
    if settings_el.find(qn("w:updateFields")) is None:
        upd = OxmlElement("w:updateFields")
        upd.set(qn("w:val"), "true")
        settings_el.append(upd)


def _insert_toc_block(doc, chapters: list[tuple[str, str]]):
    """在文档标题下方插入目录标题与标准 Word TOC 自动目录域占位，全文生成/排版完成后由 populate_docx_toc 填充多级点线与页码。"""
    from docx.enum.text import WD_ALIGN_PARAGRAPH
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    from docx.shared import Pt

    toc_title = doc.add_paragraph()
    toc_title.alignment = WD_ALIGN_PARAGRAPH.CENTER
    toc_title.paragraph_format.space_before = Pt(12)
    toc_title.paragraph_format.space_after = Pt(12)
    toc_title.paragraph_format.first_line_indent = Pt(0)
    toc_title.paragraph_format.keep_with_next = True
    _style_run(toc_title.add_run("目  录"), "黑体", 16, bold=True)

    toc_p = doc.add_paragraph()
    toc_p.paragraph_format.first_line_indent = Pt(0)
    toc_p.paragraph_format.line_spacing = Pt(22)

    r_begin = toc_p.add_run()
    fld_begin = OxmlElement("w:fldChar")
    fld_begin.set(qn("w:fldCharType"), "begin")
    instr = OxmlElement("w:instrText")
    instr.set(qn("xml:space"), "preserve")
    instr.text = ' TOC \\o "1-3" \\h \\z \\u '
    fld_sep = OxmlElement("w:fldChar")
    fld_sep.set(qn("w:fldCharType"), "separate")
    r_begin._r.extend([fld_begin, instr, fld_sep])

    for idx, (ch_title, _) in enumerate(chapters):
        label = _normalize_export_text((ch_title or f"第{idx + 1}章").strip())
        if idx > 0:
            toc_p.add_run("\n")
        entry_run = toc_p.add_run(label)
        _style_run(entry_run, "宋体", 12, bold=False)

    r_end = toc_p.add_run()
    fld_end = OxmlElement("w:fldChar")
    fld_end.set(qn("w:fldCharType"), "end")
    r_end._r.append(fld_end)


def find_toc_sdt_element(doc):
    """定位 Word 标准目录内容控件 <w:sdt>（含 TOC 域指令）。"""
    from docx.oxml.ns import qn

    for child in doc.element.body:
        if child.tag == qn("w:sdt"):
            instrs = [el.text or "" for el in child.findall(".//" + qn("w:instrText"))]
            if any("TOC" in t.upper() for t in instrs):
                return child
    return None


def has_toc_block(doc) -> bool:
    return find_toc_sdt_element(doc) is not None or find_toc_paragraph_span(doc) is not None


def find_toc_paragraph_span(doc) -> tuple[int, int] | None:
    """定位文档中 Word TOC 复杂域覆盖的起止段落下标（兼容单段及多段嵌套 PAGEREF 域）。"""
    from docx.oxml.ns import qn

    paras = doc.paragraphs
    toc_start: int | None = None
    depth = 0
    last_toc_styled: int | None = None

    for idx, para in enumerate(paras):
        p_el = para._p
        if toc_start is None:
            instrs = [el.text or "" for el in p_el.findall(".//" + qn("w:instrText"))]
            if any("TOC" in t.upper() for t in instrs):
                toc_start = idx
                last_toc_styled = idx
                begins = sum(
                    1
                    for fc in p_el.findall(".//" + qn("w:fldChar"))
                    if fc.get(qn("w:fldCharType")) == "begin"
                )
                ends = sum(
                    1
                    for fc in p_el.findall(".//" + qn("w:fldChar"))
                    if fc.get(qn("w:fldCharType")) == "end"
                )
                depth = begins - ends
                if depth <= 0:
                    return (idx, idx)
        else:
            sname = (para.style.name if para.style is not None else "") or ""
            if sname.upper().startswith("TOC"):
                last_toc_styled = idx
            begins = sum(
                1
                for fc in p_el.findall(".//" + qn("w:fldChar"))
                if fc.get(qn("w:fldCharType")) == "begin"
            )
            ends = sum(
                1
                for fc in p_el.findall(".//" + qn("w:fldChar"))
                if fc.get(qn("w:fldCharType")) == "end"
            )
            depth += begins - ends
            if depth <= 0:
                return (toc_start, idx)

    if toc_start is not None:
        return (toc_start, last_toc_styled if last_toc_styled is not None else toc_start)
    return None


def _build_toc_rpr_xml(font_cn: str, font_en: str, size_pt: float, *, bold: bool):
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn

    rPr = OxmlElement("w:rPr")
    rFonts = OxmlElement("w:rFonts")
    rFonts.set(qn("w:eastAsia"), font_cn)
    rFonts.set(qn("w:ascii"), font_en or font_cn)
    rFonts.set(qn("w:hAnsi"), font_en or font_cn)
    rPr.append(rFonts)

    b_el = OxmlElement("w:b")
    b_el.set(qn("w:val"), "1" if bold else "0")
    b_cs = OxmlElement("w:bCs")
    b_cs.set(qn("w:val"), "1" if bold else "0")
    rPr.extend([b_el, b_cs])

    color = OxmlElement("w:color")
    color.set(qn("w:val"), "000000")
    rPr.append(color)

    sz_val = str(int(round(size_pt * 2)))
    sz = OxmlElement("w:sz")
    sz.set(qn("w:val"), sz_val)
    sz_cs = OxmlElement("w:szCs")
    sz_cs.set(qn("w:val"), sz_val)
    rPr.extend([sz, sz_cs])

    u = OxmlElement("w:u")
    u.set(qn("w:val"), "none")
    rPr.append(u)
    return rPr


def _ensure_toc_styles(doc, config: dict[str, Any] | None, right_tab_twips: int) -> dict[int, str]:
    """确保 styles.xml 中存在规范的 toc 1..3 样式（含右对齐点状制表位），支持用户在 Word 中 F9 刷新后保持版式。"""
    from docx.enum.style import WD_STYLE_TYPE
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn

    cfg = config or {}
    h1_font = str(cfg.get("h1_font") or "黑体")
    body_font = str(cfg.get("body_font") or "仿宋")
    use_en = bool(cfg.get("use_custom_english_font", True))
    en_font = str(cfg.get("english_font") or "Times New Roman") if use_en else ""
    h1_bold = bool(cfg.get("h1_bold", True))

    specs = {
        1: (h1_font, en_font or h1_font, 12.0, h1_bold, 0, 80, 40, 440),
        2: (body_font, en_font or body_font, 11.0, False, 360, 20, 20, 400),
        3: (body_font, en_font or body_font, 10.5, False, 720, 10, 20, 400),
    }

    style_ids: dict[int, str] = {}
    for lvl, (f_cn, f_en, sz_pt, is_bold, left_tw, bef_tw, aft_tw, line_tw) in specs.items():
        target_name = f"toc {lvl}"
        st = next((s for s in doc.styles if (s.name or "").lower() == target_name), None)
        if st is None:
            st = doc.styles.add_style(target_name, WD_STYLE_TYPE.PARAGRAPH)
            try:
                st.base_style = doc.styles["Normal"]
            except Exception:
                pass
        style_el = st.element
        pPr = style_el.find(qn("w:pPr"))
        if pPr is None:
            pPr = OxmlElement("w:pPr")
            style_el.append(pPr)
        for tag in ("w:tabs", "w:ind", "w:spacing"):
            old = pPr.find(qn(tag))
            if old is not None:
                pPr.remove(old)
        tabs = OxmlElement("w:tabs")
        tab = OxmlElement("w:tab")
        tab.set(qn("w:val"), "right")
        tab.set(qn("w:leader"), "dot")
        tab.set(qn("w:pos"), str(right_tab_twips))
        tabs.append(tab)
        pPr.append(tabs)

        spacing = OxmlElement("w:spacing")
        spacing.set(qn("w:before"), str(bef_tw))
        spacing.set(qn("w:after"), str(aft_tw))
        spacing.set(qn("w:line"), str(line_tw))
        spacing.set(qn("w:lineRule"), "exact")
        pPr.append(spacing)

        ind = OxmlElement("w:ind")
        ind.set(qn("w:left"), str(left_tw))
        ind.set(qn("w:firstLine"), "0")
        ind.set(qn("w:firstLineChars"), "0")
        pPr.append(ind)

        old_rpr = style_el.find(qn("w:rPr"))
        if old_rpr is not None:
            style_el.remove(old_rpr)
        style_el.append(_build_toc_rpr_xml(f_cn, f_en, sz_pt, bold=is_bold))
        style_ids[lvl] = st.style_id

    return style_ids


def _attach_heading_bookmark(p_el, bm_id: int, bm_name: str) -> None:
    """在标题段落写入确定性书签锚点，清除旧的 _TocBid_* 书签确保幂等。"""
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn

    removed_ids: set[str] = set()
    for bms in list(p_el.findall(qn("w:bookmarkStart"))):
        if (bms.get(qn("w:name")) or "").startswith("_TocBid_"):
            if bms.get(qn("w:id")) is not None:
                removed_ids.add(str(bms.get(qn("w:id"))))
            p_el.remove(bms)
    if removed_ids:
        for bme in list(p_el.findall(qn("w:bookmarkEnd"))):
            if str(bme.get(qn("w:id")) or "") in removed_ids:
                p_el.remove(bme)

    bm_start = OxmlElement("w:bookmarkStart")
    bm_start.set(qn("w:id"), str(bm_id))
    bm_start.set(qn("w:name"), bm_name)

    bm_end = OxmlElement("w:bookmarkEnd")
    bm_end.set(qn("w:id"), str(bm_id))

    pPr = p_el.find(qn("w:pPr"))
    if pPr is not None:
        insert_idx = list(p_el).index(pPr) + 1
        p_el.insert(insert_idx, bm_start)
    else:
        p_el.insert(0, bm_start)
    p_el.append(bm_end)


def populate_docx_toc(
    doc,
    config: dict[str, Any] | None = None,
    *,
    max_level: int = 3,
    exact_page_map: dict[str, int] | None = None,
    _sync_index: bool = True,
) -> int:
    """扫描正文中 1~max_level 级标题，生成多级缩进、内部书签超链接、点状引导符与逻辑页码的规范 Word 目录。"""
    import math
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    from docx.table import Table
    from docx.text.paragraph import Paragraph

    body = doc.element.body
    toc_sdt = find_toc_sdt_element(doc)
    span = None if toc_sdt is not None else find_toc_paragraph_span(doc)
    if toc_sdt is None and span is None:
        return 0

    paras = doc.paragraphs
    if toc_sdt is not None:
        start_anchor_el = toc_sdt
        end_anchor_el = toc_sdt
    else:
        assert span is not None
        start_anchor_el = paras[span[0]]._p
        end_anchor_el = paras[span[1]]._p

    cfg = config or {}
    last_sec = doc.sections[-1]
    page_w_cm = 21.0 if cfg.get("force_a4", True) else float(last_sec.page_width.cm or 21.0)
    page_h_cm = 29.7 if cfg.get("force_a4", True) else float(last_sec.page_height.cm or 29.7)
    margin_l = float(cfg.get("margin_left", last_sec.left_margin.cm if last_sec.left_margin else 2.5))
    margin_r = float(cfg.get("margin_right", last_sec.right_margin.cm if last_sec.right_margin else 2.5))
    margin_t = float(cfg.get("margin_top", last_sec.top_margin.cm if last_sec.top_margin else 2.6))
    margin_b = float(cfg.get("margin_bottom", last_sec.bottom_margin.cm if last_sec.bottom_margin else 2.2))

    usable_w_cm = max(10.0, page_w_cm - margin_l - margin_r)
    usable_h_pt = max(420.0, (page_h_cm - margin_t - margin_b) * 28.3465)
    right_tab_twips = int(round(usable_w_cm * 566.93))

    body_size = float(cfg.get("body_size", 12) or 12)
    body_line_h = float(cfg.get("line_spacing", 25) or 25)
    table_line_h = float(cfg.get("table_line_spacing", 19) or 19)
    chars_per_line = max(24.0, (usable_w_cm * 28.3465) / max(body_size, 9.0))

    fmt_helper = None
    has_cn_headings = False
    if config is None:
        try:
            from services.format.skills.docx_format_skill import DocxFormatSkill

            fmt_helper = DocxFormatSkill()
            has_cn_headings = fmt_helper._doc_has_chinese_headings(doc)
        except Exception:
            fmt_helper = None

    body_children = list(body)
    try:
        after_toc_pos = body_children.index(end_anchor_el) + 1
    except ValueError:
        return 0

    entries: list[tuple[int, str, str, int]] = []
    page_num = 1
    used_h_pt = 0.0
    body_started = False
    bm_seq = 1000

    for child in body_children[after_toc_pos:]:
        tag = child.tag
        if tag == qn("w:p"):
            para = Paragraph(child, doc)
            p_pr = child.find(qn("w:pPr"))
            has_sect_break = p_pr is not None and p_pr.find(qn("w:sectPr")) is not None
            txt = _normalize_export_text((para.text or "").strip())
            has_drawing = bool(child.findall(".//" + qn("w:drawing")))

            if not txt and not has_drawing:
                if has_sect_break and body_started:
                    page_num += 1
                    used_h_pt = 0.0
                continue

            if bool(para.paragraph_format.page_break_before) and body_started and used_h_pt > 0.0:
                page_num += 1
                used_h_pt = 0.0

            body_started = True
            lvl: int | None = None
            sname = (para.style.name if para.style is not None else "") or ""
            m_h = re.match(r"^Heading\s+(\d+)$", sname) or re.match(r"^标题\s*(\d+)$", sname)
            if m_h:
                lvl = int(m_h.group(1))
            elif fmt_helper is not None and txt:
                lbl = fmt_helper._detect_para_label(
                    para,
                    txt,
                    heading_shift=1,
                    config={"_has_chinese_headings": has_cn_headings},
                )
                if lbl.startswith("h") and lbl[1:].isdigit():
                    lvl = int(lbl[1:])

            if lvl is not None and 1 <= lvl <= max_level and txt:
                bm_seq += 1
                bm_name = f"_TocBid_{bm_seq}"
                _attach_heading_bookmark(child, bm_seq, bm_name)
                est_pg = (
                    int(exact_page_map[bm_name])
                    if (exact_page_map and bm_name in exact_page_map)
                    else page_num
                )
                entries.append((lvl, txt, bm_name, max(1, est_pg)))

            if has_drawing:
                img_h = 210.0
                if used_h_pt + img_h > usable_h_pt and used_h_pt > 40.0:
                    page_num += 1
                    used_h_pt = img_h
                else:
                    used_h_pt += img_h
            else:
                cjk_units = sum(1.0 if ord(ch) > 127 else 0.55 for ch in txt)
                if lvl is None:
                    cjk_units += 2.0
                n_lines = max(1, int(math.ceil(cjk_units / chars_per_line)))
                sp_before = float(para.paragraph_format.space_before.pt) if para.paragraph_format.space_before else (8.0 if lvl else 0.0)
                sp_after = float(para.paragraph_format.space_after.pt) if para.paragraph_format.space_after else (6.0 if lvl else 0.0)
                para_h = n_lines * body_line_h + sp_before + sp_after
                if used_h_pt + para_h > usable_h_pt:
                    overflow = (used_h_pt + para_h) - usable_h_pt
                    extra_pages = max(1, int(math.ceil(overflow / usable_h_pt)))
                    page_num += extra_pages
                    used_h_pt = overflow % usable_h_pt
                else:
                    used_h_pt += para_h

            if has_sect_break:
                page_num += 1
                used_h_pt = 0.0

        elif tag == qn("w:tbl"):
            body_started = True
            tbl = Table(child, doc)
            col_cnt = max(1, len(tbl.columns))
            col_chars = max(4.0, (chars_per_line - col_cnt * 1.2) / col_cnt)
            for r_idx, row in enumerate(tbl.rows):
                max_row_lines = 1
                for cell in row.cells:
                    ct = (cell.text or "").strip()
                    if ct:
                        cu = sum(1.0 if ord(ch) > 127 else 0.55 for ch in ct)
                        max_row_lines = max(max_row_lines, int(math.ceil(cu / col_chars)))
                row_h = max(18.5, max_row_lines * table_line_h + 6.0)
                if used_h_pt + row_h > usable_h_pt:
                    page_num += 1
                    # 跨页重复表头占一行高度
                    used_h_pt = row_h + (24.0 if r_idx > 0 else 0.0)
                else:
                    used_h_pt += row_h

    if not entries:
        return 0

    # 单节模式下页码从首页连续计数（不重置为 1），需加上目录自身占用的页数偏移
    if len(doc.sections) <= 1 and not exact_page_map:
        toc_pages = max(1, int(math.ceil((len(entries) * 20.5 + 100.0) / usable_h_pt)))
        entries = [(lvl, t_txt, bm, pg + toc_pages) for lvl, t_txt, bm, pg in entries]

    style_ids = _ensure_toc_styles(doc, cfg, right_tab_twips)
    h1_font = str(cfg.get("h1_font") or "黑体")
    body_font = str(cfg.get("body_font") or "仿宋")
    use_en = bool(cfg.get("use_custom_english_font", True))
    en_font = str(cfg.get("english_font") or "Times New Roman") if use_en else ""
    h1_bold = bool(cfg.get("h1_bold", True))

    lvl_specs = {
        1: (h1_font, en_font or h1_font, 12.0, h1_bold, 0, 80, 40, 440),
        2: (body_font, en_font or body_font, 11.0, False, 360, 20, 20, 400),
        3: (body_font, en_font or body_font, 10.5, False, 720, 10, 20, 400),
    }

    preserved_sect_pr = None
    if toc_sdt is None and span is not None:
        end_ppr = end_anchor_el.find(qn("w:pPr"))
        if end_ppr is not None:
            sp = end_ppr.find(qn("w:sectPr"))
            if sp is not None:
                end_ppr.remove(sp)
                preserved_sect_pr = sp

    insert_pos = list(body).index(start_anchor_el)
    sdt_el = OxmlElement("w:sdt")
    sdt_pr = OxmlElement("w:sdtPr")
    doc_part_obj = OxmlElement("w:docPartObj")
    doc_part_gal = OxmlElement("w:docPartGallery")
    doc_part_gal.set(qn("w:val"), "Table of Contents")
    doc_part_obj.append(doc_part_gal)
    doc_part_obj.append(OxmlElement("w:docPartUnique"))
    sdt_pr.append(doc_part_obj)
    sdt_el.append(sdt_pr)
    sdt_content = OxmlElement("w:sdtContent")
    sdt_el.append(sdt_content)
    new_p_els = []

    for idx, (lvl, title_txt, bm_name, pg_no) in enumerate(entries):
        f_cn, f_en, sz_pt, is_bold, left_tw, bef_tw, aft_tw, line_tw = lvl_specs.get(lvl, lvl_specs[3])
        p_el = OxmlElement("w:p")
        pPr = OxmlElement("w:pPr")

        pStyle = OxmlElement("w:pStyle")
        pStyle.set(qn("w:val"), style_ids.get(lvl, style_ids[3]))
        pPr.append(pStyle)

        tabs = OxmlElement("w:tabs")
        tab = OxmlElement("w:tab")
        tab.set(qn("w:val"), "right")
        tab.set(qn("w:leader"), "dot")
        tab.set(qn("w:pos"), str(right_tab_twips))
        tabs.append(tab)
        pPr.append(tabs)

        spacing = OxmlElement("w:spacing")
        spacing.set(qn("w:before"), str(bef_tw))
        spacing.set(qn("w:after"), str(aft_tw))
        spacing.set(qn("w:line"), str(line_tw))
        spacing.set(qn("w:lineRule"), "exact")
        pPr.append(spacing)

        ind = OxmlElement("w:ind")
        ind.set(qn("w:left"), str(left_tw))
        ind.set(qn("w:firstLine"), "0")
        ind.set(qn("w:firstLineChars"), "0")
        pPr.append(ind)
        p_el.append(pPr)

        if idx == 0:
            r_beg = OxmlElement("w:r")
            fld_begin = OxmlElement("w:fldChar")
            fld_begin.set(qn("w:fldCharType"), "begin")
            instr = OxmlElement("w:instrText")
            instr.set(qn("xml:space"), "preserve")
            instr.text = ' TOC \\o "1-3" \\h \\z \\u '
            fld_sep = OxmlElement("w:fldChar")
            fld_sep.set(qn("w:fldCharType"), "separate")
            r_beg.extend([fld_begin, instr, fld_sep])
            p_el.append(r_beg)

        hl = OxmlElement("w:hyperlink")
        hl.set(qn("w:anchor"), bm_name)
        hl.set(qn("w:history"), "1")

        r_title = OxmlElement("w:r")
        r_title.append(_build_toc_rpr_xml(f_cn, f_en, sz_pt, bold=is_bold))
        t_title = OxmlElement("w:t")
        t_title.set(qn("xml:space"), "preserve")
        t_title.text = title_txt
        r_title.append(t_title)
        hl.append(r_title)

        r_tab = OxmlElement("w:r")
        r_tab.append(_build_toc_rpr_xml(f_cn, f_en, sz_pt, bold=False))
        r_tab.append(OxmlElement("w:tab"))
        hl.append(r_tab)

        r_pg = OxmlElement("w:r")
        r_pg.append(_build_toc_rpr_xml(f_cn, f_en, sz_pt, bold=False))
        t_pg = OxmlElement("w:t")
        t_pg.text = str(pg_no)
        r_pg.append(t_pg)
        hl.append(r_pg)

        p_el.append(hl)

        if idx == len(entries) - 1:
            r_end = OxmlElement("w:r")
            fld_end = OxmlElement("w:fldChar")
            fld_end.set(qn("w:fldCharType"), "end")
            r_end.append(fld_end)
            p_el.append(r_end)

        sdt_content.append(p_el)
        new_p_els.append(p_el)

    body.insert(insert_pos, sdt_el)

    if preserved_sect_pr is not None:
        sec_p = OxmlElement("w:p")
        sec_ppr = OxmlElement("w:pPr")
        sec_ppr.append(preserved_sect_pr)
        sec_p.append(sec_ppr)
        body.insert(insert_pos + 1, sec_p)

    if toc_sdt is not None:
        if toc_sdt.getparent() is body:
            body.remove(toc_sdt)
    elif span is not None:
        for old_idx in range(span[0], span[1] + 1):
            old_el = paras[old_idx]._p
            if old_el.getparent() is body:
                body.remove(old_el)

    # 目录与书签定型后，同步回填文档内全部内容索引表 / 评标索引表 / 资格审查索引表的章节号与 PAGEREF 页码域
    if _sync_index:
        try:
            populate_docx_index_tables(doc, config=config, exact_page_map=exact_page_map)
        except Exception as idx_err:
            logger.debug(f"[导出Word] 目录刷新后同步索引表跳过: {idx_err}")

    return len(entries)


def update_docx_toc_page_numbers(doc, page_numbers_by_index: list[int]) -> bool:
    """用真实排版测量出的精确逻辑页码回填到 Word 目录条目的页码 run，并同步表格内 PAGEREF 缓存页码，返回是否发生变更。"""
    from docx.oxml.ns import qn

    toc_sdt = find_toc_sdt_element(doc)
    toc_p_els: list[Any] = []
    if toc_sdt is not None:
        sc = toc_sdt.find(qn("w:sdtContent"))
        if sc is not None:
            toc_p_els = list(sc.findall(qn("w:p")))
    else:
        span = find_toc_paragraph_span(doc)
        if span is not None:
            toc_p_els = [p._p for p in doc.paragraphs[span[0] : span[1] + 1]]

    if not toc_p_els or len(toc_p_els) != len(page_numbers_by_index):
        return False

    changed = False
    bm_to_page: dict[str, int] = {}
    for p_el, exact_pg in zip(toc_p_els, page_numbers_by_index):
        hl = p_el.find(qn("w:hyperlink"))
        target_container = hl if hl is not None else p_el
        anchor = hl.get(qn("w:anchor")) if hl is not None else None
        pg_int = max(1, int(exact_pg))
        if anchor:
            bm_to_page[str(anchor)] = pg_int
        t_els = target_container.findall(".//" + qn("w:t"))
        if not t_els:
            continue
        pg_t = t_els[-1]
        new_val = str(pg_int)
        if (pg_t.text or "").strip() != new_val:
            pg_t.text = new_val
            changed = True

    if bm_to_page and _sync_table_pageref_cached_pages(doc, bm_to_page):
        changed = True
    return changed


def _sync_table_pageref_cached_pages(doc, bm_to_page: dict[str, int]) -> bool:
    """将精确页码同步到表格中已存在的 PAGEREF <bookmark> 域缓存文本，确保无域计算器的 PDF 渲染也准确。"""
    from docx.oxml.ns import qn

    changed = False
    pageref_re = re.compile(r"\bPAGEREF\s+([^\s\\]+)", re.IGNORECASE)
    for tbl in doc.tables:
        seen_tcs: set[Any] = set()
        for row in tbl.rows:
            for cell in row.cells:
                tc_elem = cell._tc
                if tc_elem in seen_tcs:
                    continue
                seen_tcs.add(tc_elem)
                for para in cell.paragraphs:
                    in_field = False
                    seen_separate = False
                    cur_bm: str | None = None
                    for r_el in para._p.findall(qn("w:r")):
                        for child in r_el:
                            ctag = child.tag
                            if ctag == qn("w:fldChar"):
                                ftype = child.get(qn("w:fldCharType"))
                                if ftype == "begin":
                                    in_field = True
                                    seen_separate = False
                                    cur_bm = None
                                elif ftype == "separate":
                                    seen_separate = True
                                elif ftype == "end":
                                    in_field = False
                                    seen_separate = False
                                    cur_bm = None
                            elif ctag == qn("w:instrText") and in_field and not seen_separate:
                                m = pageref_re.search(child.text or "")
                                if m:
                                    cur_bm = m.group(1)
                            elif ctag == qn("w:t") and in_field and seen_separate and cur_bm:
                                if cur_bm in bm_to_page:
                                    new_txt = str(bm_to_page[cur_bm])
                                    if (child.text or "").strip() != new_txt:
                                        child.text = new_txt
                                        changed = True
    return changed


_INDEX_STOP_WORDS: frozenset[str] = frozenset({
    "投标", "投标人", "投标文件", "响应", "响应文件", "招标", "招标文件", "采购", "采购人",
    "项目", "文件", "材料", "资料", "证明", "证明材料", "复印件", "扫描件", "原件", "加盖",
    "公章", "单位", "提供", "具有", "具备", "满足", "符合", "要求", "条款", "内容", "情况",
    "说明", "相关", "有效", "详见", "参见", "本册", "以下", "如下", "以及", "及其", "或者",
    "评分", "评审", "标准", "细则", "因素", "要素", "指标", "分值", "得分", "备注", "序号",
    "完全", "响应情况", "偏离", "无偏离", "正偏离", "负偏离", "是否", "确认",
})

_INDEX_TRIVIAL_CELL_VALUES: frozenset[str] = frozenset({
    "是", "否", "有", "无", "具备", "满足", "符合", "响应", "完全响应", "完全满足",
    "无偏离", "正偏离", "负偏离", "合格", "通过", "√", "✓", "☑", "—", "-", "/", "略",
})

_RE_INDEX_SELF_SECTION = re.compile(
    r"(?:索引表|索引目录|评审索引|评标索引|资格审查索引|内容索引|响应索引|评分索引|偏离索引|封面|扉页|^目\s*录$)"
)
_RE_HDR_PAGE_CUE = re.compile(r"(?:页码|所在页|对应页|起止页|页次|页数|响应页|投标页|文件页|^页$)")
_RE_HDR_PAGE_EXCLUDE = re.compile(r"(?:网页|首页|主页|分页)")
_RE_HDR_COMBINED_CUE = re.compile(r"(?:章节|位置|证明|材料|索引|内容|响应|名称|文件|对应)")
_RE_HDR_CHAPTER_CUE = re.compile(
    r"(?:所在章节|对应章节|响应章节|章节号|章节名称|章节位置|响应位置|对应位置|所在位置|章节索引|响应索引|索引位置|内容索引|投标文件对应|^位置$|^索引$|^章节$)"
)
_RE_HDR_CHAPTER_EXCLUDE = re.compile(r"(?:^序号$|^编号$|^索引号$|^项目编号$|^条款号$|^条款编号$)")
_RE_INDEX_SUMMARY_ROW = re.compile(r"^(?:合计|总计|小计|总分|注[：:]|说明[：:])")
_RE_INDEX_SEQ_ONLY = re.compile(r"^(?:\d+(?:\.\d+)*|[（(]?\d+[）)]|[一二三四五六七八九十]+|[A-Za-z]\d?)$")
_RE_INDEX_PLACEHOLDER_NOISE = re.compile(
    r"(?:【[^】]*待补[^】]*】|\[[^\]]*待补[^\]]*\]|【待填[^】]*】|\[待填[^\]]*\]"
    r"|待补充|待填写|待填写页码|待填|待定|待核对|待确认|自动生成"
    r"|[（(]\s*(?:详见|见)?\s*第\s*[XxNn？?\d\-~—]*\s*页\s*[）)]"
    r"|(?:详见|见)?\s*第\s*[XxNn？?]+\s*[章节页]"
    r"|(?:详见|见)?\s*第\s*\d+\s*(?:[-~—]\s*\d+\s*)?页"
    r"|\b[Pp]\.?\s*(?:\d+|[XxNn]+)(?:\s*[-~—]\s*\d+)?\b"
    r"|^[—\-_/\\\.·…\s无略]+$)"
)
_RE_HEADING_PREFIX_TAG = re.compile(
    r"^(第[一二三四五六七八九十百千万\d]+[章节篇部分]|附件\s*[一二三四五六七八九十\d]+|格式\s*[一二三四五六七八九十\d]+|[一二三四五六七八九十]+、|[（(][一二三四五六七八九十\d]+[）)]|\d+(?:\.\d+)*[\.．、]?)"
)


def _collect_existing_bookmark_state(doc) -> tuple[int, set[str]]:
    """扫描文档现有全部书签，返回最大数字 ID（不低于 1999）与已占用书签名集合。"""
    from docx.oxml.ns import qn

    max_id = 1999
    names: set[str] = set()
    for bms in doc.element.body.findall(".//" + qn("w:bookmarkStart")):
        raw_id = bms.get(qn("w:id"))
        if raw_id is not None and str(raw_id).isdigit():
            max_id = max(max_id, int(raw_id))
        nm = (bms.get(qn("w:name")) or "").strip()
        if nm:
            names.add(nm)
    return max_id, names


def _get_existing_heading_bookmark(p_el) -> str | None:
    """获取标题段落上已有的有效 Word 书签名（优先复用 _TocBid_* / _IdxBid_*，忽略 _GoBack）。"""
    from docx.oxml.ns import qn

    fallback: str | None = None
    for bms in p_el.findall(qn("w:bookmarkStart")):
        nm = (bms.get(qn("w:name")) or "").strip()
        if not nm or nm == "_GoBack":
            continue
        if nm.startswith("_TocBid_") or nm.startswith("_IdxBid_"):
            return nm
        if fallback is None:
            fallback = nm
    return fallback


def _attach_index_bookmark(p_el, bm_id: int, bm_name: str) -> None:
    """为尚无书签的标题段落写入唯一 Word 书签，不破坏任何已有书签。"""
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn

    bm_start = OxmlElement("w:bookmarkStart")
    bm_start.set(qn("w:id"), str(bm_id))
    bm_start.set(qn("w:name"), bm_name)

    bm_end = OxmlElement("w:bookmarkEnd")
    bm_end.set(qn("w:id"), str(bm_id))

    pPr = p_el.find(qn("w:pPr"))
    if pPr is not None:
        insert_idx = list(p_el).index(pPr) + 1
        p_el.insert(insert_idx, bm_start)
    else:
        p_el.insert(0, bm_start)
    p_el.append(bm_end)


def _append_pageref_field(
    paragraph,
    bookmark_name: str,
    display_page: int,
    *,
    font_name: str = "仿宋",
    font_size: float = 10.5,
    en_font: str = "Times New Roman",
) -> None:
    """向段落追加标准 Word 复杂域：PAGEREF <bookmark_name> \\h（含估算页码缓存文本）。"""
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn

    r_begin = paragraph.add_run()
    _style_run(r_begin, font_name, font_size, en_font=en_font)
    fld_begin = OxmlElement("w:fldChar")
    fld_begin.set(qn("w:fldCharType"), "begin")
    r_begin._r.append(fld_begin)

    r_instr = paragraph.add_run()
    _style_run(r_instr, font_name, font_size, en_font=en_font)
    instr = OxmlElement("w:instrText")
    instr.set(qn("xml:space"), "preserve")
    instr.text = f" PAGEREF {bookmark_name} \\h "
    r_instr._r.append(instr)

    r_sep = paragraph.add_run()
    _style_run(r_sep, font_name, font_size, en_font=en_font)
    fld_sep = OxmlElement("w:fldChar")
    fld_sep.set(qn("w:fldCharType"), "separate")
    r_sep._r.append(fld_sep)

    r_val = paragraph.add_run(str(max(1, int(display_page))))
    _style_run(r_val, font_name, font_size, en_font=en_font)

    r_end = paragraph.add_run()
    _style_run(r_end, font_name, font_size, en_font=en_font)
    fld_end = OxmlElement("w:fldChar")
    fld_end.set(qn("w:fldCharType"), "end")
    r_end._r.append(fld_end)


def _is_index_section_title(title: str) -> bool:
    clean = re.sub(r"\s+", "", (title or "").strip())
    if not clean:
        return False
    return bool(_RE_INDEX_SELF_SECTION.search(clean))


def _dedup_row_cells(row) -> list[tuple[int, Any]]:
    """按底层 <w:tc> 去重返回行内有效单元格 (col_idx, cell)，正确处理合并单元格。"""
    result: list[tuple[int, Any]] = []
    seen_tcs: set[Any] = set()
    for ci, cell in enumerate(row.cells):
        tc_elem = cell._tc
        if tc_elem in seen_tcs:
            continue
        seen_tcs.add(tc_elem)
        result.append((ci, cell))
    return result


def _classify_index_table(table) -> dict[str, Any] | None:
    """识别内容索引表/评标索引表/资格审查索引表/偏离与响应索引表，返回表头行号及目标列索引。"""
    if len(table.rows) < 2:
        return None

    # 兼容首行是全表合并标题行（如“资格审查索引表”），第 2 行才是真正列头的表格
    row0_cells = _dedup_row_cells(table.rows[0])
    row0_non_empty = [re.sub(r"\s+", "", (c.text or "").strip()) for _, c in row0_cells if (c.text or "").strip()]
    header_row_idx = 0
    if len(row0_non_empty) <= 1 and len(table.rows) >= 3:
        header_row_idx = 1

    header_cells = _dedup_row_cells(table.rows[header_row_idx])
    if len(header_cells) < 2:
        return None

    col_headers: dict[int, str] = {}
    combined_cols: list[int] = []
    page_cols: list[int] = []
    chapter_cols: list[int] = []

    for ci, cell in header_cells:
        raw_h = _normalize_export_text((cell.text or "").strip())
        h = re.sub(r"\s+", "", raw_h)
        col_headers[ci] = h
        if not h or len(h) > 28:
            continue
        has_page = bool(_RE_HDR_PAGE_CUE.search(h)) and not bool(_RE_HDR_PAGE_EXCLUDE.search(h))
        has_combined_loc = bool(_RE_HDR_COMBINED_CUE.search(h))
        is_chapter = bool(_RE_HDR_CHAPTER_CUE.search(h)) and not bool(_RE_HDR_CHAPTER_EXCLUDE.search(h))

        if has_page and has_combined_loc:
            combined_cols.append(ci)
        elif has_page:
            page_cols.append(ci)
        elif is_chapter:
            chapter_cols.append(ci)

    if not combined_cols and not page_cols and not chapter_cols:
        return None

    chapter_col = chapter_cols[0] if chapter_cols else None
    page_col = page_cols[0] if page_cols else None
    combined_col = combined_cols[0] if combined_cols else None

    # 若仅有“响应位置/索引”类列且无单独页码列，将该列作为合并列写入“章节（第 PAGEREF 页）”
    if combined_col is None and page_col is None and chapter_col is not None:
        ch_hdr = col_headers.get(chapter_col, "")
        if any(k in ch_hdr for k in ("位置", "索引")):
            combined_col = chapter_col
            chapter_col = None

    return {
        "header_row_idx": header_row_idx,
        "chapter_col": chapter_col,
        "page_col": page_col,
        "combined_col": combined_col,
        "col_headers": col_headers,
    }


def _strip_index_placeholders(text: str) -> str:
    cleaned = _normalize_export_text((text or "").strip())
    if not cleaned:
        return ""
    cleaned = _RE_INDEX_PLACEHOLDER_NOISE.sub(" ", cleaned)
    cleaned = re.sub(r"^[\s，,、；;：:（）()\[\]【】\-—/]+|[\s，,、；;：:（）()\[\]【】\-—/]+$", "", cleaned)
    return cleaned.strip()


def _index_bigrams(text: str) -> set[str]:
    clean = re.sub(r"[^\u4e00-\u9fffA-Za-z0-9]+", "", (text or "").lower())
    if len(clean) < 2:
        return {clean} if clean else set()
    return {
        clean[i : i + 2]
        for i in range(len(clean) - 1)
        if clean[i : i + 2] not in _INDEX_STOP_WORDS
    }


def _index_keywords(text: str) -> list[str]:
    raw = _normalize_export_text((text or "").strip())
    if not raw:
        return []
    tokens: list[str] = []
    seen: set[str] = set()
    try:
        from services.check.skills._passage_matcher import extract_query_keywords

        for kw in extract_query_keywords([raw], max_keywords=20):
            k = kw.strip().lower()
            if len(k) >= 2 and k not in _INDEX_STOP_WORDS and k not in seen:
                seen.add(k)
                tokens.append(k)
    except Exception:
        pass

    # 补充英文/标准代号与中文连续词段
    for m in re.finditer(r"[A-Za-z][A-Za-z0-9/_-]{1,20}|[\u4e00-\u9fff]{2,12}", raw):
        tok = m.group(0).strip().lower()
        if len(tok) >= 2 and tok not in _INDEX_STOP_WORDS and tok not in seen:
            seen.add(tok)
            tokens.append(tok)
    return tokens[:24]


def _score_index_row_to_heading(
    query_parts: list[str],
    cell_hint: str,
    heading: dict[str, Any],
) -> float:
    raw_title = str(heading.get("raw_title") or "")
    clean_title = str(heading.get("clean_title") or raw_title)
    body_snippet = str(heading.get("body_snippet") or "")
    parent_title = str(heading.get("parent_title") or "")

    title_l = raw_title.lower()
    clean_l = clean_title.lower()
    body_l = body_snippet.lower()
    parent_l = parent_title.lower()

    score = 0.0
    title_hit = False

    # 1) 优先对齐目标单元格已有的部分章节文字（如“营业执照”、“第三章”、“2.1 系统架构”）
    if cell_hint and len(cell_hint) >= 2:
        hint_l = cell_hint.lower()
        hint_norm = _normalize_title_for_cmp(cell_hint).lower()
        title_norm = _normalize_title_for_cmp(raw_title).lower()

        if hint_l == title_l or (hint_norm and title_norm and hint_norm == title_norm):
            score += 60.0
            title_hit = True
        elif (hint_norm and title_norm and (hint_norm in title_norm or title_norm in hint_norm)) or (
            len(hint_l) >= 2 and (hint_l in title_l or (len(clean_l) >= 2 and clean_l in hint_l))
        ):
            score += 34.0
            title_hit = True

        # 显式前缀编号对齐（如“附件3”、“第2章”、“2.1”）
        m_hp = _RE_HEADING_PREFIX_TAG.match(cell_hint)
        m_tp = _RE_HEADING_PREFIX_TAG.match(raw_title)
        if m_hp and m_tp:
            hp_norm = re.sub(r"[\s\.．、]+$", "", m_hp.group(1))
            tp_norm = re.sub(r"[\s\.．、]+$", "", m_tp.group(1))
            if hp_norm and hp_norm == tp_norm:
                score += 28.0
                title_hit = True

        for kw in _index_keywords(cell_hint):
            if kw in title_l:
                score += 7.0
                title_hit = True
            elif kw in body_l:
                score += 2.5

        bg_hint = _index_bigrams(cell_hint)
        if bg_hint:
            t_ov = len(bg_hint & _index_bigrams(clean_title))
            if t_ov:
                score += min(t_ov * 4.5, 27.0)
                title_hit = True

    # 2) 按行内评审要素/条款/事项文本对标题与正文摘要检索
    merged_query = " ".join(p for p in query_parts if p).strip()
    if not merged_query:
        return score

    for part in query_parts:
        p_norm = _normalize_title_for_cmp(part).lower()
        t_norm = _normalize_title_for_cmp(raw_title).lower()
        if len(p_norm) >= 2 and len(t_norm) >= 2:
            if p_norm == t_norm:
                score += 30.0
                title_hit = True
            elif p_norm in t_norm or t_norm in p_norm:
                # 越接近完整标题分越高
                ratio = min(len(p_norm), len(t_norm)) / max(len(p_norm), len(t_norm))
                score += 14.0 + 12.0 * ratio
                title_hit = True

    q_kws = _index_keywords(merged_query)
    body_kw_score = 0.0
    for kw in q_kws:
        if kw in title_l:
            score += 5.5
            title_hit = True
        elif kw in body_l:
            body_kw_score += 2.0
        elif parent_l and kw in parent_l:
            score += 1.0
    score += min(body_kw_score, 14.0)

    q_bgs = _index_bigrams(merged_query)
    if q_bgs:
        t_bgs = _index_bigrams(clean_title)
        t_ov = len(q_bgs & t_bgs)
        if t_ov:
            score += min(t_ov * 3.2, 24.0)
            title_hit = True

        b_bgs = _index_bigrams(body_snippet)
        b_ov = len(q_bgs & b_bgs)
        if b_ov:
            score += min(b_ov * 0.9, 10.0)

    # 标题命中时，优先略更具体的子章节（避免父级大章抢占具体子节）
    if title_hit:
        lvl = int(heading.get("level") or 1)
        score += 0.4 * min(lvl, 3)

    return score


def _reset_cell_first_paragraph(cell):
    """清空单元格多余段落与 runs，返回保留的首段供写入新内容/复杂域。"""
    from docx.oxml.ns import qn

    tc = cell._tc
    p_els = list(tc.findall(qn("w:p")))
    for extra_p in p_els[1:]:
        tc.remove(extra_p)
    p = cell.paragraphs[0]
    for child in list(p._p):
        if child.tag != qn("w:pPr"):
            p._p.remove(child)
    return p


def _format_index_cell_para(para, *, align, line_spacing: float):
    from docx.enum.text import WD_LINE_SPACING
    from docx.shared import Pt

    para.alignment = align
    para.paragraph_format.first_line_indent = Pt(0)
    para.paragraph_format.space_before = Pt(0)
    para.paragraph_format.space_after = Pt(0)
    if line_spacing > 0:
        para.paragraph_format.line_spacing_rule = WD_LINE_SPACING.EXACTLY
        para.paragraph_format.line_spacing = Pt(line_spacing)


def populate_docx_index_tables(
    doc,
    config: dict[str, Any] | None = None,
    *,
    exact_page_map: dict[str, int] | None = None,
) -> int:
    """自动回填文档中的内容索引表/评标索引表/资格审查索引表/偏离与响应索引表。

    1. 收集当前 .docx 内全部 1~4 级标题段落的真实编号标题、后续正文摘要（前 450 字）与估算页码，
       并确保每个标题带有唯一 Word 书签（优先复用 TOC 的 _TocBid_* 书签）；
    2. 识别含页码列或位置/章节列的索引表，逐行检索最佳匹配响应章节（排除索引表自身所在小节）；
    3. 在章节列填入真实章节编号与标题，在页码/合并列插入 Word 原生 PAGEREF <bookmark> \\h 复杂域
       （含估算页码缓存值），配合 w:updateFields=true 实现章节号与真实页码精准联动。

    返回已成功回填的索引数据行数。
    """
    import math
    from docx.enum.text import WD_ALIGN_PARAGRAPH
    from docx.oxml.ns import qn
    from docx.table import Table
    from docx.text.paragraph import Paragraph

    _enable_update_fields_on_open(doc)

    body = doc.element.body
    body_children = list(body)
    if not body_children:
        return 0

    toc_sdt = find_toc_sdt_element(doc)
    span = None if toc_sdt is not None else find_toc_paragraph_span(doc)
    has_toc = toc_sdt is not None or span is not None

    after_toc_pos = 0
    if toc_sdt is not None:
        try:
            after_toc_pos = body_children.index(toc_sdt) + 1
        except ValueError:
            after_toc_pos = 0
    elif span is not None:
        try:
            after_toc_pos = body_children.index(doc.paragraphs[span[1]]._p) + 1
        except ValueError:
            after_toc_pos = 0

    cfg = config or {}
    last_sec = doc.sections[-1]
    page_w_cm = 21.0 if cfg.get("force_a4", True) else float(last_sec.page_width.cm or 21.0)
    page_h_cm = 29.7 if cfg.get("force_a4", True) else float(last_sec.page_height.cm or 29.7)
    margin_l = float(cfg.get("margin_left", last_sec.left_margin.cm if last_sec.left_margin else 2.5))
    margin_r = float(cfg.get("margin_right", last_sec.right_margin.cm if last_sec.right_margin else 2.5))
    margin_t = float(cfg.get("margin_top", last_sec.top_margin.cm if last_sec.top_margin else 2.6))
    margin_b = float(cfg.get("margin_bottom", last_sec.bottom_margin.cm if last_sec.bottom_margin else 2.2))

    usable_w_cm = max(10.0, page_w_cm - margin_l - margin_r)
    usable_h_pt = max(420.0, (page_h_cm - margin_t - margin_b) * 28.3465)

    body_size = float(cfg.get("body_size", 12) or 12)
    body_line_h = float(cfg.get("line_spacing", 25) or 25)
    table_line_h = float(cfg.get("table_line_spacing", 19) or 19)
    chars_per_line = max(24.0, (usable_w_cm * 28.3465) / max(body_size, 9.0))

    table_font = str(cfg.get("table_font") or "仿宋")
    table_size = float(cfg.get("table_size", 10.5) or 10.5)
    use_en = bool(cfg.get("use_custom_english_font", True))
    en_font = str(cfg.get("english_font") or "Times New Roman") if use_en else table_font

    fmt_helper = None
    has_cn_headings = False
    try:
        from services.format.skills.docx_format_skill import DocxFormatSkill

        fmt_helper = DocxFormatSkill()
        has_cn_headings = fmt_helper._doc_has_chinese_headings(doc)
    except Exception:
        fmt_helper = None

    max_bm_id, used_bm_names = _collect_existing_bookmark_state(doc)

    # ── 第一遍：扫描全部 1~4 级标题、书签、估算页码、正文摘要及全部表格位置 ──
    headings: list[dict[str, Any]] = []
    tables_info: list[tuple[int, Any, dict[str, Any]]] = []
    heading_stack: list[dict[str, Any]] = []
    toc_heading_count = 0

    page_num = 1
    used_h_pt = 0.0
    body_started = False

    for abs_pos in range(after_toc_pos, len(body_children)):
        child = body_children[abs_pos]
        tag = child.tag

        if tag == qn("w:p"):
            para = Paragraph(child, doc)
            p_pr = child.find(qn("w:pPr"))
            sect_pr = p_pr.find(qn("w:sectPr")) if p_pr is not None else None
            has_sect_break = sect_pr is not None
            txt = _normalize_export_text((para.text or "").strip())
            has_drawing = bool(child.findall(".//" + qn("w:drawing")))
            sname = (para.style.name if para.style is not None else "") or ""

            # 跳过无 TOC 情况下的封面/大标题/目录标题段
            if sname in ("BidCover", "Title", "标题") or sname.upper().startswith("TOC"):
                if has_sect_break:
                    page_num = 1
                    used_h_pt = 0.0
                    body_started = False
                continue

            if not txt and not has_drawing:
                if has_sect_break:
                    if body_started:
                        page_num += 1
                    used_h_pt = 0.0
                continue

            if bool(para.paragraph_format.page_break_before) and body_started and used_h_pt > 0.0:
                page_num += 1
                used_h_pt = 0.0

            body_started = True
            lvl: int | None = None
            m_h = re.match(r"^Heading\s+(\d+)$", sname) or re.match(r"^标题\s*(\d+)$", sname)
            if m_h:
                lvl = int(m_h.group(1))
            elif fmt_helper is not None and txt and re.sub(r"\s+", "", txt) != "目录":
                lbl = fmt_helper._detect_para_label(
                    para,
                    txt,
                    heading_shift=1 if has_toc or any(h["level"] == 1 for h in headings) else 0,
                    config={"_has_chinese_headings": has_cn_headings},
                )
                if lbl.startswith("h") and lbl[1:].isdigit():
                    lvl = int(lbl[1:])

            if lvl is not None and 1 <= lvl <= 4 and txt:
                if lvl <= 3:
                    toc_heading_count += 1
                bm_name = _get_existing_heading_bookmark(child)
                if not bm_name:
                    max_bm_id += 1
                    cand_name = f"_IdxBid_{max_bm_id}"
                    while cand_name in used_bm_names:
                        max_bm_id += 1
                        cand_name = f"_IdxBid_{max_bm_id}"
                    bm_name = cand_name
                    used_bm_names.add(bm_name)
                    _attach_index_bookmark(child, max_bm_id, bm_name)

                while heading_stack and heading_stack[-1]["level"] >= lvl:
                    heading_stack.pop()
                parent_title = heading_stack[-1]["raw_title"] if heading_stack else ""
                ancestors = [h["body_pos"] for h in heading_stack]

                est_pg = (
                    int(exact_page_map[bm_name])
                    if (exact_page_map and bm_name in exact_page_map)
                    else page_num
                )
                clean_title = _RE_DUP_PREFIX.sub("", txt).strip() or txt
                h_entry: dict[str, Any] = {
                    "body_pos": abs_pos,
                    "level": lvl,
                    "raw_title": txt,
                    "clean_title": clean_title,
                    "display_ref": txt,
                    "parent_title": parent_title,
                    "ancestor_positions": set(ancestors),
                    "bookmark_name": bm_name,
                    "est_page": max(1, est_pg),
                    "snippet_parts": [],
                    "snippet_len": 0,
                }
                headings.append(h_entry)
                heading_stack.append(h_entry)
            elif headings and txt and not _RE_STANDALONE_FIG_PLACEHOLDER.match(txt):
                cur_h = headings[-1]
                if cur_h["snippet_len"] < 460:
                    remain = 460 - cur_h["snippet_len"]
                    piece = txt[:remain]
                    cur_h["snippet_parts"].append(piece)
                    cur_h["snippet_len"] += len(piece)

            if has_drawing:
                img_h = 210.0
                if used_h_pt + img_h > usable_h_pt and used_h_pt > 40.0:
                    page_num += 1
                    used_h_pt = img_h
                else:
                    used_h_pt += img_h
            else:
                cjk_units = sum(1.0 if ord(ch) > 127 else 0.55 for ch in txt)
                if lvl is None:
                    cjk_units += 2.0
                n_lines = max(1, int(math.ceil(cjk_units / chars_per_line)))
                sp_before = float(para.paragraph_format.space_before.pt) if para.paragraph_format.space_before else (8.0 if lvl else 0.0)
                sp_after = float(para.paragraph_format.space_after.pt) if para.paragraph_format.space_after else (6.0 if lvl else 0.0)
                para_h = n_lines * body_line_h + sp_before + sp_after
                if used_h_pt + para_h > usable_h_pt:
                    overflow = (used_h_pt + para_h) - usable_h_pt
                    extra_pages = max(1, int(math.ceil(overflow / usable_h_pt)))
                    page_num += extra_pages
                    used_h_pt = overflow % usable_h_pt
                else:
                    used_h_pt += para_h

            if has_sect_break:
                page_num += 1
                used_h_pt = 0.0

        elif tag == qn("w:tbl"):
            body_started = True
            tbl = Table(child, doc)
            idx_meta = _classify_index_table(tbl)
            if idx_meta is not None:
                tables_info.append((abs_pos, tbl, idx_meta))
            elif headings:
                # 非索引表格正文也纳入所属小节摘要，方便按表内关键词召回
                cur_h = headings[-1]
                if cur_h["snippet_len"] < 460:
                    for row in tbl.rows[:8]:
                        if cur_h["snippet_len"] >= 460:
                            break
                        row_txt = " ".join(
                            (c.text or "").strip()
                            for _, c in _dedup_row_cells(row)
                            if (c.text or "").strip()
                        )
                        if row_txt:
                            remain = 460 - cur_h["snippet_len"]
                            piece = row_txt[:remain]
                            cur_h["snippet_parts"].append(piece)
                            cur_h["snippet_len"] += len(piece)

            col_cnt = max(1, len(tbl.columns))
            col_chars = max(4.0, (chars_per_line - col_cnt * 1.2) / col_cnt)
            for r_idx, row in enumerate(tbl.rows):
                max_row_lines = 1
                for cell in row.cells:
                    ct = (cell.text or "").strip()
                    if ct:
                        cu = sum(1.0 if ord(ch) > 127 else 0.55 for ch in ct)
                        max_row_lines = max(max_row_lines, int(math.ceil(cu / col_chars)))
                row_h = max(18.5, max_row_lines * table_line_h + 6.0)
                if used_h_pt + row_h > usable_h_pt:
                    page_num += 1
                    used_h_pt = row_h + (24.0 if r_idx > 0 else 0.0)
                else:
                    used_h_pt += row_h

    if not headings or not tables_info:
        return 0

    # 与 populate_docx_toc 保持一致：单节有目录模式下补偿目录自身所占页数
    if has_toc and len(doc.sections) <= 1 and not exact_page_map and toc_heading_count > 0:
        toc_pages = max(1, int(math.ceil((toc_heading_count * 20.5 + 100.0) / usable_h_pt)))
        for h in headings:
            h["est_page"] += toc_pages

    for h in headings:
        h["body_snippet"] = " ".join(h["snippet_parts"])[:460]

    # ── 第二遍：逐张索引表逐行对标章节号并写入原生 PAGEREF 复杂域 ──
    updated_rows = 0

    for tbl_pos, tbl, idx_meta in tables_info:
        header_row_idx = int(idx_meta["header_row_idx"])
        chapter_col = idx_meta["chapter_col"]
        page_col = idx_meta["page_col"]
        combined_col = idx_meta["combined_col"]
        col_headers: dict[int, str] = idx_meta["col_headers"]

        target_cols = {c for c in (chapter_col, page_col, combined_col) if c is not None}

        # 确定本索引表所属的直接小节及父容器，防止行自引用索引表自身
        enclosing_heading: dict[str, Any] | None = None
        for h in headings:
            if h["body_pos"] < tbl_pos:
                enclosing_heading = h
            else:
                break

        excluded_positions: set[int] = set()
        if enclosing_heading is not None:
            excluded_positions.add(enclosing_heading["body_pos"])
            # 若父容器章节仅有索引表或标题含“索引”，同样排除
            for anc_pos in enclosing_heading["ancestor_positions"]:
                anc_h = next((x for x in headings if x["body_pos"] == anc_pos), None)
                if anc_h is not None and (
                    _is_index_section_title(anc_h["raw_title"]) or anc_h["snippet_len"] < 30
                ):
                    excluded_positions.add(anc_pos)

        candidates = [
            h for h in headings
            if h["body_pos"] not in excluded_positions and not _is_index_section_title(h["raw_title"])
        ]
        if not candidates:
            candidates = [h for h in headings if h["body_pos"] not in excluded_positions]
        if not candidates:
            continue

        for r_idx in range(header_row_idx + 1, len(tbl.rows)):
            row = tbl.rows[r_idx]
            row_cells = _dedup_row_cells(row)
            if len(row_cells) <= 1:
                continue

            col_map = {ci: cell for ci, cell in row_cells}
            raw_texts = {ci: _normalize_export_text((cell.text or "").strip()) for ci, cell in row_cells}

            non_empty_vals = [v for v in raw_texts.values() if v]
            if not non_empty_vals:
                continue
            if _RE_INDEX_SUMMARY_ROW.match(non_empty_vals[0]):
                continue
            # 跳过重复表头行
            if all(re.sub(r"\s+", "", raw_texts.get(ci, "")) == col_headers.get(ci, "") for ci in col_map if col_headers.get(ci)):
                continue

            # 收集该行评审要素/条款/事项描述文本
            query_parts: list[str] = []
            for ci, txt_val in raw_texts.items():
                if ci in target_cols or not txt_val:
                    continue
                compact = re.sub(r"\s+", "", txt_val)
                if not compact or _RE_INDEX_SEQ_ONLY.match(compact) or compact in _INDEX_TRIVIAL_CELL_VALUES:
                    continue
                query_parts.append(txt_val)

            # 提取目标格已有部分章节文字作为优先对齐线索
            hint_source = ""
            if chapter_col is not None and chapter_col in raw_texts:
                hint_source = raw_texts[chapter_col]
            elif combined_col is not None and combined_col in raw_texts:
                hint_source = raw_texts[combined_col]
            cell_hint = _strip_index_placeholders(hint_source)

            if not query_parts and not cell_hint:
                continue

            best_h: dict[str, Any] | None = None
            best_score = 0.0
            for cand in candidates:
                sc = _score_index_row_to_heading(query_parts, cell_hint, cand)
                if sc > best_score:
                    best_score = sc
                    best_h = cand

            if best_h is None or best_score < 2.0:
                continue

            display_ref = str(best_h["display_ref"])
            bm_name = str(best_h["bookmark_name"])
            est_page = int(best_h["est_page"])
            row_touched = False

            if chapter_col is not None and chapter_col in col_map:
                cell_ch = col_map[chapter_col]
                p_ch = _reset_cell_first_paragraph(cell_ch)
                _format_index_cell_para(p_ch, align=WD_ALIGN_PARAGRAPH.LEFT, line_spacing=table_line_h)
                _style_run(p_ch.add_run(display_ref), table_font, table_size, en_font=en_font)
                row_touched = True

            if page_col is not None and page_col in col_map:
                cell_pg = col_map[page_col]
                p_pg = _reset_cell_first_paragraph(cell_pg)
                _format_index_cell_para(p_pg, align=WD_ALIGN_PARAGRAPH.CENTER, line_spacing=table_line_h)
                _style_run(p_pg.add_run("第 "), table_font, table_size, en_font=en_font)
                _append_pageref_field(
                    p_pg,
                    bm_name,
                    est_page,
                    font_name=table_font,
                    font_size=table_size,
                    en_font=en_font,
                )
                _style_run(p_pg.add_run(" 页"), table_font, table_size, en_font=en_font)
                row_touched = True

            if combined_col is not None and combined_col in col_map:
                cell_cb = col_map[combined_col]
                p_cb = _reset_cell_first_paragraph(cell_cb)
                _format_index_cell_para(p_cb, align=WD_ALIGN_PARAGRAPH.LEFT, line_spacing=table_line_h)
                _style_run(p_cb.add_run(f"{display_ref}（第 "), table_font, table_size, en_font=en_font)
                _append_pageref_field(
                    p_cb,
                    bm_name,
                    est_page,
                    font_name=table_font,
                    font_size=table_size,
                    en_font=en_font,
                )
                _style_run(p_cb.add_run(" 页）"), table_font, table_size, en_font=en_font)
                row_touched = True

            if row_touched:
                updated_rows += 1

    return updated_rows


def _embed_picture_centered(
    doc,
    img_path: Path,
    *,
    max_width_cm: float = 13.5,
    max_height_cm: float | None = None,
    keep_with_next: bool = True,
) -> bool:
    """将图片居中嵌入 Word 文档，支持按最大宽/高约束等比自适应尺寸。"""
    from docx.enum.text import WD_ALIGN_PARAGRAPH
    from docx.shared import Cm, Pt

    if not img_path or not img_path.exists():
        return False
    try:
        width_cm = float(max_width_cm)
        if max_height_cm is not None and max_height_cm > 0:
            try:
                from PIL import Image

                with Image.open(img_path) as im:
                    w, h = im.size
                if w > 0 and h > 0:
                    width_cm = min(width_cm, float(max_height_cm) * (float(w) / float(h)))
                    width_cm = max(2.5, width_cm)
            except Exception as dim_err:
                logger.debug(f"[导出Word] 读取图片尺寸失败({img_path}): {dim_err}")

        pic_para = doc.add_paragraph()
        pic_para.alignment = WD_ALIGN_PARAGRAPH.CENTER
        pic_para.paragraph_format.first_line_indent = Pt(0)
        pic_para.paragraph_format.space_before = Pt(6)
        pic_para.paragraph_format.space_after = Pt(4)
        pic_para.paragraph_format.keep_with_next = keep_with_next
        run = pic_para.add_run()
        run.add_picture(str(img_path), width=Cm(width_cm))
        return True
    except Exception as e:
        logger.warning(f"[导出Word] 嵌入配图失败({img_path}): {e}")
        return False


def _ensure_cover_style(doc) -> str:
    """注册自定义封面样式 BidCover，避免被 DocxFormatSkill 套用正文缩进/字号或报格式不合规。"""
    from docx.enum.style import WD_STYLE_TYPE

    style_name = "BidCover"
    if style_name not in doc.styles:
        st = doc.styles.add_style(style_name, WD_STYLE_TYPE.PARAGRAPH)
        st.base_style = doc.styles["Normal"]
    return style_name


def _set_page_numbering(section, fmt: str = "decimal", start: int = 1) -> None:
    """设置分节页码格式（upperRoman / decimal）与起始页码。"""
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn

    sectPr = section._sectPr
    pgNumType = sectPr.find(qn("w:pgNumType"))
    if pgNumType is None:
        pgNumType = OxmlElement("w:pgNumType")
        sectPr.append(pgNumType)
    pgNumType.set(qn("w:fmt"), fmt)
    pgNumType.set(qn("w:start"), str(start))


def _append_field(paragraph, instr_text: str, font_name: str = "宋体", font_size: float = 10.5) -> None:
    """向段落追加标准 Word 域（如 PAGE / NUMPAGES）。"""
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn

    run_field = paragraph.add_run()
    _style_run(run_field, font_name, font_size)
    fld_begin = OxmlElement("w:fldChar")
    fld_begin.set(qn("w:fldCharType"), "begin")
    instr = OxmlElement("w:instrText")
    instr.set(qn("xml:space"), "preserve")
    instr.text = f" {instr_text.strip()} "
    fld_sep = OxmlElement("w:fldChar")
    fld_sep.set(qn("w:fldCharType"), "separate")
    fld_end = OxmlElement("w:fldChar")
    fld_end.set(qn("w:fldCharType"), "end")
    run_field._r.extend([fld_begin, instr, fld_sep, fld_end])


def _insert_cover(
    doc,
    project_name: str,
    cover: dict[str, Any],
    *,
    volume_title: str | None = None,
    extra_lines: list[tuple[str, str]] | None = None,
) -> None:
    """插入标准中国投标文件正式封面（项目名称保留全篇唯一 Title 样式，其余段使用 BidCover 样式）。

    当传入 volume_title（分册导出模式）时，封面主标题展示 `项目名称 — 分册名称`，
    并在「投 标 文 件」下方居中突出分册标识，支持优雅合并首小节封面要素。
    """
    from docx.enum.text import WD_ALIGN_PARAGRAPH
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    from docx.shared import Pt

    cover_style = _ensure_cover_style(doc)
    copy_type = str(cover.get("copy_type") or "正本").strip() or "正本"
    project_code = str(cover.get("project_code") or "").strip()
    lot_no = str(cover.get("lot_no") or "").strip()
    bidder_name = str(cover.get("bidder_name") or "").strip()
    legal_rep = str(cover.get("legal_rep") or "").strip()
    authorized_rep = str(cover.get("authorized_rep") or "").strip()
    bid_date = str(cover.get("bid_date") or "").strip() or datetime.now().strftime("%Y年%m月%d日")
    clean_vol = _normalize_export_text((volume_title or "").strip())

    # 1. 右上角框注“正本/副本”
    p_copy = doc.add_paragraph(style=cover_style)
    p_copy.alignment = WD_ALIGN_PARAGRAPH.RIGHT
    p_copy.paragraph_format.first_line_indent = Pt(0)
    p_copy.paragraph_format.space_before = Pt(0)
    p_copy.paragraph_format.space_after = Pt(36)
    r_copy = p_copy.add_run(f" {copy_type} ")
    _style_run(r_copy, "黑体", 16, bold=True)
    rPr = r_copy._element.get_or_add_rPr()
    bdr = OxmlElement("w:bdr")
    bdr.set(qn("w:val"), "single")
    bdr.set(qn("w:sz"), "8")
    bdr.set(qn("w:space"), "2")
    bdr.set(qn("w:color"), "000000")
    rPr.append(bdr)

    # 2. 项目名称（保持全篇唯一 Title 样式段，供 DocxFormatSkill 识别 heading_level_shift=1）
    base_title = _normalize_export_text((project_name or "投标文件").strip()) or "投标文件"
    full_cover_title = f"{base_title} — {clean_vol}" if clean_vol else base_title
    title_para = doc.add_paragraph(style="Title")
    title_para.alignment = WD_ALIGN_PARAGRAPH.CENTER
    title_para.paragraph_format.first_line_indent = Pt(0)
    title_para.paragraph_format.space_before = Pt(36)
    title_para.paragraph_format.space_after = Pt(18)
    title_para.paragraph_format.keep_together = True
    title_run = title_para.add_run(full_cover_title)
    _style_run(title_run, "黑体", 22, bold=True)

    # 3. “投 标 文 件”大字主标题（分册模式下附分册副标题）
    p_main = doc.add_paragraph(style=cover_style)
    p_main.alignment = WD_ALIGN_PARAGRAPH.CENTER
    p_main.paragraph_format.first_line_indent = Pt(0)
    p_main.paragraph_format.space_before = Pt(18)
    p_main.paragraph_format.space_after = Pt(12 if clean_vol else 48)
    _style_run(p_main.add_run("投 标 文 件"), "黑体", 36, bold=True)

    if clean_vol:
        p_vol = doc.add_paragraph(style=cover_style)
        p_vol.alignment = WD_ALIGN_PARAGRAPH.CENTER
        p_vol.paragraph_format.first_line_indent = Pt(0)
        p_vol.paragraph_format.space_before = Pt(4)
        p_vol.paragraph_format.space_after = Pt(36)
        _style_run(p_vol.add_run(f"（{clean_vol}）"), "黑体", 22, bold=True)

    # 4. 项目编号与标段/包号（及可选合并的封面补充字段）
    def _add_cover_field(label: str, value: str, *, space_before: float = 0, space_after: float = 12):
        p = doc.add_paragraph(style=cover_style)
        p.alignment = WD_ALIGN_PARAGRAPH.LEFT
        p.paragraph_format.first_line_indent = Pt(0)
        p.paragraph_format.left_indent = Pt(48)
        p.paragraph_format.space_before = Pt(space_before)
        p.paragraph_format.space_after = Pt(space_after)
        p.paragraph_format.line_spacing = Pt(28)
        _style_run(p.add_run(label), "黑体", 14, bold=True)
        _style_run(p.add_run(value or "________________________"), "宋体", 14, bold=False)

    _add_cover_field("项目编号：", project_code)
    _add_cover_field("标段/包号：", lot_no)
    if extra_lines:
        for k_lbl, k_val in extra_lines[:4]:
            lbl = k_lbl if k_lbl.endswith(("：", ":")) else f"{k_lbl}："
            _add_cover_field(lbl, k_val)

    # 5. 投标人（盖单位章）与法定代表人或其授权代表（签字或盖章）
    if legal_rep and authorized_rep:
        rep_display = f"{legal_rep}（授权代表：{authorized_rep}）"
    else:
        rep_display = authorized_rep or legal_rep

    _add_cover_field("投标人（盖单位章）：", bidder_name, space_before=48)
    _add_cover_field("法定代表人或其授权代表（签字或盖章）：", rep_display, space_after=36)

    # 6. 投标日期（X年X月X日）
    p_date = doc.add_paragraph(style=cover_style)
    p_date.alignment = WD_ALIGN_PARAGRAPH.CENTER
    p_date.paragraph_format.first_line_indent = Pt(0)
    p_date.paragraph_format.space_before = Pt(36)
    p_date.paragraph_format.space_after = Pt(0)
    _style_run(p_date.add_run(bid_date), "宋体", 14, bold=False)


def _configure_three_section_headers_footers(
    doc,
    project_name: str,
    *,
    has_toc: bool,
    volume_title: str | None = None,
) -> None:
    """全部节创建完成后统一配置封面/目录/正文三节页眉页脚与页码格式。"""
    from docx.enum.text import WD_ALIGN_PARAGRAPH
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    from docx.shared import Pt

    sections = doc.sections
    if len(sections) < 2:
        return

    # 第 0 节：封面节，页眉页脚留空不编页码
    sec_cover = sections[0]
    sec_cover.different_first_page_header_footer = False
    for p in sec_cover.header.paragraphs:
        p.clear()
    for p in sec_cover.footer.paragraphs:
        p.clear()

    if has_toc and len(sections) >= 3:
        sec_toc = sections[1]
        sec_toc.header.is_linked_to_previous = False
        sec_toc.footer.is_linked_to_previous = False
        for p in sec_toc.header.paragraphs:
            p.clear()
        _set_page_numbering(sec_toc, fmt="upperRoman", start=1)
        fp_toc = sec_toc.footer.paragraphs[0] if sec_toc.footer.paragraphs else sec_toc.footer.add_paragraph()
        fp_toc.clear()
        fp_toc.alignment = WD_ALIGN_PARAGRAPH.CENTER
        _style_run(fp_toc.add_run("— "), "宋体", 10.5)
        _append_field(fp_toc, "PAGE", "宋体", 10.5)
        _style_run(fp_toc.add_run(" —"), "宋体", 10.5)
        sec_body = sections[2]
    else:
        sec_body = sections[1]

    # 正文节：独立页眉（项目名称 / 分册名称）+ 独立页脚（第 PAGE 页 共 NUMPAGES 页），阿拉伯数字从 1 起
    sec_body.header.is_linked_to_previous = False
    sec_body.footer.is_linked_to_previous = False
    _set_page_numbering(sec_body, fmt="decimal", start=1)

    clean_vol = _normalize_export_text((volume_title or "").strip())
    base_hdr = _normalize_export_text((project_name or "投标文件").strip()) or "投标文件"
    header_text = f"{base_hdr} — {clean_vol}" if clean_vol else base_hdr

    hp = sec_body.header.paragraphs[0] if sec_body.header.paragraphs else sec_body.header.add_paragraph()
    hp.clear()
    hp.alignment = WD_ALIGN_PARAGRAPH.CENTER
    hp.paragraph_format.space_after = Pt(2)
    _style_run(hp.add_run(header_text), "宋体", 9)
    pPr = hp._p.get_or_add_pPr()
    pBdr = pPr.find(qn("w:pBdr"))
    if pBdr is None:
        pBdr = OxmlElement("w:pBdr")
        pPr.append(pBdr)
    bottom = OxmlElement("w:bottom")
    bottom.set(qn("w:val"), "single")
    bottom.set(qn("w:sz"), "4")
    bottom.set(qn("w:space"), "1")
    bottom.set(qn("w:color"), "808080")
    pBdr.append(bottom)

    fp = sec_body.footer.paragraphs[0] if sec_body.footer.paragraphs else sec_body.footer.add_paragraph()
    fp.clear()
    fp.alignment = WD_ALIGN_PARAGRAPH.CENTER
    _style_run(fp.add_run("第 "), "宋体", 10.5)
    _append_field(fp, "PAGE", "宋体", 10.5)
    _style_run(fp.add_run(" 页 共 "), "宋体", 10.5)
    _append_field(fp, "NUMPAGES", "宋体", 10.5)
    _style_run(fp.add_run(" 页"), "宋体", 10.5)


async def resolve_project_cover(
    db: Any,
    project: Any,
    *,
    copy_type: str | None = None,
    override: dict[str, Any] | None = None,
    company_profile: Any | None = None,
) -> dict[str, str]:
    """合并 Project.config['bid_cover']、Analysis.project_info 与 CompanyProfile，组装正式封面字典。"""
    from sqlalchemy import select

    from services.check.skills._passage_matcher import extract_analysis_context
    from services.models import Analysis

    saved: dict[str, Any] = {}
    if isinstance(getattr(project, "config", None), dict):
        raw_cover = project.config.get("bid_cover")
        if isinstance(raw_cover, dict):
            saved = dict(raw_cover)

    proj_info: dict[str, Any] = {}
    raw_proj_dim: dict[str, Any] = {}
    if db is not None and getattr(project, "id", None):
        try:
            ana_res = await db.execute(
                select(Analysis)
                .where(Analysis.project_id == project.id)
                .order_by(Analysis.created_at.desc())
                .limit(1)
            )
            analysis = ana_res.scalar_one_or_none()
            if analysis is not None:
                ctx_data = extract_analysis_context(analysis)
                proj_info = ctx_data.get("project_info") or {}
                raw_dims = getattr(analysis, "dimensions", None)
                if isinstance(raw_dims, dict) and isinstance(raw_dims.get("project_info"), dict):
                    raw_proj_dim = raw_dims["project_info"]
        except Exception as e:
            logger.debug(f"[封面信息] 读取招标解读信息失败(忽略): {e}")

    default_lot_no = str(
        proj_info.get("lot_no")
        or raw_proj_dim.get("lot_no")
        or raw_proj_dim.get("标段")
        or raw_proj_dim.get("标段号")
        or raw_proj_dim.get("包号")
        or ""
    ).strip()
    default_code = str(proj_info.get("project_code") or "").strip()

    default_bidder = str(getattr(company_profile, "name", "") or "").strip() if company_profile is not None else ""
    default_legal = str(getattr(company_profile, "legal_rep_name", "") or "").strip() if company_profile is not None else ""
    default_auth = str(getattr(company_profile, "authorized_rep_name", "") or "").strip() if company_profile is not None else ""

    def _pick_saved(key: str, default_val: str) -> str:
        # 显式保存过的键（含空字符串 ""）保留用户值，不回弹为 AI 提取或档案默认值
        if key in saved and saved[key] is not None:
            return str(saved[key]).strip()
        return default_val

    merged: dict[str, str] = {
        "project_name": str(getattr(project, "name", "") or proj_info.get("project_name") or "投标文件").strip(),
        "project_code": _pick_saved("project_code", default_code),
        "lot_no": _pick_saved("lot_no", default_lot_no),
        "bidder_name": _pick_saved("bidder_name", default_bidder),
        "legal_rep": _pick_saved("legal_rep", default_legal),
        "authorized_rep": _pick_saved("authorized_rep", default_auth),
        "bid_date": _pick_saved("bid_date", datetime.now().strftime("%Y年%m月%d日")),
        "copy_type": (
            str(copy_type).strip()
            if (copy_type is not None and str(copy_type).strip())
            else (_pick_saved("copy_type", "正本") or "正本")
        ),
    }
    if isinstance(override, dict):
        for key in ("project_name", "project_code", "lot_no", "bidder_name", "legal_rep", "authorized_rep", "bid_date", "copy_type"):
            if key in override and override[key] is not None:
                val_str = str(override[key]).strip()
                if key == "copy_type":
                    if val_str:
                        merged[key] = val_str
                else:
                    merged[key] = val_str
    return merged


_RE_SHAREHOLDERS_TABLE_PH = re.compile(r"\{\{\s*shareholders\.table\s*\}\}")


def _replace_placeholders_in_paragraph(
    para,
    *,
    is_dark_bid: bool,
    field_map: dict[str, tuple[str, str]],
    unresolved_out: list[str],
    dark_stats: dict[str, int],
) -> None:
    """对段落全文执行兜底占位符替换或暗标清洗，保留首 run 样式（避免跨 run 拆分漏替换）。"""
    from services.company_vault import (
        CERT_PLACEHOLDER_RE,
        COMPANY_PLACEHOLDER_RE,
        strip_dark_bid_placeholders,
        substitute_text_placeholders,
    )

    full_text = para.text or ""
    if not full_text:
        return
    if not COMPANY_PLACEHOLDER_RE.search(full_text) and not CERT_PLACEHOLDER_RE.search(full_text):
        return

    if is_dark_bid:
        new_text = strip_dark_bid_placeholders(full_text, stats=dark_stats)
    else:
        new_text = substitute_text_placeholders(full_text, field_map, unresolved_out=unresolved_out)

    if new_text == full_text:
        return
    if para.runs:
        para.runs[0].text = new_text
        for extra_run in para.runs[1:]:
            extra_run.text = ""
    else:
        para.text = new_text


def _sweep_document_placeholders(
    doc,
    *,
    is_dark_bid: bool,
    field_map: dict[str, tuple[str, str]],
    unresolved_out: list[str],
    dark_stats: dict[str, int],
) -> None:
    """终扫文档全部段落与表格单元格，确保不遗漏任何企业占位符或暗标禁用标签。"""
    for p in doc.paragraphs:
        _replace_placeholders_in_paragraph(
            p,
            is_dark_bid=is_dark_bid,
            field_map=field_map,
            unresolved_out=unresolved_out,
            dark_stats=dark_stats,
        )
    for tbl in doc.tables:
        for row in tbl.rows:
            for cell in row.cells:
                for p in cell.paragraphs:
                    _replace_placeholders_in_paragraph(
                        p,
                        is_dark_bid=is_dark_bid,
                        field_map=field_map,
                        unresolved_out=unresolved_out,
                        dark_stats=dark_stats,
                    )


def build_bid_document(
    project_name: str,
    chapters: list[tuple[str, str]],
    chapter_images: dict[int, Path] | None = None,
    include_toc: bool = True,
    cover: dict[str, Any] | None = None,
    *,
    company_profile: Any | None = None,
    company_assets: list[Any] | None = None,
    is_dark_bid: bool = False,
    enable_watermark: bool = False,
    watermark_text: str = "",
    assembly_report: dict[str, Any] | None = None,
    volume_title: str | None = None,
    cover_extra_lines: list[tuple[str, str]] | None = None,
):
    """把（章标题, 章正文）列表组装为 Word 文档对象。纯函数，不依赖 DB。

    - cover is None（或 is_dark_bid=True）：保持单节无封面结构（大标题 + 可选目录 + 正文）。
    - cover 为 dict（且非暗标）：生成标准三节正式标书（封面 + 目录罗马页码 + 正文阿拉伯页码）。
    - volume_title 为非空字符串时：生成分册专属首页/封面与页眉（项目名称 — 分册名称）。
    - is_dark_bid=True：严格阻断企业档案与证照贴图，{{company.name}} 替换为「投标人」，其余占位符与 [[证照:*]] 全部剥离。
    - is_dark_bid=False：本地确定性替换 {{...}} 文本占位符、渲染 {{shareholders.table}} 表格、嵌入 [[证照:...]] 原件图
      （单实例证照同一 .docx 内去重转交叉引用，含正反面身份证配对与可选动态水印）。
    - 章节配图严格仅在显式 [插图位置：...] 处替换嵌入，绝不错位补插到标准表单附件或封面之后。
    """
    import tempfile

    from docx import Document
    from docx.enum.section import WD_SECTION
    from docx.enum.text import WD_ALIGN_PARAGRAPH
    from docx.shared import Pt, RGBColor

    from services.company_vault import (
        CERT_PLACEHOLDER_RE,
        COMPOSITE_CERT_ALIASES,
        build_shareholders_table_rows,
        default_slot_multi_allowed,
        get_slot_label,
        match_assets_for_tag,
        parse_cert_tag_match,
        resolve_asset_path,
        resolve_profile_field_map,
        strip_dark_bid_placeholders,
        substitute_text_placeholders,
    )
    from services.format.watermark import apply_diagonal_watermark, default_watermark_text
    from services.generate.skills.content_gen_skill import strip_leaked_selfcheck

    doc = Document()
    _neutralize_builtin_styles(doc)
    _enable_update_fields_on_open(doc)

    # 暗标模式强制无封面、无企业档案注入、无证照嵌入
    if is_dark_bid:
        cover = None
        effective_profile = None
        effective_assets: list[Any] = []
    else:
        effective_profile = company_profile
        effective_assets = list(company_assets or [])

    field_map = resolve_profile_field_map(effective_profile)
    effective_wm_text = (
        (watermark_text or "").strip() or default_watermark_text(project_name)
        if (enable_watermark and not is_dark_bid)
        else ""
    )

    clean_volume_title = _normalize_export_text((volume_title or "").strip())
    if is_dark_bid and clean_volume_title:
        clean_volume_title = strip_dark_bid_placeholders(clean_volume_title, stats={"blocked_placeholder_count": 0, "blocked_cert_count": 0}).strip()

    unresolved_placeholders: list[str] = []
    missing_certificates: list[dict[str, str]] = []
    missing_cert_seen: set[str] = set()
    embedded_slots: list[str] = []
    embedded_cert_images = 0
    rendered_single_cert_slots: set[str] = set()
    rendered_single_cert_origin: dict[str, str] = {}
    deduped_cert_references: list[dict[str, str]] = []
    embedded_illustration_count = 0
    skipped_illustrations: list[str] = []
    shareholders_table_rendered = False
    dark_stats: dict[str, int] = {
        "blocked_placeholder_count": 0,
        "blocked_cert_count": 0,
    }

    use_formal_cover = cover is not None
    has_toc = bool(include_toc and chapters)

    if use_formal_cover:
        _insert_cover(
            doc,
            project_name or "投标文件",
            cover or {},
            volume_title=clean_volume_title or None,
            extra_lines=cover_extra_lines,
        )
        if has_toc:
            doc.add_section(WD_SECTION.NEW_PAGE)
            _insert_toc_block(doc, chapters)
        doc.add_section(WD_SECTION.NEW_PAGE)
    else:
        # 文档大标题：项目名（分册模式下展示 项目名 — 分册名，用 Title 样式标记结构）
        base_title = _normalize_export_text((project_name or "投标文件").strip()) or "投标文件"
        doc_display_title = f"{base_title} — {clean_volume_title}" if clean_volume_title else base_title
        title_para = doc.add_paragraph(style="Title")
        title_para.alignment = WD_ALIGN_PARAGRAPH.CENTER
        title_para.paragraph_format.space_before = Pt(12)
        title_para.paragraph_format.space_after = Pt(24)
        title_para.paragraph_format.keep_together = True
        title_run = title_para.add_run(doc_display_title)
        _style_run(title_run, "宋体", 22, bold=True)

        if has_toc:
            _insert_toc_block(doc, chapters)

    with tempfile.TemporaryDirectory(prefix="bid_cert_wm_") as wm_tmp_dir:
        wm_tmp_root = Path(wm_tmp_dir)
        wm_seq = 0

        def _prepare_cert_image(src_path: Path) -> Path:
            nonlocal wm_seq
            if enable_watermark and effective_wm_text and not is_dark_bid:
                wm_seq += 1
                out_p = wm_tmp_root / f"cert_wm_{wm_seq}.png"
                try:
                    return apply_diagonal_watermark(src_path, out_p, effective_wm_text)
                except Exception as wm_err:
                    logger.warning(f"[导出Word] 证照水印合成失败，回退原图({src_path}): {wm_err}")
            return src_path

        def _add_missing_cert_placeholder(slot_k: str, custom_label: str = "") -> None:
            lbl = custom_label or get_slot_label(slot_k)
            if slot_k not in missing_cert_seen:
                missing_cert_seen.add(slot_k)
                missing_certificates.append({"slot_key": slot_k, "label": lbl})
            p_miss = doc.add_paragraph()
            p_miss.alignment = WD_ALIGN_PARAGRAPH.CENTER
            p_miss.paragraph_format.first_line_indent = Pt(0)
            p_miss.paragraph_format.space_before = Pt(4)
            p_miss.paragraph_format.space_after = Pt(6)
            _style_run(
                p_miss.add_run(f"[插图：缺少证照原件-{lbl}({slot_k})]"),
                "楷体",
                12,
                color=RGBColor(0x94, 0xA3, 0xB8),
            )

        def _add_cert_cross_reference(slot_k: str, label: str, origin_section: str) -> None:
            origin = (origin_section or "").strip() or "前序资格证明章节"
            deduped_cert_references.append({
                "slot_key": slot_k,
                "label": label,
                "origin_section": origin,
            })
            p_ref = doc.add_paragraph()
            p_ref.paragraph_format.line_spacing = Pt(28)
            p_ref.paragraph_format.first_line_indent = Pt(24)
            p_ref.paragraph_format.space_before = Pt(2)
            p_ref.paragraph_format.space_after = Pt(4)
            _style_run(
                p_ref.add_run(f"（注：{label}原件扫描件已附于前序章节「{origin}」，此处不再重复附贴。）"),
                "仿宋",
                12,
            )

        def _add_fig_caption(ch_idx_val: int, fig_no: int, caption_text: str) -> None:
            cap_p = doc.add_paragraph()
            cap_p.alignment = WD_ALIGN_PARAGRAPH.CENTER
            cap_p.paragraph_format.first_line_indent = Pt(0)
            cap_p.paragraph_format.space_before = Pt(2)
            cap_p.paragraph_format.space_after = Pt(8)
            _style_run(cap_p.add_run(f"图{ch_idx_val + 1}-{fig_no} {caption_text}"), "宋体", 10.5)

        def _collect_asset_valid_pages(asset) -> list[Path]:
            pages: list[Path] = []
            raw_imgs = getattr(asset, "page_images", None)
            if not isinstance(raw_imgs, list):
                return pages
            for rel in raw_imgs:
                try:
                    p = resolve_asset_path(str(rel))
                    if p.is_file():
                        pages.append(p)
                except ValueError:
                    continue
            return pages

        def _embed_paired_id_cards(
            ch_idx_val: int,
            fig_seq_box: list[int],
            front_slot: str,
            back_slot: str,
            caption_override: str,
            default_caption: str,
            current_section_title: str,
        ) -> None:
            nonlocal embedded_cert_images
            front_is_single = not default_slot_multi_allowed(front_slot)
            back_is_single = not default_slot_multi_allowed(back_slot)
            front_dup = front_is_single and (front_slot in rendered_single_cert_slots)
            back_dup = back_is_single and (back_slot in rendered_single_cert_slots)

            if front_dup and back_dup:
                origin = (
                    rendered_single_cert_origin.get(front_slot)
                    or rendered_single_cert_origin.get(back_slot)
                    or "前序资格证明章节"
                )
                _add_cert_cross_reference(front_slot, caption_override or default_caption, origin)
                return

            front_assets = match_assets_for_tag(effective_assets, front_slot, "")
            back_assets = match_assets_for_tag(effective_assets, back_slot, "")
            front_pages = _collect_asset_valid_pages(front_assets[0]) if front_assets else []
            back_pages = _collect_asset_valid_pages(back_assets[0]) if back_assets else []

            if not front_dup and not back_dup and not front_pages and not back_pages:
                _add_missing_cert_placeholder(front_slot)
                _add_missing_cert_placeholder(back_slot)
                return

            embedded_any = False
            if front_dup:
                _add_cert_cross_reference(
                    front_slot,
                    get_slot_label(front_slot),
                    rendered_single_cert_origin.get(front_slot, "前序资格证明章节"),
                )
            elif front_pages:
                front_ok = False
                for pg in front_pages:
                    if _embed_picture_centered(
                        doc,
                        _prepare_cert_image(pg),
                        max_width_cm=9.2,
                        max_height_cm=6.2,
                        keep_with_next=True,
                    ):
                        embedded_cert_images += 1
                        embedded_any = True
                        front_ok = True
                if front_ok:
                    if front_slot not in embedded_slots:
                        embedded_slots.append(front_slot)
                    if front_is_single:
                        rendered_single_cert_slots.add(front_slot)
                        rendered_single_cert_origin.setdefault(front_slot, current_section_title)
            else:
                _add_missing_cert_placeholder(front_slot)

            if back_dup:
                _add_cert_cross_reference(
                    back_slot,
                    get_slot_label(back_slot),
                    rendered_single_cert_origin.get(back_slot, "前序资格证明章节"),
                )
            elif back_pages:
                back_ok = False
                for pg in back_pages:
                    if _embed_picture_centered(
                        doc,
                        _prepare_cert_image(pg),
                        max_width_cm=9.2,
                        max_height_cm=6.2,
                        keep_with_next=True,
                    ):
                        embedded_cert_images += 1
                        embedded_any = True
                        back_ok = True
                if back_ok:
                    if back_slot not in embedded_slots:
                        embedded_slots.append(back_slot)
                    if back_is_single:
                        rendered_single_cert_slots.add(back_slot)
                        rendered_single_cert_origin.setdefault(back_slot, current_section_title)
            else:
                _add_missing_cert_placeholder(back_slot)

            if embedded_any:
                cap_title = caption_override or default_caption
                _add_fig_caption(ch_idx_val, fig_seq_box[0], cap_title)
                fig_seq_box[0] += 1

        def _embed_standard_cert_tag(
            ch_idx_val: int,
            fig_seq_box: list[int],
            slot_k: str,
            keyword: str,
            caption_override: str,
            current_section_title: str,
        ) -> None:
            nonlocal embedded_cert_images
            if slot_k in COMPOSITE_CERT_ALIASES:
                (f_slot, b_slot), def_cap = COMPOSITE_CERT_ALIASES[slot_k]
                _embed_paired_id_cards(
                    ch_idx_val,
                    fig_seq_box,
                    f_slot,
                    b_slot,
                    caption_override,
                    def_cap,
                    current_section_title,
                )
                return

            is_single_slot = not default_slot_multi_allowed(slot_k)
            if is_single_slot and slot_k in rendered_single_cert_slots:
                lbl = caption_override or get_slot_label(slot_k)
                origin = rendered_single_cert_origin.get(slot_k, "前序资格证明章节")
                _add_cert_cross_reference(slot_k, lbl, origin)
                return

            matched_assets = match_assets_for_tag(effective_assets, slot_k, keyword)
            usable_entries: list[tuple[Any, list[Path]]] = []
            for a in matched_assets:
                pgs = _collect_asset_valid_pages(a)
                if pgs:
                    usable_entries.append((a, pgs))

            if not usable_entries:
                _add_missing_cert_placeholder(slot_k)
                return

            if slot_k not in embedded_slots:
                embedded_slots.append(slot_k)

            embedded_this_call = False
            for a_idx, (asset, pages) in enumerate(usable_entries):
                base_cap = caption_override or str(getattr(asset, "title", "") or "").strip() or get_slot_label(slot_k)
                if caption_override and len(usable_entries) > 1:
                    base_cap = f"{caption_override}（{a_idx + 1}）"
                total_p = len(pages)
                for p_idx, pg in enumerate(pages, start=1):
                    if _embed_picture_centered(
                        doc,
                        _prepare_cert_image(pg),
                        max_width_cm=13.5,
                        max_height_cm=17.5,
                        keep_with_next=True,
                    ):
                        embedded_cert_images += 1
                        embedded_this_call = True
                        page_cap = f"{base_cap}（第{p_idx}/{total_p}页）" if total_p > 1 else base_cap
                        _add_fig_caption(ch_idx_val, fig_seq_box[0], page_cap)
                        fig_seq_box[0] += 1

            if embedded_this_call and is_single_slot:
                rendered_single_cert_slots.add(slot_k)
                rendered_single_cert_origin.setdefault(slot_k, current_section_title)

        def _add_prose_line(line_text: str) -> None:
            p = doc.add_paragraph()
            p.paragraph_format.line_spacing = Pt(28)
            m_bullet = re.match(r"^[-*•]\s+(.*)$", line_text)
            if m_bullet:
                p.paragraph_format.first_line_indent = Pt(0)
                p.paragraph_format.left_indent = Pt(24)
                _add_runs_with_bold(p, "• " + m_bullet.group(1), "仿宋", 12)
            else:
                p.paragraph_format.first_line_indent = Pt(24)
                _add_runs_with_bold(p, line_text, "仿宋", 12)

        def _next_non_empty_starts_with_fig_caption(lines_list: list[str], cur_idx: int) -> bool:
            nxt = cur_idx + 1
            while nxt < len(lines_list) and not lines_list[nxt].strip():
                nxt += 1
            if nxt >= len(lines_list):
                return False
            nxt_txt = _clean_inline(lines_list[nxt].strip())
            return bool(re.match(r"^图\s*[\d一二三四五六七八九十]+(?:[\-—.．][\d]+)*\s*\S", nxt_txt))

        _re_plain_subhead = re.compile(
            r"^(?:[一二三四五六七八九十]+、|[（(][一二三四五六七八九十]+[）)]|(?:附件|格式)\s*(?:\d+|[一二三四五六七八九十]+)|\d+\.\d+\s+\S)"
        )

        for ch_idx, (ch_title, ch_content) in enumerate(chapters):
            # 章节标题：Heading 1 样式标记结构（导航窗格/目录可见），黑体三号加粗
            h = doc.add_paragraph(style="Heading 1")
            h.paragraph_format.space_before = Pt(16)
            h.paragraph_format.space_after = Pt(12)
            h.paragraph_format.keep_with_next = True
            h.paragraph_format.keep_together = True
            if use_formal_cover:
                if ch_idx > 0:
                    h.paragraph_format.page_break_before = True
            else:
                if include_toc or ch_idx > 0:
                    h.paragraph_format.page_break_before = True
            display_ch_title = _normalize_export_text((ch_title or f"第{ch_idx + 1}章").strip())
            if is_dark_bid:
                display_ch_title = strip_dark_bid_placeholders(display_ch_title, stats=dark_stats).strip() or f"第{ch_idx + 1}章"
            else:
                display_ch_title = substitute_text_placeholders(
                    display_ch_title, field_map, unresolved_out=unresolved_placeholders
                )
            h_run = h.add_run(display_ch_title)
            _style_run(h_run, "黑体", 16, bold=True)

            sanitized_content = _normalize_export_text(strip_leaked_selfcheck(ch_content or ""))
            raw_lines = sanitized_content.split("\n")
            first_non_empty_checked = False
            chapter_img = (chapter_images or {}).get(ch_idx)
            img_embedded = False
            fig_seq_box = [1]
            current_subheading = display_ch_title

            table_buf: list = []
            line_idx = 0
            n_lines = len(raw_lines)
            while line_idx < n_lines:
                raw_line = raw_lines[line_idx]
                stripped = raw_line.strip()

                if is_dark_bid:
                    stripped = strip_dark_bid_placeholders(stripped, stats=dark_stats).strip()

                if not first_non_empty_checked and stripped:
                    first_non_empty_checked = True
                    if _is_duplicate_chapter_title(stripped, display_ch_title):
                        line_idx += 1
                        continue

                # ── 1. 非暗标模式处理 {{shareholders.table}} 表格占位符 ──
                if not is_dark_bid and _RE_SHAREHOLDERS_TABLE_PH.search(stripped):
                    if table_buf:
                        _flush_table(doc, table_buf)
                        table_buf = []
                    parts = _RE_SHAREHOLDERS_TABLE_PH.split(stripped)
                    for part_idx, seg in enumerate(parts):
                        seg_clean = substitute_text_placeholders(
                            seg.strip(), field_map, unresolved_out=unresolved_placeholders
                        )
                        if seg_clean:
                            _add_prose_line(seg_clean)
                        if part_idx < len(parts) - 1:
                            sh_rows = build_shareholders_table_rows(effective_profile)
                            if sh_rows:
                                _flush_table(doc, sh_rows)
                                shareholders_table_rendered = True
                            else:
                                if "{{shareholders.table}}" not in unresolved_placeholders:
                                    unresolved_placeholders.append("{{shareholders.table}}")
                                _add_prose_line("【待补：股东名单及出资结构表】")
                    line_idx += 1
                    continue

                # ── 2. 非暗标模式处理 [[证照:...]] 原件贴图（含身份证正反面同页配对与单实例证照去重） ──
                if not is_dark_bid and CERT_PLACEHOLDER_RE.search(stripped):
                    if table_buf:
                        _flush_table(doc, table_buf)
                        table_buf = []

                    cert_matches = list(CERT_PLACEHOLDER_RE.finditer(stripped))
                    # 检测独立行正反面身份证相邻配对
                    if len(cert_matches) == 1 and stripped == cert_matches[0].group(0):
                        first_info = parse_cert_tag_match(cert_matches[0])
                        first_slot = first_info["slot_key"]
                        pair_back_map = {
                            "legal_rep_id_front": ("legal_rep_id_back", "法定代表人身份证（正反面）"),
                            "authorized_rep_id_front": ("authorized_rep_id_back", "授权代表身份证（正反面）"),
                        }
                        if first_slot in pair_back_map:
                            expected_back, pair_cap = pair_back_map[first_slot]
                            peek = line_idx + 1
                            while peek < n_lines and not raw_lines[peek].strip():
                                peek += 1
                            if peek < n_lines:
                                next_stripped = raw_lines[peek].strip()
                                next_matches = list(CERT_PLACEHOLDER_RE.finditer(next_stripped))
                                if len(next_matches) == 1 and next_stripped == next_matches[0].group(0):
                                    next_info = parse_cert_tag_match(next_matches[0])
                                    if next_info["slot_key"] == expected_back:
                                        _embed_paired_id_cards(
                                            ch_idx,
                                            fig_seq_box,
                                            first_slot,
                                            expected_back,
                                            first_info["caption"] or next_info["caption"],
                                            pair_cap,
                                            current_subheading,
                                        )
                                        line_idx = peek + 1
                                        continue

                    # 若行内混有正文文字与 [[证照:...]]，先输出清洗后的正文，再顺次贴图
                    prose_only = CERT_PLACEHOLDER_RE.sub("", stripped).strip()
                    if prose_only:
                        prose_sub = substitute_text_placeholders(
                            prose_only, field_map, unresolved_out=unresolved_placeholders
                        )
                        if prose_sub.strip():
                            _add_prose_line(prose_sub.strip())

                    for cm in cert_matches:
                        cinfo = parse_cert_tag_match(cm)
                        _embed_standard_cert_tag(
                            ch_idx,
                            fig_seq_box,
                            cinfo["slot_key"],
                            cinfo["keyword"],
                            cinfo["caption"],
                            current_subheading,
                        )
                    line_idx += 1
                    continue

                # ── 3. 非暗标模式对普通行及 Markdown 表格行先做文本占位符替换 ──
                if not is_dark_bid and "{{" in stripped:
                    stripped = substitute_text_placeholders(
                        stripped, field_map, unresolved_out=unresolved_placeholders
                    )

                # Markdown 表格行：先缓存，遇到非表格行时统一落表
                if stripped.startswith("|") and stripped.endswith("|") and stripped.count("|") >= 2:
                    table_buf.append([c.strip() for c in stripped.strip("|").split("|")])
                    line_idx += 1
                    continue
                if table_buf:
                    _flush_table(doc, table_buf)
                    table_buf = []

                if not stripped:
                    line_idx += 1
                    continue
                # 水平线（--- / *** 等）直接跳过
                if set(stripped) <= set("-—*_·~ "):
                    line_idx += 1
                    continue
                # 引用块：去掉 > 前缀按正文处理
                if stripped.startswith(">"):
                    stripped = stripped.lstrip("> ").strip()
                    if not stripped:
                        line_idx += 1
                        continue

                # Markdown 标题（# ~ ######）→ Heading 样式子标题（章标题是 Heading 1，正文内标题降一级）
                if stripped.startswith("#"):
                    level = len(stripped) - len(stripped.lstrip("#"))
                    text = _clean_inline(stripped[level:].strip())
                    if text:
                        current_subheading = text
                        style_level = min(level + 1, 8)
                        hp = doc.add_paragraph(style=f"Heading {style_level}")
                        hp.paragraph_format.space_before = Pt(8)
                        hp.paragraph_format.space_after = Pt(6)
                        hp.paragraph_format.keep_with_next = True
                        hp.paragraph_format.keep_together = True
                        run = hp.add_run(text)
                        size = 15 if style_level == 2 else (14 if style_level == 3 else 12)
                        font = "黑体" if style_level <= 3 else "楷体"
                        _style_run(run, font, size, bold=True)
                    line_idx += 1
                    continue

                # [插图位置] / 【插图】类占位标记：严格仅在允许插图的小节内原位替换嵌入配图
                if (stripped.startswith("[") and stripped.endswith("]") and "插图" in stripped) or (
                    stripped.startswith("【") and stripped.endswith("】") and "插图" in stripped
                ) or (stripped.startswith("[") and stripped.endswith("]") and len(stripped) <= 40):
                    if "插图" in stripped:
                        can_embed_here = (
                            chapter_img is not None
                            and not img_embedded
                            and not _is_non_illustration_section(display_ch_title)
                            and not _is_non_illustration_section(current_subheading)
                        )
                        if can_embed_here:
                            img_embedded = _embed_picture_centered(doc, chapter_img)
                            if img_embedded:
                                embedded_illustration_count += 1
                                m_fig = _RE_STANDALONE_FIG_PLACEHOLDER.match(stripped)
                                fig_desc = (m_fig.group(1) or "").strip() if m_fig else ""
                                if fig_desc and not _next_non_empty_starts_with_fig_caption(raw_lines, line_idx):
                                    _add_fig_caption(ch_idx, fig_seq_box[0], fig_desc)
                                fig_seq_box[0] += 1
                        line_idx += 1
                        continue
                    p_cap = doc.add_paragraph()
                    p_cap.alignment = WD_ALIGN_PARAGRAPH.CENTER
                    p_cap.paragraph_format.first_line_indent = Pt(0)
                    p_cap.paragraph_format.keep_with_next = True
                    _style_run(p_cap.add_run(stripped), "楷体", 12, color=RGBColor(0x94, 0xA3, 0xB8))
                    line_idx += 1
                    continue

                # 追踪无 # 前缀的显式子标题，便于证照交叉引用与插图边界精准定位
                if len(stripped) <= 60 and not any(ch in stripped for ch in "。！？；") and _re_plain_subhead.match(stripped):
                    current_subheading = _clean_inline(stripped)

                inline_fig_hit = _RE_INLINE_FIG_PLACEHOLDER.search(stripped)
                if inline_fig_hit:
                    stripped = _RE_INLINE_FIG_PLACEHOLDER.sub(r"《\1》", stripped)

                _add_prose_line(stripped)

                if inline_fig_hit:
                    can_embed_here = (
                        chapter_img is not None
                        and not img_embedded
                        and not _is_non_illustration_section(display_ch_title)
                        and not _is_non_illustration_section(current_subheading)
                    )
                    if can_embed_here:
                        img_embedded = _embed_picture_centered(doc, chapter_img)
                        if img_embedded:
                            embedded_illustration_count += 1
                            fig_desc = (inline_fig_hit.group(1) or "").strip()
                            if fig_desc and not _next_non_empty_starts_with_fig_caption(raw_lines, line_idx):
                                _add_fig_caption(ch_idx, fig_seq_box[0], fig_desc)
                            fig_seq_box[0] += 1

                line_idx += 1

            if table_buf:
                _flush_table(doc, table_buf)

            # 严禁在未标注 [插图位置：...] 时盲目将配图追加到章末（避免错位贴到表单附件或封面后）
            if chapter_img is not None and not img_embedded:
                skipped_illustrations.append(display_ch_title)

    # 终扫全篇段落与表格单元格，确保零漏网占位符
    _sweep_document_placeholders(
        doc,
        is_dark_bid=is_dark_bid,
        field_map=field_map,
        unresolved_out=unresolved_placeholders,
        dark_stats=dark_stats,
    )

    if has_toc:
        populate_docx_toc(doc, config=None, max_level=3, _sync_index=False)
    index_rows_populated = populate_docx_index_tables(doc, config=None)

    if use_formal_cover:
        _configure_three_section_headers_footers(
            doc,
            project_name or "投标文件",
            has_toc=has_toc,
            volume_title=clean_volume_title or None,
        )

    if assembly_report is not None:
        assembly_report.clear()
        assembly_report.update({
            "is_dark_bid": bool(is_dark_bid),
            "profile_id": str(effective_profile.id) if effective_profile is not None else None,
            "profile_name": str(getattr(effective_profile, "name", "") or "") if effective_profile is not None else "",
            "watermark_enabled": bool(enable_watermark and effective_wm_text and not is_dark_bid),
            "watermark_text": effective_wm_text,
            "embedded_certificates": embedded_cert_images,
            "embedded_slots": embedded_slots,
            "deduped_cert_references": deduped_cert_references,
            "missing_certificates": missing_certificates,
            "unresolved_placeholders": unresolved_placeholders,
            "shareholders_table_rendered": shareholders_table_rendered,
            "embedded_illustrations": embedded_illustration_count,
            "skipped_illustrations": skipped_illustrations,
            "index_rows_populated": index_rows_populated,
            "dark_bid_blocked_placeholders": dark_stats["blocked_placeholder_count"],
            "dark_bid_blocked_certs": dark_stats["blocked_cert_count"],
        })

    return doc


def _flush_table(doc, rows: list):
    """把连续的 Markdown 表格行渲染成标准 Word 表格（含跨页重复表头与防断行）"""
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn

    rows = [r for r in rows if not all(set(c) <= set("-: ") for c in r)]  # 去掉 |---|---| 分隔行
    if not rows:
        return
    cols = max(len(r) for r in rows)
    table = doc.add_table(rows=len(rows), cols=cols)
    try:
        table.style = "Table Grid"
    except Exception:
        pass
    for ri, row in enumerate(rows):
        trPr = table.rows[ri]._tr.get_or_add_trPr()
        if ri == 0 and trPr.find(qn("w:tblHeader")) is None:
            trPr.append(OxmlElement("w:tblHeader"))
        if trPr.find(qn("w:cantSplit")) is None:
            trPr.append(OxmlElement("w:cantSplit"))
        for ci in range(cols):
            cell = table.cell(ri, ci)
            cell.text = ""
            cp = cell.paragraphs[0]
            txt = _clean_inline(row[ci]) if ci < len(row) else ""
            run = cp.add_run(txt)
            _style_run(run, "仿宋", 12, bold=(ri == 0))


_RE_COVER_SECTION_TITLE = re.compile(r"(?:封面|扉页)\s*$")
_RE_VOL_MD_HEADING = re.compile(r"^(#{1,6})\s+(.+)$")
_RE_VOL_CN_H1 = re.compile(r"^[一二三四五六七八九十百千万]+\s*、\s*\S")
_RE_VOL_CN_H2 = re.compile(r"^[（(][一二三四五六七八九十百千万]+[）)]\s*\S")
_RE_VOL_DEC_H3 = re.compile(r"^\d+\s*[\.．、]\s*\S")
_RE_VOL_DEC_H4 = re.compile(r"^[（(]\d+[）)]\s*\S")
_RE_VOL_DEC_2 = re.compile(r"^\d+\.\d+(?!\.\d)\s+\S")
_RE_VOL_DEC_3 = re.compile(r"^\d+\.\d+\.\d+(?!\.\d)\s+\S")
_RE_VOL_DEC_4 = re.compile(r"^\d+\.\d+\.\d+\.\d+\s+\S")
_RE_VOL_ATTACHMENT = re.compile(
    r"^(?:附件|格式)\s*(?:\d+|[一二三四五六七八九十百]+)(?:[\s、.．:：\-—]+\S.*)?$"
)
_RE_VOL_PART_SEC = re.compile(r"^第[一二三四五六七八九十百千万\d]+[节篇项]\s*\S")
_RE_VOL_COVER_KV = re.compile(r"^([^：:\n]{2,24})[：:]\s*(.*)$")


def _is_cover_section_title(title: str) -> bool:
    clean = _clean_inline((title or "").strip())
    if not clean:
        return False
    norm = _RE_DUP_PREFIX.sub("", clean).strip() or clean
    return bool(_RE_COVER_SECTION_TITLE.search(norm)) and len(norm) <= 24


def _is_pure_cover_body(body: str) -> bool:
    """判断首小节正文是否为纯封面信息（不含表格/证照/长篇条款），可优雅合并至分册正式封面。"""
    from services.company_vault import CERT_PLACEHOLDER_RE

    text = (body or "").strip()
    if not text:
        return True
    if CERT_PLACEHOLDER_RE.search(text):
        return False
    if len(text) > 900:
        return False

    non_empty = [ln.strip() for ln in text.splitlines() if ln.strip()]
    if len(non_empty) > 30:
        return False
    table_lines = [ln for ln in non_empty if ln.startswith("|") and ln.endswith("|") and ln.count("|") >= 2]
    if len(table_lines) >= 2:
        return False
    return True


def _extract_cover_metadata_from_body(
    body: str,
    *,
    field_map: dict[str, tuple[str, str]] | None = None,
    is_dark_bid: bool = False,
) -> tuple[dict[str, str], list[tuple[str, str]]]:
    """从首小节“xxx封面”正文中抽取可用封面键值，用于优雅合并至正式分册封面。"""
    from services.company_vault import substitute_text_placeholders

    if is_dark_bid or not (body or "").strip():
        return {}, []

    overrides: dict[str, str] = {}
    extra_lines: list[tuple[str, str]] = []
    seen_extra: set[str] = set()

    key_mapping: list[tuple[tuple[str, ...], str]] = [
        (("项目编号", "采购编号", "招标编号", "文件编号"), "project_code"),
        (("标段", "包号", "分包", "包件"), "lot_no"),
        (("投标人", "供应商", "响应供应商", "投标单位"), "bidder_name"),
        (("法定代表人", "法人代表"), "legal_rep"),
        (("授权代表", "委托代理人", "授权委托人"), "authorized_rep"),
        (("投标日期", "编制日期", "递交日期", "日期"), "bid_date"),
    ]
    skip_labels = ("项目名称", "采购项目", "分册名称", "分册", "投标文件", "响应文件")

    for raw_ln in body.splitlines():
        ln = _clean_inline(raw_ln.strip())
        if not ln or ln.startswith("#") or set(ln) <= set("-—*_·~ "):
            continue
        if field_map and "{{" in ln:
            ln = substitute_text_placeholders(ln, field_map)
        if ln in ("正本", "副本"):
            overrides.setdefault("copy_type", ln)
            continue
        m = _RE_VOL_COVER_KV.match(ln)
        if not m:
            continue
        lbl = m.group(1).strip()
        val = m.group(2).strip()
        if not val or set(val) <= set("_—-─=／/ ") or "待补" in val or "待填" in val:
            continue
        if any(sk in lbl for sk in skip_labels):
            continue

        matched_field: str | None = None
        for kws, target_key in key_mapping:
            if any(k in lbl for k in kws):
                matched_field = target_key
                break
        if matched_field:
            overrides.setdefault(matched_field, val)
        elif lbl not in seen_extra and len(val) <= 60:
            seen_extra.add(lbl)
            extra_lines.append((lbl, val))

    return overrides, extra_lines


def _looks_like_plain_heading_line(line: str, *, allow_colon: bool = False) -> bool:
    s = _clean_inline((line or "").strip())
    if not s or len(s) > 65:
        return False
    if any(ch in s for ch in "。！？；"):
        return False
    if not allow_colon and ("：" in s or ":" in s):
        return False
    return True


def _promote_body_headings(
    body_text: str,
    *,
    md_shift: int = 0,
    promote_plain_cn: bool = False,
    promote_dec_2: bool = False,
) -> str:
    """将分册子章节正文内部的下级标题顺次提升（保持在 Heading 1 之下逐级递增）。"""
    if not body_text:
        return ""
    lines = body_text.splitlines()
    out: list[str] = []
    in_code = False

    has_cn_h2 = promote_plain_cn and any(
        _looks_like_plain_heading_line(ln.strip()) and _RE_VOL_CN_H2.match(_clean_inline(ln.strip()))
        for ln in lines
        if ln.strip() and not ln.strip().startswith("|")
    )

    for raw_ln in lines:
        st = raw_ln.strip()
        if st.startswith("```"):
            in_code = not in_code
            out.append(raw_ln)
            continue
        if in_code or not st or (st.startswith("|") and st.endswith("|") and st.count("|") >= 2):
            out.append(raw_ln)
            continue

        m_md = _RE_VOL_MD_HEADING.match(st)
        if m_md:
            if md_shift > 0:
                cur_lvl = len(m_md.group(1))
                new_lvl = max(1, min(cur_lvl - md_shift, 6))
                out.append(f"{'#' * new_lvl} {m_md.group(2).strip()}")
            else:
                out.append(raw_ln)
            continue

        clean_st = _clean_inline(st)
        if promote_plain_cn and _looks_like_plain_heading_line(clean_st):
            if _RE_VOL_CN_H2.match(clean_st):
                out.append(f"# {clean_st}")
                continue
            if _RE_VOL_DEC_H3.match(clean_st) and not _RE_VOL_DEC_2.match(clean_st):
                out.append(f"{'##' if has_cn_h2 else '#'} {clean_st}")
                continue
            if _RE_VOL_DEC_H4.match(clean_st):
                out.append(f"{'###' if has_cn_h2 else '##'} {clean_st}")
                continue
            if _RE_VOL_DEC_2.match(clean_st):
                out.append(f"{'##' if has_cn_h2 else '#'} {clean_st}")
                continue
        elif promote_dec_2 and _looks_like_plain_heading_line(clean_st):
            if _RE_VOL_DEC_3.match(clean_st):
                out.append(f"# {clean_st}")
                continue
            if _RE_VOL_DEC_4.match(clean_st):
                out.append(f"## {clean_st}")
                continue

        out.append(raw_ln)
    return "\n".join(out).strip()


def split_volume_chapter_content(
    volume_title: str,
    content: str,
    outline_children: list[dict[str, Any]] | None = None,
    *,
    field_map: dict[str, tuple[str, str]] | None = None,
    is_dark_bid: bool = False,
) -> dict[str, Any]:
    """将顶层分册章节的正文拆分为独立分册的一级章列表（Heading 1），旗下层级顺次提升。

    特性：
    - 兼容 Markdown #/##/###、中文一、二、/附件N/格式N、1.1/1.2 及大纲 children 引导拆分；
    - 若分册第 1 小节本身为“xxx封面”且不含正文表格/证照，优雅提取封面元数据并合并至正式分册封面，避免重复丑陋封面章；
    - 严禁在 Markdown 表格或代码块内部误拆分。
    """
    from services.generate.skills.content_gen_skill import strip_leaked_selfcheck

    clean_vol_title = _normalize_export_text((volume_title or "").strip()) or "分册"
    sanitized = _normalize_export_text(strip_leaked_selfcheck(content or "")).strip()
    if not sanitized:
        return {
            "sections": [(clean_vol_title, "")],
            "sub_section_count": 1,
            "cover_overrides": {},
            "cover_extra_lines": [],
            "merged_cover_section": False,
        }

    lines = sanitized.splitlines()
    # 剥离首行与分册标题本身重复的标题行
    first_non_empty = next((i for i, ln in enumerate(lines) if ln.strip()), None)
    if first_non_empty is not None and _is_duplicate_chapter_title(lines[first_non_empty].strip(), clean_vol_title):
        lines = lines[first_non_empty + 1 :]

    # 构建大纲子节点标题归一化集合
    outline_norms: set[str] = set()
    if isinstance(outline_children, list):
        for child in outline_children:
            if isinstance(child, dict):
                ct = str(child.get("title") or "").strip()
            else:
                ct = str(child or "").strip()
            if ct:
                norm_c = _normalize_title_for_cmp(ct)
                if norm_c:
                    outline_norms.add(norm_c)

    # 扫描每一非表格/非代码块行的标题特征
    in_code = False
    line_meta: list[dict[str, Any]] = []
    for idx, raw_ln in enumerate(lines):
        st = raw_ln.strip()
        if st.startswith("```"):
            in_code = not in_code
            continue
        if in_code or not st:
            continue
        if st.startswith("|") and st.endswith("|") and st.count("|") >= 2:
            continue

        m_md = _RE_VOL_MD_HEADING.match(st)
        md_level = len(m_md.group(1)) if m_md else 0
        heading_txt = _clean_inline(m_md.group(2).strip()) if m_md else _clean_inline(st)
        norm_txt = _normalize_title_for_cmp(heading_txt)

        is_outline_hit = bool(
            outline_norms
            and norm_txt
            and norm_txt in outline_norms
            and len(heading_txt) <= 68
            and not any(ch in heading_txt for ch in "。！？；")
        )
        is_cn_h1 = bool(not md_level and _looks_like_plain_heading_line(heading_txt) and _RE_VOL_CN_H1.match(heading_txt))
        is_att = bool(
            not md_level
            and _looks_like_plain_heading_line(heading_txt, allow_colon=True)
            and _RE_VOL_ATTACHMENT.match(heading_txt)
        )
        is_part = bool(not md_level and _looks_like_plain_heading_line(heading_txt) and _RE_VOL_PART_SEC.match(heading_txt))
        is_dec2 = bool(not md_level and _looks_like_plain_heading_line(heading_txt) and _RE_VOL_DEC_2.match(heading_txt))
        is_dec1 = bool(
            not md_level
            and _looks_like_plain_heading_line(heading_txt)
            and _RE_VOL_DEC_H3.match(heading_txt)
            and not _RE_VOL_DEC_2.match(heading_txt)
        )

        if md_level or is_outline_hit or is_cn_h1 or is_att or is_part or is_dec2 or is_dec1:
            line_meta.append({
                "idx": idx,
                "md_level": md_level,
                "title": heading_txt,
                "norm": norm_txt,
                "is_outline_hit": is_outline_hit,
                "is_cn_h1": is_cn_h1,
                "is_att": is_att,
                "is_part": is_part,
                "is_dec2": is_dec2,
                "is_dec1": is_dec1,
            })

    boundary_entries: list[dict[str, Any]] = []
    md_shift = 0
    promote_plain_cn = False
    promote_dec_2 = False

    outline_hits = [m for m in line_meta if m["is_outline_hit"]]
    distinct_outline_hits = {m["norm"] for m in outline_hits}
    md_entries = [m for m in line_meta if m["md_level"] > 0]
    cn_att_entries = [m for m in line_meta if m["is_cn_h1"] or m["is_att"] or m["is_part"]]
    dec2_entries = [m for m in line_meta if m["is_dec2"]]
    dec1_entries = [m for m in line_meta if m["is_dec1"]]

    if len(distinct_outline_hits) >= 2:
        # 优先使用大纲子节点定位（同时保留同级未列出的兄弟标题）
        hit_md_levels = [m["md_level"] for m in outline_hits if m["md_level"] > 0]
        target_md = min(hit_md_levels) if hit_md_levels else 0
        seen_idx: set[int] = set()
        for m in line_meta:
            if m["is_outline_hit"] or (target_md and m["md_level"] == target_md) or (
                not target_md and (m["is_cn_h1"] or m["is_att"])
            ):
                if m["idx"] not in seen_idx:
                    seen_idx.add(m["idx"])
                    boundary_entries.append(m)
        if target_md > 0:
            md_shift = target_md
        elif any(m["is_cn_h1"] for m in boundary_entries):
            promote_plain_cn = True
        elif any(m["is_dec2"] for m in boundary_entries):
            promote_dec_2 = True
    elif md_entries:
        min_md = min(m["md_level"] for m in md_entries)
        top_md = [m for m in md_entries if m["md_level"] == min_md]
        if len(top_md) >= 2 or not cn_att_entries:
            boundary_entries = top_md
            md_shift = min_md
        else:
            boundary_entries = cn_att_entries
            promote_plain_cn = any(m["is_cn_h1"] for m in boundary_entries)
    elif cn_att_entries:
        boundary_entries = cn_att_entries
        promote_plain_cn = any(m["is_cn_h1"] for m in boundary_entries)
    elif len(dec2_entries) >= 2:
        boundary_entries = dec2_entries
        promote_dec_2 = True
    elif len(dec1_entries) >= 2:
        boundary_entries = dec1_entries

    if not boundary_entries:
        return {
            "sections": [(clean_vol_title, "\n".join(lines).strip())],
            "sub_section_count": 1,
            "cover_overrides": {},
            "cover_extra_lines": [],
            "merged_cover_section": False,
        }

    # 提取首个子节前的导语（若有实质内容且非封面元数据）
    preamble_raw = "\n".join(lines[: boundary_entries[0]["idx"]]).strip()
    cover_overrides: dict[str, str] = {}
    cover_extra_lines: list[tuple[str, str]] = []
    raw_sections: list[tuple[str, str]] = []

    if preamble_raw:
        if _is_pure_cover_body(preamble_raw):
            ov, ex = _extract_cover_metadata_from_body(preamble_raw, field_map=field_map, is_dark_bid=is_dark_bid)
            cover_overrides.update(ov)
            cover_extra_lines.extend(ex)
        else:
            raw_sections.append((f"{clean_vol_title}总述", preamble_raw))

    for b_idx, entry in enumerate(boundary_entries):
        start_ln = entry["idx"] + 1
        end_ln = boundary_entries[b_idx + 1]["idx"] if b_idx + 1 < len(boundary_entries) else len(lines)
        body_raw = "\n".join(lines[start_ln:end_ln]).strip()
        promoted_body = _promote_body_headings(
            body_raw,
            md_shift=md_shift,
            promote_plain_cn=promote_plain_cn,
            promote_dec_2=promote_dec_2,
        )
        raw_sections.append((entry["title"], promoted_body))

    total_sub_count = len(raw_sections)
    merged_cover = False

    # 若首小节本身就是“xxx封面”且属于纯封面信息，优雅合并至正式分册封面，避免正文中出现丑陋重复封面章
    if len(raw_sections) >= 2 and _is_cover_section_title(raw_sections[0][0]) and _is_pure_cover_body(raw_sections[0][1]):
        ov, ex = _extract_cover_metadata_from_body(
            raw_sections[0][1],
            field_map=field_map,
            is_dark_bid=is_dark_bid,
        )
        for k, v in ov.items():
            cover_overrides.setdefault(k, v)
        seen_ex = {k for k, _ in cover_extra_lines}
        for k, v in ex:
            if k not in seen_ex:
                seen_ex.add(k)
                cover_extra_lines.append((k, v))
        raw_sections = raw_sections[1:]
        merged_cover = True

    return {
        "sections": raw_sections,
        "sub_section_count": total_sub_count,
        "cover_overrides": cover_overrides,
        "cover_extra_lines": cover_extra_lines,
        "merged_cover_section": merged_cover,
    }


def _extract_outline_children_map(outline_tree: Any) -> dict[str, list[dict[str, Any]]]:
    """从 Outline.tree 提取顶层章节的归一化标题/ID 到 children 列表的映射。"""
    nodes: list[dict[str, Any]] = []
    if isinstance(outline_tree, dict):
        for key in ("chapters", "sections", "nodes", "items"):
            val = outline_tree.get(key)
            if isinstance(val, list):
                nodes = [n for n in val if isinstance(n, dict)]
                break
    elif isinstance(outline_tree, list):
        nodes = [n for n in outline_tree if isinstance(n, dict)]

    mapping: dict[str, list[dict[str, Any]]] = {}
    for node in nodes:
        children = node.get("children")
        if not isinstance(children, list) or not children:
            continue
        nid = str(node.get("id") or "").strip()
        if nid:
            mapping[f"id:{nid}"] = children
        ntitle = str(node.get("title") or "").strip()
        norm_t = _normalize_title_for_cmp(ntitle)
        if norm_t:
            mapping[f"title:{norm_t}"] = children
    return mapping


def _select_volume_illustration_map(
    sections: list[tuple[str, str]],
    img_path: Path | None,
) -> dict[int, Path]:
    """分册模式下，仅将章节配图绑定到明确含 [插图位置：...] 且允许插图的首个技术/方案小节。"""
    if img_path is None or not img_path.exists():
        return {}
    for sec_idx, (sec_title, sec_body) in enumerate(sections):
        if _is_non_illustration_section(sec_title):
            continue
        if _RE_INLINE_FIG_PLACEHOLDER.search(sec_body or "") or any(
            _RE_STANDALONE_FIG_PLACEHOLDER.match(ln.strip())
            for ln in (sec_body or "").splitlines()
            if ln.strip()
        ):
            return {sec_idx: img_path}
    return {}


def build_volume_document(
    project_name: str,
    volume_title: str,
    volume_content: str,
    *,
    outline_children: list[dict[str, Any]] | None = None,
    chapter_image: Path | None = None,
    include_toc: bool = True,
    cover: dict[str, Any] | None = None,
    company_profile: Any | None = None,
    company_assets: list[Any] | None = None,
    is_dark_bid: bool = False,
    enable_watermark: bool = False,
    watermark_text: str = "",
    assembly_report: dict[str, Any] | None = None,
) -> tuple[Any, dict[str, Any]]:
    """构建单个顶层分册的完全独立 Word 文档（专属封面 + 仅本册目录 + 顺次提升子节 + 独立页码从 1 起算）。"""
    from services.company_vault import resolve_profile_field_map

    field_map = resolve_profile_field_map(None if is_dark_bid else company_profile)
    split_info = split_volume_chapter_content(
        volume_title,
        volume_content,
        outline_children=outline_children,
        field_map=field_map,
        is_dark_bid=is_dark_bid,
    )
    sections = split_info["sections"]

    effective_cover: dict[str, Any] | None = None
    if cover is not None and not is_dark_bid:
        effective_cover = dict(cover)
        for k, v in (split_info.get("cover_overrides") or {}).items():
            if not str(effective_cover.get(k) or "").strip() and v:
                effective_cover[k] = v

    vol_img_map = _select_volume_illustration_map(sections, chapter_image)
    doc = build_bid_document(
        project_name or "投标文件",
        sections,
        chapter_images=vol_img_map,
        include_toc=include_toc,
        cover=effective_cover,
        company_profile=company_profile,
        company_assets=company_assets,
        is_dark_bid=is_dark_bid,
        enable_watermark=enable_watermark,
        watermark_text=watermark_text,
        assembly_report=assembly_report,
        volume_title=volume_title,
        cover_extra_lines=split_info.get("cover_extra_lines") or None,
    )
    return doc, split_info


async def export_project_volumes(
    project_id: str,
    db: Any,
    *,
    template: str | None = None,
    include_pdf: bool = False,
    include_toc: bool = True,
    include_cover: bool | None = None,
    copy_type: str | None = None,
    cover_override: dict[str, Any] | None = None,
    company_profile_id: str | None = None,
    enable_watermark: bool | None = None,
    watermark_text: str | None = None,
    allow_expired_certs: bool = False,
    llm: Any = None,
) -> dict[str, Any]:
    """按顶层目录将项目拆分为多个完全独立的 .docx（及可选 .pdf）分册文件，并打包为分册标书包 .zip。

    所有产物均落在 `exports/{project_id}/` 目录下，天然兼容 `GET /api/format/download?path=...` 鉴权下载。
    """
    import shutil
    import tempfile
    import zipfile

    from sqlalchemy import select

    from services.company_vault import (
        find_referenced_expired_assets,
        load_profile_assets,
        resolve_company_profile_for_project,
    )
    from services.format.skills.docx_format_skill import DocxFormatSkill
    from services.format.watermark import default_watermark_text
    from services.models import Chapter, Outline, Project

    if db is None:
        raise ValueError("缺少数据库上下文，无法查询项目与章节")
    pid = str(project_id or "").strip()
    if not pid:
        raise ValueError("缺少project_id")

    proj_res = await db.execute(select(Project).where(Project.id == pid))
    project = proj_res.scalar_one_or_none()
    if not project:
        raise LookupError("项目不存在")

    raw_template = template
    if not raw_template and isinstance(project.config, dict) and project.config.get("export_template"):
        raw_template = project.config.get("export_template")
    effective_template = normalize_export_template(raw_template)
    tpl_cfg = DocxFormatSkill._load_template_config(effective_template)
    is_dark_bid = bool(tpl_cfg.get("strip_metadata", False)) or effective_template == "技术标暗标"

    if is_dark_bid:
        effective_include_cover = False
    elif include_cover is None:
        effective_include_cover = True
    else:
        effective_include_cover = bool(include_cover)

    ch_res = await db.execute(
        select(Chapter)
        .where(Chapter.project_id == pid)
        .order_by(Chapter.sort_order)
    )
    all_chapters = ch_res.scalars().all()
    chapters = [c for c in all_chapters if c.content and c.content.strip()]
    if not chapters:
        raise ValueError("没有已生成正文的章节，请先生成正文再导出")

    # 读取大纲树以辅助精准定位分册子目录
    outline_children_map: dict[str, list[dict[str, Any]]] = {}
    try:
        ol_res = await db.execute(select(Outline).where(Outline.project_id == pid))
        outline_obj = ol_res.scalar_one_or_none()
        if outline_obj is not None and outline_obj.tree:
            outline_children_map = _extract_outline_children_map(outline_obj.tree)
    except Exception as ol_err:
        logger.debug(f"[分册导出] 读取大纲树忽略: {ol_err}")

    chapter_pairs = [(c.title or "", c.content or "") for c in chapters]
    company_profile = None
    company_assets: list[Any] = []
    effective_wm_enabled = False
    effective_wm_text = ""

    if not is_dark_bid:
        company_profile = await resolve_company_profile_for_project(
            db,
            project,
            explicit_profile_id=company_profile_id,
        )
        if company_profile is not None:
            company_assets = await load_profile_assets(db, company_profile.id)

        if company_assets and not allow_expired_certs:
            expired_refs = find_referenced_expired_assets(chapter_pairs, company_assets)
            if expired_refs:
                desc = "、".join(
                    f"{item['title']}(到期日:{item['expires_at']})"
                    for item in expired_refs[:5]
                )
                raise ValueError(
                    f"导出已拦截：标书引用的证照已过期（{desc}），请先更新证照或勾选允许导出草稿"
                )

        saved_wm = (
            project.config.get("export_watermark")
            if isinstance(project.config, dict) and isinstance(project.config.get("export_watermark"), dict)
            else {}
        )
        if enable_watermark is not None:
            effective_wm_enabled = bool(enable_watermark)
        elif "enabled" in saved_wm:
            effective_wm_enabled = bool(saved_wm.get("enabled"))
        else:
            effective_wm_enabled = company_profile is not None

        if watermark_text is not None and str(watermark_text).strip():
            effective_wm_text = str(watermark_text).strip()
        elif str(saved_wm.get("text") or "").strip():
            effective_wm_text = str(saved_wm.get("text")).strip()
        else:
            effective_wm_text = default_watermark_text(project.name)

    base_cover: dict[str, Any] | None = None
    if effective_include_cover and not is_dark_bid:
        base_cover = await resolve_project_cover(
            db,
            project,
            copy_type=copy_type,
            override=cover_override,
            company_profile=company_profile,
        )

    settings = get_settings()
    export_dir = (settings.get_exports_dir() / str(project.id)).resolve()
    export_dir.mkdir(parents=True, exist_ok=True)
    ill_dir = settings.get_projects_dir() / pid / "illustrations"

    safe_project_name = re.sub(r'[\\/:*?"<>|]', "_", (project.name or "投标文件")).strip()[:50] or "投标文件"

    volumes_out: list[dict[str, Any]] = []
    zip_entries: list[tuple[Path, str]] = []
    warnings: list[str] = []

    with tempfile.TemporaryDirectory(prefix="bid_vol_build_") as tmp_dir:
        tmp_root = Path(tmp_dir)

        for vol_idx, ch in enumerate(chapters, start=1):
            vol_title = _normalize_export_text((ch.title or f"第{vol_idx}分册").strip()) or f"第{vol_idx}分册"
            safe_vol_title = re.sub(r'[\\/:*?"<>|]', "_", vol_title).strip()[:40] or f"分册{vol_idx}"
            vol_filename = f"{vol_idx:02d}_{safe_vol_title}.docx"
            vol_final_path = (export_dir / vol_filename).resolve()

            # 匹配本分册对应的大纲子节点
            ch_children = (
                outline_children_map.get(f"title:{_normalize_title_for_cmp(vol_title)}")
                or (outline_children_map.get(f"id:{ch.outline_id}") if ch.outline_id else None)
            )
            ch_img = ill_dir / f"{ch.id}.png" if ill_dir.exists() else None
            if ch_img is not None and not ch_img.exists():
                ch_img = None

            vol_report: dict[str, Any] = {}
            doc, split_info = build_volume_document(
                project.name or "投标文件",
                vol_title,
                ch.content or "",
                outline_children=ch_children,
                chapter_image=ch_img,
                include_toc=include_toc,
                cover=base_cover,
                company_profile=company_profile,
                company_assets=company_assets,
                is_dark_bid=is_dark_bid,
                enable_watermark=effective_wm_enabled,
                watermark_text=effective_wm_text,
                assembly_report=vol_report,
            )

            raw_tmp_path = tmp_root / f"vol_{vol_idx:02d}.docx"
            doc.save(str(raw_tmp_path))

            built_path = raw_tmp_path
            if effective_template and effective_template != "none":
                try:
                    fmt_ctx = SkillContext(
                        project_id=pid,
                        db=db,
                        llm=llm,
                        parameters={
                            "file_path": str(raw_tmp_path),
                            "template": effective_template,
                            "mode": "format",
                            "config": {"heading_level_shift": 1},
                        },
                    )
                    fmt_res = await DocxFormatSkill().safe_execute(fmt_ctx)
                    fmt_out = (fmt_res.data or {}).get("output_path", "") if fmt_res.success else ""
                    if fmt_out and Path(fmt_out).exists():
                        built_path = Path(fmt_out)
                        if not include_toc:
                            from docx import Document as _DocxDocument

                            fdoc = _DocxDocument(str(built_path))
                            populate_docx_index_tables(fdoc, config=tpl_cfg or None)
                            fdoc.save(str(built_path))
                    else:
                        warnings.append(f"分册《{vol_title}》模板排版回退为原始导出")
                except Exception as fmt_err:
                    logger.warning(f"[分册导出] 分册《{vol_title}》模板排版失败: {fmt_err}")
                    warnings.append(f"分册《{vol_title}》模板排版失败：{fmt_err}")

            shutil.copy2(built_path, vol_final_path)
            zip_entries.append((vol_final_path, vol_filename))

            pdf_path_str: str | None = None
            if include_pdf:
                try:
                    from services.format.skills.pdf_export_skill import PdfExportSkill

                    pdf_res = await PdfExportSkill().safe_execute(
                        SkillContext(
                            project_id=pid,
                            db=None,
                            llm=None,
                            parameters={
                                "input_path": str(vol_final_path),
                                "output_dir": str(export_dir),
                                "template": effective_template,
                            },
                        )
                    )
                    out_pdf = (pdf_res.data or {}).get("output_path", "") if pdf_res.success else ""
                    if out_pdf and Path(out_pdf).is_file():
                        resolved_pdf = Path(out_pdf).resolve()
                        pdf_path_str = str(resolved_pdf)
                        zip_entries.append((resolved_pdf, resolved_pdf.name))
                    else:
                        warnings.append(f"分册《{vol_title}》PDF 转换失败，仅保留 Word")
                except Exception as pdf_err:
                    logger.warning(f"[分册导出] 分册《{vol_title}》PDF 转换异常: {pdf_err}")
                    warnings.append(f"分册《{vol_title}》PDF 转换异常，仅保留 Word")

            word_count = (
                int(ch.word_count)
                if (ch.word_count is not None and int(ch.word_count) > 0)
                else len(re.sub(r"\s+", "", ch.content or ""))
            )

            volumes_out.append({
                "volume_index": vol_idx,
                "chapter_id": str(ch.id),
                "title": vol_title,
                "docx_path": str(vol_final_path),
                "filename": vol_filename,
                "pdf_path": pdf_path_str,
                "sub_section_count": int(split_info["sub_section_count"]),
                "word_count": word_count,
            })

    zip_filename = f"{safe_project_name}_分册标书包.zip"
    zip_path = (export_dir / zip_filename).resolve()
    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as zf:
        for src, arcname in zip_entries:
            zf.write(src, arcname)

    return {
        "project_id": str(project.id),
        "template": effective_template,
        "zip_path": str(zip_path),
        "zip_filename": zip_filename,
        "volumes": volumes_out,
        "generated_chapters": f"{len(chapters)}/{len(all_chapters)}",
        "files": [{"name": arc, "size": src.stat().st_size} for src, arc in zip_entries],
        "total_size": zip_path.stat().st_size,
        "warnings": warnings,
    }


class BidDocxExportSkill(Skill):
    name = "bid_docx_export"
    description = "把项目已生成正文的章节导出为排版后的 Word 文档(.docx)"
    category = "output"
    version = "1.2.0"
    triggers = ["导出Word", "导出word", "导出docx", "Word导出", "导出投标文件"]

    async def execute(self, ctx: SkillContext) -> SkillResult:
        import time as _time

        from sqlalchemy import select

        from services.format.skills.docx_format_skill import DocxFormatSkill

        project_id = str(ctx.parameters.get("project_id") or ctx.project_id or "").strip()
        raw_template = ctx.parameters.get("template")
        include_toc = bool(ctx.parameters.get("include_toc", True))
        raw_include_cover = ctx.parameters.get("include_cover")
        copy_type = str(ctx.parameters.get("copy_type") or "").strip() or None
        cover_override = ctx.parameters.get("cover") if isinstance(ctx.parameters.get("cover"), dict) else None

        if not ctx.db:
            return SkillResult(success=False, error="缺少数据库上下文，无法查询章节")
        if not project_id:
            return SkillResult(success=False, error="缺少project_id")

        from services.models import Chapter, Project

        result = await ctx.db.execute(select(Project).where(Project.id == project_id))
        project = result.scalar_one_or_none()
        if not project:
            return SkillResult(success=False, error="项目不存在")

        if not raw_template and isinstance(project.config, dict) and project.config.get("export_template"):
            raw_template = project.config.get("export_template")
        template = normalize_export_template(raw_template)
        tpl_cfg = DocxFormatSkill._load_template_config(template)
        is_dark_bid = bool(tpl_cfg.get("strip_metadata", False)) or template == "技术标暗标"

        if is_dark_bid:
            # 技术标暗标强制省略正式封面，杜绝投标人信息暴露
            include_cover = False
        elif raw_include_cover is None:
            include_cover = True
        else:
            include_cover = bool(raw_include_cover)

        chapter_result = await ctx.db.execute(
            select(Chapter)
            .where(Chapter.project_id == project_id)
            .order_by(Chapter.sort_order)
        )
        all_chapters = chapter_result.scalars().all()
        chapters = [c for c in all_chapters if c.content and c.content.strip()]
        if not chapters:
            return SkillResult(success=False, error="没有已生成正文的章节，请先生成正文再导出")

        try:
            import docx  # noqa: F401
        except ImportError:
            return SkillResult(success=False, error="服务器缺少 python-docx 库，无法导出 Word")

        from services.company_vault import (
            find_referenced_expired_assets,
            load_profile_assets,
            resolve_company_profile_for_project,
        )
        from services.format.watermark import default_watermark_text

        chapter_pairs = [(c.title or "", c.content or "") for c in chapters]
        explicit_profile_id = str(ctx.parameters.get("company_profile_id") or "").strip() or None
        allow_expired_certs = bool(ctx.parameters.get("allow_expired_certs", False))

        company_profile = None
        company_assets: list[Any] = []
        enable_watermark = False
        watermark_text = ""

        if not is_dark_bid:
            company_profile = await resolve_company_profile_for_project(
                ctx.db,
                project,
                explicit_profile_id=explicit_profile_id,
            )
            if company_profile is not None:
                company_assets = await load_profile_assets(ctx.db, company_profile.id)

            # 过期证照导出硬拦截（除非用户显式勾选 allow_expired_certs 导出草稿）
            if company_assets and not allow_expired_certs:
                expired_refs = find_referenced_expired_assets(chapter_pairs, company_assets)
                if expired_refs:
                    desc = "、".join(
                        f"{item['title']}(到期日:{item['expires_at']})"
                        for item in expired_refs[:5]
                    )
                    return SkillResult(
                        success=False,
                        error=f"导出已拦截：标书引用的证照已过期（{desc}），请先更新证照或勾选允许导出草稿",
                    )

            saved_wm = (
                project.config.get("export_watermark")
                if isinstance(project.config, dict) and isinstance(project.config.get("export_watermark"), dict)
                else {}
            )
            raw_enable_wm = ctx.parameters.get("enable_watermark")
            if raw_enable_wm is not None:
                enable_watermark = bool(raw_enable_wm)
            elif "enabled" in saved_wm:
                enable_watermark = bool(saved_wm.get("enabled"))
            else:
                enable_watermark = company_profile is not None

            raw_wm_text = ctx.parameters.get("watermark_text")
            if raw_wm_text is not None and str(raw_wm_text).strip():
                watermark_text = str(raw_wm_text).strip()
            elif str(saved_wm.get("text") or "").strip():
                watermark_text = str(saved_wm.get("text")).strip()
            else:
                watermark_text = default_watermark_text(project.name)

        settings = get_settings()
        chapter_images: dict[int, Path] = {}
        ill_dir = settings.get_projects_dir() / project_id / "illustrations"
        if ill_dir.exists():
            for idx, ch in enumerate(chapters):
                candidate = ill_dir / f"{ch.id}.png"
                if candidate.exists():
                    chapter_images[idx] = candidate

        cover_data: dict[str, Any] | None = None
        if include_cover and not is_dark_bid:
            cover_data = await resolve_project_cover(
                ctx.db,
                project,
                copy_type=copy_type,
                override=cover_override,
                company_profile=company_profile,
            )

        assembly_report: dict[str, Any] = {}
        doc = build_bid_document(
            project.name or "投标文件",
            chapter_pairs,
            chapter_images=chapter_images,
            include_toc=include_toc,
            cover=cover_data,
            company_profile=company_profile,
            company_assets=company_assets,
            is_dark_bid=is_dark_bid,
            enable_watermark=enable_watermark,
            watermark_text=watermark_text,
            assembly_report=assembly_report,
        )

        export_dir = settings.get_exports_dir() / str(project.id)
        export_dir.mkdir(parents=True, exist_ok=True)
        safe_name = re.sub(r'[\\/:*?"<>|]', "_", (project.name or "投标文件"))[:50]
        file_path = export_dir / f"{safe_name}_{_time.strftime('%Y%m%d_%H%M%S')}.docx"
        doc.save(str(file_path))

        # 按所选模板直接排版（模板 YAML 由 DocxFormatSkill 按 template 参数加载）
        final_path: Path = file_path
        format_warning = None
        if template and template != "none":
            try:
                from services.format.skills.docx_format_skill import DocxFormatSkill

                # heading_level_shift=1：正文中"一、（一）1."或"1. / 1.1"等编号标题整体降一级，
                # 位于章标题（Heading 1）之下，避免与章标题同级
                fmt_ctx = SkillContext(
                    project_id=project_id,
                    db=ctx.db,
                    llm=ctx.llm,
                    parameters={
                        "file_path": str(file_path),
                        "template": template,
                        "mode": "format",
                        "config": {"heading_level_shift": 1},
                    },
                )
                fmt_result = await DocxFormatSkill().safe_execute(fmt_ctx)
                out_path = (fmt_result.data or {}).get("output_path", "") if fmt_result.success else ""
                if out_path and Path(out_path).exists():
                    final_path = Path(out_path)
                    if not include_toc:
                        from docx import Document as _DocxDocument

                        fdoc = _DocxDocument(str(final_path))
                        populate_docx_index_tables(fdoc, config=tpl_cfg or None)
                        fdoc.save(str(final_path))
                else:
                    format_warning = (fmt_result.error or "排版未产出文件") + "，已回退为原始导出"
            except Exception as e:
                logger.warning(f"[导出Word] 模板排版失败 template={template}: {e}")
                format_warning = f"排版失败：{e}，已回退为原始导出"

        return SkillResult(
            success=True,
            data={
                "output_path": str(final_path),
                "raw_path": str(file_path),
                "filename": f"{safe_name}.docx",
                "generated_chapters": f"{len(chapters)}/{len(all_chapters)}",
                "embedded_illustrations": assembly_report.get("embedded_illustrations", 0),
                "embedded_certificates": assembly_report.get("embedded_certificates", 0),
                "assembly_report": assembly_report,
                "format_warning": format_warning,
            },
            warnings=[format_warning] if format_warning else [],
        )
