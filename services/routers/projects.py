from __future__ import annotations

import uuid
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Query, UploadFile, File
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import case, func, select

from core.settings import get_settings
from services.database import get_db
from services.models import Analysis, Chapter, Document, DocumentType, Outline, Project, ProjectStatus, User
from services.middleware.rbac_middleware import get_current_user, require_permission, load_project_with_access

router = APIRouter()

MAX_FILE_SIZE = 100 * 1024 * 1024
ALLOWED_EXTENSIONS = {".pdf", ".docx", ".doc", ".txt", ".wps", ".md"}

_PROJECT_STAGE_ORDER: dict[str, int] = {
    ProjectStatus.CREATED.value: 0,
    ProjectStatus.ANALYZING.value: 1,
    ProjectStatus.INTERPRETING.value: 2,
    ProjectStatus.OUTLINING.value: 3,
    ProjectStatus.GENERATING.value: 4,
    ProjectStatus.CHECKING.value: 5,
    ProjectStatus.FORMATTING.value: 6,
    ProjectStatus.COMPLETED.value: 7,
}


def advance_project_status(project: Project | None, target_status: str | ProjectStatus) -> bool:
    """单调推进项目状态（按流水线阶段序），永不降级且永不覆盖 completed / archived。"""
    if project is None:
        return False
    cur = project.status.value if isinstance(project.status, ProjectStatus) else str(project.status or "")
    target = target_status.value if isinstance(target_status, ProjectStatus) else str(target_status or "")
    if cur in (ProjectStatus.COMPLETED.value, ProjectStatus.ARCHIVED.value):
        return False
    cur_rank = _PROJECT_STAGE_ORDER.get(cur)
    target_rank = _PROJECT_STAGE_ORDER.get(target)
    if target_rank is None:
        return False
    if cur_rank is not None and target_rank <= cur_rank:
        return False
    project.status = target
    return True


def _is_admin_user(user: User) -> bool:
    role = getattr(user, "role", "")
    role_val = role.value if hasattr(role, "value") else str(role or "")
    return role_val.strip().lower() == "admin"


def _clean_filename(filename: str | None) -> str:
    """清洗上传文件名：去目录部分与非法字符，防路径穿越与同名覆盖。"""
    import re
    import uuid

    name = Path(filename or "").name
    name = re.sub(r'[\\/:*?"<>|\s]+', "_", name)
    return name or f"upload_{uuid.uuid4().hex[:8]}"


def _has_interpret_analysis(raw_dims) -> bool:
    """判断 Analysis.dimensions 是否包含有效招标解读结果（与 /interpret/analysis 同源口径）。"""
    from services.interpret.persistence import has_valid_interpret_analysis

    return has_valid_interpret_analysis(raw_dims)


def _trimmed_len(col):
    """兼容 SQLite / PostgreSQL 的多空白剔除长度表达式（剥离 \\r、\\n、\\t、空格与全角空格）。"""
    cleaned = func.coalesce(col, "")
    for ws in ("\r", "\n", "\t", " ", "\u3000"):
        cleaned = func.replace(cleaned, ws, "")
    return func.length(func.trim(cleaned))


def _empty_workflow(has_tender_doc: bool = False) -> dict:
    return {
        "has_tender_doc": has_tender_doc,
        "has_parsed_doc": False,
        "interpret_completed": False,
        "has_outline": False,
        "total_chapters": 0,
        "generated_chapters": 0,
        "partial_chapters": 0,
        "can_enter_generate": False,
        "can_enter_export": False,
    }


