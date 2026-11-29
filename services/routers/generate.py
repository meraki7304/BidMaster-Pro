from __future__ import annotations

import asyncio
import base64
import json
import logging
import re
import time
from datetime import datetime
from pathlib import Path
from uuid import uuid4

from fastapi import APIRouter, Body, Depends, HTTPException, Query
from fastapi.responses import StreamingResponse
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select

from services.database import get_db
from services.middleware.rbac_middleware import get_current_user, load_project_with_access
from services.models import Project, Document, Analysis, Outline, Chapter, ProjectStatus, User
from services.llm_factory import get_agent_llm, get_llm_gateway
from services.generate.persistence import (
    get_chapter_versions as _get_chapter_versions,
    push_chapter_version as _push_chapter_version,
    save_chapter_content as _persist_chapter_content,
    set_chapter_versions as _set_chapter_versions,
    sync_chapters_from_outline as _sync_chapters_from_outline,
    upsert_outline,
)
from core.settings import get_settings
from core.skill_engine.base import SkillContext
from core.task_manager import TaskManager

logger = logging.getLogger(__name__)
router = APIRouter(dependencies=[Depends(get_current_user)])


def _chapter_illustration_path(project_id: str, chapter_id: str) -> Path:
    return get_settings().get_projects_dir() / project_id / "illustrations" / f"{chapter_id}.png"


def _get_chapter_supplement(project: Project | None, chapter_id: str) -> str:
    """读取章节补充说明（持久化在 Project.config['chapter_supplements'][chapter_id]）。"""
    if not project or not isinstance(project.config, dict):
        return ""
    sups = project.config.get("chapter_supplements")
    if not isinstance(sups, dict):
        return ""
    val = sups.get(chapter_id)
    return str(val) if val is not None else ""


def _set_chapter_supplement(project: Project, chapter_id: str, text: str) -> None:
    """写入章节补充说明，重新赋值 dict 确保 SQLAlchemy 检测 JSON 字段变更。"""
    cfg = dict(project.config or {}) if isinstance(project.config, dict) else {}
    raw_sups = cfg.get("chapter_supplements")
    sups = dict(raw_sups) if isinstance(raw_sups, dict) else {}
    sups[chapter_id] = text
    cfg["chapter_supplements"] = sups
    project.config = cfg


def _get_chapter_revisions(project: Project | None, chapter_id: str) -> list[dict]:
    """读取章节多轮修改建议历史（按时间正序，最多保留最近 20 条）。"""
    if not project or not isinstance(project.config, dict):
        return []
    raw_map = project.config.get("chapter_revision_history")
    if not isinstance(raw_map, dict):
        return []
    items = raw_map.get(chapter_id)
    if not isinstance(items, list):
        return []
    result: list[dict] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        inst = str(item.get("instruction") or "").strip()
        if not inst:
            continue
        result.append({
            "id": str(item.get("id") or ""),
            "instruction": inst,
            "created_at": str(item.get("created_at") or ""),
        })
    return result


def _set_chapter_revisions(project: Project, chapter_id: str, items: list[dict]) -> list[dict]:
    """持久化章节修改建议历史，重新赋值 Project.config 确保 SQLAlchemy 检测 JSON 脏状态。"""
    cfg = dict(project.config or {}) if isinstance(project.config, dict) else {}
    raw_map = cfg.get("chapter_revision_history")
    rev_map = dict(raw_map) if isinstance(raw_map, dict) else {}
    cleaned = [dict(x) for x in items[-20:]]
    rev_map[chapter_id] = cleaned
    cfg["chapter_revision_history"] = rev_map
    project.config = cfg
    return cleaned


def _append_chapter_revision(project: Project, chapter_id: str, instruction: str) -> list[dict]:
    """追加一条生效的章节修改建议；连续完全相同则仅更新时间戳，避免重复条目。"""
    text = (instruction or "").strip()
    current = _get_chapter_revisions(project, chapter_id)
    if not text:
        return current
    now_iso = datetime.now().isoformat(timespec="seconds")
    if current and current[-1].get("instruction", "").strip() == text:
        updated = current[:-1] + [
            {
                "id": current[-1].get("id") or f"rev_{uuid4().hex[:10]}",
                "instruction": text,
                "created_at": now_iso,
            }
        ]
    else:
        updated = current + [
            {
                "id": f"rev_{uuid4().hex[:10]}",
                "instruction": text,
                "created_at": now_iso,
            }
        ]
    return _set_chapter_revisions(project, chapter_id, updated[-20:])


def _delete_chapter_revision(project: Project, chapter_id: str, revision_id: str) -> list[dict]:
    """删除单条章节修改建议历史。"""
    current = _get_chapter_revisions(project, chapter_id)
    updated = [item for item in current if item.get("id") != revision_id]
    return _set_chapter_revisions(project, chapter_id, updated)


def _clear_chapter_revisions(project: Project, chapter_id: str) -> list[dict]:
    """清空章节全部修改建议历史。"""
    return _set_chapter_revisions(project, chapter_id, [])


async def _save_illustration_data(project_id: str, chapter_id: str, data: dict) -> Path | None:
    """将 AI 配图结果（base64 或远程 URL）持久化到项目章节插图目录，供导出 Word/PDF 嵌入。"""
    raw_bytes: bytes | None = None
    b64 = str(data.get("base64") or "").strip()
    img_url = str(data.get("image_url") or data.get("url") or "").strip()
    if b64:
        if "," in b64 and b64.startswith("data:"):
            b64 = b64.split(",", 1)[1]
        try:
            raw_bytes = base64.b64decode(b64)
        except Exception:
            raw_bytes = None
    elif img_url.startswith("data:image/") and "," in img_url:
        try:
            raw_bytes = base64.b64decode(img_url.split(",", 1)[1])
        except Exception:
            raw_bytes = None
    elif img_url.startswith(("http://", "https://")):
        try:
            import httpx

            async with httpx.AsyncClient(timeout=20, follow_redirects=True) as client:
                resp = await client.get(img_url)
                if resp.status_code == 200 and resp.content:
                    raw_bytes = resp.content
        except Exception as e:
            logger.warning(f"[章节配图] 下载远程图片失败: {e}")

    if not raw_bytes:
        return None
    out_path = _chapter_illustration_path(project_id, chapter_id)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_bytes(raw_bytes)
    return out_path


def _extract_chapter_outline(outline, chapter_title: str) -> str:
    """从大纲树提取当前章节的子树 JSON，流式与非流式生成共用。"""
    if not outline or not outline.tree:
        return ""
    if isinstance(outline.tree, dict):
        for node in outline.tree.get("chapters", []) or []:
            if isinstance(node, dict) and (node.get("title") or "").strip() == (chapter_title or "").strip():
                return json.dumps(node, ensure_ascii=False)
        return json.dumps(outline.tree.get("chapters", []), ensure_ascii=False)
    return json.dumps(outline.tree, ensure_ascii=False)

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

            from services.check.skills._passage_matcher import (
                build_matrix_from_scoring_points,
                extract_analysis_context,
            )

            actx = extract_analysis_context(analysis) if analysis is not None else {}
            scoring_matrix = {}
            if analysis and analysis.scoring_matrix:
                scoring_matrix = analysis.scoring_matrix
            elif actx.get("scoring_points"):
                scoring_matrix = build_matrix_from_scoring_points(actx["scoring_points"])
            elif analysis and analysis.dimensions:
                from services.interpret.skills.scoring_matrix_skill import build_matrix_from_dimensions

                scoring_matrix = build_matrix_from_dimensions(actx.get("clean_dims") or analysis.dimensions)

            from services.generate.skills.outline_gen_skill import OutlineGenSkill

            gateway = await get_agent_llm("outline", db, fallback_gateway=get_llm_gateway())
            skill = OutlineGenSkill()
            ctx = SkillContext(
                project_id=project_id,
                db=db,
                llm=gateway,
                parameters={
                    "mode": mode,
                    "document_text": tender_text,
                    "scoring_matrix": scoring_matrix,
                    "analysis_context": actx,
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

                await upsert_outline(
                    db,
                    project.id,
                    outline_data,
                    mode=mode,
                    score_mapping=score_mapping if isinstance(score_mapping, dict) else {},
                )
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
    current_user: User = Depends(get_current_user),
):
    """获取已保存的大纲（大纲生成后持久化在 outlines 表，切页/重开不丢）。"""
    await load_project_with_access(db, project_id, current_user)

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
        if n.get("id"):
            d["id"] = str(n["id"])
        if n.get("chapter_type"):
            d["chapter_type"] = str(n["chapter_type"])
        if n.get("score_mapping"):
            d["score_mapping"] = n["score_mapping"]
        if n.get("req_mapping"):
            d["req_mapping"] = n["req_mapping"]
        if n.get("target_words"):
            d["target_words"] = n["target_words"]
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
    current_user: User = Depends(get_current_user),
):
    """保存用户在大纲编辑器中的修改（重命名/增删/排序/属性），并同步 chapters 表。

    这是"大纲编辑可落库"的关键端点：此前编辑只改前端 state，
    用户手动添加的章节无法生成正文、也不会出现在导出文档中。
    """
    project = await load_project_with_access(db, project_id, current_user)

    nodes = body.get("nodes")
    if not isinstance(nodes, list) or not nodes:
        raise HTTPException(status_code=400, detail="大纲内容为空")

    outline_result = await db.execute(
        select(Outline).where(Outline.project_id == project_id)
    )
    existing_outline = outline_result.scalar_one_or_none()
    tree_data = _nodes_to_outline_tree(nodes)

    # 保存手动大纲时按最新招标文本与解读结果重算 coverage（若无解读/文本则回退保留原 coverage）
    try:
        from services.check.skills._passage_matcher import extract_analysis_context
        from services.generate.skills.outline_gen_skill import compute_outline_coverage
        from services.routers.interpret import get_project_tender_text

        tender_text = await get_project_tender_text(db, project)
        ana_row = (
            await db.execute(select(Analysis).where(Analysis.project_id == project_id))
        ).scalar_one_or_none()
        actx = extract_analysis_context(ana_row) if ana_row is not None else None
        if tender_text or (actx and actx.get("has_analysis")):
            tree_data["coverage"] = compute_outline_coverage(
                tree_data.get("chapters") or [],
                document_text=tender_text,
                actx=actx,
                scoring_matrix=ana_row.scoring_matrix if ana_row else None,
            )
        elif existing_outline and isinstance(existing_outline.tree, dict) and "coverage" in existing_outline.tree:
            tree_data["coverage"] = existing_outline.tree["coverage"]
    except Exception:
        if existing_outline and isinstance(existing_outline.tree, dict) and "coverage" in existing_outline.tree:
            tree_data["coverage"] = existing_outline.tree["coverage"]

    outline = await upsert_outline(
        db,
        project_id,
        tree_data,
        mode=str(body.get("mode") or (existing_outline.mode if existing_outline else "free")),
        score_mapping=existing_outline.score_mapping if existing_outline else {},
    )
    await db.commit()

    return {
        "success": True,
        "chapters_synced": len(outline.tree.get("chapters", [])),
        "coverage": tree_data.get("coverage"),
    }


