"""投标文件 Word 导出技能。

把项目已生成正文的章节组装为 Word 文档（.docx）并按模板排版。
文档结构用 Title / Heading 1..5 样式标记，包含首页大标题、自动目录域（TOC）
与各章正文（支持 Markdown 表格、行内加粗、章节配图自动嵌入及重复章标题剔除）。
"""
from __future__ import annotations

import json
import logging
import re
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any
from urllib.parse import quote

from core.settings import get_settings
from core.skill_engine.base import Skill, SkillContext, SkillResult

logger = logging.getLogger(__name__)


def generate_export_id() -> str:
    """为每次导出批次生成唯一隔离目录标识，避免新导出覆盖旧产物。"""
    return f"exp_{datetime.now().strftime('%Y%m%d_%H%M%S')}_{uuid.uuid4().hex[:8]}"


def build_export_download_url(project_id: str, export_id: str, filename: str | None = None) -> str:
    """构造按 export_id 隔离的稳定下载 URL。"""
    base = f"/api/format/exports/{quote(str(project_id), safe='')}/{quote(str(export_id), safe='')}/download"
    if filename:
        return f"{base}?filename={quote(str(filename), safe='')}"
    return base


def write_export_manifest(export_dir: Path, payload: dict[str, Any]) -> None:
    """在导出批次目录内写入 manifest.json，供按 export_id 下载与元数据回溯。"""
    try:
        manifest_path = export_dir / "manifest.json"
        manifest_path.write_text(
            json.dumps(payload, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
    except Exception as exc:
        logger.debug(f"[导出] 写入 manifest.json 失败: {exc}")

_RE_DUP_PREFIX = re.compile(
    r"^(?:第[一二三四五六七八九十百千万\d]+[章节篇部分]\s*|[一二三四五六七八九十]+、\s*|\d+(?:\.\d+)*[\.．、\s]+)"
)
_RE_ATTACHMENT_HEADING = re.compile(
    r"^(?:(?:[一二三四五六七八九十百千万]+\s*、|[（(][一二三四五六七八九十百千万\d]+[）)]|\d+(?:\.\d+)*\s*[\.．、])\s*)?"
    r"(?:附件|格式|附表)\s*(?:\d+(?:[-—\.]\d+)?|[一二三四五六七八九十百千万零]+)(?:(?:\s*[:：、.．\-—]\s*|\s+|(?=[《（(]))\S.*)?$"
)
_RE_ATT_PREFIX = re.compile(
    r"^(?:附件|格式|附表)\s*(?:\d+(?:[-—\.]\d+)?|[一二三四五六七八九十百千万零]+)\s*[:：、.．\-—\s]*"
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


def _is_attachment_heading_text(text: str) -> bool:
    """判断段落文本是否为 附件1..N / 格式1..N / 附表1..N 短标题（允许冒号，排除长句与句末标点）。"""
    s = _normalize_export_text((text or "").strip())
    if not s or len(s) > 60:
        return False
    if any(ch in s for ch in "。！？；"):
        return False
    return bool(_RE_ATTACHMENT_HEADING.match(s))


def _strip_heading_prefix_for_index(title: str) -> str:
    """剥离章号/中文序号/附件N/格式N/附表N前缀，便于索引表按核心标题词精准对齐。"""
    t = _normalize_export_text((title or "").strip())
    t2 = _RE_DUP_PREFIX.sub("", t).strip() or t
    t3 = _RE_ATT_PREFIX.sub("", t2).strip() or t2
    t4 = t3.strip("《》\"' ")
    return t4 or t3 or t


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
            elif (
                txt
                and sname not in ("BidCover", "Title", "标题")
                and not sname.upper().startswith("TOC")
                and re.sub(r"\s+", "", txt) != "目录"
            ):
                if _is_attachment_heading_text(txt):
                    lvl = 2
                elif fmt_helper is not None:
                    lbl = fmt_helper._detect_para_label(
                        para,
                        txt,
                        heading_shift=1,
                        config={"_has_chinese_headings": has_cn_headings},
                    )
                    if lbl == "attachment":
                        lvl = 2
                    elif lbl.startswith("h") and lbl[1:].isdigit():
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


def _sync_para_pageref_cached_pages(para, bm_to_page: dict[str, int], pageref_re: re.Pattern[str]) -> bool:
    """同步单个段落内全部 PAGEREF <bookmark> 域的缓存页码文本。"""
    from docx.oxml.ns import qn

    changed = False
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


def _sync_table_pageref_cached_pages(doc, bm_to_page: dict[str, int]) -> bool:
    """将精确页码同步到全文正文段落与表格单元格中已存在的 PAGEREF <bookmark> 域缓存文本。"""
    changed = False
    pageref_re = re.compile(r"\bPAGEREF\s+([^\s\\]+)", re.IGNORECASE)
    for para in doc.paragraphs:
        if _sync_para_pageref_cached_pages(para, bm_to_page, pageref_re):
            changed = True
    for tbl in doc.tables:
        seen_tcs: set[Any] = set()
        for row in tbl.rows:
            for cell in row.cells:
                tc_elem = cell._tc
                if tc_elem in seen_tcs:
                    continue
                seen_tcs.add(tc_elem)
                for para in cell.paragraphs:
                    if _sync_para_pageref_cached_pages(para, bm_to_page, pageref_re):
                        changed = True
    return changed


_INDEX_STOP_WORDS: frozenset[str] = frozenset({
    "投标人", "投标文件", "响应文件", "招标", "招标文件", "采购", "采购人", "招标人",
    "复印件", "扫描件", "原件", "加盖", "公章", "提供", "具有", "具备", "满足", "符合",
    "要求", "条款", "内容", "情况", "说明", "相关", "有效", "详见", "参见", "本册",
    "以下", "如下", "以及", "及其", "或者", "评分", "评审", "标准", "细则", "因素",
    "要素", "指标", "分值", "得分", "备注", "序号", "完全", "响应情况", "偏离",
    "无偏离", "正偏离", "负偏离", "是否", "确认",
})

_INDEX_TRIVIAL_CELL_VALUES: frozenset[str] = frozenset({
    "是", "否", "有", "无", "具备", "满足", "符合", "响应", "完全响应", "完全满足",
    "满足要求", "无偏离", "正偏离", "负偏离", "合格", "通过", "√", "✓", "☑", "—", "-", "/", "略",
})

_RE_INDEX_SELF_SECTION = re.compile(
    r"(?:索引表|索引目录|评审索引|评标索引|资格审查索引|内容索引|响应索引|评分索引|偏离索引|封面|扉页|^目\s*录$)"
)
_RE_HDR_PAGE_CUE = re.compile(r"(?:页码|所在页|对应页|起止页|起止页码|页次|页数|响应页|投标页|文件页|参见页|引用页|^页$)")
_RE_HDR_PAGE_EXCLUDE = re.compile(r"(?:网页|首页|主页|分页)")
_RE_HDR_COMBINED_CUE = re.compile(r"(?:章节|位置|证明|材料|佐证|索引|内容|响应|名称|文件|对应|偏离|参见|引用)")
_RE_HDR_CHAPTER_CUE = re.compile(
    r"(?:所在章节|对应章节|响应章节|参见章节|引用章节|章节号|章节名称|章节位置|响应位置|对应位置|所在位置|引用位置|章节索引|响应索引|索引位置|内容索引|投标文件对应|^位置$|^索引$|^章节$)"
)
_RE_HDR_CHAPTER_EXCLUDE = re.compile(r"(?:^序号$|^编号$|^索引号$|^项目编号$|^条款号$|^条款编号$)")
_RE_HDR_EVIDENCE_CUE = re.compile(
    r"(?:佐证材料|佐证文件|佐证依据|证明材料|证明文件|证明资料|偏离说明及佐证|偏离说明及证明|对应文件|对应材料|支撑材料|依据文件|响应材料)"
)
_RE_HDR_RESPONSE_STATUS_CUE = re.compile(
    r"(?:我方响应情况|响应情况|响应结论|是否满足|是否响应|响应状态|满足情况|偏离情况|偏离结论|符合情况|是否符合|符合性|响应结果)"
)
_RE_HDR_INFER_CANDIDATE = re.compile(
    r"(?:备注|说明|响应情况|响应说明|偏离说明|具体说明|自评说明|附注|补充说明|其他说明|响应内容|对应说明)"
)
_RE_HDR_INDEX_TABLE_SIGNAL = re.compile(
    r"(?:评审|评标|评分|资格|条款|招标要求|采购需求|技术要求|商务要求|响应|偏离|审查|标准|细则|要素|事项)"
)
_RE_HDR_NEVER_REF_COL = re.compile(
    r"(?:^序号$|^编号$|^索引号$|^项目编号$|^条款号$|^条款编号$|^分值$|^满分$|^权重$"
    r"|^单价|^总价|^金额|^数量|^单位$|^证书编号|^证书号|^有效期|^发证|^型号|^规格|^品牌|^名称$)"
)
_RE_INDEX_SUMMARY_ROW = re.compile(r"^(?:合计|总计|小计|总分|注[：:]|说明[：:])")
_RE_INDEX_SEQ_ONLY = re.compile(r"^(?:\d+(?:\.\d+)*|[（(]?\d+[）)]|[一二三四五六七八九十]+|[A-Za-z]\d?)$")
_RE_INDEX_PLACEHOLDER_NOISE = re.compile(
    r"(?:【[^】]*待补[^】]*】|\[[^\]]*待补[^\]]*\]|【待填[^】]*】|\[待填[^\]]*\]|【请填[^】]*】|\[请填[^\]]*\]"
    r"|待填(?:写)?页码|待补页码|待补充|待填写|待填|待补|待定|待核对|待确认|自动生成"
    r"|[（(]\s*(?:详见|参见|见)?\s*第\s*[XxNn_＿？?\d\-~—]*\s*页\s*[）)]"
    r"|(?:详见|参见|见)?\s*第\s*[XxNn_＿？?]+\s*[章节页]"
    r"|(?:详见|参见|见)?\s*第\s*\d+\s*(?:[-~—]\s*\d+\s*)?页"
    r"|(?<![A-Za-z0-9])[Pp]\.?\s*(?:\d+|[XxNn]+|[_＿]{2,})(?:\s*[-~—]\s*\d+)?(?![A-Za-z0-9])"
    r"|^[—\-_/\\\.·…\s无略]+$)"
)
_RE_HEADING_PREFIX_TAG = re.compile(
    r"^(第[一二三四五六七八九十百千万\d]+[章节篇部分]|(?:附件|格式|附表)\s*(?:\d+(?:[-—\.]\d+)?|[一二三四五六七八九十]+)|[一二三四五六七八九十]+、|[（(][一二三四五六七八九十\d]+[）)]|\d+(?:\.\d+)*[\.．、]?)"
)

_PH_REF_TOKEN = (
    r"(?:【[^】]*(?:待补|待填|请填|页码|章节|位置|索引)[^】]*】"
    r"|\[[^\]]*(?:待补|待填|请填|页码|章节|位置|索引)[^\]]*\]"
    r"|[XxNn_＿？?]+)"
)
_RE_CELL_EXPLICIT_REF_PH = re.compile(
    r"(?:【[^】]*(?:页码|页次|所在页|对应页|起止页|章节|位置|索引)[^】]*】"
    r"|\[[^\]]*(?:页码|页次|所在页|对应页|起止页|章节|位置|索引)[^\]]*\]"
    r"|待填(?:写)?页码|待补页码"
    r"|(?:详见|参见|见于|见)?\s*第\s*" + _PH_REF_TOKEN + r"\s*[章节页]"
    r"|(?:详见|参见|见于|见)\s*(?:【[^】]*(?:待补|待填|请填)[^】]*】|\[[^\]]*(?:待补|待填|请填)[^\]]*\]|待填写|待补充|待填|待补|[_＿]{2,}|[XxNn]{2,})"
    r"|[（(]\s*(?:详见|参见|见于|见)\s*(?:【[^】]*】|\[[^\]]*\]|第?\s*[XxNn_＿？?]+\s*[章节页]|待填写|待补|待补充)\s*[）)]"
    r"|(?<![A-Za-z0-9])[Pp]\.?\s*(?:[XxNn]+|[_＿]{2,})(?![A-Za-z0-9]))"
)
_RE_CELL_GENERIC_PH = re.compile(
    r"^(?:【\s*(?:待填写|待填|待补|待补充|待定|待核对|待确认|空白|请填写)(?:[：:][^】]*)?\s*】"
    r"|\[\s*(?:待填写|待填|待补|待补充|待定|待核对|待确认|空白|请填写)(?:[：:][^\]]*)?\s*\]"
    r"|待填(?:写)?页码|待补页码|待填写|待补充|待填|待补|待定|待核对|待确认|自动生成"
    r"|第\s*[XxNn_＿？?]+\s*[章节页](?:\s*第\s*[XxNn_＿？?]+\s*[节页])?"
    r"|[Pp]\.?\s*(?:[XxNn]+|[_＿]{2,})"
    r"|[—\-_/\\\.·…\s_＿]+)$"
)
_RE_CELL_INLINE_PLACEHOLDER = re.compile(
    r"(?:[（(]\s*(?:详见|参见|见于|见)?\s*(?:第\s*" + _PH_REF_TOKEN + r"\s*章\s*)?(?:第?\s*" + _PH_REF_TOKEN + r"\s*[章节页]|【[^】]*(?:待补|待填|请填|页码|章节|位置|索引)[^】]*】|\[[^\]]*(?:待补|待填|请填|页码|章节|位置|索引)[^\]]*\]|待填(?:写)?页码|待填写|待补充|待填|待补|[Pp]\.?\s*(?:[XxNn]+|[_＿]{2,}))\s*[）)]"
    r"|(?:详见|参见|见于|见)\s*第\s*" + _PH_REF_TOKEN + r"\s*章\s*第\s*" + _PH_REF_TOKEN + r"\s*[节页]"
    r"|(?:详见|参见|见于|见)\s*第?\s*" + _PH_REF_TOKEN + r"\s*[章节页]"
    r"|(?:详见|参见|见于|见)\s*(?:【[^】]*(?:待补|待填|请填|页码|章节|位置|索引)[^】]*】|\[[^\]]*(?:待补|待填|请填|页码|章节|位置|索引)[^\]]*\]|待填(?:写)?页码|待填写|待补充|待填|待补|[_＿]{2,}|[XxNn]{2,}|[Pp]\.?\s*(?:[XxNn]+|[_＿]{2,}))"
    r"|第\s*" + _PH_REF_TOKEN + r"\s*章(?:\s*第\s*" + _PH_REF_TOKEN + r"\s*[节页])?"
    r"|第\s*" + _PH_REF_TOKEN + r"\s*[节页]"
    r"|【[^】]*(?:待补|待填|请填|页码|章节|位置|索引)[^】]*】"
    r"|\[[^\]]*(?:待补|待填|请填|页码|章节|位置|索引)[^\]]*\]"
    r"|待填(?:写)?页码|待补页码|待填写|待补充|待填|待补|待定|待核对|待确认|自动生成"
    r"|(?<![A-Za-z0-9])[Pp]\.?\s*(?:[XxNn]+|[_＿]{2,})(?![A-Za-z0-9]))"
)
_RE_INLINE_CROSSREF_PH = re.compile(
    r"(?:[（(]\s*(?:详见|参见|见于|见)\s*(?:第\s*" + _PH_REF_TOKEN + r"\s*章\s*)?(?:第?\s*" + _PH_REF_TOKEN + r"\s*[章节页]|[Pp]\.?\s*(?:[XxNn]+|[_＿]{2,})|【[^】]*(?:待补|待填|请填|页码|章节|位置|索引)[^】]*】|\[[^\]]*(?:待补|待填|请填|页码|章节|位置|索引)[^\]]*\]|待填(?:写)?页码|待填写|待补充|待填|待补)\s*[）)]"
    r"|(?:详见|参见|见于|见)\s*第\s*" + _PH_REF_TOKEN + r"\s*章\s*第\s*" + _PH_REF_TOKEN + r"\s*[节页]"
    r"|(?:详见|参见|见于|见)\s*第?\s*" + _PH_REF_TOKEN + r"\s*[章节页]"
    r"|(?:详见|参见|见于|见)\s*(?:【[^】]*(?:待补|待填|请填|页码|章节|位置|索引)[^】]*】|\[[^\]]*(?:待补|待填|请填|页码|章节|位置|索引)[^\]]*\]|待填(?:写)?页码|待填写|待补充|待填|待补|[Pp]\.?\s*(?:[XxNn]+|[_＿]{2,}))"
    r"|第\s*" + _PH_REF_TOKEN + r"\s*章\s*第\s*" + _PH_REF_TOKEN + r"\s*[节页]"
    r"|第\s*" + _PH_REF_TOKEN + r"\s*[章节页]"
    r"|【[^】]*(?:待补|待填|请填)[^】]*(?:页码|页次|所在页|对应页|起止页|所在章节|对应章节|章节号|章节及页码|章节与页码|位置及页码|索引位置)[^】]*】"
    r"|\[[^\]]*(?:待补|待填|请填)[^\]]*(?:页码|页次|所在页|对应页|起止页|所在章节|对应章节|章节号|章节及页码|章节与页码|位置及页码|索引位置)[^\]]*\]"
    r"|待填(?:写)?页码|待补页码"
    r"|(?<![A-Za-z0-9])[Pp]\.?\s*(?:[XxNn]{2,}|[_＿]{2,})(?![A-Za-z0-9]))"
)
_RE_GEN_INLINE_REF_SPAN = re.compile(
    r"(?:[（(]详见「[^」]+」[，,]\s*第\s*\d+\s*页[）)]|详见「[^」]+」[（(]\s*第\s*\d+\s*页\s*[）)])"
)
_RE_GEN_PLAIN_PAGEREF_SUFFIX = re.compile(r"[（(]\s*第\s*\d+\s*页\s*[）)]$")

# 招投标领域语义意图同义词簇：(查询触发词元组, 目标章节标题/摘要词元组, 标题命中加分, 正文命中加分)
_BID_DOMAIN_SYNONYM_CLUSTERS: tuple[tuple[tuple[str, ...], tuple[str, ...], float, float], ...] = (
    # 1. 投标函 / 响应函
    (
        ("投标函", "响应函", "投标承诺函", "投标书", "投标有效期", "报价承诺"),
        ("投标函", "响应函", "投标书"),
        15.0,
        5.0,
    ),
    # 2. 政府采购法二十二条 / 无重大违法 / 失信 / 信用记录 / 资格声明 / 廉洁 / 保密 / 诚信
    (
        ("二十二条", "第22条", "第二十二条", "重大违法", "违法记录", "资格声明", "非外资", "股权结构", "控股关系", "关联关系", "联合体"),
        ("重大违法", "二十二条", "资格声明", "声明函", "声明"),
        17.0,
        5.5,
    ),
    (
        ("二十二条", "第22条", "第二十二条", "重大违法", "违法记录", "无不良记录", "资格声明"),
        ("承诺书", "承诺", "资格"),
        10.0,
        3.5,
    ),
    (
        ("信用中国", "信用记录", "信用查询", "失信被执行人", "失信", "税收违法", "严重违法失信", "征信"),
        ("信用", "征信", "重大违法"),
        20.0,
        6.0,
    ),
    (
        ("信用中国", "信用记录", "信用查询", "失信被执行人", "失信", "税收违法", "严重违法失信", "征信"),
        ("声明", "承诺", "资格"),
        9.0,
        3.0,
    ),
    (
        ("廉洁", "反腐", "廉洁自律", "商业贿赂", "反商业贿赂", "无行贿"),
        ("廉洁", "反商业贿赂", "反腐"),
        22.0,
        7.0,
    ),
    (
        ("廉洁", "反腐", "廉洁自律", "商业贿赂", "反商业贿赂", "无行贿"),
        ("承诺书", "承诺", "声明"),
        9.0,
        3.0,
    ),
    (
        ("保密", "涉密", "保密责任", "保密义务", "信息保密"),
        ("保密", "涉密"),
        22.0,
        7.0,
    ),
    (
        ("保密", "涉密", "保密责任", "保密义务", "信息保密"),
        ("承诺书", "承诺"),
        9.0,
        3.0,
    ),
    (
        ("诚信", "守信", "军队采购", "诚实守信"),
        ("诚信", "守信"),
        20.0,
        6.0,
    ),
    (
        ("诚信", "守信", "军队采购", "诚实守信"),
        ("承诺书", "承诺", "声明"),
        9.0,
        3.0,
    ),
    (
        ("中小企业", "中小微", "小微企业", "监狱企业", "残疾人福利"),
        ("中小企业", "小微"),
        22.0,
        6.0,
    ),
    (
        ("中小企业", "中小微", "小微企业", "监狱企业", "残疾人福利"),
        ("声明函", "声明"),
        9.0,
        3.0,
    ),
    # 3. 营业执照 / 法人登记 / 主体资格
    (
        ("营业执照", "法人登记", "主体资格", "独立承担民事责任", "民事责任", "独立法人", "法人资格", "三证合一", "统一社会信用代码", "工商登记", "事业单位法人", "基本资格"),
        ("营业执照", "主体资格", "法人资格", "工商"),
        20.0,
        6.0,
    ),
    (
        ("营业执照", "法人登记", "主体资格", "独立承担民事责任", "民事责任", "独立法人", "法人资格", "三证合一", "统一社会信用代码", "工商登记", "事业单位法人", "基本资格"),
        ("基本资格", "资格证明"),
        10.0,
        3.5,
    ),
    # 4. 财务 / 审计 / 纳税 / 社保 / 开户
    (
        ("财务", "审计", "审计报告", "资产负债", "利润表", "现金流量", "财务状况", "会计师事务所", "财务会计制度"),
        ("财务", "审计", "财务状况"),
        20.0,
        6.0,
    ),
    (
        ("财务", "审计", "审计报告", "资产负债", "利润表", "现金流量", "财务状况", "会计师事务所", "财务会计制度"),
        ("资信", "资格"),
        8.0,
        3.0,
    ),
    (
        ("纳税", "完税", "税收", "税务", "依法缴纳税收", "社保", "社会保障", "社会保险", "缴费"),
        ("纳税", "完税", "税收", "社保", "社会保障", "缴费"),
        20.0,
        6.0,
    ),
    (
        ("纳税", "完税", "税收", "税务", "依法缴纳税收", "社保", "社会保障", "社会保险", "缴费"),
        ("资格",),
        8.0,
        3.0,
    ),
    (
        ("开户许可", "基本户", "基本存款账户", "银行资信", "银行账户"),
        ("开户", "基本户", "银行"),
        20.0,
        6.0,
    ),
    (
        ("开户许可", "基本户", "基本存款账户", "银行资信", "银行账户"),
        ("资信", "资格"),
        8.0,
        3.0,
    ),
    # 5. 法定代表人身份证明 / 授权委托书
    (
        ("法定代表人身份", "法人身份", "法人身份证", "法定代表人证明", "法定代表人资格"),
        ("法定代表人身份", "法人身份", "法定代表人", "法人证明"),
        18.0,
        5.5,
    ),
    (
        ("授权委托", "授权书", "委托书", "委托代理", "授权代表", "被授权人", "法人授权"),
        ("授权委托", "授权书", "委托书", "授权", "委托"),
        18.0,
        5.5,
    ),
    (
        ("法定代表人", "法人代表"),
        ("法定代表人", "法人", "授权", "委托"),
        9.0,
        3.5,
    ),
    # 6. 业绩 / 案例 / 同类项目 / 合同
    (
        ("业绩", "案例", "同类项目", "类似项目", "合同", "中标通知书", "验收报告", "项目经验", "履约经历", "成功案例"),
        ("业绩", "案例", "同类项目", "类似项目", "合同", "经验"),
        18.0,
        5.5,
    ),
    # 7. 资质 / 认证 / 证书
    (
        ("iso9001", "iso14001", "iso45001", "iso27001", "iso20000", "cmmi", "质量管理体系", "信息安全管理体系", "环境管理体系", "职业健康", "高新技术", "涉密资质", "安防", "等保", "软件著作权", "专利", "资质", "证书", "认证"),
        ("资质", "证书", "认证", "体系", "iso", "cmmi"),
        18.0,
        5.5,
    ),
    (
        ("iso9001", "iso14001", "iso45001", "iso27001", "iso20000", "cmmi", "质量管理体系", "信息安全管理体系", "环境管理体系", "职业健康", "高新技术", "涉密资质", "安防", "等保", "软件著作权", "专利", "资质", "证书", "认证"),
        ("能力", "资格"),
        8.0,
        3.0,
    ),
    # 8. 团队 / 项目经理 / 人员
    (
        ("团队", "项目经理", "人员", "工程师", "技术负责人", "驻场人员", "人员配备", "人员配置", "职称", "执业资格", "项目组成员", "组织机构", "核心成员"),
        ("团队", "项目经理", "人员", "人力资源"),
        18.0,
        5.5,
    ),
    (
        ("团队", "项目经理", "人员", "工程师", "技术负责人", "驻场人员", "人员配备", "人员配置", "职称", "执业资格", "项目组成员", "组织机构", "核心成员"),
        ("组织", "实施"),
        9.0,
        3.0,
    ),
    # 9. 售后 / 质保 / 维保 / 培训 / 应急 / 备件 / SLA
    (
        ("培训", "技术培训", "操作培训", "用户培训"),
        ("培训",),
        20.0,
        6.0,
    ),
    (
        ("培训", "技术培训", "操作培训", "用户培训"),
        ("售后", "服务"),
        9.0,
        3.0,
    ),
    (
        ("应急", "应急保障", "应急预案", "故障应急", "灾备演练"),
        ("应急",),
        20.0,
        6.0,
    ),
    (
        ("应急", "应急保障", "应急预案", "故障应急", "灾备演练"),
        ("售后", "运维", "保障"),
        9.0,
        3.0,
    ),
    (
        ("售后", "质保", "维保", "运维", "维护", "备件", "备品备件", "sla", "响应时间", "故障处理", "巡检", "驻场保障", "服务承诺", "保修"),
        ("售后", "质保", "维保", "运维", "维护", "备件"),
        20.0,
        6.0,
    ),
    (
        ("售后", "质保", "维保", "运维", "维护", "备件", "备品备件", "sla", "响应时间", "故障处理", "巡检", "驻场保障", "服务承诺", "保修"),
        ("服务", "保障"),
        9.0,
        3.0,
    ),
    # 10. 报价 / 价格 / 一览表 / 构成 / 保证金
    (
        ("保证金", "投标保证金", "保函", "履约保函"),
        ("保证金", "保函"),
        20.0,
        6.0,
    ),
    (
        ("保证金", "投标保证金", "保函", "履约保函"),
        ("报价", "资格"),
        8.0,
        3.0,
    ),
    (
        ("价格构成", "报价构成", "分项报价", "报价明细", "明细表", "单价", "费用构成"),
        ("构成", "分项", "明细", "报价", "价格"),
        15.0,
        5.0,
    ),
    (
        ("报价", "价格", "总价", "一览表", "开标一览", "报价说明"),
        ("报价", "价格", "一览表", "开标"),
        14.0,
        4.5,
    ),
    # 11. 商务偏离 / 技术偏离 / 技术方案 / 实施 / 质量 / 安全 / 验收
    (
        ("商务偏离", "商务条款", "付款方式", "交货期", "合同条款", "商务响应"),
        ("商务偏离", "商务条款", "商务响应", "偏离表", "商务"),
        15.0,
        5.0,
    ),
    (
        ("技术偏离", "技术参数", "规格参数", "核心指标", "性能指标", "功能指标", "技术规格", "技术响应"),
        ("技术偏离", "技术参数", "技术响应", "偏离表", "技术方案", "技术"),
        14.0,
        5.0,
    ),
    (
        ("架构", "总体设计", "系统设计", "技术方案", "设计方案", "核心技术", "功能设计", "平台", "国产化", "信创", "性能", "功能", "参数"),
        ("技术方案", "总体技术", "系统设计", "架构", "总体设计", "方案", "技术"),
        11.0,
        4.0,
    ),
    (
        ("实施", "进度", "工期计划", "里程碑", "部署", "施工组织", "项目计划", "交付", "安装调试"),
        ("实施", "进度", "部署", "施工", "项目计划", "交付", "方案"),
        13.0,
        4.5,
    ),
    (
        ("质量保障", "质量控制", "质量管理", "测试", "验收", "联调", "质量保证"),
        ("质量", "测试", "验收", "保障"),
        13.0,
        4.5,
    ),
    (
        ("安全方案", "信息安全", "网络安全", "数据安全", "安全防护", "保密措施", "等保"),
        ("安全", "防护", "等保", "保密"),
        13.0,
        4.5,
    ),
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


def _cell_has_pageref(cell) -> bool:
    from docx.oxml.ns import qn

    for instr in cell._tc.findall(".//" + qn("w:instrText")):
        if instr.text and "PAGEREF" in instr.text.upper():
            return True
    return False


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
    """识别内容索引表/评标索引表/资格审查索引表/偏离与响应索引表，返回表头行号及目标列索引。

    支持：
    1. 显式列头：页码/起止页码/页次/所在章节/参见章节/位置/索引/佐证材料/证明材料/证明文件/偏离说明及佐证/对应文件/引用位置；
    2. 单元格内容反推：即使表头为「备注 / 说明 / 响应情况」，只要列数据格出现章节/页码类占位词（或评审/偏离表中的待填写占位），
       自动纳入交叉引用回填；
    3. 同步识别「我方响应情况 / 响应结论 / 是否满足 / 响应状态 / 偏离情况」列用于消除空白/待填写。
    """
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
    evidence_cols: list[int] = []
    response_status_cols: list[int] = []

    for ci, cell in header_cells:
        raw_h = _normalize_export_text((cell.text or "").strip())
        h = re.sub(r"\s+", "", raw_h)
        col_headers[ci] = h
        if not h or len(h) > 28:
            continue
        has_page = bool(_RE_HDR_PAGE_CUE.search(h)) and not bool(_RE_HDR_PAGE_EXCLUDE.search(h))
        has_combined_loc = bool(_RE_HDR_COMBINED_CUE.search(h))
        is_chapter = bool(_RE_HDR_CHAPTER_CUE.search(h)) and not bool(_RE_HDR_CHAPTER_EXCLUDE.search(h))
        is_evidence = bool(_RE_HDR_EVIDENCE_CUE.search(h)) and not bool(_RE_HDR_CHAPTER_EXCLUDE.search(h))
        is_resp_status = bool(_RE_HDR_RESPONSE_STATUS_CUE.search(h))

        if has_page and has_combined_loc:
            combined_cols.append(ci)
        elif has_page:
            page_cols.append(ci)
        elif is_chapter:
            chapter_cols.append(ci)
        elif is_evidence:
            evidence_cols.append(ci)
        elif is_resp_status:
            response_status_cols.append(ci)

    chapter_col = chapter_cols[0] if chapter_cols else None
    page_col = page_cols[0] if page_cols else None
    combined_col = combined_cols[0] if combined_cols else None
    combined_is_evidence = False
    extra_evidence_cols: list[int] = []

    # 扩展列「佐证材料 / 证明材料 / 证明文件 / 偏离说明及佐证 / 对应文件」归位
    if evidence_cols:
        if page_col is not None and chapter_col is None:
            chapter_col = evidence_cols[0]
            extra_evidence_cols = evidence_cols[1:]
        elif combined_col is None and page_col is None:
            combined_col = evidence_cols[0]
            combined_is_evidence = True
            extra_evidence_cols = evidence_cols[1:]
        else:
            extra_evidence_cols = list(evidence_cols)

    # 若仅有“响应位置/索引/引用位置”类列且无单独页码列，将该列作为合并列写入“章节（第 PAGEREF 页）”
    if combined_col is None and page_col is None and chapter_col is not None:
        ch_hdr = col_headers.get(chapter_col, "")
        if any(k in ch_hdr for k in ("位置", "索引", "参见", "引用")):
            combined_col = chapter_col
            chapter_col = None

    # ── 单元格特征反推：扫描非显式列的数据格，发现章节/页码类占位词则纳入交叉引用回填 ──
    explicit_cols = {
        c for c in (chapter_col, page_col, combined_col, *extra_evidence_cols) if c is not None
    }
    table_has_eval_signal = bool(
        explicit_cols
        or response_status_cols
        or any(_RE_HDR_INDEX_TABLE_SIGNAL.search(hdr) for hdr in col_headers.values())
    )
    inferred_ref_cols: list[int] = []

    col_explicit_ref_hits: dict[int, int] = {}
    col_generic_ph_hits: dict[int, int] = {}
    col_existing_pageref_hits: dict[int, int] = {}

    for r_idx in range(header_row_idx + 1, len(table.rows)):
        row_cells = _dedup_row_cells(table.rows[r_idx])
        if len(row_cells) <= 1:
            continue
        for ci, cell in row_cells:
            if ci in explicit_cols:
                continue
            hdr = col_headers.get(ci, "")
            if _RE_HDR_NEVER_REF_COL.search(hdr):
                continue
            txt = _normalize_export_text((cell.text or "").strip())
            if _cell_has_pageref(cell):
                col_existing_pageref_hits[ci] = col_existing_pageref_hits.get(ci, 0) + 1
            if not txt:
                continue
            if _RE_CELL_EXPLICIT_REF_PH.search(txt):
                col_explicit_ref_hits[ci] = col_explicit_ref_hits.get(ci, 0) + 1
            elif _RE_CELL_GENERIC_PH.match(txt) or _RE_CELL_INLINE_PLACEHOLDER.search(txt):
                col_generic_ph_hits[ci] = col_generic_ph_hits.get(ci, 0) + 1

    for ci in sorted(col_headers.keys()):
        if ci in explicit_cols:
            continue
        hdr = col_headers.get(ci, "")
        if _RE_HDR_NEVER_REF_COL.search(hdr):
            continue
        if col_explicit_ref_hits.get(ci, 0) > 0 or col_existing_pageref_hits.get(ci, 0) > 0:
            inferred_ref_cols.append(ci)
            if ci in response_status_cols:
                response_status_cols.remove(ci)
        elif (
            table_has_eval_signal
            and col_generic_ph_hits.get(ci, 0) > 0
            and ci not in response_status_cols
            and _RE_HDR_INFER_CANDIDATE.search(hdr)
        ):
            inferred_ref_cols.append(ci)

    # 若存在响应状态列但该表没有任何显式/反推引用列，仅当响应状态列确实存在空白或待填写占位时才纳入处理
    has_ref_cols = bool(
        chapter_col is not None
        or page_col is not None
        or combined_col is not None
        or extra_evidence_cols
        or inferred_ref_cols
    )
    if not has_ref_cols:
        if not (response_status_cols and table_has_eval_signal):
            return None
        has_blank_or_ph_resp = False
        for r_idx in range(header_row_idx + 1, len(table.rows)):
            rc_map = {ci: cell for ci, cell in _dedup_row_cells(table.rows[r_idx])}
            if len(rc_map) <= 1:
                continue
            for rc in response_status_cols:
                if rc in rc_map:
                    v = _normalize_export_text((rc_map[rc].text or "").strip())
                    if not v or _RE_CELL_GENERIC_PH.match(v):
                        has_blank_or_ph_resp = True
                        break
            if has_blank_or_ph_resp:
                break
        if not has_blank_or_ph_resp:
            return None

    return {
        "header_row_idx": header_row_idx,
        "chapter_col": chapter_col,
        "page_col": page_col,
        "combined_col": combined_col,
        "combined_is_evidence": combined_is_evidence,
        "extra_evidence_cols": extra_evidence_cols,
        "inferred_ref_cols": inferred_ref_cols,
        "response_status_cols": response_status_cols,
        "col_headers": col_headers,
    }


def _strip_index_placeholders(text: str) -> str:
    cleaned = _normalize_export_text((text or "").strip())
    if not cleaned:
        return ""
    cleaned = _RE_GEN_INLINE_REF_SPAN.sub(" ", cleaned)
    cleaned = _RE_GEN_PLAIN_PAGEREF_SUFFIX.sub(" ", cleaned)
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
    return tokens[:28]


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
    title_norm = _strip_heading_prefix_for_index(raw_title).lower()

    score = 0.0
    title_hit = False

    # 1) 优先对齐目标单元格已有的部分章节文字（如“营业执照”、“附件3”、“第三章”、“2.1 系统架构”）
    if cell_hint and len(cell_hint) >= 2:
        hint_l = cell_hint.lower()
        hint_norm = _strip_heading_prefix_for_index(cell_hint).lower()

        if hint_l == title_l or (hint_norm and title_norm and hint_norm == title_norm):
            score += 60.0
            title_hit = True
        elif (hint_norm and title_norm and (hint_norm in title_norm or title_norm in hint_norm)) or (
            len(hint_l) >= 2 and (hint_l in title_l or (len(clean_l) >= 2 and clean_l in hint_l))
        ):
            score += 34.0
            title_hit = True

        # 显式前缀编号对齐（如“附件3”、“格式2”、“附表1”、“第2章”、“2.1”）
        m_hp = _RE_HEADING_PREFIX_TAG.match(cell_hint)
        m_tp = _RE_HEADING_PREFIX_TAG.match(raw_title)
        if m_hp and m_tp:
            hp_norm = re.sub(r"[\s\.．、:：]+$", "", m_hp.group(1))
            tp_norm = re.sub(r"[\s\.．、:：]+$", "", m_tp.group(1))
            if hp_norm and hp_norm == tp_norm:
                score += 28.0
                title_hit = True

        for kw in _index_keywords(cell_hint):
            if kw in title_l or kw in clean_l:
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
    if not merged_query and not cell_hint:
        return score

    for part in query_parts:
        p_norm = _strip_heading_prefix_for_index(part).lower()
        if len(p_norm) >= 2 and len(title_norm) >= 2:
            if p_norm == title_norm:
                score += 32.0
                title_hit = True
            elif p_norm in title_norm or title_norm in p_norm:
                ratio = min(len(p_norm), len(title_norm)) / max(len(p_norm), len(title_norm))
                score += 14.0 + 12.0 * ratio
                title_hit = True

        # 若评审要素中显式提到“附件3 / 格式2 / 附表1”
        m_qp = _RE_HEADING_PREFIX_TAG.match(part.strip())
        m_tp = _RE_HEADING_PREFIX_TAG.match(raw_title)
        if m_qp and m_tp:
            qp_n = re.sub(r"[\s\.．、:：]+$", "", m_qp.group(1))
            tp_n = re.sub(r"[\s\.．、:：]+$", "", m_tp.group(1))
            if qp_n and qp_n == tp_n and re.match(r"^(?:附件|格式|附表)", qp_n):
                score += 24.0
                title_hit = True

    q_kws = _index_keywords(merged_query)
    body_kw_score = 0.0
    for kw in q_kws:
        if kw in title_l or kw in clean_l:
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

    # 3) 招投标领域同义词意图加分（解决“政府采购法第二十二条”→“资格声明函”等词面低重合行）
    q_all_l = f"{merged_query} {cell_hint}".lower()
    domain_title_boost = 0.0
    domain_body_boost = 0.0
    for q_triggers, h_targets, t_weight, b_weight in _BID_DOMAIN_SYNONYM_CLUSTERS:
        if any(qt in q_all_l for qt in q_triggers):
            if any(ht in title_l or ht in clean_l for ht in h_targets):
                domain_title_boost = max(domain_title_boost, t_weight)
                title_hit = True
            elif any(ht in body_l for ht in h_targets):
                domain_body_boost = max(domain_body_boost, b_weight)
            elif parent_l and any(ht in parent_l for ht in h_targets):
                domain_body_boost = max(domain_body_boost, b_weight * 0.5)
    score += domain_title_boost + domain_body_boost

    # 标题命中时，优先略更具体的子章节（避免父级大章抢占具体子节）
    if title_hit:
        lvl = int(heading.get("level") or 1)
        score += 0.4 * min(lvl, 3)

    return score


def _select_fallback_heading(
    candidates: list[dict[str, Any]],
    *,
    ref_pos: int,
    context_text: str,
) -> dict[str, Any]:
    """当常规检索得分偏低时，按表/行业务类别保底选择最贴近的实质业务章节，杜绝留下待填写。"""
    ctx_l = (context_text or "").lower()
    category_rules: tuple[tuple[tuple[str, ...], tuple[str, ...]], ...] = (
        (
            ("资格", "审查", "符合性", "准入", "二十二条", "第22条", "违法", "声明", "承诺", "信用", "执照", "纳税", "社保", "审计", "授权", "法人"),
            ("资格", "声明", "承诺", "营业执照", "证明", "信用", "财务", "附件"),
        ),
        (
            ("报价", "价格", "总价", "单价", "费用", "一览表", "保证金"),
            ("报价", "价格", "一览表", "构成", "分项", "保证金"),
        ),
        (
            ("技术", "参数", "架构", "性能", "功能", "方案", "实施", "进度", "部署", "运维", "售后", "质保", "培训", "应急", "安全", "质量", "验收"),
            ("技术", "方案", "实施", "架构", "售后", "运维", "偏离", "质量", "安全"),
        ),
        (
            ("商务", "业绩", "合同", "团队", "人员", "资质", "证书", "偏离", "投标函"),
            ("商务", "偏离", "业绩", "资质", "投标函", "团队", "合同"),
        ),
    )

    for ctx_kws, target_kws in category_rules:
        if any(ck in ctx_l for ck in ctx_kws):
            for cand in candidates:
                t_all = f"{cand.get('raw_title', '')} {cand.get('parent_title', '')}".lower()
                if any(tk in t_all for tk in target_kws):
                    return cand

    # 次优兜底：优先选择位于当前表/段落之后的首个含实质正文的业务章节
    after_with_body = [c for c in candidates if int(c.get("body_pos", 0)) > ref_pos and int(c.get("snippet_len", 0)) > 0]
    if after_with_body:
        return after_with_body[0]
    after_any = [c for c in candidates if int(c.get("body_pos", 0)) > ref_pos]
    if after_any:
        return after_any[0]
    with_body = [c for c in candidates if int(c.get("snippet_len", 0)) > 0]
    if with_body:
        return with_body[0]
    return candidates[0]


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


def _write_combined_ref_cell(
    cell,
    raw_text: str,
    display_ref: str,
    bm_name: str,
    est_page: int,
    *,
    only_if_placeholder_or_existing_ref: bool,
    prefer_prefix_style: bool,
    table_font: str,
    table_size: float,
    en_font: str,
    table_line_h: float,
    known_headings_set: set[str],
) -> bool:
    """向合并引用列/佐证材料列/反推备注列写入章节引用与 PAGEREF 复杂域，保留已有说明前缀并保证幂等。"""
    from docx.enum.text import WD_ALIGN_PARAGRAPH

    has_pageref = _cell_has_pageref(cell)
    txt = _normalize_export_text((raw_text or "").strip())

    # 1) 幂等重刷：若单元格已含先前生成的 `详见「...」（第 N 页）` 或 `（详见「...」，第 N 页）`
    if has_pageref:
        m_gen = _RE_GEN_INLINE_REF_SPAN.search(txt)
        if m_gen:
            prefix = txt[: m_gen.start()]
            suffix = txt[m_gen.end() :]
            is_paren = m_gen.group(0).startswith(("（", "("))
            p_cb = _reset_cell_first_paragraph(cell)
            _format_index_cell_para(p_cb, align=WD_ALIGN_PARAGRAPH.LEFT, line_spacing=table_line_h)
            if prefix:
                _style_run(p_cb.add_run(prefix), table_font, table_size, en_font=en_font)
            if is_paren:
                _style_run(p_cb.add_run(f"（详见「{display_ref}」，第 "), table_font, table_size, en_font=en_font)
                _append_pageref_field(p_cb, bm_name, est_page, font_name=table_font, font_size=table_size, en_font=en_font)
                _style_run(p_cb.add_run(" 页）"), table_font, table_size, en_font=en_font)
            else:
                _style_run(p_cb.add_run(f"详见「{display_ref}」（第 "), table_font, table_size, en_font=en_font)
                _append_pageref_field(p_cb, bm_name, est_page, font_name=table_font, font_size=table_size, en_font=en_font)
                _style_run(p_cb.add_run(" 页）"), table_font, table_size, en_font=en_font)
            if suffix:
                _style_run(p_cb.add_run(suffix), table_font, table_size, en_font=en_font)
            return True
        if _RE_GEN_PLAIN_PAGEREF_SUFFIX.search(txt):
            base_part = _RE_GEN_PLAIN_PAGEREF_SUFFIX.sub("", txt).strip()
            if not base_part or base_part == display_ref or base_part in known_headings_set:
                p_cb = _reset_cell_first_paragraph(cell)
                _format_index_cell_para(p_cb, align=WD_ALIGN_PARAGRAPH.LEFT, line_spacing=table_line_h)
                _style_run(p_cb.add_run(f"{display_ref}（第 "), table_font, table_size, en_font=en_font)
                _append_pageref_field(p_cb, bm_name, est_page, font_name=table_font, font_size=table_size, en_font=en_font)
                _style_run(p_cb.add_run(" 页）"), table_font, table_size, en_font=en_font)
                return True

    # 2) 纯空或纯占位单元格
    is_pure_ph = (not txt) or bool(_RE_CELL_GENERIC_PH.match(txt)) or (_strip_index_placeholders(txt) == "")
    if is_pure_ph:
        if only_if_placeholder_or_existing_ref and not txt:
            return False
        p_cb = _reset_cell_first_paragraph(cell)
        _format_index_cell_para(p_cb, align=WD_ALIGN_PARAGRAPH.LEFT, line_spacing=table_line_h)
        if prefer_prefix_style:
            _style_run(p_cb.add_run(f"详见「{display_ref}」（第 "), table_font, table_size, en_font=en_font)
        else:
            _style_run(p_cb.add_run(f"{display_ref}（第 "), table_font, table_size, en_font=en_font)
        _append_pageref_field(p_cb, bm_name, est_page, font_name=table_font, font_size=table_size, en_font=en_font)
        _style_run(p_cb.add_run(" 页）"), table_font, table_size, en_font=en_font)
        return True

    # 3) 含有前缀/上下文说明 + 占位词（如「已附营业执照副本，【待补：页码】」「已提供，详见第XX页」）
    m_ph = _RE_CELL_INLINE_PLACEHOLDER.search(txt)
    if m_ph:
        prefix = txt[: m_ph.start()]
        suffix = txt[m_ph.end() :]
        # 若有多个占位残留（例如「第X章，第XX页」），清理尾部多余占位
        suffix_clean = _RE_CELL_INLINE_PLACEHOLDER.sub("", suffix).strip()
        if suffix_clean and set(suffix_clean) <= set("，,、；;：:（）() "):
            suffix_clean = ""
        else:
            suffix_clean = _RE_CELL_INLINE_PLACEHOLDER.sub("", suffix)

        is_paren = m_ph.group(0).startswith(("（", "(")) and m_ph.group(0).endswith(("）", ")"))
        # 避免“详见详见”重复
        prefix_clean = re.sub(r"(?:详见|参见|见于|见)\s*$", "", prefix) if not is_paren else prefix

        p_cb = _reset_cell_first_paragraph(cell)
        _format_index_cell_para(p_cb, align=WD_ALIGN_PARAGRAPH.LEFT, line_spacing=table_line_h)
        if prefix_clean:
            _style_run(p_cb.add_run(prefix_clean), table_font, table_size, en_font=en_font)
        if is_paren:
            _style_run(p_cb.add_run(f"（详见「{display_ref}」，第 "), table_font, table_size, en_font=en_font)
            _append_pageref_field(p_cb, bm_name, est_page, font_name=table_font, font_size=table_size, en_font=en_font)
            _style_run(p_cb.add_run(" 页）"), table_font, table_size, en_font=en_font)
        else:
            _style_run(p_cb.add_run(f"详见「{display_ref}」（第 "), table_font, table_size, en_font=en_font)
            _append_pageref_field(p_cb, bm_name, est_page, font_name=table_font, font_size=table_size, en_font=en_font)
            _style_run(p_cb.add_run(" 页）"), table_font, table_size, en_font=en_font)
        if suffix_clean:
            _style_run(p_cb.add_run(suffix_clean), table_font, table_size, en_font=en_font)
        return True

    # 4) 无占位词且无已有 PAGEREF
    if only_if_placeholder_or_existing_ref:
        return False

    # 显式佐证材料/合并引用列中已有纯说明文字（如「营业执照副本」），保留说明并追加真实章节与 PAGEREF
    p_cb = _reset_cell_first_paragraph(cell)
    _format_index_cell_para(p_cb, align=WD_ALIGN_PARAGRAPH.LEFT, line_spacing=table_line_h)
    if txt == display_ref or txt in known_headings_set:
        _style_run(p_cb.add_run(f"{display_ref}（第 "), table_font, table_size, en_font=en_font)
    else:
        sep = "" if txt.endswith(("，", ",", "；", ";", "：", ":")) else "，"
        _style_run(p_cb.add_run(f"{txt}{sep}详见「{display_ref}」（第 "), table_font, table_size, en_font=en_font)
    _append_pageref_field(p_cb, bm_name, est_page, font_name=table_font, font_size=table_size, en_font=en_font)
    _style_run(p_cb.add_run(" 页）"), table_font, table_size, en_font=en_font)
    return True


def _extract_para_run_style(para, default_font: str, default_size: float, default_en: str) -> tuple[str, float, str, bool]:
    """提取段落首非空 run 的字体、字号与加粗状态，供原位重建带 PAGEREF 域的段落使用。"""
    from docx.oxml.ns import qn

    for r in para.runs:
        if not (r.text or "").strip():
            continue
        cn_font = default_font
        en_font = default_en
        sz = default_size
        is_bold = bool(r.font.bold)
        try:
            if r.font.size is not None:
                sz = float(r.font.size.pt)
            rPr = r._element.rPr
            if rPr is not None:
                rf = rPr.find(qn("w:rFonts"))
                if rf is not None:
                    ea = rf.get(qn("w:eastAsia"))
                    asc = rf.get(qn("w:ascii"))
                    if ea:
                        cn_font = ea
                    if asc:
                        en_font = asc
        except Exception:
            pass
        return cn_font, sz, en_font, is_bold
    return default_font, default_size, default_en, False


def _replace_inline_crossrefs_in_paragraph(
    para,
    headings: list[dict[str, Any]],
    *,
    enclosing_pos: int | None,
    row_context_text: str = "",
    default_font: str = "仿宋",
    default_size: float = 12.0,
    default_en: str = "Times New Roman",
) -> int:
    """扫描单个段落中的行内章节/页码占位，按局部语义匹配书签并原位替换为真实章节引用 + PAGEREF 复杂域。"""
    from docx.oxml.ns import qn

    if not headings:
        return 0
    if para._p.findall(".//" + qn("w:drawing")):
        return 0
    # 跳过已有 TOC 域的段落
    for instr in para._p.findall(".//" + qn("w:instrText")):
        if instr.text and "TOC" in instr.text.upper():
            return 0

    full_text = _normalize_export_text(para.text or "")
    if not full_text:
        return 0

    matches = list(_RE_INLINE_CROSSREF_PH.finditer(full_text))
    if not matches:
        return 0

    candidates = [
        h
        for h in headings
        if not _is_index_section_title(h["raw_title"])
        and (enclosing_pos is None or h["body_pos"] != enclosing_pos)
    ]
    if not candidates:
        candidates = [h for h in headings if not _is_index_section_title(h["raw_title"])]
    if not candidates:
        candidates = list(headings)

    cn_font, sz_pt, en_font, is_bold = _extract_para_run_style(para, default_font, default_size, default_en)

    # 先为每个占位片段计算最佳目标章节
    replacements: list[tuple[re.Match[str], dict[str, Any]]] = []
    for m in matches:
        # 优先截取占位前最近逗号/句号内子句（避免同段并列两个子句互相串台）
        before_seg = full_text[: m.start()]
        clause_parts = re.split(r"[。！？；;，,\n]", before_seg)
        local_clause = clause_parts[-1].strip() if clause_parts else before_seg.strip()
        sent_parts = re.split(r"[。！？；;\n]", before_seg)
        local_sentence = sent_parts[-1].strip() if sent_parts else before_seg.strip()
        after_seg = full_text[m.end() : m.end() + 40].strip()

        raw_m = m.group(0)
        inner_hint = ""
        m_inner = re.search(r"[【\[][^】\]]*[：:]\s*([^】\]]+)[】\]]", raw_m)
        if m_inner:
            inner_clean = re.sub(
                r"(?:所在|对应|起止)?(?:页码|页次|章节|位置|索引|及|与|和)",
                "",
                m_inner.group(1),
            ).strip()
            if len(inner_clean) >= 2:
                inner_hint = inner_clean

        # 优先用局部子句 + 内嵌提示评分，仅在局部信号不足时再扩展到整句/同行上下文
        local_queries = [p for p in (local_clause,) if p]
        best_h: dict[str, Any] | None = None
        best_score = 0.0
        if local_queries or inner_hint:
            for cand in candidates:
                sc = _score_index_row_to_heading(local_queries, inner_hint, cand)
                if sc > best_score:
                    best_score = sc
                    best_h = cand

        if best_h is None or best_score < 6.0:
            broader_queries = [p for p in (local_clause, local_sentence, row_context_text, full_text, after_seg) if p]
            broad_h: dict[str, Any] | None = None
            broad_score = 0.0
            for cand in candidates:
                sc = _score_index_row_to_heading(broader_queries, inner_hint, cand)
                if sc > broad_score:
                    broad_score = sc
                    broad_h = cand
            if broad_h is not None and broad_score > best_score:
                best_h = broad_h
                best_score = broad_score

        if best_h is None or best_score < 2.0:
            if best_h is None or best_score <= 0.0:
                best_h = _select_fallback_heading(
                    candidates,
                    ref_pos=enclosing_pos if enclosing_pos is not None else 0,
                    context_text=" ".join(p for p in (local_clause, row_context_text, full_text) if p),
                )
        replacements.append((m, best_h))

    # 重建段落 runs：保留原文文本，原位插入章节标题与 PAGEREF 复杂域
    for child in list(para._p):
        if child.tag != qn("w:pPr"):
            para._p.remove(child)

    cursor = 0
    for m, target_h in replacements:
        seg_before = full_text[cursor : m.start()]
        raw_m = m.group(0)
        display_ref = str(target_h["display_ref"])
        bm_name = str(target_h["bookmark_name"])
        est_page = int(target_h["est_page"])

        is_paren = raw_m.startswith(("（", "(")) and raw_m.endswith(("）", ")"))
        starts_with_see = bool(re.match(r"^(?:详见|参见|见于|见)", raw_m))
        prev_ends_with_see = bool(re.search(r"(?:详见|参见|见于|见)\s*$", seg_before))
        prev_ends_with_at = bool(re.search(r"(?:位于|在|于)\s*$", seg_before))

        if seg_before:
            _style_run(para.add_run(seg_before), cn_font, sz_pt, bold=is_bold, en_font=en_font)

        if is_paren:
            _style_run(para.add_run(f"（详见「{display_ref}」，第 "), cn_font, sz_pt, bold=is_bold, en_font=en_font)
            _append_pageref_field(para, bm_name, est_page, font_name=cn_font, font_size=sz_pt, en_font=en_font)
            _style_run(para.add_run(" 页）"), cn_font, sz_pt, bold=is_bold, en_font=en_font)
        elif prev_ends_with_see:
            _style_run(para.add_run(f"「{display_ref}」（第 "), cn_font, sz_pt, bold=is_bold, en_font=en_font)
            _append_pageref_field(para, bm_name, est_page, font_name=cn_font, font_size=sz_pt, en_font=en_font)
            _style_run(para.add_run(" 页）"), cn_font, sz_pt, bold=is_bold, en_font=en_font)
        elif starts_with_see:
            _style_run(para.add_run(f"详见「{display_ref}」（第 "), cn_font, sz_pt, bold=is_bold, en_font=en_font)
            _append_pageref_field(para, bm_name, est_page, font_name=cn_font, font_size=sz_pt, en_font=en_font)
            _style_run(para.add_run(" 页）"), cn_font, sz_pt, bold=is_bold, en_font=en_font)
        elif prev_ends_with_at:
            _style_run(para.add_run(f"「{display_ref}」第 "), cn_font, sz_pt, bold=is_bold, en_font=en_font)
            _append_pageref_field(para, bm_name, est_page, font_name=cn_font, font_size=sz_pt, en_font=en_font)
            _style_run(para.add_run(" 页"), cn_font, sz_pt, bold=is_bold, en_font=en_font)
        else:
            _style_run(para.add_run(f"「{display_ref}」（第 "), cn_font, sz_pt, bold=is_bold, en_font=en_font)
            _append_pageref_field(para, bm_name, est_page, font_name=cn_font, font_size=sz_pt, en_font=en_font)
            _style_run(para.add_run(" 页）"), cn_font, sz_pt, bold=is_bold, en_font=en_font)

        cursor = m.end()

    if cursor < len(full_text):
        _style_run(para.add_run(full_text[cursor:]), cn_font, sz_pt, bold=is_bold, en_font=en_font)

    return len(replacements)


def populate_docx_index_tables(
    doc,
    config: dict[str, Any] | None = None,
    *,
    exact_page_map: dict[str, int] | None = None,
    inline_stats_out: dict[str, int] | None = None,
) -> int:
    """自动回填文档中的内容索引表/评标索引表/资格审查索引表/偏离与响应索引表，并消解全文行内章节/页码占位。

    1. 收集当前 .docx 内全部 1~4 级标题及 附件1..N/格式1..N/附表1..N 标题的真实编号、后续正文摘要与估算页码，
       并确保每个标题带有唯一 Word 书签（优先复用 TOC 的 _TocBid_* 书签）；
    2. 识别含页码/章节/佐证材料/位置/索引列或通过单元格反推含章节页码占位的表格，逐行结合招投标领域同义词
       与零空白兜底机制检索目标章节，写入章节号与 Word 原生 PAGEREF 复杂域，同时补全空白/待填写响应结论；
    3. 全篇扫描正文段落与普通表格单元格中的行内交叉引用占位（如「详见第【待补】页」「（详见【待补：页码】）」
       「见第___页」「第XX页」），原位替换为真实章节引用与原生 PAGEREF 复杂域。

    返回已成功回填的索引表数据行数（行内引用消解数可通过 inline_stats_out['inline_refs_populated'] 读取）。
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

    body_font = str(cfg.get("body_font") or "仿宋")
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

    # ── 第一遍：扫描全部 1~4 级标题与附件/格式/附表标题、书签、估算页码、正文摘要及全部表格位置 ──
    headings: list[dict[str, Any]] = []
    tables_info: list[tuple[int, Any, dict[str, Any]]] = []
    all_tables_pos: list[tuple[int, Any]] = []
    body_prose_paras: list[tuple[int, Any]] = []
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
            elif txt and re.sub(r"\s+", "", txt) != "目录":
                if _is_attachment_heading_text(txt):
                    lvl = 2
                elif fmt_helper is not None:
                    lbl = fmt_helper._detect_para_label(
                        para,
                        txt,
                        heading_shift=1 if has_toc or any(h["level"] == 1 for h in headings) else 0,
                        config={"_has_chinese_headings": has_cn_headings},
                    )
                    if lbl == "attachment":
                        lvl = 2
                    elif lbl.startswith("h") and lbl[1:].isdigit():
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
                clean_title = _strip_heading_prefix_for_index(txt)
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
            else:
                if txt and not has_drawing and re.sub(r"\s+", "", txt) != "目录":
                    body_prose_paras.append((abs_pos, para))
                if headings and txt and not _RE_STANDALONE_FIG_PLACEHOLDER.match(txt):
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
            all_tables_pos.append((abs_pos, tbl))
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

    if not headings:
        return 0

    # 与 populate_docx_toc 保持一致：单节有目录模式下补偿目录自身所占页数
    if has_toc and len(doc.sections) <= 1 and not exact_page_map and toc_heading_count > 0:
        toc_pages = max(1, int(math.ceil((toc_heading_count * 20.5 + 100.0) / usable_h_pt)))
        for h in headings:
            h["est_page"] += toc_pages

    for h in headings:
        h["body_snippet"] = " ".join(h["snippet_parts"])[:460]

    known_headings_set = {str(h["display_ref"]) for h in headings}

    # ── 第二遍：逐张索引表逐行对标章节号、写入原生 PAGEREF 复杂域与响应结论 ──
    updated_rows = 0
    processed_index_tcs: set[Any] = set()

    for tbl_pos, tbl, idx_meta in tables_info:
        header_row_idx = int(idx_meta["header_row_idx"])
        chapter_col = idx_meta["chapter_col"]
        page_col = idx_meta["page_col"]
        combined_col = idx_meta["combined_col"]
        combined_is_evidence = bool(idx_meta.get("combined_is_evidence", False))
        extra_evidence_cols: list[int] = list(idx_meta.get("extra_evidence_cols") or [])
        inferred_ref_cols: list[int] = list(idx_meta.get("inferred_ref_cols") or [])
        response_status_cols: list[int] = list(idx_meta.get("response_status_cols") or [])
        col_headers: dict[int, str] = idx_meta["col_headers"]

        ref_target_cols = {
            c
            for c in (chapter_col, page_col, combined_col, *extra_evidence_cols, *inferred_ref_cols)
            if c is not None
        }
        all_target_cols = ref_target_cols | set(response_status_cols)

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

        table_ctx_header = " ".join(
            [enclosing_heading["raw_title"] if enclosing_heading else ""]
            + list(col_headers.values())
        )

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
                if ci in all_target_cols or not txt_val:
                    continue
                compact = re.sub(r"\s+", "", txt_val)
                if not compact or _RE_INDEX_SEQ_ONLY.match(compact) or compact in _INDEX_TRIVIAL_CELL_VALUES:
                    continue
                query_parts.append(txt_val)

            # 提取目标格已有部分章节/佐证文字作为优先对齐线索
            hint_candidates: list[str] = []
            for hc in (chapter_col, combined_col, *extra_evidence_cols, *inferred_ref_cols):
                if hc is not None and hc in raw_texts and raw_texts[hc]:
                    stripped_h = _strip_index_placeholders(raw_texts[hc])
                    if stripped_h:
                        hint_candidates.append(stripped_h)
            cell_hint = hint_candidates[0] if hint_candidates else ""

            if not query_parts and not cell_hint:
                continue

            row_touched = False

            # 1) 补全空白/待填写的「我方响应情况 / 响应结论 / 是否满足 / 偏离情况」列
            for rc in response_status_cols:
                if rc not in col_map:
                    continue
                raw_resp = raw_texts.get(rc, "")
                if not raw_resp or _RE_CELL_GENERIC_PH.match(raw_resp):
                    hdr_r = col_headers.get(rc, "")
                    if "偏离" in hdr_r:
                        fill_resp = "无偏离"
                    elif "满足" in hdr_r or "符合" in hdr_r:
                        fill_resp = "满足要求"
                    else:
                        fill_resp = "完全响应"
                    p_r = _reset_cell_first_paragraph(col_map[rc])
                    _format_index_cell_para(p_r, align=WD_ALIGN_PARAGRAPH.CENTER, line_spacing=table_line_h)
                    _style_run(p_r.add_run(fill_resp), table_font, table_size, en_font=en_font)
                    processed_index_tcs.add(col_map[rc]._tc)
                    row_touched = True

            # 2) 若无任何引用列（仅补响应结论的纯响应表），直接进入下一行
            if not ref_target_cols:
                if row_touched:
                    updated_rows += 1
                continue

            best_h: dict[str, Any] | None = None
            best_score = 0.0
            for cand in candidates:
                sc = _score_index_row_to_heading(query_parts, cell_hint, cand)
                if sc > best_score:
                    best_score = sc
                    best_h = cand

            # 废除 best_score < 2.0 直接 continue 留白：若任意目标格为空或含占位词，必须保底匹配最贴近章节
            if best_h is None or best_score < 2.0:
                needs_fallback = False
                for tc_idx in ref_target_cols:
                    if tc_idx in col_map:
                        tv = raw_texts.get(tc_idx, "")
                        if (
                            not tv
                            or _RE_CELL_GENERIC_PH.match(tv)
                            or _RE_CELL_INLINE_PLACEHOLDER.search(tv)
                            or _cell_has_pageref(col_map[tc_idx])
                        ):
                            needs_fallback = True
                            break
                if needs_fallback or best_score > 0.0:
                    if best_h is None or best_score <= 0.0:
                        best_h = _select_fallback_heading(
                            candidates,
                            ref_pos=tbl_pos,
                            context_text=f"{table_ctx_header} {' '.join(query_parts)} {cell_hint}",
                        )
                else:
                    if row_touched:
                        updated_rows += 1
                    continue

            display_ref = str(best_h["display_ref"])
            bm_name = str(best_h["bookmark_name"])
            est_page = int(best_h["est_page"])

            if chapter_col is not None and chapter_col in col_map:
                cell_ch = col_map[chapter_col]
                raw_ch = raw_texts.get(chapter_col, "")
                # 若章节/佐证列既有说明前缀又有占位词（如「已附营业执照，【待补】」），保留说明前缀
                m_ch_ph = _RE_CELL_INLINE_PLACEHOLDER.search(raw_ch) if raw_ch else None
                ch_is_pure = (not raw_ch) or bool(_RE_CELL_GENERIC_PH.match(raw_ch)) or (_strip_index_placeholders(raw_ch) == "")
                p_ch = _reset_cell_first_paragraph(cell_ch)
                _format_index_cell_para(p_ch, align=WD_ALIGN_PARAGRAPH.LEFT, line_spacing=table_line_h)
                if m_ch_ph and not ch_is_pure:
                    pre = re.sub(r"(?:详见|参见|见于|见)\s*$", "", raw_ch[: m_ch_ph.start()])
                    suf = _RE_CELL_INLINE_PLACEHOLDER.sub("", raw_ch[m_ch_ph.end() :])
                    _style_run(p_ch.add_run(f"{pre}{display_ref}{suf}"), table_font, table_size, en_font=en_font)
                else:
                    _style_run(p_ch.add_run(display_ref), table_font, table_size, en_font=en_font)
                processed_index_tcs.add(cell_ch._tc)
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
                processed_index_tcs.add(cell_pg._tc)
                row_touched = True

            if combined_col is not None and combined_col in col_map:
                cell_cb = col_map[combined_col]
                if _write_combined_ref_cell(
                    cell_cb,
                    raw_texts.get(combined_col, ""),
                    display_ref,
                    bm_name,
                    est_page,
                    only_if_placeholder_or_existing_ref=False,
                    prefer_prefix_style=combined_is_evidence,
                    table_font=table_font,
                    table_size=table_size,
                    en_font=en_font,
                    table_line_h=table_line_h,
                    known_headings_set=known_headings_set,
                ):
                    processed_index_tcs.add(cell_cb._tc)
                    row_touched = True

            for ev_col in extra_evidence_cols:
                if ev_col in col_map:
                    if _write_combined_ref_cell(
                        col_map[ev_col],
                        raw_texts.get(ev_col, ""),
                        display_ref,
                        bm_name,
                        est_page,
                        only_if_placeholder_or_existing_ref=True,
                        prefer_prefix_style=True,
                        table_font=table_font,
                        table_size=table_size,
                        en_font=en_font,
                        table_line_h=table_line_h,
                        known_headings_set=known_headings_set,
                    ):
                        processed_index_tcs.add(col_map[ev_col]._tc)
                        row_touched = True

            for inf_col in inferred_ref_cols:
                if inf_col in col_map:
                    if _write_combined_ref_cell(
                        col_map[inf_col],
                        raw_texts.get(inf_col, ""),
                        display_ref,
                        bm_name,
                        est_page,
                        only_if_placeholder_or_existing_ref=True,
                        prefer_prefix_style=True,
                        table_font=table_font,
                        table_size=table_size,
                        en_font=en_font,
                        table_line_h=table_line_h,
                        known_headings_set=known_headings_set,
                    ):
                        processed_index_tcs.add(col_map[inf_col]._tc)
                        row_touched = True

            if row_touched:
                updated_rows += 1

    # ── 第三遍：全篇正文段落与普通表格单元格行内章节/页码引用占位原位回填 ──
    inline_refs_populated = 0
    body_en_font = str(cfg.get("english_font") or "Times New Roman") if use_en else body_font

    for p_pos, para in body_prose_paras:
        enc_h: dict[str, Any] | None = None
        for h in headings:
            if h["body_pos"] < p_pos:
                enc_h = h
            else:
                break
        inline_refs_populated += _replace_inline_crossrefs_in_paragraph(
            para,
            headings,
            enclosing_pos=enc_h["body_pos"] if enc_h else None,
            default_font=body_font,
            default_size=body_size,
            default_en=body_en_font,
        )

    for tbl_pos, tbl in all_tables_pos:
        enc_h = None
        for h in headings:
            if h["body_pos"] < tbl_pos:
                enc_h = h
            else:
                break
        enc_pos = enc_h["body_pos"] if enc_h else None
        for row in tbl.rows:
            row_cells = _dedup_row_cells(row)
            row_ctx = " ".join(
                _normalize_export_text((c.text or "").strip())
                for _, c in row_cells
                if (c.text or "").strip()
            )
            for _, cell in row_cells:
                if cell._tc in processed_index_tcs:
                    continue
                for cp in cell.paragraphs:
                    inline_refs_populated += _replace_inline_crossrefs_in_paragraph(
                        cp,
                        headings,
                        enclosing_pos=enc_pos,
                        row_context_text=row_ctx,
                        default_font=table_font,
                        default_size=table_size,
                        default_en=en_font,
                    )

    if inline_stats_out is not None:
        inline_stats_out["inline_refs_populated"] = inline_refs_populated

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
    is_draft: bool = False,
    draft_notice: str = "",
) -> None:
    """插入标准中国投标文件正式封面（项目名称保留全篇唯一 Title 样式，其余段使用 BidCover 样式）。

    当传入 volume_title（分册导出模式）时，封面主标题展示 `项目名称 — 分册名称`，
    并在「投 标 文 件」下方居中突出分册标识，支持优雅合并首小节封面要素。
    """
    from docx.enum.text import WD_ALIGN_PARAGRAPH
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    from docx.shared import Pt, RGBColor

    cover_style = _ensure_cover_style(doc)
    copy_type = str(cover.get("copy_type") or "正本").strip() or "正本"
    project_code = str(cover.get("project_code") or "").strip()
    lot_no = str(cover.get("lot_no") or "").strip()
    bidder_name = str(cover.get("bidder_name") or "").strip()
    legal_rep = str(cover.get("legal_rep") or "").strip()
    authorized_rep = str(cover.get("authorized_rep") or "").strip()
    bid_date = str(cover.get("bid_date") or "").strip() or datetime.now().strftime("%Y年%m月%d日")
    clean_vol = _normalize_export_text((volume_title or "").strip())

    # 1. 右上角框注“正本/副本”（草稿导出醒目标注「草稿」）
    p_copy = doc.add_paragraph(style=cover_style)
    p_copy.alignment = WD_ALIGN_PARAGRAPH.RIGHT
    p_copy.paragraph_format.first_line_indent = Pt(0)
    p_copy.paragraph_format.space_before = Pt(0)
    p_copy.paragraph_format.space_after = Pt(18 if is_draft else 36)
    badge_text = f" 草稿·{copy_type} " if is_draft else f" {copy_type} "
    r_copy = p_copy.add_run(badge_text)
    _style_run(r_copy, "黑体", 16, bold=True, color=RGBColor(0xB9, 0x1C, 0x1C) if is_draft else None)
    rPr = r_copy._element.get_or_add_rPr()
    bdr = OxmlElement("w:bdr")
    bdr.set(qn("w:val"), "single")
    bdr.set(qn("w:sz"), "8")
    bdr.set(qn("w:space"), "2")
    bdr.set(qn("w:color"), "B91C1C" if is_draft else "000000")
    rPr.append(bdr)

    if is_draft:
        p_draft = doc.add_paragraph(style=cover_style)
        p_draft.alignment = WD_ALIGN_PARAGRAPH.CENTER
        p_draft.paragraph_format.first_line_indent = Pt(0)
        p_draft.paragraph_format.space_before = Pt(4)
        p_draft.paragraph_format.space_after = Pt(16)
        draft_banner = (
            f"【内部审阅草稿 · {draft_notice} · 严禁正式投递】"
            if draft_notice
            else "【内部审阅草稿 · 未完稿 · 严禁正式投递】"
        )
        _style_run(p_draft.add_run(draft_banner), "黑体", 14, bold=True, color=RGBColor(0xB9, 0x1C, 0x1C))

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
    is_draft: bool = False,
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
    if is_draft:
        header_text = f"【草稿 · 严禁正式投递】{header_text}"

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


_SEMANTIC_GARBAGE_VALUES: frozenset[str] = frozenset({
    "null", "none", "n/a", "na", "nil", "无", "暂无", "未提及", "未明确", "未提供",
    "待填写", "待补充", "待补", "待填", "待定", "不详", "未知", "-", "—", "/",
})


def _clean_known_scalar(val: Any) -> str:
    """清洗从项目/解读/企业档案提取的标量值，过滤无意义空值与占位噪音。"""
    if val is None or isinstance(val, (bool, dict, list)):
        return ""
    s = _normalize_export_text(str(val).strip())
    if not s:
        return ""
    low = s.lower()
    if low in _SEMANTIC_GARBAGE_VALUES:
        return ""
    if re.match(r"^[【\[].*(?:待补|待填|请填).*[】\]]$", s):
        return ""
    return s


def _pick_first_dict_val(d: Any, *keys: str) -> str:
    if not isinstance(d, dict):
        return ""
    for k in keys:
        if k in d:
            v = _clean_known_scalar(d.get(k))
            if v:
                return v
    return ""


def _pick_from_kp_list(items: Any, topic_keywords: tuple[str, ...], *value_keys: str) -> str:
    if not isinstance(items, list):
        return ""
    vkeys = value_keys or ("value", "detail", "requirement", "deadline_or_location")
    for item in items:
        if not isinstance(item, dict):
            continue
        topic = str(item.get("topic") or item.get("name") or item.get("title") or "")
        if any(kw in topic for kw in topic_keywords):
            for vk in vkeys:
                v = _clean_known_scalar(item.get(vk))
                if v:
                    return v
    return ""


async def resolve_project_export_context(
    db: Any,
    project: Any,
    *,
    cover: dict[str, Any] | None = None,
) -> dict[str, str]:
    """查询项目及最新 Analysis，汇总导出期已知客观项目上下文（供语义占位符自动消解）。"""
    from sqlalchemy import select

    from services.check.skills._passage_matcher import extract_analysis_context
    from services.models import Analysis

    saved_cover: dict[str, Any] = {}
    if isinstance(getattr(project, "config", None), dict):
        if isinstance(project.config.get("cover"), dict):
            saved_cover.update(project.config["cover"])
        if isinstance(project.config.get("bid_cover"), dict):
            saved_cover.update(project.config["bid_cover"])

    ctx_data: dict[str, Any] = {}
    clean_dims: dict[str, Any] = {}
    raw_dims: dict[str, Any] = {}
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
                clean_dims = ctx_data.get("clean_dims") or {}
                if isinstance(getattr(analysis, "dimensions", None), dict):
                    raw_dims = analysis.dimensions
        except Exception as e:
            logger.debug(f"[导出上下文] 读取项目解读 Analysis 失败(忽略): {e}")

    proj_info = ctx_data.get("project_info") or {}
    raw_proj = raw_dims.get("project_info") if isinstance(raw_dims.get("project_info"), dict) else {}
    buyer_dim = clean_dims.get("buyer_info") if isinstance(clean_dims.get("buyer_info"), dict) else {}
    contract_dim = clean_dims.get("contract") if isinstance(clean_dims.get("contract"), dict) else {}
    opening_dim = clean_dims.get("opening") if isinstance(clean_dims.get("opening"), dict) else {}
    timeline_dim = clean_dims.get("timeline") if isinstance(clean_dims.get("timeline"), dict) else {}
    deposit_dim = clean_dims.get("deposit") if isinstance(clean_dims.get("deposit"), dict) else {}
    contacts_dim = clean_dims.get("contacts") if isinstance(clean_dims.get("contacts"), dict) else {}
    tech_dim = clean_dims.get("technical") if isinstance(clean_dims.get("technical"), dict) else {}
    commercial_kp = ctx_data.get("commercial_contract") or []
    submission_kp = ctx_data.get("submission_format") or []

    cov = cover if isinstance(cover, dict) else {}

    def _first(*cands: str) -> str:
        for c in cands:
            cl = _clean_known_scalar(c)
            if cl:
                return cl
        return ""

    project_name = _first(
        cov.get("project_name"),
        getattr(project, "name", ""),
        proj_info.get("project_name"),
        _pick_first_dict_val(raw_proj, "project_name", "项目名称"),
    )
    project_code = _first(
        cov.get("project_code"),
        cov.get("tender_no"),
        saved_cover.get("project_code"),
        saved_cover.get("tender_no"),
        proj_info.get("project_code"),
        _pick_first_dict_val(raw_proj, "project_code", "项目编号", "招标编号", "采购编号", "文件编号"),
    )
    lot_no = _first(
        cov.get("lot_no"),
        saved_cover.get("lot_no"),
        proj_info.get("lot_no"),
        _pick_first_dict_val(raw_proj, "lot_no", "标段", "标段号", "包号", "分包号", "标包", "标段/包号"),
    )
    purchaser = _first(
        proj_info.get("procurement_unit"),
        _pick_first_dict_val(
            raw_proj,
            "procurement_unit", "purchaser", "buyer", "buyer_name",
            "采购人", "招标人", "采购单位", "招标单位", "甲方", "业主单位",
        ),
        _pick_first_dict_val(buyer_dim, "unit_name", "采购单位名称", "单位名称", "采购人", "招标人"),
    )
    purchaser_address = _first(
        _pick_first_dict_val(buyer_dim, "address", "单位地址", "地址", "采购人地址"),
        _pick_first_dict_val(raw_proj, "purchaser_address", "采购人地址", "招标人地址"),
    )
    purchaser_contact = _first(
        _pick_first_dict_val(buyer_dim, "contact_person", "联系人"),
        _pick_first_dict_val(contacts_dim, "buyer_contact_person", "采购人联系人"),
    )
    purchaser_phone = _first(
        _pick_first_dict_val(buyer_dim, "contact_phone", "联系电话"),
        _pick_first_dict_val(contacts_dim, "buyer_contact_info", "采购人联系方式", "采购人联系电话"),
    )
    agency = _first(
        _pick_first_dict_val(
            raw_proj,
            "agency", "procurement_agency", "bidding_agency", "tender_agency",
            "代理机构", "招标代理机构", "采购代理机构", "招标代理", "采购代理",
        ),
        _pick_first_dict_val(buyer_dim, "agency", "代理机构", "招标代理机构", "采购代理机构"),
        _pick_first_dict_val(contacts_dim, "agency_name", "agency", "代理机构", "招标代理机构"),
        _pick_from_kp_list(submission_kp, ("代理机构", "招标代理", "采购代理")),
        _pick_from_kp_list(commercial_kp, ("代理机构", "招标代理", "采购代理")),
    )
    agency_contact = _first(
        _pick_first_dict_val(contacts_dim, "agency_contact_person", "代理机构联系人"),
    )
    agency_phone = _first(
        _pick_first_dict_val(contacts_dim, "agency_contact_info", "代理机构联系方式", "代理机构联系电话"),
    )
    procurement_method = _first(
        proj_info.get("procurement_method"),
        _pick_first_dict_val(raw_proj, "procurement_method", "采购方式", "招标方式"),
    )
    budget_amount = _first(
        ctx_data.get("budget_display"),
        proj_info.get("budget_amount"),
        _pick_first_dict_val(raw_proj, "max_price", "最高限价", "招标控制价", "控制价", "budget_amount", "预算金额", "采购预算"),
    )
    bid_validity = _first(
        _pick_first_dict_val(raw_proj, "bid_validity", "validity_period", "投标有效期", "响应有效期", "报价有效期"),
        _pick_first_dict_val(opening_dim, "bid_validity", "投标有效期", "响应有效期"),
        _pick_first_dict_val(contract_dim, "bid_validity", "投标有效期", "响应有效期"),
        _pick_first_dict_val(timeline_dim, "bid_validity", "投标有效期"),
        _pick_from_kp_list(commercial_kp, ("投标有效期", "响应有效期", "有效期")),
        _pick_from_kp_list(submission_kp, ("投标有效期", "响应有效期", "有效期")),
    )
    delivery_period = _first(
        _pick_first_dict_val(
            raw_proj,
            "delivery_period", "service_period", "construction_period", "project_period", "duration",
            "工期", "交货期", "交货期限", "服务期", "服务期限", "实施周期", "履约期限", "交付期", "工期/交货期/服务期",
        ),
        _pick_first_dict_val(
            contract_dim,
            "delivery_period", "service_period", "construction_period",
            "工期", "交货期", "服务期", "实施周期", "履约期限",
        ),
        _pick_first_dict_val(tech_dim, "delivery_period", "service_period", "工期", "交货期", "服务期"),
        _pick_from_kp_list(commercial_kp, ("工期", "交货期", "交货期限", "服务期", "实施周期", "履约期限", "交付期")),
    )
    delivery_location = _first(
        _pick_first_dict_val(
            raw_proj,
            "delivery_location", "project_location", "service_location", "implementation_location", "location",
            "交货地点", "实施地点", "项目地点", "服务地点", "履约地点", "实施/交货地点", "交货/实施地点", "建设地点",
        ),
        _pick_first_dict_val(contract_dim, "delivery_location", "交货地点", "实施地点", "服务地点", "履约地点"),
        _pick_from_kp_list(commercial_kp, ("交货地点", "实施地点", "项目地点", "服务地点", "履约地点", "建设地点")),
    )
    warranty_period = _first(
        _pick_first_dict_val(contract_dim, "warranty_period", "质保期", "免费质保期", "质量保证期", "维保期", "保修期"),
        _pick_first_dict_val(raw_proj, "warranty_period", "质保期", "质量保证期", "免费质保期", "维保期"),
        _pick_from_kp_list(commercial_kp, ("质保期", "质量保证期", "维保期", "保修期", "质保")),
    )
    bid_deadline = _first(
        ctx_data.get("bid_deadline"),
        _pick_first_dict_val(raw_proj, "bid_deadline", "投标截止时间", "投标截止日期"),
    )
    opening_time = _first(
        _pick_first_dict_val(opening_dim, "opening_time", "开标时间"),
        _pick_first_dict_val(timeline_dim, "opening_date", "开标日期", "开标时间"),
    )
    opening_location = _first(
        _pick_first_dict_val(opening_dim, "opening_location", "开标地点", "递交地点"),
    )
    deposit_amount = _first(
        _pick_first_dict_val(deposit_dim, "amount", "保证金金额", "投标保证金"),
        _pick_from_kp_list(commercial_kp, ("投标保证金", "保证金金额")),
    )
    bid_date = _first(
        cov.get("bid_date"),
        saved_cover.get("bid_date"),
        datetime.now().strftime("%Y年%m月%d日"),
    )
    copy_type = _first(cov.get("copy_type"), saved_cover.get("copy_type"), "正本")

    return {
        k: v
        for k, v in {
            "project_name": project_name,
            "project_code": project_code,
            "lot_no": lot_no,
            "purchaser": purchaser,
            "purchaser_address": purchaser_address,
            "purchaser_contact": purchaser_contact,
            "purchaser_phone": purchaser_phone,
            "agency": agency,
            "agency_contact": agency_contact,
            "agency_phone": agency_phone,
            "procurement_method": procurement_method,
            "budget_amount": budget_amount,
            "bid_validity": bid_validity,
            "delivery_period": delivery_period,
            "delivery_location": delivery_location,
            "warranty_period": warranty_period,
            "bid_deadline": bid_deadline,
            "opening_time": opening_time,
            "opening_location": opening_location,
            "deposit_amount": deposit_amount,
            "bid_date": bid_date,
            "copy_type": copy_type,
        }.items()
        if v
    }


_PROJECT_CTX_KEY_ALIASES: dict[str, tuple[str, ...]] = {
    "project_name": ("project_name", "项目名称", "采购项目名称", "招标项目名称"),
    "project_code": ("project_code", "项目编号", "招标编号", "采购编号", "文件编号"),
    "lot_no": ("lot_no", "标段", "标段号", "包号", "分包号", "标段/包号", "标包"),
    "purchaser": ("purchaser", "procurement_unit", "buyer", "buyer_name", "采购人", "招标人", "采购单位", "招标单位", "甲方", "业主单位"),
    "purchaser_address": ("purchaser_address", "采购人地址", "招标人地址", "采购单位地址"),
    "purchaser_contact": ("purchaser_contact", "采购人联系人", "招标人联系人"),
    "purchaser_phone": ("purchaser_phone", "采购人电话", "采购人联系电话", "招标人联系电话"),
    "agency": ("agency", "procurement_agency", "bidding_agency", "代理机构", "招标代理机构", "采购代理机构", "招标代理", "采购代理"),
    "agency_contact": ("agency_contact", "代理机构联系人"),
    "agency_phone": ("agency_phone", "代理机构电话", "代理机构联系电话"),
    "procurement_method": ("procurement_method", "采购方式", "招标方式"),
    "budget_amount": ("budget_amount", "max_price", "budget", "预算金额", "采购预算", "最高限价", "招标控制价", "控制价"),
    "bid_validity": ("bid_validity", "validity_period", "投标有效期", "响应有效期", "报价有效期"),
    "delivery_period": ("delivery_period", "service_period", "construction_period", "工期", "交货期", "服务期", "实施周期", "履约期限", "工期/交货期/服务期"),
    "delivery_location": ("delivery_location", "project_location", "service_location", "交货地点", "实施地点", "项目地点", "服务地点", "履约地点", "实施/交货地点", "交货/实施地点"),
    "warranty_period": ("warranty_period", "质保期", "质量保证期", "免费质保期", "维保期", "保修期"),
    "bid_deadline": ("bid_deadline", "投标截止时间", "投标截止日期", "递交截止时间"),
    "opening_time": ("opening_time", "开标时间", "开标日期"),
    "opening_location": ("opening_location", "开标地点", "递交地点"),
    "deposit_amount": ("deposit_amount", "投标保证金", "保证金金额"),
    "bid_date": ("bid_date", "投标日期", "编制日期", "日期"),
    "copy_type": ("copy_type", "正副本"),
}


def _normalize_project_context(
    project_name: str,
    project_context: dict[str, Any] | None,
    cover: dict[str, Any] | None,
) -> dict[str, str]:
    """统一归一化外部传入的 project_context 与 cover 字段（兼容中英文别名）。"""
    src = project_context if isinstance(project_context, dict) else {}
    cov = cover if isinstance(cover, dict) else {}
    out: dict[str, str] = {}

    for canonical_k, aliases in _PROJECT_CTX_KEY_ALIASES.items():
        val = ""
        for ak in aliases:
            if ak in src:
                val = _clean_known_scalar(src.get(ak))
                if val:
                    break
        if not val and canonical_k in cov:
            val = _clean_known_scalar(cov.get(canonical_k))
        if val:
            out[canonical_k] = val

    if not out.get("project_name"):
        pn = _clean_known_scalar(project_name)
        if pn:
            out["project_name"] = pn
    if not out.get("bid_date"):
        out["bid_date"] = datetime.now().strftime("%Y年%m月%d日")
    return out


_ASSET_SLOT_MATCH_ALIASES: dict[str, tuple[str, ...]] = {
    "iso_9001": ("iso9001", "9001", "质量管理体系"),
    "iso_14001": ("iso14001", "14001", "环境管理体系"),
    "iso_45001": ("iso45001", "45001", "职业健康"),
    "iso_27001": ("iso27001", "27001", "信息安全管理"),
    "iso_20000": ("iso20000", "20000", "it服务管理", "信息技术服务管理"),
    "cmmi": ("cmmi", "能力成熟度", "软件能力成熟度"),
    "business_license": ("营业执照", "法人执照", "工商执照"),
    "bank_permit": ("开户许可", "基本存款账户", "基本户"),
    "credit_report": ("信用中国", "信用记录", "信用报告"),
    "audit_report": ("审计报告", "财务审计"),
    "tax_social_proof": ("完税", "纳税证明", "社保证明", "社会保障"),
}


def _match_company_asset(text: str, company_assets: list[Any]) -> Any | None:
    """根据证照名称/段落上下文匹配最吻合的企业证照（CompanyAsset）。"""
    if not text or not company_assets:
        return None
    from services.company_vault import get_slot_label

    compact = re.sub(r"[\s\-_/·、，,：:（）()《》\[\]【】]+", "", text.lower())
    if not compact:
        return None

    best_asset = None
    best_score = 0.0

    for asset in company_assets:
        slot_k = str(getattr(asset, "slot_key", "") or "").strip().lower()
        title = str(getattr(asset, "title", "") or "").strip()
        slot_lbl = get_slot_label(slot_k)
        title_c = re.sub(r"[\s\-_/·、，,：:（）()《》\[\]【】]+", "", title.lower())
        slot_c = re.sub(r"[\s\-_/·、，,：:（）()《》\[\]【】]+", "", slot_lbl.lower())

        score = 0.0
        aliases = _ASSET_SLOT_MATCH_ALIASES.get(slot_k, ())
        for al in aliases:
            al_c = re.sub(r"[\s\-_]+", "", al.lower())
            if al_c and al_c in compact:
                score = max(score, 45.0)
                break

        if title_c and len(title_c) >= 2:
            if title_c == compact:
                score += 50.0
            elif title_c in compact or (len(compact) >= 3 and compact in title_c):
                score += 36.0
        if slot_c and len(slot_c) >= 2 and slot_c != slot_k:
            if slot_c in compact or (len(compact) >= 3 and compact in slot_c):
                score += 24.0

        # 英文标准代号（如 ISO9001, CMMI5, CS3, ITSS）与中文核心双字重合
        asset_codes = set(re.findall(r"[a-z]+\d*|\d{4,5}", title_c))
        text_codes = set(re.findall(r"[a-z]+\d*|\d{4,5}", compact))
        code_ov = {c for c in (asset_codes & text_codes) if len(c) >= 2}
        if code_ov:
            score += min(len(code_ov) * 18.0, 36.0)

        if title_c and len(title_c) >= 2 and len(compact) >= 2:
            t_bgs = {title_c[i : i + 2] for i in range(len(title_c) - 1)}
            c_bgs = {compact[i : i + 2] for i in range(len(compact) - 1)}
            bg_ov = len(t_bgs & c_bgs)
            if bg_ov >= 2:
                score += min(bg_ov * 3.0, 24.0)

        if score > best_score:
            best_score = score
            best_asset = asset

    return best_asset if best_score >= 12.0 else None


_SEMANTIC_FORBIDDEN_PRICE_HINTS: tuple[str, ...] = (
    "投标总价", "投标报价", "总报价", "报价金额", "合同总价", "最终报价",
    "竞标价", "报价合计", "投标价", "总价", "单价", "小写", "大写", "合价", "分项报价",
)
_SEMANTIC_PURCHASER_SCOPE_HINTS: tuple[str, ...] = (
    "采购人", "招标人", "采购单位", "招标单位", "甲方", "业主", "买方", "发包人", "建设单位",
)
_SEMANTIC_AGENCY_SCOPE_HINTS: tuple[str, ...] = (
    "代理机构", "招标代理", "采购代理",
)
_SEMANTIC_CROSSREF_SCOPE_HINTS: tuple[str, ...] = (
    "页码", "页次", "所在页", "对应页", "起止页", "所在章节", "对应章节", "章节号", "索引位置",
)

# 规范化字段中文标签 -> 内部键名（按精确匹配与最长后缀匹配使用）
_SEMANTIC_LABEL_TO_KEY: dict[str, str] = {
    # 项目与招标已知信息
    "项目名称": "ctx:project_name",
    "采购项目名称": "ctx:project_name",
    "招标项目名称": "ctx:project_name",
    "本招标项目名称": "ctx:project_name",
    "工程名称": "ctx:project_name",
    "项目全称": "ctx:project_name",
    "项目编号": "ctx:project_code",
    "招标编号": "ctx:project_code",
    "采购编号": "ctx:project_code",
    "招标文件编号": "ctx:project_code",
    "采购文件编号": "ctx:project_code",
    "项目代码": "ctx:project_code",
    "标书编号": "ctx:project_code",
    "标段": "ctx:lot_no",
    "标段号": "ctx:lot_no",
    "标段名称": "ctx:lot_no",
    "包号": "ctx:lot_no",
    "分包号": "ctx:lot_no",
    "标段/包号": "ctx:lot_no",
    "标包号": "ctx:lot_no",
    "标包": "ctx:lot_no",
    "分包名称": "ctx:lot_no",
    "采购人": "ctx:purchaser",
    "采购人名称": "ctx:purchaser",
    "招标人": "ctx:purchaser",
    "招标人名称": "ctx:purchaser",
    "采购单位": "ctx:purchaser",
    "采购单位名称": "ctx:purchaser",
    "招标单位": "ctx:purchaser",
    "招标单位名称": "ctx:purchaser",
    "甲方": "ctx:purchaser",
    "甲方名称": "ctx:purchaser",
    "买方": "ctx:purchaser",
    "业主单位": "ctx:purchaser",
    "发包人": "ctx:purchaser",
    "建设单位": "ctx:purchaser",
    "采购人地址": "ctx:purchaser_address",
    "招标人地址": "ctx:purchaser_address",
    "采购单位地址": "ctx:purchaser_address",
    "甲方地址": "ctx:purchaser_address",
    "采购人联系人": "ctx:purchaser_contact",
    "招标人联系人": "ctx:purchaser_contact",
    "甲方联系人": "ctx:purchaser_contact",
    "采购人电话": "ctx:purchaser_phone",
    "采购人联系电话": "ctx:purchaser_phone",
    "招标人电话": "ctx:purchaser_phone",
    "招标人联系电话": "ctx:purchaser_phone",
    "代理机构": "ctx:agency",
    "招标代理机构": "ctx:agency",
    "采购代理机构": "ctx:agency",
    "招标代理": "ctx:agency",
    "采购代理": "ctx:agency",
    "代理机构名称": "ctx:agency",
    "招标代理机构名称": "ctx:agency",
    "采购代理机构名称": "ctx:agency",
    "代理机构联系人": "ctx:agency_contact",
    "招标代理联系人": "ctx:agency_contact",
    "代理机构电话": "ctx:agency_phone",
    "代理机构联系电话": "ctx:agency_phone",
    "采购方式": "ctx:procurement_method",
    "招标方式": "ctx:procurement_method",
    "预算金额": "ctx:budget_amount",
    "采购预算": "ctx:budget_amount",
    "项目预算": "ctx:budget_amount",
    "最高限价": "ctx:budget_amount",
    "最高投标限价": "ctx:budget_amount",
    "招标控制价": "ctx:budget_amount",
    "控制价": "ctx:budget_amount",
    "投标有效期": "ctx:bid_validity",
    "响应有效期": "ctx:bid_validity",
    "报价有效期": "ctx:bid_validity",
    "投标文件有效期": "ctx:bid_validity",
    "响应文件有效期": "ctx:bid_validity",
    "工期": "ctx:delivery_period",
    "交货期": "ctx:delivery_period",
    "交货期限": "ctx:delivery_period",
    "服务期": "ctx:delivery_period",
    "服务期限": "ctx:delivery_period",
    "实施周期": "ctx:delivery_period",
    "实施期限": "ctx:delivery_period",
    "履约期限": "ctx:delivery_period",
    "交付期": "ctx:delivery_period",
    "交付周期": "ctx:delivery_period",
    "计划工期": "ctx:delivery_period",
    "供货期": "ctx:delivery_period",
    "工期/交货期": "ctx:delivery_period",
    "交货期/服务期": "ctx:delivery_period",
    "工期/交货期/服务期": "ctx:delivery_period",
    "交货地点": "ctx:delivery_location",
    "实施地点": "ctx:delivery_location",
    "项目地点": "ctx:delivery_location",
    "服务地点": "ctx:delivery_location",
    "履约地点": "ctx:delivery_location",
    "项目实施地点": "ctx:delivery_location",
    "交付地点": "ctx:delivery_location",
    "施工地点": "ctx:delivery_location",
    "工程地点": "ctx:delivery_location",
    "建设地点": "ctx:delivery_location",
    "实施/交货地点": "ctx:delivery_location",
    "交货/实施地点": "ctx:delivery_location",
    "质保期": "ctx:warranty_period",
    "质量保证期": "ctx:warranty_period",
    "免费质保期": "ctx:warranty_period",
    "质保期限": "ctx:warranty_period",
    "免费维保期": "ctx:warranty_period",
    "维保期": "ctx:warranty_period",
    "保修期": "ctx:warranty_period",
    "缺陷责任期": "ctx:warranty_period",
    "投标截止时间": "ctx:bid_deadline",
    "投标截止日期": "ctx:bid_deadline",
    "递交截止时间": "ctx:bid_deadline",
    "开标时间": "ctx:opening_time",
    "开标日期": "ctx:opening_time",
    "开标地点": "ctx:opening_location",
    "递交地点": "ctx:opening_location",
    "投标保证金": "ctx:deposit_amount",
    "保证金金额": "ctx:deposit_amount",
    "投标保证金金额": "ctx:deposit_amount",
    "投标日期": "ctx:bid_date",
    "日期": "ctx:bid_date",
    "签署日期": "ctx:bid_date",
    "编制日期": "ctx:bid_date",
    "递交日期": "ctx:bid_date",
    "报价日期": "ctx:bid_date",
    "落款日期": "ctx:bid_date",
    "填报日期": "ctx:bid_date",
    "承诺日期": "ctx:bid_date",
    "声明日期": "ctx:bid_date",
    "出具日期": "ctx:bid_date",
    "授权日期": "ctx:bid_date",
    "年月日": "ctx:bid_date",
    "正副本": "ctx:copy_type",
    # 投标企业档案字段（含本地敏感字段，仅在非暗标模式下启用）
    "投标人": "company.name",
    "投标人名称": "company.name",
    "投标人全称": "company.name",
    "投标单位": "company.name",
    "投标单位名称": "company.name",
    "供应商": "company.name",
    "供应商名称": "company.name",
    "响应供应商": "company.name",
    "响应供应商名称": "company.name",
    "企业名称": "company.name",
    "企业全称": "company.name",
    "公司名称": "company.name",
    "公司全称": "company.name",
    "单位名称": "company.name",
    "单位全称": "company.name",
    "报价人": "company.name",
    "报价人名称": "company.name",
    "承诺人": "company.name",
    "声明人": "company.name",
    "授权单位": "company.name",
    "委托单位": "company.name",
    "企业简称": "company.short_name",
    "公司简称": "company.short_name",
    "投标人简称": "company.short_name",
    "统一社会信用代码": "company.credit_code",
    "社会信用代码": "company.credit_code",
    "信用代码": "company.credit_code",
    "统一信用代码": "company.credit_code",
    "纳税人识别号": "company.credit_code",
    "营业执照号": "company.credit_code",
    "营业执照编号": "company.credit_code",
    "营业执照注册号": "company.credit_code",
    "工商注册号": "company.credit_code",
    "统一社会信用代码/注册号": "company.credit_code",
    "注册资本": "company.registered_capital",
    "注册资金": "company.registered_capital",
    "注册资本金": "company.registered_capital",
    "成立日期": "company.established_date",
    "成立时间": "company.established_date",
    "设立日期": "company.established_date",
    "注册日期": "company.established_date",
    "企业类型": "company.company_type",
    "公司类型": "company.company_type",
    "单位性质": "company.company_type",
    "企业性质": "company.company_type",
    "注册地址": "company.address",
    "企业地址": "company.address",
    "公司地址": "company.address",
    "单位地址": "company.address",
    "投标人地址": "company.address",
    "通讯地址": "company.address",
    "联系地址": "company.address",
    "办公地址": "company.address",
    "经营地址": "company.address",
    "详细地址": "company.address",
    "住所": "company.address",
    "地址": "company.address",
    "经营范围": "company.business_scope",
    "业务范围": "company.business_scope",
    "企业电话": "company.phone",
    "企业联系电话": "company.phone",
    "公司电话": "company.phone",
    "单位电话": "company.phone",
    "投标人电话": "company.phone",
    "联系电话": "company.phone",
    "联系方式": "company.phone",
    "电话": "company.phone",
    "电话号码": "company.phone",
    "固定电话": "company.phone",
    "办公电话": "company.phone",
    "电子邮箱": "company.email",
    "企业邮箱": "company.email",
    "企业电子邮箱": "company.email",
    "联系邮箱": "company.email",
    "电子邮件": "company.email",
    "邮箱": "company.email",
    "email": "company.email",
    "e-mail": "company.email",
    "企业官网": "company.website",
    "公司网站": "company.website",
    "官网": "company.website",
    "网址": "company.website",
    "网站": "company.website",
    "邮政编码": "company.postal_code",
    "邮编": "company.postal_code",
    "开户银行": "company.bank_name",
    "开户行": "company.bank_name",
    "基本户开户行": "company.bank_name",
    "基本户开户银行": "company.bank_name",
    "基本存款账户开户行": "company.bank_name",
    "银行名称": "company.bank_name",
    "开户行名称": "company.bank_name",
    "银行账号": "company.bank_account",
    "基本户账号": "company.bank_account",
    "基本户银行账号": "company.bank_account",
    "开户账号": "company.bank_account",
    "开户银行账号": "company.bank_account",
    "账户号码": "company.bank_account",
    "账号": "company.bank_account",
    "法定代表人": "legal_rep.name",
    "法定代表人姓名": "legal_rep.name",
    "法人代表": "legal_rep.name",
    "法人代表姓名": "legal_rep.name",
    "法人姓名": "legal_rep.name",
    "单位负责人": "legal_rep.name",
    "法定代表人职务": "legal_rep.title",
    "法人职务": "legal_rep.title",
    "法人代表职务": "legal_rep.title",
    "法定代表人电话": "legal_rep.phone",
    "法定代表人联系电话": "legal_rep.phone",
    "法人电话": "legal_rep.phone",
    "法人联系电话": "legal_rep.phone",
    "法人手机": "legal_rep.phone",
    "法定代表人身份证号": "legal_rep.id_no",
    "法定代表人身份证号码": "legal_rep.id_no",
    "法定代表人证件号": "legal_rep.id_no",
    "法定代表人证件号码": "legal_rep.id_no",
    "法人身份证号": "legal_rep.id_no",
    "法人身份证号码": "legal_rep.id_no",
    "法人证件号": "legal_rep.id_no",
    "授权代表": "authorized_rep.name",
    "授权代表姓名": "authorized_rep.name",
    "委托代理人": "authorized_rep.name",
    "委托代理人姓名": "authorized_rep.name",
    "被授权人": "authorized_rep.name",
    "被授权人姓名": "authorized_rep.name",
    "授权委托人": "authorized_rep.name",
    "授权委托人姓名": "authorized_rep.name",
    "投标人代表": "authorized_rep.name",
    "代理人姓名": "authorized_rep.name",
    "代理人": "authorized_rep.name",
    "法定代表人或其授权代表": "rep.any",
    "法定代表人或授权代表": "rep.any",
    "法定代表人或其委托代理人": "rep.any",
    "授权代表职务": "authorized_rep.title",
    "委托代理人职务": "authorized_rep.title",
    "被授权人职务": "authorized_rep.title",
    "代理人职务": "authorized_rep.title",
    "授权代表电话": "authorized_rep.phone",
    "授权代表联系电话": "authorized_rep.phone",
    "委托代理人电话": "authorized_rep.phone",
    "委托代理人联系电话": "authorized_rep.phone",
    "被授权人电话": "authorized_rep.phone",
    "被授权人联系电话": "authorized_rep.phone",
    "代理人电话": "authorized_rep.phone",
    "代理人联系电话": "authorized_rep.phone",
    "授权代表身份证号": "authorized_rep.id_no",
    "授权代表身份证号码": "authorized_rep.id_no",
    "授权代表证件号": "authorized_rep.id_no",
    "委托代理人身份证号": "authorized_rep.id_no",
    "委托代理人身份证号码": "authorized_rep.id_no",
    "被授权人身份证号": "authorized_rep.id_no",
    "被授权人身份证号码": "authorized_rep.id_no",
    "代理人身份证号": "authorized_rep.id_no",
    "代理人身份证号码": "authorized_rep.id_no",
}

_SEMANTIC_SUFFIX_KEYS_SORTED: list[tuple[str, str]] = sorted(
    [(k, v) for k, v in _SEMANTIC_LABEL_TO_KEY.items() if len(k) >= 3 or k in ("工期", "日期", "邮编", "网址", "邮箱", "标段", "包号", "账号")],
    key=lambda kv: len(kv[0]),
    reverse=True,
)

_RE_LABEL_DECORATION = re.compile(r"[（(][^）)\n]{1,18}[）)]")
_RE_SEMANTIC_BRACKET_PH = re.compile(
    r"(?:【\s*(?:待补|待填写|待填|请填写|填写)\s*[：:]\s*([^】]{1,42}?)\s*】"
    r"|\[\s*(?:待补|待填写|待填|请填写|填写)\s*[：:]\s*([^\]]{1,42}?)\s*\])"
)
_RE_SEMANTIC_KV_INLINE = re.compile(
    r"([^：:\s，,。；;、（）()\[\]【】]{1,22}(?:[（(][^）)\n]{1,14}[）)])?)\s*([：:])\s*"
    r"(【\s*(?:待填写|待填|待补|待补充|请填写|空白)\s*】"
    r"|\[\s*(?:待填写|待填|待补|待补充|请填写|空白)\s*\]"
    r"|待填写|待补充|待填|待补|[_＿]{3,}|[Xx]{3,})"
    r"(?:\s*(日历天|工作日|天|年|个月|月))?"
)
_RE_DATE_TEMPLATE_PH = re.compile(
    r"(?:20[0-9Xx_＿]{2}|[Xx_＿]{4})\s*年\s*(?:[0-9Xx_＿]{1,2})\s*月\s*(?:[0-9Xx_＿]{1,2})\s*日"
)
_RE_SEMANTIC_PURE_PLACEHOLDER = re.compile(
    r"^(?:【\s*(?:待填写|待填|待补|待补充|请填写|空白)(?:[：:][^】]*)?\s*】"
    r"|\[\s*(?:待填写|待填|待补|待补充|请填写|空白)(?:[：:][^\]]*)?\s*\]"
    r"|待填写|待补充|待填|待补|[_＿]{2,}|[Xx]{2,}|[—\-/]+)$"
)
_RE_CERT_HDR_NO = re.compile(r"(?:证书编号|证书号|证照编号|证件编号|证书代码|^编号$)")
_RE_CERT_HDR_ISSUER = re.compile(r"(?:发证机构|发证机关|颁发机构|颁发单位|认证机构|颁证机构|签发机关|发证单位)")
_RE_CERT_HDR_EXPIRES = re.compile(r"(?:有效期至|有效期限|有效期|到期日|到期时间|截止日期)")
_RE_CERT_HDR_ISSUE_DATE = re.compile(r"(?:发证日期|颁发日期|获证日期|签发日期|初次获证)")


def _clean_semantic_label(raw_label: str) -> str:
    s = _normalize_export_text((raw_label or "").strip())
    s = re.sub(r"^[：:\s\*·•\-]+|[：:\s\*·•\-]+$", "", s)
    s_no_paren = _RE_LABEL_DECORATION.sub("", s).strip()
    return re.sub(r"\s+", "", s_no_paren or s)


def _lookup_semantic_field_value(
    raw_label: str,
    *,
    ctx_values: dict[str, str],
    company_values: dict[str, str],
    extra_fields: dict[str, str],
    company_assets: list[Any],
    context_text: str = "",
    exact_only: bool = False,
) -> str:
    """根据中文语义标签从 project_context / company_profile / company_assets 精确查找已知真实值。

    安全铁律：
    - 采购人/招标人/甲方 严禁回退至投标人企业名；
    - 投标总价/投标报价/单价 等未知商业价格严禁借用预算/限价胡编；
    - 授权代表/法定代表人 缺失字段不跨主体串填；
    - 页码/所在章节 留交交叉引用引擎处理。
    """
    lbl = _clean_semantic_label(raw_label)
    if not lbl:
        return ""
    lbl_l = lbl.lower()

    # 护栏 1：未知商业报价绝不胡编（预算/最高限价/保证金/注册资本除外）
    if any(k in lbl for k in _SEMANTIC_FORBIDDEN_PRICE_HINTS) and not any(
        ok in lbl for ok in ("预算", "限价", "控制价", "保证金", "注册资本", "注册资金")
    ):
        return ""

    # 护栏 2：章节/页码交叉引用留给索引与行内 PAGEREF 引擎
    if any(k in lbl for k in _SEMANTIC_CROSSREF_SCOPE_HINTS):
        return ""

    # 特殊礼貌称呼「致：...」-> 仅取采购人名称
    if lbl == "致":
        return ctx_values.get("purchaser", "")

    def _get_by_internal_key(ikey: str) -> str:
        if ikey.startswith("ctx:"):
            return ctx_values.get(ikey[4:], "")
        if ikey == "rep.any":
            return company_values.get("authorized_rep.name") or company_values.get("legal_rep.name") or ""
        return company_values.get(ikey, "")

    # 护栏 3：采购人/招标人/甲方/代理机构 严格隔离，绝不查企业档案
    if any(k in lbl for k in _SEMANTIC_PURCHASER_SCOPE_HINTS) or any(k in lbl for k in _SEMANTIC_AGENCY_SCOPE_HINTS):
        if lbl in _SEMANTIC_LABEL_TO_KEY:
            ikey = _SEMANTIC_LABEL_TO_KEY[lbl]
            if ikey.startswith("ctx:"):
                return _get_by_internal_key(ikey)
        if not exact_only:
            for suf, ikey in _SEMANTIC_SUFFIX_KEYS_SORTED:
                if ikey.startswith("ctx:") and lbl.endswith(suf):
                    return _get_by_internal_key(ikey)
        return ""

    # 护栏 4：授权代表/法定代表人 独立域隔离，防缺失字段串填
    is_combined_rep = any(k in lbl for k in ("法定代表人或其授权", "法定代表人或授权", "法定代表人或其委托"))
    if not is_combined_rep:
        if any(k in lbl for k in ("授权代表", "委托代理", "被授权", "授权委托人")):
            if lbl in _SEMANTIC_LABEL_TO_KEY and _SEMANTIC_LABEL_TO_KEY[lbl].startswith("authorized_rep."):
                return _get_by_internal_key(_SEMANTIC_LABEL_TO_KEY[lbl])
            if not exact_only:
                for suf, ikey in _SEMANTIC_SUFFIX_KEYS_SORTED:
                    if ikey.startswith("authorized_rep.") and lbl.endswith(suf):
                        return _get_by_internal_key(ikey)
            return ""
        if any(k in lbl for k in ("法定代表人", "法人代表", "法人姓名", "法人职务", "法人电话", "法人手机", "法人身份证", "法人证件")):
            if lbl in _SEMANTIC_LABEL_TO_KEY and _SEMANTIC_LABEL_TO_KEY[lbl].startswith("legal_rep."):
                return _get_by_internal_key(_SEMANTIC_LABEL_TO_KEY[lbl])
            if not exact_only:
                for suf, ikey in _SEMANTIC_SUFFIX_KEYS_SORTED:
                    if ikey.startswith("legal_rep.") and lbl.endswith(suf):
                        return _get_by_internal_key(ikey)
            return ""

    # 证书元数据查询（证书编号 / 发证机构 / 有效期 / 发证日期，排除投标有效期）
    if company_assets and not any(k in lbl for k in ("投标有效期", "响应有效期", "报价有效期")):
        cert_attr: str | None = None
        if any(k in lbl for k in ("证书编号", "证书号", "证照编号", "证件编号", "认证编号")):
            cert_attr = "cert_no"
        elif any(k in lbl for k in ("发证机构", "发证机关", "颁发机构", "颁发单位", "认证机构", "颁证机构", "签发机关")):
            cert_attr = "issued_by"
        elif any(k in lbl for k in ("有效期至", "有效期限", "证书有效期", "有效期", "到期日", "到期时间")):
            cert_attr = "expires_at"
        elif any(k in lbl for k in ("发证日期", "颁发日期", "获证日期", "签发日期")):
            cert_attr = "issue_date"

        if cert_attr is not None:
            matched_asset = _match_company_asset(lbl, company_assets) or _match_company_asset(context_text, company_assets)
            if matched_asset is not None:
                aval = _clean_known_scalar(getattr(matched_asset, cert_attr, ""))
                if not aval and cert_attr == "cert_no" and str(getattr(matched_asset, "slot_key", "") or "").lower() == "business_license":
                    aval = company_values.get("company.credit_code", "")
                if aval:
                    return aval
            return ""

    # 1) 精确匹配标准字典与企业扩展字段
    if lbl in _SEMANTIC_LABEL_TO_KEY:
        return _get_by_internal_key(_SEMANTIC_LABEL_TO_KEY[lbl])
    if lbl_l in _SEMANTIC_LABEL_TO_KEY:
        return _get_by_internal_key(_SEMANTIC_LABEL_TO_KEY[lbl_l])
    if lbl in extra_fields:
        return extra_fields[lbl]

    if exact_only:
        return ""

    # 2) 最长后缀匹配（如「本项目项目编号」->「项目编号」、「我公司统一社会信用代码」->「统一社会信用代码」）
    for suf, ikey in _SEMANTIC_SUFFIX_KEYS_SORTED:
        if lbl.endswith(suf):
            # 防止「发票日期」「合同日期」「证书名称」等无关词误命中
            if suf == "日期" and any(bad in lbl for bad in ("有效期", "到期", "截止", "发证", "颁发", "合同", "竣工", "验收", "开标", "成立", "出生")):
                continue
            val = _get_by_internal_key(ikey)
            if val:
                return val

    for ek, ev in extra_fields.items():
        if len(ek) >= 2 and lbl.endswith(ek) and ev:
            return ev

    return ""


def _resolve_semantic_placeholders_in_text(
    text: str,
    *,
    ctx_values: dict[str, str],
    company_values: dict[str, str],
    extra_fields: dict[str, str],
    company_assets: list[Any],
    row_context_text: str = "",
) -> tuple[str, int]:
    """对单段文本执行已知语义占位符消解，返回 (替换后文本, 替换次数)。"""
    if not text:
        return text, 0

    changed_count = 0
    full_ctx = f"{row_context_text} {text}".strip() if row_context_text else text

    # 1) 【待补：XXX】 / 【待填写：XXX】 / [待补：XXX] / [待填写：XXX]
    def _repl_bracket(m: re.Match[str]) -> str:
        nonlocal changed_count
        hint = (m.group(1) or m.group(2) or "").strip()
        val = _lookup_semantic_field_value(
            hint,
            ctx_values=ctx_values,
            company_values=company_values,
            extra_fields=extra_fields,
            company_assets=company_assets,
            context_text=full_ctx,
        )
        if val:
            changed_count += 1
            return val
        return m.group(0)

    out = _RE_SEMANTIC_BRACKET_PH.sub(_repl_bracket, text)

    # 2) 字段名：待填写 / 【待填写】 / 【待补】 / ______ / XXXX
    def _repl_kv(m: re.Match[str]) -> str:
        nonlocal changed_count
        raw_lbl = m.group(1) or ""
        colon = m.group(2) or "："
        unit = m.group(4) or ""
        val = _lookup_semantic_field_value(
            raw_lbl,
            ctx_values=ctx_values,
            company_values=company_values,
            extra_fields=extra_fields,
            company_assets=company_assets,
            context_text=full_ctx,
        )
        if not val:
            return m.group(0)
        changed_count += 1
        if unit and not any(val.endswith(u) for u in ("日历天", "工作日", "天", "日", "年", "个月", "月")):
            return f"{raw_lbl}{colon}{val}{unit}"
        return f"{raw_lbl}{colon}{val}"

    out = _RE_SEMANTIC_KV_INLINE.sub(_repl_kv, out)

    # 3) 日期模板占位（如 202X年XX月XX日 / ____年__月__日 / 2026年XX月XX日）
    bid_date = ctx_values.get("bid_date", "")
    if bid_date and ("年" in out and "月" in out and "日" in out):
        def _repl_date_tpl(m: re.Match[str]) -> str:
            nonlocal changed_count
            tok = m.group(0)
            # 仅替换真正含占位符号（X/x/_/＿）的日期模板，绝不改动真实日期
            if not any(ch in tok for ch in ("X", "x", "_", "＿")):
                return tok
            prefix = out[max(0, m.start() - 14) : m.start()]
            if any(k in prefix for k in ("有效期", "到期", "截止")):
                matched_asset = _match_company_asset(full_ctx, company_assets)
                if matched_asset is not None:
                    exp = _clean_known_scalar(getattr(matched_asset, "expires_at", ""))
                    if exp:
                        changed_count += 1
                        return exp
                return tok
            if any(k in prefix for k in ("成立", "设立", "注册")):
                est = company_values.get("company.established_date", "")
                if est:
                    changed_count += 1
                    return est
                return tok
            changed_count += 1
            return bid_date

        out = _RE_DATE_TEMPLATE_PH.sub(_repl_date_tpl, out)

    return out, changed_count


def _apply_semantic_text_to_para(
    para,
    *,
    ctx_values: dict[str, str],
    company_values: dict[str, str],
    extra_fields: dict[str, str],
    company_assets: list[Any],
    row_context_text: str = "",
) -> int:
    """对段落应用语义占位符消解，尽量保持原有 run 样式，且不触碰含域/图片的段落。"""
    from docx.oxml.ns import qn

    if para._p.findall(".//" + qn("w:drawing")) or para._p.findall(".//" + qn("w:fldChar")):
        return 0
    full_text = para.text or ""
    if not full_text.strip():
        return 0

    # 先尝试逐 run 替换（保留粗体等混合样式），若存在跨 run 拆分的占位符再整体合并替换
    total_cnt = 0
    for run in para.runs:
        if not run.text:
            continue
        new_rt, cnt = _resolve_semantic_placeholders_in_text(
            run.text,
            ctx_values=ctx_values,
            company_values=company_values,
            extra_fields=extra_fields,
            company_assets=company_assets,
            row_context_text=f"{row_context_text} {full_text}".strip(),
        )
        if cnt > 0 and new_rt != run.text:
            run.text = new_rt
            total_cnt += cnt

    after_runs_text = para.text or ""
    new_full, cnt2 = _resolve_semantic_placeholders_in_text(
        after_runs_text,
        ctx_values=ctx_values,
        company_values=company_values,
        extra_fields=extra_fields,
        company_assets=company_assets,
        row_context_text=row_context_text,
    )
    if cnt2 > 0 and new_full != after_runs_text:
        if para.runs:
            para.runs[0].text = new_full
            for extra_r in para.runs[1:]:
                extra_r.text = ""
        else:
            para.text = new_full
        total_cnt += cnt2

    return total_cnt


def _is_fillable_cell_placeholder(text: str, *, allow_empty: bool = False) -> bool:
    s = _normalize_export_text((text or "").strip())
    if not s:
        return allow_empty
    if _RE_SEMANTIC_PURE_PLACEHOLDER.match(s):
        return True
    if _RE_DATE_TEMPLATE_PH.fullmatch(s) and any(ch in s for ch in ("X", "x", "_", "＿")):
        return True
    return False


def _set_cell_plain_text_keep_style(cell, value: str) -> None:
    """向表格单元格写入纯文本值，保留单元格首段首 run 的字体样式。"""
    p = cell.paragraphs[0]
    if p.runs:
        p.runs[0].text = value
        for extra_r in p.runs[1:]:
            extra_r.text = ""
    else:
        _style_run(p.add_run(value), "仿宋", 10.5)


def _resolve_known_semantic_placeholders(
    doc,
    *,
    project_name: str,
    project_context: dict[str, Any] | None = None,
    cover: dict[str, Any] | None = None,
    company_profile: Any | None = None,
    company_assets: list[Any] | None = None,
    is_dark_bid: bool = False,
) -> int:
    """导出期全源已知数据智能消解器（仅在非暗标模式生效）。

    自动消解：
    1. 正文段落与表格单元格内的中文语义占位符（【待补：项目编号】、【待填写：统一社会信用代码】、项目编号：待填写、日期：202X年XX月XX日等）；
    2. 键值表单格（[标签格 | 待填写/【待补...】/______/空白]）与横向字段表头表单格；
    3. 《企业资质清单表》等多列证照表：命中已上传 CompanyAsset 后自动回填 证书编号 / 发证机构 / 有效期 / 发证日期。
    """
    if is_dark_bid:
        return 0

    from services.company_vault import resolve_profile_field_map

    ctx_values = _normalize_project_context(project_name, project_context, cover)
    raw_fmap = resolve_profile_field_map(company_profile)
    company_values: dict[str, str] = {}
    extra_fields: dict[str, str] = {}
    for k, (val, _lbl) in raw_fmap.items():
        clean_v = _clean_known_scalar(val)
        if not clean_v or clean_v == "__TABLE__":
            continue
        if k.startswith("company.extra."):
            ek = _clean_semantic_label(k[len("company.extra.") :])
            if ek:
                extra_fields[ek] = clean_v
        else:
            company_values[k] = clean_v

    # 若未绑定 profile 但 cover 提供了投标人/法人/授权代表，也纳入可用值
    if isinstance(cover, dict):
        if not company_values.get("company.name") and _clean_known_scalar(cover.get("bidder_name")):
            company_values["company.name"] = _clean_known_scalar(cover.get("bidder_name"))
        if not company_values.get("legal_rep.name") and _clean_known_scalar(cover.get("legal_rep")):
            company_values["legal_rep.name"] = _clean_known_scalar(cover.get("legal_rep"))
        if not company_values.get("authorized_rep.name") and _clean_known_scalar(cover.get("authorized_rep")):
            company_values["authorized_rep.name"] = _clean_known_scalar(cover.get("authorized_rep"))

    assets_list = list(company_assets or [])
    resolved_count = 0

    # 1) 全篇正文段落（跳过封面 BidCover、大标题 Title 与 TOC 段）
    for para in doc.paragraphs:
        sname = (para.style.name if para.style is not None else "") or ""
        if sname in ("BidCover", "Title", "标题") or sname.upper().startswith("TOC"):
            continue
        resolved_count += _apply_semantic_text_to_para(
            para,
            ctx_values=ctx_values,
            company_values=company_values,
            extra_fields=extra_fields,
            company_assets=assets_list,
        )

    # 2) 全篇表格（行内文本占位 + 证照清单多列表 + 键值表单格 + 横向表头表单格）
    for tbl in doc.tables:
        if not tbl.rows:
            continue

        # 2a) 先逐单元格处理行内文本语义占位（传入整行上下文，便于证书编号/有效期精准命中同行证书）
        for row in tbl.rows:
            row_cells = _dedup_row_cells(row)
            row_ctx = " ".join(
                _normalize_export_text((c.text or "").strip())
                for _, c in row_cells
                if (c.text or "").strip()
            )
            for _, cell in row_cells:
                for cp in cell.paragraphs:
                    resolved_count += _apply_semantic_text_to_para(
                        cp,
                        ctx_values=ctx_values,
                        company_values=company_values,
                        extra_fields=extra_fields,
                        company_assets=assets_list,
                        row_context_text=row_ctx,
                    )

        # 确定表头行号（兼容首行合并横幅）
        row0_cells = _dedup_row_cells(tbl.rows[0])
        row0_non_empty = [re.sub(r"\s+", "", (c.text or "").strip()) for _, c in row0_cells if (c.text or "").strip()]
        hdr_idx = 1 if (len(row0_non_empty) <= 1 and len(tbl.rows) >= 3) else 0
        hdr_cells = _dedup_row_cells(tbl.rows[hdr_idx])
        col_headers = {ci: re.sub(r"\s+", "", _normalize_export_text((c.text or "").strip())) for ci, c in hdr_cells}

        # 2b) 《企业资质清单表》等多列证照表回填
        cert_col_map: dict[int, str] = {}
        for ci, h in col_headers.items():
            if not h or len(h) > 20:
                continue
            if _RE_CERT_HDR_NO.search(h) and not any(bad in h for bad in ("项目编号", "招标编号", "条款编号", "序号")):
                cert_col_map[ci] = "cert_no"
            elif _RE_CERT_HDR_ISSUER.search(h):
                cert_col_map[ci] = "issued_by"
            elif _RE_CERT_HDR_EXPIRES.search(h) and not any(bad in h for bad in ("投标有效期", "响应有效期", "报价有效期")):
                cert_col_map[ci] = "expires_at"
            elif _RE_CERT_HDR_ISSUE_DATE.search(h):
                cert_col_map[ci] = "issue_date"

        if cert_col_map and assets_list and len(tbl.rows) > hdr_idx + 1:
            for r_idx in range(hdr_idx + 1, len(tbl.rows)):
                row_cells = _dedup_row_cells(tbl.rows[r_idx])
                if len(row_cells) <= 1:
                    continue
                col_map = {ci: c for ci, c in row_cells}
                name_ctx = " ".join(
                    _normalize_export_text((c.text or "").strip())
                    for ci, c in row_cells
                    if ci not in cert_col_map and (c.text or "").strip()
                )
                matched_asset = _match_company_asset(name_ctx, assets_list)
                if matched_asset is None:
                    continue
                for ci, attr_name in cert_col_map.items():
                    if ci not in col_map:
                        continue
                    cell_v = col_map[ci]
                    if not _is_fillable_cell_placeholder(cell_v.text or "", allow_empty=True):
                        continue
                    aval = _clean_known_scalar(getattr(matched_asset, attr_name, ""))
                    if not aval and attr_name == "cert_no" and str(getattr(matched_asset, "slot_key", "") or "").lower() == "business_license":
                        aval = company_values.get("company.credit_code", "")
                    if aval:
                        _set_cell_plain_text_keep_style(cell_v, aval)
                        resolved_count += 1

        # 2c) 键值表单格（[标签格 | 待填写/【待补...】/______/空白]，兼容 2/4/6 列成对排版）
        first_col_hdr = col_headers.get(0, "")
        is_seq_list_table = first_col_hdr in ("序号", "编号", "条款号")
        if not is_seq_list_table:
            for row in tbl.rows:
                row_cells = _dedup_row_cells(row)
                n_c = len(row_cells)
                if n_c not in (2, 4, 6):
                    continue
                for pair_i in range(0, n_c, 2):
                    _, lbl_cell = row_cells[pair_i]
                    _, val_cell = row_cells[pair_i + 1]
                    lbl_txt = _normalize_export_text((lbl_cell.text or "").strip())
                    if not lbl_txt or len(lbl_txt) > 28 or any(ch in lbl_txt for ch in "。！？"):
                        continue
                    val_txt = _normalize_export_text((val_cell.text or "").strip())
                    if not _is_fillable_cell_placeholder(val_txt, allow_empty=True):
                        continue
                    resolved_val = _lookup_semantic_field_value(
                        lbl_txt,
                        ctx_values=ctx_values,
                        company_values=company_values,
                        extra_fields=extra_fields,
                        company_assets=assets_list,
                        exact_only=True,
                    )
                    if resolved_val:
                        _set_cell_plain_text_keep_style(val_cell, resolved_val)
                        resolved_count += 1

        # 2d) 横向表头字段表（如 | 项目编号 | 采购人 | 投标有效期 | 统一社会信用代码 | 下方单元格为待填写）
        if len(tbl.rows) > hdr_idx + 1:
            hdr_field_vals: dict[int, str] = {}
            for ci, h in col_headers.items():
                if ci in cert_col_map or not h or len(h) > 22:
                    continue
                fv = _lookup_semantic_field_value(
                    h,
                    ctx_values=ctx_values,
                    company_values=company_values,
                    extra_fields=extra_fields,
                    company_assets=assets_list,
                    exact_only=True,
                )
                if fv:
                    hdr_field_vals[ci] = fv
            if hdr_field_vals:
                single_data_row = (len(tbl.rows) - (hdr_idx + 1)) == 1
                for r_idx in range(hdr_idx + 1, len(tbl.rows)):
                    col_map = {ci: c for ci, c in _dedup_row_cells(tbl.rows[r_idx])}
                    if len(col_map) <= 1:
                        continue
                    for ci, fv in hdr_field_vals.items():
                        if ci not in col_map:
                            continue
                        cell_v = col_map[ci]
                        if _is_fillable_cell_placeholder(cell_v.text or "", allow_empty=single_data_row):
                            _set_cell_plain_text_keep_style(cell_v, fv)
                            resolved_count += 1

    return resolved_count


def build_bid_document(
    project_name: str,
    chapters: list[tuple[str, str]],
    chapter_images: dict[int, Path] | None = None,
    include_toc: bool = True,
    cover: dict[str, Any] | None = None,
    *,
    company_profile: Any | None = None,
    company_assets: list[Any] | None = None,
    project_context: dict[str, Any] | None = None,
    is_dark_bid: bool = False,
    enable_watermark: bool = False,
    watermark_text: str = "",
    assembly_report: dict[str, Any] | None = None,
    volume_title: str | None = None,
    cover_extra_lines: list[tuple[str, str]] | None = None,
    is_draft: bool = False,
    draft_notice: str = "",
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

    # 暗标模式强制无封面、无企业档案注入、无证照嵌入，并提前清理核心文档属性
    if is_dark_bid:
        cover = None
        effective_profile = None
        effective_assets: list[Any] = []
        try:
            cp = doc.core_properties
            for attr in ("author", "last_modified_by", "comments", "subject", "keywords", "category", "title"):
                setattr(cp, attr, "")
        except Exception:
            pass
    else:
        effective_profile = company_profile
        effective_assets = list(company_assets or [])
        if is_draft:
            try:
                doc.core_properties.comments = "草稿版本（仅供内部审阅，严禁正式投递）"
            except Exception:
                pass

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
        cover_for_render = dict(cover or {})
        if project_context and not is_dark_bid:
            norm_ctx_cov = _normalize_project_context(project_name, project_context, cover_for_render)
            for ck in ("project_code", "lot_no"):
                if ck not in cover_for_render and norm_ctx_cov.get(ck):
                    cover_for_render[ck] = norm_ctx_cov[ck]
        _insert_cover(
            doc,
            project_name or "投标文件",
            cover_for_render,
            volume_title=clean_volume_title or None,
            extra_lines=cover_extra_lines,
            is_draft=is_draft,
            draft_notice=draft_notice,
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
        title_para.paragraph_format.space_after = Pt(10 if is_draft else 24)
        title_para.paragraph_format.keep_together = True
        title_run = title_para.add_run(doc_display_title)
        _style_run(title_run, "宋体", 22, bold=True)

        if is_draft:
            draft_p = doc.add_paragraph()
            draft_p.alignment = WD_ALIGN_PARAGRAPH.CENTER
            draft_p.paragraph_format.first_line_indent = Pt(0)
            draft_p.paragraph_format.space_before = Pt(2)
            draft_p.paragraph_format.space_after = Pt(16)
            banner_txt = (
                f"【草稿版本 · {draft_notice} · 仅供内部审阅，严禁正式投递】"
                if draft_notice
                else "【草稿版本 · 仅供内部审阅，严禁正式投递】"
            )
            _style_run(draft_p.add_run(banner_txt), "黑体", 12, bold=True, color=RGBColor(0xB9, 0x1C, 0x1C))

        if has_toc:
            _insert_toc_block(doc, chapters)

    if is_draft:
        body_draft_p = doc.add_paragraph()
        body_draft_p.alignment = WD_ALIGN_PARAGRAPH.CENTER
        body_draft_p.paragraph_format.first_line_indent = Pt(0)
        body_draft_p.paragraph_format.space_before = Pt(4)
        body_draft_p.paragraph_format.space_after = Pt(12)
        body_notice = (
            f"【草稿标识】本文件为内部审阅草稿（{draft_notice}），严禁直接作为正式投标文件递交。"
            if draft_notice
            else "【草稿标识】本文件为内部审阅草稿，严禁直接作为正式投标文件递交。"
        )
        _style_run(body_draft_p.add_run(body_notice), "黑体", 12, bold=True, color=RGBColor(0xB9, 0x1C, 0x1C))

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
            r"^(?:[一二三四五六七八九十]+、|[（(][一二三四五六七八九十]+[）)]|(?:附件|格式|附表)\s*(?:\d+|[一二三四五六七八九十]+)|\d+\.\d+\s+\S)"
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

    # 非暗标模式下，结合项目上下文、封面、企业档案与证照元数据自动消解已知中文语义占位符
    semantic_placeholders_resolved = 0
    if not is_dark_bid:
        semantic_placeholders_resolved = _resolve_known_semantic_placeholders(
            doc,
            project_name=project_name or "投标文件",
            project_context=project_context,
            cover=cover,
            company_profile=effective_profile,
            company_assets=effective_assets,
            is_dark_bid=False,
        )

    if has_toc:
        populate_docx_toc(doc, config=None, max_level=3, _sync_index=False)
    inline_ref_stats: dict[str, int] = {}
    index_rows_populated = populate_docx_index_tables(
        doc,
        config=None,
        inline_stats_out=inline_ref_stats,
    )

    if use_formal_cover:
        _configure_three_section_headers_footers(
            doc,
            project_name or "投标文件",
            has_toc=has_toc,
            volume_title=clean_volume_title or None,
            is_draft=is_draft,
        )
    elif is_draft and not is_dark_bid:
        # 单节草稿文档亦在页眉写入草稿标识
        try:
            sec0 = doc.sections[0]
            hp0 = sec0.header.paragraphs[0] if sec0.header.paragraphs else sec0.header.add_paragraph()
            hp0.clear()
            hp0.alignment = WD_ALIGN_PARAGRAPH.CENTER
            base_hdr0 = _normalize_export_text((project_name or "投标文件").strip()) or "投标文件"
            _style_run(hp0.add_run(f"【草稿 · 严禁正式投递】{base_hdr0}"), "宋体", 9)
        except Exception:
            pass

    if assembly_report is not None:
        assembly_report.clear()
        assembly_report.update({
            "is_dark_bid": bool(is_dark_bid),
            "is_draft": bool(is_draft),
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
            "inline_refs_populated": int(inline_ref_stats.get("inline_refs_populated", 0)),
            "semantic_placeholders_resolved": semantic_placeholders_resolved,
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
    r"^(?:附件|格式|附表)\s*(?:\d+(?:[-—\.]\d+)?|[一二三四五六七八九十百]+)(?:[\s、.．:：\-—]+\S.*)?$"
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
    source_chapter_title: str | None = None,
) -> dict[str, Any]:
    """将顶层分册章节的正文拆分为独立分册的一级章列表（Heading 1），旗下层级顺次提升。

    特性：
    - 兼容 Markdown #/##/###、中文一、二、/附件N/格式N、1.1/1.2 及大纲 children 引导拆分；
    - 若分册第 1 小节本身为“xxx封面”且不含正文表格/证照，优雅提取封面元数据并合并至正式分册封面，避免重复丑陋封面章；
    - 严禁在 Markdown 表格或代码块内部误拆分。
    """
    from services.generate.skills.content_gen_skill import strip_leaked_selfcheck

    clean_vol_title = _normalize_export_text((volume_title or "").strip()) or "分册"
    clean_source_title = _normalize_export_text((source_chapter_title or "").strip())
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
    # 剥离首行与分册标题（或原章节标题）本身重复的标题行
    first_non_empty = next((i for i, ln in enumerate(lines) if ln.strip()), None)
    if first_non_empty is not None and (
        _is_duplicate_chapter_title(lines[first_non_empty].strip(), clean_vol_title)
        or (
            clean_source_title
            and _is_duplicate_chapter_title(lines[first_non_empty].strip(), clean_source_title)
        )
    ):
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
    project_context: dict[str, Any] | None = None,
    is_dark_bid: bool = False,
    enable_watermark: bool = False,
    watermark_text: str = "",
    assembly_report: dict[str, Any] | None = None,
    is_draft: bool = False,
    draft_notice: str = "",
    source_chapter_title: str | None = None,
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
        source_chapter_title=source_chapter_title,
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
        project_context=project_context,
        is_dark_bid=is_dark_bid,
        enable_watermark=enable_watermark,
        watermark_text=watermark_text,
        assembly_report=assembly_report,
        volume_title=volume_title,
        cover_extra_lines=split_info.get("cover_extra_lines") or None,
        is_draft=is_draft,
        draft_notice=draft_notice,
    )
    return doc, split_info


def _collect_outline_child_levels(
    outline_children: list[dict[str, Any]] | None,
    *,
    depth: int = 1,
    out: dict[str, int] | None = None,
) -> dict[str, int]:
    """递归收集顶层章节下大纲子节点的归一化标题到相对深度映射（1->Heading 2，2->Heading 3）。"""
    result = out if out is not None else {}
    if not isinstance(outline_children, list) or depth > 5:
        return result
    for child in outline_children:
        if isinstance(child, dict):
            ct = str(child.get("title") or "").strip()
            nested = child.get("children")
        else:
            ct = str(child or "").strip()
            nested = None
        if ct:
            norm_c = _normalize_title_for_cmp(ct)
            if norm_c and norm_c not in result:
                result[norm_c] = depth
        if isinstance(nested, list) and nested:
            _collect_outline_child_levels(nested, depth=depth + 1, out=result)
    return result


def _normalize_chapter_body_for_merged_volume(
    chapter_title: str,
    content: str,
    outline_children: list[dict[str, Any]] | None = None,
) -> str:
    """规范化多章合并分册中单个顶层章节的正文标题层级。

    在多章合并分册内，每个顶层章本身作为 Heading 1 呈现；本函数确保：
    1. 剔除正文首行与章标题重复的标题行，避免重复拼接标题；
    2. 正文内 Markdown 标题（#..######）按最浅级别归零至 # 起算，进入 build_bid_document 后
       精准落到 Heading 2 / Heading 3 / ...，不跳级也不被错降到目录之外；
    3. 命中大纲子节点（outline_children）的无 # 前缀子标题按深度标记为 # / ## / ...；
    4. 无 Markdown 且无中文“一、/（一）”标题、仅含小数编号（1.1 / 1.1.1）的章节显式标记 # / ##，
       防止同分册其他章节存在中文序号时被 DocxFormatSkill 整体误降级。
    """
    from services.generate.skills.content_gen_skill import strip_leaked_selfcheck

    clean_title = _normalize_export_text((chapter_title or "").strip())
    sanitized = _normalize_export_text(strip_leaked_selfcheck(content or "")).strip()
    if not sanitized:
        return ""

    lines = sanitized.splitlines()
    first_non_empty = next((i for i, ln in enumerate(lines) if ln.strip()), None)
    if (
        first_non_empty is not None
        and clean_title
        and _is_duplicate_chapter_title(lines[first_non_empty].strip(), clean_title)
    ):
        lines = lines[first_non_empty + 1 :]

    outline_levels = _collect_outline_child_levels(outline_children)

    # 第一遍扫描：识别本章 Markdown 标题最浅级别以及纯文本编号体系
    in_code = False
    md_levels: list[int] = []
    has_cn_in_ch = False
    first_dec1_idx: int | None = None
    first_dec2_idx: int | None = None

    def _is_plain_dec1(text: str) -> bool:
        return bool(
            _RE_VOL_DEC_H3.match(text)
            and not _RE_VOL_DEC_2.match(text)
            and not _RE_VOL_DEC_3.match(text)
            and not _RE_VOL_DEC_4.match(text)
            and not re.match(r"^\d+[\.．]\d", text)
        )

    for idx, raw_ln in enumerate(lines):
        st = raw_ln.strip()
        if st.startswith("```"):
            in_code = not in_code
            continue
        if in_code or not st or (st.startswith("|") and st.endswith("|") and st.count("|") >= 2):
            continue
        m_md = _RE_VOL_MD_HEADING.match(st)
        if m_md:
            md_levels.append(len(m_md.group(1)))
            continue
        clean_st = _clean_inline(st)
        if _looks_like_plain_heading_line(clean_st):
            if _RE_VOL_CN_H1.match(clean_st) or _RE_VOL_CN_H2.match(clean_st):
                has_cn_in_ch = True
            elif _RE_VOL_DEC_4.match(clean_st) or _RE_VOL_DEC_3.match(clean_st):
                continue
            elif _RE_VOL_DEC_2.match(clean_st):
                if first_dec2_idx is None:
                    first_dec2_idx = idx
            elif _is_plain_dec1(clean_st) and first_dec1_idx is None:
                first_dec1_idx = idx

    md_shift = (min(md_levels) - 1) if md_levels else 0
    normalize_plain_decimal = (not md_levels) and (not has_cn_in_ch) and (first_dec2_idx is not None)
    dec1_before_dec2 = (
        normalize_plain_decimal
        and first_dec1_idx is not None
        and first_dec1_idx < first_dec2_idx
    )

    out_lines: list[str] = []
    in_code = False
    for raw_ln in lines:
        st = raw_ln.strip()
        if st.startswith("```"):
            in_code = not in_code
            out_lines.append(raw_ln)
            continue
        if in_code or not st or (st.startswith("|") and st.endswith("|") and st.count("|") >= 2):
            out_lines.append(raw_ln)
            continue

        m_md = _RE_VOL_MD_HEADING.match(st)
        if m_md:
            cur_lvl = len(m_md.group(1))
            new_lvl = max(1, min(cur_lvl - md_shift, 6))
            out_lines.append(f"{'#' * new_lvl} {m_md.group(2).strip()}")
            continue

        clean_st = _clean_inline(st)
        if (
            outline_levels
            and len(clean_st) <= 68
            and not any(ch in clean_st for ch in "。！？；")
            and "：" not in clean_st
            and ":" not in clean_st
        ):
            norm_st = _normalize_title_for_cmp(clean_st)
            if norm_st and norm_st in outline_levels:
                depth = max(1, min(outline_levels[norm_st], 6))
                out_lines.append(f"{'#' * depth} {clean_st}")
                continue

        if normalize_plain_decimal and _looks_like_plain_heading_line(clean_st):
            if dec1_before_dec2:
                if _RE_VOL_DEC_4.match(clean_st):
                    out_lines.append(f"#### {clean_st}")
                    continue
                if _RE_VOL_DEC_3.match(clean_st):
                    out_lines.append(f"### {clean_st}")
                    continue
                if _RE_VOL_DEC_2.match(clean_st):
                    out_lines.append(f"## {clean_st}")
                    continue
                if _is_plain_dec1(clean_st):
                    out_lines.append(f"# {clean_st}")
                    continue
            else:
                if _RE_VOL_DEC_4.match(clean_st):
                    out_lines.append(f"### {clean_st}")
                    continue
                if _RE_VOL_DEC_3.match(clean_st):
                    out_lines.append(f"## {clean_st}")
                    continue
                if _RE_VOL_DEC_2.match(clean_st):
                    out_lines.append(f"# {clean_st}")
                    continue

        out_lines.append(raw_ln)

    return "\n".join(out_lines).strip()


def build_merged_volume_document(
    project_name: str,
    volume_title: str,
    volume_chapters: list[tuple[str, str]],
    *,
    outline_children_by_idx: dict[int, list[dict[str, Any]]] | None = None,
    chapter_images: dict[int, Path] | None = None,
    include_toc: bool = True,
    cover: dict[str, Any] | None = None,
    company_profile: Any | None = None,
    company_assets: list[Any] | None = None,
    project_context: dict[str, Any] | None = None,
    is_dark_bid: bool = False,
    enable_watermark: bool = False,
    watermark_text: str = "",
    assembly_report: dict[str, Any] | None = None,
    is_draft: bool = False,
    draft_notice: str = "",
) -> tuple[Any, dict[str, Any]]:
    """构建包含多个顶层章节的合并分册独立 Word 文档。

    - 拥有本分册唯一专属封面（分册名为 volume_title）、仅含本册全部章节的自动目录、从第 1 页起算的独立页码；
    - 本册内每个顶层章节严格按顺序保留为一级大章节标题（Heading 1），内部子节规范为 Heading 2/3；
    - 每个章节独立的 outline_children、章节配图、企业档案占位符与本册作用域证照去重均正确生效。
    """
    sections: list[tuple[str, str]] = []
    for idx, (raw_ch_title, raw_ch_content) in enumerate(volume_chapters):
        ch_title = _normalize_export_text((raw_ch_title or f"第{idx + 1}章").strip()) or f"第{idx + 1}章"
        ch_children = (outline_children_by_idx or {}).get(idx)
        norm_body = _normalize_chapter_body_for_merged_volume(
            ch_title,
            raw_ch_content or "",
            outline_children=ch_children,
        )
        sections.append((ch_title, norm_body))

    vol_img_map: dict[int, Path] = {}
    for idx, img_path in (chapter_images or {}).items():
        if img_path is not None and img_path.exists() and 0 <= idx < len(sections):
            vol_img_map[idx] = img_path

    effective_cover: dict[str, Any] | None = (
        dict(cover) if (cover is not None and not is_dark_bid) else None
    )

    doc = build_bid_document(
        project_name or "投标文件",
        sections,
        chapter_images=vol_img_map,
        include_toc=include_toc,
        cover=effective_cover,
        company_profile=company_profile,
        company_assets=company_assets,
        project_context=project_context,
        is_dark_bid=is_dark_bid,
        enable_watermark=enable_watermark,
        watermark_text=watermark_text,
        assembly_report=assembly_report,
        volume_title=volume_title,
        is_draft=is_draft,
        draft_notice=draft_notice,
    )
    meta = {
        "sections": sections,
        "sub_section_count": len(sections),
        "cover_overrides": {},
        "cover_extra_lines": [],
        "merged_cover_section": False,
    }
    return doc, meta


def _resolve_volume_groups(
    volume_groups: Any,
    all_chapters: list[Any],
) -> list[tuple[str, list[Any]]] | None:
    """校验并规范化自定义分册分组。

    - 当 volume_groups 为 None 或空列表 [] 时返回 None（100% 保持原 1 章 1 册默认行为）。
    - 当 volume_groups 非空时：
      1. 过滤空 chapter_ids 的分组；若过滤后无有效分组则抛出 ValueError；
      2. 校验所有 chapter_id 属于当前项目 all_chapters 且无重复分配；
      3. 分册标题去首尾空白后为空则自动兜底“第N分册”。
    """
    if volume_groups is None:
        return None
    if not isinstance(volume_groups, (list, tuple)):
        raise ValueError("分册分组参数格式错误：volume_groups 必须为列表")
    if len(volume_groups) == 0:
        return None

    chapter_by_id = {str(ch.id): ch for ch in all_chapters}
    resolved: list[tuple[str, list[Any]]] = []
    seen_chapter_ids: set[str] = set()

    for raw_group in volume_groups:
        if isinstance(raw_group, dict):
            raw_title = raw_group.get("title")
            raw_ids = raw_group.get("chapter_ids")
        else:
            raw_title = getattr(raw_group, "title", "")
            raw_ids = getattr(raw_group, "chapter_ids", None)

        if raw_ids is None:
            raw_ids = []
        if not isinstance(raw_ids, (list, tuple)):
            raise ValueError("分册分组配置格式错误：chapter_ids 必须为章节 ID 列表")
        if len(raw_ids) == 0:
            continue

        group_chapters: list[Any] = []
        for raw_cid in raw_ids:
            cid = str(raw_cid or "").strip()
            if not cid or cid not in chapter_by_id:
                raise ValueError(f"分册分组包含不存在或不属于当前项目的章节 ID：{cid or '(空)'}")
            ch = chapter_by_id[cid]
            if cid in seen_chapter_ids:
                ch_label = _normalize_export_text((ch.title or cid).strip()) or cid
                raise ValueError(f"章节《{ch_label}》不能重复分配到多个分册，每个章节只能归属一个分册")
            seen_chapter_ids.add(cid)
            group_chapters.append(ch)

        vol_idx = len(resolved) + 1
        clean_title = _normalize_export_text(str(raw_title or "").strip())
        vol_title = clean_title or f"第{vol_idx}分册"
        resolved.append((vol_title, group_chapters))

    if not resolved:
        raise ValueError("分册分组中未包含任何有效章节，请至少为一个分册分配章节")

    return resolved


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
    is_draft: bool = False,
    export_id: str | None = None,
    expected_export_version: str | None = None,
    user_id: str | None = None,
    llm: Any = None,
    volume_groups: list[dict[str, Any]] | list[Any] | None = None,
    progress_cb: Any = None,
    cancel_check: Any = None,
) -> dict[str, Any]:
    """按顶层目录或自定义章节分组将项目拆分为多个完全独立的 .docx（及可选 .pdf）分册文件，并打包为分册标书包 .zip。

    所有产物均落在隔离批次目录 `exports/{project_id}/{export_id}/` 下，
    天然兼容 `GET /api/format/exports/{project_id}/{export_id}/download` 与 `GET /api/format/download?path=...`。
    """
    import asyncio
    import shutil
    import tempfile
    import zipfile

    def _report_progress(prog: float, msg: str) -> None:
        if callable(progress_cb):
            try:
                progress_cb(prog, msg)
            except Exception:
                pass

    def _ensure_not_cancelled() -> None:
        if callable(cancel_check) and cancel_check():
            raise asyncio.CancelledError("分册独立导出任务已取消")

    _ensure_not_cancelled()
    _report_progress(0.08, "正在核验分册章节完整性与企业档案...")

    from sqlalchemy import select

    from services.company_vault import (
        ExportBlockedError,
        build_dark_bid_identity_probes,
        compute_export_version,
        evaluate_chapters_export_readiness,
        find_referenced_expired_assets,
        format_dark_bid_leak_error,
        load_profile_assets,
        resolve_company_profile_for_project,
        resolve_dark_bid_identity_profiles,
        scan_dark_bid_literal_leaks,
        scan_docx_file_for_dark_bid_leaks,
        scan_pdf_file_for_dark_bid_leaks,
        scan_zip_file_for_dark_bid_leaks,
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
    all_chapters = list(ch_res.scalars().all())
    custom_groups = _resolve_volume_groups(volume_groups, all_chapters)
    target_chapters = (
        [ch for _, grp_chs in custom_groups for ch in grp_chs]
        if custom_groups is not None
        else all_chapters
    )
    chapter_readiness = evaluate_chapters_export_readiness(target_chapters)

    # 无论是否暗标均解析企业档案：暗标用于敏感身份词防泄密扫描与版本摘要，非暗标用于占位符与证照组装
    dark_primary_profile = None
    dark_all_profiles: list[Any] = []
    company_profile = None
    company_assets: list[Any] = []
    if is_dark_bid:
        dark_primary_profile, dark_all_profiles = await resolve_dark_bid_identity_profiles(
            db,
            project,
            explicit_profile_id=company_profile_id,
            user_id=user_id,
        )
        version_profile = await resolve_company_profile_for_project(
            db,
            project,
            explicit_profile_id=company_profile_id,
        ) or dark_primary_profile
    else:
        company_profile = await resolve_company_profile_for_project(
            db,
            project,
            explicit_profile_id=company_profile_id,
        )
        version_profile = company_profile
        if company_profile is not None:
            company_assets = await load_profile_assets(db, company_profile.id)

    export_version = compute_export_version(
        project_id=pid,
        template=effective_template,
        chapters=all_chapters,
        profile=version_profile,
        project=project,
        cover=cover_override,
    )

    if expected_export_version and str(expected_export_version).strip() != export_version:
        raise ExportBlockedError(
            "导出已拦截：当前标书内容、模板或企业档案已变更，与预检版本摘要不一致，请重新执行导出前预检。",
            code="EXPORT_VERSION_MISMATCH",
            status_code=409,
            payload={
                "export_version": export_version,
                "expected_export_version": str(expected_export_version).strip(),
            },
        )

    warnings: list[str] = []
    volume_specs: list[tuple[str, list[Any]]] = []

    # A3：正式分册导出强制要求参与本次导出的全部章节就绪；显式草稿导出允许导出当前有正文的章节
    if not is_draft:
        if not chapter_readiness["can_formal_export"]:
            err_code = "EXPORT_CHAPTERS_UNREADY" if chapter_readiness["can_draft_export"] else "EXPORT_NO_CONTENT"
            raise ExportBlockedError(
                chapter_readiness["blocking_reason"],
                code=err_code,
                status_code=400,
                payload={
                    **chapter_readiness,
                    "export_version": export_version,
                },
            )
        ready_id_set = set(chapter_readiness["ready_chapter_ids"])
        if custom_groups is not None:
            for grp_title, grp_chs in custom_groups:
                ready_grp = [c for c in grp_chs if str(c.id) in ready_id_set]
                if ready_grp:
                    volume_specs.append((grp_title, ready_grp))
        else:
            ready_chs = [c for c in all_chapters if str(c.id) in ready_id_set]
            for idx, ch in enumerate(ready_chs, start=1):
                v_title = _normalize_export_text((ch.title or f"第{idx}分册").strip()) or f"第{idx}分册"
                volume_specs.append((v_title, [ch]))
    else:
        if not chapter_readiness["can_draft_export"]:
            raise ExportBlockedError(
                chapter_readiness["blocking_reason"],
                code="EXPORT_NO_CONTENT",
                status_code=400,
                payload={
                    **chapter_readiness,
                    "export_version": export_version,
                },
            )
        if custom_groups is not None:
            for grp_title, grp_chs in custom_groups:
                draft_grp = [c for c in grp_chs if c.content and c.content.strip()]
                if draft_grp:
                    volume_specs.append((grp_title, draft_grp))
                else:
                    warnings.append(f"分册《{grp_title}》所选章节均暂无正文，草稿导出已自动跳过")
            if not volume_specs:
                raise ExportBlockedError(
                    chapter_readiness["blocking_reason"],
                    code="EXPORT_NO_CONTENT",
                    status_code=400,
                    payload={
                        **chapter_readiness,
                        "export_version": export_version,
                    },
                )
        else:
            draft_chs = [c for c in all_chapters if c.content and c.content.strip()]
            for idx, ch in enumerate(draft_chs, start=1):
                v_title = _normalize_export_text((ch.title or f"第{idx}分册").strip()) or f"第{idx}分册"
                volume_specs.append((v_title, [ch]))

    chapters = [c for _, grp_chs in volume_specs for c in grp_chs]

    # A4：暗标导出前强制扫描待导出章节与分册标题，命中企业身份信息立即阻断
    dark_probes: list[tuple[str, str]] = []
    if is_dark_bid:
        dark_probes = build_dark_bid_identity_probes(
            dark_primary_profile,
            extra_profiles=dark_all_profiles,
            project=project,
            cover=cover_override,
        )
        dark_scan_targets: list[Any] = list(chapters)
        if custom_groups is not None:
            for g_idx, (v_title, _) in enumerate(volume_specs, start=1):
                dark_scan_targets.append((f"volume_group:{g_idx}", v_title, ""))
        pre_leaks = scan_dark_bid_literal_leaks(
            dark_scan_targets,
            dark_primary_profile,
            probes=dark_probes,
        )
        if pre_leaks:
            raise ExportBlockedError(
                format_dark_bid_leak_error(pre_leaks, export_version=export_version),
                code="DARK_BID_IDENTITY_LEAK",
                status_code=400,
                payload={
                    "export_version": export_version,
                    "leaks": pre_leaks,
                    "dark_bid_leaks": pre_leaks,
                },
            )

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
    effective_wm_enabled = False
    effective_wm_text = ""

    if not is_dark_bid:
        if company_assets and not allow_expired_certs and not is_draft:
            expired_refs = find_referenced_expired_assets(chapter_pairs, company_assets)
            if expired_refs:
                desc = "、".join(
                    f"{item['title']}(到期日:{item['expires_at']})"
                    for item in expired_refs[:5]
                )
                raise ExportBlockedError(
                    f"导出已拦截：标书引用的证照已过期（{desc}），请先更新证照或勾选允许导出草稿",
                    code="EXPIRED_CERTIFICATES_BLOCKED",
                    status_code=400,
                    payload={"expired_certificates": expired_refs, "export_version": export_version},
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

    project_context: dict[str, str] | None = None
    if not is_dark_bid:
        project_context = await resolve_project_export_context(
            db,
            project,
            cover=base_cover,
        )

    # A8：按独立 export_id 隔离落盘，严禁覆盖前序导出包
    settings = get_settings()
    effective_export_id = str(export_id or "").strip() or generate_export_id()
    export_dir = (settings.get_exports_dir() / str(project.id) / effective_export_id).resolve()
    export_dir.mkdir(parents=True, exist_ok=True)
    ill_dir = settings.get_projects_dir() / pid / "illustrations"

    safe_project_name = re.sub(r'[\\/:*?"<>|]', "_", (project.name or "投标文件")).strip()[:50] or "投标文件"
    draft_suffix = "_草稿" if is_draft else ""
    draft_prefix = "【草稿】" if is_draft else ""
    draft_notice = (
        f"当前章节完整度 {chapter_readiness['progress_ratio']}"
        if (is_draft and not chapter_readiness["can_formal_export"])
        else ("内部审阅草稿" if is_draft else "")
    )

    volumes_out: list[dict[str, Any]] = []
    zip_entries: list[tuple[Path, str]] = []
    missing_items: list[dict[str, Any]] = []

    try:
        total_vols = max(1, len(volume_specs))
        _ensure_not_cancelled()
        _report_progress(0.20, f"前置校验通过，准备生成 {total_vols} 个独立分册...")
        with tempfile.TemporaryDirectory(prefix="bid_vol_build_") as tmp_dir:
            tmp_root = Path(tmp_dir)

            for vol_idx, (vol_title, grp_chapters) in enumerate(volume_specs, start=1):
                _ensure_not_cancelled()
                vol_start_prog = 0.22 + (vol_idx - 1) / total_vols * 0.66
                _report_progress(
                    round(vol_start_prog, 3),
                    f"正在生成第 {vol_idx}/{total_vols} 册《{vol_title}》Word 文档...",
                )
                await asyncio.sleep(0)
                safe_vol_title = re.sub(r'[\\/:*?"<>|]', "_", vol_title).strip()[:40] or f"分册{vol_idx}"
                vol_filename = f"{vol_idx:02d}_{safe_vol_title}{draft_suffix}.docx"
                vol_final_path = (export_dir / vol_filename).resolve()

                grp_chapter_ids = [str(c.id) for c in grp_chapters]
                grp_chapter_titles = [
                    _normalize_export_text((c.title or f"第{c_idx}章").strip()) or f"第{c_idx}章"
                    for c_idx, c in enumerate(grp_chapters, start=1)
                ]

                vol_report: dict[str, Any] = {}
                if len(grp_chapters) == 1:
                    ch = grp_chapters[0]
                    ch_title_for_outline = grp_chapter_titles[0]
                    ch_children = (
                        outline_children_map.get(f"title:{_normalize_title_for_cmp(ch_title_for_outline)}")
                        or outline_children_map.get(f"title:{_normalize_title_for_cmp(vol_title)}")
                        or (outline_children_map.get(f"id:{ch.outline_id}") if ch.outline_id else None)
                    )
                    ch_img = ill_dir / f"{ch.id}.png" if ill_dir.exists() else None
                    if ch_img is not None and not ch_img.exists():
                        ch_img = None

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
                        project_context=project_context,
                        is_dark_bid=is_dark_bid,
                        enable_watermark=effective_wm_enabled,
                        watermark_text=effective_wm_text,
                        assembly_report=vol_report,
                        is_draft=is_draft,
                        draft_notice=draft_notice,
                        source_chapter_title=ch_title_for_outline if ch_title_for_outline != vol_title else None,
                    )
                else:
                    outline_children_by_idx: dict[int, list[dict[str, Any]]] = {}
                    vol_chapter_images: dict[int, Path] = {}
                    vol_chapter_pairs: list[tuple[str, str]] = []
                    for c_idx, ch in enumerate(grp_chapters):
                        c_title = grp_chapter_titles[c_idx]
                        vol_chapter_pairs.append((c_title, ch.content or ""))
                        c_children = (
                            outline_children_map.get(f"title:{_normalize_title_for_cmp(c_title)}")
                            or (outline_children_map.get(f"id:{ch.outline_id}") if ch.outline_id else None)
                        )
                        if c_children:
                            outline_children_by_idx[c_idx] = c_children
                        c_img = ill_dir / f"{ch.id}.png" if ill_dir.exists() else None
                        if c_img is not None and c_img.exists():
                            vol_chapter_images[c_idx] = c_img

                    doc, split_info = build_merged_volume_document(
                        project.name or "投标文件",
                        vol_title,
                        vol_chapter_pairs,
                        outline_children_by_idx=outline_children_by_idx,
                        chapter_images=vol_chapter_images,
                        include_toc=include_toc,
                        cover=base_cover,
                        company_profile=company_profile,
                        company_assets=company_assets,
                        project_context=project_context,
                        is_dark_bid=is_dark_bid,
                        enable_watermark=effective_wm_enabled,
                        watermark_text=effective_wm_text,
                        assembly_report=vol_report,
                        is_draft=is_draft,
                        draft_notice=draft_notice,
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

                # A4：暗标分册 .docx 生成后立即扫描最终文件本身
                if is_dark_bid and dark_probes:
                    vol_docx_leaks = scan_docx_file_for_dark_bid_leaks(
                        vol_final_path,
                        dark_probes,
                        artifact_name=vol_filename,
                        volume_title=vol_title,
                    )
                    if vol_docx_leaks:
                        raise ExportBlockedError(
                            format_dark_bid_leak_error(vol_docx_leaks, export_version=export_version),
                            code="DARK_BID_IDENTITY_LEAK",
                            status_code=400,
                            payload={
                                "export_version": export_version,
                                "leaks": vol_docx_leaks,
                                "dark_bid_leaks": vol_docx_leaks,
                            },
                        )

                zip_entries.append((vol_final_path, vol_filename))

                requested_formats = ["docx", "pdf"] if include_pdf else ["docx"]
                actual_formats = ["docx"]
                missing_formats: list[str] = []
                pdf_path_str: str | None = None
                pdf_filename_str: str | None = None
                pdf_download_url: str | None = None
                pdf_status = "not_requested"
                pdf_error: str | None = None

                if include_pdf:
                    _ensure_not_cancelled()
                    pdf_prog = 0.22 + (vol_idx - 0.35) / total_vols * 0.66
                    _report_progress(
                        round(pdf_prog, 3),
                        f"正在转换第 {vol_idx}/{total_vols} 册《{vol_title}》PDF...",
                    )
                    await asyncio.sleep(0)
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
                                    "is_dark_bid": is_dark_bid,
                                    "dark_bid_probes": dark_probes if is_dark_bid else None,
                                    "export_version": export_version,
                                },
                            )
                        )
                        if (
                            not pdf_res.success
                            and isinstance(pdf_res.data, dict)
                            and pdf_res.data.get("code") == "DARK_BID_IDENTITY_LEAK"
                        ):
                            raise ExportBlockedError(
                                str(pdf_res.error or "暗标 PDF 检测到身份信息泄露"),
                                code="DARK_BID_IDENTITY_LEAK",
                                status_code=400,
                                payload=dict(pdf_res.data),
                            )

                        out_pdf = (pdf_res.data or {}).get("output_path", "") if pdf_res.success else ""
                        if out_pdf and Path(out_pdf).is_file():
                            resolved_pdf = Path(out_pdf).resolve()
                            if is_dark_bid and dark_probes:
                                vol_pdf_leaks = scan_pdf_file_for_dark_bid_leaks(
                                    resolved_pdf,
                                    dark_probes,
                                    artifact_name=resolved_pdf.name,
                                    volume_title=vol_title,
                                )
                                if vol_pdf_leaks:
                                    raise ExportBlockedError(
                                        format_dark_bid_leak_error(vol_pdf_leaks, export_version=export_version),
                                        code="DARK_BID_IDENTITY_LEAK",
                                        status_code=400,
                                        payload={
                                            "export_version": export_version,
                                            "leaks": vol_pdf_leaks,
                                            "dark_bid_leaks": vol_pdf_leaks,
                                        },
                                    )
                            pdf_path_str = str(resolved_pdf)
                            pdf_filename_str = resolved_pdf.name
                            pdf_download_url = build_export_download_url(pid, effective_export_id, resolved_pdf.name)
                            pdf_status = "completed"
                            actual_formats.append("pdf")
                            zip_entries.append((resolved_pdf, resolved_pdf.name))
                        else:
                            pdf_error = str(pdf_res.error or "PDF转换未产出有效文件")
                            pdf_status = "failed"
                            missing_formats.append("pdf")
                            missing_items.append({
                                "volume_index": vol_idx,
                                "chapter_id": grp_chapter_ids[0],
                                "chapter_ids": grp_chapter_ids,
                                "volume_title": vol_title,
                                "format": "pdf",
                                "reason": pdf_error,
                            })
                            warnings.append(f"第 {vol_idx:02d} 册《{vol_title}》PDF 转换失败：{pdf_error}（当前仅包含 Word）")
                    except ExportBlockedError:
                        raise
                    except Exception as pdf_err:
                        logger.warning(f"[分册导出] 分册《{vol_title}》PDF 转换异常: {pdf_err}")
                        pdf_error = str(pdf_err) or "PDF转换异常"
                        pdf_status = "failed"
                        missing_formats.append("pdf")
                        missing_items.append({
                            "volume_index": vol_idx,
                            "chapter_id": grp_chapter_ids[0],
                            "chapter_ids": grp_chapter_ids,
                            "volume_title": vol_title,
                            "format": "pdf",
                            "reason": pdf_error,
                        })
                        warnings.append(f"第 {vol_idx:02d} 册《{vol_title}》PDF 转换异常：{pdf_error}（当前仅包含 Word）")

                word_count = sum(
                    int(c.word_count)
                    if (c.word_count is not None and int(c.word_count) > 0)
                    else len(re.sub(r"\s+", "", c.content or ""))
                    for c in grp_chapters
                )

                volumes_out.append({
                    "volume_index": vol_idx,
                    "chapter_id": grp_chapter_ids[0],
                    "chapter_ids": grp_chapter_ids,
                    "chapter_titles": grp_chapter_titles,
                    "chapter_count": len(grp_chapters),
                    "title": vol_title,
                    "docx_path": str(vol_final_path),
                    "docx_download_url": build_export_download_url(pid, effective_export_id, vol_filename),
                    "filename": vol_filename,
                    "pdf_path": pdf_path_str,
                    "pdf_filename": pdf_filename_str,
                    "pdf_download_url": pdf_download_url,
                    "requested_formats": requested_formats,
                    "actual_formats": actual_formats,
                    "missing_formats": missing_formats,
                    "pdf_status": pdf_status,
                    "pdf_error": pdf_error,
                    "sub_section_count": int(split_info["sub_section_count"]),
                    "word_count": word_count,
                })

        _ensure_not_cancelled()
        _report_progress(0.90, f"正在打包 {len(volumes_out)} 个分册为 ZIP 压缩包...")
        await asyncio.sleep(0)
        zip_filename = f"{draft_prefix}{safe_project_name}_分册标书包{draft_suffix}.zip"
        zip_path = (export_dir / zip_filename).resolve()
        with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as zf:
            for src, arcname in zip_entries:
                zf.write(src, arcname)

        # A4：暗标分册 ZIP 总包完成后逐一校验 ZIP 内全部条目
        if is_dark_bid and dark_probes:
            zip_leaks = scan_zip_file_for_dark_bid_leaks(zip_path, dark_probes)
            if zip_leaks:
                raise ExportBlockedError(
                    format_dark_bid_leak_error(zip_leaks, export_version=export_version),
                    code="DARK_BID_IDENTITY_LEAK",
                    status_code=400,
                    payload={
                        "export_version": export_version,
                        "leaks": zip_leaks,
                        "dark_bid_leaks": zip_leaks,
                    },
                )
    except asyncio.CancelledError:
        shutil.rmtree(export_dir, ignore_errors=True)
        raise
    except ExportBlockedError:
        shutil.rmtree(export_dir, ignore_errors=True)
        raise

    all_completed = len(missing_items) == 0
    export_status = "completed" if all_completed else "partial"
    download_url = build_export_download_url(pid, effective_export_id)
    files_meta = [{"name": arc, "size": src.stat().st_size} for src, arc in zip_entries]
    total_size = zip_path.stat().st_size

    write_export_manifest(
        export_dir,
        {
            "export_id": effective_export_id,
            "project_id": str(project.id),
            "export_type": "volumes",
            "export_version": export_version,
            "is_draft": bool(is_draft),
            "template": effective_template,
            "include_pdf": bool(include_pdf),
            "primary_file": zip_filename,
            "download_filename": zip_filename,
            "status": export_status,
            "all_completed": all_completed,
            "missing_items": missing_items,
            "warnings": warnings,
            "created_at": datetime.now().isoformat(timespec="seconds"),
        },
    )

    return {
        "project_id": str(project.id),
        "export_id": effective_export_id,
        "export_version": export_version,
        "is_draft": bool(is_draft),
        "template": effective_template,
        "include_pdf": bool(include_pdf),
        "status": export_status,
        "all_completed": all_completed,
        "zip_path": str(zip_path),
        "zip_filename": zip_filename,
        "download_url": download_url,
        "volumes": volumes_out,
        "missing_items": missing_items,
        "completed_chapters": chapter_readiness["completed_chapters"],
        "total_chapters": chapter_readiness["total_chapters"],
        "progress_ratio": chapter_readiness["progress_ratio"],
        "unready_chapters": chapter_readiness["unready_chapters"],
        "generated_chapters": f"{len(chapters)}/{len(target_chapters)}",
        "files": files_meta,
        "total_size": total_size,
        "warnings": warnings,
    }


class BidDocxExportSkill(Skill):
    name = "bid_docx_export"
    description = "把项目已生成正文的章节导出为排版后的 Word 文档(.docx)"
    category = "output"
    version = "1.2.0"
    triggers = ["导出Word", "导出word", "导出docx", "Word导出", "导出投标文件"]

    async def execute(self, ctx: SkillContext) -> SkillResult:
        import shutil
        import time as _time

        from sqlalchemy import select

        from services.format.skills.docx_format_skill import DocxFormatSkill

        project_id = str(ctx.parameters.get("project_id") or ctx.project_id or "").strip()
        raw_template = ctx.parameters.get("template")
        include_toc = bool(ctx.parameters.get("include_toc", True))
        raw_include_cover = ctx.parameters.get("include_cover")
        copy_type = str(ctx.parameters.get("copy_type") or "").strip() or None
        cover_override = ctx.parameters.get("cover") if isinstance(ctx.parameters.get("cover"), dict) else None
        is_draft = bool(ctx.parameters.get("is_draft", False))
        explicit_export_id = str(ctx.parameters.get("export_id") or "").strip() or None
        expected_export_version = str(ctx.parameters.get("expected_export_version") or "").strip() or None
        user_id = str(ctx.parameters.get("user_id") or "").strip() or None
        internal_format_check = bool(ctx.parameters.get("_internal_format_check", False))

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
        all_chapters = list(chapter_result.scalars().all())

        from services.company_vault import (
            build_dark_bid_identity_probes,
            compute_export_version,
            evaluate_chapters_export_readiness,
            find_referenced_expired_assets,
            format_dark_bid_leak_error,
            load_profile_assets,
            resolve_company_profile_for_project,
            resolve_dark_bid_identity_profiles,
            scan_dark_bid_literal_leaks,
            scan_docx_file_for_dark_bid_leaks,
        )
        from services.format.watermark import default_watermark_text

        chapter_readiness = evaluate_chapters_export_readiness(all_chapters)

        explicit_profile_id = str(ctx.parameters.get("company_profile_id") or "").strip() or None
        allow_expired_certs = bool(ctx.parameters.get("allow_expired_certs", False))

        # 无论是否暗标均解析企业档案（暗标用于敏感身份词防泄密门禁与版本摘要）
        dark_primary_profile = None
        dark_all_profiles: list[Any] = []
        company_profile = None
        company_assets: list[Any] = []
        enable_watermark = False
        watermark_text = ""

        if is_dark_bid:
            dark_primary_profile, dark_all_profiles = await resolve_dark_bid_identity_profiles(
                ctx.db,
                project,
                explicit_profile_id=explicit_profile_id,
                user_id=user_id,
            )
            version_profile = await resolve_company_profile_for_project(
                ctx.db,
                project,
                explicit_profile_id=explicit_profile_id,
            ) or dark_primary_profile
        else:
            company_profile = await resolve_company_profile_for_project(
                ctx.db,
                project,
                explicit_profile_id=explicit_profile_id,
            )
            version_profile = company_profile
            if company_profile is not None:
                company_assets = await load_profile_assets(ctx.db, company_profile.id)

        export_version = compute_export_version(
            project_id=project_id,
            template=template,
            chapters=all_chapters,
            profile=version_profile,
            project=project,
            cover=cover_override,
        )

        if expected_export_version and expected_export_version != export_version:
            return SkillResult(
                success=False,
                error="导出已拦截：当前标书内容、模板或企业档案已变更，与预检版本摘要不一致，请重新执行导出前预检。",
                data={
                    "blocked": True,
                    "code": "EXPORT_VERSION_MISMATCH",
                    "status_code": 409,
                    "export_version": export_version,
                    "expected_export_version": expected_export_version,
                },
            )

        # A3：正式导出强制校验全部章节就绪；草稿导出或内部版式预览允许导出已有正文章节
        if not is_draft and not internal_format_check:
            if not chapter_readiness["can_formal_export"]:
                err_code = "EXPORT_CHAPTERS_UNREADY" if chapter_readiness["can_draft_export"] else "EXPORT_NO_CONTENT"
                return SkillResult(
                    success=False,
                    error=chapter_readiness["blocking_reason"],
                    data={
                        "blocked": True,
                        "code": err_code,
                        "status_code": 400,
                        "block_reason": "incomplete_chapters",
                        "export_version": export_version,
                        **chapter_readiness,
                    },
                )
            ready_id_set = set(chapter_readiness["ready_chapter_ids"])
            chapters = [c for c in all_chapters if str(c.id) in ready_id_set]
        else:
            if not chapter_readiness["can_draft_export"]:
                return SkillResult(
                    success=False,
                    error=chapter_readiness["blocking_reason"],
                    data={
                        "blocked": True,
                        "code": "EXPORT_NO_CONTENT",
                        "status_code": 400,
                        "block_reason": "no_content",
                        "export_version": export_version,
                        **chapter_readiness,
                    },
                )
            chapters = [c for c in all_chapters if c.content and c.content.strip()]

        try:
            import docx  # noqa: F401
        except ImportError:
            return SkillResult(success=False, error="服务器缺少 python-docx 库，无法导出 Word")

        # A4：暗标导出前强制扫描章节与标题，命中敏感身份词立即阻断
        dark_probes: list[tuple[str, str]] = []
        if is_dark_bid and not internal_format_check:
            dark_probes = build_dark_bid_identity_probes(
                dark_primary_profile,
                extra_profiles=dark_all_profiles,
                project=project,
                cover=cover_override,
            )
            pre_leaks = scan_dark_bid_literal_leaks(
                chapters,
                dark_primary_profile,
                probes=dark_probes,
            )
            if pre_leaks:
                return SkillResult(
                    success=False,
                    error=format_dark_bid_leak_error(pre_leaks, export_version=export_version),
                    data={
                        "blocked": True,
                        "code": "DARK_BID_IDENTITY_LEAK",
                        "status_code": 400,
                        "block_reason": "dark_bid_identity_leak",
                        "export_version": export_version,
                        "leaks": pre_leaks,
                        "dark_bid_leaks": pre_leaks,
                    },
                )

        chapter_pairs = [(c.title or "", c.content or "") for c in chapters]

        if not is_dark_bid:
            # 过期证照导出硬拦截（除非用户显式勾选 allow_expired_certs 或显式草稿导出）
            if company_assets and not allow_expired_certs and not is_draft:
                expired_refs = find_referenced_expired_assets(chapter_pairs, company_assets)
                if expired_refs:
                    desc = "、".join(
                        f"{item['title']}(到期日:{item['expires_at']})"
                        for item in expired_refs[:5]
                    )
                    return SkillResult(
                        success=False,
                        error=f"导出已拦截：标书引用的证照已过期（{desc}），请先更新证照或勾选允许导出草稿",
                        data={
                            "blocked": True,
                            "code": "EXPIRED_CERTIFICATES_BLOCKED",
                            "status_code": 400,
                            "block_reason": "expired_certificates",
                            "export_version": export_version,
                            "expired_certificates": expired_refs,
                        },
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

        project_context: dict[str, str] | None = None
        if not is_dark_bid:
            project_context = await resolve_project_export_context(
                ctx.db,
                project,
                cover=cover_data,
            )

        draft_notice = (
            f"当前章节完整度 {chapter_readiness['progress_ratio']}"
            if (is_draft and not chapter_readiness["can_formal_export"])
            else ("内部审阅草稿" if is_draft else "")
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
            project_context=project_context,
            is_dark_bid=is_dark_bid,
            enable_watermark=enable_watermark,
            watermark_text=watermark_text,
            assembly_report=assembly_report,
            is_draft=is_draft,
            draft_notice=draft_notice,
        )

        effective_export_id = explicit_export_id or generate_export_id()
        export_dir = (settings.get_exports_dir() / str(project.id) / effective_export_id).resolve()
        export_dir.mkdir(parents=True, exist_ok=True)
        safe_name = re.sub(r'[\\/:*?"<>|]', "_", (project.name or "投标文件"))[:50] or "投标文件"
        draft_suffix = "_草稿" if is_draft else ""
        draft_prefix = "【草稿】" if is_draft else ""
        download_filename = f"{draft_prefix}{safe_name}{draft_suffix}.docx"
        file_path = export_dir / f"{safe_name}{draft_suffix}_{_time.strftime('%Y%m%d_%H%M%S')}.docx"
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

        # A4：暗标产物生成后直接扫描最终 .docx 文件（段落、嵌套表、页眉页脚、文档属性、底层XML），命中立即销毁并阻断
        if is_dark_bid and dark_probes and not internal_format_check:
            file_leaks = scan_docx_file_for_dark_bid_leaks(
                final_path,
                dark_probes,
                artifact_name=download_filename,
            )
            if file_leaks:
                shutil.rmtree(export_dir, ignore_errors=True)
                return SkillResult(
                    success=False,
                    error=format_dark_bid_leak_error(file_leaks, export_version=export_version),
                    data={
                        "blocked": True,
                        "code": "DARK_BID_IDENTITY_LEAK",
                        "status_code": 400,
                        "block_reason": "dark_bid_identity_leak",
                        "export_version": export_version,
                        "leaks": file_leaks,
                        "dark_bid_leaks": file_leaks,
                    },
                )

        write_export_manifest(
            export_dir,
            {
                "export_id": effective_export_id,
                "project_id": str(project.id),
                "export_type": "docx",
                "export_version": export_version,
                "is_draft": bool(is_draft),
                "template": template,
                "primary_file": final_path.name,
                "download_filename": download_filename,
                "created_at": datetime.now().isoformat(timespec="seconds"),
            },
        )

        return SkillResult(
            success=True,
            data={
                "output_path": str(final_path),
                "raw_path": str(file_path),
                "filename": download_filename,
                "export_id": effective_export_id,
                "export_version": export_version,
                "is_draft": bool(is_draft),
                "is_dark_bid": bool(is_dark_bid),
                "download_url": build_export_download_url(project_id, effective_export_id),
                "completed_chapters": chapter_readiness["completed_chapters"],
                "total_chapters": chapter_readiness["total_chapters"],
                "progress_ratio": chapter_readiness["progress_ratio"],
                "can_formal_export": chapter_readiness["can_formal_export"],
                "unready_chapters": chapter_readiness["unready_chapters"],
                "generated_chapters": f"{len(chapters)}/{len(all_chapters)}",
                "embedded_illustrations": assembly_report.get("embedded_illustrations", 0),
                "embedded_certificates": assembly_report.get("embedded_certificates", 0),
                "assembly_report": assembly_report,
                "format_warning": format_warning,
            },
            warnings=[format_warning] if format_warning else [],
        )
