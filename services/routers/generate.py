from __future__ import annotations

import json
import logging
import time

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import StreamingResponse
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select

from services.database import get_db
from services.models import Project, Document, Analysis, Outline, Chapter, ProjectStatus
from services.llm_factory import get_llm_gateway
from core.skill_engine.base import SkillContext
from core.task_manager import TaskManager

logger = logging.getLogger(__name__)
router = APIRouter()


# ─────────────────────────────────────────────
# 异步任务端点
# ─────────────────────────────────────────────

@router.get("/task/{task_id}")
async def get_task_status(task_id: str):
    """查询异步任务状态"""
    tm = TaskManager.instance()
    task = tm.get_task(task_id)
    if not task:
        raise HTTPException(status_code=404, detail="任务不存在")
    return task.to_dict()


# ─────────────────────────────────────────────
# 大纲生成（异步任务模式）
# ─────────────────────────────────────────────

async def _sync_chapters_from_outline(db: AsyncSession, project_id: str, outline, outline_data: dict):
    """把大纲的一级章节落库到 chapters 表，作为正文生成的目标。

    - 按标题匹配已有章节：命中则保留（已生成的正文不丢失），只更新排序和关联；
    - 新章节新建记录；
    - 不在新大纲中的旧章节删除（结构已重排）。
    """
    result = await db.execute(select(Chapter).where(Chapter.project_id == project_id))
    existing = {ch.title.strip(): ch for ch in result.scalars().all()}

    seen_titles: set[str] = set()
    for i, node in enumerate(outline_data.get("chapters", []) or []):
        if not isinstance(node, dict):
            continue
        title = (node.get("title") or f"章节 {i + 1}").strip()
        seen_titles.add(title)
        ch = existing.get(title)
        if ch:
            ch.sort_order = i
            ch.outline_id = outline.id
        else:
            db.add(Chapter(
                project_id=project_id,
                outline_id=outline.id,
                title=title,
                sort_order=i,
                status="pending",
            ))

    for title, ch in existing.items():
        if title not in seen_titles:
            await db.delete(ch)

    await db.flush()


async def _do_generate_outline(project_id: str, mode: str):
    """大纲生成的实际执行逻辑（在后台任务中运行）"""
    from services.database import async_session

    session_factory = async_session()
    async with session_factory() as db:
        try:
            t0 = time.monotonic()
            logger.info(f"[大纲生成] 开始 project_id={project_id}, mode={mode}")

            result = await db.execute(select(Project).where(Project.id == project_id))
            project = result.scalar_one_or_none()
            if not project:
                return {"success": False, "error": "项目不存在"}

            doc_result = await db.execute(
                select(Document).where(Document.id == project.tender_doc_id)
            )
            doc = doc_result.scalar_one_or_none()
            if not doc or not doc.parsed_content:
                return {"success": False, "error": "请先解析招标文件"}

            logger.info(f"[大纲生成] DB查询完成 耗时={time.monotonic()-t0:.2f}s, "
                        f"文档长度={len(doc.parsed_content)}字符")

            analysis_result = await db.execute(
                select(Analysis).where(Analysis.project_id == project.id)
            )
            analysis = analysis_result.scalar_one_or_none()

            scoring_matrix = {}
            if analysis and analysis.scoring_matrix:
                scoring_matrix = analysis.scoring_matrix
            elif analysis and analysis.dimensions:
                from services.interpret.skills.scoring_matrix_skill import build_matrix_from_dimensions

                scoring_matrix = build_matrix_from_dimensions(analysis.dimensions)

            from services.generate.skills.outline_gen_skill import OutlineGenSkill

            gateway = get_llm_gateway()
            skill = OutlineGenSkill()
            ctx = SkillContext(
                project_id=project_id,
                db=db,
                llm=gateway,
                parameters={
                    "mode": mode,
                    "document_text": doc.parsed_content,
                    "scoring_matrix": scoring_matrix,
                },
            )

            logger.info(f"[大纲生成] 调用Skill, model={gateway.default_model}")
            skill_result = await skill.safe_execute(ctx)

            logger.info(f"[大纲生成] Skill完成, 耗时={time.monotonic()-t0:.1f}s, "
                        f"success={skill_result.success}")

            if skill_result.success:
                outline_data = skill_result.data.get("outline", {})
                score_mapping = outline_data.get("score_mapping", {}) if isinstance(outline_data, dict) else {}
                chapters = outline_data.get("chapters", []) if isinstance(outline_data, dict) else []

                if not chapters:
                    return {"success": False, "error": "大纲生成结果为空，请重试"}

                existing = await db.execute(
                    select(Outline).where(Outline.project_id == project.id)
                )
                outline = existing.scalar_one_or_none()
                if outline:
                    outline.mode = mode
                    outline.tree = outline_data
                    outline.score_mapping = score_mapping
                else:
                    outline = Outline(
                        project_id=project.id,
                        mode=mode,
                        tree=outline_data,
                        score_mapping=score_mapping,
                    )
                    db.add(outline)

                await db.flush()  # 确保 outline.id 已生成，供章节外键使用

                # 同步一级章节到 chapters 表，正文生成直接按章节进行，无需手输ID
                await _sync_chapters_from_outline(db, project.id, outline, outline_data)

                project.status = ProjectStatus.OUTLINING.value
                await db.commit()

            return {
                "success": skill_result.success,
                "data": skill_result.data,
                "error": skill_result.error,
                "warnings": skill_result.warnings,
            }
        except Exception as e:
            logger.error(f"[大纲生成] 异常: {e}")
            return {"success": False, "error": str(e)}


