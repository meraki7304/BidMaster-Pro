from __future__ import annotations

import json
import logging
import time

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import StreamingResponse
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select

from services.database import get_db
from services.middleware.rbac_middleware import get_current_user
from services.models import Project, Document, Analysis, Outline, Chapter, ProjectStatus
from services.llm_factory import get_llm_gateway
from core.skill_engine.base import SkillContext
from core.task_manager import TaskManager

logger = logging.getLogger(__name__)
router = APIRouter(dependencies=[Depends(get_current_user)])

# project_id -> task_id，防止同项目大纲任务并发双跑（与 interpret._PROJECT_TASKS 同思路）
_OUTLINE_TASKS: dict[str, str] = {}


def _running_outline_task(project_id: str):
    tid = _OUTLINE_TASKS.get(project_id)
    if not tid:
        return None
    from core.task_manager import TaskStatus

    task = TaskManager.instance().get_task(tid)
    if task and task.status in (TaskStatus.PENDING, TaskStatus.RUNNING):
        return task
    return None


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

            from services.routers.interpret import get_project_tender_text

            tender_text = await get_project_tender_text(db, project)
            if not tender_text:
                return {"success": False, "error": "请先解析招标文件"}

            logger.info(f"[大纲生成] DB查询完成 耗时={time.monotonic()-t0:.2f}s, "
                        f"文档长度={len(tender_text)}字符")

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
                    "document_text": tender_text,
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
                    # 重新生成大纲后，之前的人工确认失效，需重新审核
                    outline.reviewed = False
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


def _nodes_to_outline_tree(nodes: list) -> dict:
    """把前端大纲编辑器的节点树转成 outline.tree 存储格式（{chapters: [...]}）。"""
    def convert(n) -> dict:
        if not isinstance(n, dict):
            return {"title": str(n)}
        d = {
            "title": (n.get("title") or "").strip() or "未命名章节",
            "level": n.get("level", 1),
        }
        if n.get("score_mapping"):
            d["score_mapping"] = n["score_mapping"]
        if n.get("page_target"):
            d["page_target"] = n["page_target"]
        children = [convert(c) for c in (n.get("children") or [])]
        if children:
            d["children"] = children
        return d

    return {"chapters": [convert(n) for n in nodes if n]}


@router.put("/{project_id}/outline")
async def save_outline(
    project_id: str,
    body: dict,
    db: AsyncSession = Depends(get_db),
):
    """保存用户在大纲编辑器中的修改（重命名/增删/排序/属性），并同步 chapters 表。

    这是"大纲编辑可落库"的关键端点：此前编辑只改前端 state，
    用户手动添加的章节无法生成正文、也不会出现在导出文档中。
    """
    result = await db.execute(select(Project).where(Project.id == project_id))
    project = result.scalar_one_or_none()
    if not project:
        raise HTTPException(status_code=404, detail="项目不存在")

    nodes = body.get("nodes")
    if not isinstance(nodes, list) or not nodes:
        raise HTTPException(status_code=400, detail="大纲内容为空")

    outline_result = await db.execute(
        select(Outline).where(Outline.project_id == project_id)
    )
    outline = outline_result.scalar_one_or_none()
    if not outline:
        raise HTTPException(status_code=404, detail="请先生成大纲")

    outline.tree = _nodes_to_outline_tree(nodes)
    outline.reviewed = False  # 内容已变更，需重新确认闸门
    await db.flush()

    await _sync_chapters_from_outline(db, project_id, outline, outline.tree)
    await db.commit()

    return {"success": True, "chapters_synced": len(outline.tree.get("chapters", []))}