async def _build_projects_workflow(db: AsyncSession, project_ids: list[str]) -> dict[str, dict]:
    """批量聚合项目三步流程真实进度（单次批量 SQL，不拉取大文本字段，避免 N+1）。"""
    if not project_ids:
        return {}

    doc_rows = (
        await db.execute(
            select(
                Document.project_id,
                func.count(Document.id),
                func.sum(
                    case(
                        (_trimmed_len(Document.parsed_content) > 0, 1),
                        else_=0,
                    )
                ),
            )
            .where(
                Document.project_id.in_(project_ids),
                Document.type == DocumentType.TENDER.value,
            )
            .group_by(Document.project_id)
        )
    ).all()
    doc_stats = {
        str(pid): (int(total or 0) > 0, int(parsed or 0) > 0)
        for pid, total, parsed in doc_rows
    }

    analysis_rows = (
        await db.execute(
            select(Analysis.project_id, Analysis.dimensions).where(
                Analysis.project_id.in_(project_ids)
            )
        )
    ).all()
    interpret_done_map = {
        str(pid): _has_interpret_analysis(dims)
        for pid, dims in analysis_rows
    }

    outline_rows = (
        await db.execute(
            select(Outline.project_id, Outline.tree).where(
                Outline.project_id.in_(project_ids)
            )
        )
    ).all()
    outline_tree_map = {
        str(pid): (
            (isinstance(tree, dict) and bool(tree.get("chapters")))
            or (isinstance(tree, list) and len(tree) > 0)
        )
        for pid, tree in outline_rows
    }

    has_body = _trimmed_len(Chapter.content) > 0
    is_partial = func.coalesce(Chapter.status, "") == "partial"
    chapter_rows = (
        await db.execute(
            select(
                Chapter.project_id,
                func.count(Chapter.id),
                func.sum(
                    case(
                        (has_body & (~is_partial), 1),
                        else_=0,
                    )
                ),
                func.sum(
                    case(
                        (has_body & is_partial, 1),
                        else_=0,
                    )
                ),
            )
            .where(Chapter.project_id.in_(project_ids))
            .group_by(Chapter.project_id)
        )
    ).all()
    chapter_stats = {
        str(pid): (int(total or 0), int(generated or 0), int(partial or 0))
        for pid, total, generated, partial in chapter_rows
    }

    result: dict[str, dict] = {}
    for pid in project_ids:
        has_tender_doc, has_parsed_doc = doc_stats.get(pid, (False, False))
        interpret_completed = interpret_done_map.get(pid, False)
        total_chapters, generated_chapters, partial_chapters = chapter_stats.get(pid, (0, 0, 0))
        has_outline = outline_tree_map.get(pid, False) or total_chapters > 0
        # 完成招标解读后解锁第 2 步；同时兼容历史已直接建大纲/章节的存量项目
        can_enter_generate = interpret_completed or has_outline or generated_chapters > 0 or partial_chapters > 0
        # 至少生成 1 个已完成（非 partial 草稿）章节正文后解锁第 3 步标书导出
        can_enter_export = can_enter_generate and generated_chapters > 0
        result[pid] = {
            "has_tender_doc": has_tender_doc,
            "has_parsed_doc": has_parsed_doc,
            "interpret_completed": interpret_completed,
            "has_outline": has_outline,
            "total_chapters": total_chapters,
            "generated_chapters": generated_chapters,
            "partial_chapters": partial_chapters,
            "can_enter_generate": can_enter_generate,
            "can_enter_export": can_enter_export,
        }
    return result