@router.get("/{project_id}/outline")
async def get_outline(
    project_id: str,
    db: AsyncSession = Depends(get_db),
):
    """获取已保存的大纲（大纲生成后持久化在 outlines 表，切页/重开不丢）。"""
    result = await db.execute(select(Project).where(Project.id == project_id))
    if not result.scalar_one_or_none():
        raise HTTPException(status_code=404, detail="项目不存在")

    outline_result = await db.execute(
        select(Outline).where(Outline.project_id == project_id)
    )
    outline = outline_result.scalar_one_or_none()
    if not outline or not outline.tree:
        return {"success": True, "has_outline": False, "outline": None, "mode": None}

    return {
        "success": True,
        "has_outline": True,
        "outline": outline.tree,
        "mode": outline.mode,
        "score_mapping": outline.score_mapping,
        "reviewed": outline.reviewed,
        "updated_at": outline.updated_at.isoformat() if outline.updated_at else None,
    }


@router.post("/{project_id}/outline")
async def generate_outline(
    project_id: str,
    mode: str = "aligned",
    db: AsyncSession = Depends(get_db),
):
    """大纲生成（异步任务模式）。

    立即返回 task_id，前端通过 GET /generate/task/{task_id} 轮询结果。
    兼容模式：如果请求带 ?sync=1 则走同步模式（调试用）。
    """
    # 快速校验
    result = await db.execute(select(Project).where(Project.id == project_id))
    if not result.scalar_one_or_none():
        raise HTTPException(status_code=404, detail="项目不存在")

    # 提交异步任务
    tm = TaskManager.instance()
    task = await tm.submit("outline_gen", _do_generate_outline, project_id, mode)

    return {
        "task_id": task.task_id,
        "status": "pending",
        "message": "大纲生成任务已提交，请通过 GET /generate/task/{task_id} 查询进度",
    }


@router.post("/{project_id}/structure/{structure_type}")
async def generate_structure(
    project_id: str,
    structure_type: str,
    db: AsyncSession = Depends(get_db),
):
    result = await db.execute(select(Project).where(Project.id == project_id))
    project = result.scalar_one_or_none()
    if not project:
        raise HTTPException(status_code=404, detail="项目不存在")

    doc_result = await db.execute(
        select(Document).where(Document.id == project.tender_doc_id)
    )
    doc = doc_result.scalar_one_or_none()
    tender_text = doc.parsed_content[:4000] if doc and doc.parsed_content else ""

    from services.generate.skills.structure_template_skill import StructureTemplateSkill

    gateway = get_llm_gateway()
    skill = StructureTemplateSkill()
    ctx = SkillContext(
        project_id=project_id,
        db=db,
        llm=gateway,
        parameters={
            "structure_type": structure_type,
            "tender_text": tender_text,
        },
    )
    skill_result = await skill.safe_execute(ctx)

    return {
        "success": skill_result.success,
        "data": skill_result.data,
        "error": skill_result.error,
    }