@router.post("/{project_id}/outline")
async def generate_outline(
    project_id: str,
    mode: str = "aligned",
    db: AsyncSession = Depends(get_db),
):
    """大纲生成（异步任务模式）。立即返回 task_id，轮询 GET /generate/task/{task_id}。"""
    result = await db.execute(select(Project).where(Project.id == project_id))
    if not result.scalar_one_or_none():
        raise HTTPException(status_code=404, detail="项目不存在")

    # 同项目已有大纲任务在跑则直接返回该任务，避免并发双跑竞争写 outlines/chapters
    running = _running_outline_task(project_id)
    if running:
        return {
            "task_id": running.task_id,
            "status": running.status.value,
            "already_running": True,
        }

    tm = TaskManager.instance()
    task = await tm.submit("outline_gen", _do_generate_outline, project_id, mode)
    _OUTLINE_TASKS[project_id] = task.task_id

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

    from services.routers.interpret import get_project_tender_text

    tender_text = (await get_project_tender_text(db, project))[:4000]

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

    from services.routers.interpret import get_project_tender_text

    tender_context = (await get_project_tender_text(db, project))[:4000]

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
        project.status = ProjectStatus.GENERATING.value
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

    from services.routers.interpret import get_project_tender_text

    tender_context = (await get_project_tender_text(db, project))[:4000]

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
            project.status = ProjectStatus.GENERATING.value
            await db.commit()

            yield f"data: {json.dumps({'done': True, 'word_count': len(full_content)}, ensure_ascii=False)}\n\n"
        except Exception as e:
            # 断线/异常时保留半途内容（长度够才有保留价值），避免整章丢失
            partial = "".join(collected_content)
            try:
                if len(partial) > 200:
                    chapter.content = partial
                    chapter.mode = mode
                    chapter.status = "partial"
                    chapter.word_count = len(partial)
                    await db.commit()
                    yield f"data: {json.dumps({'error': str(e), 'partial_saved': True, 'word_count': len(partial)}, ensure_ascii=False)}\n\n"
                else:
                    yield f"data: {json.dumps({'error': str(e)}, ensure_ascii=False)}\n\n"
            except Exception:
                yield f"data: {json.dumps({'error': str(e)}, ensure_ascii=False)}\n\n"

    return StreamingResponse(event_generator(), media_type="text/event-stream")


@router.get("/{project_id}/export/docx")
async def export_bid_docx(
    project_id: str,
    template: str = Query("default", description="排版模板：default/government/engineering/自定义模板名/none(不排版)"),
    db: AsyncSession = Depends(get_db),
):
    """把已生成正文的章节组装为 Word 文档（.docx）供下载。

    组装/排版逻辑统一在 BidDocxExportSkill（导出智能体的 docx_export 工具同源），
    这里只是 HTTP 薄封装。
    """
    from urllib.parse import quote

    from fastapi.responses import FileResponse

    from services.format.skills.bid_docx_export_skill import BidDocxExportSkill

    result = await BidDocxExportSkill().safe_execute(
        SkillContext(
            project_id=project_id,
            db=db,
            llm=get_llm_gateway(),
            parameters={"project_id": project_id, "template": template},
        )
    )
    if not result.success:
        error = result.error or "导出失败"
        if "项目不存在" in error:
            raise HTTPException(status_code=404, detail=error)
        if "没有已生成正文" in error:
            raise HTTPException(status_code=400, detail=error)
        raise HTTPException(status_code=500, detail=error)

    data = result.data or {}
    headers = {"X-Generated-Chapters": data.get("generated_chapters", "")}
    if data.get("format_warning"):
        headers["X-Format-Warning"] = quote(data["format_warning"])

    return FileResponse(
        data["output_path"],
        media_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        filename=data.get("filename") or "投标文件.docx",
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

    from services.routers.interpret import get_project_tender_text

    tender_text = await get_project_tender_text(db, project)
    if not tender_text:
        raise HTTPException(status_code=400, detail="请先解析招标文件")

    from services.generate.skills.mandatory_req_extract_skill import MandatoryReqExtractSkill

    gateway = get_llm_gateway()
    skill = MandatoryReqExtractSkill()
    ctx = SkillContext(
        project_id=project_id,
        db=db,
        llm=gateway,
        parameters={"document_text": tender_text},
    )
    skill_result = await skill.safe_execute(ctx)

    return {
        "success": skill_result.success,
        "data": skill_result.data,
        "error": skill_result.error,
        "warnings": skill_result.warnings,
    }
