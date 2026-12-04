from __future__ import annotations

import asyncio
import hashlib
import json
import os
import re
import shutil
import sys
import tempfile
import time
import uuid
from pathlib import Path
from typing import Any, Callable

from fastapi import APIRouter, Depends, UploadFile, File, HTTPException, Query, Request
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from core.settings import REPO_ROOT, get_bundle_root, get_settings
from core.task_manager import AsyncTask, TaskConcurrencyLimitError, TaskManager
from services.database import async_session, get_db
from services.middleware.rbac_middleware import (
    get_current_user,
    has_permission,
    load_project_with_access,
    require_permission,
)
from services.models import Chapter, User
from services.llm_factory import get_llm_gateway
from core.skill_engine.base import SkillContext

router = APIRouter(dependencies=[Depends(get_current_user)])

MAX_FILE_SIZE = 100 * 1024 * 1024

WORD_STANDALONE_TASK_TYPES: set[str] = {"doc_format", "doc_revision"}
WORD_PROJECT_CHECK_TASK_TYPES: set[str] = {"project_format_check"}
DEFAULT_WORD_TASK_MAX_CONCURRENT = 3
WORD_TASK_BUSY_CODE = "WORD_TASK_BUSY"


def get_word_task_max_concurrent() -> int:
    """获取单用户 Word 异步任务并发上限（可通过 BMP_WORD_TASK_MAX_CONCURRENT 配置，最小为 1）。"""
    raw = (os.getenv("BMP_WORD_TASK_MAX_CONCURRENT") or "").strip()
    if raw:
        try:
            parsed = int(raw)
            if parsed >= 1:
                return parsed
        except ValueError:
            pass
    return DEFAULT_WORD_TASK_MAX_CONCURRENT


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _normalize_doc_format_mode(mode: str | None) -> str:
    raw = str(mode or "format").strip().lower()
    if raw in ("format", "check", "diff", "beautify"):
        return raw
    return "format"


def build_word_task_dedup_key(
    *,
    user_id: str,
    operation: str,
    content_hashes: dict[str, str],
    template: str = "",
    project_id: str | None = None,
    params: dict[str, Any] | None = None,
) -> str:
    """构建确定性的 Word 异步任务去重键。

    仅当用户、项目（如适用）、操作类型、文件内容 SHA-256、规范化模板与业务参数完全一致时，
    才生成相同的去重键，杜绝不同文件/操作/模板/参数之间串单复用。
    """
    normalized_op = str(operation or "").strip().lower() or "format"
    normalized_params: dict[str, Any] = {}
    for key, val in (params or {}).items():
        if val is None:
            continue
        normalized_params[str(key)] = val.strip() if isinstance(val, str) else val

    payload = {
        "v": 1,
        "user_id": str(user_id or "").strip(),
        "project_id": str(project_id or "").strip(),
        "operation": normalized_op,
        "content_hashes": {str(k): str(v) for k, v in sorted(content_hashes.items())},
        "template": str(template or "").strip(),
        "params": normalized_params,
    }
    serialized = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    digest = hashlib.sha256(serialized.encode("utf-8")).hexdigest()
    return f"word:{normalized_op}:{digest}"