@router.get("/{project_id}/score-coverage")
async def get_score_coverage(
    project_id: str,
    db: AsyncSession = Depends(get_db),
):
    result = await db.execute(select(Project).where(Project.id == project_id))
    project = result.scalar_one_or_none()
    if not project:
        raise HTTPException(status_code=404, detail="项目不存在")

    analysis_result = await db.execute(
        select(Analysis).where(Analysis.project_id == project.id)
    )
    analysis = analysis_result.scalar_one_or_none()

    scoring_matrix = analysis.scoring_matrix if analysis else None
    if not scoring_matrix and analysis and analysis.dimensions:
        # 兜底：解读只产出 dimensions 时，从 scoring 维度推导评分矩阵并回写，
        # 避免用户必须手动触发评分矩阵生成才能计算覆盖率。
        from services.interpret.skills.scoring_matrix_skill import build_matrix_from_dimensions

        scoring_matrix = build_matrix_from_dimensions(analysis.dimensions)
        if scoring_matrix:
            analysis.scoring_matrix = scoring_matrix
            await db.flush()

    if not scoring_matrix:
        raise HTTPException(
            status_code=400,
            detail="暂无评分矩阵数据：请先在「招标解读」页完成解读（需提取到评分细则），或确认招标文件包含评分办法",
        )

    outline_result = await db.execute(
        select(Outline).where(Outline.project_id == project.id)
    )
    outline = outline_result.scalar_one_or_none()
    outline_sections = []
    if outline and outline.tree:
        outline_sections = outline.tree if isinstance(outline.tree, list) else []

    from services.generate.skills.structure_template_skill import ScoreCoverageSkill

    gateway = get_llm_gateway()
    skill = ScoreCoverageSkill()
    ctx = SkillContext(
        project_id=project_id,
        db=db,
        llm=gateway,
        parameters={
            "scoring_matrix": scoring_matrix,
            "outline_sections": outline_sections,
        },
    )
    skill_result = await skill.safe_execute(ctx)

    return {
        "success": skill_result.success,
        "data": skill_result.data,
        "error": skill_result.error,
    }


@router.get("/{project_id}/chapters")
async def list_chapters(
    project_id: str,
    db: AsyncSession = Depends(get_db),
):
    """列出项目章节（大纲生成后自动落库），供前端下拉选择，无需手输章节ID。"""
    result = await db.execute(select(Project).where(Project.id == project_id))
    if not result.scalar_one_or_none():
        raise HTTPException(status_code=404, detail="项目不存在")

    chapter_result = await db.execute(
        select(Chapter)
        .where(Chapter.project_id == project_id)
        .order_by(Chapter.sort_order)
    )
    chapters = chapter_result.scalars().all()

    # 兼容历史项目：章节表为空但已存在大纲时，自动从大纲补建章节（无需重新生成大纲）
    if not chapters:
        outline_result = await db.execute(
            select(Outline).where(Outline.project_id == project_id)
        )
        outline = outline_result.scalar_one_or_none()
        if outline and isinstance(outline.tree, dict) and outline.tree.get("chapters"):
            await _sync_chapters_from_outline(db, project_id, outline, outline.tree)
            await db.commit()
            chapter_result = await db.execute(
                select(Chapter)
                .where(Chapter.project_id == project_id)
                .order_by(Chapter.sort_order)
            )
            chapters = chapter_result.scalars().all()

    return {
        "success": True,
        "chapters": [
            {
                "id": ch.id,
                "title": ch.title,
                "status": ch.status,
                "mode": ch.mode,
                "word_count": ch.word_count,
                "sort_order": ch.sort_order,
            }
            for ch in chapters
        ],
    }


