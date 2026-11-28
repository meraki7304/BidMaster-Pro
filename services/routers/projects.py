from __future__ import annotations

import uuid
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, UploadFile, File
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select

from core.settings import get_settings
from services.database import get_db
from services.models import Project, ProjectStatus, Document, DocumentType, User
from services.middleware.rbac_middleware import get_current_user, require_permission, load_project_with_access

router = APIRouter()

MAX_FILE_SIZE = 100 * 1024 * 1024
ALLOWED_EXTENSIONS = {".pdf", ".docx", ".doc", ".txt", ".wps", ".md"}


def _clean_filename(filename: str | None) -> str:
    """清洗上传文件名：去目录部分与非法字符，防路径穿越与同名覆盖。"""
    import re
    import uuid

    name = Path(filename or "").name
    name = re.sub(r'[\\/:*?"<>|\s]+', "_", name)
    return name or f"upload_{uuid.uuid4().hex[:8]}"


@router.get("/")
async def list_projects(
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    result = await db.execute(
        select(Project)
        .where(Project.user_id == current_user.id)
        .order_by(Project.created_at.desc())
    )
    projects = result.scalars().all()
    return {"projects": [
        {
            "id": str(p.id),
            "name": p.name,
            "status": p.status.value if isinstance(p.status, ProjectStatus) else p.status,
            "created_at": p.created_at.isoformat() if p.created_at else None,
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
    project = Project(name=name, status=ProjectStatus.CREATED.value, user_id=current_user.id)
    db.add(project)
    await db.flush()

    if tender_file:
        file_ext = Path(tender_file.filename).suffix.lower() if tender_file.filename else ""
        if file_ext not in ALLOWED_EXTENSIONS:
            raise HTTPException(status_code=400, detail=f"不支持的文件格式: {file_ext}")
        upload_dir = get_settings().get_projects_dir() / str(project.id)
        upload_dir.mkdir(parents=True, exist_ok=True)
        safe_name = _clean_filename(tender_file.filename)
        file_path = upload_dir / f"{uuid.uuid4().hex[:8]}_{safe_name}"
        content = await tender_file.read()
        if len(content) > MAX_FILE_SIZE:
            raise HTTPException(status_code=400, detail=f"文件大小超过限制({MAX_FILE_SIZE // 1024 // 1024}MB)")
        with open(file_path, "wb") as f:
            f.write(content)

        doc = Document(
            project_id=project.id,
            type=DocumentType.TENDER.value,
            file_path=str(file_path),
            original_name=tender_file.filename,
            file_size=len(content),
        )
        db.add(doc)
        await db.flush()
        project.tender_doc_id = doc.id

    await db.flush()
    return {
        "project_id": str(project.id),
        "name": project.name,
        "status": project.status if isinstance(project.status, str) else project.status.value,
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
    if project.user_id != current_user.id and current_user.role != "admin":
        raise HTTPException(status_code=403, detail="无权访问该项目")
    return {
        "id": str(project.id),
        "name": project.name,
        "status": project.status.value if isinstance(project.status, ProjectStatus) else project.status,
        "config": project.config,
        "created_at": project.created_at.isoformat() if project.created_at else None,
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
    if project.user_id != current_user.id and current_user.role != "admin":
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
                                         ProjectStatus.ARCHIVED.value],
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
    project.status = new_status
    await db.flush()
    return {"project_id": str(project.id), "status": project.status}


@router.delete("/{project_id}")
async def delete_project(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_permission("project.delete")),
):
    """删除项目：清理 DB 关联记录（级联）与磁盘上传目录。"""
    import shutil

    result = await db.execute(select(Project).where(Project.id == project_id))
    project = result.scalar_one_or_none()
    if not project:
        raise HTTPException(status_code=404, detail="项目不存在")
    if project.user_id != current_user.id and current_user.role != "admin":
        raise HTTPException(status_code=403, detail="无权删除该项目")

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

    projects_root = get_settings().get_projects_dir().resolve()
    project_dir = (projects_root / project_id).resolve()
    # 只删除 projects 根下的项目目录，避免误删
    if projects_root in project_dir.parents and project_dir.exists():
        shutil.rmtree(project_dir, ignore_errors=True)

    return {"success": True, "project_id": project_id}


@router.post("/{project_id}/gate/{stage}")
async def confirm_gate(
    project_id: str,
    stage: str,
    reviewer: str = "user",
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    from core.agent_engine.gate_keeper import GateKeeper
    from services.models import Outline

    # 闸门状态按项目归属校验，防止对他人项目放行阶段
    await load_project_with_access(db, project_id, current_user)

    gk = GateKeeper()
    gk.mark_passed(project_id, stage, reviewer)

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
