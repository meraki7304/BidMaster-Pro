from __future__ import annotations

import uuid
from datetime import datetime
from pathlib import Path

from fastapi import APIRouter, Depends, File, HTTPException, Query, Request, UploadFile
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from core.settings import get_settings
from services.audit import record_audit
from services.database import get_db
from services.middleware.rbac_middleware import (
    get_current_user,
    has_permission,
    load_project_with_access,
    require_permission,
)
from services.models import Document, DocumentType, Project, ProjectStatus, User
from services.project_ops import (
    PROJECT_STAGE_ORDER as _PROJECT_STAGE_ORDER,
    advance_project_status,
    archive_project_state,
    build_projects_last_activity as _build_projects_last_activity,
    build_projects_workflow as _build_projects_workflow,
    delete_project_cascade,
    empty_workflow as _empty_workflow,
    execute_pending_disk_cleanup,
    restore_project_state,
    status_str,
)

router = APIRouter()

MAX_FILE_SIZE = 100 * 1024 * 1024
ALLOWED_EXTENSIONS = {".pdf", ".docx", ".doc", ".txt", ".wps", ".md"}


def _clean_filename(filename: str | None) -> str:
    """清洗上传文件名：去目录部分与非法字符，防路径穿越与同名覆盖。"""
    import re

    name = Path(filename or "").name
    name = re.sub(r'[\\/:*?"<>|\s]+', "_", name)
    return name or f"upload_{uuid.uuid4().hex[:8]}"


@router.get("/")
async def list_projects(
    scope: str = Query("mine", description="可见范围：mine(默认本人) / all(需 admin.projects.read 权限)"),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    scope_val = (scope or "mine").strip().lower()
    if scope_val == "all":
        if not await has_permission(db, current_user, "admin.projects.read"):
            raise HTTPException(status_code=403, detail="权限不足: 需要 admin.projects.read 才能查看全部用户项目")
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
    projects = list(result.scalars().all())
    project_ids = [str(p.id) for p in projects]
    workflow_map = await _build_projects_workflow(db, project_ids)
    activity_map = await _build_projects_last_activity(db, projects)

    owner_ids = {str(p.user_id) for p in projects if p.user_id is not None}
    owner_map: dict[str, tuple[str, str]] = {}
    if owner_ids:
        owner_rows = (
            await db.execute(
                select(User.id, User.name, User.email).where(User.id.in_(owner_ids))
            )
        ).all()
        owner_map = {
            str(uid): (str(uname or ""), str(uemail or ""))
            for uid, uname, uemail in owner_rows
        }

    projects.sort(
        key=lambda p: (
            activity_map.get(str(p.id)) or p.updated_at or p.created_at or datetime.min,
            p.created_at or datetime.min,
        ),
        reverse=True,
    )

    items = []
    for p in projects:
        pid = str(p.id)
        uid_str = str(p.user_id) if p.user_id is not None else None
        owner_name, owner_email = owner_map.get(uid_str or "", ("", ""))
        last_dt = activity_map.get(pid) or p.updated_at or p.created_at
        items.append(
            {
                "id": pid,
                "name": p.name,
                "user_id": uid_str,
                "owner_name": owner_name,
                "owner_email": owner_email,
                "status": status_str(p.status),
                "created_at": p.created_at.isoformat() if p.created_at else None,
                "updated_at": last_dt.isoformat() if last_dt else None,
                "workflow": workflow_map.get(pid, _empty_workflow()),
            }
        )

    return {"projects": items}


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
        "status": status_str(project.status),
        "workflow": _empty_workflow(has_tender_doc=bool(tender_file)),
    }


