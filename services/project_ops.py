"""项目共享操作模块：进度聚合、状态归档/恢复、磁盘统计与级联安全删除。

供业务路由 `services/routers/projects.py` 与管理中心路由 `services/routers/admin/*` 复用，
确保两处状态迁移、流程口径和删除清理完全一致。
"""
from __future__ import annotations

import copy
import logging
import os
import re
import shutil
import uuid
from collections import defaultdict
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any

from sqlalchemy import (
    and_,
    case,
    delete as sa_delete,
    event,
    func,
    or_,
    select,
    update as sa_update,
)
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import Session

from core.settings import get_settings
from services.models import (
    Analysis,
    Chapter,
    CheckReport,
    Document,
    DocumentType,
    Outline,
    PendingDiskCleanup,
    Project,
    ProjectStatus,
)

logger = logging.getLogger(__name__)

CLEANUP_STATUS_PENDING = "pending"
CLEANUP_STATUS_FAILED = "failed"
FAILED_CLEANUP_RETRY_DELAY_SECONDS: float = 30.0
_PENDING_CLEANUPS_INFO_KEY = "_bmp_pending_disk_cleanup_ids"
_DRAIN_DUE_ON_COMMIT_KEY = "_bmp_drain_due_disk_cleanups_on_commit"
_MAX_CLEANUP_ERROR_LEN = 2000

PROJECT_STAGE_ORDER: dict[str, int] = {
    ProjectStatus.CREATED.value: 0,
    ProjectStatus.ANALYZING.value: 1,
    ProjectStatus.INTERPRETING.value: 2,
    ProjectStatus.OUTLINING.value: 3,
    ProjectStatus.GENERATING.value: 4,
    ProjectStatus.CHECKING.value: 5,
    ProjectStatus.FORMATTING.value: 6,
    ProjectStatus.COMPLETED.value: 7,
}

FUNNEL_STAGES: tuple[tuple[str, str], ...] = (
    ("created", "已创建"),
    ("interpreted", "已解读"),
    ("outlined", "已建大纲"),
    ("generated", "编写中"),
    ("completed", "已完成"),
    ("archived", "已归档"),
)


def status_str(status: str | ProjectStatus | None) -> str:
    if isinstance(status, ProjectStatus):
        return status.value
    return str(status or "")


def advance_project_status(project: Project | None, target_status: str | ProjectStatus) -> bool:
    """单调推进项目状态（按流水线阶段序），永不降级且永不覆盖 completed / archived。"""
    if project is None:
        return False
    cur = status_str(project.status)
    target = status_str(target_status)
    if cur in (ProjectStatus.COMPLETED.value, ProjectStatus.ARCHIVED.value):
        return False
    cur_rank = PROJECT_STAGE_ORDER.get(cur)
    target_rank = PROJECT_STAGE_ORDER.get(target)
    if target_rank is None:
        return False
    if cur_rank is not None and target_rank <= cur_rank:
        return False
    project.status = target
    return True


def _has_interpret_analysis(raw_dims: Any) -> bool:
    """判断 Analysis.dimensions 是否包含有效招标解读结果（与 /interpret/analysis 同源口径）。"""
    from services.interpret.persistence import has_valid_interpret_analysis

    return has_valid_interpret_analysis(raw_dims)


def _trimmed_len(col):
    """兼容 SQLite / PostgreSQL 的多空白剔除长度表达式（剥离 \\r、\\n、\\t、空格与全角空格）。"""
    cleaned = func.coalesce(col, "")
    for ws in ("\r", "\n", "\t", " ", "\u3000"):
        cleaned = func.replace(cleaned, ws, "")
    return func.length(func.trim(cleaned))


def empty_workflow(has_tender_doc: bool = False) -> dict[str, Any]:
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


_WORKFLOW_CHUNK_SIZE = 500
_ACTIVITY_CHUNK_SIZE = 500


