from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
import errno
import hashlib
import logging
import os
import shutil
import uuid
from pathlib import Path
from typing import Any, Sequence

from fastapi import APIRouter, Depends, HTTPException, Query, UploadFile, File
from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select

from services.database import get_db, async_session
from services.middleware.rbac_middleware import get_current_user, load_project_with_access
from services.models import Project, Document, DocumentType, Analysis, Outline, ProjectStatus, User
from services.llm_factory import get_agent_llm, get_llm_gateway
from services.interpret.persistence import (
    HistorySnapshotNotFoundError,
    HistoryVersionMismatchError,
    StaleTenderVersionError,
    _merge_clean_dimensions,
    append_tender_qa_entry,
    archive_current_analysis_snapshot,
    clear_tender_qa_history,
    get_analysis_history,
    get_analysis_tender_version,
    get_tender_qa_history,
    has_valid_clean_dimensions,
    has_valid_interpret_analysis,
    has_valid_key_points,
    is_analysis_current_for_version,
    is_history_entry_restorable,
    load_project_fresh,
    load_project_tender_docs,
    record_tender_change_and_invalidate,
    resolve_current_tender_version,
    restore_analysis_from_history,
    upsert_analysis,
    verify_tender_version,
)
from core.settings import get_settings
from core.skill_engine.base import SkillContext
from core.task_manager import TaskManager, TaskStatus, ensure_task_access

logger = logging.getLogger(__name__)
router = APIRouter(dependencies=[Depends(get_current_user)])

MAX_FILE_SIZE = 100 * 1024 * 1024
UPLOAD_CHUNK_SIZE = 1024 * 1024
ALLOWED_EXTENSIONS = {".pdf", ".docx", ".doc", ".txt", ".wps", ".md"}
STAGING_SUBDIR = "_staging"


@dataclass(slots=True)
class _StagedUpload:
    orig_name: str
    norm_name: str
    safe_name: str
    staged_path: Path
    file_size: int
    content_sha256: str


def clean_filename(filename: str | None) -> str:
    """清洗上传文件名：去目录部分与非法字符，防路径穿越与同名覆盖。"""
    import re

    name = Path(filename or "").name
    name = re.sub(r'[\\/:*?"<>|\s]+', "_", name)
    return name or f"upload_{uuid.uuid4().hex[:8]}"


def _normalize_upload_filename(raw_filename: str | None) -> str:
    """规范化上传文件名：去除首尾空白与路径前缀，阻断空文件名或目录名。"""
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


def _cleanup_staging_dir(batch_staging_dir: Path | None, staging_root: Path) -> None:
    """安全回收单次上传批次的临时暂存目录；若暂存根目录已空则一并清理。"""
    if batch_staging_dir is None:
        return
    try:
        resolved_root = staging_root.resolve()
        resolved_batch = batch_staging_dir.resolve()
        if resolved_root in resolved_batch.parents and resolved_batch.exists():
            shutil.rmtree(resolved_batch)
    except Exception as exc:
        logger.warning("[上传暂存清理] 清理批次暂存目录失败(%s): %s", batch_staging_dir, exc)
    try:
        if staging_root.exists() and not any(staging_root.iterdir()):
            staging_root.rmdir()
    except OSError:
        pass


def _cleanup_empty_project_dir(upload_dir: Path) -> None:
    """仅当目录位于 projects_dir 内且为空时回收，避免失败上传残留空项目目录。"""
    try:
        projects_root = get_settings().get_projects_dir().resolve()
        resolved_dir = upload_dir.resolve()
        if projects_root in resolved_dir.parents and resolved_dir.is_dir():
            if not any(resolved_dir.iterdir()):
                resolved_dir.rmdir()
    except OSError:
        pass


def _allocate_project_file_path(upload_dir: Path, safe_name: str, reserved: set[Path]) -> Path:
    """分配项目目录下不冲突的新物理文件路径，避免覆盖已有附件或同批冲突。"""
    for _ in range(16):
        candidate = upload_dir / f"{uuid.uuid4().hex[:8]}_{safe_name}"
        if candidate not in reserved and not candidate.exists():
            reserved.add(candidate)
            return candidate
    candidate = upload_dir / f"{uuid.uuid4().hex}_{safe_name}"
    reserved.add(candidate)
    return candidate


def _place_staged_file(staged_path: Path, dest_path: Path) -> None:
    """将暂存文件原子搬迁至正式项目目录；跨文件系统时先写同目录临时文件再原子替换。"""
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


async def _stage_upload_file(
    upload_file: UploadFile,
    *,
    index: int,
    orig_name: str,
    batch_staging_dir: Path,
    max_file_size: int,
    chunk_size: int,
) -> _StagedUpload:
    """流式读取单个上传文件至暂存目录，同时校验空文件与大小上限并计算 SHA-256。"""
    safe_name = clean_filename(orig_name)
    staged_path = batch_staging_dir / f"{index:04d}_{uuid.uuid4().hex[:8]}_{safe_name}"
    read_size = max(1, min(chunk_size, max_file_size + 1))
    hasher = hashlib.sha256()
    total_bytes = 0

    with open(staged_path, "wb") as out_f:
        while True:
            chunk = await upload_file.read(read_size)
            if not chunk:
                break
            total_bytes += len(chunk)
            if total_bytes > max_file_size:
                raise HTTPException(
                    status_code=400,
                    detail=f"文件大小超过限制({_format_size_limit(max_file_size)}): {orig_name}",
                )
            out_f.write(chunk)
            hasher.update(chunk)

    if total_bytes == 0:
        raise HTTPException(
            status_code=400,
            detail=f"文件内容为空，请重新选择文件: {orig_name}",
        )

    return _StagedUpload(
        orig_name=orig_name,
        norm_name=orig_name.strip(),
        safe_name=safe_name,
        staged_path=staged_path,
        file_size=total_bytes,
        content_sha256=hasher.hexdigest(),
    )


INTERPRET_TASK_TYPES = {
    "tender_parse",
    "tender_interpret",
    "interpret_refine",
    "interpret_key_points",
    "interpret_scoring_matrix",
    "interpret_risk_alert",
    "mandatory_extract",
}

# project_id -> {task_type: task_id}，用于防止同项目解析/解读并发双跑
_PROJECT_TASKS: dict[str, dict[str, str]] = {}


def _unlink_project_files(file_paths: Sequence[str | Path | None]) -> None:
    """事务提交后安全清理项目目录下的旧物理文件（限制在 projects_dir 内防越权删文件）。"""
    projects_root = get_settings().get_projects_dir().resolve()
    for raw_path in file_paths:
        if not raw_path:
            continue
        try:
            fp = Path(raw_path).resolve()
            if projects_root in fp.parents and fp.is_file():
                fp.unlink(missing_ok=True)
        except Exception as exc:
            logger.warning("[文档清理] 清理磁盘文件失败(%s): %s", raw_path, exc)


def _cancel_project_interpret_tasks(project_id: str) -> int:
    """取消项目所有正在执行的解析/解读/重点提炼/评分矩阵/风险预警/必响应提取任务。"""
    tm = TaskManager.instance()
    pid = str(project_id)
    candidate_ids: set[str] = set()

    for task in tm.list_tasks(
        project_id=pid,
        task_types=INTERPRET_TASK_TYPES,
        active_only=True,
    ):
        candidate_ids.add(task.task_id)

    for tid in list(_PROJECT_TASKS.get(pid, {}).values()):
        task = tm.get_task(tid)
        if task and task.status in (TaskStatus.PENDING, TaskStatus.RUNNING):
            candidate_ids.add(task.task_id)

    cancelled = 0
    for tid in candidate_ids:
        if tm.cancel_task(tid):
            cancelled += 1

    _PROJECT_TASKS.pop(pid, None)
    return cancelled


def _stale_task_result(
    expected_version: str | None,
    current_version: str,
    error: str | None = None,
) -> dict:
    return {
        "success": False,
        "stale": True,
        "discarded": True,
        "data": None,
        "expected_tender_version": expected_version,
        "current_tender_version": current_version,
        "error": error or "招标附件已变更或删除，本次任务结果已过期并丢弃",
        "warnings": [],
    }


def _task_matches_tender_version(task, current_tender_version: str) -> bool:
    if task is None:
        return False
    meta = getattr(task, "meta", None)
    if not isinstance(meta, dict):
        return True
    task_ver = meta.get("tender_version")
    if isinstance(task_ver, str) and task_ver.strip():
        return task_ver.strip() == current_tender_version
    return True


def _running_task(project_id: str, task_type: str):
    tm = TaskManager.instance()
    pid = str(project_id)
    tid = _PROJECT_TASKS.get(pid, {}).get(task_type)
    if tid:
        task = tm.get_task(tid)
        if task and task.status in (TaskStatus.PENDING, TaskStatus.RUNNING):
            return task
    return tm.get_active_task(project_id=pid, task_types={task_type})


def _find_active_interpret_task(project_id: str, *, current_tender_version: str | None = None):
    tm = TaskManager.instance()
    pid = str(project_id)
    active_candidates = []
    seen: set[str] = set()
    for tid in _PROJECT_TASKS.get(pid, {}).values():
        task = tm.get_task(tid)
        if task and task.status in (TaskStatus.PENDING, TaskStatus.RUNNING):
            if current_tender_version and not _task_matches_tender_version(task, current_tender_version):
                continue
            active_candidates.append(task)
            seen.add(task.task_id)

    for task in tm.list_tasks(project_id=pid, task_types=INTERPRET_TASK_TYPES, active_only=True):
        if task.task_id in seen:
            continue
        if current_tender_version and not _task_matches_tender_version(task, current_tender_version):
            continue
        active_candidates.append(task)
        seen.add(task.task_id)

    if active_candidates:
        active_candidates.sort(key=lambda t: (t.seq, t.created_at), reverse=True)
        return active_candidates[0]
    return None


def _find_latest_interpret_task(project_id: str, *, current_tender_version: str | None = None):
    tm = TaskManager.instance()
    pid = str(project_id)
    terminal_statuses = (TaskStatus.COMPLETED, TaskStatus.FAILED, TaskStatus.CANCELLED)
    candidates = []
    seen: set[str] = set()

    for task in tm.list_tasks(
        project_id=pid,
        task_types=INTERPRET_TASK_TYPES,
        terminal_only=True,
        max_age_seconds=1800,
    ):
        if current_tender_version and not _task_matches_tender_version(task, current_tender_version):
            continue
        candidates.append(task)
        seen.add(task.task_id)

    for tid in _PROJECT_TASKS.get(pid, {}).values():
        if tid in seen:
            continue
        task = tm.get_task(tid)
        if (
            task
            and task.status in terminal_statuses
            and (not task.project_id or task.project_id == pid)
        ):
            if current_tender_version and not _task_matches_tender_version(task, current_tender_version):
                continue
            candidates.append(task)
            seen.add(task.task_id)

    if not candidates:
        return None
    candidates.sort(key=lambda t: (t.seq, t.completed_at or t.created_at), reverse=True)
    return candidates[0]


def _ensure_no_full_interpret_conflict(project_id: str) -> None:
    if (
        _running_task(project_id, "tender_parse")
        or _running_task(project_id, "tender_interpret")
        or _running_task(project_id, "interpret_refine")
    ):
        raise HTTPException(
            status_code=409,
            detail="当前项目正在执行解析、全量解读或定向补充解读，请稍后再试",
        )


def _remember_task(project_id: str, task_type: str, task_id: str):
    tasks = _PROJECT_TASKS.setdefault(str(project_id), {})
    # 清理终态旧条目，避免字典只增不减（项目删除后残留）
    for ttype, tid in list(tasks.items()):
        t = TaskManager.instance().get_task(tid)
        if not t or t.status not in (TaskStatus.PENDING, TaskStatus.RUNNING):
            del tasks[ttype]
    tasks[task_type] = task_id


def clear_project_task_cache(project_id: str) -> None:
    """删除项目时清理内存中的解析/解读任务映射缓存。"""
    _PROJECT_TASKS.pop(str(project_id), None)


def _safe_positive_int(value: Any) -> int | None:
    try:
        num = int(value)
        return num if num > 0 else None
    except (TypeError, ValueError):
        return None


def _safe_non_negative_int(value: Any, default: int = 0) -> int:
    try:
        num = int(value)
        return num if num >= 0 else default
    except (TypeError, ValueError):
        return default


def _infer_doc_page_count(parsed_content: str | None, doc_metadata: dict | None) -> int | None:
    """优先取 doc_metadata.page_count/pages，否则从 parsed_content 中解析最大 [[P:n]] 页码。"""
    if isinstance(doc_metadata, dict):
        for key in ("page_count", "pages"):
            val = _safe_positive_int(doc_metadata.get(key))
            if val is not None:
                return val
    if parsed_content:
        from core.doc_engine.parsers.pdf_parser import PAGE_ANCHOR_RE

        max_page = 0
        for line in parsed_content.splitlines():
            m = PAGE_ANCHOR_RE.match(line.strip())
            if m:
                pno = int(m.group(1))
                if pno > max_page:
                    max_page = pno
        if max_page > 0:
            return max_page
    return None


def _format_tender_docs_corpus(docs: Sequence[Document]) -> str:
    """将多份已解析招标文档统一封装为带 [[DOC:{doc_id}|{original_name}]] 边界头的语料。"""
    from core.doc_engine.tender_locator import format_multi_doc_tender_text

    items = [
        {
            "doc_id": str(d.id),
            "file_name": d.original_name or str(d.id),
            "text": d.parsed_content or "",
        }
        for d in docs
        if (d.parsed_content or "").strip()
    ]
    return format_multi_doc_tender_text(items)


def _build_doc_payloads_for_skills(docs: Sequence[Document]) -> list[dict[str, Any]]:
    payloads: list[dict[str, Any]] = []
    for d in docs:
        if not (d.parsed_content or "").strip():
            continue
        meta = d.doc_metadata if isinstance(d.doc_metadata, dict) else {}
        name = d.original_name or str(d.id)
        payloads.append({
            "doc_id": str(d.id),
            "doc_name": name,
            "file_name": name,
            "content": d.parsed_content,
            "page_count": _infer_doc_page_count(d.parsed_content, meta),
        })
    return payloads


def _render_document_preview(
    parsed_content: str,
    *,
    page_start: int | None = None,
    page_end: int | None = None,
    max_chars: int = 200000,
    paginate_fallback: bool = False,
    page_count_hint: int | None = None,
) -> tuple[str, int]:
    """渲染单文档预览：含 [[P:n]] 时保留可读页分隔并支持按页切片；老数据按需使用确定性估算分页或原样兼容返回。"""
    from core.doc_engine.parsers.legacy_doc import ensure_virtual_page_anchors
    from core.doc_engine.parsers.pdf_parser import DOC_ANCHOR_RE, PAGE_ANCHOR_RE

    raw_lines = parsed_content.splitlines()
    has_page_anchor = any(PAGE_ANCHOR_RE.match(ln.strip()) for ln in raw_lines)

    if not has_page_anchor:
        if paginate_fallback or page_start is not None or page_end is not None:
            virtual_content, _, _ = ensure_virtual_page_anchors(
                parsed_content,
                page_count_hint=page_count_hint,
            )
            raw_lines = virtual_content.splitlines()
            has_page_anchor = any(PAGE_ANCHOR_RE.match(ln.strip()) for ln in raw_lines)
        if not has_page_anchor:
            cleaned_lines = [ln for ln in raw_lines if not DOC_ANCHOR_RE.match(ln.strip())]
            full_text = "\n".join(cleaned_lines)
            return full_text[:max_chars], len(full_text)

    norm_start = page_start
    norm_end = page_end
    if norm_start is not None and norm_end is not None and norm_start > norm_end:
        norm_start, norm_end = norm_end, norm_start

    if norm_start is not None or norm_end is not None:
        pages_map: dict[int, list[str]] = {}
        current_page: int | None = None
        for ln in raw_lines:
            st = ln.strip()
            if DOC_ANCHOR_RE.match(st):
                continue
            pm = PAGE_ANCHOR_RE.match(st)
            if pm:
                current_page = int(pm.group(1))
                pages_map.setdefault(current_page, [])
            elif current_page is not None:
                pages_map[current_page].append(ln)

        parts: list[str] = []
        for pno in sorted(pages_map.keys()):
            if norm_start is not None and pno < norm_start:
                continue
            if norm_end is not None and pno > norm_end:
                continue
            body = "\n".join(pages_map[pno]).strip()
            marker = f"\n─── 第 {pno} 页 ───\n"
            parts.append(f"{marker}{body}" if body else marker)
        full_text = "\n".join(parts).lstrip("\n")
        return full_text[:max_chars], len(full_text)

    out_chunks: list[str] = []
    for ln in raw_lines:
        st = ln.strip()
        if DOC_ANCHOR_RE.match(st):
            continue
        pm = PAGE_ANCHOR_RE.match(st)
        if pm:
            pno = int(pm.group(1))
            out_chunks.append(f"\n─── 第 {pno} 页 ───\n")
        else:
            out_chunks.append(ln + "\n")
    full_text = "".join(out_chunks).strip("\n")
    return full_text[:max_chars], len(full_text)