@router.get("/{project_id}")
async def get_project(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    project = await load_project_with_access(db, project_id, current_user, access="read")
    pid = str(project.id)
    workflow_map = await _build_projects_workflow(db, [pid])
    activity_map = await _build_projects_last_activity(db, [project])
    last_dt = activity_map.get(pid) or project.updated_at or project.created_at
    owner_name = ""
    owner_email = ""
    if project.user_id is not None:
        if str(project.user_id) == str(current_user.id):
            owner_name = current_user.name or ""
            owner_email = current_user.email or ""
        else:
            owner_row = (
                await db.execute(
                    select(User.name, User.email).where(User.id == project.user_id)
                )
            ).first()
            if owner_row is not None:
                owner_name = str(owner_row[0] or "")
                owner_email = str(owner_row[1] or "")
    return {
        "id": pid,
        "name": project.name,
        "user_id": str(project.user_id) if project.user_id is not None else None,
        "owner_name": owner_name,
        "owner_email": owner_email,
        "status": status_str(project.status),
        "config": project.config,
        "created_at": project.created_at.isoformat() if project.created_at else None,
        "updated_at": last_dt.isoformat() if last_dt else None,
        "workflow": workflow_map.get(pid, _empty_workflow()),
    }


@router.patch("/{project_id}/status")
async def update_project_status(
    project_id: str,
    status: str,
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_permission("project.update")),
):
    project = await load_project_with_access(db, project_id, current_user, access="write")
    try:
        new_status = ProjectStatus(status).value
    except ValueError:
        raise HTTPException(status_code=400, detail=f"无效状态: {status}")

    # 只允许沿流水线前进或归档，禁止任意跳转（如 created → completed）
    current = status_str(project.status)
    forward_map = {
        ProjectStatus.CREATED.value: [
            ProjectStatus.ANALYZING.value,
            ProjectStatus.INTERPRETING.value,
            ProjectStatus.OUTLINING.value,
            ProjectStatus.ARCHIVED.value,
        ],
        ProjectStatus.ANALYZING.value: [
            ProjectStatus.INTERPRETING.value,
            ProjectStatus.OUTLINING.value,
            ProjectStatus.ARCHIVED.value,
        ],
        ProjectStatus.INTERPRETING.value: [
            ProjectStatus.OUTLINING.value,
            ProjectStatus.ARCHIVED.value,
        ],
        ProjectStatus.OUTLINING.value: [
            ProjectStatus.GENERATING.value,
            ProjectStatus.CHECKING.value,
            ProjectStatus.ARCHIVED.value,
        ],
        ProjectStatus.GENERATING.value: [
            ProjectStatus.CHECKING.value,
            ProjectStatus.FORMATTING.value,
            ProjectStatus.COMPLETED.value,
            ProjectStatus.ARCHIVED.value,
        ],
        ProjectStatus.CHECKING.value: [
            ProjectStatus.FORMATTING.value,
            ProjectStatus.GENERATING.value,
            ProjectStatus.COMPLETED.value,
            ProjectStatus.ARCHIVED.value,
        ],
        ProjectStatus.FORMATTING.value: [
            ProjectStatus.COMPLETED.value,
            ProjectStatus.ARCHIVED.value,
        ],
        ProjectStatus.COMPLETED.value: [ProjectStatus.ARCHIVED.value],
        ProjectStatus.ARCHIVED.value: [ProjectStatus.CREATED.value],
    }
    if current != new_status and new_status not in forward_map.get(current, []):
        raise HTTPException(
            status_code=400,
            detail=f"不允许从 {current} 跳转到 {new_status}",
        )

    wf = (await _build_projects_workflow(db, [str(project.id)])).get(str(project.id), _empty_workflow())

    audit_action: str | None = None
    if current == ProjectStatus.ARCHIVED.value and new_status == ProjectStatus.CREATED.value:
        _, target_status = restore_project_state(project, wf)
        audit_action = "project.restore"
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
            _, target_status = archive_project_state(project)
            audit_action = "project.archive"
        else:
            target_status = new_status
            project.status = target_status
    else:
        target_status = current

    if audit_action:
        await record_audit(
            db,
            actor=current_user,
            request=request,
            category="project",
            action=audit_action,
            target_type="project",
            target_id=str(project.id),
            target_name=project.name or "",
            result="success",
            detail={
                "previous_status": current,
                "new_status": target_status,
                "via": "projects_router",
            },
        )

    await db.flush()
    return {"project_id": str(project.id), "status": project.status, "workflow": wf}


@router.delete("/{project_id}")
async def delete_project(
    project_id: str,
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_permission("project.delete")),
):
    """删除项目：先取消活跃任务并清缓存，再清理 DB 关联记录与磁盘上传/导出/检查点文件。"""
    project = await load_project_with_access(db, project_id, current_user, access="write")
    proj_name = project.name or ""
    owner_id = str(project.user_id)
    proj_status = status_str(project.status)

    delete_res = await delete_project_cascade(db, project, auto_cleanup_on_commit=False)

    await record_audit(
        db,
        actor=current_user,
        request=request,
        category="project",
        action="project.delete",
        target_type="project",
        target_id=str(project_id),
        target_name=proj_name,
        result="success",
        detail={
            "name": proj_name,
            "owner_id": owner_id,
            "status": proj_status,
            "chapters_count": delete_res["chapters_count"],
            "documents_count": delete_res["documents_count"],
            "freed_bytes": delete_res["freed_bytes"],
            "via": "projects_router",
        },
    )
    await db.commit()
    cleanup_res = await execute_pending_disk_cleanup(
        db,
        delete_res["cleanup_id"],
        drain_due_failed=True,
    )
    return {
        "success": True,
        "project_id": project_id,
        "freed_bytes": cleanup_res["freed_bytes"],
        "cleanup_status": cleanup_res["status"],
    }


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
    await load_project_with_access(db, project_id, current_user, access="write")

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

    await load_project_with_access(db, project_id, current_user, access="read")
    gk = GateKeeper()
    passed = gk.list_passed_stages(project_id)
    gates = gk.list_gates(project_id)
    return {
        "project_id": project_id,
        "passed_stages": passed,
        "gates": gates,
    }
