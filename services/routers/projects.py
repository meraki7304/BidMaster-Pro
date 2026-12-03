from __future__ import annotations

import errno
import hashlib
import logging
import os
import shutil
import uuid
from datetime import datetime
from pathlib import Path
from typing import Sequence

from fastapi import APIRouter, Body, Depends, File, HTTPException, Query, Request, UploadFile
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from core.settings import get_settings
from services.audit import record_audit
from services.database import get_db
from services.middleware.rbac_middleware import (
    get_current_user,
    has_permission,
    load_project_with_access,
    require_any_permission,
    require_permission,
)
from services.models import Document, DocumentType, Project, ProjectStatus, User
from services.project_ops import (
    PROJECT_STAGE_ORDER as _PROJECT_STAGE_ORDER,
    advance_project_status,
    archive_project_state,
    build_projects_last_activity as _build_projects_last_activity,
    build_projects_workflow as _build_projects_workflow,
    clone_project_records,
    delete_project_cascade,
    empty_workflow as _empty_workflow,
    execute_pending_disk_cleanup,
    restore_project_state,
    status_str,
    sync_project_name_in_config,
)

logger = logging.getLogger(__name__)
router = APIRouter()

MAX_FILE_SIZE = 100 * 1024 * 1024
UPLOAD_CHUNK_SIZE = 1024 * 1024
ALLOWED_EXTENSIONS = {".pdf", ".docx", ".doc", ".txt", ".wps", ".md"}
STAGING_SUBDIR = "_staging"
_OWNER_QUERY_CHUNK_SIZE = 500
_MAX_PROJECT_NAME_LEN = 200


class ProjectUpdateRequest(BaseModel):
    name: str | None = None


class ProjectCloneRequest(BaseModel):
    name: str | None = None
    include_outline: bool = True
    include_chapter_content: bool = False


def _validate_project_name(raw_name: str | None) -> str:
    cleaned = (raw_name or "").strip()
    if not cleaned:
        raise HTTPException(status_code=400, detail="项目名称不能为空")
    if len(cleaned) > _MAX_PROJECT_NAME_LEN:
        raise HTTPException(
            status_code=400,
            detail=f"项目名称不能超过 {_MAX_PROJECT_NAME_LEN} 个字符",
        )
    return cleaned


def _build_default_clone_name(source_name: str | None) -> str:
    suffix = " - 副本"
    base = (source_name or "").strip() or "未命名项目"
    max_base_len = max(1, _MAX_PROJECT_NAME_LEN - len(suffix))
    return f"{base[:max_base_len]}{suffix}"


async def _resolve_owner_display(
    db: AsyncSession,
    project: Project,
    current_user: User,
) -> tuple[str, str]:
    if project.user_id is None:
        return "", ""
    if str(project.user_id) == str(current_user.id):
        return current_user.name or "", current_user.email or ""
    owner_row = (
        await db.execute(
            select(User.name, User.email).where(User.id == project.user_id)
        )
    ).first()
    if owner_row is None:
        return "", ""
    return str(owner_row[0] or ""), str(owner_row[1] or "")


def _clean_filename(filename: str | None) -> str:
    """清洗上传文件名：去目录部分与非法字符，防路径穿越与同名覆盖。"""
    import re

    name = Path(filename or "").name
    name = re.sub(r'[\\/:*?"<>|\s]+', "_", name)
    return name or f"upload_{uuid.uuid4().hex[:8]}"


def _normalize_upload_filename(raw_filename: str | None) -> str:
    cleaned = (raw_filename or "").strip().replace("\\", "/")
    name = Path(cleaned).name.strip() if cleaned else ""
    if not name or name in (".", ".."):
        raise HTTPException(status_code=400, detail="上传文件名不能为空或非法")
    return name


def _format_size_limit(max_file_size: int) -> str:
    if max_file_size >= 1024 * 1024:
        return f"{max_file_size // 1024 // 1024}MB"
    return f"{max_file_size}B"


def _get_staging_root() -> Path:
    return (get_settings().get_uploads_dir() / STAGING_SUBDIR).resolve()


def _cleanup_staging_dir(batch_staging_dir: Path | None, staging_root: Path | None) -> None:
    if batch_staging_dir is None or staging_root is None:
        return
    try:
        resolved_root = staging_root.resolve()
        resolved_batch = batch_staging_dir.resolve()
        if resolved_root in resolved_batch.parents and resolved_batch.exists():
            shutil.rmtree(resolved_batch)
    except Exception as exc:
        logger.warning("[项目上传暂存清理] 清理暂存目录失败(%s): %s", batch_staging_dir, exc)
    try:
        if staging_root.exists() and not any(staging_root.iterdir()):
            staging_root.rmdir()
    except OSError:
        pass


def _unlink_project_files(file_paths: Sequence[str | Path | None]) -> None:
    projects_root = get_settings().get_projects_dir().resolve()
    for raw_path in file_paths:
        if not raw_path:
            continue
        try:
            fp = Path(raw_path).resolve()
            if projects_root in fp.parents and fp.is_file():
                fp.unlink(missing_ok=True)
        except Exception as exc:
            logger.warning("[项目文档清理] 清理磁盘文件失败(%s): %s", raw_path, exc)