async def build_projects_workflow(
    db: AsyncSession,
    project_ids: list[str],
) -> dict[str, dict[str, Any]]:
    """批量聚合项目三步流程真实进度（分块批量 SQL，不拉取大文本字段，避免 N+1 与 SQLite 变量上限）。"""
    if not project_ids:
        return {}

    unique_ids = list(dict.fromkeys(str(pid) for pid in project_ids if pid))
    if not unique_ids:
        return {}

    from services.company_vault import COMPLETED_CHAPTER_STATUSES

    completed_statuses = tuple(sorted(COMPLETED_CHAPTER_STATUSES))
    has_body = _trimmed_len(Chapter.content) > 0
    normalized_status = func.lower(func.trim(func.coalesce(Chapter.status, "")))
    is_completed = normalized_status.in_(completed_statuses)
    is_partial = normalized_status == "partial"

    doc_stats: dict[str, tuple[bool, bool]] = {}
    interpret_done_map: dict[str, bool] = {}
    outline_tree_map: dict[str, bool] = {}
    chapter_stats: dict[str, tuple[int, int, int]] = {}

    for i in range(0, len(unique_ids), _WORKFLOW_CHUNK_SIZE):
        chunk = unique_ids[i : i + _WORKFLOW_CHUNK_SIZE]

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
                    Document.project_id.in_(chunk),
                    Document.type == DocumentType.TENDER.value,
                )
                .group_by(Document.project_id)
            )
        ).all()
        for pid, total, parsed in doc_rows:
            doc_stats[str(pid)] = (int(total or 0) > 0, int(parsed or 0) > 0)

        analysis_rows = (
            await db.execute(
                select(Analysis.project_id, Analysis.dimensions).where(
                    Analysis.project_id.in_(chunk)
                )
            )
        ).all()
        for pid, dims in analysis_rows:
            interpret_done_map[str(pid)] = _has_interpret_analysis(dims)

        outline_rows = (
            await db.execute(
                select(Outline.project_id, Outline.tree).where(
                    Outline.project_id.in_(chunk)
                )
            )
        ).all()
        for pid, tree in outline_rows:
            outline_tree_map[str(pid)] = (
                (isinstance(tree, dict) and bool(tree.get("chapters")))
                or (isinstance(tree, list) and len(tree) > 0)
            )

        chapter_rows = (
            await db.execute(
                select(
                    Chapter.project_id,
                    func.count(Chapter.id),
                    func.sum(
                        case(
                            (has_body & is_completed, 1),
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
                .where(Chapter.project_id.in_(chunk))
                .group_by(Chapter.project_id)
            )
        ).all()
        for pid, total, generated, partial in chapter_rows:
            chapter_stats[str(pid)] = (
                int(total or 0),
                int(generated or 0),
                int(partial or 0),
            )

    result: dict[str, dict[str, Any]] = {}
    for pid in unique_ids:
        has_tender_doc, has_parsed_doc = doc_stats.get(pid, (False, False))
        interpret_completed = interpret_done_map.get(pid, False)
        total_chapters, generated_chapters, partial_chapters = chapter_stats.get(pid, (0, 0, 0))
        has_outline = outline_tree_map.get(pid, False) or total_chapters > 0
        # 完成招标解读后解锁第 2 步；同时兼容历史已直接建大纲/章节的存量项目
        can_enter_generate = (
            interpret_completed
            or has_outline
            or generated_chapters > 0
            or partial_chapters > 0
        )
        # 至少生成 1 个已完成（对齐 COMPLETED_CHAPTER_STATUSES）章节正文后解锁第 3 步标书导出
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


async def build_projects_last_activity(
    db: AsyncSession,
    projects: list[Project],
) -> dict[str, datetime]:
    """批量聚合项目真实最近活跃时间（单次分块批量 SQL，零大文本读取）。

    取 Project.updated_at / Project.created_at 与 Document / Analysis / Outline / Chapter
    的最大时间戳，确保 PC 端改稿/改大纲/完成解读后，新设备可自动识别并接续最近活跃项目。
    """
    if not projects:
        return {}

    last_map: dict[str, datetime] = {}
    project_ids: list[str] = []

    def _consider(pid_raw: Any, candidate: datetime | None) -> None:
        if not pid_raw or candidate is None:
            return
        pid = str(pid_raw)
        prev = last_map.get(pid)
        if prev is None or candidate > prev:
            last_map[pid] = candidate

    for proj in projects:
        pid = str(proj.id)
        project_ids.append(pid)
        _consider(pid, getattr(proj, "created_at", None))
        _consider(pid, getattr(proj, "updated_at", None))

    for i in range(0, len(project_ids), _ACTIVITY_CHUNK_SIZE):
        chunk = project_ids[i : i + _ACTIVITY_CHUNK_SIZE]

        doc_rows = (
            await db.execute(
                select(Document.project_id, func.max(Document.created_at))
                .where(Document.project_id.in_(chunk))
                .group_by(Document.project_id)
            )
        ).all()
        for pid, ts in doc_rows:
            _consider(pid, ts)

        analysis_rows = (
            await db.execute(
                select(
                    Analysis.project_id,
                    func.max(func.coalesce(Analysis.updated_at, Analysis.created_at)),
                )
                .where(Analysis.project_id.in_(chunk))
                .group_by(Analysis.project_id)
            )
        ).all()
        for pid, ts in analysis_rows:
            _consider(pid, ts)

        outline_rows = (
            await db.execute(
                select(
                    Outline.project_id,
                    func.max(func.coalesce(Outline.updated_at, Outline.created_at)),
                )
                .where(Outline.project_id.in_(chunk))
                .group_by(Outline.project_id)
            )
        ).all()
        for pid, ts in outline_rows:
            _consider(pid, ts)

        chapter_rows = (
            await db.execute(
                select(
                    Chapter.project_id,
                    func.max(func.coalesce(Chapter.updated_at, Chapter.created_at)),
                )
                .where(Chapter.project_id.in_(chunk))
                .group_by(Chapter.project_id)
            )
        ).all()
        for pid, ts in chapter_rows:
            _consider(pid, ts)

    return last_map


def classify_funnel_stage(project_status: str | ProjectStatus | None, wf: dict[str, Any] | None) -> str:
    """将项目归类到全生命周期转化漏斗阶段（互斥分类）。"""
    st = status_str(project_status)
    if st == ProjectStatus.ARCHIVED.value:
        return "archived"
    if st == ProjectStatus.COMPLETED.value:
        return "completed"
    info = wf or {}
    if info.get("generated_chapters", 0) > 0 or info.get("partial_chapters", 0) > 0:
        return "generated"
    if st in (
        ProjectStatus.GENERATING.value,
        ProjectStatus.CHECKING.value,
        ProjectStatus.FORMATTING.value,
    ):
        return "generated"
    if info.get("has_outline") or st == ProjectStatus.OUTLINING.value:
        return "outlined"
    if (
        info.get("interpret_completed")
        or info.get("has_parsed_doc")
        or st in (ProjectStatus.INTERPRETING.value, ProjectStatus.ANALYZING.value)
    ):
        return "interpreted"
    return "created"


def archive_project_state(project: Project) -> tuple[str, str]:
    """将项目置为归档态并记住归档前状态（不直接 flush）。"""
    prev = status_str(project.status) or ProjectStatus.CREATED.value
    if prev != ProjectStatus.ARCHIVED.value:
        cfg = dict(project.config or {}) if isinstance(project.config, dict) else {}
        cfg["status_before_archive"] = prev
        project.config = cfg
        project.status = ProjectStatus.ARCHIVED.value
    return prev, ProjectStatus.ARCHIVED.value


def restore_project_state(project: Project, wf: dict[str, Any] | None) -> tuple[str, str]:
    """从归档态恢复项目真实业务阶段（与 projects.py PATCH /status 完全同源）。"""
    prev = status_str(project.status) or ProjectStatus.ARCHIVED.value
    cfg = dict(project.config or {}) if isinstance(project.config, dict) else {}
    had_saved = "status_before_archive" in cfg
    saved_before = str(cfg.pop("status_before_archive", "") or "").strip()

    info = wf or {}
    if info.get("can_enter_export"):
        target = (
            ProjectStatus.COMPLETED.value
            if saved_before == ProjectStatus.COMPLETED.value
            else ProjectStatus.GENERATING.value
        )
    elif info.get("has_outline"):
        target = ProjectStatus.OUTLINING.value
    elif info.get("interpret_completed") or info.get("has_parsed_doc"):
        target = ProjectStatus.INTERPRETING.value
    else:
        target = ProjectStatus.CREATED.value

    if had_saved:
        project.config = cfg
    project.status = target
    return prev, target


def measure_path_stats(path: Path) -> tuple[int, int]:
    """统计文件或目录树的总字节数与文件数（忽略符号链接与权限异常）。"""
    if not path.exists():
        return 0, 0
    if path.is_symlink():
        return 0, 0
    if path.is_file():
        try:
            return int(path.stat().st_size), 1
        except OSError:
            return 0, 0

    total_bytes = 0
    total_files = 0
    stack: list[Path] = [path]
    while stack:
        cur = stack.pop()
        try:
            with os.scandir(cur) as it:
                for entry in it:
                    try:
                        if entry.is_symlink():
                            continue
                        if entry.is_dir(follow_symlinks=False):
                            stack.append(Path(entry.path))
                        elif entry.is_file(follow_symlinks=False):
                            total_bytes += int(entry.stat(follow_symlinks=False).st_size)
                            total_files += 1
                    except OSError:
                        continue
        except OSError:
            continue
    return total_bytes, total_files


def _iter_project_disk_targets(project_id: str) -> list[tuple[Path, Path]]:
    """返回项目对应的全部受控磁盘路径 `(allowed_root, resolved_target)`。"""
    settings = get_settings()
    pid = str(project_id)
    targets: list[tuple[Path, Path]] = []

    projects_root = settings.get_projects_dir().resolve()
    targets.append((projects_root, (projects_root / pid).resolve()))

    exports_root = settings.get_exports_dir().resolve()
    targets.append((exports_root, (exports_root / pid).resolve()))

    checkpoints_root = settings.get_checkpoints_dir().resolve()
    for candidate in (
        checkpoints_root / pid,
        checkpoints_root / f"{pid}.json",
        checkpoints_root / f"{pid}.tmp",
    ):
        targets.append((checkpoints_root, candidate.resolve()))

    return targets


def measure_project_disk_bytes(project_id: str) -> int:
    """统计单个项目在 projects / exports / checkpoints 下的总磁盘占用（字节）。"""
    total = 0
    for root, target in _iter_project_disk_targets(project_id):
        if root not in target.parents or not target.exists():
            continue
        size_bytes, _ = measure_path_stats(target)
        total += size_bytes
    return total


def _allowed_cleanup_roots() -> set[Path]:
    """返回允许执行磁盘删除的受控根目录集合（projects / exports / checkpoints）。"""
    settings = get_settings()
    return {
        settings.get_projects_dir().resolve(),
        settings.get_exports_dir().resolve(),
        settings.get_checkpoints_dir().resolve(),
    }


def _collect_existing_project_disk_targets(project_id: str) -> tuple[list[dict[str, str]], int]:
    """只读收集项目在受控目录下实际存在的磁盘路径与待释放字节估算（严禁触碰磁盘修改）。"""
    entries: list[dict[str, str]] = []
    seen: set[tuple[str, str]] = set()
    total_bytes = 0
    for root, target in _iter_project_disk_targets(project_id):
        if root not in target.parents:
            continue
        if not target.exists() and not target.is_symlink():
            continue
        key = (str(root), str(target))
        if key in seen:
            continue
        seen.add(key)
        size_bytes, _ = measure_path_stats(target)
        total_bytes += size_bytes
        entries.append({"root": str(root), "path": str(target)})
    return entries, total_bytes


def _resolve_validated_cleanup_target(
    entry: Any,
    allowed_roots: set[Path],
) -> tuple[Path, Path, bool]:
    """校验待清理目标是否严格落在受控根目录内，返回 `(root, target, is_symlink)`。"""
    if not isinstance(entry, dict):
        raise ValueError("待清理目标格式非法")
    raw_root = str(entry.get("root") or "").strip()
    raw_path = str(entry.get("path") or "").strip()
    if not raw_root or not raw_path:
        raise ValueError("待清理目标缺少 root 或 path")

    root_path = Path(raw_root).resolve()
    if root_path not in allowed_roots:
        raise ValueError(f"受控根目录不在允许范围: {raw_root}")

    raw_target = Path(raw_path)
    if raw_target.is_symlink():
        # 符号链接只校验链接本身所在位置并仅删除链接文件，绝不跟随指向目录
        normalized_link = raw_target.parent.resolve() / raw_target.name
        if root_path not in normalized_link.parents:
            raise ValueError(f"越界符号链接拒绝清理: {raw_path}")
        return root_path, raw_target, True

    resolved_target = raw_target.resolve()
    if root_path not in resolved_target.parents:
        raise ValueError(f"越界路径拒绝清理: {raw_path}")
    return root_path, resolved_target, False


@dataclass
class _CleanupAttemptResult:
    freed_bytes: int
    remaining_targets: list[dict[str, str]]
    remaining_bytes_estimate: int
    errors: list[str]

    @property
    def succeeded(self) -> bool:
        return not self.remaining_targets and not self.errors


def _execute_targets_cleanup(raw_targets: Any) -> _CleanupAttemptResult:
    """逐路径校验边界并执行磁盘删除（不吞错、失败保留未清理项、已消失路径幂等跳过）。"""
    allowed_roots = _allowed_cleanup_roots()
    entries = raw_targets if isinstance(raw_targets, list) else []

    freed_bytes = 0
    remaining_targets: list[dict[str, str]] = []
    remaining_bytes_estimate = 0
    errors: list[str] = []

    for entry in entries:
        try:
            root_path, target_path, is_symlink = _resolve_validated_cleanup_target(
                entry,
                allowed_roots,
            )
        except ValueError as exc:
            logger.warning("拒绝清理非法或越界磁盘目标: entry=%s err=%s", entry, exc)
            errors.append(str(exc))
            if isinstance(entry, dict):
                remaining_targets.append(
                    {
                        "root": str(entry.get("root") or ""),
                        "path": str(entry.get("path") or ""),
                    }
                )
            continue

        normalized_entry = {"root": str(root_path), "path": str(target_path)}

        if is_symlink:
            try:
                target_path.unlink()
            except FileNotFoundError:
                pass
            except OSError as exc:
                if target_path.is_symlink() or target_path.exists():
                    remaining_targets.append(normalized_entry)
                errors.append(f"{target_path}: {type(exc).__name__}: {exc}")
                logger.warning("符号链接清理失败，保留待重试记录: path=%s err=%s", target_path, exc)
            continue

        if not target_path.exists():
            continue

        before_bytes, _ = measure_path_stats(target_path)
        try:
            if target_path.is_dir():
                shutil.rmtree(target_path)
            else:
                target_path.unlink()
            freed_bytes += before_bytes
        except FileNotFoundError:
            if not target_path.exists() and not target_path.is_symlink():
                freed_bytes += before_bytes
            else:
                after_bytes, _ = measure_path_stats(target_path)
                freed_bytes += max(0, before_bytes - after_bytes)
                remaining_bytes_estimate += after_bytes
                remaining_targets.append(normalized_entry)
                errors.append(f"{target_path}: FileNotFoundError")
        except OSError as exc:
            if target_path.exists() or target_path.is_symlink():
                after_bytes, _ = measure_path_stats(target_path)
                freed_bytes += max(0, before_bytes - after_bytes)
                remaining_bytes_estimate += after_bytes
                remaining_targets.append(normalized_entry)
            else:
                freed_bytes += before_bytes
            errors.append(f"{target_path}: {type(exc).__name__}: {exc}")
            logger.warning("磁盘清理失败，保留待重试记录: path=%s err=%s", target_path, exc)

    return _CleanupAttemptResult(
        freed_bytes=freed_bytes,
        remaining_targets=remaining_targets,
        remaining_bytes_estimate=remaining_bytes_estimate,
        errors=errors,
    )


def _build_pending_cleanups_query(
    *,
    cleanup_ids: list[str] | None = None,
    include_failed: bool = True,
    min_retry_interval_seconds: float = 0.0,
    exclude_ids: set[str] | None = None,
    limit: int = 50,
):
    stmt = select(PendingDiskCleanup.id, PendingDiskCleanup.targets)
    if cleanup_ids is not None:
        if not cleanup_ids:
            return None
        stmt = stmt.where(PendingDiskCleanup.id.in_(cleanup_ids))
    else:
        if not include_failed:
            stmt = stmt.where(PendingDiskCleanup.status == CLEANUP_STATUS_PENDING)
        elif min_retry_interval_seconds > 0:
            cutoff = datetime.now() - timedelta(seconds=float(min_retry_interval_seconds))
            stmt = stmt.where(
                or_(
                    PendingDiskCleanup.status == CLEANUP_STATUS_PENDING,
                    and_(
                        PendingDiskCleanup.status == CLEANUP_STATUS_FAILED,
                        func.coalesce(
                            PendingDiskCleanup.updated_at,
                            PendingDiskCleanup.created_at,
                        )
                        <= cutoff,
                    ),
                )
            )
        else:
            stmt = stmt.where(
                PendingDiskCleanup.status.in_(
                    (CLEANUP_STATUS_PENDING, CLEANUP_STATUS_FAILED)
                )
            )

    if exclude_ids:
        stmt = stmt.where(PendingDiskCleanup.id.notin_(list(exclude_ids)))

    stmt = stmt.order_by(
        PendingDiskCleanup.created_at.asc(),
        PendingDiskCleanup.id.asc(),
    )
    if cleanup_ids is None and limit > 0:
        stmt = stmt.limit(int(limit))
    return stmt


def _build_cleanup_outcome_stmt(record_id: str, result: _CleanupAttemptResult):
    if result.succeeded:
        return sa_delete(PendingDiskCleanup).where(PendingDiskCleanup.id == record_id)
    err_text = "; ".join(result.errors)[:_MAX_CLEANUP_ERROR_LEN]
    return (
        sa_update(PendingDiskCleanup)
        .where(PendingDiskCleanup.id == record_id)
        .values(
            targets=result.remaining_targets,
            freed_bytes_estimate=result.remaining_bytes_estimate,
            status=CLEANUP_STATUS_FAILED,
            attempts=PendingDiskCleanup.attempts + 1,
            last_error=err_text,
            updated_at=datetime.now(),
        )
    )


def _run_cleanup_batch_sync(
    bind: Any,
    *,
    cleanup_ids: list[str] | None = None,
    include_failed: bool = True,
    min_retry_interval_seconds: float = 0.0,
    exclude_ids: set[str] | None = None,
    limit: int = 50,
) -> dict[str, Any]:
    """在已提交的数据库引擎上分阶段执行磁盘清理（短读 -> 无锁删盘 -> 短写提交）。"""
    stmt = _build_pending_cleanups_query(
        cleanup_ids=cleanup_ids,
        include_failed=include_failed,
        min_retry_interval_seconds=min_retry_interval_seconds,
        exclude_ids=exclude_ids,
        limit=limit,
    )
    if stmt is None:
        return {"processed": 0, "succeeded": 0, "failed": 0, "freed_bytes": 0}

    engine = getattr(bind, "engine", bind)
    with engine.connect() as conn:
        rows = conn.execute(stmt).all()
        snapshots = [
            (str(rec_id), list(raw_targets or []) if isinstance(raw_targets, list) else [])
            for rec_id, raw_targets in rows
        ]

    if not snapshots:
        return {"processed": 0, "succeeded": 0, "failed": 0, "freed_bytes": 0}

    outcomes: list[tuple[str, _CleanupAttemptResult]] = []
    succeeded = 0
    failed = 0
    freed_bytes = 0
    for rec_id, targets in snapshots:
        res = _execute_targets_cleanup(targets)
        outcomes.append((rec_id, res))
        freed_bytes += res.freed_bytes
        if res.succeeded:
            succeeded += 1
        else:
            failed += 1

    with engine.begin() as conn:
        for rec_id, res in outcomes:
            conn.execute(_build_cleanup_outcome_stmt(rec_id, res))

    return {
        "processed": len(snapshots),
        "succeeded": succeeded,
        "failed": failed,
        "freed_bytes": freed_bytes,
    }


def _on_session_after_commit(sync_session: Session) -> None:
    """SQLAlchemy 事务真正提交成功后触发磁盘清理；未提交或回滚绝不执行。"""
    cleanup_ids = sync_session.info.pop(_PENDING_CLEANUPS_INFO_KEY, None)
    should_drain_due = bool(sync_session.info.pop(_DRAIN_DUE_ON_COMMIT_KEY, False))
    if not cleanup_ids and not should_drain_due:
        return

    try:
        bind = sync_session.get_bind()
    except Exception as exc:
        logger.warning("事务提交后获取数据库连接失败，待清理记录将由后续重试处理: %s", exc)
        return

    ids_list = [str(cid) for cid in (cleanup_ids or []) if cid]
    if ids_list:
        try:
            _run_cleanup_batch_sync(bind, cleanup_ids=ids_list)
        except Exception:
            logger.exception("事务提交后执行项目磁盘清理失败，待清理记录已保留供重试: ids=%s", ids_list)

    if should_drain_due:
        try:
            _run_cleanup_batch_sync(
                bind,
                include_failed=True,
                min_retry_interval_seconds=FAILED_CLEANUP_RETRY_DELAY_SECONDS,
                exclude_ids=set(ids_list) if ids_list else None,
            )
        except Exception:
            logger.exception("事务提交后顺带重试试探到期失败磁盘清理记录时出错")


def _on_session_after_soft_rollback(
    sync_session: Session,
    previous_transaction: Any,
) -> None:
    """外层事务回滚时清理暂存的待清理 ID；嵌套 savepoint 回滚交由提交后按库校验过滤。"""
    if not getattr(previous_transaction, "nested", False):
        sync_session.info.pop(_PENDING_CLEANUPS_INFO_KEY, None)
        sync_session.info.pop(_DRAIN_DUE_ON_COMMIT_KEY, None)


def _ensure_cleanup_session_hooks() -> None:
    if not event.contains(Session, "after_commit", _on_session_after_commit):
        event.listen(Session, "after_commit", _on_session_after_commit)
    if not event.contains(Session, "after_soft_rollback", _on_session_after_soft_rollback):
        event.listen(Session, "after_soft_rollback", _on_session_after_soft_rollback)


_ensure_cleanup_session_hooks()


async def _run_cleanup_batch_async(
    db: AsyncSession | None,
    *,
    cleanup_ids: list[str] | None = None,
    include_failed: bool = True,
    min_retry_interval_seconds: float = 0.0,
    exclude_ids: set[str] | None = None,
    limit: int = 50,
    count_remaining: bool = False,
) -> dict[str, Any]:
    """异步分阶段执行待清理磁盘任务（短读释放事务 -> 无锁删盘 -> 短写提交状态）。"""
    stmt = _build_pending_cleanups_query(
        cleanup_ids=cleanup_ids,
        include_failed=include_failed,
        min_retry_interval_seconds=min_retry_interval_seconds,
        exclude_ids=exclude_ids,
        limit=limit,
    )
    if stmt is None:
        return {"processed": 0, "succeeded": 0, "failed": 0, "freed_bytes": 0, "remaining": 0}

    use_caller_session = (
        db is not None and not db.dirty and not db.new and not db.deleted
    )

    def _make_detached_session() -> AsyncSession:
        if db is not None:
            bind = getattr(db, "bind", None)
            if bind is not None:
                async_engine = getattr(bind, "engine", bind)
                return AsyncSession(bind=async_engine, expire_on_commit=False)
        from services.database import async_session

        return async_session()()

    # Step 1: 短读待清理快照并立即释放读事务，避免删盘 I/O 期间持有 DB 锁
    remaining_before_empty = 0
    if use_caller_session:
        assert db is not None
        rows = (await db.execute(stmt)).all()
        snapshots = [
            (str(rec_id), list(raw_targets or []) if isinstance(raw_targets, list) else [])
            for rec_id, raw_targets in rows
        ]
        if not snapshots and count_remaining:
            remaining_before_empty = int(
                (await db.execute(select(func.count(PendingDiskCleanup.id)))).scalar() or 0
            )
        await db.rollback()
    else:
        async with _make_detached_session() as read_db:
            rows = (await read_db.execute(stmt)).all()
            snapshots = [
                (str(rec_id), list(raw_targets or []) if isinstance(raw_targets, list) else [])
                for rec_id, raw_targets in rows
            ]
            if not snapshots and count_remaining:
                remaining_before_empty = int(
                    (await read_db.execute(select(func.count(PendingDiskCleanup.id)))).scalar() or 0
                )

    if not snapshots:
        return {
            "processed": 0,
            "succeeded": 0,
            "failed": 0,
            "freed_bytes": 0,
            "remaining": remaining_before_empty,
        }

    # Step 2: 在无 DB 事务状态下执行安全磁盘清理
    outcomes: list[tuple[str, _CleanupAttemptResult]] = []
    succeeded = 0
    failed = 0
    freed_bytes = 0
    for rec_id, targets in snapshots:
        res = _execute_targets_cleanup(targets)
        outcomes.append((rec_id, res))
        freed_bytes += res.freed_bytes
        if res.succeeded:
            succeeded += 1
        else:
            failed += 1

    # Step 3: 短写提交清理结果（成功删除队列记录，失败累加 attempts 与 last_error）
    remaining_after = 0
    if use_caller_session:
        assert db is not None
        for rec_id, res in outcomes:
            await db.execute(_build_cleanup_outcome_stmt(rec_id, res))
        if count_remaining:
            remaining_after = int(
                (await db.execute(select(func.count(PendingDiskCleanup.id)))).scalar() or 0
            )
        await db.commit()
    else:
        async with _make_detached_session() as write_db:
            for rec_id, res in outcomes:
                await write_db.execute(_build_cleanup_outcome_stmt(rec_id, res))
            if count_remaining:
                remaining_after = int(
                    (await write_db.execute(select(func.count(PendingDiskCleanup.id)))).scalar() or 0
                )
            await write_db.commit()

    return {
        "processed": len(snapshots),
        "succeeded": succeeded,
        "failed": failed,
        "freed_bytes": freed_bytes,
        "remaining": remaining_after,
    }


async def drain_pending_disk_cleanups(
    db: AsyncSession | None = None,
    *,
    include_failed: bool = True,
    min_retry_interval_seconds: float = 0.0,
    exclude_ids: set[str] | None = None,
    limit: int = 50,
) -> dict[str, Any]:
    """公开的重试/排空入口：清理所有待处理及（可选）到期失败的磁盘清理记录。

    - 显式调用默认 `min_retry_interval_seconds=0.0`，立即重试所有 `pending` 与 `failed` 项；
    - 清理成功时移除对应 `PendingDiskCleanup` 记录，失败时保留未清理目标并记录失败次数与原因；
    - 对已不存在的目标重复执行完全幂等安全。
    """
    return await _run_cleanup_batch_async(
        db,
        cleanup_ids=None,
        include_failed=include_failed,
        min_retry_interval_seconds=min_retry_interval_seconds,
        exclude_ids=exclude_ids,
        limit=limit,
        count_remaining=True,
    )


async def execute_pending_disk_cleanup(
    db: AsyncSession | None,
    cleanup_id: str | None,
    *,
    drain_due_failed: bool = True,
    due_retry_delay_seconds: float | None = None,
) -> dict[str, Any]:
    """在删除项目事务已提交后执行本次磁盘清理，并可选顺带重试试探到期失败项。"""
    cid = str(cleanup_id) if cleanup_id else None
    primary = {"processed": 0, "succeeded": 0, "failed": 0, "freed_bytes": 0}
    status = "completed"

    if cid:
        try:
            primary = await _run_cleanup_batch_async(db, cleanup_ids=[cid])
            status = "failed" if primary["failed"] > 0 else "completed"
        except Exception:
            logger.exception("提交后执行项目磁盘清理异常，记录已保留供后续重试: cleanup_id=%s", cid)
            status = "pending"

    drained_due = {"processed": 0, "succeeded": 0, "failed": 0, "freed_bytes": 0}
    if drain_due_failed:
        delay = (
            FAILED_CLEANUP_RETRY_DELAY_SECONDS
            if due_retry_delay_seconds is None
            else float(due_retry_delay_seconds)
        )
        try:
            drained_due = await _run_cleanup_batch_async(
                db,
                include_failed=True,
                min_retry_interval_seconds=delay,
                exclude_ids={cid} if cid else None,
            )
        except Exception:
            logger.exception("顺带重试试探到期失败磁盘清理记录时异常")

    return {
        "cleanup_id": cid,
        "status": status,
        "freed_bytes": int(primary["freed_bytes"]),
        "processed": int(primary["processed"]),
        "succeeded": int(primary["succeeded"]),
        "failed": int(primary["failed"]),
        "drained_due": drained_due,
    }


async def delete_project_cascade(
    db: AsyncSession,
    project: Project,
    *,
    auto_cleanup_on_commit: bool = True,
) -> dict[str, Any]:
    """安全级联删除项目：事务内仅写库与登记待清理磁盘队列，绝不在提交前删盘。

    - 若调用方在 `commit` 前发生异常或 `rollback()`，项目、子表与 `PendingDiskCleanup` 全部回滚，
      磁盘附件与导出文件 100% 完好；
    - 当 `auto_cleanup_on_commit=True`（默认）时，借助 SQLAlchemy `after_commit` 钩子在事务真正提交成功后自动清理磁盘
      （同时兼容显式 `await db.commit()` 与 `get_db` 自动提交）；
    - 当路由在 `await db.commit()` 后显式调用 `execute_pending_disk_cleanup` 时，可传 `auto_cleanup_on_commit=False`
      避免重复执行。
    """
    pid = str(project.id)

    # 1. 删库前先真正取消该项目下所有活跃后台任务，并清理路由级任务映射缓存，防孤儿协程继续写库
    from core.task_manager import TaskManager

    TaskManager.instance().cancel_project_tasks(pid)
    try:
        from services.routers import interpret as interpret_router

        interpret_router.clear_project_task_cache(pid)
    except Exception:
        pass
    try:
        from services.routers import generate as generate_router

        generate_router.clear_project_task_cache(pid)
    except Exception:
        pass

    # 2. 采集删除前统计快照（供审计日志留存）及只读统计受控磁盘待清理目标
    chapters_count = int(
        (
            await db.execute(
                select(func.count(Chapter.id)).where(Chapter.project_id == project.id)
            )
        ).scalar()
        or 0
    )
    documents_count = int(
        (
            await db.execute(
                select(func.count(Document.id)).where(Document.project_id == project.id)
            )
        ).scalar()
        or 0
    )
    target_entries, freed_bytes_estimate = _collect_existing_project_disk_targets(pid)

    # 3. 显式按依赖顺序删除子记录（FK 无 ondelete、relationship 无 cascade，
    # 依赖 DB 级联会触发 IntegrityError）；tender_doc_id 先置空并 flush 避免引用悬挂
    if project.tender_doc_id is not None:
        project.tender_doc_id = None
        await db.flush()
    await db.execute(sa_delete(CheckReport).where(CheckReport.project_id == project.id))
    await db.execute(sa_delete(Chapter).where(Chapter.project_id == project.id))
    await db.execute(sa_delete(Outline).where(Outline.project_id == project.id))
    await db.execute(sa_delete(Analysis).where(Analysis.project_id == project.id))
    await db.execute(sa_delete(Document).where(Document.project_id == project.id))
    await db.delete(project)

    # 4. 事务内登记持久化待清理磁盘记录（绝不在事务提交前执行任何磁盘删除）
    cleanup_record: PendingDiskCleanup | None = None
    if target_entries:
        cleanup_record = PendingDiskCleanup(
            project_id=pid,
            targets=target_entries,
            freed_bytes_estimate=freed_bytes_estimate,
            status=CLEANUP_STATUS_PENDING,
            attempts=0,
            last_error="",
        )
        db.add(cleanup_record)

    await db.flush()

    if auto_cleanup_on_commit:
        _ensure_cleanup_session_hooks()
        if cleanup_record is not None:
            pending_ids = db.sync_session.info.setdefault(_PENDING_CLEANUPS_INFO_KEY, [])
            pending_ids.append(str(cleanup_record.id))
        db.sync_session.info[_DRAIN_DUE_ON_COMMIT_KEY] = True

    return {
        "project_id": pid,
        "freed_bytes": freed_bytes_estimate,
        "freed_bytes_estimate": freed_bytes_estimate,
        "cleanup_id": str(cleanup_record.id) if cleanup_record is not None else None,
        "pending_targets_count": len(target_entries),
        "chapters_count": chapters_count,
        "documents_count": documents_count,
    }


_DEADLINE_DATE_RE = re.compile(
    r"(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})(?:\s*日)?"
)


def parse_deadline_date(text: str | None) -> date | None:
    """从自由文本截标时间中解析公历日期（兼容 YYYY-MM-DD / YYYY/MM/DD / YYYY.MM.DD / YYYY年M月D日）。"""
    raw = str(text or "").strip()
    if not raw:
        return None
    m = _DEADLINE_DATE_RE.search(raw)
    if not m:
        return None
    try:
        year, month, day = int(m.group(1)), int(m.group(2)), int(m.group(3))
        if not (1900 <= year <= 2100):
            return None
        return date(year, month, day)
    except ValueError:
        return None


def summarize_tender(
    analysis: Any,
    *,
    today: date | None = None,
    include_overview: bool = False,
) -> dict[str, Any] | None:
    """复用 extract_analysis_context 提取招标关键信息摘要与截标倒计时。"""
    if analysis is None:
        return None

    from services.check.skills._passage_matcher import extract_analysis_context

    ctx = extract_analysis_context(analysis)
    pi = ctx.get("project_info") or {}

    procurement_unit = str(pi.get("procurement_unit") or "").strip()
    project_code = str(pi.get("project_code") or "").strip()
    procurement_method = str(pi.get("procurement_method") or "").strip()
    budget_display = str(ctx.get("budget_display") or "").strip()
    max_price_yuan = ctx.get("max_price_yuan")
    bid_deadline = str(ctx.get("bid_deadline") or "").strip()
    project_overview = str(pi.get("project_overview") or "").strip()

    if not any(
        (
            procurement_unit,
            project_code,
            procurement_method,
            budget_display,
            max_price_yuan is not None,
            bid_deadline,
            project_overview,
        )
    ):
        return None

    dl_date = parse_deadline_date(bid_deadline)
    ref_day = today or date.today()
    days_left = (dl_date - ref_day).days if dl_date is not None else None

    summary: dict[str, Any] = {
        "procurement_unit": procurement_unit,
        "project_code": project_code,
        "budget_display": budget_display,
        "max_price_yuan": max_price_yuan,
        "bid_deadline": bid_deadline,
        "bid_deadline_date": dl_date.isoformat() if dl_date is not None else None,
        "days_left": days_left,
    }
    if include_overview:
        summary["procurement_method"] = procurement_method
        summary["project_overview"] = project_overview[:300]
    return summary


_CLONE_STRIPPED_OUTLINE_NODE_KEYS: frozenset[str] = frozenset({
    "score_mapping",
    "req_mapping",
    "chapter_id",
    "coverage",
})
_CLONE_STRIPPED_OUTLINE_TREE_KEYS: frozenset[str] = frozenset({
    "score_mapping",
    "coverage",
    "tender_version",
})


def sync_project_name_in_config(
    project: Project,
    old_name: str,
    new_name: str,
) -> bool:
    """重命名项目时同步协调未自定义独立名称的封面 project_name 与默认水印文案。"""
    if not isinstance(project.config, dict):
        return False

    old_clean = (old_name or "").strip()
    new_clean = (new_name or "").strip()
    if not old_clean or not new_clean or old_clean == new_clean:
        return False

    cfg = copy.deepcopy(project.config)
    changed = False

    for cover_key in ("bid_cover", "cover"):
        cover_obj = cfg.get(cover_key)
        if isinstance(cover_obj, dict):
            raw_cover_name = str(cover_obj.get("project_name") or "").strip()
            if raw_cover_name and raw_cover_name == old_clean:
                cover_obj["project_name"] = new_clean
                changed = True

    wm_obj = cfg.get("export_watermark")
    if isinstance(wm_obj, dict):
        from services.format.watermark import default_watermark_text

        raw_wm_text = str(wm_obj.get("text") or "").strip()
        if raw_wm_text and raw_wm_text == default_watermark_text(old_clean):
            wm_obj["text"] = default_watermark_text(new_clean)
            changed = True

    if changed:
        project.config = cfg
    return changed


def _collect_outline_node_ids(nodes: Any, out: set[str]) -> None:
    if not isinstance(nodes, list):
        return
    for item in nodes:
        if not isinstance(item, dict):
            continue
        raw_id = str(item.get("id") or "").strip()
        if raw_id:
            out.add(raw_id)
        _collect_outline_node_ids(item.get("children"), out)


def _new_clone_node_id(used_ids: set[str]) -> str:
    while True:
        cand = f"node_{uuid.uuid4().hex[:12]}"
        if cand not in used_ids:
            used_ids.add(cand)
            return cand


def _clone_outline_nodes_fresh(
    nodes: list[Any],
    used_ids: set[str],
) -> tuple[list[dict[str, Any]], list[str]]:
    """深拷贝大纲节点树并为所有层级生成全新唯一 node_id，剥离旧招标评分与条款绑定以防串标。"""
    cloned_list: list[dict[str, Any]] = []
    orig_top_ids: list[str] = []

    def _clone_one(raw: dict[str, Any]) -> dict[str, Any]:
        node_copy: dict[str, Any] = {}
        for k, v in raw.items():
            if k in _CLONE_STRIPPED_OUTLINE_NODE_KEYS:
                continue
            if k == "children":
                continue
            node_copy[k] = copy.deepcopy(v)
        node_copy["id"] = _new_clone_node_id(used_ids)
        raw_children = raw.get("children")
        if isinstance(raw_children, list):
            node_copy["children"] = [
                _clone_one(child)
                for child in raw_children
                if isinstance(child, dict)
            ]
        return node_copy

    for item in nodes:
        if not isinstance(item, dict):
            continue
        orig_top_ids.append(str(item.get("id") or "").strip())
        cloned_list.append(_clone_one(item))

    return cloned_list, orig_top_ids


def _build_cloned_project_base_config(
    source_project: Project,
    new_name: str,
    *,
    include_outline: bool,
    include_chapter_content: bool,
) -> dict[str, Any]:
    """仅提取可安全复用的项目配置（企业档案、排版模板、封面与水印），严禁复制旧招标/解读/审查痕迹。"""
    src_cfg = source_project.config if isinstance(source_project.config, dict) else {}
    src_name = (source_project.name or "").strip()
    new_cfg: dict[str, Any] = {}

    profile_id = str(src_cfg.get("company_profile_id") or "").strip()
    if profile_id:
        new_cfg["company_profile_id"] = profile_id

    export_template = str(src_cfg.get("export_template") or "").strip()
    if export_template:
        new_cfg["export_template"] = export_template

    for cover_key in ("bid_cover", "cover"):
        raw_cover = src_cfg.get(cover_key)
        if isinstance(raw_cover, dict):
            cloned_cover = copy.deepcopy(raw_cover)
            raw_cover_name = str(cloned_cover.get("project_name") or "").strip()
            if raw_cover_name and src_name and raw_cover_name == src_name:
                cloned_cover["project_name"] = new_name
            new_cfg[cover_key] = cloned_cover

    raw_wm = src_cfg.get("export_watermark")
    if isinstance(raw_wm, dict):
        from services.format.watermark import default_watermark_text

        cloned_wm = copy.deepcopy(raw_wm)
        raw_wm_text = str(cloned_wm.get("text") or "").strip()
        if raw_wm_text and src_name and raw_wm_text == default_watermark_text(src_name):
            cloned_wm["text"] = default_watermark_text(new_name)
        new_cfg["export_watermark"] = cloned_wm

    new_cfg["cloned_from"] = {
        "project_id": str(source_project.id),
        "project_name": src_name,
        "cloned_at": datetime.now().isoformat(timespec="seconds"),
        "include_outline": bool(include_outline),
        "include_chapter_content": bool(include_chapter_content),
    }
    return new_cfg


async def clone_project_records(
    db: AsyncSession,
    source_project: Project,
    *,
    owner_user_id: str,
    new_name: str,
    include_outline: bool = True,
    include_chapter_content: bool = False,
) -> dict[str, Any]:
    """克隆历史项目为全新独立项目（只 flush 不 commit）。

    - 复用企业档案绑定、排版模板、封面与水印配置；
    - 可选克隆大纲结构与空白 pending 章节骨架，或连同章节正文与 chapter_supplements 一并克隆；
    - 所有大纲节点均生成全新 node_id 并重新绑定至新 chapter_id；
    - 严禁复制旧项目的招标附件 Document、Analysis、CheckReport 及旧评分矩阵映射以防串标。
    """
    from services.company_vault import COMPLETED_CHAPTER_STATUSES

    effective_include_outline = bool(include_outline)
    effective_include_content = effective_include_outline and bool(include_chapter_content)

    new_cfg = _build_cloned_project_base_config(
        source_project,
        new_name,
        include_outline=effective_include_outline,
        include_chapter_content=effective_include_content,
    )

    new_project = Project(
        name=new_name,
        status=ProjectStatus.CREATED.value,
        user_id=owner_user_id,
        tender_doc_id=None,
        config=new_cfg,
    )
    db.add(new_project)
    await db.flush()

    new_outline: Outline | None = None
    cloned_chapters: list[Chapter] = []
    old_to_new_chapter_id: dict[str, str] = {}
    cloned_content_count = 0
    completed_chapters_count = 0
    cloned_sups: dict[str, str] = {}

    if effective_include_outline:
        source_outline = (
            await db.execute(
                select(Outline).where(Outline.project_id == source_project.id)
            )
        ).scalar_one_or_none()
        source_chapters = list(
            (
                await db.execute(
                    select(Chapter)
                    .where(Chapter.project_id == source_project.id)
                    .order_by(Chapter.sort_order.asc(), Chapter.created_at.asc())
                )
            )
            .scalars()
            .all()
        )

        # 提取旧 Outline.score_mapping['chapters'] 中的 chapter_id -> node_id 映射
        old_ch_node_id: dict[str, str] = {}
        used_node_ids: set[str] = set()
        if source_outline is not None and isinstance(source_outline.score_mapping, dict):
            old_ch_map = source_outline.score_mapping.get("chapters")
            if isinstance(old_ch_map, dict):
                for cid, meta in old_ch_map.items():
                    if isinstance(meta, dict):
                        nid = str(meta.get("node_id") or "").strip()
                        if nid:
                            old_ch_node_id[str(cid)] = nid
                            used_node_ids.add(nid)

        raw_tree = source_outline.tree if source_outline is not None else None
        raw_top_nodes: list[Any] = []
        if isinstance(raw_tree, dict) and isinstance(raw_tree.get("chapters"), list):
            raw_top_nodes = raw_tree["chapters"]
        elif isinstance(raw_tree, list):
            raw_top_nodes = raw_tree

        _collect_outline_node_ids(raw_top_nodes, used_node_ids)

        cloned_top_nodes: list[dict[str, Any]] = []
        matched_source_chapters: list[Chapter | None] = []

        if raw_top_nodes:
            cloned_top_nodes, orig_top_ids = _clone_outline_nodes_fresh(
                raw_top_nodes,
                used_node_ids,
            )
            by_node_id: dict[str, list[Chapter]] = defaultdict(list)
            unmapped_by_title: dict[str, list[Chapter]] = defaultdict(list)
            all_by_title: dict[str, list[Chapter]] = defaultdict(list)
            for ch in source_chapters:
                title_key = (ch.title or "").strip()
                all_by_title[title_key].append(ch)
                old_nid = old_ch_node_id.get(str(ch.id), "")
                if old_nid:
                    by_node_id[old_nid].append(ch)
                else:
                    unmapped_by_title[title_key].append(ch)

            used_src_ids: set[str] = set()
            matched_source_chapters = [None] * len(cloned_top_nodes)

            # 第一遍：优先按旧 node_id 精确绑定原章节
            for i, old_nid in enumerate(orig_top_ids):
                if not old_nid:
                    continue
                queue = by_node_id.get(old_nid)
                while queue:
                    cand = queue.pop(0)
                    if str(cand.id) not in used_src_ids:
                        matched_source_chapters[i] = cand
                        used_src_ids.add(str(cand.id))
                        break

            # 第二遍：对旧库无 node_id 映射的章节按标题队列回退匹配
            for i, node in enumerate(cloned_top_nodes):
                if matched_source_chapters[i] is not None:
                    continue
                title_key = str(node.get("title") or "").strip()
                for bucket in (unmapped_by_title, all_by_title):
                    queue = bucket.get(title_key)
                    if not queue:
                        continue
                    while queue:
                        cand = queue.pop(0)
                        if str(cand.id) not in used_src_ids:
                            matched_source_chapters[i] = cand
                            used_src_ids.add(str(cand.id))
                            break
                    if matched_source_chapters[i] is not None:
                        break

            # 第三遍：数量完全一致时按排序兜底
            if len(cloned_top_nodes) == len(source_chapters):
                for i in range(len(cloned_top_nodes)):
                    if matched_source_chapters[i] is None:
                        cand = source_chapters[i]
                        if str(cand.id) not in used_src_ids:
                            matched_source_chapters[i] = cand
                            used_src_ids.add(str(cand.id))
        elif source_chapters:
            # 兼容仅有 Chapter 记录、无 Outline.tree 的历史项目
            for idx, src_ch in enumerate(source_chapters):
                cloned_top_nodes.append(
                    {
                        "id": _new_clone_node_id(used_node_ids),
                        "title": (src_ch.title or f"章节 {idx + 1}").strip(),
                        "level": 1,
                        "children": [],
                    }
                )
                matched_source_chapters.append(src_ch)

        if cloned_top_nodes or source_outline is not None:
            cloned_tree: dict[str, Any] = {}
            if isinstance(raw_tree, dict):
                for k, v in raw_tree.items():
                    if k in _CLONE_STRIPPED_OUTLINE_TREE_KEYS or k == "chapters":
                        continue
                    cloned_tree[k] = copy.deepcopy(v)
            cloned_tree["chapters"] = cloned_top_nodes

            new_outline = Outline(
                project_id=new_project.id,
                mode=(source_outline.mode if source_outline and source_outline.mode else "aligned"),
                tree=cloned_tree,
                score_mapping={},
                reviewed=False,
            )
            db.add(new_outline)
            await db.flush()

            node_chapter_pairs: list[tuple[Chapter, dict[str, Any], Chapter | None]] = []
            for idx, node in enumerate(cloned_top_nodes):
                src_ch = matched_source_chapters[idx] if idx < len(matched_source_chapters) else None
                title = str(
                    node.get("title")
                    or (src_ch.title if src_ch is not None else "")
                    or f"章节 {idx + 1}"
                ).strip()
                mode = (src_ch.mode if src_ch is not None and src_ch.mode else "A")

                ch_content: str | None = None
                ch_word_count = 0
                ch_status = "pending"

                if effective_include_content and src_ch is not None:
                    raw_body = str(src_ch.content or "")
                    if raw_body.strip():
                        ch_content = raw_body
                        ch_word_count = (
                            int(src_ch.word_count)
                            if src_ch.word_count and int(src_ch.word_count) > 0
                            else len(raw_body.strip())
                        )
                        src_st = str(src_ch.status or "").strip().lower()
                        if src_st in COMPLETED_CHAPTER_STATUSES:
                            ch_status = src_st
                            completed_chapters_count += 1
                        elif src_st == "generating":
                            # 原项目运行中状态不可直接沿用到副本，降级为 partial 草稿
                            ch_status = "partial"
                        elif src_st:
                            ch_status = src_st
                        else:
                            ch_status = "pending"
                        cloned_content_count += 1

                new_ch = Chapter(
                    project_id=new_project.id,
                    outline_id=new_outline.id,
                    title=title,
                    content=ch_content,
                    mode=mode,
                    status=ch_status,
                    word_count=ch_word_count,
                    sort_order=idx,
                )
                db.add(new_ch)
                cloned_chapters.append(new_ch)
                node_chapter_pairs.append((new_ch, node, src_ch))

            await db.flush()

            new_chapter_meta_map: dict[str, dict[str, Any]] = {}
            for new_ch, node, src_ch in node_chapter_pairs:
                new_cid = str(new_ch.id)
                if src_ch is not None:
                    old_to_new_chapter_id[str(src_ch.id)] = new_cid
                meta: dict[str, Any] = {
                    "node_id": str(node["id"]),
                    "title": new_ch.title,
                }
                if node.get("chapter_type"):
                    meta["chapter_type"] = str(node["chapter_type"])
                if node.get("target_words") is not None:
                    meta["target_words"] = node["target_words"]
                new_chapter_meta_map[new_cid] = meta

            new_outline.score_mapping = {"chapters": new_chapter_meta_map}

            if effective_include_content:
                src_cfg = source_project.config if isinstance(source_project.config, dict) else {}
                raw_sups = src_cfg.get("chapter_supplements")
                if isinstance(raw_sups, dict):
                    for old_cid, raw_text in raw_sups.items():
                        new_cid = old_to_new_chapter_id.get(str(old_cid))
                        if new_cid and raw_text is not None and str(raw_text).strip():
                            cloned_sups[new_cid] = str(raw_text)
                    if cloned_sups:
                        updated_cfg = dict(new_project.config or {})
                        updated_cfg["chapter_supplements"] = cloned_sups
                        new_project.config = updated_cfg

            if completed_chapters_count > 0:
                new_project.status = ProjectStatus.GENERATING.value
            elif cloned_top_nodes or cloned_chapters:
                new_project.status = ProjectStatus.OUTLINING.value

            await db.flush()

    return {
        "project": new_project,
        "outline": new_outline,
        "chapters": cloned_chapters,
        "chapter_id_map": old_to_new_chapter_id,
        "cloned_chapters_count": len(cloned_chapters),
        "cloned_content_chapters_count": cloned_content_count,
        "cloned_supplements_count": len(cloned_sups),
    }

