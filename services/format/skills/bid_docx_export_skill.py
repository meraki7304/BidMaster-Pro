"""投标文件 Word 导出技能。

把项目已生成正文的章节组装为 Word 文档（.docx）并按模板排版。
文档结构用 Title / Heading 1..5 样式标记，包含首页大标题、自动目录域（TOC）
与各章正文（支持 Markdown 表格、行内加粗、章节配图自动嵌入及重复章标题剔除）。
"""
from __future__ import annotations

import logging
import re
from pathlib import Path

from core.settings import get_settings
from core.skill_engine.base import Skill, SkillContext, SkillResult

logger = logging.getLogger(__name__)

_RE_DUP_PREFIX = re.compile(
    r"^(?:第[一二三四五六七八九十百千万\d]+[章节篇部分]\s*|[一二三四五六七八九十]+、\s*|\d+(?:\.\d+)*[\.．、\s]+)"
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
    """去掉 LLM 偶发残留的行内 Markdown 标记（反引号/加粗星号/链接）"""
    text = re.sub(r"!\[([^\]]*)\]\([^)]+\)", r"【插图】", text)
    text = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", text)
    return text.replace("**", "").replace("`", "")


def _add_runs_with_bold(p, text: str, font_name: str, size: float):
    """把 **加粗** 片段转成真正的粗体 run，其余为常规 run"""
    for part in re.split(r"(\*\*[^*]+\*\*)", text):
        if not part:
            continue
        if part.startswith("**") and part.endswith("**") and len(part) >= 5:
            _style_run(p.add_run(part[2:-2]), font_name, size, bold=True)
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
    """在文档标题下方插入目录标题与标准 Word TOC 自动目录域（含初始章节预览条目）"""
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
    fld_begin.set(qn("w:dirty"), "true")
    instr = OxmlElement("w:instrText")
    instr.set(qn("xml:space"), "preserve")
    instr.text = ' TOC \\o "1-3" \\h \\z \\u '
    fld_sep = OxmlElement("w:fldChar")
    fld_sep.set(qn("w:fldCharType"), "separate")
    r_begin._r.extend([fld_begin, instr, fld_sep])

    # 预置章节条目：未自动刷新域的预览器也能看到清晰目录列表；Word/LibreOffice 刷新域时会自动替换为带点线页码的完整目录
    for idx, (ch_title, _) in enumerate(chapters):
        label = (ch_title or f"第{idx + 1}章").strip()
        if idx > 0:
            toc_p.add_run("\n")
        entry_run = toc_p.add_run(label)
        _style_run(entry_run, "宋体", 12, bold=False)

    r_end = toc_p.add_run()
    fld_end = OxmlElement("w:fldChar")
    fld_end.set(qn("w:fldCharType"), "end")
    r_end._r.append(fld_end)


def _embed_picture_centered(doc, img_path: Path) -> bool:
    """将章节配图居中嵌入 Word 文档（版心内自适应宽度 13.5cm）"""
    from docx.enum.text import WD_ALIGN_PARAGRAPH
    from docx.shared import Cm, Pt

    if not img_path or not img_path.exists():
        return False
    try:
        pic_para = doc.add_paragraph()
        pic_para.alignment = WD_ALIGN_PARAGRAPH.CENTER
        pic_para.paragraph_format.first_line_indent = Pt(0)
        pic_para.paragraph_format.space_before = Pt(6)
        pic_para.paragraph_format.space_after = Pt(4)
        pic_para.paragraph_format.keep_with_next = True
        run = pic_para.add_run()
        run.add_picture(str(img_path), width=Cm(13.5))
        return True
    except Exception as e:
        logger.warning(f"[导出Word] 嵌入配图失败({img_path}): {e}")
        return False


def build_bid_document(
    project_name: str,
    chapters: list[tuple[str, str]],
    chapter_images: dict[int, Path] | None = None,
    include_toc: bool = True,
):
    """把（章标题, 章正文）列表组装为 Word 文档对象。纯函数，不依赖 DB。"""
    from docx import Document
    from docx.enum.text import WD_ALIGN_PARAGRAPH
    from docx.shared import Pt, RGBColor

    doc = Document()
    _neutralize_builtin_styles(doc)
    _enable_update_fields_on_open(doc)

    # 文档大标题：项目名（用 Title 样式标记结构）
    title_para = doc.add_paragraph(style="Title")
    title_para.alignment = WD_ALIGN_PARAGRAPH.CENTER
    title_para.paragraph_format.space_before = Pt(12)
    title_para.paragraph_format.space_after = Pt(24)
    title_para.paragraph_format.keep_together = True
    title_run = title_para.add_run(project_name or "投标文件")
    _style_run(title_run, "宋体", 22, bold=True)

    if include_toc and chapters:
        _insert_toc_block(doc, chapters)

    for ch_idx, (ch_title, ch_content) in enumerate(chapters):
        # 章节标题：Heading 1 样式标记结构（导航窗格/目录可见），黑体三号加粗
        h = doc.add_paragraph(style="Heading 1")
        h.paragraph_format.space_before = Pt(16)
        h.paragraph_format.space_after = Pt(12)
        h.paragraph_format.keep_with_next = True
        h.paragraph_format.keep_together = True
        if include_toc or ch_idx > 0:
            h.paragraph_format.page_break_before = True
        display_ch_title = (ch_title or f"第{ch_idx + 1}章").strip()
        h_run = h.add_run(display_ch_title)
        _style_run(h_run, "黑体", 16, bold=True)

        raw_lines = (ch_content or "").split("\n")
        # 剔除 LLM 常在正文第一行重复输出的本章标题
        first_non_empty_checked = False
        chapter_img = (chapter_images or {}).get(ch_idx)
        img_embedded = False

        table_buf: list = []
        for raw_line in raw_lines:
            stripped = raw_line.strip()

            if not first_non_empty_checked and stripped:
                first_non_empty_checked = True
                if _is_duplicate_chapter_title(stripped, display_ch_title):
                    continue

            # Markdown 表格行：先缓存，遇到非表格行时统一落表
            if stripped.startswith("|") and stripped.endswith("|") and stripped.count("|") >= 2:
                table_buf.append([c.strip() for c in stripped.strip("|").split("|")])
                continue
            if table_buf:
                _flush_table(doc, table_buf)
                table_buf = []

            if not stripped:
                continue
            # 水平线（--- / *** 等）直接跳过
            if set(stripped) <= set("-—*_·~ "):
                continue
            # 引用块：去掉 > 前缀按正文处理
            if stripped.startswith(">"):
                stripped = stripped.lstrip("> ").strip()
                if not stripped:
                    continue

            # Markdown 标题（# ~ ######）→ Heading 样式子标题（章标题是 Heading 1，正文内标题降一级）
            if stripped.startswith("#"):
                level = len(stripped) - len(stripped.lstrip("#"))
                text = _clean_inline(stripped[level:].strip())
                if text:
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
                continue

            # [插图位置] / 【插图】类占位标记：若该章已有 AI 配图文件则直接嵌入真实图片，否则居中灰字显示占位
            if (stripped.startswith("[") and stripped.endswith("]") and "插图" in stripped) or (
                stripped.startswith("【") and stripped.endswith("】") and "插图" in stripped
            ) or (stripped.startswith("[") and stripped.endswith("]") and len(stripped) <= 40):
                if chapter_img and not img_embedded and "插图" in stripped:
                    img_embedded = _embed_picture_centered(doc, chapter_img)
                    if img_embedded:
                        continue
                p_cap = doc.add_paragraph()
                p_cap.alignment = WD_ALIGN_PARAGRAPH.CENTER
                p_cap.paragraph_format.first_line_indent = Pt(0)
                p_cap.paragraph_format.keep_with_next = True
                _style_run(p_cap.add_run(stripped), "楷体", 12, color=RGBColor(0x94, 0xA3, 0xB8))
                continue

            p = doc.add_paragraph()
            p.paragraph_format.line_spacing = Pt(28)

            # 无序列表（- / * / •）→ 项目符号段落
            m_bullet = re.match(r"^[-*•]\s+(.*)$", stripped)
            if m_bullet:
                p.paragraph_format.first_line_indent = Pt(0)
                p.paragraph_format.left_indent = Pt(24)
                _add_runs_with_bold(p, "• " + m_bullet.group(1), "仿宋", 12)
                continue

            # 普通正文段落（仿宋小四、首行缩进2字符；编号子标题由 DocxFormatSkill 统一识别赋 Heading 样式）
            p.paragraph_format.first_line_indent = Pt(24)
            _add_runs_with_bold(p, stripped, "仿宋", 12)

        if table_buf:
            _flush_table(doc, table_buf)

        # 若该章绑定了配图但正文中未写 [插图位置] 标记，在章末自动补入配图与图题注
        if chapter_img and not img_embedded:
            if _embed_picture_centered(doc, chapter_img):
                cap_p = doc.add_paragraph()
                cap_p.alignment = WD_ALIGN_PARAGRAPH.CENTER
                cap_p.paragraph_format.first_line_indent = Pt(0)
                _style_run(cap_p.add_run(f"图{ch_idx + 1}-1 {display_ch_title}示意图"), "宋体", 10.5)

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


class BidDocxExportSkill(Skill):
    name = "bid_docx_export"
    description = "把项目已生成正文的章节导出为排版后的 Word 文档(.docx)"
    category = "output"
    version = "1.1.0"
    triggers = ["导出Word", "导出word", "导出docx", "Word导出", "导出投标文件"]

    async def execute(self, ctx: SkillContext) -> SkillResult:
        import time as _time

        from sqlalchemy import select

        from services.format.skills.docx_format_skill import normalize_template_name

        project_id = str(ctx.parameters.get("project_id") or ctx.project_id or "").strip()
        template = normalize_template_name(ctx.parameters.get("template"))
        include_toc = bool(ctx.parameters.get("include_toc", True))

        if not ctx.db:
            return SkillResult(success=False, error="缺少数据库上下文，无法查询章节")
        if not project_id:
            return SkillResult(success=False, error="缺少project_id")

        from services.models import Chapter, Project

        result = await ctx.db.execute(select(Project).where(Project.id == project_id))
        project = result.scalar_one_or_none()
        if not project:
            return SkillResult(success=False, error="项目不存在")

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

        settings = get_settings()
        chapter_images: dict[int, Path] = {}
        ill_dir = settings.get_projects_dir() / project_id / "illustrations"
        if ill_dir.exists():
            for idx, ch in enumerate(chapters):
                candidate = ill_dir / f"{ch.id}.png"
                if candidate.exists():
                    chapter_images[idx] = candidate

        doc = build_bid_document(
            project.name or "投标文件",
            [(c.title or "", c.content or "") for c in chapters],
            chapter_images=chapter_images,
            include_toc=include_toc,
        )

        export_dir = settings.get_exports_dir()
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
                "embedded_illustrations": len(chapter_images),
                "format_warning": format_warning,
            },
            warnings=[format_warning] if format_warning else [],
        )