def build_project_document_structure(parsed_docs: Sequence[Any]) -> dict[str, Any]:
    """基于已解析文档集合构建全书多文件目录树与平铺章节列表。

    兼容 ORM Document 对象及字典输入，每份文档独立运行 SectionDetector().detect 并融合 PDF TOC。
    对缺少 `[[P:n]]` 锚点的存量文档自动使用确定性估算分页，确保目录页码、预览跳转与生成页范围引用口径一致。
    """
    from core.doc_engine.parsers.legacy_doc import ensure_virtual_page_anchors, has_page_anchors
    from core.doc_engine.parsers.pdf_parser import strip_page_anchors
    from core.doc_engine.section_detector import SectionDetector

    detector = SectionDetector()
    file_entries: list[dict[str, Any]] = []
    flat_sections: list[dict[str, Any]] = []
    total_pages = 0
    global_sec_seq = 0

    for idx, doc in enumerate(parsed_docs or (), start=1):
        if isinstance(doc, dict):
            doc_id = str(doc.get("doc_id") or doc.get("id") or f"doc_{idx}")
            file_name = str(doc.get("file_name") or doc.get("original_name") or f"招标文件{idx}")
            parsed_content = str(doc.get("parsed_content") or doc.get("text") or "")
            raw_meta = doc.get("doc_metadata") if isinstance(doc.get("doc_metadata"), dict) else doc.get("metadata")
            doc_meta = dict(raw_meta) if isinstance(raw_meta, dict) else {}
            precomputed_sections = doc.get("sections") if isinstance(doc.get("sections"), list) else None
        else:
            doc_id = str(getattr(doc, "id", "") or f"doc_{idx}")
            file_name = str(getattr(doc, "original_name", "") or f"招标文件{idx}")
            parsed_content = str(getattr(doc, "parsed_content", "") or "")
            raw_meta = getattr(doc, "doc_metadata", None)
            doc_meta = dict(raw_meta) if isinstance(raw_meta, dict) else {}
            precomputed_sections = None

        if not parsed_content.strip():
            continue

        real_anchors = has_page_anchors(parsed_content)
        meta_page_count = _infer_doc_page_count(parsed_content, doc_meta)
        if real_anchors:
            working_content = parsed_content
            page_count = meta_page_count
            page_estimated = bool(doc_meta.get("page_estimated", False))
        else:
            working_content, est_pages, _ = ensure_virtual_page_anchors(
                parsed_content,
                page_count_hint=meta_page_count,
            )
            page_count = est_pages or meta_page_count
            page_estimated = True

        char_count = len(strip_page_anchors(parsed_content))
        table_count = _safe_non_negative_int(doc_meta.get("table_count"), 0)
        toc = doc_meta.get("toc") if isinstance(doc_meta.get("toc"), list) else None

        if precomputed_sections is not None:
            raw_detected = precomputed_sections
        else:
            raw_detected = detector.detect(
                working_content,
                toc=toc,
                default_doc_id=doc_id,
                default_file_name=file_name,
            )

        file_sections: list[dict[str, Any]] = []
        for sec in raw_detected:
            if not isinstance(sec, dict):
                continue
            title = str(sec.get("title") or "").strip()
            if not title:
                continue
            global_sec_seq += 1
            level = _safe_positive_int(sec.get("level")) or 1
            sec_entry = {
                "id": f"sec_{global_sec_seq}",
                "title": title,
                "level": min(max(level, 1), 6),
                "doc_id": str(sec.get("doc_id") or doc_id),
                "file_name": str(sec.get("file_name") or file_name),
                "page_start": _safe_positive_int(sec.get("page_start")),
                "page_end": _safe_positive_int(sec.get("page_end")),
            }
            file_sections.append(sec_entry)
            flat_sections.append(sec_entry)

        if page_count is not None and page_count > 0:
            total_pages += page_count

        file_entries.append({
            "doc_id": doc_id,
            "file_name": file_name,
            "page_count": page_count,
            "page_estimated": page_estimated,
            "has_page_anchors": real_anchors,
            "char_count": char_count,
            "table_count": table_count,
            "sections": file_sections,
        })

    return {
        "files": file_entries,
        "sections": flat_sections,
        "total_files": len(file_entries),
        "total_pages": total_pages,
        "total_sections": len(flat_sections),
    }


def _extract_document_structure_view(bundle: dict[str, Any] | None) -> dict[str, Any] | None:
    if not isinstance(bundle, dict):
        return None
    files = bundle.get("files")
    if not isinstance(files, list):
        return None
    return {
        "files": files,
        "total_files": _safe_non_negative_int(bundle.get("total_files"), len(files)),
        "total_pages": _safe_non_negative_int(bundle.get("total_pages"), 0),
        "total_sections": _safe_non_negative_int(bundle.get("total_sections"), 0),
    }


def _is_stored_structure_stale_for_docs(
    stored: dict[str, Any],
    parsed_docs: Sequence[Document],
) -> bool:
    """判断已持久化的 _document_structure 是否相对当前 parsed_docs 已过期或缺失页码。"""
    if not parsed_docs:
        return False
    from core.doc_engine.parsers.legacy_doc import has_page_anchors

    stored_files = stored.get("files")
    if not isinstance(stored_files, list) or len(stored_files) != len(parsed_docs):
        return True

    docs_by_id = {str(d.id): d for d in parsed_docs}
    for f in stored_files:
        if not isinstance(f, dict):
            return True
        did = str(f.get("doc_id") or "")
        doc = docs_by_id.get(did)
        if doc is None:
            return True
        live_has_anchors = has_page_anchors(doc.parsed_content or "")
        if "has_page_anchors" not in f:
            # 旧版持久化快照未带 has_page_anchors 标记：若缺少页码或章节全无页码则动态重算
            secs = f.get("sections") if isinstance(f.get("sections"), list) else []
            if not _safe_positive_int(f.get("page_count")):
                return True
            if secs and not any(
                _safe_positive_int(s.get("page_start")) or _safe_positive_int(s.get("page_end"))
                for s in secs
                if isinstance(s, dict)
            ):
                return True
        elif bool(f.get("has_page_anchors")) != live_has_anchors:
            return True
        secs = f.get("sections") if isinstance(f.get("sections"), list) else []
        if secs and not any(
            _safe_positive_int(s.get("page_start")) or _safe_positive_int(s.get("page_end"))
            for s in secs
            if isinstance(s, dict)
        ):
            return True
    return False


def _resolve_analysis_document_structure(
    raw_dims: dict | None,
    parsed_docs: Sequence[Document],
    fallback_sections: list | None = None,
) -> dict[str, Any] | None:
    """优先读 dimensions['_document_structure']，存量缺失页码或文档已重解析时用 parsed_docs 动态重算。"""
    if isinstance(raw_dims, dict):
        stored = raw_dims.get("_document_structure")
        if (
            isinstance(stored, dict)
            and isinstance(stored.get("files"), list)
            and stored["files"]
            and not _is_stored_structure_stale_for_docs(stored, parsed_docs)
        ):
            return _extract_document_structure_view(stored)

    if parsed_docs:
        built = build_project_document_structure(parsed_docs)
        view = _extract_document_structure_view(built)
        if view and view["total_sections"] == 0 and isinstance(fallback_sections, list) and fallback_sections:
            norm_secs: list[dict[str, Any]] = []
            for idx, sec in enumerate(fallback_sections, 1):
                if not isinstance(sec, dict) or not str(sec.get("title") or "").strip():
                    continue
                norm_secs.append({
                    "id": str(sec.get("id") or f"sec_{idx}"),
                    "title": str(sec["title"]).strip(),
                    "level": _safe_positive_int(sec.get("level")) or 1,
                    "doc_id": str(sec.get("doc_id") or ""),
                    "file_name": str(sec.get("file_name") or ""),
                    "page_start": _safe_positive_int(sec.get("page_start")),
                    "page_end": _safe_positive_int(sec.get("page_end")),
                })
            if norm_secs and view["files"]:
                by_id = {f["doc_id"]: f for f in view["files"]}
                by_name = {f["file_name"]: f for f in view["files"]}
                for s in norm_secs:
                    target = by_id.get(s["doc_id"]) or by_name.get(s["file_name"]) or view["files"][0]
                    if not s["doc_id"]:
                        s["doc_id"] = target["doc_id"]
                    if not s["file_name"]:
                        s["file_name"] = target["file_name"]
                    target["sections"].append(s)
                view["total_sections"] = sum(len(f.get("sections") or []) for f in view["files"])
        return view

    if isinstance(fallback_sections, list) and fallback_sections:
        grouped: dict[str, dict[str, Any]] = {}
        for idx, sec in enumerate(fallback_sections, 1):
            if not isinstance(sec, dict) or not str(sec.get("title") or "").strip():
                continue
            did = str(sec.get("doc_id") or "default")
            fname = str(sec.get("file_name") or "招标文件")
            grp = grouped.setdefault(did, {
                "doc_id": did,
                "file_name": fname,
                "page_count": None,
                "page_estimated": False,
                "char_count": 0,
                "table_count": 0,
                "sections": [],
            })
            grp["sections"].append({
                "id": str(sec.get("id") or f"sec_{idx}"),
                "title": str(sec["title"]).strip(),
                "level": _safe_positive_int(sec.get("level")) or 1,
                "doc_id": did,
                "file_name": fname,
                "page_start": _safe_positive_int(sec.get("page_start")),
                "page_end": _safe_positive_int(sec.get("page_end")),
            })
        files_list = list(grouped.values())
        if files_list:
            return {
                "files": files_list,
                "total_files": len(files_list),
                "total_pages": 0,
                "total_sections": sum(len(f["sections"]) for f in files_list),
            }
    return None


def _aggregate_parsed_doc_metadata(parsed_docs: Sequence[Document]) -> dict[str, Any] | None:
    """汇总全部已解析招标文档的总页数、总表格数与总字符数（替代仅取 parsed_docs[0]）。"""
    if not parsed_docs:
        return None
    from core.doc_engine.parsers.pdf_parser import strip_page_anchors

    first_meta = dict(parsed_docs[0].doc_metadata) if isinstance(parsed_docs[0].doc_metadata, dict) else {}
    total_pages = 0
    has_pages = False
    any_estimated = False
    total_tables = 0
    total_chars = 0
    for d in parsed_docs:
        meta = d.doc_metadata if isinstance(d.doc_metadata, dict) else {}
        pc = _infer_doc_page_count(d.parsed_content, meta)
        if pc is not None and pc > 0:
            total_pages += pc
            has_pages = True
        if meta.get("page_estimated"):
            any_estimated = True
        total_tables += _safe_non_negative_int(meta.get("table_count"), 0)
        total_chars += len(strip_page_anchors(d.parsed_content or ""))

    agg = dict(first_meta)
    if has_pages:
        agg["page_count"] = total_pages
        agg["pages"] = total_pages
    agg["page_estimated"] = any_estimated
    agg["table_count"] = total_tables
    agg["tables_count"] = total_tables
    agg["char_count"] = total_chars
    agg["files_count"] = len(parsed_docs)
    return agg


async def get_project_tender_text(db: AsyncSession, project) -> str:
    """返回项目全部已解析招标文件的多文件边界封装文本（[[DOC:{doc_id}|{original_name}]]）。

    多文件上传时不再只取第一个（tender_doc_id），按 type='tender' 过滤并保留文件边界头，
    避免文件名蒸发与跨 PDF/DOCX 串页污染；strip_page_anchors 会同步剥离 [[DOC:...]] 与 [[P:...]]。
    """
    docs = await load_project_tender_docs(db, str(project.id), populate_existing=True)
    return _format_tender_docs_corpus(docs)