@router.post("/{project_id}/outline")
async def generate_outline(
    project_id: str,
    mode: str = "aligned",
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """大纲生成（异步任务模式）。立即返回 task_id，轮询 GET /generate/task/{task_id}。"""
    await load_project_with_access(db, project_id, current_user)

    # 前置校验 outline Agent 启用状态（若已停用立即返回 409）
    await get_agent_llm("outline", db, fallback_gateway=get_llm_gateway())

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
    # 覆盖前清理终态旧记录，避免字典只增不减
    old_tid = _OUTLINE_TASKS.get(project_id)
    if old_tid:
        from core.task_manager import TaskStatus

        old = TaskManager.instance().get_task(old_tid)
        if not old or old.status not in (TaskStatus.PENDING, TaskStatus.RUNNING):
            _OUTLINE_TASKS.pop(project_id, None)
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
    current_user: User = Depends(get_current_user),
):
    project = await load_project_with_access(db, project_id, current_user)

    from services.routers.interpret import get_project_tender_text

    tender_text = await get_project_tender_text(db, project)

    from services.generate.skills.structure_template_skill import StructureTemplateSkill

    gateway = await get_agent_llm("outline", db, fallback_gateway=get_llm_gateway())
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


async def _evaluate_score_coverage_impl(
    project_id: str,
    db: AsyncSession,
    current_user: User,
    nodes: list | None = None,
    auto_save: bool = False,
) -> dict:
    project = await load_project_with_access(db, project_id, current_user)

    analysis_result = await db.execute(
        select(Analysis).where(Analysis.project_id == project.id)
    )
    analysis = analysis_result.scalar_one_or_none()

    from services.check.skills._passage_matcher import (
        build_matrix_from_scoring_points,
        extract_analysis_context,
    )

    analysis_ctx = extract_analysis_context(analysis)
    scoring_points = analysis_ctx.get("scoring_points") or []
    key_points = analysis_ctx.get("key_points")

    scoring_matrix = analysis.scoring_matrix if analysis and analysis.scoring_matrix else None
    if not scoring_matrix and scoring_points:
        # 优先从 Analysis.dimensions["_key_points"]["scoring_points"] 自动推导评分矩阵并回写
        scoring_matrix = build_matrix_from_scoring_points(scoring_points)
        if scoring_matrix and analysis is not None:
            analysis.scoring_matrix = scoring_matrix
            await db.flush()

    if not scoring_matrix and analysis and analysis.dimensions:
        # 兜底：解读只产出旧 15 维度 dimensions 时，从 scoring 维度推导评分矩阵并回写
        from services.interpret.skills.scoring_matrix_skill import build_matrix_from_dimensions

        scoring_matrix = build_matrix_from_dimensions(analysis_ctx.get("clean_dims") or analysis.dimensions)
        if scoring_matrix:
            analysis.scoring_matrix = scoring_matrix
            await db.flush()

    if not scoring_matrix and not scoring_points:
        raise HTTPException(
            status_code=400,
            detail="暂无评分矩阵数据：请先在「招标解读」页完成解读（需提取到评分细则），或确认招标文件包含评分办法",
        )

    outline_sections: list = []
    saved_outline = False
    if isinstance(nodes, list) and len(nodes) > 0:
        tree_data = _nodes_to_outline_tree(nodes)
        if auto_save:
            outline_result = await db.execute(
                select(Outline).where(Outline.project_id == project.id)
            )
            outline = outline_result.scalar_one_or_none()
            if outline:
                outline.tree = tree_data
                outline.reviewed = False
            else:
                outline = Outline(
                    project_id=project.id,
                    mode="free",
                    tree=tree_data,
                    score_mapping={},
                    reviewed=False,
                )
                db.add(outline)
            if project.status in (
                ProjectStatus.CREATED.value,
                ProjectStatus.INTERPRETING.value,
                ProjectStatus.ANALYZING.value,
            ):
                project.status = ProjectStatus.OUTLINING.value
            await db.flush()
            await _sync_chapters_from_outline(db, project.id, outline, tree_data)
            await db.commit()
            saved_outline = True
        outline_sections = [
            n for n in (tree_data.get("chapters") or []) if isinstance(n, (dict, str))
        ]
    else:
        outline_result = await db.execute(
            select(Outline).where(Outline.project_id == project.id)
        )
        outline = outline_result.scalar_one_or_none()
        if outline and outline.tree:
            # 保留完整章节节点树（含二三级子节），供 ScoreCoverageSkill 递归匹配评分项
            if isinstance(outline.tree, dict):
                raw_nodes = outline.tree.get("chapters", []) or []
            elif isinstance(outline.tree, list):
                raw_nodes = outline.tree
            else:
                raw_nodes = []
            outline_sections = [n for n in raw_nodes if isinstance(n, (dict, str))]

    from services.generate.skills.structure_template_skill import ScoreCoverageSkill

    gateway = get_llm_gateway()
    skill = ScoreCoverageSkill()
    ctx = SkillContext(
        project_id=project_id,
        db=db,
        llm=gateway,
        parameters={
            "scoring_matrix": scoring_matrix or {},
            "scoring_points": scoring_points,
            "key_points": key_points,
            "outline_sections": outline_sections,
        },
    )
    skill_result = await skill.safe_execute(ctx)

    resp = {
        "success": skill_result.success,
        "data": skill_result.data,
        "error": skill_result.error,
    }
    if saved_outline:
        resp["saved"] = True
    return resp


@router.get("/{project_id}/score-coverage")
async def get_score_coverage(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    return await _evaluate_score_coverage_impl(
        project_id=project_id,
        db=db,
        current_user=current_user,
    )


@router.post("/{project_id}/score-coverage")
async def evaluate_score_coverage(
    project_id: str,
    body: dict | None = Body(default=None),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """实时评估大纲评分覆盖率：支持传入前端未落库节点树并可选自动落库同步章节。"""
    payload = body if isinstance(body, dict) else {}
    nodes = payload.get("nodes")
    auto_save = bool(payload.get("auto_save", False))
    return await _evaluate_score_coverage_impl(
        project_id=project_id,
        db=db,
        current_user=current_user,
        nodes=nodes if isinstance(nodes, list) else None,
        auto_save=auto_save,
    )


@router.get("/{project_id}/chapters")
async def list_chapters(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """列出项目章节（大纲生成后自动落库），供前端下拉选择，无需手输章节ID。"""
    project = await load_project_with_access(db, project_id, current_user)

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
                "has_supplement": bool(_get_chapter_supplement(project, ch.id).strip()),
                "revision_count": len(_get_chapter_revisions(project, ch.id)),
                "version_count": len(_get_chapter_versions(project, ch.id)),
            }
            for ch in chapters
        ],
    }


