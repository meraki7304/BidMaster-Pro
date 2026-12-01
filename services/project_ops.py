"""项目共享操作模块：进度聚合、状态归档/恢复、磁盘统计与级联安全删除。

供业务路由 `services/routers/projects.py` 与管理中心路由 `services/routers/admin/*` 复用，
确保两处状态迁移、流程口径和删除清理完全一致。
"""
from __future__ import annotations

import os
import re
import shutil
from datetime import date, datetime
from pathlib import Path
from typing import Any

from sqlalchemy import case, delete as sa_delete, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from core.settings import get_settings
from services.models import (
    Analysis,
    Chapter,
    CheckReport,
    Document,
    DocumentType,
    Outline,
    Project,
    ProjectStatus,
)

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


async def build_projects_workflow(
    db: AsyncSession,
    project_ids: list[str],
) -> dict[str, dict[str, Any]]:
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

    result: dict[str, dict[str, Any]] = {}
    for pid in project_ids:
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


_ACTIVITY_CHUNK_SIZE = 500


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


async def delete_project_cascade(db: AsyncSession, project: Project) -> dict[str, Any]:
    """安全级联删除项目：取消活跃任务 -> 清路由缓存 -> 按依赖删表 -> 清理磁盘并统计释放空间。"""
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

    # 2. 采集删除前统计快照（供审计日志留存）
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

    # 3. 显式按依赖顺序删除子记录（FK 无 ondelete、relationship 无 cascade，
    # 依赖 DB 级联会触发 IntegrityError）；tender_doc_id 先置空避免引用悬挂
    project.tender_doc_id = None
    await db.execute(sa_delete(CheckReport).where(CheckReport.project_id == project.id))
    await db.execute(sa_delete(Chapter).where(Chapter.project_id == project.id))
    await db.execute(sa_delete(Outline).where(Outline.project_id == project.id))
    await db.execute(sa_delete(Analysis).where(Analysis.project_id == project.id))
    await db.execute(sa_delete(Document).where(Document.project_id == project.id))
    await db.delete(project)
    await db.flush()

    # 4. 清理受控磁盘目录并累计释放字节数
    freed_bytes = 0
    for root, target in _iter_project_disk_targets(pid):
        if root not in target.parents or not target.exists():
            continue
        size_bytes, _ = measure_path_stats(target)
        freed_bytes += size_bytes
        if target.is_dir():
            shutil.rmtree(target, ignore_errors=True)
        elif target.is_file():
            target.unlink(missing_ok=True)

    return {
        "project_id": pid,
        "freed_bytes": freed_bytes,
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