@router.get("/")
async def list_projects(
    scope: str = Query("mine", description="可见范围：mine(默认本人) / all(仅管理员全量)"),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    scope_val = (scope or "mine").strip().lower()
    if scope_val == "all":
        if not _is_admin_user(current_user):
            raise HTTPException(status_code=403, detail="仅管理员可查看全部用户项目")
        stmt = select(Project).order_by(Project.created_at.desc())
    elif scope_val in ("mine", ""):
        stmt = (
            select(Project)
            .where(Project.user_id == current_user.id)
            .order_by(Project.created_at.desc())
        )
    else:
        raise HTTPException(status_code=400, detail=f"无效的 scope 参数: {scope}")

    result = await db.execute(stmt)
    projects = result.scalars().all()
    workflow_map = await _build_projects_workflow(db, [str(p.id) for p in projects])
    return {"projects": [
        {
            "id": str(p.id),
            "name": p.name,
            "user_id": str(p.user_id) if p.user_id is not None else None,
            "status": p.status.value if isinstance(p.status, ProjectStatus) else p.status,
            "created_at": p.created_at.isoformat() if p.created_at else None,
            "workflow": workflow_map.get(str(p.id), _empty_workflow()),
        }
        for p in projects
    ]}


@router.post("/")
async def create_project(
    name: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_permission("project.create")),
    tender_file: UploadFile | None = File(None),
):
    cleaned_name = (name or "").strip()
    if not cleaned_name:
        raise HTTPException(status_code=400, detail="项目名称不能为空")
    if len(cleaned_name) > 200:
        raise HTTPException(status_code=400, detail="项目名称不能超过 200 个字符")

    file_content: bytes | None = None
    if tender_file:
        file_ext = Path(tender_file.filename).suffix.lower() if tender_file.filename else ""
        if file_ext not in ALLOWED_EXTENSIONS:
            raise HTTPException(status_code=400, detail=f"不支持的文件格式: {file_ext}")
        file_content = await tender_file.read()
        if len(file_content) > MAX_FILE_SIZE:
            raise HTTPException(status_code=413, detail=f"文件大小超过限制({MAX_FILE_SIZE // 1024 // 1024}MB)")

    project = Project(name=cleaned_name, status=ProjectStatus.CREATED.value, user_id=current_user.id)
    db.add(project)
    await db.flush()

    if tender_file and file_content is not None:
        upload_dir = get_settings().get_projects_dir() / str(project.id)
        upload_dir.mkdir(parents=True, exist_ok=True)
        safe_name = _clean_filename(tender_file.filename)
        file_path = upload_dir / f"{uuid.uuid4().hex[:8]}_{safe_name}"
        with open(file_path, "wb") as f:
            f.write(file_content)

        doc = Document(
            project_id=project.id,
            type=DocumentType.TENDER.value,
            file_path=str(file_path),
            original_name=tender_file.filename,
            file_size=len(file_content),
        )
        db.add(doc)
        await db.flush()
        project.tender_doc_id = doc.id

    await db.flush()
    return {
        "project_id": str(project.id),
        "name": project.name,
        "status": project.status if isinstance(project.status, str) else project.status.value,
        "workflow": _empty_workflow(has_tender_doc=bool(tender_file)),
    }