@router.get("/{project_id}/content/{chapter_id}")
async def get_chapter_content(
    project_id: str,
    chapter_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """读取章节已生成正文、用户补充说明及本章关联招标要点提示。"""
    project = await load_project_with_access(db, project_id, current_user)

    chapter_result = await db.execute(
        select(Chapter).where(Chapter.id == chapter_id, Chapter.project_id == project_id)
    )
    chapter = chapter_result.scalar_one_or_none()
    if not chapter:
        raise HTTPException(status_code=404, detail="章节不存在")

    outline_result = await db.execute(
        select(Outline).where(Outline.project_id == project_id)
    )
    outline = outline_result.scalar_one_or_none()
    chapter_outline_text = _extract_chapter_outline(outline, chapter.title)

    analysis_result = await db.execute(
        select(Analysis).where(Analysis.project_id == project_id)
    )
    analysis = analysis_result.scalar_one_or_none()

    return {
        "success": True,
        "chapter": {
            "id": chapter.id,
            "title": chapter.title,
            "content": chapter.content or "",
            "status": chapter.status,
            "mode": chapter.mode,
            "word_count": chapter.word_count,
            "sort_order": chapter.sort_order,
            "supplement": _get_chapter_supplement(project, chapter.id),
            "has_illustration": _chapter_illustration_path(project_id, chapter.id).exists(),
            "chapter_hints": _build_chapter_hints(analysis, chapter.title, chapter_outline_text),
            "revision_history": _get_chapter_revisions(project, chapter.id),
            "versions": _get_chapter_versions(project, chapter.id),
        },
    }


@router.put("/{project_id}/content/{chapter_id}")
async def save_chapter_content(
    project_id: str,
    chapter_id: str,
    body: dict,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """手动编辑/保存章节正文或本章用户补充说明。"""
    project = await load_project_with_access(db, project_id, current_user)

    chapter_result = await db.execute(
        select(Chapter).where(Chapter.id == chapter_id, Chapter.project_id == project_id)
    )
    chapter = chapter_result.scalar_one_or_none()
    if not chapter:
        raise HTTPException(status_code=404, detail="章节不存在")

    payload = body if isinstance(body, dict) else {}

    if "content" in payload and payload["content"] is not None:
        new_content = str(payload["content"])
        old_content = chapter.content or ""
        if old_content.strip() and new_content.strip() != old_content.strip():
            _push_chapter_version(
                project,
                chapter.id,
                old_content,
                source="manual_edit",
                note="手动修改前版本",
            )
        chapter.content = new_content
        chapter.word_count = len(new_content.strip())
        chapter.status = "generated" if new_content.strip() else "pending"
        if new_content.strip() and project.status in (
            ProjectStatus.CREATED.value,
            ProjectStatus.INTERPRETING.value,
            ProjectStatus.ANALYZING.value,
            ProjectStatus.OUTLINING.value,
        ):
            project.status = ProjectStatus.GENERATING.value

    if "supplement" in payload and payload["supplement"] is not None:
        _set_chapter_supplement(project, chapter.id, str(payload["supplement"]))

    await db.commit()

    return {
        "success": True,
        "chapter": {
            "id": chapter.id,
            "title": chapter.title,
            "content": chapter.content or "",
            "status": chapter.status,
            "mode": chapter.mode,
            "word_count": chapter.word_count,
            "sort_order": chapter.sort_order,
            "supplement": _get_chapter_supplement(project, chapter.id),
            "has_illustration": _chapter_illustration_path(project_id, chapter.id).exists(),
            "revision_history": _get_chapter_revisions(project, chapter.id),
            "versions": _get_chapter_versions(project, chapter.id),
        },
    }


@router.delete("/{project_id}/content/{chapter_id}/revisions/{revision_id}")
async def delete_chapter_revision(
    project_id: str,
    chapter_id: str,
    revision_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """删除单条章节多轮修改建议记录。"""
    project = await load_project_with_access(db, project_id, current_user)
    chapter_result = await db.execute(
        select(Chapter).where(Chapter.id == chapter_id, Chapter.project_id == project_id)
    )
    chapter = chapter_result.scalar_one_or_none()
    if not chapter:
        raise HTTPException(status_code=404, detail="章节不存在")

    updated_list = _delete_chapter_revision(project, chapter.id, revision_id)
    await db.commit()
    return {"success": True, "revision_history": updated_list}


@router.delete("/{project_id}/content/{chapter_id}/revisions")
async def clear_chapter_revisions(
    project_id: str,
    chapter_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """清空指定章节的全部多轮修改建议记录。"""
    project = await load_project_with_access(db, project_id, current_user)
    chapter_result = await db.execute(
        select(Chapter).where(Chapter.id == chapter_id, Chapter.project_id == project_id)
    )
    chapter = chapter_result.scalar_one_or_none()
    if not chapter:
        raise HTTPException(status_code=404, detail="章节不存在")

    _clear_chapter_revisions(project, chapter.id)
    await db.commit()
    return {"success": True, "revision_history": []}


@router.post("/{project_id}/content/{chapter_id}/versions/{version_id}/restore")
async def restore_chapter_version(
    project_id: str,
    chapter_id: str,
    version_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """回退章节正文至指定历史版本快照，并自动备份回退前的当前正文。"""
    project = await load_project_with_access(db, project_id, current_user)
    chapter_result = await db.execute(
        select(Chapter).where(Chapter.id == chapter_id, Chapter.project_id == project_id)
    )
    chapter = chapter_result.scalar_one_or_none()
    if not chapter:
        raise HTTPException(status_code=404, detail="章节不存在")

    versions = _get_chapter_versions(project, chapter.id)
    target = next((v for v in versions if v.get("id") == version_id), None)
    if target is None:
        raise HTTPException(status_code=404, detail="历史版本不存在")

    target_content = str(target.get("content") or "")
    old_content = chapter.content or ""
    if old_content.strip() != target_content.strip():
        remaining = [v for v in versions if v.get("id") != version_id]
        _set_chapter_versions(project, chapter.id, remaining)
        if old_content.strip():
            _push_chapter_version(
                project,
                chapter.id,
                old_content,
                source="rollback_backup",
                note="回退前自动备份",
            )

    chapter.content = target_content
    chapter.word_count = len(target_content.strip())
    chapter.status = "generated" if target_content.strip() else "pending"
    if target_content.strip() and project.status in (
        ProjectStatus.CREATED.value,
        ProjectStatus.INTERPRETING.value,
        ProjectStatus.ANALYZING.value,
        ProjectStatus.OUTLINING.value,
    ):
        project.status = ProjectStatus.GENERATING.value

    await db.commit()

    return {
        "success": True,
        "chapter": {
            "id": chapter.id,
            "title": chapter.title,
            "content": chapter.content or "",
            "status": chapter.status,
            "mode": chapter.mode,
            "word_count": chapter.word_count,
            "sort_order": chapter.sort_order,
            "supplement": _get_chapter_supplement(project, chapter.id),
            "has_illustration": _chapter_illustration_path(project_id, chapter.id).exists(),
            "revision_history": _get_chapter_revisions(project, chapter.id),
            "versions": _get_chapter_versions(project, chapter.id),
        },
    }


@router.put("/{project_id}/content/{chapter_id}/illustration")
async def save_chapter_illustration(
    project_id: str,
    chapter_id: str,
    body: dict,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """把前端预览或生成的配图绑定到指定章节，导出 Word/PDF 时自动嵌入 [插图位置]。"""
    await load_project_with_access(db, project_id, current_user)
    chapter = (
        await db.execute(
            select(Chapter).where(Chapter.id == chapter_id, Chapter.project_id == project_id)
        )
    ).scalar_one_or_none()
    if not chapter:
        raise HTTPException(status_code=404, detail="章节不存在")

    saved = await _save_illustration_data(project_id, chapter_id, body or {})
    if not saved:
        raise HTTPException(status_code=400, detail="无效的配图数据")
    return {"success": True, "chapter_id": chapter_id, "saved": True}


def _score_item_relevance(text_haystack: str, chapter_title: str, chapter_keywords: list[str]) -> int:
    """计算某条评分项或技术参数与当前章节标题/大纲的语义相关性得分。"""
    if not text_haystack:
        return 0
    hay = text_haystack.lower()
    title_l = (chapter_title or "").strip().lower()
    score = 0
    if title_l and (title_l in hay or hay in title_l):
        score += 10
    for kw in chapter_keywords:
        kl = kw.lower()
        if kl and kl in hay:
            score += 3 if kl in title_l else 2
    return score


def _build_chapter_hints(
    analysis: Analysis | None,
    chapter_title: str,
    chapter_outline: str = "",
) -> dict:
    """按章节标题与大纲匹配关联的评分细则得分点（最多 6 条）与 ★/▲ 实质性参数（最多 8 条）。"""
    if analysis is None:
        return {"scoring_points": [], "mandatory_params": []}

    from services.check.skills._passage_matcher import (
        extract_analysis_context,
        extract_query_keywords,
    )

    analysis_ctx = extract_analysis_context(analysis)
    chapter_keywords = extract_query_keywords(
        [chapter_title, (chapter_outline or "")[:800]],
        max_keywords=28,
    )

    # 1) 关联评分细则得分点（最多 6 条）
    scoring_hints: list[dict] = []
    scoring_points = analysis_ctx.get("scoring_points") or []
    if scoring_points:
        scored_sp: list[tuple[int, float, dict]] = []
        for sp in scoring_points:
            if not isinstance(sp, dict):
                continue
            hay = (
                f"{sp.get('category', '')} {sp.get('item', '')} "
                f"{sp.get('suggested_section', '')} {sp.get('full_score_criteria', '')} "
                f"{sp.get('evidence_or_focus', '')}"
            )
            rel = _score_item_relevance(hay, chapter_title, chapter_keywords)
            scored_sp.append((rel, float(sp.get("score") or 0), sp))
        matched_sp = [x for x in scored_sp if x[0] > 0]
        matched_sp.sort(key=lambda x: (-x[0], -x[1]))
        for _, _, sp in matched_sp[:6]:
            item_name = str(sp.get("item") or "").strip()
            if not item_name:
                continue
            scoring_hints.append({
                "item": item_name,
                "category": str(sp.get("category") or "").strip(),
                "score": float(sp.get("score") or 0),
                "full_score_criteria": str(sp.get("full_score_criteria") or "").strip(),
                "clause_no": str(sp.get("clause_no") or "").strip(),
                "evidence_or_focus": str(sp.get("evidence_or_focus") or "").strip(),
            })

    # 2) 关联 ★/▲ 实质性与重要参数（最多 8 条；合并 _key_points 与已持久化的 _mandatory_extract）
    mandatory_tech: list[dict] = []
    seen_reqs: set[str] = set()

    def _append_mt(entry: dict) -> None:
        req = str(entry.get("requirement") or entry.get("content") or "").strip()
        if not req:
            return
        norm = re.sub(r"\s+", "", req)[:60]
        if norm in seen_reqs:
            return
        seen_reqs.add(norm)
        marker = str(
            entry.get("marker")
            or ("★" if "★" in req else ("▲" if "▲" in req else ""))
        ).strip()
        mandatory_tech.append({
            "marker": marker,
            "clause_no": str(entry.get("clause_no") or "").strip(),
            "module": str(entry.get("module") or entry.get("category") or "").strip(),
            "requirement": req,
            "evidence_required": str(entry.get("evidence_required") or "").strip(),
        })

    for mt in analysis_ctx.get("mandatory_technical") or []:
        if isinstance(mt, dict):
            _append_mt(mt)

    raw_dims = (
        analysis.get("dimensions")
        if isinstance(analysis, dict)
        else getattr(analysis, "dimensions", None)
    )
    if isinstance(raw_dims, dict) and isinstance(raw_dims.get("_mandatory_extract"), dict):
        for mp in raw_dims["_mandatory_extract"].get("mandatory_params") or []:
            if isinstance(mp, dict):
                _append_mt(mp)

    mandatory_hints: list[dict] = []
    if mandatory_tech:
        scored_mt: list[tuple[int, int, dict]] = []
        for mt in mandatory_tech:
            hay = f"{mt['module']} {mt['clause_no']} {mt['requirement']} {mt['evidence_required']}"
            rel = _score_item_relevance(hay, chapter_title, chapter_keywords)
            marker_prio = 2 if mt["marker"] == "★" else (1 if mt["marker"] == "▲" else 0)
            scored_mt.append((rel, marker_prio, mt))
        matched_mt = [x for x in scored_mt if x[0] > 0]
        matched_mt.sort(key=lambda x: (-x[0], -x[1]))
        chosen_mt = [x[2] for x in matched_mt[:8]]
        if not chosen_mt and any(
            w in (chapter_title or "")
            for w in ("技术参数", "参数偏离", "技术偏离", "实质性要求", "点对点")
        ):
            star_sorted = sorted(scored_mt, key=lambda x: -x[1])
            chosen_mt = [x[2] for x in star_sorted if x[1] > 0][:8]
        mandatory_hints = chosen_mt

    return {
        "scoring_points": scoring_hints,
        "mandatory_params": mandatory_hints,
    }


async def _build_chapter_tender_context_bundle(
    db: AsyncSession,
    project: Project,
    chapter_title: str,
    chapter_outline: str = "",
    *,
    chapter_id: str | None = None,
    outline: Outline | None = None,
    budget: int = 10000,
) -> dict:
    """构建章节专属招标上下文结构化包，返回 {text, score_items, star_items, chapter_type, target_words}。

    融合四层信息：
    1) 项目概况、商务/废标硬红线（商务章额外注入 qualification_redlines）；
    2) 优先按 Outline.score_mapping['chapters'][chapter_id] 精确提取，再以关键词补足评分点（带 SP-xxx）；
    3) 合并 _key_points.mandatory_technical 与 _mandatory_extract，优先精确映射再补足 ★/▲ 参数（带 TP-xxx）；
    4) 按章节关键词从招标文件全书智能召回相关原文片段。
    """
    from services.check.skills._passage_matcher import (
        extract_analysis_context,
        extract_query_keywords,
        extract_starred_lines,
        select_relevant_passages,
    )
    from services.generate.skills.content_gen_skill import (
        classify_chapter_type,
        estimate_chapter_target_words,
    )
    from services.routers.interpret import get_project_tender_text

    tender_text = await get_project_tender_text(db, project)
    analysis_result = await db.execute(
        select(Analysis).where(Analysis.project_id == project.id)
    )
    analysis = analysis_result.scalar_one_or_none()
    analysis_ctx = extract_analysis_context(analysis)

    outline_node: dict | None = None
    if isinstance(chapter_outline, str) and chapter_outline.strip().startswith("{"):
        try:
            parsed_n = json.loads(chapter_outline)
            if isinstance(parsed_n, dict):
                outline_node = parsed_n
        except Exception:
            outline_node = None

    chapter_meta: dict = {}
    if outline and isinstance(outline.score_mapping, dict):
        ch_map = outline.score_mapping.get("chapters")
        if isinstance(ch_map, dict) and chapter_id and isinstance(ch_map.get(chapter_id), dict):
            chapter_meta = ch_map[chapter_id]

    chapter_type = str(chapter_meta.get("chapter_type") or "") or classify_chapter_type(
        chapter_title, outline_node
    )
    raw_tw = chapter_meta.get("target_words") or (outline_node.get("target_words") if outline_node else None)
    target_words = (
        int(raw_tw)
        if isinstance(raw_tw, (int, float)) and int(raw_tw) >= 800
        else estimate_chapter_target_words(chapter_title, outline_node, chapter_type)
    )

    chapter_keywords = extract_query_keywords(
        [chapter_title, chapter_outline[:800]],
        max_keywords=28,
    )
    is_tech_chapter = chapter_type in ("tech", "deviation", "impl", "service") or any(
        w in (chapter_title or "")
        for w in ("技术", "参数", "方案", "架构", "偏离", "需求", "性能", "安全", "指标", "响应", "设备", "系统", "实施", "运维", "售后")
    )

    sections: list[str] = []
    extra_keywords: list[str] = []

    # 1) 项目概况与商务/废标红线（~1300 字）
    overview_lines: list[str] = []
    pinfo = analysis_ctx.get("project_info") or {}
    if pinfo.get("project_name"):
        overview_lines.append(f"- 项目名称：{pinfo['project_name']}")
    if pinfo.get("project_code"):
        overview_lines.append(f"- 项目编号：{pinfo['project_code']}")
    if pinfo.get("lot_no"):
        overview_lines.append(f"- 标段/包号：{pinfo['lot_no']}")
    if analysis_ctx.get("budget_display"):
        overview_lines.append(f"- 预算/最高限价：{analysis_ctx['budget_display']}")
    if pinfo.get("procurement_unit"):
        overview_lines.append(f"- 采购人：{pinfo['procurement_unit']}")
    if analysis_ctx.get("bid_deadline"):
        overview_lines.append(f"- 投标截止时间：{analysis_ctx['bid_deadline']}")
    if pinfo.get("project_overview"):
        overview_lines.append(f"- 项目概况：{pinfo['project_overview'][:260]}")

    comm_items = analysis_ctx.get("commercial_contract") or []
    redline_comm = [c for c in comm_items if c.get("is_redline")] + [c for c in comm_items if not c.get("is_redline")]
    for cc in redline_comm[:6]:
        topic = str(cc.get("topic") or "").strip()
        val = str(cc.get("value") or "").strip()
        detail = str(cc.get("detail") or "").strip()
        if topic or val:
            flag = "[红线]" if cc.get("is_redline") else ""
            overview_lines.append(f"- {flag}{topic}：{val}" + (f"（{detail[:80]}）" if detail and detail != val else ""))

    dq_items = analysis_ctx.get("disqualification_clauses") or []
    if dq_items:
        overview_lines.append("- 关键废标红线提示：" + "；".join(str(d.get("content") or "")[:60] for d in dq_items[:4]))

    # 商务资信/格式章补充全量资格门槛红线
    if chapter_type in ("business", "form"):
        qr_items = analysis_ctx.get("qualification_redlines") or []
        for qr in qr_items[:10]:
            q_id = str(qr.get("id") or "")
            q_clause = str(qr.get("clause_no") or "")
            q_req = str(qr.get("requirement") or "").strip()
            q_ev = str(qr.get("evidence_required") or "").strip()
            if q_req:
                overview_lines.append(
                    f"- [资格门槛 {q_id}] {q_clause} {q_req}" + (f"（佐证：{q_ev}）" if q_ev else "")
                )

    if overview_lines:
        sections.append("【一、项目概况与商务/资格硬红线】\n" + "\n".join(overview_lines)[:1800])

    # 2) 与当前章节匹配的评分细则得分点（优先大纲节点显式映射，其次关键词相关性）
    scoring_points = analysis_ctx.get("scoring_points") or []
    chosen_sp: list[dict] = []
    if scoring_points:
        mapped_sp_ids: set[str] = set()
        for raw_sm in (chapter_meta.get("score_mapping") or []) + (
            (outline_node.get("score_mapping") or []) if isinstance(outline_node, dict) and isinstance(outline_node.get("score_mapping"), list) else []
        ):
            if isinstance(raw_sm, str):
                mapped_sp_ids.add(raw_sm.strip())
            elif isinstance(raw_sm, dict):
                sid = str(raw_sm.get("sp_id") or raw_sm.get("id") or "").strip()
                if sid:
                    mapped_sp_ids.add(sid)

        seen_sp_ids: set[str] = set()
        for sp in scoring_points:
            sid = str(sp.get("id") or "")
            if sid and sid in mapped_sp_ids and sid not in seen_sp_ids:
                chosen_sp.append(sp)
                seen_sp_ids.add(sid)

        if len(chosen_sp) < 8:
            scored_sp: list[tuple[int, float, dict]] = []
            for sp in scoring_points:
                sid = str(sp.get("id") or "")
                if sid and sid in seen_sp_ids:
                    continue
                hay = f"{sp.get('category', '')} {sp.get('item', '')} {sp.get('suggested_section', '')} {sp.get('full_score_criteria', '')} {sp.get('evidence_or_focus', '')}"
                rel = _score_item_relevance(hay, chapter_title, chapter_keywords)
                scored_sp.append((rel, float(sp.get("score") or 0), sp))
            matched_sp = [x for x in scored_sp if x[0] > 0]
            matched_sp.sort(key=lambda x: (-x[0], -x[1]))
            for _, _, sp in matched_sp[: max(0, 8 - len(chosen_sp))]:
                chosen_sp.append(sp)
            if not chosen_sp:
                scored_sp.sort(key=lambda x: -x[1])
                chosen_sp = [x[2] for x in scored_sp[:4]]

        sp_lines: list[str] = []
        for sp in chosen_sp:
            sp_id = str(sp.get("id") or "").strip()
            item_name = str(sp.get("item") or "").strip()
            cat = str(sp.get("category") or "")
            sc = sp.get("score", 0)
            crit = str(sp.get("full_score_criteria") or "").strip()
            focus = str(sp.get("evidence_or_focus") or "").strip()
            clause = str(sp.get("clause_no") or "").strip()
            tag = f"[{sp_id}] " if sp_id else ""
            sp_lines.append(
                f"- {tag}[{cat}] {item_name}（{sc}分）{clause}"
                + (f"｜满分标准：{crit}" if crit else "")
                + (f"｜得分抓手：{focus}" if focus else "")
            )
            extra_keywords.extend(extract_query_keywords([item_name, crit[:80]], max_keywords=6))
        if sp_lines:
            sections.append("【二、本章关联评分细则与满分得分点（务必逐点回应）】\n" + "\n".join(sp_lines)[:2200])

    # 3) 与当前章节匹配的 ★/▲ 强制与重要技术参数（合并 _key_points + _mandatory_extract）
    mandatory_tech: list[dict] = []
    seen_mt_norm: set[str] = set()

    def _merge_mt(entry: dict) -> None:
        req = str(entry.get("requirement") or entry.get("content") or "").strip()
        if not req:
            return
        nk = re.sub(r"\s+", "", req)[:60]
        if nk in seen_mt_norm:
            return
        seen_mt_norm.add(nk)
        marker = str(entry.get("marker") or ("★" if "★" in req else ("▲" if "▲" in req else ""))).strip()
        mandatory_tech.append({
            "id": str(entry.get("id") or f"TP-{len(mandatory_tech) + 1:03d}"),
            "clause_no": str(entry.get("clause_no") or ""),
            "module": str(entry.get("module") or entry.get("category") or ""),
            "marker": marker,
            "requirement": req,
            "evidence_required": str(entry.get("evidence_required") or ""),
        })

    for mt in analysis_ctx.get("mandatory_technical") or []:
        if isinstance(mt, dict):
            _merge_mt(mt)
    raw_dims = analysis.dimensions if (analysis and isinstance(analysis.dimensions, dict)) else {}
    if isinstance(raw_dims.get("_mandatory_extract"), dict):
        for mp in raw_dims["_mandatory_extract"].get("mandatory_params") or []:
            if isinstance(mp, dict):
                _merge_mt(mp)
    if not mandatory_tech and tender_text:
        for h in extract_starred_lines(tender_text, context_lines=0)[:60]:
            _merge_mt({
                "clause_no": h.get("section") or "",
                "module": "",
                "marker": h.get("marker") or "",
                "requirement": h.get("line") or "",
                "evidence_required": "",
            })

    chosen_mt: list[dict] = []
    if mandatory_tech:
        if chapter_type == "deviation":
            # 偏离表章节：全量传递全部 ★/▲ 条款，不设 12 条上限
            chosen_mt = list(mandatory_tech)
        else:
            mapped_req_ids: set[str] = set()
            for raw_rm in (chapter_meta.get("req_mapping") or []) + (
                (outline_node.get("req_mapping") or []) if isinstance(outline_node, dict) and isinstance(outline_node.get("req_mapping"), list) else []
            ):
                if isinstance(raw_rm, str):
                    mapped_req_ids.add(raw_rm.strip())
                elif isinstance(raw_rm, dict):
                    rid = str(raw_rm.get("req_id") or raw_rm.get("id") or "").strip()
                    if rid:
                        mapped_req_ids.add(rid)

            seen_chosen_ids: set[str] = set()
            for mt in mandatory_tech:
                if mt["id"] in mapped_req_ids and mt["id"] not in seen_chosen_ids:
                    chosen_mt.append(mt)
                    seen_chosen_ids.add(mt["id"])

            scored_mt: list[tuple[int, int, dict]] = []
            for mt in mandatory_tech:
                if mt["id"] in seen_chosen_ids:
                    continue
                hay = f"{mt.get('module', '')} {mt.get('clause_no', '')} {mt.get('requirement', '')} {mt.get('evidence_required', '')}"
                rel = _score_item_relevance(hay, chapter_title, chapter_keywords)
                marker_prio = 2 if mt.get("marker") == "★" else (1 if mt.get("marker") == "▲" else 0)
                scored_mt.append((rel, marker_prio, mt))
            matched_mt = [x for x in scored_mt if x[0] > 0]
            matched_mt.sort(key=lambda x: (-x[0], -x[1]))
            for _, _, mt in matched_mt[: max(0, 12 - len(chosen_mt))]:
                chosen_mt.append(mt)
                seen_chosen_ids.add(mt["id"])
            if is_tech_chapter and len(chosen_mt) < 8:
                star_extras = [x[2] for x in scored_mt if x[1] >= 2 and x[2]["id"] not in seen_chosen_ids]
                chosen_mt.extend(star_extras[: max(0, 8 - len(chosen_mt))])

        mt_lines: list[str] = []
        for mt in chosen_mt:
            rid = str(mt.get("id") or "")
            mk = str(mt.get("marker") or "")
            clause = str(mt.get("clause_no") or "")
            mod = f"[{mt['module']}] " if mt.get("module") else ""
            req = str(mt.get("requirement") or "").strip()
            ev = str(mt.get("evidence_required") or "").strip()
            if req:
                tag = f"[{rid}] " if rid else ""
                mt_lines.append(f"- {tag}{mk}{clause} {mod}{req}" + (f"（须提供佐证：{ev}）" if ev else ""))
                extra_keywords.extend(extract_query_keywords([mt.get("module", ""), req[:80]], max_keywords=5))
        if mt_lines:
            mt_budget = 6000 if chapter_type == "deviation" else 2200
            sections.append("【三、本章关联 ★/▲ 实质性与重要技术参数（必须明确点对点应答）】\n" + "\n".join(mt_lines)[:mt_budget])

    # 4) 按章节关键词从招标文件全书智能召回相关原文片段（填充剩余预算）
    used_chars = sum(len(s) + 2 for s in sections)
    remaining_budget = max(3000, budget - used_chars)
    if tender_text:
        from core.doc_engine.parsers.pdf_parser import strip_page_anchors

        search_kws = list(dict.fromkeys(chapter_keywords + extra_keywords + ["技术要求", "采购需求", "评分标准"]))
        excerpt = select_relevant_passages(
            strip_page_anchors(tender_text),
            keywords=search_kws,
            budget=remaining_budget,
            include_starred=is_tech_chapter,
        )
        if excerpt:
            sections.append(f"【四、招标文件相关原文片段（全书智能召回）】\n{excerpt}")

    return {
        "text": "\n\n".join(sections)[:budget],
        "score_items": chosen_sp,
        "star_items": chosen_mt,
        "chapter_type": chapter_type,
        "target_words": target_words,
    }


async def _build_chapter_tender_context(
    db: AsyncSession,
    project: Project,
    chapter_title: str,
    chapter_outline: str = "",
    budget: int = 10000,
) -> str:
    """兼容封装：返回章节专属招标上下文文本字符串。"""
    bundle = await _build_chapter_tender_context_bundle(
        db, project, chapter_title, chapter_outline, budget=budget
    )
    return bundle["text"]


@router.post("/{project_id}/content/{chapter_id}")
async def generate_chapter(
    project_id: str,
    chapter_id: str,
    mode: str = "A",
    enable_illustration: bool = False,
    illustration_provider: str = "default",
    illustration_model: str = "",
    illustration_size: str = "landscape_16_9",
    remove_watermark: bool = True,
    supplement: str = "",
    revision_instruction: str = "",
    use_existing_content: bool = False,
    apply_revision_history: bool = True,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    project = await load_project_with_access(db, project_id, current_user)

    chapter_result = await db.execute(
        select(Chapter).where(Chapter.id == chapter_id, Chapter.project_id == project_id)
    )
    chapter = chapter_result.scalar_one_or_none()
    if not chapter:
        raise HTTPException(status_code=404, detail="章节不存在")

    if (supplement or "").strip():
        effective_supplement = supplement
        _set_chapter_supplement(project, chapter.id, effective_supplement)
        await db.flush()
    else:
        effective_supplement = _get_chapter_supplement(project, chapter.id)

    rev_text = (revision_instruction or "").strip()
    existing_text = (
        (chapter.content or "")
        if (rev_text and (use_existing_content or bool(chapter.content)))
        else ""
    )
    prior_instructions = (
        [r["instruction"] for r in _get_chapter_revisions(project, chapter.id)]
        if apply_revision_history
        else []
    )

    outline_result = await db.execute(
        select(Outline).where(Outline.project_id == project.id)
    )
    outline = outline_result.scalar_one_or_none()
    chapter_outline_text = _extract_chapter_outline(outline, chapter.title)

    ctx_bundle = await _build_chapter_tender_context_bundle(
        db,
        project,
        chapter.title,
        chapter_outline_text,
        chapter_id=chapter.id,
        outline=outline,
        budget=10000,
    )

    from services.generate.skills.content_gen_skill import ContentGenSkill

    normalized_illustration_provider = (
        "" if (illustration_provider or "").strip().lower() in ("", "default") else illustration_provider.strip()
    )

    gateway = await get_agent_llm("content", db, fallback_gateway=get_llm_gateway())
    skill = ContentGenSkill()
    ctx = SkillContext(
        project_id=project_id,
        db=db,
        llm=gateway,
        parameters={
            "mode": mode,
            "chapter_title": chapter.title,
            "chapter_outline": chapter_outline_text,
            "tender_context": ctx_bundle["text"],
            "score_items": ctx_bundle["score_items"],
            "star_items": ctx_bundle["star_items"],
            "chapter_type": ctx_bundle["chapter_type"],
            "word_count": ctx_bundle["target_words"],
            "user_supplement": effective_supplement,
            "revision_instruction": rev_text,
            "existing_content": existing_text,
            "revision_history": prior_instructions,
            "enable_illustration": enable_illustration,
            "illustration_provider": normalized_illustration_provider,
            "illustration_model": (illustration_model or "").strip(),
            "illustration_size": illustration_size,
            "remove_watermark": remove_watermark,
        },
    )
    skill_result = await skill.safe_execute(ctx)

    if skill_result.success and skill_result.data:
        new_content = str(skill_result.data.get("content") or "")
        if new_content.strip():
            await _persist_chapter_content(
                db,
                project_id,
                chapter.id,
                new_content,
                mode=mode,
                status="generated",
                source="ai_rewrite" if rev_text else "ai_generate",
                note=(
                    f"重写前备份（建议：{rev_text[:36]}）"
                    if rev_text
                    else "重新生成前备份"
                ),
            )
            if rev_text:
                _append_chapter_revision(project, chapter.id, rev_text)
        illustration = skill_result.data.get("illustration")
        if isinstance(illustration, dict):
            await _save_illustration_data(project_id, chapter.id, illustration)
        await db.commit()

    return {
        "success": skill_result.success,
        "data": skill_result.data,
        "error": skill_result.error,
        "warnings": skill_result.warnings,
    }


async def _stream_generate_chapter_impl(
    project_id: str,
    chapter_id: str,
    *,
    mode: str = "A",
    supplement: str | None = None,
    revision_instruction: str = "",
    use_existing_content: bool = False,
    apply_revision_history: bool = True,
    current_content: str | None = None,
    enable_illustration: bool = False,
    illustration_provider: str = "default",
    illustration_model: str = "",
    illustration_size: str = "landscape_16_9",
    remove_watermark: bool = True,
    illustration_prompt: str = "",
    db: AsyncSession,
    current_user: User,
) -> StreamingResponse:
    """流式生成/按建议重写章节正文的核心实现（GET EventSource 与 POST fetch SSE 共用）。"""
    project = await load_project_with_access(db, project_id, current_user)

    chapter_result = await db.execute(
        select(Chapter).where(Chapter.id == chapter_id, Chapter.project_id == project_id)
    )
    chapter = chapter_result.scalar_one_or_none()
    if not chapter:
        raise HTTPException(status_code=404, detail="章节不存在")

    # 前置获取 content Agent LLM（若停用立即抛 AgentDisabledError -> 409）
    gateway = await get_agent_llm("content", db, fallback_gateway=get_llm_gateway())

    if supplement is not None:
        effective_supplement = supplement
        _set_chapter_supplement(project, chapter.id, effective_supplement)
        await db.commit()
    else:
        effective_supplement = _get_chapter_supplement(project, chapter.id)

    # 重写前自动同步编辑器未保存修改并备份原稿，防止人工编辑丢失
    if current_content is not None:
        old_db_content = chapter.content or ""
        if current_content.strip() != old_db_content.strip():
            sync_changed = False
            if old_db_content.strip():
                _push_chapter_version(
                    project,
                    chapter.id,
                    old_db_content,
                    source="manual_edit",
                    note="重写前自动备份原稿",
                )
                sync_changed = True
            if current_content.strip():
                chapter.content = current_content
                chapter.word_count = len(current_content.strip())
                chapter.status = "generated"
                sync_changed = True
            if sync_changed:
                await db.commit()

    rev_text = (revision_instruction or "").strip()
    existing_text = (
        (chapter.content or "")
        if (rev_text and (use_existing_content or bool(chapter.content)))
        else ""
    )
    prior_instructions = (
        [r["instruction"] for r in _get_chapter_revisions(project, chapter.id)]
        if apply_revision_history
        else []
    )

    outline_result = await db.execute(
        select(Outline).where(Outline.project_id == project.id)
    )
    outline = outline_result.scalar_one_or_none()

    chapter_outline_text = _extract_chapter_outline(outline, chapter.title)

    ctx_bundle = await _build_chapter_tender_context_bundle(
        db,
        project,
        chapter.title,
        chapter_outline_text,
        chapter_id=chapter.id,
        outline=outline,
        budget=10000,
    )
    tender_context = ctx_bundle["text"]
    score_items = ctx_bundle["score_items"]
    star_items = ctx_bundle["star_items"]
    chapter_type = ctx_bundle["chapter_type"]
    target_words = ctx_bundle["target_words"]

    # 按 UI 四模式语义构建 prompt（A=知识库+大纲/B=纯知识库/C=纯大纲/D=自由生成），
    # 与非流式端点共用 ContentGenSkill.build_messages，保证两条生成路径行为一致
    mode = (mode or "A").strip().upper() or "A"
    kb_context = ""
    if mode in ("A", "B"):
        from services.generate.skills.knowledge_assist_skill import (
            format_kb_context,
            search_all_knowledge,
        )

        query = f"{chapter.title} {chapter_outline_text[:500]}".strip()
        kb_context = format_kb_context(await search_all_knowledge(query, top_k=5))

    from services.generate.skills.content_gen_skill import (
        NO_KB_ERROR,
        SELFCHECK_DELIMITER,
        SELFCHECK_MARKER_RE,
        ContentGenSkill,
        extract_selfcheck_block,
        lint_bid_text,
        resolve_content_llm_params,
        verify_chapter_selfcheck,
    )

    precheck_error: str | None = None
    messages: list[dict] = []
    try:
        if mode == "B" and not kb_context:
            precheck_error = NO_KB_ERROR
        else:
            messages = ContentGenSkill.build_messages(
                mode,
                chapter.title,
                chapter_outline_text,
                tender_context,
                kb_context,
                word_count=target_words,
                user_supplement=effective_supplement,
                revision_instruction=rev_text,
                existing_content=existing_text,
                revision_history=prior_instructions,
                chapter_type=chapter_type,
                score_items=score_items,
                star_items=star_items,
                include_selfcheck=True,
            )
    except ValueError as e:
        precheck_error = str(e)

    stream_temp, stream_max_tokens = resolve_content_llm_params(gateway, mode, target_words)

    async def event_generator():
        # 模式前置校验失败（如B模式无知识库）：以标准 error 事件下发，
        # 前端 EventSource/fetch SSE 的 data.error 分支会展示具体原因，而非笼统的连接失败
        if precheck_error:
            yield f"data: {json.dumps({'error': precheck_error}, ensure_ascii=False)}\n\n"
            return

        collected_content: list[str] = []
        holdback = ""
        in_selfcheck = False
        emitted_chars = 0
        delim_len = max(len(SELFCHECK_DELIMITER) + 4, 20)

        try:
            stream_kwargs: dict[str, object] = {
                "messages": messages,
                "max_tokens": stream_max_tokens,
            }
            if stream_temp is not None:
                stream_kwargs["temperature"] = stream_temp
            async for chunk in gateway.stream_chat(**stream_kwargs):
                collected_content.append(chunk)
                if in_selfcheck:
                    continue
                holdback += chunk
                m = SELFCHECK_MARKER_RE.search(holdback)
                if m and (emitted_chars + m.start() >= 20):
                    emit_part = holdback[: m.start()]
                    if emit_part:
                        emitted_chars += len(emit_part)
                        yield f"data: {json.dumps({'content': emit_part}, ensure_ascii=False)}\n\n"
                    holdback = ""
                    in_selfcheck = True
                elif len(holdback) > delim_len:
                    emit_part = holdback[:-delim_len]
                    holdback = holdback[-delim_len:]
                    if emit_part:
                        emitted_chars += len(emit_part)
                        yield f"data: {json.dumps({'content': emit_part}, ensure_ascii=False)}\n\n"

            if holdback and not in_selfcheck:
                emitted_chars += len(holdback)
                yield f"data: {json.dumps({'content': holdback}, ensure_ascii=False)}\n\n"

            raw_full = "".join(collected_content)
            clean_content, model_sc = extract_selfcheck_block(raw_full)
            if clean_content.strip():
                await _persist_chapter_content(
                    db,
                    project_id,
                    chapter.id,
                    clean_content,
                    mode=mode,
                    status="generated",
                    source="ai_rewrite" if rev_text else "ai_generate",
                    note=(
                        f"重写前备份（建议：{rev_text[:36]}）"
                        if rev_text
                        else "重新生成前备份"
                    ),
                )
                if rev_text:
                    _append_chapter_revision(project, chapter.id, rev_text)
                await db.commit()

            # 若开启了自动配图且当前章节尚无已绑定图片，尝试自动生成并落盘（失败不阻塞正文完成）
            illustration_saved = _chapter_illustration_path(project_id, chapter.id).exists()
            if enable_illustration and not illustration_saved:
                try:
                    from services.generate.skills.ai_image_skill import AiImageSkill

                    normalized_illustration_provider = (
                        ""
                        if (illustration_provider or "").strip().lower() in ("", "default")
                        else illustration_provider.strip()
                    )
                    img_prompt = illustration_prompt.strip() or f"Professional technical diagram for bidding section: {chapter.title}"
                    img_params: dict[str, object] = {
                        "prompt": img_prompt,
                        "provider_id": normalized_illustration_provider,
                        "provider": normalized_illustration_provider,
                        "image_size": illustration_size,
                        "remove_watermark": remove_watermark,
                        "chapter_title": chapter.title,
                    }
                    if (illustration_model or "").strip():
                        img_params["model"] = illustration_model.strip()
                    img_ctx = SkillContext(
                        project_id=project_id,
                        db=db,
                        llm=gateway,
                        parameters=img_params,
                    )
                    img_res = await asyncio.wait_for(AiImageSkill().safe_execute(img_ctx), timeout=60.0)
                    if img_res.success and isinstance(img_res.data, dict):
                        saved_p = await _save_illustration_data(project_id, chapter.id, img_res.data)
                        illustration_saved = saved_p is not None
                    elif not img_res.success:
                        logger.warning(f"[章节流式] 自动配图失败({chapter.title}): {img_res.error}")
                except Exception as img_err:
                    logger.info(f"[章节流式] 自动配图跳过({chapter.title}): {img_err}")

            lint_report = lint_bid_text(clean_content)
            selfcheck_report = (
                verify_chapter_selfcheck(
                    clean_content,
                    score_items=score_items,
                    star_items=star_items,
                    model_selfcheck=model_sc,
                )
                if (score_items or star_items or model_sc)
                else None
            )

            done_event = {
                "done": True,
                "word_count": len(clean_content.strip()),
                "illustration_saved": illustration_saved,
                "revision_count": len(_get_chapter_revisions(project, chapter.id)),
                "version_count": len(_get_chapter_versions(project, chapter.id)),
                "chapter_type": chapter_type,
                "lint": lint_report,
                "selfcheck": selfcheck_report,
            }
            yield f"data: {json.dumps(done_event, ensure_ascii=False)}\n\n"
        except asyncio.CancelledError:
            # 客户端断开（EventSource/fetch 关闭）会以 CancelledError 取消生成器，
            # 不属于 Exception 子类；同样保留足够的半途内容后再向上传播取消
            partial = "".join(collected_content)
            try:
                if len(partial) > 200:
                    chapter.content = partial
                    chapter.mode = mode
                    chapter.status = "partial"
                    chapter.word_count = len(partial)
                    await db.commit()
            except Exception:
                logger.exception("[章节流式] 断线保存半途内容失败")
            raise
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

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            # SSE 标准头：禁用代理/浏览器缓冲，长连接不被中间层掐断
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
        },
    )


@router.get("/{project_id}/content/stream/{chapter_id}")
async def stream_generate_chapter(
    project_id: str,
    chapter_id: str,
    mode: str = "A",
    enable_illustration: bool = False,
    illustration_provider: str = "default",
    illustration_model: str = "",
    illustration_size: str = "landscape_16_9",
    remove_watermark: bool = True,
    illustration_prompt: str = "",
    supplement: str = "",
    revision_instruction: str = "",
    use_existing_content: bool = False,
    apply_revision_history: bool = True,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """流式生成章节正文（GET SSE，兼容 EventSource）。"""
    supplement_arg = supplement if (supplement or "").strip() else None
    return await _stream_generate_chapter_impl(
        project_id=project_id,
        chapter_id=chapter_id,
        mode=mode,
        supplement=supplement_arg,
        revision_instruction=revision_instruction,
        use_existing_content=use_existing_content,
        apply_revision_history=apply_revision_history,
        enable_illustration=enable_illustration,
        illustration_provider=illustration_provider,
        illustration_model=illustration_model,
        illustration_size=illustration_size,
        remove_watermark=remove_watermark,
        illustration_prompt=illustration_prompt,
        db=db,
        current_user=current_user,
    )


@router.post("/{project_id}/content/stream/{chapter_id}")
async def stream_generate_chapter_post(
    project_id: str,
    chapter_id: str,
    body: dict | None = Body(default=None),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """流式生成或按建议重写章节正文（POST SSE，支持大段补充素材与修改建议，无 URL 长度限制）。"""
    payload = body if isinstance(body, dict) else {}
    supplement_arg = (
        str(payload["supplement"])
        if ("supplement" in payload and payload["supplement"] is not None)
        else None
    )
    current_content_arg = (
        str(payload["current_content"])
        if ("current_content" in payload and payload["current_content"] is not None)
        else None
    )
    raw_apply_history = payload.get("apply_revision_history")
    apply_revision_history = True if raw_apply_history is None else bool(raw_apply_history)
    return await _stream_generate_chapter_impl(
        project_id=project_id,
        chapter_id=chapter_id,
        mode=str(payload.get("mode") or "A"),
        supplement=supplement_arg,
        revision_instruction=str(payload.get("revision_instruction") or ""),
        use_existing_content=bool(payload.get("use_existing_content", False)),
        apply_revision_history=apply_revision_history,
        current_content=current_content_arg,
        enable_illustration=bool(payload.get("enable_illustration", False)),
        illustration_provider=str(payload.get("illustration_provider") or "default"),
        illustration_model=str(payload.get("illustration_model") or ""),
        illustration_size=str(payload.get("illustration_size") or "landscape_16_9"),
        remove_watermark=bool(payload.get("remove_watermark", True)),
        illustration_prompt=str(payload.get("illustration_prompt") or ""),
        db=db,
        current_user=current_user,
    )


def _resolve_export_template(project: Project, template: str | None) -> str:
    """解析导出排版模板：显式非默认参数优先，缺省/default 时优先读 project.config['export_template']。"""
    t = (template or "").strip()
    if t and t.lower() != "default":
        return t
    if isinstance(project.config, dict):
        saved = str(project.config.get("export_template") or "").strip()
        if saved:
            return saved
    return "通用标准标书"


@router.post("/{project_id}/content/{chapter_id}/expand")
async def expand_chapter_content(
    project_id: str,
    chapter_id: str,
    body: dict | None = Body(default=None),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """章节局部或全文 AI 扩写/润色/精简/量化（仅返回预览结果，不自动覆盖数据库）。"""
    project = await load_project_with_access(db, project_id, current_user)
    chapter = (
        await db.execute(
            select(Chapter).where(Chapter.id == chapter_id, Chapter.project_id == project_id)
        )
    ).scalar_one_or_none()
    if not chapter:
        raise HTTPException(status_code=404, detail="章节不存在")

    payload = body if isinstance(body, dict) else {}
    mode = str(payload.get("mode") or "polish").strip().lower()
    if mode not in ("expand", "polish", "condense", "quantify", "rewrite"):
        raise HTTPException(
            status_code=400,
            detail=f"不支持的模式: {mode}，可选: expand|polish|condense|quantify",
        )

    selection = str(payload.get("selection") or "").strip()
    original_text = selection if selection else (chapter.content or "").strip()
    if not original_text:
        raise HTTPException(status_code=400, detail="待处理的章节正文或选中文本为空")

    instruction = str(payload.get("instruction") or "").strip()
    target_words = payload.get("target_words")

    outline = (
        await db.execute(select(Outline).where(Outline.project_id == project.id))
    ).scalar_one_or_none()
    chapter_outline_text = _extract_chapter_outline(outline, chapter.title)
    tender_context = await _build_chapter_tender_context(
        db, project, chapter.title, chapter_outline_text, budget=4000
    )

    from services.generate.skills.content_expand_skill import ContentExpandSkill

    gateway = await get_agent_llm("content", db, fallback_gateway=get_llm_gateway())
    skill = ContentExpandSkill()
    skill_result = await skill.safe_execute(
        SkillContext(
            project_id=project_id,
            db=db,
            llm=gateway,
            parameters={
                "text": original_text,
                "mode": mode,
                "instruction": instruction,
                "target_words": target_words,
                "tender_context": tender_context,
            },
        )
    )
    if not skill_result.success:
        return {
            "success": False,
            "data": None,
            "error": skill_result.error or "内容扩写/润色失败",
        }

    data = skill_result.data if isinstance(skill_result.data, dict) else {}
    revised_text = str(data.get("content") or "")
    return {
        "success": True,
        "data": {
            "original": original_text,
            "revised": revised_text,
            "word_count": len(revised_text.strip()),
            "applied": False,
            "mode": mode,
            "changes_summary": str(data.get("changes_summary") or ""),
        },
        "error": None,
    }


async def _do_run_pipeline(
    project_id: str,
    start_stage: str = "interpret",
    skip_gates: bool = False,
    mode: str = "A",
    template: str = "",
    output_format: str = "docx",
) -> dict:
    """后台运行 MultiAgentPipelineSkill：各阶段独立解析对应 Agent 网关并在落库后立即 commit。"""
    from services.database import async_session
    from services.generate.skills.multi_agent_pipeline_skill import MultiAgentPipelineSkill

    session_factory = async_session()
    async with session_factory() as db:
        try:
            proj = (
                await db.execute(select(Project).where(Project.id == project_id))
            ).scalar_one_or_none()
            if not proj:
                return {"success": False, "error": "项目不存在"}

            effective_template = _resolve_export_template(proj, template or None)
            skill = MultiAgentPipelineSkill()
            ctx = SkillContext(
                project_id=project_id,
                db=db,
                llm=get_llm_gateway(),
                parameters={
                    "project_id": project_id,
                    "start_stage": start_stage,
                    "skip_gates": skip_gates,
                    "mode": mode,
                    "template": effective_template,
                    "output_format": output_format,
                    "commit_each_stage": True,
                },
            )
            result = await skill.safe_execute(ctx)
            # 兜底提交尾部未提交变更（前序已完成阶段已在各自阶段内逐段 commit）
            await db.commit()
            return {
                "success": result.success,
                "data": result.data,
                "error": result.error,
                "warnings": result.warnings,
            }
        except Exception as e:
            await db.rollback()
            logger.error(f"[一键流水线] 异常: {e}")
            return {"success": False, "error": str(e)}


@router.post("/{project_id}/pipeline")
async def run_generation_pipeline(
    project_id: str,
    body: dict | None = Body(default=None),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """异步启动 7-Agent 标书生成流水线（支持人工审核闸门），轮询复用 GET /generate/task/{task_id}。"""
    await load_project_with_access(db, project_id, current_user)
    payload = body if isinstance(body, dict) else {}
    start_stage = str(payload.get("start_stage") or "interpret").strip()
    skip_gates = bool(payload.get("skip_gates", False))
    mode = str(payload.get("mode") or "A").strip().upper() or "A"
    template = str(payload.get("template") or "").strip()
    output_format = str(payload.get("output_format") or "docx").strip().lower()

    tm = TaskManager.instance()
    task = await tm.submit(
        "multi_agent_pipeline",
        _do_run_pipeline,
        project_id,
        start_stage,
        skip_gates,
        mode,
        template,
        output_format,
    )
    return {
        "task_id": task.task_id,
        "status": "pending",
        "start_stage": start_stage,
        "skip_gates": skip_gates,
    }


@router.get("/{project_id}/pipeline/gates")
async def get_pipeline_gates(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """查询项目流水线全部人工审核闸门状态。"""
    from core.agent_engine.gate_keeper import GateKeeper

    await load_project_with_access(db, project_id, current_user)
    keeper = GateKeeper()
    return {"success": True, "gates": keeper.list_gates(project_id)}


@router.post("/{project_id}/pipeline/gates/{stage}/approve")
async def approve_pipeline_gate(
    project_id: str,
    stage: str,
    body: dict | None = Body(default=None),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """人工审核通过指定流水线闸门。"""
    from core.agent_engine.gate_keeper import GATE_DEFINITIONS, GateKeeper

    await load_project_with_access(db, project_id, current_user)
    valid_stages = {g["stage"] for g in GATE_DEFINITIONS}
    if stage not in valid_stages:
        raise HTTPException(
            status_code=400,
            detail=f"未知闸门阶段: {stage}，合法值: {', '.join(sorted(valid_stages))}",
        )

    payload = body if isinstance(body, dict) else {}
    notes = str(payload.get("notes") or "").strip()
    reviewer = str(getattr(current_user, "name", "") or getattr(current_user, "email", "") or "user")

    keeper = GateKeeper()
    keeper.mark_passed(project_id, stage, reviewer=reviewer, notes=notes)

    if stage == "outline_review":
        outline = (
            await db.execute(select(Outline).where(Outline.project_id == project_id))
        ).scalar_one_or_none()
        if outline is not None:
            outline.reviewed = True
            await db.commit()

    return {"success": True, "stage": stage, "gates": keeper.list_gates(project_id)}


@router.delete("/{project_id}/pipeline/gates/{stage}")
async def reset_pipeline_gate(
    project_id: str,
    stage: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """重置指定流水线闸门为待审核状态。"""
    from core.agent_engine.gate_keeper import GATE_DEFINITIONS, GateKeeper

    await load_project_with_access(db, project_id, current_user)
    valid_stages = {g["stage"] for g in GATE_DEFINITIONS}
    if stage not in valid_stages:
        raise HTTPException(
            status_code=400,
            detail=f"未知闸门阶段: {stage}，合法值: {', '.join(sorted(valid_stages))}",
        )

    keeper = GateKeeper()
    keeper.reset(project_id, stage)

    if stage == "outline_review":
        outline = (
            await db.execute(select(Outline).where(Outline.project_id == project_id))
        ).scalar_one_or_none()
        if outline is not None:
            outline.reviewed = False
            await db.commit()

    return {"success": True, "stage": stage, "gates": keeper.list_gates(project_id)}


@router.get("/{project_id}/export/docx")
async def export_bid_docx(
    project_id: str,
    template: str | None = Query(None, description="排版模板：通用标准标书/政府采购标书/工程建设标书/自定义模板名/none(不排版)"),
    copy_type: str = Query("正本", description="正本/副本标识"),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """把已生成正文的章节组装为 Word 文档（.docx）供下载。

    组装/排版逻辑统一在 BidDocxExportSkill（导出智能体的 docx_export 工具同源），
    这里只是 HTTP 薄封装。
    """
    from urllib.parse import quote

    from fastapi.responses import FileResponse

    from services.format.skills.bid_docx_export_skill import BidDocxExportSkill

    project = await load_project_with_access(db, project_id, current_user)
    effective_template = _resolve_export_template(project, template)

    result = await BidDocxExportSkill().safe_execute(
        SkillContext(
            project_id=project_id,
            db=db,
            llm=get_llm_gateway(),
            parameters={
                "project_id": project_id,
                "template": effective_template,
                "copy_type": copy_type,
            },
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


@router.get("/{project_id}/export/pdf")
async def export_bid_pdf(
    project_id: str,
    template: str | None = Query(None, description="排版模板：通用标准标书/政府采购标书/工程建设标书/自定义模板名/none(不排版)"),
    copy_type: str = Query("正本", description="正本/副本标识"),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """将项目已生成章节先按模板组装排版为 Word，再高保真转换为带目录书签与页码的 PDF。"""
    from urllib.parse import quote

    from fastapi.responses import FileResponse

    from services.format.skills.bid_docx_export_skill import BidDocxExportSkill
    from services.format.skills.pdf_export_skill import PdfExportSkill

    project = await load_project_with_access(db, project_id, current_user)
    effective_template = _resolve_export_template(project, template)

    docx_res = await BidDocxExportSkill().safe_execute(
        SkillContext(
            project_id=project_id,
            db=db,
            llm=get_llm_gateway(),
            parameters={
                "project_id": project_id,
                "template": effective_template,
                "copy_type": copy_type,
            },
        )
    )
    if not docx_res.success:
        error = docx_res.error or "生成Word前置文档失败"
        if "项目不存在" in error:
            raise HTTPException(status_code=404, detail=error)
        if "没有已生成正文" in error:
            raise HTTPException(status_code=400, detail=error)
        raise HTTPException(status_code=500, detail=error)

    docx_data = docx_res.data or {}
    docx_out = str(docx_data["output_path"])

    pdf_res = await PdfExportSkill().safe_execute(
        SkillContext(
            project_id=project_id,
            db=db,
            llm=None,
            parameters={
                "input_path": docx_out,
                "output_dir": str(Path(docx_out).parent),
                "template": effective_template,
            },
        )
    )
    if not pdf_res.success:
        raise HTTPException(status_code=500, detail=pdf_res.error or "导出PDF失败")

    pdf_data = pdf_res.data or {}
    docx_filename = str(docx_data.get("filename") or "投标文件.docx")
    pdf_filename = Path(docx_filename).with_suffix(".pdf").name

    headers = {
        "X-Generated-Chapters": str(docx_data.get("generated_chapters", "")),
        "X-Pdf-Pages": str(pdf_data.get("page_count", 0)),
        "X-Pdf-Bookmarks": str(pdf_data.get("bookmark_count", 0)),
        "X-Pdf-Method": str(pdf_data.get("method", "")),
    }
    if docx_data.get("format_warning"):
        headers["X-Format-Warning"] = quote(str(docx_data["format_warning"]))

    return FileResponse(
        pdf_data["output_path"],
        media_type="application/pdf",
        filename=pdf_filename,
        headers=headers,
    )


@router.get("/{project_id}/export/package")
async def export_bid_package(
    project_id: str,
    template: str | None = Query(None, description="排版模板：通用标准标书/政府采购标书/工程建设标书/自定义模板名/none"),
    include_pdf: bool = Query(True, description="是否同时转换并打包PDF"),
    copy_type: str = Query("正本", description="正本/副本标识"),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """一键打包导出项目的 Word + PDF 压缩包（.zip）。"""
    from urllib.parse import quote

    from fastapi.responses import FileResponse

    from services.format.skills.bid_package_skill import BidPackageSkill

    project = await load_project_with_access(db, project_id, current_user)
    effective_template = _resolve_export_template(project, template)

    pkg_res = await BidPackageSkill().safe_execute(
        SkillContext(
            project_id=project_id,
            db=db,
            llm=get_llm_gateway(),
            parameters={
                "project_id": project_id,
                "template": effective_template,
                "copy_type": copy_type,
                "include_pdf": include_pdf,
                "fresh_export": True,
            },
        )
    )
    if not pkg_res.success:
        error = pkg_res.error or "打包导出失败"
        if "项目不存在" in error:
            raise HTTPException(status_code=404, detail=error)
        if "没有已生成正文" in error:
            raise HTTPException(status_code=400, detail=error)
        raise HTTPException(status_code=500, detail=error)

    pkg_data = pkg_res.data or {}
    headers = {
        "X-Generated-Chapters": str(pkg_data.get("generated_chapters", "")),
        "X-Bundle-Files": str(len(pkg_data.get("files") or [])),
    }
    if pkg_res.warnings:
        headers["X-Format-Warning"] = quote("；".join(pkg_res.warnings))

    return FileResponse(
        pkg_data["output_path"],
        media_type="application/zip",
        filename=pkg_data.get("filename") or "投标文件.zip",
        headers=headers,
    )


@router.get("/{project_id}/mandatory-extract")
async def get_mandatory_requirements(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """读取已持久化的全书实质性要求提取结果（存于 Analysis.dimensions['_mandatory_extract']）。"""
    project = await load_project_with_access(db, project_id, current_user)

    analysis_result = await db.execute(
        select(Analysis).where(Analysis.project_id == project.id)
    )
    analysis = analysis_result.scalar_one_or_none()
    saved = None
    if analysis and isinstance(analysis.dimensions, dict):
        raw = analysis.dimensions.get("_mandatory_extract")
        if isinstance(raw, dict) and raw:
            saved = raw

    return {
        "success": True,
        "has_data": bool(saved),
        "data": saved,
    }


@router.post("/{project_id}/mandatory-extract")
async def extract_mandatory_requirements(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    project = await load_project_with_access(db, project_id, current_user)

    from services.routers.interpret import get_project_tender_text

    tender_text = await get_project_tender_text(db, project)
    if not tender_text:
        raise HTTPException(status_code=400, detail="请先解析招标文件")

    analysis_result = await db.execute(
        select(Analysis).where(Analysis.project_id == project.id)
    )
    analysis = analysis_result.scalar_one_or_none()

    from services.check.skills._passage_matcher import extract_analysis_context
    from services.generate.skills.mandatory_req_extract_skill import MandatoryReqExtractSkill

    analysis_ctx = extract_analysis_context(analysis)

    gateway = await get_agent_llm("interpret", db, fallback_gateway=get_llm_gateway())
    skill = MandatoryReqExtractSkill()
    ctx = SkillContext(
        project_id=project_id,
        db=db,
        llm=gateway,
        parameters={
            "document_text": tender_text,
            "analysis_context": analysis_ctx,
        },
    )
    skill_result = await skill.safe_execute(ctx)

    if skill_result.success and isinstance(skill_result.data, dict):
        if analysis is None:
            analysis = Analysis(
                project_id=project.id,
                dimensions={"_mandatory_extract": skill_result.data},
            )
            db.add(analysis)
        else:
            dims = dict(analysis.dimensions or {}) if isinstance(analysis.dimensions, dict) else {}
            dims["_mandatory_extract"] = skill_result.data
            analysis.dimensions = dims
        await db.commit()

    return {
        "success": skill_result.success,
        "data": skill_result.data,
        "error": skill_result.error,
        "warnings": skill_result.warnings,
    }