def _cleanup_empty_project_dir(upload_dir: Path | None) -> None:
    if upload_dir is None:
        return
    try:
        projects_root = get_settings().get_projects_dir().resolve()
        resolved_dir = upload_dir.resolve()
        if projects_root in resolved_dir.parents and resolved_dir.is_dir():
            if not any(resolved_dir.iterdir()):
                resolved_dir.rmdir()
    except OSError:
        pass


def _place_staged_file(staged_path: Path, dest_path: Path) -> None:
    """将暂存文件原子搬迁至正式项目目录；跨文件系统时先写临时文件再原子替换。"""
    try:
        os.replace(staged_path, dest_path)
        return
    except OSError as exc:
        if exc.errno != errno.EXDEV:
            raise

    part_path = dest_path.with_name(f".{dest_path.name}.{uuid.uuid4().hex[:8]}.part")
    try:
        shutil.copy2(staged_path, part_path)
        os.replace(part_path, dest_path)
    except BaseException:
        try:
            part_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise
    else:
        try:
            staged_path.unlink(missing_ok=True)
        except OSError:
            pass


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

    owner_ids = list({str(p.user_id) for p in projects if p.user_id is not None})
    owner_map: dict[str, tuple[str, str]] = {}
    if owner_ids:
        for i in range(0, len(owner_ids), _OWNER_QUERY_CHUNK_SIZE):
            chunk = owner_ids[i : i + _OWNER_QUERY_CHUNK_SIZE]
            owner_rows = (
                await db.execute(
                    select(User.id, User.name, User.email).where(User.id.in_(chunk))
                )
            ).all()
            for uid, uname, uemail in owner_rows:
                owner_map[str(uid)] = (str(uname or ""), str(uemail or ""))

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

    staging_root: Path | None = None
    batch_staging_dir: Path | None = None
    staged_path: Path | None = None
    orig_name: str = ""
    safe_name: str = ""
    staged_size: int = 0
    content_sha256: str = ""

    max_file_size = MAX_FILE_SIZE
    chunk_size = UPLOAD_CHUNK_SIZE

    try:
        # 阶段 1：预检并写入独立暂存区（未触碰数据库与正式项目目录）
        if tender_file is not None:
            orig_name = _normalize_upload_filename(tender_file.filename)
            file_ext = Path(orig_name).suffix.lower()
            if file_ext not in ALLOWED_EXTENSIONS:
                raise HTTPException(status_code=400, detail=f"不支持的文件格式: {file_ext}")

            staging_root = _get_staging_root()
            batch_staging_dir = staging_root / f"project_{uuid.uuid4().hex}"
            batch_staging_dir.mkdir(parents=True, exist_ok=True)
            safe_name = _clean_filename(orig_name)
            staged_path = batch_staging_dir / f"0000_{uuid.uuid4().hex[:8]}_{safe_name}"

            read_size = max(1, min(chunk_size, max_file_size + 1))
            hasher = hashlib.sha256()
            with open(staged_path, "wb") as out_f:
                while True:
                    chunk = await tender_file.read(read_size)
                    if not chunk:
                        break
                    staged_size += len(chunk)
                    if staged_size > max_file_size:
                        raise HTTPException(
                            status_code=413,
                            detail=f"文件大小超过限制({_format_size_limit(max_file_size)})",
                        )
                    out_f.write(chunk)
                    hasher.update(chunk)

            if staged_size == 0:
                raise HTTPException(
                    status_code=400,
                    detail=f"文件内容为空，请重新选择文件: {orig_name}",
                )
            content_sha256 = hasher.hexdigest()

        # 阶段 2：创建项目、受控搬迁附件并显式提交；任一步骤异常则全量回滚且清理磁盘
        upload_dir: Path | None = None
        upload_dir_existed = False
        newly_placed_paths: list[Path] = []
        project_id_str = ""
        resp_name = cleaned_name
        resp_status = ProjectStatus.CREATED.value

        try:
            project = Project(
                name=cleaned_name,
                status=ProjectStatus.CREATED.value,
                user_id=current_user.id,
            )
            db.add(project)
            await db.flush()
            project_id_str = str(project.id)

            if tender_file is not None and staged_path is not None:
                upload_dir = get_settings().get_projects_dir() / project_id_str
                upload_dir_existed = upload_dir.exists()
                upload_dir.mkdir(parents=True, exist_ok=True)
                file_path = upload_dir / f"{uuid.uuid4().hex[:8]}_{safe_name}"
                while file_path.exists():
                    file_path = upload_dir / f"{uuid.uuid4().hex}_{safe_name}"
                newly_placed_paths.append(file_path)
                _place_staged_file(staged_path, file_path)

                doc = Document(
                    project_id=project.id,
                    type=DocumentType.TENDER.value,
                    file_path=str(file_path),
                    original_name=orig_name,
                    file_size=staged_size,
                    doc_metadata={"content_sha256": content_sha256},
                )
                db.add(doc)
                await db.flush()
                project.tender_doc_id = doc.id

            await db.flush()
            resp_name = project.name
            resp_status = status_str(project.status)
            await db.commit()
        except BaseException:
            try:
                await db.rollback()
            except Exception as rollback_exc:
                logger.warning(
                    "[创建项目回滚] 数据库回滚失败(project=%s): %s",
                    project_id_str or cleaned_name,
                    rollback_exc,
                )
            _unlink_project_files(newly_placed_paths)
            if not upload_dir_existed:
                _cleanup_empty_project_dir(upload_dir)
            raise
    finally:
        _cleanup_staging_dir(batch_staging_dir, staging_root)

    return {
        "project_id": project_id_str,
        "name": resp_name,
        "status": resp_status,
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
    owner_name, owner_email = await _resolve_owner_display(db, project, current_user)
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


@router.patch("/{project_id}")
async def update_project(
    project_id: str,
    request: Request,
    payload: ProjectUpdateRequest | None = Body(default=None),
    name: str | None = Query(default=None, description="新项目名称（1~200 字符）"),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(
        require_any_permission("project.update", "project.write", "project.create")
    ),
):
    """重命名项目：校验写权限与合法长度，协调未自定义的封面/默认水印并记录审计日志。"""
    project = await load_project_with_access(db, project_id, current_user, access="write")
    raw_name = payload.name if (payload is not None and payload.name is not None) else name
    cleaned_name = _validate_project_name(raw_name)

    old_name = str(project.name or "")
    if cleaned_name != old_name:
        project.name = cleaned_name
        project.updated_at = datetime.now()
        config_synced = sync_project_name_in_config(project, old_name, cleaned_name)
        await record_audit(
            db,
            actor=current_user,
            request=request,
            category="project",
            action="project.rename",
            target_type="project",
            target_id=str(project.id),
            target_name=cleaned_name,
            result="success",
            detail={
                "old_name": old_name,
                "new_name": cleaned_name,
                "config_synced": config_synced,
                "via": "projects_router",
            },
        )
        await db.commit()

    pid = str(project.id)
    workflow_map = await _build_projects_workflow(db, [pid])
    activity_map = await _build_projects_last_activity(db, [project])
    last_dt = activity_map.get(pid) or project.updated_at or project.created_at
    owner_name, owner_email = await _resolve_owner_display(db, project, current_user)
    return {
        "id": pid,
        "project_id": pid,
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


@router.post("/{project_id}/clone")
async def clone_project(
    project_id: str,
    request: Request,
    payload: ProjectCloneRequest | None = Body(default=None),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_permission("project.create")),
):
    """克隆复用历史项目：复制大纲、企业档案绑定、排版模板/封面/水印及可选章节正文与补充素材。"""
    source = await load_project_with_access(db, project_id, current_user, access="read")
    req = payload or ProjectCloneRequest()

    raw_name = req.name
    if raw_name is None or not str(raw_name).strip():
        cleaned_name = _build_default_clone_name(source.name)
    else:
        cleaned_name = _validate_project_name(raw_name)

    include_outline = bool(req.include_outline)
    include_chapter_content = include_outline and bool(req.include_chapter_content)

    clone_res = await clone_project_records(
        db,
        source,
        owner_user_id=str(current_user.id),
        new_name=cleaned_name,
        include_outline=include_outline,
        include_chapter_content=include_chapter_content,
    )
    new_project: Project = clone_res["project"]
    new_pid = str(new_project.id)

    await record_audit(
        db,
        actor=current_user,
        request=request,
        category="project",
        action="project.clone",
        target_type="project",
        target_id=new_pid,
        target_name=new_project.name or "",
        result="success",
        detail={
            "source_project_id": str(source.id),
            "source_project_name": source.name or "",
            "new_project_id": new_pid,
            "new_project_name": new_project.name or "",
            "include_outline": include_outline,
            "include_chapter_content": include_chapter_content,
            "cloned_chapters_count": clone_res["cloned_chapters_count"],
            "cloned_content_chapters_count": clone_res["cloned_content_chapters_count"],
            "cloned_supplements_count": clone_res["cloned_supplements_count"],
            "status": status_str(new_project.status),
            "via": "projects_router",
        },
    )
    await db.commit()

    workflow_map = await _build_projects_workflow(db, [new_pid])
    return {
        "id": new_pid,
        "project_id": new_pid,
        "name": new_project.name,
        "user_id": str(new_project.user_id) if new_project.user_id is not None else None,
        "owner_name": current_user.name or "",
        "owner_email": current_user.email or "",
        "status": status_str(new_project.status),
        "config": new_project.config,
        "created_at": new_project.created_at.isoformat() if new_project.created_at else None,
        "updated_at": (
            new_project.updated_at.isoformat()
            if new_project.updated_at
            else (new_project.created_at.isoformat() if new_project.created_at else None)
        ),
        "workflow": workflow_map.get(new_pid, _empty_workflow()),
        "cloned_from": str(source.id),
        "cloned_chapters_count": clone_res["cloned_chapters_count"],
        "cloned_content_chapters_count": clone_res["cloned_content_chapters_count"],
        "cloned_supplements_count": clone_res["cloned_supplements_count"],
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