async def _compute_project_check_snapshot_hash(db: AsyncSession, project: Any) -> str:
    """计算项目当前章节内容与封面配置的确定性内容指纹。"""
    ch_res = await db.execute(
        select(Chapter)
        .where(Chapter.project_id == project.id)
        .order_by(Chapter.sort_order, Chapter.id)
    )
    chapters = list(ch_res.scalars().all())
    snapshot = {
        "project_name": str(getattr(project, "name", "") or ""),
        "config": getattr(project, "config", None) if isinstance(getattr(project, "config", None), dict) else {},
        "chapters": [
            {
                "id": str(ch.id),
                "title": str(ch.title or ""),
                "content": str(ch.content or ""),
                "status": str(ch.status or ""),
                "sort_order": int(ch.sort_order or 0),
            }
            for ch in chapters
        ],
    }
    serialized = json.dumps(snapshot, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(serialized.encode("utf-8")).hexdigest()


def _build_word_task_busy_response(exc: TaskConcurrencyLimitError) -> JSONResponse:
    """将并发上限异常转为结构化 HTTP 409 忙碌响应，附带当前运行中任务摘要。"""
    now = time.monotonic()
    active_summaries: list[dict[str, Any]] = []
    for task in exc.active_tasks:
        meta = task.meta or {}
        elapsed = round(now - task.started_at, 1) if task.started_at else 0.0
        active_summaries.append(
            {
                "task_id": task.task_id,
                "task_type": task.task_type,
                "operation": meta.get("operation") or meta.get("tool") or task.task_type,
                "tool": meta.get("tool") or meta.get("operation") or task.task_type,
                "filename": meta.get("filename") or "",
                "template": meta.get("template") or "",
                "project_id": task.project_id,
                "status": task.status.value,
                "progress": task.progress,
                "progress_message": task.progress_message,
                "elapsed_seconds": elapsed,
            }
        )
    return JSONResponse(
        status_code=409,
        content={
            "detail": exc.message,
            "code": exc.code,
            "max_concurrent": exc.max_concurrent,
            "active_count": len(active_summaries),
            "active_tasks": active_summaries,
        },
    )


async def _submit_word_async_task(
    *,
    task_type: str,
    operation: str,
    coro_fn: Callable[..., Any],
    dedup_key: str,
    owner_id: str,
    project_id: str | None = None,
    projectless_only: bool = True,
    meta: dict[str, Any] | None = None,
    concurrency_task_types: set[str] | None = None,
    prepare_fn: Callable[[], dict[str, Any]] | None = None,
    **coro_kwargs: Any,
) -> dict[str, Any] | JSONResponse:
    """统一提交带精确去重键与并发上限保护的 Word 异步任务。"""
    tm = TaskManager.instance()
    max_concurrent = get_word_task_max_concurrent()
    task_meta = dict(meta) if meta else {}
    task_meta["operation"] = operation
    task_meta["dedup_key"] = dedup_key
    try:
        bg_task, reused = await tm.submit_deduplicated(
            task_type,
            coro_fn,
            dedup_key=dedup_key,
            pass_task=True,
            owner_id=owner_id,
            project_id=project_id,
            meta=task_meta,
            dedup_task_types={task_type},
            projectless_only=projectless_only,
            max_concurrent=max_concurrent,
            concurrency_task_types=concurrency_task_types or {task_type},
            concurrency_projectless_only=projectless_only,
            concurrency_scope_project_id=None,
            concurrency_code=WORD_TASK_BUSY_CODE,
            concurrency_message=(
                f"当前已有其他 Word 处理任务正在执行（单用户并发上限 {max_concurrent} 个），"
                "请等待当前任务完成或取消后再提交新任务"
            ),
            prepare_fn=prepare_fn,
            **coro_kwargs,
        )
    except TaskConcurrencyLimitError as exc:
        return _build_word_task_busy_response(exc)

    return {
        "task_id": bg_task.task_id,
        "task_type": bg_task.task_type,
        "operation": operation,
        "status": bg_task.status.value,
        "already_running": reused,
    }


_DOCX_ZIP_MAGICS: tuple[bytes, ...] = (b"PK\x03\x04", b"PK\x05\x06", b"PK\x07\x08")


async def _read_upload_limited(file: UploadFile, max_size: int | None = None) -> bytes:
    """读取上传文件并执行上限校验，防止超大文件耗尽内存或磁盘。"""
    limit = MAX_FILE_SIZE if max_size is None else max_size
    content = await file.read()
    if len(content) > limit:
        raise HTTPException(
            status_code=413,
            detail=f"文件大小超过限制({limit // 1024 // 1024}MB)",
        )
    return content


def _validate_docx_upload(filename: str | None, content: bytes, label: str = "上传文件") -> str:
    """前置校验上传文件必须为合法 .docx（扩展名 + ZIP 魔数），避免向磁盘落盘非法文件或触发底层异常。"""
    orig_name = (filename or "").strip()
    ext = Path(orig_name).suffix.lower() if orig_name else ""
    if ext != ".docx":
        raise HTTPException(
            status_code=400,
            detail=f"{label}仅支持 .docx 格式（Word 2007+），请先将 .doc/.wps/.pdf 等文件另存为 .docx 后再试",
        )
    if not content or len(content) < 4 or content[:4] not in _DOCX_ZIP_MAGICS:
        raise HTTPException(
            status_code=400,
            detail=f"{label}不是有效的 .docx 文档（文件可能已损坏或仅修改了扩展名），请检查后重试",
        )
    return orig_name


async def _get_format_llm(db: AsyncSession):
    """接入 C1 Agent 级模型配置与停用拦截（未落地前安全回退默认网关）。"""
    try:
        from services.llm_factory import get_agent_llm

        return await get_agent_llm("format", db, fallback_gateway=get_llm_gateway())
    except ImportError:
        return get_llm_gateway()


async def _get_export_llm(db: AsyncSession):
    """获取导出环节智能体模型（用于 AI 分册编排等导出侧辅助决策）。"""
    try:
        from services.llm_factory import get_agent_llm

        return await get_agent_llm("export", db, fallback_gateway=get_llm_gateway())
    except ImportError:
        return get_llm_gateway()


class BidCoverPayload(BaseModel):
    bidder_name: str | None = None
    legal_rep: str | None = None
    authorized_rep: str | None = None
    bid_date: str | None = None
    lot_no: str | None = None
    project_code: str | None = None
    copy_type: str | None = None


class ExportTemplatePayload(BaseModel):
    template: str


class ProjectFormatCheckPayload(BaseModel):
    template: str | None = None
    copy_type: str | None = None


class VolumeGroupItem(BaseModel):
    title: str = ""
    chapter_ids: list[str]
    reason: str | None = None


class PlanVolumesPayload(BaseModel):
    user_instruction: str | None = None
    target_volume_count: int | None = None
    template: str | None = None
    current_volume_groups: list[VolumeGroupItem] | None = None


class SaveVolumePlanPayload(BaseModel):
    volume_groups: list[VolumeGroupItem]
    origin: str = "custom"
    basis_summary: str | None = None
    is_refinement: bool = False
    applied_tender_requirements: bool = False
    applied_user_instruction: bool = False
    warnings: list[str] | None = None
    template_recommendation: dict[str, Any] | None = None


class ExportVolumesPayload(BaseModel):
    template: str = "通用标准标书"
    include_pdf: bool = False
    copy_type: str | None = None
    company_profile_id: str | None = None
    enable_watermark: bool | None = None
    watermark_text: str | None = None
    allow_expired_certs: bool = False
    is_draft: bool = False
    export_version: str | None = None
    volume_groups: list[VolumeGroupItem] | None = None


class PackageProjectPayload(BaseModel):
    template: str | None = None
    include_pdf: bool | None = None
    split_volumes: bool | None = None
    copy_type: str | None = None
    company_profile_id: str | None = None
    enable_watermark: bool | None = None
    watermark_text: str | None = None
    allow_expired_certs: bool | None = None
    is_draft: bool | None = None
    export_version: str | None = None
    volume_groups: list[VolumeGroupItem] | None = None


class FormatIteratePayload(BaseModel):
    source_file_name: str
    action: str | None = None
    mode: str | None = None
    template: str | None = "通用标准标书"
    style_overrides: dict[str, Any] | str | None = None
    original_file_name: str | None = None
    author: str | None = None
    apply_format_before_pdf: bool | None = None


_ITERATE_ALLOWED_ACTIONS: frozenset[str] = frozenset(
    {"format", "beautify", "check", "diff", "pdf", "revision"}
)
_RE_INTERNAL_PREFIX = re.compile(
    r"^(?:(?:iter_)?(?:format|check|diff|beautify|pdf|rev_orig|rev_new|rev_out|rev)_[0-9a-f]{12}_)+"
)
_RE_OUTPUT_SUFFIX = re.compile(r"(?:_(?:formatted|beautified|revised))+$")


def _parse_style_overrides_param(raw: str | dict[str, Any] | None) -> dict[str, Any]:
    """解析并校验可选的版式局部微调参数（非法 JSON 或越界数值统一返回 HTTP 400）。"""
    from services.format.skills.docx_format_skill import validate_and_normalize_style_overrides

    if raw is None or raw == "":
        return {}
    try:
        return validate_and_normalize_style_overrides(raw)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


async def _extract_style_overrides(query_value: str | None, request: Request) -> dict[str, Any]:
    """优先读取 Query 参数，兼容 multipart Form 字段传递 style_overrides。"""
    raw: Any = query_value
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        try:
            form = await request.form()
            form_val = form.get("style_overrides")
            if isinstance(form_val, str) and form_val.strip():
                raw = form_val
        except Exception:
            pass
    return _parse_style_overrides_param(raw)


def _normalize_iterate_action(action: str | None, mode: str | None = None) -> str:
    raw = str(action or mode or "format").strip().lower()
    if raw not in _ITERATE_ALLOWED_ACTIONS:
        raise HTTPException(
            status_code=400,
            detail="不支持的迭代操作类型，仅支持 format / beautify / check / diff / pdf / revision",
        )
    return raw


def _get_upload_dir(*, ensure: bool = False) -> Path:
    """动态解析排版上传目录，避免在模块导入期向只读安装目录执行 mkdir。"""
    upload_dir = (get_settings().get_uploads_dir() / "formatted").resolve()
    if ensure:
        upload_dir.mkdir(parents=True, exist_ok=True)
    return upload_dir


def _get_export_dir(*, ensure: bool = False) -> Path:
    """动态解析导出目录。"""
    export_dir = get_settings().get_exports_dir().resolve()
    if ensure:
        export_dir.mkdir(parents=True, exist_ok=True)
    return export_dir


def _get_builtin_template_dir() -> Path:
    return (get_bundle_root() / "templates").resolve()


def _get_custom_template_dir(*, ensure: bool = False) -> Path:
    """自定义模板可写目录：源码开发态沿用仓库 templates/，打包或自定义 uploads_dir 时落到可写目录。"""
    uploads_dir = get_settings().get_uploads_dir().resolve()
    default_uploads = (REPO_ROOT / "uploads").resolve()
    if uploads_dir == default_uploads and not getattr(sys, "_MEIPASS", None):
        target = _get_builtin_template_dir()
    else:
        target = (uploads_dir / "templates").resolve()
    if ensure:
        target.mkdir(parents=True, exist_ok=True)
    return target


def _clean_user_dir_segment(user_id: str) -> str:
    uid = str(user_id or "").strip()
    if not uid or "/" in uid or "\\" in uid or ".." in uid or uid in (".", "..") or "\x00" in uid:
        raise HTTPException(status_code=400, detail="非法用户标识")
    return uid


def _get_user_upload_dir(user_id: str, *, ensure: bool = False) -> Path:
    """用户隔离的独立排版上传/输出目录：uploads/formatted/{user_id}/。"""
    uid = _clean_user_dir_segment(user_id)
    target = (_get_upload_dir() / uid).resolve()
    if ensure:
        target.mkdir(parents=True, exist_ok=True)
    return target


def _get_standalone_export_dir(user_id: str, *, ensure: bool = False) -> Path:
    """用户隔离的独立 PDF 导出目录：exports/_standalone/{user_id}/。"""
    uid = _clean_user_dir_segment(user_id)
    target = (_get_export_dir() / "_standalone" / uid).resolve()
    if ensure:
        target.mkdir(parents=True, exist_ok=True)
    return target


def _safe_upload_path(filename: str, prefix: str = "", user_id: str | None = None) -> Path:
    """清洗上传文件名并加随机唯一前缀，防路径穿越与并发同名覆盖。"""
    name = Path(filename).name  # 去掉任何目录部分
    name = re.sub(r'[\\/:*?"<>|\s]+', "_", name) or "upload.docx"
    base_dir = _get_user_upload_dir(user_id, ensure=True) if user_id else _get_upload_dir(ensure=True)
    return base_dir / f"{prefix}{uuid.uuid4().hex[:12]}_{name}"


def _clean_display_stem(filename: str, default_stem: str = "document") -> str:
    """去掉系统内部随机前缀与重复产出后缀，保留可读的基础文档名。"""
    base = Path(filename or "").name
    stem = Path(base).stem if base else default_stem
    stem = _RE_INTERNAL_PREFIX.sub("", stem)
    stem = _RE_OUTPUT_SUFFIX.sub("", stem)
    stem = re.sub(r'[\\/:*?"<>|\s]+', "_", stem).strip("_")
    return stem or default_stem


def _safe_iter_output_path(
    source_name: str,
    *,
    prefix: str,
    suffix: str = ".docx",
    user_id: str,
) -> Path:
    """为每一轮接力产物分配独立唯一文件，避免覆盖历史轮次或拼接冗长后缀。"""
    clean_stem = _clean_display_stem(source_name)
    base_dir = _get_user_upload_dir(user_id, ensure=True)
    return base_dir / f"{prefix}{uuid.uuid4().hex[:12]}_{clean_stem}{suffix}"


def _get_user_controlled_docx_dirs(user_id: str) -> list[Path]:
    """列出当前用户受控的独立排版与独立导出目录（严格按 uid 隔离）。"""
    uid = _clean_user_dir_segment(user_id)
    uploads_root = get_settings().get_uploads_dir().resolve()
    exports_root = _get_export_dir()

    candidates = [
        (_get_user_upload_dir(uid), _get_upload_dir()),
        (_get_standalone_export_dir(uid), exports_root),
        ((uploads_root / uid).resolve(), uploads_root),
        ((exports_root / "standalone" / uid).resolve(), exports_root),
    ]
    dirs: list[Path] = []
    seen: set[Path] = set()
    for d, root in candidates:
        try:
            d.relative_to(root)
        except ValueError:
            continue
        if d not in seen:
            seen.add(d)
            dirs.append(d)
    return dirs


def _resolve_user_controlled_docx(
    file_name: str | None,
    *,
    user_id: str,
    label: str = "源文件",
) -> Path:
    """严格解析当前用户受控目录内的 .docx 文件名，阻断路径穿越、符号链接逃逸与跨用户越权。"""
    raw = str(file_name or "").strip()
    if not raw:
        raise HTTPException(status_code=400, detail=f"缺少{label}名称")
    if (
        "/" in raw
        or "\\" in raw
        or "\x00" in raw
        or ".." in raw
        or ":" in raw
        or raw in (".", "..")
        or Path(raw).name != raw
    ):
        raise HTTPException(status_code=400, detail=f"非法{label}名称，禁止路径穿越或跨目录访问")
    if Path(raw).suffix.lower() != ".docx":
        raise HTTPException(status_code=400, detail=f"{label}仅支持 .docx 格式")

    for base_dir in _get_user_controlled_docx_dirs(user_id):
        candidate = base_dir / raw
        if not candidate.exists() and not candidate.is_symlink():
            continue
        resolved = candidate.resolve()
        try:
            resolved.relative_to(base_dir)
        except ValueError as exc:
            raise HTTPException(status_code=403, detail=f"{label}路径超出当前用户受控目录") from exc
        if not resolved.is_file():
            raise HTTPException(status_code=400, detail=f"{label}不是有效文件")
        try:
            size = resolved.stat().st_size
            if size > MAX_FILE_SIZE:
                raise HTTPException(status_code=413, detail=f"{label}大小超过限制")
            with open(resolved, "rb") as f:
                magic = f.read(4)
        except HTTPException:
            raise
        except OSError as exc:
            raise HTTPException(status_code=404, detail=f"{label}不可读或已失效") from exc
        if len(magic) < 4 or magic[:4] not in _DOCX_ZIP_MAGICS:
            raise HTTPException(status_code=400, detail=f"{label}不是有效的 .docx 文档")
        return resolved

    raise HTTPException(status_code=404, detail=f"{label}不存在或无权访问")


def _clean_template_name(name: str) -> str:
    r"""模板名只允许字母/数字/下划线/连字符/中文。

    把斜杠、反斜杠、点号等替换掉后拼接 `templates/{name}.yaml`，
    从根上阻断 `../` 路径穿越读/写/删任意 yaml。
    """
    cleaned = re.sub(r"[^\w\u4e00-\u9fa5-]+", "_", (name or "").strip())
    if not cleaned or cleaned.startswith("."):
        raise HTTPException(status_code=400, detail="非法模板名")
    return cleaned


def _resolve_download_path(path: str) -> Path:
    """下载路径只允许指向受控目录（uploads/formatted、exports）。"""
    if not path:
        raise HTTPException(status_code=400, detail="缺少 path 参数")
    resolved = Path(path).resolve()
    for allowed in (_get_upload_dir(), _get_export_dir()):
        try:
            resolved.relative_to(allowed)
            return resolved
        except ValueError:
            continue
    raise HTTPException(status_code=403, detail="路径不在允许的下载目录内")


async def _authorize_download_path(
    file_path: Path,
    db: AsyncSession,
    current_user: User,
) -> None:
    """校验下载文件归属：独立工具按用户目录鉴权，项目导出按项目归属鉴权，历史平铺文件仅管理员放行。"""
    upload_root = _get_upload_dir()
    export_root = _get_export_dir()
    can_view_all = await has_permission(db, current_user, "admin.projects.read")
    uid = str(current_user.id)

    try:
        rel_up = file_path.relative_to(upload_root)
    except ValueError:
        rel_up = None

    if rel_up is not None:
        parts = rel_up.parts
        if len(parts) >= 2:
            if not can_view_all and parts[0] != uid:
                raise HTTPException(status_code=403, detail="无权下载他人的排版文件")
            return
        if not can_view_all:
            raise HTTPException(status_code=403, detail="无权下载该排版文件")
        return

    try:
        rel_exp = file_path.relative_to(export_root)
    except ValueError:
        raise HTTPException(status_code=403, detail="路径不在允许的下载目录内")

    parts = rel_exp.parts
    if len(parts) >= 2 and parts[0] == "_standalone":
        if len(parts) >= 3:
            if not can_view_all and parts[1] != uid:
                raise HTTPException(status_code=403, detail="无权下载他人的独立导出文件")
            return
        if not can_view_all:
            raise HTTPException(status_code=403, detail="无权下载该导出文件")
        return

    if len(parts) >= 2:
        project_id = parts[0]
        await load_project_with_access(db, project_id, current_user, access="read")
        return

    if not can_view_all:
        raise HTTPException(status_code=403, detail="无权下载该导出文件")


@router.get("/download")
async def download_formatted_file(
    path: str = Query(...),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    file_path = _resolve_download_path(path)
    await _authorize_download_path(file_path, db, current_user)
    if not file_path.is_file():
        raise HTTPException(status_code=404, detail="文件不存在或已过期")
    # 按扩展名给 MIME，zip/PDF 下载不再被标成 docx
    suffix = file_path.suffix.lower()
    if suffix == ".zip":
        media_type = "application/zip"
    elif suffix == ".pdf":
        media_type = "application/pdf"
    else:
        media_type = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    return FileResponse(file_path, filename=file_path.name, media_type=media_type)


def _clean_export_segment(value: str, label: str) -> str:
    seg = str(value or "").strip()
    if not seg or "/" in seg or "\\" in seg or ".." in seg or seg in (".", "..") or "\x00" in seg:
        raise HTTPException(status_code=400, detail=f"非法{label}")
    return seg


@router.get("/exports/{project_id}/{export_id}/download")
async def download_export_by_id(
    project_id: str,
    export_id: str,
    filename: str | None = Query(None, description="可选指定该导出批次内的单个文件名；缺省下载主产物/总包ZIP"),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """按独立 export_id 下载指定历史导出批次产物，确保多次导出互不覆盖且旧链接长期有效。"""
    safe_pid = _clean_export_segment(project_id, "项目标识")
    safe_eid = _clean_export_segment(export_id, "导出批次标识")
    await load_project_with_access(db, safe_pid, current_user, access="read")

    export_root = _get_export_dir()
    batch_dir = (export_root / safe_pid / safe_eid).resolve()
    try:
        batch_dir.relative_to(export_root)
    except ValueError:
        raise HTTPException(status_code=403, detail="非法导出批次路径")
    if not batch_dir.is_dir():
        raise HTTPException(status_code=404, detail="导出批次不存在或已过期")

    manifest: dict = {}
    manifest_file = batch_dir / "manifest.json"
    if manifest_file.is_file():
        try:
            loaded = json.loads(manifest_file.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                manifest = loaded
        except Exception:
            manifest = {}

    target_file: Path | None = None
    download_name: str = ""
    if filename is not None and str(filename).strip():
        safe_fname = _clean_export_segment(filename, "文件名")
        if Path(safe_fname).name != safe_fname or safe_fname == "manifest.json":
            raise HTTPException(status_code=400, detail="非法文件名")
        cand = (batch_dir / safe_fname).resolve()
        try:
            cand.relative_to(batch_dir)
        except ValueError:
            raise HTTPException(status_code=403, detail="非法文件路径")
        if not cand.is_file():
            raise HTTPException(status_code=404, detail="指定的导出文件不存在")
        target_file = cand
        download_name = cand.name
    else:
        primary_name = str(manifest.get("primary_file") or "").strip()
        if primary_name:
            cand = (batch_dir / Path(primary_name).name).resolve()
            try:
                cand.relative_to(batch_dir)
                if cand.is_file():
                    target_file = cand
                    download_name = str(manifest.get("download_filename") or cand.name)
            except ValueError:
                target_file = None

        if target_file is None:
            for ext in (".zip", ".pdf", ".docx"):
                cands = sorted(
                    (p for p in batch_dir.iterdir() if p.is_file() and p.suffix.lower() == ext),
                    key=lambda p: p.stat().st_mtime,
                    reverse=True,
                )
                if cands:
                    target_file = cands[0]
                    download_name = target_file.name
                    break

    if target_file is None or not target_file.is_file():
        raise HTTPException(status_code=404, detail="导出文件不存在或已过期")

    suffix = target_file.suffix.lower()
    if suffix == ".zip":
        media_type = "application/zip"
    elif suffix == ".pdf":
        media_type = "application/pdf"
    else:
        media_type = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"

    headers: dict[str, str] = {
        "X-Export-Id": safe_eid,
        "X-Export-Is-Draft": "true" if manifest.get("is_draft") else "false",
    }
    if manifest.get("export_version"):
        headers["X-Export-Version"] = str(manifest["export_version"])

    return FileResponse(
        target_file,
        filename=download_name or target_file.name,
        media_type=media_type,
        headers=headers,
    )


def _run_pure_skill_sync(skill, ctx: SkillContext):
    """在工作线程中运行纯本地 python-docx/lxml 技能，避免阻塞主事件循环。"""
    return asyncio.run(skill.safe_execute(ctx))


def _run_revision_skill_isolated(
    *,
    orig_path: Path,
    rev_path: Path,
    uid: str,
    author: str,
):
    """在隔离临时目录中执行 RevisionSkill，并将产出移动到用户目录下的唯一文件，防止重复对比相互覆盖。"""
    from services.format.skills.revision_skill import RevisionSkill

    with tempfile.TemporaryDirectory(prefix="bidrev_") as tmp_dir:
        ctx = SkillContext(
            project_id="",
            db=None,
            llm=None,
            parameters={
                "original_path": str(orig_path),
                "revised_path": str(rev_path),
                "output_dir": tmp_dir,
                "author": author,
            },
        )
        res = _run_pure_skill_sync(RevisionSkill(), ctx)
        if res.success and res.data:
            data = dict(res.data)
            out_p = Path(str(data.get("output_path") or ""))
            if out_p.is_file():
                final_out = _safe_iter_output_path(
                    orig_path.name,
                    prefix="rev_out_",
                    suffix="_revised.docx",
                    user_id=uid,
                )
                shutil.move(str(out_p), str(final_out))
                data["output_path"] = str(final_out)
                data["output_file_name"] = final_out.name
            res.data = data
        return res


async def _do_doc_format_task(
    task: AsyncTask,
    *,
    temp_path: Path,
    template: str,
    mode: str,
    orig_filename: str,
    style_overrides: dict[str, Any] | None = None,
    output_path: Path | None = None,
    source_file_name: str | None = None,
    original_file_name: str | None = None,
) -> dict:
    from services.format.skills.docx_format_skill import DocxFormatSkill, normalize_template_name

    normalized_tpl = normalize_template_name(template) if template else "通用标准标书"
    mode_labels = {
        "format": ("正在解析文档段落与表格结构...", f"正在套用「{normalized_tpl}」版式标准重排 Word...", "正在生成排版后文档并核验..."),
        "check": ("正在解析文档段落与样式元数据...", f"正在对照「{normalized_tpl}」逐项核验字体/字号/边距...", "正在汇总合规率与问题清单..."),
        "diff": ("正在解析文档现有样式树...", f"正在与「{normalized_tpl}」标准逐处比对差异...", "正在整理前后差异对照表..."),
        "beautify": ("正在解析文档段落与编号结构...", "正在清理冗余前缀并深度优化版式...", "正在生成美化后文档并汇总报告..."),
    }
    msg1, msg2, msg3 = mode_labels.get(mode, mode_labels["format"])

    if task.cancel_event.is_set():
        raise asyncio.CancelledError()
    task.progress = 0.15
    task.progress_message = msg1
    await asyncio.sleep(0)

    if task.cancel_event.is_set():
        raise asyncio.CancelledError()
    task.progress = 0.48
    task.progress_message = msg2
    await asyncio.sleep(0)

    params: dict[str, Any] = {
        "file_path": str(temp_path),
        "mode": mode,
    }
    if mode != "beautify":
        params["template"] = normalized_tpl
    if mode in ("check", "diff"):
        params["auto_detect_template"] = not bool(style_overrides)
    if style_overrides:
        params["style_overrides"] = style_overrides
    if output_path is not None:
        params["output_path"] = str(output_path)

    skill = DocxFormatSkill()
    ctx = SkillContext(project_id="", db=None, llm=None, parameters=params)
    skill_result = await asyncio.to_thread(_run_pure_skill_sync, skill, ctx)

    if task.cancel_event.is_set():
        raise asyncio.CancelledError()
    task.progress = 0.88
    task.progress_message = msg3
    await asyncio.sleep(0)

    if skill_result.success and skill_result.data is not None:
        result_data = dict(skill_result.data) if isinstance(skill_result.data, dict) else skill_result.data
        if isinstance(result_data, dict):
            out_p = result_data.get("output_path", "")
            if out_p and Path(out_p).exists():
                if not result_data.get("file_name"):
                    result_data["file_name"] = Path(out_p).name
                result_data["output_file_name"] = Path(out_p).name
            if not source_file_name:
                result_data["uploaded_file_name"] = temp_path.name
            result_data["source_file_name"] = source_file_name or temp_path.name
            if original_file_name:
                result_data["original_file_name"] = original_file_name
            if "applied_overrides" not in result_data:
                result_data["applied_overrides"] = dict(style_overrides or {})
        task.progress_message = "处理完成"
        return {"success": True, "data": result_data, "tool": mode, "filename": orig_filename}

    err_text = skill_result.error or "文档处理失败"
    return {"success": False, "error": err_text, "tool": mode, "filename": orig_filename}


async def _do_export_pdf_task(
    task: AsyncTask,
    *,
    temp_path: Path,
    template: str,
    uid: str,
    orig_filename: str,
    style_overrides: dict[str, Any] | None = None,
    apply_format_before_pdf: bool | None = None,
    source_file_name: str | None = None,
    original_file_name: str | None = None,
) -> dict:
    from services.format.skills.docx_format_skill import DocxFormatSkill, normalize_template_name
    from services.format.skills.pdf_export_skill import PdfExportSkill

    raw_tpl = (template or "").strip()
    normalized_template = "none" if raw_tpl.lower() == "none" else normalize_template_name(raw_tpl)
    target_docx = str(temp_path)

    if task.cancel_event.is_set():
        raise asyncio.CancelledError()
    task.progress = 0.15
    task.progress_message = "正在解析上传文档结构..."
    await asyncio.sleep(0)

    if apply_format_before_pdf is False:
        should_format = False
    elif apply_format_before_pdf is True:
        should_format = True
    else:
        should_format = bool((normalized_template and normalized_template != "none") or style_overrides)

    if should_format:
        effective_tpl = "通用标准标书" if normalized_template == "none" else normalized_template
        if task.cancel_event.is_set():
            raise asyncio.CancelledError()
        task.progress = 0.38
        task.progress_message = f"正在按「{effective_tpl}」标准排版 Word..."
        await asyncio.sleep(0)
        fmt_params: dict[str, Any] = {
            "file_path": str(temp_path),
            "template": effective_tpl,
            "mode": "format",
        }
        if style_overrides:
            fmt_params["style_overrides"] = style_overrides
        if source_file_name:
            fmt_params["output_path"] = str(
                _safe_iter_output_path(temp_path.name, prefix="iter_pdf_", suffix=".docx", user_id=uid)
            )
        fmt_ctx = SkillContext(
            project_id="",
            db=None,
            llm=None,
            parameters=fmt_params,
        )
        fmt_res = await asyncio.to_thread(_run_pure_skill_sync, DocxFormatSkill(), fmt_ctx)
        fmt_out = (fmt_res.data or {}).get("output_path", "") if fmt_res.success else ""
        if fmt_out and Path(fmt_out).exists():
            target_docx = fmt_out

    if task.cancel_event.is_set():
        raise asyncio.CancelledError()
    task.progress = 0.68
    task.progress_message = "正在渲染高保真 PDF 版面并生成目录书签..."
    await asyncio.sleep(0)

    pdf_res = await PdfExportSkill().safe_execute(
        SkillContext(
            project_id="",
            db=None,
            llm=None,
            parameters={
                "input_path": target_docx,
                "output_dir": str(_get_standalone_export_dir(uid, ensure=True)),
                "template": normalized_template,
            },
        )
    )

    if task.cancel_event.is_set():
        raise asyncio.CancelledError()
    task.progress = 0.92
    task.progress_message = "正在校验输出 PDF 文件..."
    await asyncio.sleep(0)

    if pdf_res.success and pdf_res.data:
        result_data = dict(pdf_res.data)
        out_path = str(result_data.get("output_path", ""))
        if out_path and Path(out_path).exists():
            orig_stem = _clean_display_stem(orig_filename or "formatted", default_stem="formatted")
            result_data["file_name"] = f"{orig_stem}.pdf"
            result_data["output_file_name"] = Path(out_path).name
        if not source_file_name:
            result_data["uploaded_file_name"] = temp_path.name
        result_data["source_file_name"] = source_file_name or temp_path.name
        if original_file_name:
            result_data["original_file_name"] = original_file_name
        result_data["applied_overrides"] = dict(style_overrides or {})
        task.progress_message = "PDF 导出完成"
        return {"success": True, "data": result_data, "tool": "pdf", "filename": orig_filename}

    return {"success": False, "error": pdf_res.error or "PDF转换失败", "tool": "pdf", "filename": orig_filename}


async def _do_revision_task(
    task: AsyncTask,
    *,
    orig_path: Path,
    rev_path: Path,
    uid: str,
    author: str,
    orig_filename: str,
    source_file_name: str | None = None,
    original_file_name: str | None = None,
) -> dict:
    if task.cancel_event.is_set():
        raise asyncio.CancelledError()
    task.progress = 0.18
    task.progress_message = "正在加载原版与修改版 Word 文档..."
    await asyncio.sleep(0)

    if task.cancel_event.is_set():
        raise asyncio.CancelledError()
    task.progress = 0.52
    task.progress_message = "正在逐段对比并写入审阅修订标记..."
    await asyncio.sleep(0)

    res = await asyncio.to_thread(
        _run_revision_skill_isolated,
        orig_path=orig_path,
        rev_path=rev_path,
        uid=uid,
        author=author,
    )

    if task.cancel_event.is_set():
        raise asyncio.CancelledError()
    task.progress = 0.90
    task.progress_message = "正在封装修订对比文档与变更统计..."
    await asyncio.sleep(0)

    if res.success and res.data:
        data = dict(res.data)
        out_p = str(data.get("output_path", ""))
        if out_p and Path(out_p).exists():
            orig_stem = _clean_display_stem(orig_filename or "document")
            data["file_name"] = f"{orig_stem}_修订对比.docx"
            data["output_file_name"] = Path(out_p).name
        data["source_file_name"] = source_file_name or rev_path.name
        data["original_file_name"] = original_file_name or orig_path.name
        task.progress_message = "修订对比文档已生成"
        return {"success": True, "data": data, "tool": "revision"}

    return {"success": False, "error": res.error or "修订对比文档生成失败", "tool": "revision"}


async def _do_project_format_check_task(
    task: AsyncTask,
    *,
    target_project_id: str,
    target_tpl: str,
    copy_type: str | None,
) -> dict:
    from services.format.skills.bid_docx_export_skill import BidDocxExportSkill
    from services.format.skills.docx_format_skill import DocxFormatSkill

    if task.cancel_event.is_set():
        raise asyncio.CancelledError()
    task.progress = 0.20
    task.progress_message = "正在汇总项目章节与封面配置..."
    await asyncio.sleep(0)

    export_params: dict = {
        "project_id": target_project_id,
        "template": target_tpl,
        "allow_expired_certs": True,
        "_internal_format_check": True,
    }
    if copy_type:
        export_params["copy_type"] = copy_type

    async with async_session()() as bg_db:
        if task.cancel_event.is_set():
            raise asyncio.CancelledError()
        task.progress = 0.50
        task.progress_message = f"正在按「{target_tpl}」组装标书成稿..."
        await asyncio.sleep(0)

        exp_res = await BidDocxExportSkill().safe_execute(
            SkillContext(
                project_id=target_project_id,
                db=bg_db,
                llm=None,
                parameters=export_params,
            )
        )
        if not exp_res.success or not exp_res.data:
            return {
                "success": False,
                "error": exp_res.error or "项目标书导出失败，无法检查版式",
            }

        output_path = str(exp_res.data.get("output_path") or "")

        if task.cancel_event.is_set():
            raise asyncio.CancelledError()
        task.progress = 0.82
        task.progress_message = "正在逐项核验页边距、字体字号与目录合规性..."
        await asyncio.sleep(0)

        chk_ctx = SkillContext(
            project_id=target_project_id,
            db=None,
            llm=None,
            parameters={
                "file_path": output_path,
                "template": target_tpl,
                "mode": "check",
                "config": {"heading_level_shift": 1},
            },
        )
        chk_res = await asyncio.to_thread(_run_pure_skill_sync, DocxFormatSkill(), chk_ctx)
        if not chk_res.success:
            return {"success": False, "error": chk_res.error or "版式合规检查失败"}

        task.progress_message = "版式合规预检完成"
        return {
            "success": True,
            "project_id": target_project_id,
            "template": target_tpl,
            "output_path": output_path,
            "generated_chapters": exp_res.data.get("generated_chapters", ""),
            "format_warning": exp_res.data.get("format_warning"),
            "data": chk_res.data,
        }


@router.post("/format")
async def format_document(
    request: Request,
    file: UploadFile = File(...),
    template: str = "通用标准标书",
    mode: str = Query("format", description="format|check|diff|beautify"),
    style_overrides: str | None = Query(None, description="可选 JSON 格式版式局部微调覆盖参数"),
    async_mode: bool = Query(False),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    content = await _read_upload_limited(file)
    orig_name = _validate_docx_upload(file.filename, content)
    uid = str(current_user.id)
    normalized_overrides = await _extract_style_overrides(style_overrides, request)

    from services.format.skills.docx_format_skill import DocxFormatSkill, normalize_template_name

    op_mode = _normalize_doc_format_mode(mode)
    normalized_tpl = "" if op_mode == "beautify" else normalize_template_name(template)

    if async_mode:
        file_sha256 = _sha256_bytes(content)
        dedup_params = {"style_overrides": normalized_overrides} if normalized_overrides else None
        dedup_key = build_word_task_dedup_key(
            user_id=uid,
            operation=op_mode,
            content_hashes={"file": file_sha256},
            template=normalized_tpl,
            params=dedup_params,
        )

        def _prepare_upload() -> dict[str, Any]:
            path = _safe_upload_path(orig_name, prefix=f"{op_mode}_", user_id=uid)
            path.write_bytes(content)
            return {"temp_path": path}

        task_meta: dict[str, Any] = {
            "tool": op_mode,
            "filename": orig_name,
            "content_sha256": file_sha256,
        }
        if normalized_tpl:
            task_meta["template"] = normalized_tpl
        if normalized_overrides:
            task_meta["style_overrides"] = normalized_overrides

        extra_kwargs: dict[str, Any] = {}
        if normalized_overrides:
            extra_kwargs["style_overrides"] = normalized_overrides

        return await _submit_word_async_task(
            task_type="doc_format",
            operation=op_mode,
            coro_fn=_do_doc_format_task,
            dedup_key=dedup_key,
            owner_id=uid,
            project_id=None,
            projectless_only=True,
            meta=task_meta,
            concurrency_task_types=WORD_STANDALONE_TASK_TYPES,
            prepare_fn=_prepare_upload,
            template=normalized_tpl,
            mode=op_mode,
            orig_filename=orig_name,
            **extra_kwargs,
        )

    temp_path = _safe_upload_path(orig_name, prefix=f"{op_mode}_", user_id=uid)
    temp_path.write_bytes(content)

    skill = DocxFormatSkill()
    skill_params: dict[str, Any] = {
        "file_path": str(temp_path),
        "template": normalize_template_name(template),
        "mode": op_mode,
        "auto_detect_template": op_mode in ("check", "diff") and not bool(normalized_overrides),
    }
    if normalized_overrides:
        skill_params["style_overrides"] = normalized_overrides
    ctx = SkillContext(
        project_id="",
        db=db,
        llm=None,
        parameters=skill_params,
    )
    skill_result = await skill.safe_execute(ctx)

    if skill_result.success and skill_result.data:
        result_data = dict(skill_result.data)
        output_path = result_data.get("output_path", "")
        if output_path and Path(output_path).exists():
            result_data["file_name"] = Path(output_path).name
            result_data["output_file_name"] = Path(output_path).name
        result_data["uploaded_file_name"] = temp_path.name
        result_data["source_file_name"] = temp_path.name
        result_data.setdefault("applied_overrides", normalized_overrides)

        return {
            "success": True,
            "data": result_data,
        }

    return {
        "success": False,
        "error": skill_result.error,
    }


@router.post("/check-format")
async def check_format(
    request: Request,
    file: UploadFile = File(...),
    template: str = "通用标准标书",
    style_overrides: str | None = Query(None, description="可选 JSON 格式版式局部微调覆盖参数"),
    async_mode: bool = Query(False),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    content = await _read_upload_limited(file)
    orig_name = _validate_docx_upload(file.filename, content)
    uid = str(current_user.id)
    normalized_overrides = await _extract_style_overrides(style_overrides, request)

    from services.format.skills.docx_format_skill import DocxFormatSkill, normalize_template_name

    normalized_tpl = normalize_template_name(template)

    if async_mode:
        file_sha256 = _sha256_bytes(content)
        dedup_params = {"style_overrides": normalized_overrides} if normalized_overrides else None
        dedup_key = build_word_task_dedup_key(
            user_id=uid,
            operation="check",
            content_hashes={"file": file_sha256},
            template=normalized_tpl,
            params=dedup_params,
        )

        def _prepare_upload() -> dict[str, Any]:
            path = _safe_upload_path(orig_name, prefix="check_", user_id=uid)
            path.write_bytes(content)
            return {"temp_path": path}

        task_meta: dict[str, Any] = {
            "tool": "check",
            "filename": orig_name,
            "template": normalized_tpl,
            "content_sha256": file_sha256,
        }
        if normalized_overrides:
            task_meta["style_overrides"] = normalized_overrides

        extra_kwargs: dict[str, Any] = {}
        if normalized_overrides:
            extra_kwargs["style_overrides"] = normalized_overrides

        return await _submit_word_async_task(
            task_type="doc_format",
            operation="check",
            coro_fn=_do_doc_format_task,
            dedup_key=dedup_key,
            owner_id=uid,
            project_id=None,
            projectless_only=True,
            meta=task_meta,
            concurrency_task_types=WORD_STANDALONE_TASK_TYPES,
            prepare_fn=_prepare_upload,
            template=normalized_tpl,
            mode="check",
            orig_filename=orig_name,
            **extra_kwargs,
        )

    temp_path = _safe_upload_path(orig_name, prefix="check_", user_id=uid)
    temp_path.write_bytes(content)

    skill = DocxFormatSkill()
    skill_params: dict[str, Any] = {
        "file_path": str(temp_path),
        "template": normalized_tpl,
        "mode": "check",
        "auto_detect_template": not bool(normalized_overrides),
    }
    if normalized_overrides:
        skill_params["style_overrides"] = normalized_overrides
    ctx = SkillContext(
        project_id="",
        db=db,
        llm=None,
        parameters=skill_params,
    )
    skill_result = await skill.safe_execute(ctx)

    if skill_result.success:
        result_data = dict(skill_result.data or {})
        result_data["uploaded_file_name"] = temp_path.name
        result_data["source_file_name"] = temp_path.name
        result_data.setdefault("applied_overrides", normalized_overrides)
        return {"success": True, "data": result_data}

    return {"success": False, "error": skill_result.error}


@router.post("/diff-format")
async def diff_format(
    request: Request,
    file: UploadFile = File(...),
    template: str = "通用标准标书",
    style_overrides: str | None = Query(None, description="可选 JSON 格式版式局部微调覆盖参数"),
    async_mode: bool = Query(False),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    content = await _read_upload_limited(file)
    orig_name = _validate_docx_upload(file.filename, content)
    uid = str(current_user.id)
    normalized_overrides = await _extract_style_overrides(style_overrides, request)

    from services.format.skills.docx_format_skill import DocxFormatSkill, normalize_template_name

    normalized_tpl = normalize_template_name(template)

    if async_mode:
        file_sha256 = _sha256_bytes(content)
        dedup_params = {"style_overrides": normalized_overrides} if normalized_overrides else None
        dedup_key = build_word_task_dedup_key(
            user_id=uid,
            operation="diff",
            content_hashes={"file": file_sha256},
            template=normalized_tpl,
            params=dedup_params,
        )

        def _prepare_upload() -> dict[str, Any]:
            path = _safe_upload_path(orig_name, prefix="diff_", user_id=uid)
            path.write_bytes(content)
            return {"temp_path": path}

        task_meta: dict[str, Any] = {
            "tool": "diff",
            "filename": orig_name,
            "template": normalized_tpl,
            "content_sha256": file_sha256,
        }
        if normalized_overrides:
            task_meta["style_overrides"] = normalized_overrides

        extra_kwargs: dict[str, Any] = {}
        if normalized_overrides:
            extra_kwargs["style_overrides"] = normalized_overrides

        return await _submit_word_async_task(
            task_type="doc_format",
            operation="diff",
            coro_fn=_do_doc_format_task,
            dedup_key=dedup_key,
            owner_id=uid,
            project_id=None,
            projectless_only=True,
            meta=task_meta,
            concurrency_task_types=WORD_STANDALONE_TASK_TYPES,
            prepare_fn=_prepare_upload,
            template=normalized_tpl,
            mode="diff",
            orig_filename=orig_name,
            **extra_kwargs,
        )

    temp_path = _safe_upload_path(orig_name, prefix="diff_", user_id=uid)
    temp_path.write_bytes(content)

    skill = DocxFormatSkill()
    skill_params: dict[str, Any] = {
        "file_path": str(temp_path),
        "template": normalized_tpl,
        "mode": "diff",
        "auto_detect_template": not bool(normalized_overrides),
    }
    if normalized_overrides:
        skill_params["style_overrides"] = normalized_overrides
    ctx = SkillContext(
        project_id="",
        db=db,
        llm=None,
        parameters=skill_params,
    )
    skill_result = await skill.safe_execute(ctx)

    if skill_result.success:
        result_data = dict(skill_result.data or {})
        result_data["uploaded_file_name"] = temp_path.name
        result_data["source_file_name"] = temp_path.name
        result_data.setdefault("applied_overrides", normalized_overrides)
        return {"success": True, "data": result_data}

    return {"success": False, "error": skill_result.error}


@router.post("/beautify")
async def beautify_document(
    request: Request,
    file: UploadFile = File(...),
    style_overrides: str | None = Query(None, description="可选 JSON 格式版式局部微调覆盖参数"),
    async_mode: bool = Query(False),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    content = await _read_upload_limited(file)
    orig_name = _validate_docx_upload(file.filename, content)
    uid = str(current_user.id)
    normalized_overrides = await _extract_style_overrides(style_overrides, request)

    from services.format.skills.docx_format_skill import DocxFormatSkill

    if async_mode:
        file_sha256 = _sha256_bytes(content)
        dedup_params = {"style_overrides": normalized_overrides} if normalized_overrides else None
        dedup_key = build_word_task_dedup_key(
            user_id=uid,
            operation="beautify",
            content_hashes={"file": file_sha256},
            template="",
            params=dedup_params,
        )

        def _prepare_upload() -> dict[str, Any]:
            path = _safe_upload_path(orig_name, prefix="beautify_", user_id=uid)
            path.write_bytes(content)
            return {"temp_path": path}

        task_meta: dict[str, Any] = {
            "tool": "beautify",
            "filename": orig_name,
            "content_sha256": file_sha256,
        }
        if normalized_overrides:
            task_meta["style_overrides"] = normalized_overrides

        extra_kwargs: dict[str, Any] = {}
        if normalized_overrides:
            extra_kwargs["style_overrides"] = normalized_overrides

        return await _submit_word_async_task(
            task_type="doc_format",
            operation="beautify",
            coro_fn=_do_doc_format_task,
            dedup_key=dedup_key,
            owner_id=uid,
            project_id=None,
            projectless_only=True,
            meta=task_meta,
            concurrency_task_types=WORD_STANDALONE_TASK_TYPES,
            prepare_fn=_prepare_upload,
            template="",
            mode="beautify",
            orig_filename=orig_name,
            **extra_kwargs,
        )

    temp_path = _safe_upload_path(orig_name, prefix="beautify_", user_id=uid)
    temp_path.write_bytes(content)

    skill = DocxFormatSkill()
    skill_params: dict[str, Any] = {
        "file_path": str(temp_path),
        "mode": "beautify",
    }
    if normalized_overrides:
        skill_params["style_overrides"] = normalized_overrides
    ctx = SkillContext(
        project_id="",
        db=db,
        llm=None,
        parameters=skill_params,
    )
    skill_result = await skill.safe_execute(ctx)

    if skill_result.success and skill_result.data:
        result_data = dict(skill_result.data)
        output_path = result_data.get("output_path", "")
        if output_path and Path(output_path).exists():
            result_data["file_name"] = Path(output_path).name
            result_data["output_file_name"] = Path(output_path).name
        result_data["uploaded_file_name"] = temp_path.name
        result_data["source_file_name"] = temp_path.name
        result_data.setdefault("applied_overrides", normalized_overrides)
        return {"success": True, "data": result_data}

    return {"success": False, "error": skill_result.error}


@router.post("/export-pdf")
async def export_uploaded_docx_to_pdf(
    request: Request,
    file: UploadFile = File(...),
    template: str = Query("通用标准标书", description="排版模板；传 none 则保持原样直接转 PDF"),
    style_overrides: str | None = Query(None, description="可选 JSON 格式版式局部微调覆盖参数"),
    async_mode: bool = Query(False),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """上传 .docx 文件，按模板排版后输出高保真 PDF（可通过 /format/download 下载）。"""
    from services.format.skills.docx_format_skill import DocxFormatSkill, normalize_template_name

    content = await _read_upload_limited(file)
    orig_name = _validate_docx_upload(file.filename, content)
    uid = str(current_user.id)
    normalized_overrides = await _extract_style_overrides(style_overrides, request)
    raw_tpl = (template or "").strip()
    normalized_template = "none" if raw_tpl.lower() == "none" else normalize_template_name(raw_tpl)

    if async_mode:
        file_sha256 = _sha256_bytes(content)
        dedup_params = {"style_overrides": normalized_overrides} if normalized_overrides else None
        dedup_key = build_word_task_dedup_key(
            user_id=uid,
            operation="pdf",
            content_hashes={"file": file_sha256},
            template=normalized_template,
            params=dedup_params,
        )

        def _prepare_upload() -> dict[str, Any]:
            path = _safe_upload_path(orig_name, prefix="pdf_", user_id=uid)
            path.write_bytes(content)
            return {"temp_path": path}

        task_meta: dict[str, Any] = {
            "tool": "pdf",
            "filename": orig_name,
            "template": normalized_template,
            "content_sha256": file_sha256,
        }
        if normalized_overrides:
            task_meta["style_overrides"] = normalized_overrides

        extra_kwargs: dict[str, Any] = {}
        if normalized_overrides:
            extra_kwargs["style_overrides"] = normalized_overrides

        return await _submit_word_async_task(
            task_type="doc_format",
            operation="pdf",
            coro_fn=_do_export_pdf_task,
            dedup_key=dedup_key,
            owner_id=uid,
            project_id=None,
            projectless_only=True,
            meta=task_meta,
            concurrency_task_types=WORD_STANDALONE_TASK_TYPES,
            prepare_fn=_prepare_upload,
            template=normalized_template,
            uid=uid,
            orig_filename=orig_name,
            **extra_kwargs,
        )

    temp_path = _safe_upload_path(orig_name, prefix="pdf_", user_id=uid)
    with open(temp_path, "wb") as f:
        f.write(content)

    target_docx = str(temp_path)
    if (normalized_template and normalized_template != "none") or normalized_overrides:
        effective_tpl = "通用标准标书" if normalized_template == "none" else normalized_template
        fmt_params: dict[str, Any] = {
            "file_path": str(temp_path),
            "template": effective_tpl,
            "mode": "format",
        }
        if normalized_overrides:
            fmt_params["style_overrides"] = normalized_overrides
        fmt_res = await DocxFormatSkill().safe_execute(
            SkillContext(
                project_id="",
                db=db,
                llm=None,
                parameters=fmt_params,
            )
        )
        fmt_out = (fmt_res.data or {}).get("output_path", "") if fmt_res.success else ""
        if fmt_out and Path(fmt_out).exists():
            target_docx = fmt_out

    from services.format.skills.pdf_export_skill import PdfExportSkill

    pdf_res = await PdfExportSkill().safe_execute(
        SkillContext(
            project_id="",
            db=db,
            llm=None,
            parameters={
                "input_path": target_docx,
                "output_dir": str(_get_standalone_export_dir(uid, ensure=True)),
                "template": normalized_template,
            },
        )
    )
    if pdf_res.success and pdf_res.data:
        result_data = dict(pdf_res.data)
        out_path = str(result_data.get("output_path", ""))
        if out_path and Path(out_path).exists():
            orig_stem = Path(orig_name or "formatted").stem
            result_data["file_name"] = f"{orig_stem}.pdf"
            result_data["output_file_name"] = Path(out_path).name
        result_data["uploaded_file_name"] = temp_path.name
        result_data["source_file_name"] = temp_path.name
        result_data["applied_overrides"] = normalized_overrides
        return {"success": True, "data": result_data}

    return {"success": False, "error": pdf_res.error or "PDF转换失败"}


@router.post("/iterate")
async def iterate_formatted_document(
    payload: FormatIteratePayload,
    async_mode: bool = Query(False),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """免重传连续接力接口：基于当前用户受控目录内上一轮 .docx 产物继续微调重排/美化/复检/转PDF/原稿修订对比。"""
    from services.format.skills.docx_format_skill import DocxFormatSkill, normalize_template_name
    from services.format.skills.pdf_export_skill import PdfExportSkill

    uid = str(current_user.id)
    action = _normalize_iterate_action(payload.action, payload.mode)
    normalized_overrides = _parse_style_overrides_param(payload.style_overrides)

    source_path = _resolve_user_controlled_docx(payload.source_file_name, user_id=uid, label="源文件")
    orig_path: Path | None = None
    if payload.original_file_name and payload.original_file_name.strip():
        orig_path = _resolve_user_controlled_docx(payload.original_file_name, user_id=uid, label="初始原稿")
    elif action == "revision":
        raise HTTPException(status_code=400, detail="生成与原稿修订对比文档需要提供 original_file_name")

    raw_tpl = (payload.template or "").strip()
    if action == "beautify":
        normalized_tpl = ""
    elif action == "pdf":
        normalized_tpl = "none" if raw_tpl.lower() == "none" else normalize_template_name(raw_tpl)
    elif action == "revision":
        normalized_tpl = ""
    else:
        normalized_tpl = normalize_template_name(raw_tpl)

    display_name = f"{_clean_display_stem(source_path.name)}.docx"
    orig_file_name = orig_path.name if orig_path is not None else None

    if action == "revision":
        assert orig_path is not None
        normalized_author = (payload.author or "").strip() or "BidMaster-Pro"
        if async_mode:
            orig_sha256 = _sha256_bytes(orig_path.read_bytes())
            rev_sha256 = _sha256_bytes(source_path.read_bytes())
            dedup_key = build_word_task_dedup_key(
                user_id=uid,
                operation="revision",
                content_hashes={"original": orig_sha256, "revised": rev_sha256},
                template="",
                params={
                    "author": normalized_author,
                    "source_file_name": source_path.name,
                    "original_file_name": orig_path.name,
                },
            )
            orig_display = f"{_clean_display_stem(orig_path.name)}.docx"
            return await _submit_word_async_task(
                task_type="doc_revision",
                operation="revision",
                coro_fn=_do_revision_task,
                dedup_key=dedup_key,
                owner_id=uid,
                project_id=None,
                projectless_only=True,
                meta={
                    "tool": "revision",
                    "filename": f"{orig_display} vs {display_name}",
                    "orig_filename": orig_display,
                    "rev_filename": display_name,
                    "author": normalized_author,
                    "source_file_name": source_path.name,
                    "original_file_name": orig_path.name,
                    "original_sha256": orig_sha256,
                    "revised_sha256": rev_sha256,
                },
                concurrency_task_types=WORD_STANDALONE_TASK_TYPES,
                orig_path=orig_path,
                rev_path=source_path,
                uid=uid,
                author=normalized_author,
                orig_filename=orig_display,
                source_file_name=source_path.name,
                original_file_name=orig_path.name,
            )

        res = await asyncio.to_thread(
            _run_revision_skill_isolated,
            orig_path=orig_path,
            rev_path=source_path,
            uid=uid,
            author=normalized_author,
        )
        if res.success and res.data:
            data = dict(res.data)
            out_p = str(data.get("output_path", ""))
            if out_p and Path(out_p).exists():
                orig_stem = _clean_display_stem(orig_path.name)
                data["file_name"] = f"{orig_stem}_修订对比.docx"
                data["output_file_name"] = Path(out_p).name
            data["source_file_name"] = source_path.name
            data["original_file_name"] = orig_path.name
            return {"success": True, "action": "revision", "data": data}
        return {"success": False, "action": "revision", "error": res.error or "修订对比文档生成失败"}

    if action == "pdf":
        if payload.apply_format_before_pdf is False:
            should_format = False
        elif payload.apply_format_before_pdf is True:
            should_format = True
        else:
            should_format = bool((normalized_tpl and normalized_tpl != "none") or normalized_overrides)

        if async_mode:
            source_sha256 = _sha256_bytes(source_path.read_bytes())
            dedup_params: dict[str, Any] = {
                "source_file_name": source_path.name,
                "apply_format_before_pdf": should_format,
            }
            if normalized_overrides:
                dedup_params["style_overrides"] = normalized_overrides
            dedup_key = build_word_task_dedup_key(
                user_id=uid,
                operation="pdf",
                content_hashes={"file": source_sha256},
                template=normalized_tpl,
                params=dedup_params,
            )
            task_meta = {
                "tool": "pdf",
                "filename": display_name,
                "template": normalized_tpl,
                "source_file_name": source_path.name,
                "content_sha256": source_sha256,
            }
            if orig_file_name:
                task_meta["original_file_name"] = orig_file_name
            if normalized_overrides:
                task_meta["style_overrides"] = normalized_overrides

            return await _submit_word_async_task(
                task_type="doc_format",
                operation="pdf",
                coro_fn=_do_export_pdf_task,
                dedup_key=dedup_key,
                owner_id=uid,
                project_id=None,
                projectless_only=True,
                meta=task_meta,
                concurrency_task_types=WORD_STANDALONE_TASK_TYPES,
                temp_path=source_path,
                template=normalized_tpl,
                uid=uid,
                orig_filename=display_name,
                style_overrides=normalized_overrides or None,
                apply_format_before_pdf=should_format,
                source_file_name=source_path.name,
                original_file_name=orig_file_name,
            )

        target_docx = str(source_path)
        if should_format:
            effective_tpl = "通用标准标书" if normalized_tpl == "none" else normalized_tpl
            fmt_out_path = _safe_iter_output_path(source_path.name, prefix="iter_pdf_", suffix=".docx", user_id=uid)
            fmt_params: dict[str, Any] = {
                "file_path": str(source_path),
                "template": effective_tpl,
                "mode": "format",
                "output_path": str(fmt_out_path),
            }
            if normalized_overrides:
                fmt_params["style_overrides"] = normalized_overrides
            fmt_res = await DocxFormatSkill().safe_execute(
                SkillContext(project_id="", db=db, llm=None, parameters=fmt_params)
            )
            fmt_out = (fmt_res.data or {}).get("output_path", "") if fmt_res.success else ""
            if fmt_out and Path(fmt_out).exists():
                target_docx = fmt_out

        pdf_res = await PdfExportSkill().safe_execute(
            SkillContext(
                project_id="",
                db=db,
                llm=None,
                parameters={
                    "input_path": target_docx,
                    "output_dir": str(_get_standalone_export_dir(uid, ensure=True)),
                    "template": normalized_tpl,
                },
            )
        )
        if pdf_res.success and pdf_res.data:
            result_data = dict(pdf_res.data)
            out_path = str(result_data.get("output_path", ""))
            if out_path and Path(out_path).exists():
                orig_stem = _clean_display_stem(display_name, default_stem="formatted")
                result_data["file_name"] = f"{orig_stem}.pdf"
                result_data["output_file_name"] = Path(out_path).name
            result_data["source_file_name"] = source_path.name
            if orig_file_name:
                result_data["original_file_name"] = orig_file_name
            result_data["applied_overrides"] = normalized_overrides
            return {"success": True, "action": "pdf", "data": result_data}
        return {"success": False, "action": "pdf", "error": pdf_res.error or "PDF转换失败"}

    # action in ("format", "beautify", "check", "diff")
    out_path_target: Path | None = None
    if action in ("format", "beautify"):
        out_path_target = _safe_iter_output_path(
            source_path.name,
            prefix=f"iter_{action}_",
            suffix=".docx",
            user_id=uid,
        )

    if async_mode:
        source_sha256 = _sha256_bytes(source_path.read_bytes())
        dedup_params = {"source_file_name": source_path.name}
        if normalized_overrides:
            dedup_params["style_overrides"] = normalized_overrides
        dedup_key = build_word_task_dedup_key(
            user_id=uid,
            operation=action,
            content_hashes={"file": source_sha256},
            template=normalized_tpl,
            params=dedup_params,
        )
        task_meta = {
            "tool": action,
            "filename": display_name,
            "source_file_name": source_path.name,
            "content_sha256": source_sha256,
        }
        if normalized_tpl:
            task_meta["template"] = normalized_tpl
        if orig_file_name:
            task_meta["original_file_name"] = orig_file_name
        if normalized_overrides:
            task_meta["style_overrides"] = normalized_overrides

        return await _submit_word_async_task(
            task_type="doc_format",
            operation=action,
            coro_fn=_do_doc_format_task,
            dedup_key=dedup_key,
            owner_id=uid,
            project_id=None,
            projectless_only=True,
            meta=task_meta,
            concurrency_task_types=WORD_STANDALONE_TASK_TYPES,
            temp_path=source_path,
            template=normalized_tpl,
            mode=action,
            orig_filename=display_name,
            style_overrides=normalized_overrides or None,
            output_path=out_path_target,
            source_file_name=source_path.name,
            original_file_name=orig_file_name,
        )

    skill_params: dict[str, Any] = {
        "file_path": str(source_path),
        "mode": action,
        "auto_detect_template": action in ("check", "diff") and not bool(normalized_overrides),
    }
    if action != "beautify":
        skill_params["template"] = normalized_tpl
    if normalized_overrides:
        skill_params["style_overrides"] = normalized_overrides
    if out_path_target is not None:
        skill_params["output_path"] = str(out_path_target)

    skill_result = await DocxFormatSkill().safe_execute(
        SkillContext(project_id="", db=db, llm=None, parameters=skill_params)
    )
    if skill_result.success and skill_result.data is not None:
        result_data = dict(skill_result.data)
        out_p = result_data.get("output_path", "")
        if out_p and Path(out_p).exists():
            result_data["file_name"] = Path(out_p).name
            result_data["output_file_name"] = Path(out_p).name
        result_data["source_file_name"] = source_path.name
        if orig_file_name:
            result_data["original_file_name"] = orig_file_name
        result_data.setdefault("applied_overrides", normalized_overrides)
        return {"success": True, "action": action, "data": result_data}

    return {"success": False, "action": action, "error": skill_result.error or "文档处理失败"}


@router.get("/templates")
async def list_templates():
    from services.format.skills.docx_format_skill import (
        BUILTIN_TEMPLATE_NAMES,
        LEGACY_TEMPLATE_ALIASES,
    )

    templates = [
        {"name": "通用标准标书", "description": "仿宋小四正文+黑体标题+五号表格，通用商务与技术标规范"},
        {"name": "政府采购标书", "description": "GB/T 9704公文版心+黑楷仿宋分级+五号页码表格，政采与公文规范"},
        {"name": "工程建设标书", "description": "宋体紧凑正文(23磅)+黑体标题+五号宽表小五页码，施工组织与工程规范"},
        {"name": "技术标暗标", "description": "全篇黑体+宋体+固定28磅+无页码+自动脱敏去封面去页眉，盲评防废标专用"},
        {"name": "信息化现代标书", "description": "全套微软雅黑+Arial+11pt正文22磅行距+10pt紧凑表，软件/算力电子标规范"},
    ]
    known_extra_descriptions = {
        "部队采购标书": "部队采购三部分制式（资格/商务技术/价格）标准版式，安全公文字体+紧凑表格",
    }
    skip_names = set(BUILTIN_TEMPLATE_NAMES) | set(LEGACY_TEMPLATE_ALIASES.keys())

    for tpl_dir in (_get_builtin_template_dir(), _get_custom_template_dir()):
        if not tpl_dir.is_dir():
            continue
        for tpl_file in sorted(tpl_dir.glob("*.yaml")):
            name = tpl_file.stem
            if name in skip_names:
                continue
            if not any(t["name"] == name for t in templates):
                templates.append({
                    "name": name,
                    "description": known_extra_descriptions.get(name, "自定义排版样式模板"),
                })

    return {"templates": templates}


@router.get("/templates/{template_name}")
async def get_template_detail(template_name: str):
    from services.format.skills.docx_format_skill import (
        DEFAULT_FORMAT_CONFIG,
        LEGACY_TEMPLATE_ALIASES,
        normalize_template_name,
    )

    template_name = _clean_template_name(normalize_template_name(template_name))
    custom_dir = _get_custom_template_dir()
    builtin_dir = _get_builtin_template_dir()
    candidates = [custom_dir / f"{template_name}.yaml"]
    legacy_alias = next(
        (alias for alias, canonical in LEGACY_TEMPLATE_ALIASES.items() if canonical == template_name),
        None,
    )
    if legacy_alias:
        candidates.append(custom_dir / f"{legacy_alias}.yaml")
    candidates.append(builtin_dir / f"{template_name}.yaml")
    if legacy_alias:
        candidates.append(builtin_dir / f"{legacy_alias}.yaml")

    template_path = next((p for p in candidates if p.exists()), None)
    if template_path is not None:
        try:
            import yaml
            with open(template_path, encoding="utf-8") as f:
                custom_config = yaml.safe_load(f) or {}
            merged = {**DEFAULT_FORMAT_CONFIG, **custom_config}
        except Exception:
            merged = DEFAULT_FORMAT_CONFIG
    else:
        merged = DEFAULT_FORMAT_CONFIG

    return {"name": template_name, "config": merged}


@router.put("/templates/{template_name}")
async def save_template(
    template_name: str,
    config: dict,
    current_user: User = Depends(require_permission("format.template")),
):
    import yaml
    from services.format.skills.docx_format_skill import (
        BUILTIN_TEMPLATE_NAMES,
        normalize_template_name,
    )

    template_name = _clean_template_name(normalize_template_name(template_name))
    if template_name in BUILTIN_TEMPLATE_NAMES:
        raise HTTPException(
            status_code=400,
            detail="内置标准模板不可直接覆盖，请复制为自定义名称保存",
        )
    template_path = _get_custom_template_dir(ensure=True) / f"{template_name}.yaml"
    with open(template_path, "w", encoding="utf-8") as f:
        yaml.dump(config, f, allow_unicode=True, default_flow_style=False)

    return {"success": True, "name": template_name}


@router.delete("/templates/{template_name}")
async def delete_template(
    template_name: str,
    current_user: User = Depends(require_permission("format.template")),
):
    from services.format.skills.docx_format_skill import (
        BUILTIN_TEMPLATE_NAMES,
        normalize_template_name,
    )

    template_name = _clean_template_name(normalize_template_name(template_name))
    if template_name in BUILTIN_TEMPLATE_NAMES:
        return {"success": False, "error": "内置模板不可删除"}

    template_path = _get_custom_template_dir() / f"{template_name}.yaml"
    if template_path.exists():
        template_path.unlink()
        return {"success": True}
    return {"success": False, "error": "模板不存在"}


@router.get("/project/{project_id}/cover")
async def get_project_cover(
    project_id: str,
    company_profile_id: str | None = Query(None, description="可选指定企业档案ID覆盖默认绑定"),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    from services.company_vault import resolve_company_profile_for_project
    from services.format.skills.bid_docx_export_skill import resolve_project_cover
    from services.format.skills.docx_format_skill import normalize_template_name

    project = await load_project_with_access(db, project_id, current_user)
    profile = await resolve_company_profile_for_project(
        db, project, explicit_profile_id=company_profile_id
    )

    cover = await resolve_project_cover(db, project, company_profile=profile)
    raw_tpl = (project.config or {}).get("export_template") if isinstance(project.config, dict) else None
    export_template = "none" if raw_tpl == "none" else normalize_template_name(raw_tpl)
    return {
        "project_id": project_id,
        "cover": cover,
        "export_template": export_template,
        "company_profile_id": str(profile.id) if profile else None,
    }


@router.put("/project/{project_id}/cover")
async def update_project_cover(
    project_id: str,
    payload: BidCoverPayload,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    from services.company_vault import resolve_company_profile_for_project
    from services.format.skills.bid_docx_export_skill import resolve_project_cover

    project = await load_project_with_access(db, project_id, current_user)

    cfg = dict(project.config or {}) if isinstance(project.config, dict) else {}
    existing = dict(cfg.get("bid_cover") or {}) if isinstance(cfg.get("bid_cover"), dict) else {}
    updates = payload.model_dump(exclude_none=True)
    for key, val in updates.items():
        existing[key] = str(val).strip()
    cfg["bid_cover"] = existing
    project.config = cfg
    await db.commit()

    profile = await resolve_company_profile_for_project(db, project)
    cover = await resolve_project_cover(db, project, company_profile=profile)
    return {
        "success": True,
        "project_id": project_id,
        "cover": cover,
        "company_profile_id": str(profile.id) if profile else None,
    }


@router.put("/project/{project_id}/export-template")
async def update_project_export_template(
    project_id: str,
    payload: ExportTemplatePayload,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    from services.format.skills.docx_format_skill import normalize_template_name

    project = await load_project_with_access(db, project_id, current_user)

    raw_tpl = (payload.template or "").strip()
    normalized = "none" if raw_tpl == "none" else normalize_template_name(raw_tpl)
    cfg = dict(project.config or {}) if isinstance(project.config, dict) else {}
    cfg["export_template"] = normalized
    project.config = cfg
    await db.commit()
    return {"success": True, "project_id": project_id, "export_template": normalized}


@router.post("/project/{project_id}/check")
async def check_project_format(
    project_id: str,
    payload: ProjectFormatCheckPayload | None = None,
    template: str | None = Query(None, description="排版模板，缺省读取项目配置"),
    async_mode: bool = Query(False),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """导出项目当前标书并执行真实版式合规检查，返回问题明细与合规率（支持 async_mode 异步进度）。"""
    from services.format.skills.bid_docx_export_skill import BidDocxExportSkill
    from services.format.skills.docx_format_skill import DocxFormatSkill, normalize_template_name

    project = await load_project_with_access(db, project_id, current_user)

    req_tpl = template or (payload.template if payload else None)
    if not req_tpl and isinstance(project.config, dict):
        req_tpl = project.config.get("export_template")
    target_tpl = normalize_template_name(req_tpl) if (req_tpl or "").strip().lower() != "none" else "通用标准标书"
    copy_type = payload.copy_type.strip() if (payload and payload.copy_type and payload.copy_type.strip()) else None

    if async_mode:
        uid = str(current_user.id)
        pid = str(project.id)
        snapshot_sha256 = await _compute_project_check_snapshot_hash(db, project)
        dedup_key = build_word_task_dedup_key(
            user_id=uid,
            project_id=pid,
            operation="project_format_check",
            content_hashes={"project_snapshot": snapshot_sha256},
            template=target_tpl,
            params={"copy_type": copy_type or ""},
        )
        return await _submit_word_async_task(
            task_type="project_format_check",
            operation="project_format_check",
            coro_fn=_do_project_format_check_task,
            dedup_key=dedup_key,
            owner_id=uid,
            project_id=pid,
            projectless_only=False,
            meta={
                "template": target_tpl,
                "copy_type": copy_type or "",
                "project_name": str(getattr(project, "name", "") or ""),
                "content_sha256": snapshot_sha256,
            },
            concurrency_task_types=WORD_PROJECT_CHECK_TASK_TYPES,
            target_project_id=pid,
            target_tpl=target_tpl,
            copy_type=copy_type,
        )

    export_params: dict = {
        "project_id": project_id,
        "template": target_tpl,
        "allow_expired_certs": True,
        "_internal_format_check": True,
    }
    if copy_type:
        export_params["copy_type"] = copy_type

    exp_res = await BidDocxExportSkill().safe_execute(
        SkillContext(
            project_id=project_id,
            db=db,
            llm=None,
            parameters=export_params,
        )
    )
    if not exp_res.success or not exp_res.data:
        raise HTTPException(status_code=400, detail=exp_res.error or "项目标书导出失败，无法检查版式")

    output_path = str(exp_res.data.get("output_path") or "")
    chk_res = await DocxFormatSkill().safe_execute(
        SkillContext(
            project_id=project_id,
            db=db,
            llm=None,
            parameters={
                "file_path": output_path,
                "template": target_tpl,
                "mode": "check",
                "config": {"heading_level_shift": 1},
            },
        )
    )
    if not chk_res.success:
        return {"success": False, "error": chk_res.error or "版式合规检查失败"}

    return {
        "success": True,
        "project_id": project_id,
        "template": target_tpl,
        "output_path": output_path,
        "generated_chapters": exp_res.data.get("generated_chapters", ""),
        "format_warning": exp_res.data.get("format_warning"),
        "data": chk_res.data,
    }


@router.post("/revision")
async def compare_docx_revisions(
    original: UploadFile = File(...),
    revised: UploadFile = File(...),
    author: str = Query("BidMaster-Pro", description="修订作者名"),
    async_mode: bool = Query(False),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """上传原版与修改版 .docx，生成带标准 Word 修订痕迹（w:ins / w:del）的对比文档。"""
    from services.format.skills.revision_skill import RevisionSkill

    orig_bytes = await _read_upload_limited(original)
    rev_bytes = await _read_upload_limited(revised)
    if not orig_bytes or not rev_bytes:
        raise HTTPException(status_code=400, detail="请同时上传原版与修改版 .docx 文档")
    orig_name = _validate_docx_upload(original.filename, orig_bytes, label="原版文档")
    rev_name = _validate_docx_upload(revised.filename, rev_bytes, label="修改版文档")

    uid = str(current_user.id)
    normalized_author = (author or "").strip() or "BidMaster-Pro"

    if async_mode:
        orig_sha256 = _sha256_bytes(orig_bytes)
        rev_sha256 = _sha256_bytes(rev_bytes)
        dedup_key = build_word_task_dedup_key(
            user_id=uid,
            operation="revision",
            content_hashes={"original": orig_sha256, "revised": rev_sha256},
            template="",
            params={"author": normalized_author},
        )

        def _prepare_revision_uploads() -> dict[str, Any]:
            op = _safe_upload_path(orig_name, prefix="rev_orig_", user_id=uid)
            rp = _safe_upload_path(rev_name, prefix="rev_new_", user_id=uid)
            op.write_bytes(orig_bytes)
            rp.write_bytes(rev_bytes)
            return {"orig_path": op, "rev_path": rp}

        return await _submit_word_async_task(
            task_type="doc_revision",
            operation="revision",
            coro_fn=_do_revision_task,
            dedup_key=dedup_key,
            owner_id=uid,
            project_id=None,
            projectless_only=True,
            meta={
                "tool": "revision",
                "filename": f"{orig_name} vs {rev_name}",
                "orig_filename": orig_name,
                "rev_filename": rev_name,
                "author": normalized_author,
                "original_sha256": orig_sha256,
                "revised_sha256": rev_sha256,
            },
            concurrency_task_types=WORD_STANDALONE_TASK_TYPES,
            prepare_fn=_prepare_revision_uploads,
            uid=uid,
            author=normalized_author,
            orig_filename=orig_name,
        )

    orig_path = _safe_upload_path(orig_name, prefix="rev_orig_", user_id=uid)
    rev_path = _safe_upload_path(rev_name, prefix="rev_new_", user_id=uid)
    orig_path.write_bytes(orig_bytes)
    rev_path.write_bytes(rev_bytes)

    skill = RevisionSkill()
    res = await skill.safe_execute(
        SkillContext(
            project_id="",
            db=db,
            llm=None,
            parameters={
                "original_path": str(orig_path),
                "revised_path": str(rev_path),
                "output_dir": str(_get_user_upload_dir(uid, ensure=True)),
                "author": normalized_author,
            },
        )
    )
    if res.success and res.data:
        data = dict(res.data)
        out_p = str(data.get("output_path", ""))
        if out_p and Path(out_p).exists():
            orig_stem = Path(orig_name or "document").stem
            data["file_name"] = f"{orig_stem}_修订对比.docx"
        return {"success": True, "data": data}

    return {"success": False, "error": res.error or "修订对比文档生成失败"}


def _format_volume_export_response(res: dict[str, Any]) -> dict[str, Any]:
    return {
        "project_id": res["project_id"],
        "export_id": res["export_id"],
        "export_version": res["export_version"],
        "is_draft": bool(res.get("is_draft", False)),
        "template": res["template"],
        "include_pdf": bool(res.get("include_pdf", False)),
        "status": res["status"],
        "all_completed": bool(res["all_completed"]),
        "zip_path": res["zip_path"],
        "zip_filename": res["zip_filename"],
        "download_url": res["download_url"],
        "volumes": res["volumes"],
        "missing_items": res.get("missing_items") or [],
        "warnings": res.get("warnings") or [],
        "completed_chapters": res.get("completed_chapters", 0),
        "total_chapters": res.get("total_chapters", 0),
        "progress_ratio": res.get("progress_ratio", ""),
        "unready_chapters": res.get("unready_chapters") or [],
        "generated_chapters": res.get("generated_chapters", ""),
        "files": res.get("files") or [],
        "total_size": res.get("total_size", 0),
    }


async def _do_volume_plan_task(
    task: AsyncTask,
    *,
    target_project_id: str,
    llm: Any,
    user_instruction: str,
    target_volume_count: int | None,
    template: str | None,
    current_volume_groups: list[dict[str, Any]] | None,
) -> dict[str, Any]:
    from services.format.volume_planner import plan_volumes_with_ai

    def _on_progress(prog: float, msg: str) -> None:
        if not task.cancel_event.is_set():
            task.progress = prog
            task.progress_message = msg

    async with async_session()() as bg_db:
        return await plan_volumes_with_ai(
            target_project_id,
            bg_db,
            llm=llm,
            user_instruction=user_instruction,
            target_volume_count=target_volume_count,
            template=template,
            current_volume_groups=current_volume_groups,
            progress_cb=_on_progress,
            cancel_check=task.cancel_event.is_set,
            auto_save=True,
        )


async def _do_volume_export_task(
    task: AsyncTask,
    *,
    target_project_id: str,
    effective_template: str,
    include_pdf: bool,
    copy_type: str | None,
    company_profile_id: str | None,
    enable_watermark: bool | None,
    watermark_text: str | None,
    allow_expired_certs: bool,
    is_draft: bool,
    expected_export_version: str | None,
    user_id: str,
    volume_groups: list[dict[str, Any]] | None,
) -> dict[str, Any]:
    from services.company_vault import ExportBlockedError
    from services.format.skills.bid_docx_export_skill import export_project_volumes

    def _on_progress(prog: float, msg: str) -> None:
        if not task.cancel_event.is_set():
            task.progress = prog
            task.progress_message = msg

    async with async_session()() as bg_db:
        try:
            res = await export_project_volumes(
                project_id=target_project_id,
                db=bg_db,
                template=effective_template,
                include_pdf=include_pdf,
                copy_type=copy_type,
                company_profile_id=company_profile_id,
                enable_watermark=enable_watermark,
                watermark_text=watermark_text,
                allow_expired_certs=allow_expired_certs,
                is_draft=is_draft,
                expected_export_version=expected_export_version,
                user_id=user_id,
                llm=get_llm_gateway(),
                volume_groups=volume_groups,
                progress_cb=_on_progress,
                cancel_check=task.cancel_event.is_set,
            )
            _on_progress(1.0, "全部分册独立导出完成")
            return _format_volume_export_response(res)
        except ExportBlockedError as exc:
            raise RuntimeError(exc.message) from exc


@router.get("/volume-plan-context/{project_id}")
async def get_volume_plan_context_route(
    project_id: str,
    template: str | None = Query(None, description="当前选用的导出样式模板（可选）"),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """读取项目分册编排上下文：招标文件分册/装订要求、建议样式模板、已保存分册方案与大纲章节元数据。"""
    from services.format.volume_planner import collect_volume_plan_context

    project = await load_project_with_access(db, project_id, current_user)
    try:
        return await collect_volume_plan_context(
            str(project.id),
            db,
            template=template,
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.put("/volume-plan/{project_id}")
async def save_project_volume_plan_route(
    project_id: str,
    payload: SaveVolumePlanPayload,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """持久化保存（或清空）项目的分册编排方案，下次打开导出页自动恢复。"""
    from services.format.volume_planner import save_volume_plan_to_project

    project = await load_project_with_access(db, project_id, current_user)
    try:
        saved = await save_volume_plan_to_project(
            db,
            str(project.id),
            volume_groups=[g.model_dump() for g in payload.volume_groups],
            origin=payload.origin,
            basis_summary=payload.basis_summary or "",
            is_refinement=bool(payload.is_refinement),
            applied_tender_requirements=bool(payload.applied_tender_requirements),
            applied_user_instruction=bool(payload.applied_user_instruction),
            warnings=payload.warnings,
            template_recommendation=payload.template_recommendation,
        )
        return {
            "success": True,
            "project_id": str(project.id),
            "saved_volume_plan": saved,
        }
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.post("/plan-volumes/{project_id}")
async def plan_project_volumes_route(
    project_id: str,
    payload: PlanVolumesPayload | None = None,
    async_mode: bool = Query(False, description="是否以异步后台任务方式执行并返回实时进度 task_id"),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """调用 AI 依据招标文件分册要求、用户自定义要求（分成几册/怎么分）与已有方案生成或微调分册并自动落库保存。"""
    from core.exceptions import JsonRepairError, LLMGatewayError
    from services.format.volume_planner import plan_volumes_with_ai
    from services.llm_factory import AgentDisabledError

    project = await load_project_with_access(db, project_id, current_user)
    req = payload or PlanVolumesPayload()
    llm = await _get_export_llm(db)
    serialized_current = (
        [g.model_dump() for g in req.current_volume_groups]
        if req.current_volume_groups is not None
        else None
    )

    if async_mode:
        pid = str(project.id)
        uid = str(current_user.id)
        tm = TaskManager.instance()
        active = tm.get_active_task(project_id=pid, task_types={"volume_plan"})
        if active is not None:
            return {
                "task_id": active.task_id,
                "task_type": active.task_type,
                "status": active.status.value,
                "already_running": True,
            }
        bg_task = await tm.submit(
            "volume_plan",
            _do_volume_plan_task,
            pass_task=True,
            timeout=180,
            owner_id=uid,
            project_id=pid,
            meta={
                "project_name": str(getattr(project, "name", "") or ""),
                "is_refinement": bool(serialized_current),
                "template": req.template or "",
            },
            target_project_id=pid,
            llm=llm,
            user_instruction=req.user_instruction or "",
            target_volume_count=req.target_volume_count,
            template=req.template,
            current_volume_groups=serialized_current,
        )
        return {
            "task_id": bg_task.task_id,
            "task_type": bg_task.task_type,
            "status": bg_task.status.value,
            "already_running": False,
        }

    try:
        return await plan_volumes_with_ai(
            str(project.id),
            db,
            llm=llm,
            user_instruction=req.user_instruction or "",
            target_volume_count=req.target_volume_count,
            template=req.template,
            current_volume_groups=serialized_current,
            auto_save=True,
        )
    except (AgentDisabledError, LLMGatewayError, JsonRepairError):
        raise
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"AI 智能分册失败：{exc}")


@router.post("/export-volumes/{project_id}")
async def export_project_volumes_route(
    project_id: str,
    payload: ExportVolumesPayload | None = None,
    async_mode: bool = Query(False, description="是否以异步后台任务方式执行并返回逐册导出进度 task_id"),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """按项目顶层章节或自定义分册拆分为多个独立 .docx 分册并打包为 .zip（支持 async_mode 逐册实时进度）。"""
    from services.company_vault import ExportBlockedError
    from services.format.skills.bid_docx_export_skill import (
        export_project_volumes,
        normalize_export_template,
    )

    project = await load_project_with_access(db, project_id, current_user)
    req = payload or ExportVolumesPayload()

    raw_template = (req.template or "").strip()
    if not raw_template and isinstance(project.config, dict) and project.config.get("export_template"):
        raw_template = str(project.config.get("export_template"))
    effective_template = normalize_export_template(raw_template or "通用标准标书")
    serialized_groups = (
        [g.model_dump() for g in req.volume_groups]
        if req.volume_groups is not None
        else None
    )

    if async_mode:
        pid = str(project.id)
        uid = str(current_user.id)
        tm = TaskManager.instance()
        active = tm.get_active_task(project_id=pid, task_types={"volume_export"})
        if active is not None:
            return {
                "task_id": active.task_id,
                "task_type": active.task_type,
                "status": active.status.value,
                "already_running": True,
            }
        bg_task = await tm.submit(
            "volume_export",
            _do_volume_export_task,
            pass_task=True,
            timeout=600,
            owner_id=uid,
            project_id=pid,
            meta={
                "project_name": str(getattr(project, "name", "") or ""),
                "template": effective_template,
                "include_pdf": bool(req.include_pdf),
                "is_draft": bool(req.is_draft),
                "volume_count": len(serialized_groups) if serialized_groups else 0,
            },
            target_project_id=pid,
            effective_template=effective_template,
            include_pdf=bool(req.include_pdf),
            copy_type=req.copy_type,
            company_profile_id=req.company_profile_id,
            enable_watermark=req.enable_watermark,
            watermark_text=req.watermark_text,
            allow_expired_certs=bool(req.allow_expired_certs),
            is_draft=bool(req.is_draft),
            expected_export_version=req.export_version,
            user_id=uid,
            volume_groups=serialized_groups,
        )
        return {
            "task_id": bg_task.task_id,
            "task_type": bg_task.task_type,
            "status": bg_task.status.value,
            "already_running": False,
        }

    try:
        res = await export_project_volumes(
            project_id=str(project.id),
            db=db,
            template=effective_template,
            include_pdf=bool(req.include_pdf),
            copy_type=req.copy_type,
            company_profile_id=req.company_profile_id,
            enable_watermark=req.enable_watermark,
            watermark_text=req.watermark_text,
            allow_expired_certs=bool(req.allow_expired_certs),
            is_draft=bool(req.is_draft),
            expected_export_version=req.export_version,
            user_id=str(current_user.id),
            llm=get_llm_gateway(),
            volume_groups=serialized_groups,
        )
    except ExportBlockedError as exc:
        return JSONResponse(
            status_code=exc.status_code,
            content={
                "detail": exc.message,
                "code": exc.code,
                **exc.payload,
            },
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"分册导出失败：{exc}")

    return _format_volume_export_response(res)


@router.post("/package/{project_id}")
async def package_project_route(
    project_id: str,
    payload: PackageProjectPayload | None = None,
    template: str | None = Query(None, description="排版模板"),
    include_pdf: bool = Query(True, description="是否同时转换并打包PDF"),
    split_volumes: bool = Query(False, description="是否按顶层分册拆分为多个独立Word打包"),
    copy_type: str = Query("正本", description="正本/副本标识"),
    allow_expired_certs: bool = Query(False, description="是否允许引用已过期证照导出草稿"),
    is_draft: bool = Query(False, description="是否显式导出草稿版本"),
    export_version: str | None = Query(None, description="可选绑定预检版本摘要"),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """打包项目投标文件为 .zip（支持 split_volumes=True 按顶层目录拆分为多册独立 Word 打包）。"""
    from services.format.skills.bid_docx_export_skill import normalize_export_template
    from services.format.skills.bid_package_skill import BidPackageSkill

    project = await load_project_with_access(db, project_id, current_user)

    req_tpl = template or (payload.template if payload else None)
    if not req_tpl and isinstance(project.config, dict) and project.config.get("export_template"):
        req_tpl = str(project.config.get("export_template"))
    effective_template = normalize_export_template(req_tpl or "通用标准标书")

    effective_include_pdf = (
        bool(payload.include_pdf) if (payload is not None and payload.include_pdf is not None) else bool(include_pdf)
    )
    effective_split_volumes = (
        bool(payload.split_volumes)
        if (payload is not None and payload.split_volumes is not None)
        else bool(split_volumes)
    )
    effective_copy_type = (
        payload.copy_type if (payload is not None and payload.copy_type) else copy_type
    )
    effective_allow_expired = (
        bool(payload.allow_expired_certs)
        if (payload is not None and payload.allow_expired_certs is not None)
        else bool(allow_expired_certs)
    )
    effective_is_draft = (
        bool(payload.is_draft)
        if (payload is not None and payload.is_draft is not None)
        else bool(is_draft)
    )
    effective_export_version = (
        payload.export_version
        if (payload is not None and payload.export_version)
        else export_version
    )

    pkg_params: dict = {
        "project_id": str(project.id),
        "template": effective_template,
        "copy_type": effective_copy_type,
        "include_pdf": effective_include_pdf,
        "split_volumes": effective_split_volumes,
        "fresh_export": True,
        "allow_expired_certs": effective_allow_expired,
        "is_draft": effective_is_draft,
        "user_id": str(current_user.id),
    }
    if effective_export_version:
        pkg_params["expected_export_version"] = effective_export_version
    if payload is not None:
        if payload.company_profile_id is not None:
            pkg_params["company_profile_id"] = payload.company_profile_id
        if payload.enable_watermark is not None:
            pkg_params["enable_watermark"] = payload.enable_watermark
        if payload.watermark_text is not None:
            pkg_params["watermark_text"] = payload.watermark_text
        if payload.volume_groups is not None:
            pkg_params["volume_groups"] = [g.model_dump() for g in payload.volume_groups]

    pkg_res = await BidPackageSkill().safe_execute(
        SkillContext(
            project_id=str(project.id),
            db=db,
            llm=get_llm_gateway(),
            parameters=pkg_params,
        )
    )
    if not pkg_res.success:
        err = pkg_res.error or "打包导出失败"
        if isinstance(pkg_res.data, dict) and pkg_res.data.get("blocked"):
            return JSONResponse(
                status_code=int(pkg_res.data.get("status_code") or 400),
                content={"detail": err, **pkg_res.data},
            )
        if isinstance(pkg_res.data, dict) and pkg_res.data.get("status_code") in (400, 404, 409):
            raise HTTPException(status_code=int(pkg_res.data["status_code"]), detail=err)
        if "项目不存在" in err:
            raise HTTPException(status_code=404, detail=err)
        if "没有已生成正文" in err or "导出已拦截" in err:
            raise HTTPException(status_code=400, detail=err)
        raise HTTPException(status_code=500, detail=err)

    data = pkg_res.data or {}
    return {
        "project_id": str(project.id),
        "export_id": data.get("export_id"),
        "export_version": data.get("export_version"),
        "is_draft": bool(data.get("is_draft", effective_is_draft)),
        "include_pdf": bool(data.get("include_pdf", effective_include_pdf)),
        "status": data.get("status") or ("completed" if not (data.get("missing_items") or []) else "partial"),
        "all_completed": bool(data.get("all_completed", not (data.get("missing_items") or []))),
        "template": data.get("template") or effective_template,
        "split_volumes": bool(data.get("split_volumes", effective_split_volumes)),
        "output_path": data.get("output_path"),
        "zip_path": data.get("zip_path") or data.get("output_path"),
        "download_url": data.get("download_url"),
        "filename": data.get("filename"),
        "zip_filename": data.get("zip_filename") or data.get("filename"),
        "volumes": data.get("volumes") or [],
        "actual_formats": data.get("actual_formats"),
        "missing_formats": data.get("missing_formats"),
        "pdf_status": data.get("pdf_status"),
        "pdf_error": data.get("pdf_error"),
        "missing_items": data.get("missing_items") or [],
        "completed_chapters": data.get("completed_chapters", 0),
        "total_chapters": data.get("total_chapters", 0),
        "progress_ratio": data.get("progress_ratio", ""),
        "unready_chapters": data.get("unready_chapters") or [],
        "files": data.get("files") or [],
        "total_size": data.get("total_size", 0),
        "generated_chapters": data.get("generated_chapters", ""),
        "warnings": pkg_res.warnings or [],
    }