@router.post("/upload/{project_id}")
async def upload_tender_file(
    project_id: str,
    files: list[UploadFile] = File(...),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """整批原子上传招标文件（All-or-Nothing）：若存在同名招标附件则按替换处理，推进 tender_version、归档且失效旧分析。"""
    project = await load_project_with_access(db, project_id, current_user)
    if not files:
        raise HTTPException(status_code=400, detail="请至少选择一个招标文件")

    project_id_str = str(project.id)
    max_file_size = MAX_FILE_SIZE
    chunk_size = UPLOAD_CHUNK_SIZE

    # ── 阶段 1：预检与暂存（全量校验文件名/扩展名/重名/空文件/大小上限并写入受控暂存区）──
    validated_files: list[tuple[UploadFile, str]] = []
    seen_batch_names: set[str] = set()
    for file in files:
        orig_name = _normalize_upload_filename(file.filename)
        file_ext = Path(orig_name).suffix.lower()
        if file_ext not in ALLOWED_EXTENSIONS:
            raise HTTPException(status_code=400, detail=f"不支持的文件格式: {file_ext}")
        if orig_name in seen_batch_names:
            raise HTTPException(
                status_code=400,
                detail=f"同一批次包含重复文件名: {orig_name}，请去除重复文件后重试",
            )
        seen_batch_names.add(orig_name)
        validated_files.append((file, orig_name))

    staging_root = _get_staging_root()
    batch_staging_dir = staging_root / f"batch_{uuid.uuid4().hex}"
    staged_uploads: list[_StagedUpload] = []

    try:
        batch_staging_dir.mkdir(parents=True, exist_ok=True)
        for idx, (file, orig_name) in enumerate(validated_files):
            staged_uploads.append(
                await _stage_upload_file(
                    file,
                    index=idx,
                    orig_name=orig_name,
                    batch_staging_dir=batch_staging_dir,
                    max_file_size=max_file_size,
                    chunk_size=chunk_size,
                )
            )

        # ── 阶段 2：受控搬迁与数据库事务（旧附件物理文件必须等 commit 真正成功后才删除）──
        previous_tender_docs = await load_project_tender_docs(
            db, project_id_str, populate_existing=True
        )
        docs_by_name: dict[str, list[Document]] = {}
        for existing_doc in previous_tender_docs:
            norm = (existing_doc.original_name or "").strip()
            if norm:
                docs_by_name.setdefault(norm, []).append(existing_doc)

        upload_dir = get_settings().get_projects_dir() / project_id_str
        upload_dir_existed = upload_dir.exists()
        newly_placed_paths: list[Path] = []
        reserved_paths: set[Path] = set()
        old_file_paths_to_unlink: list[str] = []
        replaced_doc_ids: list[str] = []
        uploaded: list[dict] = []

        try:
            upload_dir.mkdir(parents=True, exist_ok=True)

            placed_uploads: list[tuple[_StagedUpload, Path]] = []
            for item in staged_uploads:
                dest_path = _allocate_project_file_path(upload_dir, item.safe_name, reserved_paths)
                newly_placed_paths.append(dest_path)
                _place_staged_file(item.staged_path, dest_path)
                placed_uploads.append((item, dest_path))

            for item, dest_path in placed_uploads:
                matched_old = list(docs_by_name.get(item.norm_name, [])) if item.norm_name else []
                replaced_primary = False

                for old_doc in matched_old:
                    old_id_str = str(old_doc.id)
                    if str(project.tender_doc_id or "") == old_id_str:
                        project.tender_doc_id = None
                        replaced_primary = True
                        await db.flush()
                    if old_doc.file_path:
                        old_file_paths_to_unlink.append(old_doc.file_path)
                    replaced_doc_ids.append(old_id_str)
                    await db.delete(old_doc)
                    await db.flush()

                doc = Document(
                    project_id=project.id,
                    type=DocumentType.TENDER.value,
                    file_path=str(dest_path),
                    original_name=item.orig_name,
                    file_size=item.file_size,
                    doc_metadata={"content_sha256": item.content_sha256},
                )
                db.add(doc)
                await db.flush()

                if item.norm_name:
                    docs_by_name[item.norm_name] = [doc]

                if not project.tender_doc_id or replaced_primary:
                    project.tender_doc_id = doc.id
                    await db.flush()

                uploaded.append(
                    {
                        "document_id": str(doc.id),
                        "file_name": item.orig_name,
                        "file_size": item.file_size,
                        "replaced": bool(matched_old),
                    }
                )

            current_tender_docs = await load_project_tender_docs(
                db, project_id_str, populate_existing=True
            )
            if not project.tender_doc_id and current_tender_docs:
                project.tender_doc_id = current_tender_docs[-1].id
                await db.flush()

            reason = "replaced" if replaced_doc_ids else "uploaded"
            changed_files = [entry["file_name"] for entry in uploaded if entry.get("file_name")]

            change_info = await record_tender_change_and_invalidate(
                db,
                project,
                previous_tender_docs=previous_tender_docs,
                current_tender_docs=current_tender_docs,
                reason=reason,
                changed_files=changed_files,
            )
            await db.commit()
        except BaseException:
            # ── 阶段 3：统一异常回滚与磁盘清理（完整保留既有附件与原 DB 状态）──
            try:
                await db.rollback()
            except Exception as rollback_exc:
                logger.warning(
                    "[批量上传回滚] 数据库回滚失败(project=%s): %s",
                    project_id_str,
                    rollback_exc,
                )
            _unlink_project_files(newly_placed_paths)
            if not upload_dir_existed:
                _cleanup_empty_project_dir(upload_dir)
            raise
    finally:
        _cleanup_staging_dir(batch_staging_dir, staging_root)

    cancelled_tasks = _cancel_project_interpret_tasks(project_id_str)
    placed_resolved = {p.resolve() for p in newly_placed_paths}
    safe_old_paths = [
        raw_p
        for raw_p in old_file_paths_to_unlink
        if raw_p and Path(raw_p).resolve() not in placed_resolved
    ]
    _unlink_project_files(safe_old_paths)

    return {
        "uploaded": uploaded,
        "total": len(uploaded),
        "replaced_count": len(replaced_doc_ids),
        "replaced_document_ids": replaced_doc_ids,
        "tender_version": change_info["tender_version"],
        "analysis_invalidated": change_info["analysis_invalidated"],
        "archived_history_id": change_info["archived_history_id"],
        "cancelled_tasks": cancelled_tasks,
    }


@router.get("/documents/{project_id}")
async def list_documents(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    from core.doc_engine.parsers.legacy_doc import ensure_virtual_page_anchors, has_page_anchors
    from core.doc_engine.parsers.pdf_parser import strip_page_anchors
    from core.doc_engine.section_detector import SectionDetector

    await load_project_with_access(db, project_id, current_user)
    docs = await load_project_tender_docs(db, str(project_id), populate_existing=True)

    # 若当前 Analysis 已存有各文件 section 统计，优先复用减少重复检测
    sec_counts_by_doc: dict[str, int] = {}
    analysis = (
        await db.execute(
            select(Analysis)
            .where(Analysis.project_id == project_id)
            .execution_options(populate_existing=True)
        )
    ).scalar_one_or_none()
    if analysis is not None and isinstance(analysis.sections, list):
        for s in analysis.sections:
            if isinstance(s, dict) and s.get("doc_id"):
                did = str(s["doc_id"])
                sec_counts_by_doc[did] = sec_counts_by_doc.get(did, 0) + 1

    detector = SectionDetector()
    items: list[dict[str, Any]] = []
    for d in docs:
        doc_id_str = str(d.id)
        meta = d.doc_metadata if isinstance(d.doc_metadata, dict) else {}
        raw_content = d.parsed_content or ""
        is_parsed = bool(raw_content.strip())
        real_anchors = has_page_anchors(raw_content) if is_parsed else False
        char_count = len(strip_page_anchors(raw_content)) if is_parsed else 0
        page_count = _infer_doc_page_count(raw_content, meta) if is_parsed else _safe_positive_int(meta.get("page_count"))
        page_estimated = bool(meta.get("page_estimated", False))
        if is_parsed and not real_anchors:
            _, est_pages, _ = ensure_virtual_page_anchors(raw_content, page_count_hint=page_count)
            page_count = est_pages or page_count
            page_estimated = True
        table_count = _safe_non_negative_int(meta.get("table_count"), 0)

        if "section_count" in meta and meta.get("section_count") is not None:
            section_count = _safe_non_negative_int(meta.get("section_count"), 0)
        elif doc_id_str in sec_counts_by_doc:
            section_count = sec_counts_by_doc[doc_id_str]
        elif is_parsed:
            toc = meta.get("toc") if isinstance(meta.get("toc"), list) else None
            section_count = len(
                detector.detect(
                    raw_content,
                    toc=toc,
                    default_doc_id=doc_id_str,
                    default_file_name=d.original_name or doc_id_str,
                )
            )
        else:
            section_count = 0

        items.append({
            "id": doc_id_str,
            "file_name": d.original_name,
            "file_size": d.file_size,
            "type": d.type,
            "parsed": is_parsed,
            "page_count": page_count,
            "page_estimated": page_estimated,
            "has_page_anchors": real_anchors,
            "char_count": char_count,
            "table_count": table_count,
            "section_count": section_count,
            "created_at": d.created_at.isoformat() if d.created_at else None,
        })

    return {"documents": items}


@router.delete("/document/{document_id}")
async def delete_document(
    document_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """删除招标/项目文档（含磁盘文件清理），删除招标文档时归档并清空当前 Analysis、推进 tender_version 并取消在途任务。"""
    result = await db.execute(select(Document).where(Document.id == document_id))
    doc = result.scalar_one_or_none()
    if not doc:
        raise HTTPException(status_code=404, detail="文档不存在")

    project = await load_project_with_access(db, str(doc.project_id), current_user)
    doc_id_str = str(doc.id)
    doc_name = doc.original_name or doc_id_str
    file_path_str = doc.file_path
    is_tender_doc = str(doc.type or "").lower() == DocumentType.TENDER.value

    previous_tender_docs: list[Document] = []
    if is_tender_doc:
        previous_tender_docs = await load_project_tender_docs(db, str(project.id), populate_existing=True)

    if str(project.tender_doc_id or "") == doc_id_str:
        project.tender_doc_id = None
        await db.flush()

    await db.delete(doc)
    await db.flush()

    if project.tender_doc_id is None:
        latest_tender = (
            await db.execute(
                select(Document)
                .where(
                    Document.project_id == project.id,
                    Document.type == DocumentType.TENDER.value,
                )
                .order_by(Document.created_at.desc())
                .limit(1)
            )
        ).scalar_one_or_none()
        if latest_tender is not None:
            project.tender_doc_id = latest_tender.id
            await db.flush()

    change_info: dict | None = None
    if is_tender_doc:
        current_tender_docs = await load_project_tender_docs(db, str(project.id), populate_existing=True)
        change_info = await record_tender_change_and_invalidate(
            db,
            project,
            previous_tender_docs=previous_tender_docs,
            current_tender_docs=current_tender_docs,
            reason="deleted",
            changed_files=[doc_name],
        )

    await db.commit()

    cancelled_tasks = 0
    if is_tender_doc:
        cancelled_tasks = _cancel_project_interpret_tasks(str(project.id))

    if file_path_str:
        _unlink_project_files([file_path_str])

    resp = {
        "success": True,
        "deleted_id": doc_id_str,
        "tender_doc_id": str(project.tender_doc_id) if project.tender_doc_id else None,
    }
    if change_info is not None:
        resp.update({
            "tender_version": change_info["tender_version"],
            "analysis_invalidated": change_info["analysis_invalidated"],
            "archived_history_id": change_info["archived_history_id"],
            "cancelled_tasks": cancelled_tasks,
        })
    return resp


@router.get("/document/{document_id}")
async def get_document_content(
    document_id: str,
    page_start: int | None = Query(None, ge=1, description="起始页码（1-based，可选）"),
    page_end: int | None = Query(None, ge=1, description="结束页码（1-based，可选）"),
    paginate_fallback: bool = Query(False, description="无原生页码锚点时是否按确定性估算页码渲染分隔"),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    from core.doc_engine.parsers.legacy_doc import ensure_virtual_page_anchors, has_page_anchors

    result = await db.execute(select(Document).where(Document.id == document_id))
    doc = result.scalar_one_or_none()
    if not doc:
        raise HTTPException(status_code=404, detail="文档不存在")
    # 文档内容按所属项目校验归属，防止越权读取他人项目文件
    await load_project_with_access(db, str(doc.project_id), current_user)

    meta = doc.doc_metadata if isinstance(doc.doc_metadata, dict) else {}
    raw_content = doc.parsed_content or ""
    real_anchors = has_page_anchors(raw_content) if raw_content.strip() else False
    meta_page_count = _infer_doc_page_count(raw_content, meta)

    content_preview = None
    total_length = 0
    page_count = meta_page_count
    page_estimated = bool(meta.get("page_estimated", False))
    if raw_content:
        if not real_anchors and (paginate_fallback or page_start is not None or page_end is not None):
            _, est_pages, _ = ensure_virtual_page_anchors(raw_content, page_count_hint=meta_page_count)
            page_count = est_pages or meta_page_count
            page_estimated = True
        content_preview, total_length = _render_document_preview(
            raw_content,
            page_start=page_start,
            page_end=page_end,
            max_chars=200000,
            paginate_fallback=paginate_fallback,
            page_count_hint=meta_page_count,
        )

    return {
        "id": str(doc.id),
        "file_name": doc.original_name,
        "file_size": doc.file_size,
        "type": doc.type,
        "content": content_preview,
        "parsed_content": content_preview,
        "page_count": page_count,
        "page_estimated": page_estimated,
        "has_page_anchors": real_anchors,
        "total_length": total_length,
        "doc_metadata": doc.doc_metadata,
        "created_at": doc.created_at.isoformat() if doc.created_at else None,
    }


@router.get("/history/{project_id}")
async def get_analysis_history_endpoint(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """查询项目历史归档解读快照（同 tender_version 快照支持一键回退恢复，跨附件旧版本仅只读）。"""
    project = await load_project_with_access(db, project_id, current_user)
    tender_docs = await load_project_tender_docs(db, str(project.id), populate_existing=True)
    current_version = resolve_current_tender_version(project, tender_docs)
    has_docs = len(tender_docs) > 0
    history = get_analysis_history(project)
    annotated = [
        {
            **item,
            "restorable": is_history_entry_restorable(
                item,
                current_version,
                has_documents=has_docs,
            ),
        }
        for item in reversed(history)
    ]
    return {
        "project_id": str(project.id),
        "tender_version": current_version,
        "current_tender_version": current_version,
        "total": len(annotated),
        "history": annotated,
    }


@router.post("/history/{project_id}/{index_or_id}/restore")
async def restore_analysis_history_endpoint(
    project_id: str,
    index_or_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """将与当前 tender_version 一致的历史解读快照一键恢复为当前结果（跨附件旧版本严禁恢复）。"""
    project = await load_project_with_access(db, project_id, current_user)
    pid_str = str(project.id)
    _ensure_no_full_interpret_conflict(pid_str)

    tender_docs = await load_project_tender_docs(db, pid_str, populate_existing=True)
    try:
        restored_info = await restore_analysis_from_history(
            db,
            project,
            tender_docs,
            index_or_id,
        )
        await db.commit()
    except HistorySnapshotNotFoundError as exc:
        await db.rollback()
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except (HistoryVersionMismatchError, StaleTenderVersionError) as exc:
        await db.rollback()
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except Exception:
        await db.rollback()
        raise

    analysis_obj = restored_info["analysis"]
    raw_restored_dims = analysis_obj.dimensions if (analysis_obj and isinstance(analysis_obj.dimensions, dict)) else {}
    clean_dims, key_points = _split_dimensions(raw_restored_dims)
    parsed_docs = [d for d in tender_docs if (d.parsed_content or "").strip()]
    restored_doc_structure = _resolve_analysis_document_structure(
        raw_restored_dims,
        parsed_docs,
        fallback_sections=analysis_obj.sections if analysis_obj else None,
    )
    raw_restored_fmt = raw_restored_dims.get("_format_spec")
    restored_format_spec = dict(raw_restored_fmt) if isinstance(raw_restored_fmt, dict) and raw_restored_fmt else None
    return {
        "success": True,
        "restored_history_id": restored_info["restored_entry"].get("id"),
        "backup_history_id": restored_info["backup_history_id"],
        "tender_version": restored_info["tender_version"],
        "document_structure": restored_doc_structure,
        "format_spec": restored_format_spec,
        "data": {
            "dimensions": clean_dims if has_valid_clean_dimensions(clean_dims) else None,
            "key_points": key_points if has_valid_key_points(key_points) else None,
            "scoring_matrix": analysis_obj.scoring_matrix if (analysis_obj and analysis_obj.scoring_matrix) else None,
            "risk_flags": analysis_obj.risk_flags if (analysis_obj and analysis_obj.risk_flags) else None,
            "sections": analysis_obj.sections if (analysis_obj and analysis_obj.sections) else [],
            "document_structure": restored_doc_structure,
            "format_spec": restored_format_spec,
        },
    }


@router.get("/task/{task_id}")
async def get_task_status(
    task_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """查询解析/解读异步任务状态（前端轮询）"""
    tm = TaskManager.instance()
    task = tm.get_task(task_id)
    if not task:
        raise HTTPException(status_code=404, detail="任务不存在")
    await ensure_task_access(task, db, current_user)
    return task.to_dict()


def _doc_parse_error_message(file_name: str, error: Exception) -> str:
    ext = Path(file_name).suffix.lower()
    err_text = str(error)
    hint = ""
    if ext in (".doc", ".wps") and "另存为 .docx" not in err_text and "加密" not in err_text:
        hint = "（如为加密或损坏的 .doc/.wps 文件，请先在 Word/WPS 中另存为 .docx 或导出 PDF 后重新上传）"
    return f"{file_name}: 解析失败 {err_text} {hint}".strip()


def _merge_doc_metadata_preserving_hash(old_meta: dict | None, parsed_meta: dict | None) -> dict:
    merged = dict(parsed_meta) if isinstance(parsed_meta, dict) else {}
    if isinstance(old_meta, dict):
        if old_meta.get("content_sha256") and not merged.get("content_sha256"):
            merged["content_sha256"] = old_meta["content_sha256"]
        for k, v in old_meta.items():
            if str(k).startswith("_") and k not in merged:
                merged[k] = v
    return merged


async def _do_parse(
    task,
    project_id: str,
    expected_tender_version: str | None = None,
    expected_doc_ids: list[str] | None = None,
) -> dict:
    """后台解析：逐个解析项目全部文件，绑定 tender_version 防附件删换后晚到覆写。"""
    import asyncio

    from core.doc_engine import get_parser, SectionDetector

    session_factory = async_session()

    # 1) 短读事务：快照待解析文档列表与 expected_tender_version，释放连接后再执行耗时解析
    async with session_factory() as read_db:
        project = await load_project_fresh(read_db, project_id)
        if not project:
            return {"success": False, "error": "项目不存在"}

        docs = await load_project_tender_docs(read_db, str(project.id), populate_existing=True)
        if not docs:
            if expected_tender_version is not None:
                return _stale_task_result(
                    expected_tender_version,
                    resolve_current_tender_version(project, []),
                    "招标文件已删除，解析任务已过期并丢弃",
                )
            return {"success": False, "error": "招标文件未上传"}

        live_version = resolve_current_tender_version(project, docs)
        if expected_tender_version is not None and live_version != expected_tender_version:
            return _stale_task_result(
                expected_tender_version,
                live_version,
                "解析任务启动前招标附件已变更，已放弃执行",
            )
        target_version = expected_tender_version or live_version
        target_docs = [
            (
                str(d.id),
                d.original_name or "",
                d.file_path,
                dict(d.doc_metadata) if isinstance(d.doc_metadata, dict) else {},
            )
            for d in docs
        ]
        target_doc_ids = list(expected_doc_ids) if expected_doc_ids else [item[0] for item in target_docs]
        present_ids = {item[0] for item in target_docs}
        if any(did not in present_ids for did in target_doc_ids):
            return _stale_task_result(
                target_version,
                live_version,
                "目标招标附件已删除或替换，解析任务已过期并丢弃",
            )

    # 2) 耗时文件解析阶段（不持有数据库事务/锁）
    errors: list[str] = []
    total_text_len = 0
    tables_count = 0
    total_pages = 0
    has_any_pages = False
    any_estimated = False
    parsed_payloads: dict[str, tuple[str, dict]] = {}
    parsed_doc_items: list[dict[str, Any]] = []
    first_doc_metadata: dict = {}

    for i, (doc_id, orig_name, file_path, old_meta) in enumerate(target_docs):
        if task.cancel_event.is_set():
            return {"success": False, "error": "任务已取消"}
        task.progress = (i + 1) / (len(target_docs) + 1)
        task.progress_message = f"正在解析文件 {i + 1}/{len(target_docs)}: {orig_name}"
        file_ext = Path(file_path).suffix
        try:
            parser = get_parser(file_ext)
            parsed = await asyncio.to_thread(parser.parse, file_path)
        except Exception as e:
            errors.append(_doc_parse_error_message(orig_name, e))
            continue

        if not parsed.text.strip():
            errors.append(
                f"{orig_name}: 未提取到文本，疑似扫描件/图片版PDF，"
                "请转换为文字版PDF或Word后重新上传"
            )
            continue

        merged_meta = _merge_doc_metadata_preserving_hash(old_meta, parsed.metadata)
        doc_tables = _safe_non_negative_int(merged_meta.get("table_count"), len(parsed.tables))
        merged_meta["table_count"] = doc_tables
        doc_pages = _infer_doc_page_count(parsed.text, merged_meta)
        if doc_pages is not None and doc_pages > 0:
            merged_meta["page_count"] = doc_pages
            total_pages += doc_pages
            has_any_pages = True
        if merged_meta.get("page_estimated"):
            any_estimated = True

        parsed_payloads[doc_id] = (parsed.text, merged_meta)
        parsed_doc_items.append({
            "doc_id": doc_id,
            "file_name": orig_name or doc_id,
            "parsed_content": parsed.text,
            "doc_metadata": merged_meta,
        })
        if not first_doc_metadata:
            first_doc_metadata = dict(merged_meta)
        total_text_len += len(parsed.text)
        tables_count += doc_tables

    if not parsed_payloads:
        async with session_factory() as check_db:
            try:
                await verify_tender_version(
                    check_db,
                    project_id,
                    target_version,
                    expected_doc_ids=target_doc_ids,
                    require_tender_docs=True,
                )
            except StaleTenderVersionError as stale_exc:
                return _stale_task_result(target_version, stale_exc.current_version, str(stale_exc))
        return {"success": False, "error": "；".join(errors) or "文件解析失败"}

    if task.cancel_event.is_set():
        return {"success": False, "error": "任务已取消"}

    # 2.5) 逐文档构建全书章节目录树与多文件 sections（不持有 DB 写锁）
    try:
        doc_struct_bundle = await asyncio.to_thread(build_project_document_structure, parsed_doc_items)
        sections = list(doc_struct_bundle["sections"])
        if not sections:
            gw = get_llm_gateway()
            has_creds = bool(getattr(gw, "has_valid_credentials", lambda: True)())
            if has_creds:
                from core.doc_engine.tender_locator import format_multi_doc_tender_text

                combined = format_multi_doc_tender_text(parsed_doc_items)
                detector = SectionDetector(llm_gateway=gw)
                ai_sections = await detector.detect_async(combined, use_ai_fallback=True)
                if ai_sections:
                    sections = [
                        {
                            "id": str(s.get("id") or f"sec_{idx}"),
                            "title": str(s.get("title") or "").strip(),
                            "level": _safe_positive_int(s.get("level")) or 1,
                            "doc_id": str(s.get("doc_id") or parsed_doc_items[0]["doc_id"]),
                            "file_name": str(s.get("file_name") or parsed_doc_items[0]["file_name"]),
                            "page_start": _safe_positive_int(s.get("page_start")),
                            "page_end": _safe_positive_int(s.get("page_end")),
                        }
                        for idx, s in enumerate(ai_sections, 1)
                        if isinstance(s, dict) and str(s.get("title") or "").strip()
                    ]
                    if doc_struct_bundle["files"]:
                        by_id = {f["doc_id"]: f for f in doc_struct_bundle["files"]}
                        for s in sections:
                            target_f = by_id.get(s["doc_id"]) or doc_struct_bundle["files"][0]
                            target_f["sections"].append(s)
                        doc_struct_bundle["sections"] = sections
                        doc_struct_bundle["total_sections"] = len(sections)
    except Exception as e:
        logger.warning(f"[标书解析] 章节检测失败，已跳过: {e}")
        doc_struct_bundle = {
            "files": [],
            "sections": [],
            "total_files": len(parsed_doc_items),
            "total_pages": total_pages,
            "total_sections": 0,
        }
        sections = []

    for f_entry in doc_struct_bundle.get("files") or []:
        did = str(f_entry.get("doc_id") or "")
        if did in parsed_payloads:
            txt_v, meta_v = parsed_payloads[did]
            meta_v["section_count"] = len(f_entry.get("sections") or [])
            parsed_payloads[did] = (txt_v, meta_v)

    if task.cancel_event.is_set():
        return {"success": False, "error": "任务已取消"}

    # 3) 短写事务一：重新校验 tender_version 与目标附件存在性后再回写 parsed_content
    async with session_factory() as write_db:
        try:
            fresh_project, fresh_docs, _ = await verify_tender_version(
                write_db,
                project_id,
                target_version,
                expected_doc_ids=target_doc_ids,
                require_tender_docs=True,
            )
            docs_by_id = {str(d.id): d for d in fresh_docs}
            for doc_id, (text_val, meta_val) in parsed_payloads.items():
                fresh_doc = docs_by_id.get(doc_id)
                if fresh_doc is None:
                    raise StaleTenderVersionError(
                        target_version,
                        resolve_current_tender_version(fresh_project, fresh_docs),
                        missing_doc_ids=[doc_id],
                    )
                fresh_doc.parsed_content = text_val
                fresh_doc.doc_metadata = meta_val

            from services.routers.projects import advance_project_status

            if fresh_project is not None:
                advance_project_status(fresh_project, ProjectStatus.INTERPRETING.value)
            await write_db.commit()
        except StaleTenderVersionError as stale_exc:
            await write_db.rollback()
            task.progress_message = "招标附件已变更，旧解析结果已丢弃"
            return _stale_task_result(target_version, stale_exc.current_version, str(stale_exc))
        except Exception:
            await write_db.rollback()
            raise

    parsed_docs_count = len(parsed_payloads)

    # 4) 短写事务二：校验 tender_version 后单独落库多文件完整章节检测结果，并同步刷新已有分析的 _document_structure
    parsed_doc_struct_view = _extract_document_structure_view(doc_struct_bundle)
    async with session_factory() as write_db:
        try:
            existing_ana = (
                await write_db.execute(
                    select(Analysis)
                    .where(Analysis.project_id == project_id)
                    .execution_options(populate_existing=True)
                )
            ).scalar_one_or_none()
            refreshed_dims: dict[str, Any] | None = None
            if (
                existing_ana is not None
                and isinstance(existing_ana.dimensions, dict)
                and parsed_doc_struct_view
                and parsed_doc_struct_view.get("files")
            ):
                refreshed_dims = dict(existing_ana.dimensions)
                refreshed_dims["_document_structure"] = parsed_doc_struct_view
            await upsert_analysis(
                write_db,
                project_id,
                dimensions=refreshed_dims,
                sections=sections if sections else [],
                merge=False,
                expected_tender_version=target_version,
                expected_doc_ids=target_doc_ids,
                require_tender_docs=True,
            )
            await write_db.commit()
        except StaleTenderVersionError as stale_exc:
            await write_db.rollback()
            task.progress_message = "招标附件已变更，旧章节结构已丢弃"
            return _stale_task_result(target_version, stale_exc.current_version, str(stale_exc))
        except Exception:
            await write_db.rollback()
            raise

    agg_doc_metadata = dict(first_doc_metadata)
    if has_any_pages:
        agg_doc_metadata["page_count"] = total_pages
        agg_doc_metadata["pages"] = total_pages
    agg_doc_metadata["page_estimated"] = any_estimated
    agg_doc_metadata["table_count"] = tables_count
    agg_doc_metadata["tables_count"] = tables_count
    agg_doc_metadata["files_count"] = parsed_docs_count

    return {
        "success": True,
        "project_id": project_id,
        "tender_version": target_version,
        "text_length": total_text_len,
        "tables_count": tables_count,
        "sections_count": len(sections),
        "sections": sections,
        "document_structure": _extract_document_structure_view(doc_struct_bundle),
        "doc_metadata": agg_doc_metadata,
        "documents_parsed": parsed_docs_count,
        "warnings": errors,
    }


@router.post("/parse/{project_id}")
async def parse_tender_file(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    project = await load_project_with_access(db, project_id, current_user)

    tender_docs = await load_project_tender_docs(db, str(project.id), populate_existing=True)
    if not tender_docs:
        raise HTTPException(status_code=404, detail="招标文件未上传")

    if _running_task(project_id, "tender_interpret") or _running_task(project_id, "interpret_refine"):
        raise HTTPException(
            status_code=409,
            detail="当前项目正在执行 AI 解读或定向补充解读，请等待完成或取消后再重新解析",
        )

    running = _running_task(project_id, "tender_parse")
    if running:
        return {
            "task_id": running.task_id, "task_type": running.task_type,
            "status": running.status.value, "already_running": True,
        }

    expected_version = resolve_current_tender_version(project, tender_docs)
    expected_doc_ids = [str(d.id) for d in tender_docs]

    tm = TaskManager.instance()
    task = await tm.submit(
        "tender_parse",
        _do_parse,
        str(project.id),
        expected_version,
        expected_doc_ids,
        pass_task=True,
        owner_id=str(current_user.id),
        project_id=str(project.id),
        meta={"tender_version": expected_version},
    )
    _remember_task(project_id, "tender_parse", task.task_id)
    return {
        "task_id": task.task_id,
        "task_type": "tender_parse",
        "status": "pending",
        "already_running": False,
        "tender_version": expected_version,
    }


def _split_dimensions(raw_dims) -> tuple[dict, dict | None]:
    """分离 15 维度与存储在 dimensions['_key_points'] 的重点提炼结果，剥离所有 '_' 开头内部键。"""
    if not isinstance(raw_dims, dict):
        return {}, None
    raw_kp = raw_dims.get("_key_points")
    key_points = raw_kp if isinstance(raw_kp, dict) and raw_kp else None
    clean_dims = {k: v for k, v in raw_dims.items() if not str(k).startswith("_")}
    return clean_dims, key_points


def _pack_dimensions(clean_dims: dict | None, key_points: dict | None) -> dict:
    """打包写入 Analysis.dimensions 的全新字典（确保触发 SQLAlchemy JSON 变更追踪）。"""
    packed = {
        k: v for k, v in (clean_dims or {}).items()
        if not str(k).startswith("_")
    }
    if isinstance(key_points, dict) and key_points:
        packed["_key_points"] = key_points
    return packed


def _has_scoring_rows(matrix) -> bool:
    return isinstance(matrix, dict) and isinstance(matrix.get("rows"), list) and len(matrix["rows"]) > 0


def _has_risk_entries(risk_flags) -> bool:
    return isinstance(risk_flags, dict) and isinstance(risk_flags.get("risks"), list) and len(risk_flags["risks"]) > 0


@router.get("/analysis/{project_id}")
async def get_analysis(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    project = await load_project_with_access(db, project_id, current_user)

    analysis_result = await db.execute(
        select(Analysis)
        .where(Analysis.project_id == project.id)
        .execution_options(populate_existing=True)
    )
    analysis = analysis_result.scalar_one_or_none()

    tender_docs = await load_project_tender_docs(db, str(project.id), populate_existing=True)
    has_documents = len(tender_docs) > 0
    parsed_docs = [d for d in tender_docs if (d.parsed_content or "").strip()]
    has_parsed = len(parsed_docs) > 0
    current_tender_version = resolve_current_tender_version(project, tender_docs)
    analysis_is_current = is_analysis_current_for_version(
        analysis,
        current_tender_version,
        has_documents=has_documents,
    )

    if analysis_is_current and analysis is not None:
        raw_dims = analysis.dimensions if isinstance(analysis.dimensions, dict) else {}
        clean_dims, key_points = _split_dimensions(raw_dims)
        has_dims = has_valid_clean_dimensions(clean_dims)
        has_kp = has_valid_key_points(key_points)
        # 与 projects.py:_has_interpret_analysis 同源判定：至少 1 个有效非 error 维度或至少 1 条重点提炼
        has_analysis = has_valid_interpret_analysis(raw_dims)
        scoring_matrix = analysis.scoring_matrix if analysis.scoring_matrix else None
        risk_flags = analysis.risk_flags if analysis.risk_flags else None
        sections = analysis.sections if analysis.sections else None
        document_structure = _resolve_analysis_document_structure(
            raw_dims,
            parsed_docs,
            fallback_sections=sections if isinstance(sections, list) else None,
        )
        raw_fmt = raw_dims.get("_format_spec")
        format_spec = dict(raw_fmt) if isinstance(raw_fmt, dict) and raw_fmt else None
        analysis_payload = {
            "dimensions": clean_dims if has_dims else None,
            "key_points": key_points if has_kp else None,
            "scoring_matrix": scoring_matrix,
            "risk_flags": risk_flags,
            "sections": sections,
            "document_structure": document_structure,
            "format_spec": format_spec,
            "tender_version": get_analysis_tender_version(analysis),
        }
        sections_count = (
            len(sections)
            if isinstance(sections, list)
            else (_safe_non_negative_int((document_structure or {}).get("total_sections"), 0))
        )
    else:
        has_analysis = False
        analysis_payload = None
        document_structure = (
            _resolve_analysis_document_structure(None, parsed_docs, fallback_sections=None)
            if parsed_docs
            else None
        )
        format_spec = None
        sections_count = _safe_non_negative_int((document_structure or {}).get("total_sections"), 0)

    pid_str = str(project.id)
    active_task_obj = _find_active_interpret_task(pid_str, current_tender_version=current_tender_version)
    latest_task_obj = (
        None
        if active_task_obj is not None
        else _find_latest_interpret_task(pid_str, current_tender_version=current_tender_version)
    )
    history_count = len(get_analysis_history(project))

    from core.doc_engine.parsers.pdf_parser import strip_page_anchors

    return {
        "has_documents": has_documents,
        "has_parsed": has_parsed,
        "has_analysis": has_analysis,
        "tender_version": current_tender_version,
        "history_count": history_count,
        "analysis": analysis_payload,
        "document_structure": document_structure,
        "format_spec": format_spec,
        "parse_info": {
            "text_length": sum(len(strip_page_anchors(d.parsed_content or "")) for d in parsed_docs),
            "doc_metadata": _aggregate_parsed_doc_metadata(parsed_docs),
            "sections_count": sections_count,
        } if parsed_docs else None,
        "active_task": active_task_obj.to_dict() if active_task_obj else None,
        "latest_task": latest_task_obj.to_summary_dict() if latest_task_obj else None,
    }


def _is_empty_value(value) -> bool:
    return value is None or value == "" or value == [] or value == {}


def _merge_dimensions(old_dims, new_dims) -> dict:
    """字段级合并：新一轮为空或出错的维度/字段不覆盖上一轮已有结果，纯 error 维度不落库。"""
    return _merge_clean_dimensions(old_dims, new_dims)


async def _do_interpret(
    task,
    project_id: str,
    replace: bool = False,
    expected_tender_version: str | None = None,
    expected_doc_ids: list[str] | None = None,
) -> dict:
    """后台全量解读：15维度提取 + 6大类全量重点提炼 + 评分矩阵与风险预警同步落库（全链路绑定 tender_version）。"""
    import asyncio

    from services.interpret.skills.tender_interpret_skill import TenderInterpretSkill
    from services.interpret.skills.key_points_skill import (
        KeyPointsExtractSkill,
        build_risk_flags_from_key_points,
        merge_key_points,
        verify_quotes,
    )
    from services.interpret.skills.scoring_matrix_skill import (
        build_matrix_from_dimensions,
        build_matrix_from_key_points,
    )

    session_factory = async_session()

    # 1) 短读事务：快照文本、LLM 网关及 expected_tender_version
    async with session_factory() as read_db:
        project = await load_project_fresh(read_db, project_id)
        if not project:
            return {"success": False, "error": "项目不存在"}

        docs = await load_project_tender_docs(read_db, str(project.id), populate_existing=True)
        live_version = resolve_current_tender_version(project, docs)
        if expected_tender_version is not None:
            if not docs or live_version != expected_tender_version:
                return _stale_task_result(
                    expected_tender_version,
                    live_version,
                    "全量解读启动前招标附件已变更，已放弃执行",
                )
        parsed_docs_snap = [
            {
                "doc_id": str(d.id),
                "file_name": d.original_name or str(d.id),
                "file_path": str(d.file_path or ""),
                "parsed_content": d.parsed_content or "",
                "doc_metadata": dict(d.doc_metadata) if isinstance(d.doc_metadata, dict) else {},
            }
            for d in docs
            if (d.parsed_content or "").strip()
        ]
        if not parsed_docs_snap:
            return {"success": False, "error": "请先解析招标文件"}

        target_version = expected_tender_version or live_version
        target_doc_ids = list(expected_doc_ids) if expected_doc_ids else [str(d.id) for d in docs]
        present_ids = {str(d.id) for d in docs}
        if any(did not in present_ids for did in target_doc_ids):
            return _stale_task_result(
                target_version,
                live_version,
                "目标招标附件已删除或替换，全量解读已过期并丢弃",
            )

        combined_text = _format_tender_docs_corpus(docs)
        gateway = await get_agent_llm("interpret", read_db, fallback_gateway=get_llm_gateway())

    # 1.5) 对缺少 [[P:n]] 锚点的存量 PDF/Word 文档自动按原文件重解析补齐精确页码（不持 DB 锁）
    from core.doc_engine.parsers.legacy_doc import has_page_anchors

    upgraded_docs_payload: dict[str, tuple[str, dict[str, Any]]] = {}
    for snap in parsed_docs_snap:
        if has_page_anchors(snap["parsed_content"]):
            continue
        fp_str = snap.get("file_path") or ""
        fp = Path(fp_str) if fp_str else None
        ext = fp.suffix.lower() if fp is not None else ""
        if fp is None or ext not in {".pdf", ".docx", ".doc", ".wps"}:
            continue
        try:
            if not fp.is_file() or fp.stat().st_size <= 0:
                continue
            from core.doc_engine import get_parser

            parser = get_parser(ext)
            reparsed = await asyncio.to_thread(parser.parse, str(fp))
            if reparsed.text.strip() and has_page_anchors(reparsed.text):
                next_meta = _merge_doc_metadata_preserving_hash(snap["doc_metadata"], reparsed.metadata)
                next_meta["table_count"] = _safe_non_negative_int(
                    next_meta.get("table_count"), len(reparsed.tables)
                )
                doc_pages = _infer_doc_page_count(reparsed.text, next_meta)
                if doc_pages is not None and doc_pages > 0:
                    next_meta["page_count"] = doc_pages
                snap["parsed_content"] = reparsed.text
                snap["doc_metadata"] = next_meta
                upgraded_docs_payload[snap["doc_id"]] = (reparsed.text, next_meta)
        except Exception as reparse_exc:
            logger.debug(
                "[全量解读] 存量文档补齐原文件页码锚点跳过(%s): %s",
                snap["file_name"],
                reparse_exc,
            )

    if upgraded_docs_payload:
        from core.doc_engine.tender_locator import format_multi_doc_tender_text

        combined_text = format_multi_doc_tender_text([
            {
                "doc_id": item["doc_id"],
                "file_name": item["file_name"],
                "text": item["parsed_content"],
            }
            for item in parsed_docs_snap
        ])
        async with session_factory() as upgrade_db:
            try:
                _, fresh_upgrade_docs, _ = await verify_tender_version(
                    upgrade_db,
                    project_id,
                    target_version,
                    expected_doc_ids=target_doc_ids,
                    require_tender_docs=True,
                )
                up_by_id = {str(d.id): d for d in fresh_upgrade_docs}
                for did, (txt_v, meta_v) in upgraded_docs_payload.items():
                    target_doc = up_by_id.get(did)
                    if target_doc is not None:
                        target_doc.parsed_content = txt_v
                        target_doc.doc_metadata = meta_v
                await upgrade_db.commit()
            except StaleTenderVersionError as stale_exc:
                await upgrade_db.rollback()
                return _stale_task_result(target_version, stale_exc.current_version, str(stale_exc))
            except Exception:
                await upgrade_db.rollback()
                logger.warning("[全量解读] 存量文档页码回写失败，本次继续在内存中执行解读")

    # 2) 阶段一：15 维度解读（进度 0.0 -> 0.55，不持 DB 写锁/读快照）
    async def progress_cb_dims(skill_name: str, event: str, data: dict):
        if task.cancel_event.is_set():
            raise asyncio.CancelledError("任务已取消")
        if event == "progress" and isinstance(data, dict) and data.get("total"):
            task.progress = min(0.55, round(0.55 * data["done"] / data["total"], 4))
            task.progress_message = f"AI解读进行中(1/2)：已完成 {data['done']}/{data['total']} 个维度"
        elif event == "started":
            task.progress_message = "AI解读启动中(1/2)：开始15维度全量提取..."

    skill = TenderInterpretSkill()
    ctx = SkillContext(
        project_id=project_id,
        db=None,
        llm=gateway,
        parameters={
            "document_text": combined_text,
            "cancel_event": task.cancel_event,
        },
        progress_callback=progress_cb_dims,
    )
    skill_result = await skill.safe_execute(ctx)

    if task.cancel_event.is_set():
        raise asyncio.CancelledError("任务已取消")

    if not skill_result.success:
        return {"success": False, "error": skill_result.error, "warnings": skill_result.warnings}

    # 3) 阶段二：全量 6 大类重点提炼（进度 0.55 -> 0.92）
    async def progress_cb_kp(skill_name: str, event: str, data: dict):
        if task.cancel_event.is_set():
            raise asyncio.CancelledError("任务已取消")
        if event == "progress" and isinstance(data, dict) and data.get("total"):
            task.progress = min(0.92, round(0.55 + 0.37 * data["done"] / data["total"], 4))
            task.progress_message = f"全量重点提炼进行中(2/2)：已完成 {data['done']}/{data['total']} 大类要点"
        elif event == "started":
            task.progress = max(task.progress, 0.55)
            task.progress_message = "全量重点提炼进行中(2/2)：正在扫描★▲参数与六大类具体要点..."

    kp_skill = KeyPointsExtractSkill()
    kp_ctx = SkillContext(
        project_id=project_id,
        db=None,
        llm=gateway,
        parameters={
            "document_text": combined_text,
            "cancel_event": task.cancel_event,
        },
        progress_callback=progress_cb_kp,
    )
    kp_result = await kp_skill.safe_execute(kp_ctx)

    if task.cancel_event.is_set():
        raise asyncio.CancelledError("任务已取消")

    # 4) 在独立读会话预校验版本并读取同版本旧分析用于合并
    async with session_factory() as check_db:
        try:
            _, check_docs, _ = await verify_tender_version(
                check_db,
                project_id,
                target_version,
                expected_doc_ids=target_doc_ids,
                require_tender_docs=True,
            )
        except StaleTenderVersionError as stale_exc:
            task.progress_message = "招标附件已变更，旧解读结果已丢弃"
            return _stale_task_result(target_version, stale_exc.current_version, str(stale_exc))

        existing_analysis = (
            await check_db.execute(
                select(Analysis)
                .where(Analysis.project_id == project_id)
                .execution_options(populate_existing=True)
            )
        ).scalar_one_or_none()
        existing_is_same_ver = is_analysis_current_for_version(
            existing_analysis,
            target_version,
            has_documents=bool(check_docs),
        )
        if replace or not existing_is_same_ver:
            old_clean_dims, old_kp = {}, None
            existing_matrix = None
            existing_risks = None
        else:
            old_clean_dims, old_kp = _split_dimensions(existing_analysis.dimensions if existing_analysis else None)
            existing_matrix = existing_analysis.scoring_matrix if existing_analysis else None
            existing_risks = existing_analysis.risk_flags if existing_analysis else None

    new_dims = skill_result.data.get("dimensions", {}) if isinstance(skill_result.data, dict) else {}
    raw_format_spec = skill_result.data.get("format_spec") if isinstance(skill_result.data, dict) else None
    format_spec = dict(raw_format_spec) if isinstance(raw_format_spec, dict) and raw_format_spec else None
    merged_dims = _merge_dimensions(old_clean_dims, new_dims)

    # 构建全项目多文件目录结构与平铺章节（不持有 DB 写锁）
    doc_struct_bundle = await asyncio.to_thread(build_project_document_structure, parsed_docs_snap)
    document_structure = _extract_document_structure_view(doc_struct_bundle)
    project_sections = list(doc_struct_bundle.get("sections") or [])

    old_valid_kp = old_kp if has_valid_key_points(old_kp) else None
    new_kp = (
        kp_result.data
        if (kp_result.success and isinstance(kp_result.data, dict) and has_valid_key_points(kp_result.data))
        else None
    )
    merged_kp = merge_key_points(old_valid_kp, new_kp) if (old_valid_kp or new_kp) else None
    if merged_kp and not has_valid_key_points(merged_kp):
        merged_kp = None
    if merged_kp and combined_text:
        merged_kp = await asyncio.to_thread(verify_quotes, merged_kp, combined_text)

    if not has_valid_clean_dimensions(merged_dims) and not has_valid_key_points(merged_kp):
        first_dim_err = next(
            (
                str(v.get("error"))
                for v in new_dims.values()
                if isinstance(v, dict) and v.get("error")
            ),
            None,
        )
        err_msg = (
            skill_result.error
            or first_dim_err
            or kp_result.error
            or "招标解读未提取到任何有效维度或重点条款，请检查模型配置后重试"
        )
        return {
            "success": False,
            "error": err_msg,
            "warnings": list(skill_result.warnings) + list(kp_result.warnings),
        }

    # 5) 构建评分矩阵（优先用 key_points.scoring_points，其次 dimensions.scoring）
    task.progress = 0.95
    task.progress_message = "正在汇总评分矩阵与风险预警..."
    scoring_matrix = build_matrix_from_key_points(merged_kp) if merged_kp else {}
    if not _has_scoring_rows(scoring_matrix):
        scoring_matrix = skill_result.data.get("scoring_matrix") or build_matrix_from_dimensions(merged_dims)
    if not replace and not _has_scoring_rows(scoring_matrix) and _has_scoring_rows(existing_matrix):
        scoring_matrix = existing_matrix

    resolved_risk_flags = skill_result.data.get("risk_flags")
    if not _has_risk_entries(resolved_risk_flags) and not _has_risk_entries(existing_risks):
        if merged_kp and merged_kp.get("risk_clarification"):
            resolved_risk_flags = build_risk_flags_from_key_points(merged_kp)

    if task.cancel_event.is_set():
        raise asyncio.CancelledError("任务已取消")

    # 6) 最终短写事务：重新校验最新 Project & Document 版本后原子落库
    async with session_factory() as write_db:
        try:
            fresh_project, fresh_docs, _ = await verify_tender_version(
                write_db,
                project_id,
                target_version,
                expected_doc_ids=target_doc_ids,
                require_tender_docs=True,
            )
            fresh_analysis = (
                await write_db.execute(
                    select(Analysis)
                    .where(Analysis.project_id == project_id)
                    .execution_options(populate_existing=True)
                )
            ).scalar_one_or_none()
            fresh_same_ver = is_analysis_current_for_version(
                fresh_analysis,
                target_version,
                has_documents=bool(fresh_docs),
            )

            packed_dims = _pack_dimensions(merged_dims, merged_kp)
            if document_structure and document_structure.get("files"):
                packed_dims["_document_structure"] = document_structure
            if format_spec:
                packed_dims["_format_spec"] = format_spec
            if fresh_same_ver and fresh_analysis and isinstance(fresh_analysis.dimensions, dict):
                for k, v in fresh_analysis.dimensions.items():
                    if str(k).startswith("_") and k != "_key_points" and k not in packed_dims:
                        packed_dims[k] = v

            resolved_sections = (
                project_sections
                if project_sections
                else (skill_result.data.get("sections") or None)
            )
            analysis = await upsert_analysis(
                write_db,
                project_id,
                dimensions=packed_dims,
                scoring_matrix=scoring_matrix,
                risk_flags=(
                    resolved_risk_flags
                    if _has_risk_entries(resolved_risk_flags)
                    else ({} if replace else None)
                ),
                sections=resolved_sections,
                merge=False,
                expected_tender_version=target_version,
                expected_doc_ids=target_doc_ids,
                require_tender_docs=True,
            )
            if not replace and fresh_same_ver and not _has_risk_entries(analysis.risk_flags) and _has_risk_entries(existing_risks):
                analysis.risk_flags = existing_risks
                await write_db.flush()

            from services.routers.projects import advance_project_status

            if fresh_project is not None and advance_project_status(fresh_project, ProjectStatus.INTERPRETING.value):
                await write_db.flush()

            final_scoring_matrix = analysis.scoring_matrix
            final_risk_flags = analysis.risk_flags
            final_sections = list(analysis.sections) if isinstance(analysis.sections, list) else []
            final_doc_structure = (
                packed_dims.get("_document_structure")
                if isinstance(packed_dims.get("_document_structure"), dict)
                else document_structure
            )
            final_format_spec = (
                packed_dims.get("_format_spec")
                if isinstance(packed_dims.get("_format_spec"), dict)
                else format_spec
            )
            await write_db.commit()
        except StaleTenderVersionError as stale_exc:
            await write_db.rollback()
            task.progress_message = "招标附件已变更，旧解读结果已丢弃"
            return _stale_task_result(target_version, stale_exc.current_version, str(stale_exc))
        except Exception:
            await write_db.rollback()
            raise

    error_dims = [
        d for d, v in new_dims.items()
        if isinstance(v, dict) and "error" in v
    ]
    all_warnings = list(skill_result.warnings) + list(kp_result.warnings)
    if not kp_result.success and kp_result.error:
        all_warnings.append(f"重点提炼阶段失败，已保留15维度解读结果: {kp_result.error}")
    if error_dims:
        all_warnings.append(
            f"以下维度本轮提取失败，已保留历史结果（首轮失败则显示为空）: {', '.join(error_dims)}"
        )

    task.progress = 1.0
    task.progress_message = "全量招标解读与重点提炼完成"

    return {
        "success": True,
        "tender_version": target_version,
        "document_structure": final_doc_structure,
        "format_spec": final_format_spec,
        "data": {
            "dimensions": merged_dims,
            "key_points": merged_kp,
            "scoring_matrix": final_scoring_matrix,
            "risk_flags": final_risk_flags,
            "sections": final_sections,
            "document_structure": final_doc_structure,
            "format_spec": final_format_spec,
        },
        "warnings": all_warnings,
    }


@router.post("/interpret/{project_id}")
async def interpret_tender(
    project_id: str,
    replace: bool = Query(False, description="是否覆盖历史解读结果（更换招标文件时传 True）"),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    project = await load_project_with_access(db, project_id, current_user)

    docs = await load_project_tender_docs(db, str(project.id), populate_existing=True)
    if not any((d.parsed_content or "").strip() for d in docs):
        raise HTTPException(status_code=400, detail="请先解析招标文件")

    # 前置校验 interpret Agent 启用状态（若已停用立刻抛 AgentDisabledError -> 409）
    await get_agent_llm("interpret", db, fallback_gateway=get_llm_gateway())

    if _running_task(project_id, "tender_parse") or _running_task(project_id, "interpret_refine"):
        raise HTTPException(
            status_code=409,
            detail="当前项目正在解析或执行定向补充解读，请等待完成或取消后再执行全量 AI 解读",
        )

    running = _running_task(project_id, "tender_interpret")
    if running:
        return {
            "task_id": running.task_id, "task_type": running.task_type,
            "status": running.status.value, "already_running": True,
        }

    expected_version = resolve_current_tender_version(project, docs)
    expected_doc_ids = [str(d.id) for d in docs]

    tm = TaskManager.instance()
    task = await tm.submit(
        "tender_interpret",
        _do_interpret,
        str(project.id),
        replace,
        expected_version,
        expected_doc_ids,
        pass_task=True,
        owner_id=str(current_user.id),
        project_id=str(project.id),
        meta={"tender_version": expected_version},
    )
    _remember_task(project_id, "tender_interpret", task.task_id)
    return {
        "task_id": task.task_id,
        "task_type": "tender_interpret",
        "status": "pending",
        "already_running": False,
        "tender_version": expected_version,
    }


async def _execute_key_points(
    db: AsyncSession | None,
    project: Project | str,
    tender_text: str,
    gateway,
    task=None,
    *,
    expected_tender_version: str | None = None,
    expected_doc_ids: list[str] | None = None,
    use_fresh_write_session: bool = False,
) -> dict:
    import asyncio

    from services.interpret.skills.key_points_skill import (
        KeyPointsExtractSkill,
        build_risk_flags_from_key_points,
        merge_key_points,
        verify_quotes,
    )
    from services.interpret.skills.scoring_matrix_skill import build_matrix_from_key_points

    pid = str(project.id if isinstance(project, Project) else project)
    target_version = expected_tender_version
    target_doc_ids = list(expected_doc_ids) if expected_doc_ids else None

    if target_version is None and db is not None:
        proj_obj = project if isinstance(project, Project) else await load_project_fresh(db, pid)
        docs_now = await load_project_tender_docs(db, pid, populate_existing=True)
        target_version = resolve_current_tender_version(proj_obj, docs_now)
        if target_doc_ids is None:
            target_doc_ids = [str(d.id) for d in docs_now]

    if task is not None:
        if task.cancel_event.is_set():
            raise asyncio.CancelledError("任务已取消")
        task.progress = 0.05
        task.progress_message = "正在扫描全书★/▲参数并提炼6大类重点..."

    async def _progress_cb(skill_name: str, event: str, data: dict):
        if task is None:
            return
        if task.cancel_event.is_set():
            raise asyncio.CancelledError("任务已取消")
        if event == "progress" and isinstance(data, dict) and data.get("total"):
            task.progress = min(0.88, round(0.05 + 0.83 * data["done"] / data["total"], 4))
            task.progress_message = f"正在提炼6大类重点：已完成 {data['done']}/{data['total']} 大类"

    params: dict = {"document_text": tender_text}
    if task is not None:
        params["cancel_event"] = task.cancel_event

    skill = KeyPointsExtractSkill()
    ctx = SkillContext(
        project_id=pid,
        db=None,
        llm=gateway,
        parameters=params,
        progress_callback=_progress_cb if task is not None else None,
    )
    skill_result = await skill.safe_execute(ctx)

    if task is not None and task.cancel_event.is_set():
        raise asyncio.CancelledError("任务已取消")

    if not skill_result.success:
        return {
            "success": False,
            "data": None,
            "error": skill_result.error,
            "warnings": list(skill_result.warnings),
        }

    if task is not None:
        task.progress = 0.90
        task.progress_message = "正在核验原文引用并合并落库..."

    # 合并同版本旧重点并在写锁外执行 verify_quotes
    session_factory = async_session() if use_fresh_write_session else None
    if use_fresh_write_session:
        async with session_factory() as check_db:
            try:
                _, check_docs, _ = await verify_tender_version(
                    check_db,
                    pid,
                    target_version,
                    expected_doc_ids=target_doc_ids,
                    require_tender_docs=True,
                )
            except StaleTenderVersionError as stale_exc:
                return _stale_task_result(target_version, stale_exc.current_version, str(stale_exc))
            existing_analysis = (
                await check_db.execute(
                    select(Analysis)
                    .where(Analysis.project_id == pid)
                    .execution_options(populate_existing=True)
                )
            ).scalar_one_or_none()
            same_ver = is_analysis_current_for_version(
                existing_analysis,
                target_version or "",
                has_documents=bool(check_docs),
            )
    else:
        assert db is not None
        try:
            _, check_docs, _ = await verify_tender_version(
                db,
                pid,
                target_version,
                expected_doc_ids=target_doc_ids,
                require_tender_docs=True,
            )
        except StaleTenderVersionError as stale_exc:
            await db.rollback()
            return _stale_task_result(target_version, stale_exc.current_version, str(stale_exc))
        existing_analysis = (
            await db.execute(
                select(Analysis)
                .where(Analysis.project_id == pid)
                .execution_options(populate_existing=True)
            )
        ).scalar_one_or_none()
        same_ver = is_analysis_current_for_version(
            existing_analysis,
            target_version or "",
            has_documents=bool(check_docs),
        )

    old_clean_dims, old_kp = (
        _split_dimensions(existing_analysis.dimensions if existing_analysis else None)
        if same_ver
        else ({}, None)
    )
    old_valid_kp = old_kp if has_valid_key_points(old_kp) else None
    new_valid_kp = skill_result.data if has_valid_key_points(skill_result.data) else None
    merged_kp = merge_key_points(old_valid_kp, new_valid_kp) if (old_valid_kp or new_valid_kp) else None
    if merged_kp and not has_valid_key_points(merged_kp):
        merged_kp = None

    if not has_valid_key_points(merged_kp):
        err_msg = (
            skill_result.error
            or (skill_result.warnings[0] if skill_result.warnings else None)
            or "重点提炼未提取到有效条款，请检查模型配置后重试"
        )
        return {
            "success": False,
            "data": None,
            "error": err_msg,
            "warnings": list(skill_result.warnings),
        }

    if merged_kp and tender_text:
        merged_kp = await asyncio.to_thread(verify_quotes, merged_kp, tender_text)

    if task is not None and task.cancel_event.is_set():
        raise asyncio.CancelledError("任务已取消")

    kp_matrix = build_matrix_from_key_points(merged_kp)
    kp_risk_flags = build_risk_flags_from_key_points(merged_kp)

    async def _persist_in_session(write_db: AsyncSession) -> None:
        fresh_project, fresh_docs, _ = await verify_tender_version(
            write_db,
            pid,
            target_version,
            expected_doc_ids=target_doc_ids,
            require_tender_docs=True,
        )
        analysis = (
            await write_db.execute(
                select(Analysis)
                .where(Analysis.project_id == pid)
                .execution_options(populate_existing=True)
            )
        ).scalar_one_or_none()
        fresh_same_ver = is_analysis_current_for_version(
            analysis,
            target_version or "",
            has_documents=bool(fresh_docs),
        )
        fresh_clean_dims, _ = (
            _split_dimensions(analysis.dimensions if analysis else None)
            if fresh_same_ver
            else ({}, None)
        )
        clean_old_dims = _merge_dimensions(fresh_clean_dims, None)
        packed_dims = _pack_dimensions(clean_old_dims, merged_kp)
        if fresh_same_ver and analysis and isinstance(analysis.dimensions, dict):
            for k, v in analysis.dimensions.items():
                if str(k).startswith("_") and k != "_key_points" and k not in packed_dims:
                    packed_dims[k] = v

        await upsert_analysis(
            write_db,
            pid,
            dimensions=packed_dims,
            scoring_matrix=(
                kp_matrix
                if (
                    _has_scoring_rows(kp_matrix)
                    and not (fresh_same_ver and analysis and _has_scoring_rows(analysis.scoring_matrix))
                )
                else None
            ),
            risk_flags=(
                kp_risk_flags
                if (
                    _has_risk_entries(kp_risk_flags)
                    and not (fresh_same_ver and analysis and _has_risk_entries(analysis.risk_flags))
                )
                else None
            ),
            merge=False,
            expected_tender_version=target_version,
            expected_doc_ids=target_doc_ids,
            require_tender_docs=True,
        )

        from services.routers.projects import advance_project_status

        if fresh_project is not None:
            advance_project_status(fresh_project, ProjectStatus.INTERPRETING.value)
        await write_db.commit()

    if use_fresh_write_session:
        async with session_factory() as write_db:
            try:
                await _persist_in_session(write_db)
            except StaleTenderVersionError as stale_exc:
                await write_db.rollback()
                return _stale_task_result(target_version, stale_exc.current_version, str(stale_exc))
            except Exception:
                await write_db.rollback()
                raise
    else:
        assert db is not None
        try:
            await _persist_in_session(db)
        except StaleTenderVersionError as stale_exc:
            await db.rollback()
            return _stale_task_result(target_version, stale_exc.current_version, str(stale_exc))

    if task is not None:
        task.progress = 1.0
        task.progress_message = "6大类重点提炼完成"

    return {
        "success": True,
        "tender_version": target_version,
        "data": merged_kp,
        "error": None,
        "warnings": list(skill_result.warnings),
    }


async def _do_extract_key_points(
    task,
    project_id: str,
    expected_tender_version: str | None = None,
    expected_doc_ids: list[str] | None = None,
) -> dict:
    session_factory = async_session()
    async with session_factory() as read_db:
        project = await load_project_fresh(read_db, project_id)
        if not project:
            return {"success": False, "data": None, "error": "项目不存在", "warnings": []}

        docs = await load_project_tender_docs(read_db, str(project.id), populate_existing=True)
        live_version = resolve_current_tender_version(project, docs)
        if expected_tender_version is not None and (not docs or live_version != expected_tender_version):
            return _stale_task_result(expected_tender_version, live_version)

        tender_text = _format_tender_docs_corpus(docs)
        if not tender_text:
            return {"success": False, "data": None, "error": "请先解析招标文件", "warnings": []}

        target_version = expected_tender_version or live_version
        target_doc_ids = list(expected_doc_ids) if expected_doc_ids else [str(d.id) for d in docs]
        gateway = await get_agent_llm("interpret", read_db, fallback_gateway=get_llm_gateway())

    return await _execute_key_points(
        None,
        project_id,
        tender_text,
        gateway,
        task=task,
        expected_tender_version=target_version,
        expected_doc_ids=target_doc_ids,
        use_fresh_write_session=True,
    )


@router.post("/key-points/{project_id}")
async def extract_key_points(
    project_id: str,
    async_mode: bool = Query(False, description="是否以异步后台任务方式执行"),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """对项目全部已解析招标文本执行全量 6 大类重点提炼，并合并落库。"""
    project = await load_project_with_access(db, project_id, current_user)
    pid_str = str(project.id)

    docs = await load_project_tender_docs(db, pid_str, populate_existing=True)
    tender_text = _format_tender_docs_corpus(docs)
    if not tender_text:
        raise HTTPException(status_code=400, detail="请先解析招标文件")

    expected_version = resolve_current_tender_version(project, docs)
    expected_doc_ids = [str(d.id) for d in docs]
    gateway = await get_agent_llm("interpret", db, fallback_gateway=get_llm_gateway())

    if async_mode:
        running = _running_task(pid_str, "interpret_key_points")
        if running:
            return {
                "task_id": running.task_id,
                "task_type": running.task_type,
                "status": running.status.value,
                "already_running": True,
            }
        _ensure_no_full_interpret_conflict(pid_str)
        tm = TaskManager.instance()
        task = await tm.submit(
            "interpret_key_points",
            _do_extract_key_points,
            pid_str,
            expected_version,
            expected_doc_ids,
            pass_task=True,
            owner_id=str(current_user.id),
            project_id=pid_str,
            meta={"tender_version": expected_version},
        )
        _remember_task(pid_str, "interpret_key_points", task.task_id)
        return {
            "task_id": task.task_id,
            "task_type": "interpret_key_points",
            "status": "pending",
            "already_running": False,
            "tender_version": expected_version,
        }

    return await _execute_key_points(
        None,
        pid_str,
        tender_text,
        gateway,
        task=None,
        expected_tender_version=expected_version,
        expected_doc_ids=expected_doc_ids,
        use_fresh_write_session=True,
    )


async def _execute_scoring_matrix(
    db: AsyncSession | None,
    project: Project | str,
    tender_text: str,
    clean_dims: dict,
    key_points: dict | None,
    gateway,
    task=None,
    *,
    expected_tender_version: str | None = None,
    expected_doc_ids: list[str] | None = None,
    use_fresh_write_session: bool = False,
) -> dict:
    import asyncio

    from services.interpret.skills.scoring_matrix_skill import ScoringMatrixSkill

    pid = str(project.id if isinstance(project, Project) else project)
    target_version = expected_tender_version
    target_doc_ids = list(expected_doc_ids) if expected_doc_ids else None

    if target_version is None and db is not None:
        proj_obj = project if isinstance(project, Project) else await load_project_fresh(db, pid)
        docs_now = await load_project_tender_docs(db, pid, populate_existing=True)
        target_version = resolve_current_tender_version(proj_obj, docs_now)
        if target_doc_ids is None:
            target_doc_ids = [str(d.id) for d in docs_now]

    if task is not None:
        if task.cancel_event.is_set():
            raise asyncio.CancelledError("任务已取消")
        task.progress = 0.2
        task.progress_message = "正在 AI 深度重构评分矩阵..."

    skill = ScoringMatrixSkill()
    ctx = SkillContext(
        project_id=pid,
        db=None,
        llm=gateway,
        parameters={
            "scoring_data": clean_dims.get("scoring", {}),
            "tender_text": tender_text,
            "key_points": key_points,
        },
    )
    skill_result = await skill.safe_execute(ctx)

    if task is not None and task.cancel_event.is_set():
        raise asyncio.CancelledError("任务已取消")

    async def _persist_matrix(write_db: AsyncSession) -> None:
        _, fresh_docs, _ = await verify_tender_version(
            write_db,
            pid,
            target_version,
            expected_doc_ids=target_doc_ids,
            require_tender_docs=True,
        )
        if not (skill_result.success and isinstance(skill_result.data, dict)):
            return

        if task is not None:
            task.progress = 0.9
            task.progress_message = "正在保存评分矩阵..."

        analysis = (
            await write_db.execute(
                select(Analysis)
                .where(Analysis.project_id == pid)
                .execution_options(populate_existing=True)
            )
        ).scalar_one_or_none()
        fresh_same_ver = is_analysis_current_for_version(
            analysis,
            target_version or "",
            has_documents=bool(fresh_docs),
        )
        new_has_rows = _has_scoring_rows(skill_result.data)
        existing_has_rows = bool(fresh_same_ver and analysis and _has_scoring_rows(analysis.scoring_matrix))

        if new_has_rows or (not existing_has_rows and (analysis is None or not analysis.scoring_matrix)):
            await upsert_analysis(
                write_db,
                pid,
                scoring_matrix=skill_result.data,
                merge=True,
                expected_tender_version=target_version,
                expected_doc_ids=target_doc_ids,
                require_tender_docs=True,
            )
            await write_db.commit()

    if use_fresh_write_session:
        session_factory = async_session()
        async with session_factory() as write_db:
            try:
                await _persist_matrix(write_db)
            except StaleTenderVersionError as stale_exc:
                await write_db.rollback()
                if task is not None:
                    task.progress_message = "招标附件已变更，旧评分矩阵结果已丢弃"
                return _stale_task_result(target_version, stale_exc.current_version, str(stale_exc))
            except Exception:
                await write_db.rollback()
                raise
    else:
        assert db is not None
        try:
            await _persist_matrix(db)
        except StaleTenderVersionError as stale_exc:
            await db.rollback()
            if task is not None:
                task.progress_message = "招标附件已变更，旧评分矩阵结果已丢弃"
            return _stale_task_result(target_version, stale_exc.current_version, str(stale_exc))

    if task is not None:
        task.progress = 1.0
        task.progress_message = "评分矩阵构建完成" if skill_result.success else "评分矩阵构建失败"

    return {
        "success": skill_result.success,
        "tender_version": target_version,
        "data": skill_result.data,
        "error": skill_result.error,
        "warnings": list(skill_result.warnings),
    }


async def _do_build_scoring_matrix(
    task,
    project_id: str,
    expected_tender_version: str | None = None,
    expected_doc_ids: list[str] | None = None,
) -> dict:
    session_factory = async_session()
    async with session_factory() as read_db:
        project = await load_project_fresh(read_db, project_id)
        if not project:
            return {"success": False, "data": None, "error": "项目不存在", "warnings": []}

        task.progress = 0.1
        task.progress_message = "正在读取评分细则与招标文本..."

        docs = await load_project_tender_docs(read_db, str(project.id), populate_existing=True)
        live_version = resolve_current_tender_version(project, docs)
        if expected_tender_version is not None and (not docs or live_version != expected_tender_version):
            return _stale_task_result(expected_tender_version, live_version)
        if not docs:
            return {"success": False, "data": None, "error": "请先上传招标文件", "warnings": []}

        target_version = expected_tender_version or live_version
        target_doc_ids = list(expected_doc_ids) if expected_doc_ids else [str(d.id) for d in docs]

        analysis = (
            await read_db.execute(
                select(Analysis)
                .where(Analysis.project_id == project.id)
                .execution_options(populate_existing=True)
            )
        ).scalar_one_or_none()
        tender_text = _format_tender_docs_corpus(docs)
        if is_analysis_current_for_version(analysis, target_version, has_documents=True):
            clean_dims, key_points = _split_dimensions(analysis.dimensions if analysis else None)
        else:
            clean_dims, key_points = {}, None
        if not tender_text and not clean_dims and not key_points:
            return {"success": False, "data": None, "error": "请先完成招标解读", "warnings": []}

        gateway = await get_agent_llm("interpret", read_db, fallback_gateway=get_llm_gateway())

    return await _execute_scoring_matrix(
        None,
        project_id,
        tender_text,
        clean_dims,
        key_points,
        gateway,
        task=task,
        expected_tender_version=target_version,
        expected_doc_ids=target_doc_ids,
        use_fresh_write_session=True,
    )


@router.post("/scoring-matrix/{project_id}")
async def build_scoring_matrix(
    project_id: str,
    async_mode: bool = Query(False, description="是否以异步后台任务方式执行"),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    project = await load_project_with_access(db, project_id, current_user)
    pid_str = str(project.id)

    docs = await load_project_tender_docs(db, pid_str, populate_existing=True)
    if not docs:
        raise HTTPException(status_code=400, detail="请先上传招标文件")

    expected_version = resolve_current_tender_version(project, docs)
    expected_doc_ids = [str(d.id) for d in docs]

    analysis_result = await db.execute(
        select(Analysis)
        .where(Analysis.project_id == project.id)
        .execution_options(populate_existing=True)
    )
    analysis = analysis_result.scalar_one_or_none()
    tender_text = _format_tender_docs_corpus(docs)
    if is_analysis_current_for_version(analysis, expected_version, has_documents=True):
        clean_dims, key_points = _split_dimensions(analysis.dimensions if analysis else None)
    else:
        clean_dims, key_points = {}, None

    if not tender_text and not clean_dims and not key_points:
        raise HTTPException(status_code=400, detail="请先完成招标解读")

    gateway = await get_agent_llm("interpret", db, fallback_gateway=get_llm_gateway())

    if async_mode:
        running = _running_task(pid_str, "interpret_scoring_matrix")
        if running:
            return {
                "task_id": running.task_id,
                "task_type": running.task_type,
                "status": running.status.value,
                "already_running": True,
            }
        _ensure_no_full_interpret_conflict(pid_str)
        tm = TaskManager.instance()
        task = await tm.submit(
            "interpret_scoring_matrix",
            _do_build_scoring_matrix,
            pid_str,
            expected_version,
            expected_doc_ids,
            pass_task=True,
            owner_id=str(current_user.id),
            project_id=pid_str,
            meta={"tender_version": expected_version},
        )
        _remember_task(pid_str, "interpret_scoring_matrix", task.task_id)
        return {
            "task_id": task.task_id,
            "task_type": "interpret_scoring_matrix",
            "status": "pending",
            "already_running": False,
            "tender_version": expected_version,
        }

    return await _execute_scoring_matrix(
        None,
        pid_str,
        tender_text,
        clean_dims,
        key_points,
        gateway,
        task=None,
        expected_tender_version=expected_version,
        expected_doc_ids=expected_doc_ids,
        use_fresh_write_session=True,
    )


async def _execute_risk_alert(
    db: AsyncSession | None,
    project: Project | str,
    tender_text: str,
    gateway,
    task=None,
    *,
    expected_tender_version: str | None = None,
    expected_doc_ids: list[str] | None = None,
    use_fresh_write_session: bool = False,
) -> dict:
    import asyncio

    from services.interpret.skills.risk_alert_skill import RiskAlertSkill

    pid = str(project.id if isinstance(project, Project) else project)
    target_version = expected_tender_version
    target_doc_ids = list(expected_doc_ids) if expected_doc_ids else None

    if target_version is None and db is not None:
        proj_obj = project if isinstance(project, Project) else await load_project_fresh(db, pid)
        docs_now = await load_project_tender_docs(db, pid, populate_existing=True)
        target_version = resolve_current_tender_version(proj_obj, docs_now)
        if target_doc_ids is None:
            target_doc_ids = [str(d.id) for d in docs_now]

    if task is not None:
        if task.cancel_event.is_set():
            raise asyncio.CancelledError("任务已取消")
        task.progress = 0.2
        task.progress_message = "正在执行全书 AI 深度风险预警扫描..."

    skill = RiskAlertSkill()
    ctx = SkillContext(
        project_id=pid,
        db=None,
        llm=gateway,
        parameters={"tender_text": tender_text},
    )
    skill_result = await skill.safe_execute(ctx)

    if task is not None and task.cancel_event.is_set():
        raise asyncio.CancelledError("任务已取消")

    async def _persist_risk(write_db: AsyncSession) -> None:
        _, fresh_docs, _ = await verify_tender_version(
            write_db,
            pid,
            target_version,
            expected_doc_ids=target_doc_ids,
            require_tender_docs=True,
        )
        if not (skill_result.success and isinstance(skill_result.data, dict)):
            return

        if task is not None:
            task.progress = 0.9
            task.progress_message = "正在保存风险预警结果..."

        analysis = (
            await write_db.execute(
                select(Analysis)
                .where(Analysis.project_id == pid)
                .execution_options(populate_existing=True)
            )
        ).scalar_one_or_none()
        fresh_same_ver = is_analysis_current_for_version(
            analysis,
            target_version or "",
            has_documents=bool(fresh_docs),
        )
        new_has_risks = _has_risk_entries(skill_result.data)
        existing_has_risks = bool(fresh_same_ver and analysis and _has_risk_entries(analysis.risk_flags))
        if new_has_risks or (not existing_has_risks and (analysis is None or not analysis.risk_flags)):
            await upsert_analysis(
                write_db,
                pid,
                risk_flags=skill_result.data,
                merge=True,
                expected_tender_version=target_version,
                expected_doc_ids=target_doc_ids,
                require_tender_docs=True,
            )
            await write_db.commit()

    if use_fresh_write_session:
        session_factory = async_session()
        async with session_factory() as write_db:
            try:
                await _persist_risk(write_db)
            except StaleTenderVersionError as stale_exc:
                await write_db.rollback()
                if task is not None:
                    task.progress_message = "招标附件已变更，旧风险预警结果已丢弃"
                return _stale_task_result(target_version, stale_exc.current_version, str(stale_exc))
            except Exception:
                await write_db.rollback()
                raise
    else:
        assert db is not None
        try:
            await _persist_risk(db)
        except StaleTenderVersionError as stale_exc:
            await db.rollback()
            if task is not None:
                task.progress_message = "招标附件已变更，旧风险预警结果已丢弃"
            return _stale_task_result(target_version, stale_exc.current_version, str(stale_exc))

    if task is not None:
        task.progress = 1.0
        task.progress_message = "风险预警扫描完成" if skill_result.success else "风险预警扫描失败"

    return {
        "success": skill_result.success,
        "tender_version": target_version,
        "data": skill_result.data,
        "error": skill_result.error,
        "warnings": list(skill_result.warnings),
    }


async def _do_risk_alert(
    task,
    project_id: str,
    expected_tender_version: str | None = None,
    expected_doc_ids: list[str] | None = None,
) -> dict:
    session_factory = async_session()
    async with session_factory() as read_db:
        project = await load_project_fresh(read_db, project_id)
        if not project:
            return {"success": False, "data": None, "error": "项目不存在", "warnings": []}

        task.progress = 0.1
        task.progress_message = "正在读取招标文本准备深度风险扫描..."

        docs = await load_project_tender_docs(read_db, str(project.id), populate_existing=True)
        live_version = resolve_current_tender_version(project, docs)
        if expected_tender_version is not None and (not docs or live_version != expected_tender_version):
            return _stale_task_result(expected_tender_version, live_version)

        tender_text = _format_tender_docs_corpus(docs)
        if not tender_text:
            return {"success": False, "data": None, "error": "请先解析招标文件", "warnings": []}

        target_version = expected_tender_version or live_version
        target_doc_ids = list(expected_doc_ids) if expected_doc_ids else [str(d.id) for d in docs]
        gateway = await get_agent_llm("interpret", read_db, fallback_gateway=get_llm_gateway())

    return await _execute_risk_alert(
        None,
        project_id,
        tender_text,
        gateway,
        task=task,
        expected_tender_version=target_version,
        expected_doc_ids=target_doc_ids,
        use_fresh_write_session=True,
    )


@router.post("/risk-alert/{project_id}")
async def risk_alert(
    project_id: str,
    async_mode: bool = Query(False, description="是否以异步后台任务方式执行"),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    project = await load_project_with_access(db, project_id, current_user)
    pid_str = str(project.id)

    docs = await load_project_tender_docs(db, pid_str, populate_existing=True)
    tender_text = _format_tender_docs_corpus(docs)
    if not tender_text:
        if docs:
            raise HTTPException(status_code=400, detail="请先解析招标文件")
        raise HTTPException(status_code=400, detail="请先上传招标文件")

    expected_version = resolve_current_tender_version(project, docs)
    expected_doc_ids = [str(d.id) for d in docs]
    gateway = await get_agent_llm("interpret", db, fallback_gateway=get_llm_gateway())

    if async_mode:
        running = _running_task(pid_str, "interpret_risk_alert")
        if running:
            return {
                "task_id": running.task_id,
                "task_type": running.task_type,
                "status": running.status.value,
                "already_running": True,
            }
        _ensure_no_full_interpret_conflict(pid_str)
        tm = TaskManager.instance()
        task = await tm.submit(
            "interpret_risk_alert",
            _do_risk_alert,
            pid_str,
            expected_version,
            expected_doc_ids,
            pass_task=True,
            owner_id=str(current_user.id),
            project_id=pid_str,
            meta={"tender_version": expected_version},
        )
        _remember_task(pid_str, "interpret_risk_alert", task.task_id)
        return {
            "task_id": task.task_id,
            "task_type": "interpret_risk_alert",
            "status": "pending",
            "already_running": False,
            "tender_version": expected_version,
        }

    return await _execute_risk_alert(
        None,
        pid_str,
        tender_text,
        gateway,
        task=None,
        expected_tender_version=expected_version,
        expected_doc_ids=expected_doc_ids,
        use_fresh_write_session=True,
    )


@router.post("/export/{project_id}")
async def export_interpret(
    project_id: str,
    format: str = "markdown",
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    from fastapi.responses import PlainTextResponse

    project = await load_project_with_access(db, project_id, current_user)
    tender_docs = await load_project_tender_docs(db, str(project.id), populate_existing=True)
    current_version = resolve_current_tender_version(project, tender_docs)

    analysis_result = await db.execute(
        select(Analysis)
        .where(Analysis.project_id == project.id)
        .execution_options(populate_existing=True)
    )
    analysis = analysis_result.scalar_one_or_none()
    if not is_analysis_current_for_version(
        analysis,
        current_version,
        has_documents=len(tender_docs) > 0,
    ):
        raise HTTPException(status_code=400, detail="请先完成招标解读")

    clean_dims, key_points = _split_dimensions(analysis.dimensions if analysis else None)
    if not analysis or (
        not has_valid_clean_dimensions(clean_dims)
        and not has_valid_key_points(key_points)
        and not _has_scoring_rows(analysis.scoring_matrix)
        and not _has_risk_entries(analysis.risk_flags)
    ):
        raise HTTPException(status_code=400, detail="请先完成招标解读")

    from services.interpret.skills.interpret_export_skill import InterpretExportSkill

    gateway = get_llm_gateway()
    skill = InterpretExportSkill()
    ctx = SkillContext(
        project_id=project_id,
        db=db,
        llm=gateway,
        parameters={
            "interpret_data": {
                "dimensions": clean_dims,
                "key_points": key_points,
                "scoring_matrix": analysis.scoring_matrix,
                "risk_flags": analysis.risk_flags,
            },
            "format": format,
            "project_name": project.name,
        },
    )
    skill_result = await skill.safe_execute(ctx)

    if not skill_result.success:
        raise HTTPException(status_code=500, detail=skill_result.error)

    content = skill_result.data.get("content", "")
    content_type = "text/markdown" if format == "markdown" else "text/html" if format == "html" else "application/json"
    return PlainTextResponse(content=content, media_type=content_type)


class InterpretRefineRequest(BaseModel):
    feedback: str = ""
    instruction: str = ""
    focus_dimensions: list[str] = Field(default_factory=list)
    async_mode: bool | None = None


class TenderQARequest(BaseModel):
    question: str
    history: list[dict[str, Any]] | None = None


async def _execute_refine(
    project_id: str,
    *,
    feedback: str,
    focus_dimensions: list[str],
    documents: list[dict[str, Any]],
    baseline_dims: dict,
    baseline_kp: dict | None,
    baseline_matrix: dict | None,
    baseline_risks: dict | None,
    gateway,
    task=None,
    expected_tender_version: str,
    expected_doc_ids: list[str],
    sections: list[dict[str, Any]] | None = None,
) -> dict:
    """执行按建议定向补充/修正，并在最终写事务中强校验 tender_version 后原子备份并落库。"""
    import asyncio

    from services.interpret.skills.tender_refine_skill import TenderRefineSkill

    pid = str(project_id)
    if task is not None:
        if task.cancel_event.is_set():
            raise asyncio.CancelledError("任务已取消")
        task.progress = 0.12
        task.progress_message = "正在按修改建议检索招标原文并执行定向补充/修正..."

    params: dict[str, Any] = {
        "feedback": feedback,
        "focus_dimensions": focus_dimensions,
        "documents": documents,
        "sections": list(sections) if isinstance(sections, list) else None,
        "baseline_dimensions": baseline_dims,
        "baseline_key_points": baseline_kp,
        "baseline_scoring_matrix": baseline_matrix,
        "baseline_risk_flags": baseline_risks,
    }
    if task is not None:
        params["cancel_event"] = task.cancel_event

    skill = TenderRefineSkill()
    ctx = SkillContext(
        project_id=pid,
        db=None,
        llm=gateway,
        parameters=params,
    )
    skill_result = await skill.safe_execute(ctx)

    if task is not None and task.cancel_event.is_set():
        raise asyncio.CancelledError("任务已取消")

    if not skill_result.success or not isinstance(skill_result.data, dict):
        return {
            "success": False,
            "data": None,
            "error": skill_result.error or "按建议定向补充解读失败",
            "warnings": list(skill_result.warnings),
        }

    refined = skill_result.data
    refined_dims = refined.get("dimensions") if isinstance(refined.get("dimensions"), dict) else {}
    refined_kp = refined.get("key_points") if isinstance(refined.get("key_points"), dict) else None
    refined_matrix = refined.get("scoring_matrix") if isinstance(refined.get("scoring_matrix"), dict) else {}
    refined_risks = refined.get("risk_flags") if isinstance(refined.get("risk_flags"), dict) else {}
    resolved_focus = list(refined.get("focus_dimensions") or focus_dimensions)

    if not has_valid_clean_dimensions(refined_dims) and not has_valid_key_points(refined_kp):
        return {
            "success": False,
            "data": None,
            "error": "定向修正未产出有效的维度或重点条款结果",
            "warnings": list(skill_result.warnings),
        }

    if task is not None:
        task.progress = 0.85
        task.progress_message = "正在校验招标版本、归档修改前快照并保存更新..."

    session_factory = async_session()
    archived_entry: dict[str, Any] | None = None
    async with session_factory() as write_db:
        try:
            fresh_project, fresh_docs, _ = await verify_tender_version(
                write_db,
                pid,
                expected_tender_version,
                expected_doc_ids=expected_doc_ids,
                require_tender_docs=True,
            )
            fresh_analysis = (
                await write_db.execute(
                    select(Analysis)
                    .where(Analysis.project_id == pid)
                    .execution_options(populate_existing=True)
                )
            ).scalar_one_or_none()
            if not is_analysis_current_for_version(
                fresh_analysis,
                expected_tender_version,
                has_documents=bool(fresh_docs),
            ):
                raise StaleTenderVersionError(
                    expected_tender_version,
                    resolve_current_tender_version(fresh_project, fresh_docs),
                    has_documents=bool(fresh_docs),
                    message="当前招标解读版本已失效或被替换，本次定向修正结果已丢弃",
                )

            # 1) 自动归档修改前的当前 Analysis 快照（同 tender_version，支持后续一键回退）
            if fresh_project is not None:
                archived_entry = await archive_current_analysis_snapshot(
                    write_db,
                    fresh_project,
                    fresh_analysis,
                    tender_version=expected_tender_version,
                    tender_docs=fresh_docs,
                    reason="refine_backup",
                    feedback_summary=feedback,
                    focus_dimensions=resolved_focus,
                )

            # 2) 保留未触及的内部键（如 _mandatory_extract）并写入定向修正后的 Analysis
            packed_dims = _pack_dimensions(refined_dims, refined_kp)
            if fresh_analysis is not None and isinstance(fresh_analysis.dimensions, dict):
                for k, v in fresh_analysis.dimensions.items():
                    if str(k).startswith("_") and k != "_key_points" and k not in packed_dims:
                        packed_dims[k] = v

            updated_analysis = await upsert_analysis(
                write_db,
                pid,
                dimensions=packed_dims,
                scoring_matrix=refined_matrix if _has_scoring_rows(refined_matrix) else None,
                risk_flags=refined_risks if _has_risk_entries(refined_risks) else None,
                merge=False,
                expected_tender_version=expected_tender_version,
                expected_doc_ids=expected_doc_ids,
                require_tender_docs=True,
            )

            # 若评分矩阵发生更新，清理大纲缓存的旧 coverage 以免评分覆盖口径不一致
            if "scoring_matrix" in (refined.get("changed_sections") or []):
                outline = (
                    await write_db.execute(
                        select(Outline)
                        .where(Outline.project_id == pid)
                        .execution_options(populate_existing=True)
                    )
                ).scalar_one_or_none()
                if outline is not None and isinstance(outline.tree, dict) and "coverage" in outline.tree:
                    next_tree = dict(outline.tree)
                    next_tree.pop("coverage", None)
                    outline.tree = next_tree

            final_matrix = updated_analysis.scoring_matrix or None
            final_risks = updated_analysis.risk_flags or None
            await write_db.commit()
        except StaleTenderVersionError as stale_exc:
            await write_db.rollback()
            if task is not None:
                task.progress_message = "招标附件已变更，旧定向补充结果已丢弃"
            return _stale_task_result(expected_tender_version, stale_exc.current_version, str(stale_exc))
        except Exception:
            await write_db.rollback()
            raise

    if task is not None:
        task.progress = 1.0
        task.progress_message = "定向补充/修正解读完成"

    return {
        "success": True,
        "tender_version": expected_tender_version,
        "archived_history_id": archived_entry["id"] if archived_entry else None,
        "summary": refined.get("summary") or "已完成按建议定向补充/修正",
        "updated_dimensions": list(refined.get("updated_dimensions") or []),
        "focus_dimensions": resolved_focus,
        "changed_sections": list(refined.get("changed_sections") or []),
        "feedback": feedback,
        "data": {
            "dimensions": refined_dims,
            "key_points": refined_kp,
            "scoring_matrix": final_matrix,
            "risk_flags": final_risks,
        },
        "warnings": list(skill_result.warnings),
    }


async def _do_refine_interpret(
    task,
    project_id: str,
    feedback: str,
    focus_dimensions: list[str],
    expected_tender_version: str,
    expected_doc_ids: list[str],
) -> dict:
    session_factory = async_session()
    async with session_factory() as read_db:
        project = await load_project_fresh(read_db, project_id)
        if not project:
            return {"success": False, "data": None, "error": "项目不存在", "warnings": []}

        docs = await load_project_tender_docs(read_db, str(project.id), populate_existing=True)
        live_version = resolve_current_tender_version(project, docs)
        if not docs or live_version != expected_tender_version:
            return _stale_task_result(expected_tender_version, live_version)

        doc_payloads = _build_doc_payloads_for_skills(docs)
        if not doc_payloads:
            return {"success": False, "data": None, "error": "请先解析招标文件", "warnings": []}

        analysis = (
            await read_db.execute(
                select(Analysis)
                .where(Analysis.project_id == project.id)
                .execution_options(populate_existing=True)
            )
        ).scalar_one_or_none()
        if not is_analysis_current_for_version(analysis, expected_tender_version, has_documents=True):
            return {"success": False, "data": None, "error": "请先完成当前版本招标解读", "warnings": []}

        baseline_dims, baseline_kp = _split_dimensions(analysis.dimensions if analysis else None)
        baseline_matrix = analysis.scoring_matrix if analysis else None
        baseline_risks = analysis.risk_flags if analysis else None
        baseline_sections = list(analysis.sections) if (analysis and isinstance(analysis.sections, list)) else None
        gateway = await get_agent_llm("interpret", read_db, fallback_gateway=get_llm_gateway())

    return await _execute_refine(
        project_id,
        feedback=feedback,
        focus_dimensions=focus_dimensions,
        documents=doc_payloads,
        baseline_dims=baseline_dims,
        baseline_kp=baseline_kp,
        baseline_matrix=baseline_matrix,
        baseline_risks=baseline_risks,
        gateway=gateway,
        task=task,
        expected_tender_version=expected_tender_version,
        expected_doc_ids=expected_doc_ids,
        sections=baseline_sections,
    )


@router.post("/refine/{project_id}")
async def refine_interpret(
    project_id: str,
    body: InterpretRefineRequest,
    async_mode: bool = Query(False, description="是否以异步后台任务方式执行"),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """按用户修改建议对当前解读结果执行定向补充/修正（先自动备份快照到历史，严守 tender_version 门禁）。"""
    effective_feedback = (body.feedback or body.instruction or "").strip()
    if not effective_feedback:
        raise HTTPException(status_code=400, detail="请输入修改建议或补充解读要求")

    project = await load_project_with_access(db, project_id, current_user)
    pid_str = str(project.id)

    docs = await load_project_tender_docs(db, pid_str, populate_existing=True)
    if not docs:
        raise HTTPException(status_code=400, detail="请先上传招标文件")

    doc_payloads = _build_doc_payloads_for_skills(docs)
    if not doc_payloads:
        raise HTTPException(status_code=400, detail="请先解析招标文件")

    expected_version = resolve_current_tender_version(project, docs)
    expected_doc_ids = [str(d.id) for d in docs]

    analysis = (
        await db.execute(
            select(Analysis)
            .where(Analysis.project_id == project.id)
            .execution_options(populate_existing=True)
        )
    ).scalar_one_or_none()
    if not is_analysis_current_for_version(analysis, expected_version, has_documents=True) or not has_valid_interpret_analysis(
        analysis.dimensions if analysis else None
    ):
        raise HTTPException(status_code=400, detail="请先完成当前版本招标解读，再按建议定向补充或修正")

    gateway = await get_agent_llm("interpret", db, fallback_gateway=get_llm_gateway())
    use_async = body.async_mode if body.async_mode is not None else async_mode

    if use_async:
        running = _running_task(pid_str, "interpret_refine")
        if running:
            return {
                "task_id": running.task_id,
                "task_type": running.task_type,
                "status": running.status.value,
                "already_running": True,
                "tender_version": expected_version,
            }
        _ensure_no_full_interpret_conflict(pid_str)
        tm = TaskManager.instance()
        task = await tm.submit(
            "interpret_refine",
            _do_refine_interpret,
            pid_str,
            effective_feedback,
            list(body.focus_dimensions or []),
            expected_version,
            expected_doc_ids,
            pass_task=True,
            owner_id=str(current_user.id),
            project_id=pid_str,
            meta={"tender_version": expected_version},
        )
        _remember_task(pid_str, "interpret_refine", task.task_id)
        return {
            "task_id": task.task_id,
            "task_type": "interpret_refine",
            "status": "pending",
            "already_running": False,
            "tender_version": expected_version,
        }

    _ensure_no_full_interpret_conflict(pid_str)
    baseline_dims, baseline_kp = _split_dimensions(analysis.dimensions if analysis else None)
    return await _execute_refine(
        pid_str,
        feedback=effective_feedback,
        focus_dimensions=list(body.focus_dimensions or []),
        documents=doc_payloads,
        baseline_dims=baseline_dims,
        baseline_kp=baseline_kp,
        baseline_matrix=analysis.scoring_matrix if analysis else None,
        baseline_risks=analysis.risk_flags if analysis else None,
        gateway=gateway,
        task=None,
        expected_tender_version=expected_version,
        expected_doc_ids=expected_doc_ids,
        sections=list(analysis.sections) if (analysis and isinstance(analysis.sections, list)) else None,
    )


@router.post("/ask/{project_id}")
async def ask_tender_question(
    project_id: str,
    body: TenderQARequest,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """基于当前版本招标文件原文执行即时追问问答（带关键词/分节召回、原文子串核验及版本绑定持久化）。"""
    question = (body.question or "").strip()
    if not question:
        raise HTTPException(status_code=400, detail="请输入您要咨询的问题")

    project = await load_project_with_access(db, project_id, current_user)
    pid_str = str(project.id)

    docs = await load_project_tender_docs(db, pid_str, populate_existing=True)
    if not docs:
        raise HTTPException(status_code=400, detail="请先上传招标文件")

    doc_payloads = _build_doc_payloads_for_skills(docs)
    if not doc_payloads:
        raise HTTPException(status_code=400, detail="请先解析招标文件")

    expected_version = resolve_current_tender_version(project, docs)
    expected_doc_ids = [str(d.id) for d in docs]
    gateway = await get_agent_llm("interpret", db, fallback_gateway=get_llm_gateway())

    analysis = (
        await db.execute(
            select(Analysis)
            .where(Analysis.project_id == project.id)
            .execution_options(populate_existing=True)
        )
    ).scalar_one_or_none()
    current_sections = (
        list(analysis.sections)
        if (
            analysis is not None
            and is_analysis_current_for_version(analysis, expected_version, has_documents=True)
            and isinstance(analysis.sections, list)
        )
        else None
    )

    if body.history is not None and len(body.history) > 0:
        qa_context_history = list(body.history)[-12:]
    else:
        qa_context_history = get_tender_qa_history(
            project,
            expected_version,
            has_documents=True,
        )[-6:]

    from services.interpret.skills.tender_qa_skill import TenderQASkill

    skill = TenderQASkill()
    ctx = SkillContext(
        project_id=pid_str,
        db=None,
        llm=gateway,
        parameters={
            "question": question,
            "documents": doc_payloads,
            "sections": current_sections,
            "history": qa_context_history,
        },
    )
    skill_result = await skill.safe_execute(ctx)
    if not skill_result.success or not isinstance(skill_result.data, dict):
        raise HTTPException(status_code=500, detail=skill_result.error or "招标文件问答失败，请稍后重试")

    qa_data = skill_result.data
    qa_entry: dict[str, Any] = {
        "id": f"qa_{uuid.uuid4().hex[:12]}",
        "question": question,
        "answer": str(qa_data.get("answer") or ""),
        "citations": list(qa_data.get("citations") or []),
        "not_mentioned": bool(qa_data.get("not_mentioned", False)),
        "tender_version": expected_version,
        "created_at": datetime.now().isoformat(timespec="seconds"),
    }

    # 独立短写事务中再次校验 tender_version，防止提问期间附件删换把旧附件回答写入新版本
    async with async_session()() as write_db:
        try:
            fresh_project, _, _ = await verify_tender_version(
                write_db,
                pid_str,
                expected_version,
                expected_doc_ids=expected_doc_ids,
                require_tender_docs=True,
            )
            if fresh_project is None:
                raise HTTPException(status_code=404, detail="项目不存在")
            saved = await append_tender_qa_entry(
                write_db,
                fresh_project,
                qa_entry,
                current_tender_version=expected_version,
            )
            await write_db.commit()
        except StaleTenderVersionError as stale_exc:
            await write_db.rollback()
            raise HTTPException(
                status_code=409,
                detail="招标附件已变更或删除，本次问答结果已过期，请基于最新招标文件重新提问",
            ) from stale_exc
        except HTTPException:
            await write_db.rollback()
            raise
        except Exception:
            await write_db.rollback()
            raise

    return saved


@router.get("/qa-history/{project_id}")
async def get_tender_qa_history_endpoint(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """获取当前版本招标文件的问答历史记录（严格按 tender_version 隔离）。"""
    project = await load_project_with_access(db, project_id, current_user)
    docs = await load_project_tender_docs(db, str(project.id), populate_existing=True)
    current_version = resolve_current_tender_version(project, docs)
    items = get_tender_qa_history(project, current_version, has_documents=len(docs) > 0)
    return {
        "project_id": str(project.id),
        "tender_version": current_version,
        "total": len(items),
        "items": items,
    }


@router.delete("/qa-history/{project_id}")
async def clear_tender_qa_history_endpoint(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """清空项目当前招标原文问答记录。"""
    project = await load_project_with_access(db, project_id, current_user)
    cleared = await clear_tender_qa_history(db, project)
    await db.commit()
    return {
        "success": True,
        "project_id": str(project.id),
        "cleared_count": cleared,
    }