@router.post("/{project_id}/content/{chapter_id}")
async def generate_chapter(
    project_id: str,
    chapter_id: str,
    mode: str = "A",
    db: AsyncSession = Depends(get_db),
):
    result = await db.execute(select(Project).where(Project.id == project_id))
    project = result.scalar_one_or_none()
    if not project:
        raise HTTPException(status_code=404, detail="项目不存在")

    chapter_result = await db.execute(
        select(Chapter).where(Chapter.id == chapter_id)
    )
    chapter = chapter_result.scalar_one_or_none()
    if not chapter:
        raise HTTPException(status_code=404, detail="章节不存在")

    doc_result = await db.execute(
        select(Document).where(Document.id == project.tender_doc_id)
    )
    doc = doc_result.scalar_one_or_none()
    tender_context = doc.parsed_content[:4000] if doc and doc.parsed_content else ""

    outline_result = await db.execute(
        select(Outline).where(Outline.project_id == project.id)
    )
    outline = outline_result.scalar_one_or_none()

    from services.generate.skills.content_gen_skill import ContentGenSkill

    gateway = get_llm_gateway()
    skill = ContentGenSkill()
    ctx = SkillContext(
        project_id=project_id,
        db=db,
        llm=gateway,
        parameters={
            "mode": mode,
            "chapter_title": chapter.title,
            "chapter_outline": json.dumps(outline.tree, ensure_ascii=False) if outline and outline.tree else "",
            "tender_context": tender_context,
            "word_count": 3000,
        },
    )
    skill_result = await skill.safe_execute(ctx)

    if skill_result.success and skill_result.data:
        chapter.content = skill_result.data.get("content", "")
        chapter.mode = mode
        chapter.status = "generated"
        chapter.word_count = skill_result.data.get("word_count", len(chapter.content))
        project.status = ProjectStatus.GENERATING
        await db.flush()

    return {
        "success": skill_result.success,
        "data": skill_result.data,
        "error": skill_result.error,
        "warnings": skill_result.warnings,
    }


@router.get("/{project_id}/content/stream/{chapter_id}")
async def stream_generate_chapter(
    project_id: str,
    chapter_id: str,
    mode: str = "A",
    db: AsyncSession = Depends(get_db),
):
    """流式生成章节正文（SSE）。前端用 EventSource 接收，只能是 GET 方法。"""
    result = await db.execute(select(Project).where(Project.id == project_id))
    project = result.scalar_one_or_none()
    if not project:
        raise HTTPException(status_code=404, detail="项目不存在")

    chapter_result = await db.execute(
        select(Chapter).where(Chapter.id == chapter_id)
    )
    chapter = chapter_result.scalar_one_or_none()
    if not chapter:
        raise HTTPException(status_code=404, detail="章节不存在")

    doc_result = await db.execute(
        select(Document).where(Document.id == project.tender_doc_id)
    )
    doc = doc_result.scalar_one_or_none()
    tender_context = doc.parsed_content[:4000] if doc and doc.parsed_content else ""

    outline_result = await db.execute(
        select(Outline).where(Outline.project_id == project.id)
    )
    outline = outline_result.scalar_one_or_none()

    # 提取该章节在大纲中的子树（标题+说明+子节），让生成内容贴合大纲而非泛泛而谈
    chapter_outline_text = ""
    if outline and isinstance(outline.tree, dict):
        for node in outline.tree.get("chapters", []) or []:
            if isinstance(node, dict) and (node.get("title") or "").strip() == chapter.title.strip():
                chapter_outline_text = json.dumps(node, ensure_ascii=False)
                break
    if not chapter_outline_text and outline and outline.tree:
        chapter_outline_text = json.dumps(outline.tree.get("chapters", []), ensure_ascii=False)

    gateway = get_llm_gateway()

    messages = [
        {
            "role": "system",
            "content": f'你是标书撰写专家。请撰写"{chapter.title}"章节。'
                       f"内容必须针对本项目，严格响应招标文件的技术要求和评分标准，"
                       f"不得使用通用模板套话，字数约3000字。"
                       f"排版要求：输出纯文本，层级用中文序号（一、（一）、1.、（1））表达；"
                       f"禁止使用任何 Markdown 标记（不得出现 #、**、- 列表符、| 表格线）。",
        },
        {
            "role": "user",
            "content": f"本章节大纲：\n{chapter_outline_text}\n\n招标要求上下文：\n{tender_context[:3000]}",
        },
    ]

    async def event_generator():
        collected_content = []
        try:
            async for chunk in gateway.stream_chat(messages=messages, temperature=0.5):
                collected_content.append(chunk)
                yield f"data: {json.dumps({'content': chunk}, ensure_ascii=False)}\n\n"

            full_content = "".join(collected_content)
            chapter.content = full_content
            chapter.mode = mode
            chapter.status = "generated"
            chapter.word_count = len(full_content)
            project.status = ProjectStatus.GENERATING
            await db.commit()

            yield f"data: {json.dumps({'done': True, 'word_count': len(full_content)}, ensure_ascii=False)}\n\n"
        except Exception as e:
            yield f"data: {json.dumps({'error': str(e)}, ensure_ascii=False)}\n\n"

    return StreamingResponse(event_generator(), media_type="text/event-stream")