@router.get("/{project_id}")
async def get_project(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    result = await db.execute(select(Project).where(Project.id == project_id))
    project = result.scalar_one_or_none()
    if not project:
        raise HTTPException(status_code=404, detail="项目不存在")
    if project.user_id != current_user.id and not _is_admin_user(current_user):
        raise HTTPException(status_code=403, detail="无权访问该项目")
    workflow_map = await _build_projects_workflow(db, [str(project.id)])
    return {
        "id": str(project.id),
        "name": project.name,
        "user_id": str(project.user_id) if project.user_id is not None else None,
        "status": project.status.value if isinstance(project.status, ProjectStatus) else project.status,
        "config": project.config,
        "created_at": project.created_at.isoformat() if project.created_at else None,
        "workflow": workflow_map.get(str(project.id), _empty_workflow()),
    }


@router.patch("/{project_id}/status")
async def update_project_status(
    project_id: str,
    status: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_permission("project.update")),
):
    result = await db.execute(select(Project).where(Project.id == project_id))
    project = result.scalar_one_or_none()
    if not project:
        raise HTTPException(status_code=404, detail="项目不存在")
    if project.user_id != current_user.id and not _is_admin_user(current_user):
        raise HTTPException(status_code=403, detail="无权修改该项目")
    try:
        new_status = ProjectStatus(status).value
    except ValueError:
        raise HTTPException(status_code=400, detail=f"无效状态: {status}")

    # 只允许沿流水线前进或归档，禁止任意跳转（如 created → completed）
    current = project.status.value if isinstance(project.status, ProjectStatus) else str(project.status)
    forward_map = {
        ProjectStatus.CREATED.value: [ProjectStatus.ANALYZING.value, ProjectStatus.INTERPRETING.value,
                                      ProjectStatus.OUTLINING.value, ProjectStatus.ARCHIVED.value],
        ProjectStatus.ANALYZING.value: [ProjectStatus.INTERPRETING.value, ProjectStatus.OUTLINING.value,
                                        ProjectStatus.ARCHIVED.value],
        ProjectStatus.INTERPRETING.value: [ProjectStatus.OUTLINING.value, ProjectStatus.ARCHIVED.value],
        ProjectStatus.OUTLINING.value: [ProjectStatus.GENERATING.value, ProjectStatus.CHECKING.value,
                                        ProjectStatus.ARCHIVED.value],
        ProjectStatus.GENERATING.value: [ProjectStatus.CHECKING.value, ProjectStatus.FORMATTING.value,
                                         ProjectStatus.COMPLETED.value, ProjectStatus.ARCHIVED.value],
        ProjectStatus.CHECKING.value: [ProjectStatus.FORMATTING.value, ProjectStatus.GENERATING.value,
                                       ProjectStatus.COMPLETED.value, ProjectStatus.ARCHIVED.value],
        ProjectStatus.FORMATTING.value: [ProjectStatus.COMPLETED.value, ProjectStatus.ARCHIVED.value],
        ProjectStatus.COMPLETED.value: [ProjectStatus.ARCHIVED.value],
        ProjectStatus.ARCHIVED.value: [ProjectStatus.CREATED.value],
    }
    if current != new_status and new_status not in forward_map.get(current, []):
        raise HTTPException(
            status_code=400,
            detail=f"不允许从 {current} 跳转到 {new_status}",
        )

    wf = (await _build_projects_workflow(db, [str(project.id)])).get(str(project.id), _empty_workflow())

    target_status = new_status
    if current == ProjectStatus.ARCHIVED.value and new_status == ProjectStatus.CREATED.value:
        # 从归档态恢复时，结合真实产物与归档前状态恢复真实阶段，不一律打回 created
        cfg = dict(project.config or {}) if isinstance(project.config, dict) else {}
        prev_status = str(cfg.pop("status_before_archive", "") or "").strip()
        if wf.get("can_enter_export"):
            target_status = (
                ProjectStatus.COMPLETED.value
                if prev_status == ProjectStatus.COMPLETED.value
                else ProjectStatus.GENERATING.value
            )
        elif wf.get("has_outline"):
            target_status = ProjectStatus.OUTLINING.value
        elif wf.get("interpret_completed") or wf.get("has_parsed_doc"):
            target_status = ProjectStatus.INTERPRETING.value
        else:
            target_status = ProjectStatus.CREATED.value
        if isinstance(project.config, dict) and "status_before_archive" in project.config:
            project.config = cfg
    elif current != new_status:
        if new_status in (
            ProjectStatus.OUTLINING.value,
            ProjectStatus.GENERATING.value,
            ProjectStatus.CHECKING.value,
        ) and not wf.get("can_enter_generate"):
            raise HTTPException(
                status_code=400,
                detail="请先完成招标解读后再进入该阶段",
            )
        if new_status in (
            ProjectStatus.FORMATTING.value,
            ProjectStatus.COMPLETED.value,
        ) and not wf.get("can_enter_export"):
            raise HTTPException(
                status_code=400,
                detail="请先生成至少一个已完成章节正文后再进入该阶段",
            )
        if new_status == ProjectStatus.ARCHIVED.value:
            cfg = dict(project.config or {}) if isinstance(project.config, dict) else {}
            cfg["status_before_archive"] = current
            project.config = cfg

    project.status = target_status
    await db.flush()
    return {"project_id": str(project.id), "status": project.status, "workflow": wf}


