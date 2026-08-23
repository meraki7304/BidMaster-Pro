"""投标文件 Word 导出技能。

把项目已生成正文的章节组装为 Word 文档（.docx）并按模板排版。
文档结构用 Title / Heading 1 样式标记，DocxFormatSkill 据此识别
文档大标题与章标题（纯文字无编号，正则无法识别），见 docx_format_skill。
"""
from __future__ import annotations

import logging
import re

from core.skill_engine.base import Skill, SkillContext, SkillResult

logger = logging.getLogger(__name__)


def _style_run(run, name: str, size: float, bold: bool = False, color=None):
    from docx.shared import Pt
    from docx.oxml.ns import qn

    run.font.name = name
    run.font.size = Pt(size)
    run.font.bold = bold
    if color is not None:
        run.font.color.rgb = color
    rPr = run._element.get_or_add_rPr()
    rFonts = rPr.get_or_add_rFonts()
    rFonts.set(qn("w:eastAsia"), name)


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


def build_bid_document(project_name: str, chapters: list[tuple[str, str]]):
    """把（章标题, 章正文）列表组装为 Word 文档对象。纯函数，不依赖 DB。"""
    from docx import Document
    from docx.shared import Pt, RGBColor
    from docx.enum.text import WD_ALIGN_PARAGRAPH

    doc = Document()

    # 文档大标题：项目名（用 Title 样式标记结构，排版阶段据此识别，不被当成正文重排）
    title_para = doc.add_paragraph(style="Title")
    title_para.alignment = WD_ALIGN_PARAGRAPH.CENTER
    title_para.paragraph_format.space_after = Pt(24)
    title_run = title_para.add_run(project_name or "投标文件")
    _style_run(title_run, "黑体", 22, bold=True)
    title_run.font.color.rgb = RGBColor(0, 0, 0)  # Title 样式默认主题色，显式改黑

    for ch_idx, (ch_title, ch_content) in enumerate(chapters):
        # 章节标题：Heading 1 样式标记结构（导航窗格/大纲可见），黑体三号加粗
        h = doc.add_paragraph(style="Heading 1")
        h.paragraph_format.space_before = Pt(18)
        h.paragraph_format.space_after = Pt(12)
        # 第一章跟在文档标题后，其余各章另起一页（标书惯例）
        if ch_idx > 0:
            h.paragraph_format.page_break_before = True
        h_run = h.add_run(ch_title or f"第{ch_idx + 1}章")
        _style_run(h_run, "黑体", 16, bold=True)
        h_run.font.color.rgb = RGBColor(0, 0, 0)  # Heading 1 默认蓝色主题，显式改黑

        # 正文：解析 LLM 常见的 Markdown 语法，转为对应的 Word 格式
        table_buf: list = []
        for raw_line in (ch_content or "").split("\n"):
            stripped = raw_line.strip()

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

            p = doc.add_paragraph()
            p.paragraph_format.line_spacing = 1.5

            # Markdown 标题（# ~ ######）→ 黑体子标题
            if stripped.startswith("#"):
                level = len(stripped) - len(stripped.lstrip("#"))
                text = _clean_inline(stripped[level:].strip())
                p.paragraph_format.first_line_indent = Pt(0)
                p.paragraph_format.space_before = Pt(10)
                p.paragraph_format.space_after = Pt(6)
                size = 14 if level <= 2 else (13 if level == 3 else 12)
                _style_run(p.add_run(text), "黑体", size, bold=True)
                continue

            # 无序列表（- / * / •）→ 项目符号段落
            m_bullet = re.match(r"^[-*•]\s+(.*)$", stripped)
            if m_bullet:
                p.paragraph_format.first_line_indent = Pt(0)
                p.paragraph_format.left_indent = Pt(36)
                _add_runs_with_bold(p, "• " + m_bullet.group(1), "仿宋", 12)
                continue

            # [插图位置] 类占位标记：居中灰字显示，便于后期替换
            if stripped.startswith("[") and stripped.endswith("]"):
                p.alignment = WD_ALIGN_PARAGRAPH.CENTER
                p.paragraph_format.first_line_indent = Pt(0)
                _style_run(p.add_run(stripped), "楷体", 12, color=RGBColor(0x94, 0xA3, 0xB8))
                continue

            # 普通正文段落（仿宋小四、首行缩进2字符）
            p.paragraph_format.first_line_indent = Pt(24)
            _add_runs_with_bold(p, stripped, "仿宋", 12)

        if table_buf:
            _flush_table(doc, table_buf)

    return doc


def _flush_table(doc, rows: list):
    """把连续的 Markdown 表格行渲染成真正的 Word 表格"""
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
        for ci in range(cols):
            cell = table.cell(ri, ci)
            cell.text = ""
            cp = cell.paragraphs[0]
            txt = _clean_inline(row[ci]) if ci < len(row) else ""
            run = cp.add_run(txt)
            _style_run(run, "仿宋", 10.5, bold=(ri == 0))
    doc.add_paragraph()  # 表格后留空


class BidDocxExportSkill(Skill):
    name = "bid_docx_export"
    description = "把项目已生成正文的章节导出为排版后的 Word 文档(.docx)"
    category = "output"
    version = "1.0.0"
    triggers = ["导出Word", "导出word", "导出docx", "Word导出", "导出投标文件"]

    async def execute(self, ctx: SkillContext) -> SkillResult:
        import time as _time
        from pathlib import Path

        from sqlalchemy import select

        project_id = str(ctx.parameters.get("project_id") or ctx.project_id or "").strip()
        template = str(ctx.parameters.get("template", "default") or "default")

        if not ctx.db:
            return SkillResult(success=False, error="缺少数据库上下文，无法查询章节")
        if not project_id:
            return SkillResult(success=False, error="缺少project_id")

        from services.models import Project, Chapter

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

        doc = build_bid_document(
            project.name or "投标文件",
            [(c.title or "", c.content or "") for c in chapters],
        )

        export_dir = Path("./exports")
        export_dir.mkdir(parents=True, exist_ok=True)
        safe_name = re.sub(r'[\\/:*?"<>|]', "_", (project.name or "投标文件"))[:50]
        file_path = export_dir / f"{safe_name}_{_time.strftime('%Y%m%d_%H%M%S')}.docx"
        doc.save(str(file_path))

        # 按所选模板直接排版（DocxFormatSkill 不自动加载模板 YAML，这里读出配置后显式传入）
        final_path: Path = file_path
        format_warning = None
        if template and template != "none":
            try:
                template_path = Path("./templates") / f"{template}.yaml"
                custom_config = {}
                if template_path.exists():
                    import yaml

                    custom_config = yaml.safe_load(template_path.read_text(encoding="utf-8")) or {}

                from services.format.skills.docx_format_skill import (
                    DocxFormatSkill,
                    DEFAULT_FORMAT_CONFIG,
                )

                # heading_level_shift=1：正文中"一、（一）1."等编号标题整体降一级，
                # 位于无编号的章标题（Heading 1）之下，避免与章标题同级
                fmt_ctx = SkillContext(
                    project_id=project_id,
                    db=ctx.db,
                    llm=ctx.llm,
                    parameters={
                        "file_path": str(file_path),
                        "template": template,
                        "mode": "format",
                        "config": {
                            **DEFAULT_FORMAT_CONFIG,
                            **custom_config,
                            "heading_level_shift": 1,
                        },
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
                "format_warning": format_warning,
            },
            warnings=[format_warning] if format_warning else [],
        )