@router.get("/{project_id}/export/docx")
async def export_bid_docx(
    project_id: str,
    template: str = Query("default", description="排版模板：default/government/engineering/自定义模板名/none(不排版)"),
    db: AsyncSession = Depends(get_db),
):
    """把已生成正文的章节组装为 Word 文档（.docx）供下载。"""
    from pathlib import Path
    import re

    result = await db.execute(select(Project).where(Project.id == project_id))
    project = result.scalar_one_or_none()
    if not project:
        raise HTTPException(status_code=404, detail="项目不存在")

    chapter_result = await db.execute(
        select(Chapter)
        .where(Chapter.project_id == project_id)
        .order_by(Chapter.sort_order)
    )
    all_chapters = chapter_result.scalars().all()
    chapters = [c for c in all_chapters if c.content and c.content.strip()]
    if not chapters:
        raise HTTPException(status_code=400, detail="没有已生成正文的章节，请先生成正文再导出")

    try:
        from docx import Document
        from docx.shared import Pt, RGBColor
        from docx.enum.text import WD_ALIGN_PARAGRAPH
        from docx.oxml.ns import qn
    except ImportError:
        raise HTTPException(status_code=500, detail="服务器缺少 python-docx 库，无法导出 Word")

    doc = Document()

    def _style_run(run, name: str, size: float, bold: bool = False, color: "RGBColor | None" = None):
        run.font.name = name
        run.font.size = Pt(size)
        run.font.bold = bold
        if color is not None:
            run.font.color.rgb = color
        rPr = run._element.get_or_add_rPr()
        rFonts = rPr.get_or_add_rFonts()
        rFonts.set(qn("w:eastAsia"), name)

    # 文档大标题：项目名
    title_para = doc.add_paragraph()
    title_para.alignment = WD_ALIGN_PARAGRAPH.CENTER
    title_para.paragraph_format.space_after = Pt(24)
    _style_run(title_para.add_run(project.name or "投标文件"), "黑体", 22, bold=True)

    def _clean_inline(text: str) -> str:
        """去掉行内代码反引号等残留标记"""
        return text.replace("`", "")

    def _add_runs_with_bold(p, text: str, font_name: str, size: float):
        """把 **加粗** 片段转成真正的粗体 run，其余为常规 run"""
        for part in re.split(r"(\*\*[^*]+\*\*)", text):
            if not part:
                continue
            if part.startswith("**") and part.endswith("**") and len(part) >= 5:
                _style_run(p.add_run(part[2:-2]), font_name, size, bold=True)
            else:
                _style_run(p.add_run(_clean_inline(part)), font_name, size)

    def _flush_table(rows: list):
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

    for ch in chapters:
        # 章节标题（黑体三号加粗）
        h = doc.add_paragraph()
        h.paragraph_format.space_before = Pt(18)
        h.paragraph_format.space_after = Pt(12)
        _style_run(h.add_run(ch.title), "黑体", 16, bold=True)

        # 正文：解析 LLM 常见的 Markdown 语法，转为对应的 Word 格式
        table_buf: list = []
        for raw_line in ch.content.split("\n"):
            stripped = raw_line.strip()

            # Markdown 表格行：先缓存，遇到非表格行时统一落表
            if stripped.startswith("|") and stripped.endswith("|") and stripped.count("|") >= 2:
                table_buf.append([c.strip() for c in stripped.strip("|").split("|")])
                continue
            if table_buf:
                _flush_table(table_buf)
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
            _flush_table(table_buf)

    export_dir = Path("./exports")
    export_dir.mkdir(parents=True, exist_ok=True)
    import time as _time
    safe_name = re.sub(r'[\\/:*?"<>|]', "_", (project.name or "投标文件"))[:50]
    file_path = export_dir / f"{safe_name}_{_time.strftime('%Y%m%d_%H%M%S')}.docx"
    doc.save(str(file_path))

    # 按所选模板直接排版（DocxFormatSkill 不自动加载模板 YAML，这里读出配置后显式传入）
    final_path: Path = file_path
    format_warning = None
    if template and template != "none":
        try:
            from pathlib import Path as _P
            template_path = _P("./templates") / f"{template}.yaml"
            custom_config = {}
            if template_path.exists():
                import yaml
                custom_config = yaml.safe_load(template_path.read_text(encoding="utf-8")) or {}

            from services.format.skills.docx_format_skill import DocxFormatSkill, DEFAULT_FORMAT_CONFIG

            skill = DocxFormatSkill()
            ctx = SkillContext(
                project_id=project_id,
                db=db,
                llm=get_llm_gateway(),
                parameters={
                    "file_path": str(file_path),
                    "template": template,
                    "mode": "format",
                    "config": {**DEFAULT_FORMAT_CONFIG, **custom_config},
                },
            )
            fmt_result = await skill.safe_execute(ctx)
            out_path = (fmt_result.data or {}).get("output_path", "") if fmt_result.success else ""
            if out_path and Path(out_path).exists():
                final_path = Path(out_path)
            else:
                format_warning = (fmt_result.error or "排版未产出文件") + "，已回退为原始导出"
        except Exception as e:
            logger.warning(f"[导出Word] 模板排版失败 template={template}: {e}")
            format_warning = f"排版失败：{e}，已回退为原始导出"

    from urllib.parse import quote

    headers = {"X-Generated-Chapters": f"{len(chapters)}/{len(all_chapters)}"}
    if format_warning:
        headers["X-Format-Warning"] = quote(format_warning)

    from fastapi.responses import FileResponse

    return FileResponse(
        str(final_path),
        media_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        filename=final_path.name,
        headers=headers,
    )


@router.post("/{project_id}/mandatory-extract")
async def extract_mandatory_requirements(
    project_id: str,
    db: AsyncSession = Depends(get_db),
):
    result = await db.execute(select(Project).where(Project.id == project_id))
    project = result.scalar_one_or_none()
    if not project:
        raise HTTPException(status_code=404, detail="项目不存在")

    doc_result = await db.execute(
        select(Document).where(Document.id == project.tender_doc_id)
    )
    doc = doc_result.scalar_one_or_none()
    if not doc or not doc.parsed_content:
        raise HTTPException(status_code=400, detail="请先解析招标文件")

    from services.generate.skills.mandatory_req_extract_skill import MandatoryReqExtractSkill

    gateway = get_llm_gateway()
    skill = MandatoryReqExtractSkill()
    ctx = SkillContext(
        project_id=project_id,
        db=db,
        llm=gateway,
        parameters={"document_text": doc.parsed_content},
    )
    skill_result = await skill.safe_execute(ctx)

    return {
        "success": skill_result.success,
        "data": skill_result.data,
        "error": skill_result.error,
        "warnings": skill_result.warnings,
    }