@router.delete("/{project_id}")
async def delete_project(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_permission("project.delete")),
):
    """删除项目：先取消活跃任务并清缓存，再清理 DB 关联记录与磁盘上传/导出/检查点文件。"""
    import shutil

    result = await db.execute(select(Project).where(Project.id == project_id))
    project = result.scalar_one_or_none()
    if not project:
        raise HTTPException(status_code=404, detail="项目不存在")
    if project.user_id != current_user.id and not _is_admin_user(current_user):
        raise HTTPException(status_code=403, detail="无权删除该项目")

    # 删库前先真正取消该项目下所有活跃后台任务，并清理路由级任务映射缓存，防孤儿协程继续写库
    from core.task_manager import TaskManager

    TaskManager.instance().cancel_project_tasks(project_id)
    try:
        from services.routers import interpret as interpret_router

        interpret_router.clear_project_task_cache(project_id)
    except Exception:
        pass
    try:
        from services.routers import generate as generate_router

        generate_router.clear_project_task_cache(project_id)
    except Exception:
        pass

    from sqlalchemy import delete as sa_delete

    from services.models import Analysis, Chapter, CheckReport, Outline

    # 显式按依赖顺序删除子记录（FK 无 ondelete、relationship 无 cascade，
    # 依赖 DB 级联会 IntegrityError）；tender_doc_id 先置空避免引用悬挂
    project.tender_doc_id = None
    await db.execute(sa_delete(CheckReport).where(CheckReport.project_id == project.id))
    await db.execute(sa_delete(Chapter).where(Chapter.project_id == project.id))
    await db.execute(sa_delete(Outline).where(Outline.project_id == project.id))
    await db.execute(sa_delete(Analysis).where(Analysis.project_id == project.id))
    await db.execute(sa_delete(Document).where(Document.project_id == project.id))
    await db.delete(project)
    await db.flush()

    settings = get_settings()

    projects_root = settings.get_projects_dir().resolve()
    project_dir = (projects_root / project_id).resolve()
    # 只删除 projects 根下的项目目录，避免误删
    if projects_root in project_dir.parents and project_dir.exists():
        shutil.rmtree(project_dir, ignore_errors=True)

    exports_root = settings.get_exports_dir().resolve()
    export_dir = (exports_root / project_id).resolve()
    if exports_root in export_dir.parents and export_dir.exists():
        shutil.rmtree(export_dir, ignore_errors=True)

    checkpoints_root = settings.get_checkpoints_dir().resolve()
    for cp_candidate in (
        checkpoints_root / project_id,
        checkpoints_root / f"{project_id}.json",
        checkpoints_root / f"{project_id}.tmp",
    ):
        cp_resolved = cp_candidate.resolve()
        if checkpoints_root not in cp_resolved.parents or not cp_resolved.exists():
            continue
        if cp_resolved.is_dir():
            shutil.rmtree(cp_resolved, ignore_errors=True)
        elif cp_resolved.is_file():
            cp_resolved.unlink(missing_ok=True)

    return {"success": True, "project_id": project_id}


@router.post("/{project_id}/gate/{stage}")
async def confirm_gate(
    project_id: str,
    stage: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    from core.agent_engine.gate_keeper import GATE_DEFINITIONS, GateKeeper
    from services.models import Outline

    # 闸门状态按项目归属校验，防止对他人项目放行阶段
    await load_project_with_access(db, project_id, current_user)

    valid_stages = {g["stage"] for g in GATE_DEFINITIONS}
    if stage not in valid_stages:
        raise HTTPException(
            status_code=400,
            detail=f"未知闸门阶段: {stage}，合法值: {', '.join(sorted(valid_stages))}",
        )

    reviewer = str(
        getattr(current_user, "name", "")
        or getattr(current_user, "email", "")
        or current_user.id
    )
    gk = GateKeeper()
    try:
        gk.mark_passed(project_id, stage, reviewer)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))

    # 大纲闸门确认时同步 outlines.reviewed，让"已审核"状态在 DB 侧可见
    if stage == "outline_review":
        outline_result = await db.execute(
            select(Outline).where(Outline.project_id == project_id)
        )
        outline = outline_result.scalar_one_or_none()
        if outline:
            outline.reviewed = True
            await db.flush()

    return {"project_id": project_id, "stage": stage, "gate_passed": True}


@router.get("/{project_id}/gate")
async def list_gates(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    from core.agent_engine.gate_keeper import GateKeeper
    await load_project_with_access(db, project_id, current_user)
    gk = GateKeeper()
    passed = gk.list_passed_stages(project_id)
    gates = gk.list_gates(project_id)
    return {
        "project_id": project_id,
        "passed_stages": passed,
        "gates": gates,
    }
