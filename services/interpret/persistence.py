from __future__ import annotations

import hashlib
import logging
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any, Sequence

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from services.models import Analysis, Document, DocumentType, Outline, Project

logger = logging.getLogger(__name__)

TENDER_VERSION_KEY = "_tender_version"
TENDER_VERSION_CONFIG_KEY = "tender_version"
TENDER_VERSION_SEQ_CONFIG_KEY = "tender_version_seq"
TENDER_DOCS_FP_CONFIG_KEY = "tender_docs_fingerprint"
TENDER_UPDATED_AT_CONFIG_KEY = "tender_updated_at"
ANALYSIS_HISTORY_CONFIG_KEY = "analysis_history"
TENDER_QA_HISTORY_CONFIG_KEY = "tender_qa_history"
TENDER_QA_ARCHIVE_CONFIG_KEY = "tender_qa_history_archive"
MAX_ANALYSIS_HISTORY = 20
MAX_TENDER_QA_HISTORY = 50
MAX_TENDER_QA_ARCHIVE = 50

_REASON_LABELS: dict[str, str] = {
    "deleted": "删除招标附件",
    "replaced": "替换同名招标附件",
    "uploaded": "新增招标附件",
    "stale_task_result": "过期后台任务结果",
    "refine_backup": "按建议定向补充/重解前自动备份",
    "restore_backup": "恢复历史快照前自动备份",
}

_KEY_POINT_CATEGORIES: tuple[str, ...] = (
    "mandatory_technical",
    "qualification_redlines",
    "scoring_points",
    "commercial_contract",
    "submission_format",
    "risk_clarification",
)


class StaleTenderVersionError(RuntimeError):
    """写库前校验发现招标附件集合已变更或附件已删换，拒绝覆写当前 Analysis。"""

    def __init__(
        self,
        expected_version: str | None,
        current_version: str,
        *,
        has_documents: bool = True,
        missing_doc_ids: Sequence[str] = (),
        message: str | None = None,
    ) -> None:
        self.expected_version = expected_version
        self.current_version = current_version
        self.has_documents = has_documents
        self.missing_doc_ids = [str(x) for x in missing_doc_ids]
        default_msg = (
            "招标附件已删除，当前结果已过期并丢弃"
            if not has_documents
            else f"招标附件版本已变更（期望 {expected_version}，当前 {current_version}），旧任务结果已过期并丢弃"
        )
        super().__init__(message or default_msg)


class HistorySnapshotNotFoundError(LookupError):
    """未找到指定的历史解读快照。"""


class HistoryVersionMismatchError(RuntimeError):
    """历史解读快照所属 tender_version 与当前附件版本不一致，严禁恢复为当前解读结果。"""

    def __init__(
        self,
        entry_version: str | None,
        current_version: str,
        *,
        has_documents: bool = True,
        message: str | None = None,
    ) -> None:
        self.entry_version = entry_version
        self.current_version = current_version
        self.has_documents = has_documents
        default_msg = (
            "当前项目已无招标附件，历史快照仅支持只读查阅，不可恢复为当前结果"
            if not has_documents
            else (
                f"该历史快照属于旧招标附件版本（{entry_version or 'unknown'}），"
                f"与当前附件版本（{current_version}）不一致，仅支持只读查阅，禁止恢复为当前解读结果"
            )
        )
        super().__init__(message or default_msg)


def _is_empty_value(value: Any) -> bool:
    return value is None or value == "" or value == [] or value == {}


def _safe_non_negative_int(value: Any, default: int = 0) -> int:
    try:
        num = int(value)
        return num if num >= 0 else default
    except (TypeError, ValueError):
        return default


def _strip_internal_dict_keys(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        return {}
    return {k: v for k, v in raw.items() if not str(k).startswith("_")}


def compute_bytes_sha256(content: bytes) -> str:
    return hashlib.sha256(content).hexdigest()


def get_document_content_hash(doc: Document) -> str:
    """获取招标文档内容哈希：优先读 doc_metadata['content_sha256']，否则读取磁盘文件内容。"""
    meta = getattr(doc, "doc_metadata", None)
    if isinstance(meta, dict):
        recorded = meta.get("content_sha256")
        if isinstance(recorded, str) and recorded.strip():
            return recorded.strip()

    file_path = getattr(doc, "file_path", None)
    if isinstance(file_path, str) and file_path.strip():
        try:
            fp = Path(file_path)
            if fp.is_file():
                return hashlib.sha256(fp.read_bytes()).hexdigest()
        except Exception:
            pass

    fallback_seed = (
        f"missing:{getattr(doc, 'id', '')}|"
        f"{getattr(doc, 'original_name', '') or ''}|"
        f"{getattr(doc, 'file_size', 0) or 0}"
    )
    return hashlib.sha256(fallback_seed.encode("utf-8")).hexdigest()


def compute_tender_docs_fingerprint(tender_docs: Sequence[Document]) -> str:
    """基于当前全部 type='tender' 文档的 ID、文件名与内容哈希计算集合指纹。"""
    if not tender_docs:
        return "empty"
    entries: list[tuple[str, str, str]] = []
    for doc in tender_docs:
        doc_id = str(getattr(doc, "id", "") or "")
        name = str(getattr(doc, "original_name", "") or "")
        digest = get_document_content_hash(doc)
        entries.append((doc_id, name, digest))
    entries.sort(key=lambda item: (item[0], item[1]))
    canonical = "\n".join(f"{did}|{name}|{digest}" for did, name, digest in entries)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()[:16]


def resolve_current_tender_version(
    project: Project | None,
    tender_docs: Sequence[Document],
) -> str:
    """结合单调递增序号与当前全部 tender 文档 ID + 内容哈希计算 tender_version。"""
    cfg = project.config if (project is not None and isinstance(project.config, dict)) else {}
    seq = _safe_non_negative_int(cfg.get(TENDER_VERSION_SEQ_CONFIG_KEY), 0)
    fp = compute_tender_docs_fingerprint(tender_docs)
    return f"v{seq}:{fp}"


def get_analysis_tender_version(analysis: Analysis | None) -> str | None:
    """读取 Analysis 记录上绑定的 _tender_version。"""
    if analysis is None:
        return None
    dims = getattr(analysis, "dimensions", None)
    if isinstance(dims, dict):
        ver = dims.get(TENDER_VERSION_KEY)
        if isinstance(ver, str) and ver.strip():
            return ver.strip()
    matrix = getattr(analysis, "scoring_matrix", None)
    if isinstance(matrix, dict):
        ver = matrix.get(TENDER_VERSION_KEY)
        if isinstance(ver, str) and ver.strip():
            return ver.strip()
    return None


def has_valid_clean_dimensions(raw_dims: Any) -> bool:
    """判断 15 维度字典是否包含至少 1 个有效非 error 维度（忽略所有 '_' 开头内部元数据键）。"""
    if not isinstance(raw_dims, dict):
        return False
    for k, v in raw_dims.items():
        if str(k).startswith("_"):
            continue
        if not isinstance(v, dict) or "error" in v:
            continue
        if any(not str(fk).startswith("_") and not _is_empty_value(fv) for fk, fv in v.items()):
            return True
    return False


def has_valid_key_points(key_points: Any) -> bool:
    """判断 6 大类重点提炼字典是否包含至少 1 条有效条目（六空数组一律视为无效）。"""
    if not isinstance(key_points, dict):
        return False
    total = 0
    for cat in _KEY_POINT_CATEGORIES:
        items = key_points.get(cat)
        if isinstance(items, list):
            total += len(items)
    return total > 0


def has_valid_interpret_analysis(raw_dims: Any) -> bool:
    """统一判定 Analysis.dimensions 是否构成有效招标解读（忽略所有 '_' 开头内部元数据键，如 _mandatory_extract/_document_structure/_format_spec/_risk_alerts 等）。"""
    if not isinstance(raw_dims, dict):
        return False
    return has_valid_clean_dimensions(raw_dims) or has_valid_key_points(raw_dims.get("_key_points"))


def _has_scoring_rows(matrix: Any) -> bool:
    return isinstance(matrix, dict) and isinstance(matrix.get("rows"), list) and len(matrix["rows"]) > 0


def _has_risk_entries(risk_flags: Any) -> bool:
    return isinstance(risk_flags, dict) and isinstance(risk_flags.get("risks"), list) and len(risk_flags["risks"]) > 0


def has_any_analysis_content(analysis: Analysis | None) -> bool:
    """判断 Analysis 记录是否包含任意非空分析内容（排除仅含 _tender_version 元键的空壳）。"""
    if analysis is None:
        return False

    raw_dims = getattr(analysis, "dimensions", None)
    if isinstance(raw_dims, dict):
        for k, v in raw_dims.items():
            if str(k) == TENDER_VERSION_KEY:
                continue
            if not _is_empty_value(v):
                return True

    raw_matrix = _strip_internal_dict_keys(getattr(analysis, "scoring_matrix", None))
    if raw_matrix and any(not _is_empty_value(v) for v in raw_matrix.values()):
        return True

    raw_risk = _strip_internal_dict_keys(getattr(analysis, "risk_flags", None))
    if raw_risk and any(not _is_empty_value(v) for v in raw_risk.values()):
        return True

    raw_sections = getattr(analysis, "sections", None)
    if isinstance(raw_sections, list) and len(raw_sections) > 0:
        return True

    return False


def is_analysis_current_for_version(
    analysis: Analysis | None,
    current_tender_version: str,
    *,
    has_documents: bool,
) -> bool:
    """核验 Analysis 绑定的 _tender_version 与当前 tender_version 一致且项目仍有招标附件。"""
    if not has_documents or analysis is None:
        return False
    if not current_tender_version:
        return False
    recorded = get_analysis_tender_version(analysis)
    return bool(recorded and recorded == current_tender_version)


def get_analysis_history(project: Project | None) -> list[dict[str, Any]]:
    """读取归档在 project.config['analysis_history'] 中的历史快照列表（按归档时间正序）。"""
    if project is None or not isinstance(project.config, dict):
        return []
    raw_history = project.config.get(ANALYSIS_HISTORY_CONFIG_KEY)
    if not isinstance(raw_history, list):
        return []
    return [dict(item) for item in raw_history if isinstance(item, dict)]


def is_history_entry_restorable(
    entry: dict[str, Any] | None,
    current_tender_version: str,
    *,
    has_documents: bool,
) -> bool:
    """判断历史快照是否属于当前 tender_version 且可安全恢复（跨附件版本一律返回 False）。"""
    if not has_documents or not current_tender_version or not isinstance(entry, dict):
        return False
    entry_ver = entry.get("tender_version")
    if not isinstance(entry_ver, str) or not entry_ver.strip():
        return False
    if entry_ver.strip() != current_tender_version:
        return False
    raw_analysis = entry.get("analysis")
    return isinstance(raw_analysis, dict) and bool(
        raw_analysis.get("dimensions")
        or raw_analysis.get("key_points")
        or raw_analysis.get("scoring_matrix")
        or raw_analysis.get("risk_flags")
    )


def get_tender_qa_history(
    project: Project | None,
    current_tender_version: str | None = None,
    *,
    has_documents: bool = True,
) -> list[dict[str, Any]]:
    """读取当前 tender_version 对应的招标原文问答历史（按提问时间正序，严防旧附件问答混入）。"""
    if project is None or not has_documents or not isinstance(project.config, dict):
        return []
    raw = project.config.get(TENDER_QA_HISTORY_CONFIG_KEY)
    if not isinstance(raw, list):
        return []
    items = [dict(item) for item in raw if isinstance(item, dict)]
    if current_tender_version is not None:
        if not current_tender_version:
            return []
        items = [item for item in items if item.get("tender_version") == current_tender_version]
    return items


async def append_tender_qa_entry(
    db: AsyncSession,
    project: Project,
    entry: dict[str, Any],
    *,
    current_tender_version: str,
) -> dict[str, Any]:
    """将单轮问答持久化至 project.config['tender_qa_history']（仅保留同 tender_version 记录；只 flush 不 commit）。"""
    cfg = dict(project.config or {}) if isinstance(project.config, dict) else {}
    existing = [
        dict(item)
        for item in (cfg.get(TENDER_QA_HISTORY_CONFIG_KEY) or [])
        if isinstance(item, dict) and item.get("tender_version") == current_tender_version
    ]
    record = dict(entry)
    record["tender_version"] = current_tender_version
    if not record.get("id"):
        record["id"] = f"qa_{uuid.uuid4().hex[:12]}"
    if not record.get("created_at"):
        record["created_at"] = datetime.now().isoformat(timespec="seconds")
    existing.append(record)
    cfg[TENDER_QA_HISTORY_CONFIG_KEY] = existing[-MAX_TENDER_QA_HISTORY:]
    project.config = cfg
    await db.flush()
    return record


async def clear_tender_qa_history(
    db: AsyncSession,
    project: Project,
) -> int:
    """清空项目当前招标问答记录（只 flush 不 commit），返回清除条数。"""
    cfg = dict(project.config or {}) if isinstance(project.config, dict) else {}
    old_items = cfg.get(TENDER_QA_HISTORY_CONFIG_KEY)
    cleared = len(old_items) if isinstance(old_items, list) else 0
    cfg[TENDER_QA_HISTORY_CONFIG_KEY] = []
    project.config = cfg
    await db.flush()
    return cleared


async def load_project_fresh(
    db: AsyncSession,
    project_id: str,
    *,
    populate_existing: bool = True,
) -> Project | None:
    stmt = select(Project).where(Project.id == project_id)
    if populate_existing:
        stmt = stmt.execution_options(populate_existing=True)
    return (await db.execute(stmt)).scalar_one_or_none()


async def load_project_tender_docs(
    db: AsyncSession,
    project_id: str,
    *,
    populate_existing: bool = True,
) -> list[Document]:
    stmt = (
        select(Document)
        .where(
            Document.project_id == project_id,
            Document.type == DocumentType.TENDER.value,
        )
        .order_by(Document.created_at)
    )
    if populate_existing:
        stmt = stmt.execution_options(populate_existing=True)
    return list((await db.execute(stmt)).scalars().all())


async def _check_committed_tender_version_conflict(
    db: AsyncSession,
    project_id: str,
    expected_tender_version: str | None,
    session_seq: int,
    *,
    expected_doc_ids: Sequence[str] | None = None,
    require_tender_docs: bool = True,
) -> None:
    """辅助防御 SQLite WAL 读快照陈旧：若独立会话可见更高版本或文档已删，则抛出过期异常。"""
    has_local_pending = bool(
        getattr(db, "new", None) or getattr(db, "dirty", None) or getattr(db, "deleted", None)
    )
    if has_local_pending:
        return
    try:
        from services.database import async_session as get_session_factory, is_db_ready

        if not is_db_ready():
            return
        session_factory = get_session_factory()
        async with session_factory() as snap_db:
            committed_project = await load_project_fresh(snap_db, project_id)
            if committed_project is None:
                return
            committed_docs = await load_project_tender_docs(snap_db, project_id)
            committed_cfg = (
                committed_project.config if isinstance(committed_project.config, dict) else {}
            )
            committed_seq = _safe_non_negative_int(
                committed_cfg.get(TENDER_VERSION_SEQ_CONFIG_KEY), 0
            )
            committed_version = resolve_current_tender_version(committed_project, committed_docs)

            if require_tender_docs and not committed_docs:
                raise StaleTenderVersionError(
                    expected_tender_version,
                    committed_version,
                    has_documents=False,
                )
            if expected_tender_version is not None:
                if committed_seq > session_seq or committed_version != expected_tender_version:
                    raise StaleTenderVersionError(
                        expected_tender_version,
                        committed_version,
                        has_documents=bool(committed_docs),
                    )
            if expected_doc_ids:
                present_ids = {str(d.id) for d in committed_docs}
                missing = [str(did) for did in expected_doc_ids if str(did) not in present_ids]
                if missing:
                    raise StaleTenderVersionError(
                        expected_tender_version,
                        committed_version,
                        has_documents=bool(committed_docs),
                        missing_doc_ids=missing,
                    )
    except StaleTenderVersionError:
        raise
    except Exception:
        return


async def verify_tender_version(
    db: AsyncSession,
    project_id: str,
    expected_tender_version: str | None = None,
    *,
    expected_doc_ids: Sequence[str] | None = None,
    require_tender_docs: bool = True,
    check_committed_snapshot: bool = False,
) -> tuple[Project | None, list[Document], str]:
    """在写事务内重新查询最新 Project 与 tender Document 列表并校验版本与附件存在性。"""
    pid = str(project_id)
    project = await load_project_fresh(db, pid, populate_existing=True)
    tender_docs = await load_project_tender_docs(db, pid, populate_existing=True)
    current_version = resolve_current_tender_version(project, tender_docs)
    has_docs = len(tender_docs) > 0

    if expected_tender_version is not None:
        if project is None:
            raise StaleTenderVersionError(
                expected_tender_version,
                "missing_project",
                has_documents=False,
                message="项目不存在，旧任务结果已丢弃",
            )
        if require_tender_docs and not has_docs:
            raise StaleTenderVersionError(
                expected_tender_version,
                current_version,
                has_documents=False,
            )
        if current_version != expected_tender_version:
            raise StaleTenderVersionError(
                expected_tender_version,
                current_version,
                has_documents=has_docs,
            )
        if expected_doc_ids:
            present_ids = {str(d.id) for d in tender_docs}
            missing = [str(did) for did in expected_doc_ids if str(did) not in present_ids]
            if missing:
                raise StaleTenderVersionError(
                    expected_tender_version,
                    current_version,
                    has_documents=has_docs,
                    missing_doc_ids=missing,
                    message="目标招标附件已删除或被替换，旧任务结果已过期并丢弃",
                )
    elif require_tender_docs:
        if project is None or not has_docs:
            raise StaleTenderVersionError(
                None,
                current_version if project is not None else "missing_project",
                has_documents=has_docs,
            )

    if check_committed_snapshot and project is not None:
        cfg = project.config if isinstance(project.config, dict) else {}
        session_seq = _safe_non_negative_int(cfg.get(TENDER_VERSION_SEQ_CONFIG_KEY), 0)
        await _check_committed_tender_version_conflict(
            db,
            pid,
            expected_tender_version,
            session_seq,
            expected_doc_ids=expected_doc_ids,
            require_tender_docs=require_tender_docs,
        )

    return project, tender_docs, current_version


def _build_history_entry(
    analysis: Analysis,
    *,
    tender_version: str,
    previous_tender_docs: Sequence[Document],
    reason: str,
    changed_files: Sequence[str] = (),
    feedback_summary: str | None = None,
    focus_dimensions: Sequence[str] = (),
) -> dict[str, Any]:
    raw_dims = analysis.dimensions if isinstance(analysis.dimensions, dict) else {}
    clean_dims = _strip_internal_dict_keys(raw_dims)
    raw_kp = raw_dims.get("_key_points")
    key_points = dict(raw_kp) if isinstance(raw_kp, dict) and has_valid_key_points(raw_kp) else None
    raw_mandatory = raw_dims.get("_mandatory_extract")
    mandatory_extract = dict(raw_mandatory) if isinstance(raw_mandatory, dict) and raw_mandatory else None
    raw_doc_struct = raw_dims.get("_document_structure")
    document_structure = dict(raw_doc_struct) if isinstance(raw_doc_struct, dict) and raw_doc_struct else None
    raw_format_spec = raw_dims.get("_format_spec")
    format_spec = dict(raw_format_spec) if isinstance(raw_format_spec, dict) and raw_format_spec else None

    scoring_matrix = _strip_internal_dict_keys(analysis.scoring_matrix)
    risk_flags = _strip_internal_dict_keys(analysis.risk_flags)
    sections = list(analysis.sections) if isinstance(analysis.sections, list) else []

    doc_snapshots = [
        {
            "id": str(d.id),
            "file_name": str(d.original_name or ""),
            "file_size": d.file_size,
            "content_sha256": get_document_content_hash(d),
        }
        for d in previous_tender_docs
    ]
    doc_names = [item["file_name"] for item in doc_snapshots if item["file_name"]]

    rows = scoring_matrix.get("rows") if isinstance(scoring_matrix.get("rows"), list) else []
    risks = risk_flags.get("risks") if isinstance(risk_flags.get("risks"), list) else []

    entry: dict[str, Any] = {
        "id": f"hist_{uuid.uuid4().hex[:12]}",
        "tender_version": tender_version,
        "archived_at": datetime.now().isoformat(timespec="seconds"),
        "reason": reason,
        "reason_label": _REASON_LABELS.get(reason, reason),
        "document_names": doc_names,
        "documents": doc_snapshots,
        "changed_files": [str(f) for f in changed_files if f],
        "analysis": {
            "dimensions": clean_dims if clean_dims else None,
            "key_points": key_points,
            "mandatory_extract": mandatory_extract,
            "document_structure": document_structure,
            "format_spec": format_spec,
            "scoring_matrix": scoring_matrix if scoring_matrix else None,
            "risk_flags": risk_flags if risk_flags else None,
            "sections": sections,
        },
        "summary": {
            "dimensions_count": len(clean_dims),
            "scoring_rows_count": len(rows),
            "scoring_total_score": scoring_matrix.get("total_score", 0) if scoring_matrix else 0,
            "risks_count": len(risks),
            "sections_count": len(sections),
        },
    }
    clean_feedback = (feedback_summary or "").strip()
    if clean_feedback:
        entry["feedback_summary"] = clean_feedback[:200]
    clean_focus = [str(x).strip() for x in focus_dimensions if str(x).strip()]
    if clean_focus:
        entry["focus_dimensions"] = clean_focus
    return entry


async def archive_current_analysis_snapshot(
    db: AsyncSession,
    project: Project,
    analysis: Analysis | None,
    *,
    tender_version: str,
    tender_docs: Sequence[Document],
    reason: str = "refine_backup",
    feedback_summary: str | None = None,
    focus_dimensions: Sequence[str] = (),
    changed_files: Sequence[str] = (),
) -> dict[str, Any] | None:
    """将当前 Analysis 快照归档至 project.config['analysis_history']（只 flush 不 commit）。"""
    if analysis is None or not has_any_analysis_content(analysis):
        return None
    recorded_version = get_analysis_tender_version(analysis) or tender_version
    entry = _build_history_entry(
        analysis,
        tender_version=recorded_version,
        previous_tender_docs=tender_docs,
        reason=reason,
        changed_files=changed_files,
        feedback_summary=feedback_summary,
        focus_dimensions=focus_dimensions,
    )
    cfg = dict(project.config or {}) if isinstance(project.config, dict) else {}
    history = [
        dict(item)
        for item in (cfg.get(ANALYSIS_HISTORY_CONFIG_KEY) or [])
        if isinstance(item, dict)
    ]
    history.append(entry)
    cfg[ANALYSIS_HISTORY_CONFIG_KEY] = history[-MAX_ANALYSIS_HISTORY:]
    project.config = cfg
    await db.flush()
    return entry


async def restore_analysis_from_history(
    db: AsyncSession,
    project: Project,
    tender_docs: Sequence[Document],
    index_or_id: str,
) -> dict[str, Any]:
    """将同 tender_version 的历史快照恢复为当前 Analysis（跨附件版本严禁恢复，守住 A7 底线；只 flush 不 commit）。"""
    history = get_analysis_history(project)
    if not history:
        raise HistorySnapshotNotFoundError("当前项目暂无历史解读快照")

    target_key = str(index_or_id or "").strip()
    matched: dict[str, Any] | None = None
    for item in history:
        if str(item.get("id") or "") == target_key:
            matched = item
            break

    if matched is None and target_key.isdigit():
        # 按 GET /api/interpret/history/{project_id} 的展示顺序（最新在前）解析下标
        display_order = list(reversed(history))
        idx = int(target_key)
        if 0 <= idx < len(display_order):
            matched = display_order[idx]

    if matched is None:
        raise HistorySnapshotNotFoundError(f"未找到指定的历史解读快照: {target_key}")

    current_version = resolve_current_tender_version(project, tender_docs)
    has_docs = len(tender_docs) > 0
    entry_version = matched.get("tender_version")
    if not has_docs or not isinstance(entry_version, str) or entry_version.strip() != current_version:
        raise HistoryVersionMismatchError(
            str(entry_version) if entry_version is not None else None,
            current_version,
            has_documents=has_docs,
        )

    snap_analysis = matched.get("analysis")
    if not isinstance(snap_analysis, dict) or not (
        snap_analysis.get("dimensions")
        or snap_analysis.get("key_points")
        or snap_analysis.get("scoring_matrix")
        or snap_analysis.get("risk_flags")
    ):
        raise HistorySnapshotNotFoundError("该历史快照不包含可恢复的解读数据")

    # 恢复前先将当前生效同版本 Analysis 自动备份到历史，支持随时回撤
    existing_analysis = (
        await db.execute(
            select(Analysis)
            .where(Analysis.project_id == project.id)
            .execution_options(populate_existing=True)
        )
    ).scalar_one_or_none()
    backup_entry: dict[str, Any] | None = None
    if existing_analysis is not None and is_analysis_current_for_version(
        existing_analysis,
        current_version,
        has_documents=has_docs,
    ):
        backup_entry = await archive_current_analysis_snapshot(
            db,
            project,
            existing_analysis,
            tender_version=current_version,
            tender_docs=tender_docs,
            reason="restore_backup",
            feedback_summary=f"恢复快照 {matched.get('id', target_key)} 前自动备份",
        )

    clean_dims = _strip_internal_dict_keys(snap_analysis.get("dimensions"))
    packed_dims: dict[str, Any] = dict(clean_dims)
    snap_kp = snap_analysis.get("key_points")
    if isinstance(snap_kp, dict) and has_valid_key_points(snap_kp):
        packed_dims["_key_points"] = dict(snap_kp)
    snap_mandatory = snap_analysis.get("mandatory_extract")
    if isinstance(snap_mandatory, dict) and snap_mandatory:
        packed_dims["_mandatory_extract"] = dict(snap_mandatory)
    snap_doc_struct = snap_analysis.get("document_structure")
    if isinstance(snap_doc_struct, dict) and snap_doc_struct:
        packed_dims["_document_structure"] = dict(snap_doc_struct)
    elif existing_analysis is not None and isinstance(existing_analysis.dimensions, dict):
        cur_doc_struct = existing_analysis.dimensions.get("_document_structure")
        if isinstance(cur_doc_struct, dict) and cur_doc_struct:
            packed_dims["_document_structure"] = dict(cur_doc_struct)
    snap_format_spec = snap_analysis.get("format_spec")
    if isinstance(snap_format_spec, dict) and snap_format_spec:
        packed_dims["_format_spec"] = dict(snap_format_spec)
    elif existing_analysis is not None and isinstance(existing_analysis.dimensions, dict):
        cur_format_spec = existing_analysis.dimensions.get("_format_spec")
        if isinstance(cur_format_spec, dict) and cur_format_spec:
            packed_dims["_format_spec"] = dict(cur_format_spec)

    snap_matrix = _strip_internal_dict_keys(snap_analysis.get("scoring_matrix"))
    snap_risks = _strip_internal_dict_keys(snap_analysis.get("risk_flags"))
    snap_sections = list(snap_analysis.get("sections")) if isinstance(snap_analysis.get("sections"), list) else []

    restored = await upsert_analysis(
        db,
        str(project.id),
        dimensions=packed_dims,
        scoring_matrix=snap_matrix,
        risk_flags=snap_risks,
        sections=snap_sections,
        merge=False,
        expected_tender_version=current_version,
        expected_doc_ids=[str(d.id) for d in tender_docs],
        require_tender_docs=True,
    )

    # 同步清理大纲中可能过期的 coverage 缓存，确保与恢复后的评分矩阵一致
    outline = (
        await db.execute(
            select(Outline)
            .where(Outline.project_id == project.id)
            .execution_options(populate_existing=True)
        )
    ).scalar_one_or_none()
    if outline is not None and isinstance(outline.tree, dict) and "coverage" in outline.tree:
        next_tree = dict(outline.tree)
        next_tree.pop("coverage", None)
        outline.tree = next_tree
        await db.flush()

    return {
        "restored_entry": matched,
        "backup_history_id": backup_entry["id"] if backup_entry else None,
        "analysis": restored,
        "tender_version": current_version,
    }


async def record_tender_change_and_invalidate(
    db: AsyncSession,
    project: Project,
    *,
    previous_tender_docs: Sequence[Document],
    current_tender_docs: Sequence[Document],
    reason: str,
    changed_files: Sequence[str] = (),
) -> dict[str, Any]:
    """招标附件集合发生变更时：归档旧 Analysis 到历史、清空当前 Analysis 与大纲旧 coverage、推进 tender_version。

    只 flush 不 commit，由调用方统一提交事务。
    """
    old_version = resolve_current_tender_version(project, previous_tender_docs)
    cfg = dict(project.config or {}) if isinstance(project.config, dict) else {}

    analysis = (
        await db.execute(
            select(Analysis)
            .where(Analysis.project_id == project.id)
            .execution_options(populate_existing=True)
        )
    ).scalar_one_or_none()

    archived_entry: dict[str, Any] | None = None
    analysis_invalidated = False
    if analysis is not None:
        if has_any_analysis_content(analysis):
            recorded_version = get_analysis_tender_version(analysis) or old_version
            archived_entry = _build_history_entry(
                analysis,
                tender_version=recorded_version,
                previous_tender_docs=previous_tender_docs,
                reason=reason,
                changed_files=changed_files,
            )
            history = [
                dict(item)
                for item in (cfg.get(ANALYSIS_HISTORY_CONFIG_KEY) or [])
                if isinstance(item, dict)
            ]
            history.append(archived_entry)
            cfg[ANALYSIS_HISTORY_CONFIG_KEY] = history[-MAX_ANALYSIS_HISTORY:]

        # 彻底清空当前生效 Analysis 记录，确保下游 generate / score-coverage 绝不会读到旧矩阵
        analysis.dimensions = {}
        analysis.scoring_matrix = {}
        analysis.risk_flags = {}
        analysis.sections = []
        analysis_invalidated = True

    # 清理 Outline.tree 中缓存的旧 coverage（如存在）
    outline = (
        await db.execute(
            select(Outline)
            .where(Outline.project_id == project.id)
            .execution_options(populate_existing=True)
        )
    ).scalar_one_or_none()
    if outline is not None and isinstance(outline.tree, dict) and "coverage" in outline.tree:
        next_tree = dict(outline.tree)
        next_tree.pop("coverage", None)
        outline.tree = next_tree

    # 附件变更时自动归档并清空旧版本的招标原文问答记录，防止旧附件回答混入新版本
    old_qa_items = [
        dict(item)
        for item in (cfg.get(TENDER_QA_HISTORY_CONFIG_KEY) or [])
        if isinstance(item, dict)
    ]
    qa_history_cleared = len(old_qa_items)
    if old_qa_items:
        archived_qa = [
            dict(item)
            for item in (cfg.get(TENDER_QA_ARCHIVE_CONFIG_KEY) or [])
            if isinstance(item, dict)
        ]
        archived_at = datetime.now().isoformat(timespec="seconds")
        for qa_item in old_qa_items:
            qa_copy = dict(qa_item)
            qa_copy.setdefault("tender_version", old_version)
            qa_copy["archived_at"] = archived_at
            qa_copy["archived_reason"] = reason
            archived_qa.append(qa_copy)
        cfg[TENDER_QA_ARCHIVE_CONFIG_KEY] = archived_qa[-MAX_TENDER_QA_ARCHIVE:]
        cfg[TENDER_QA_HISTORY_CONFIG_KEY] = []
    elif TENDER_QA_HISTORY_CONFIG_KEY in cfg:
        cfg[TENDER_QA_HISTORY_CONFIG_KEY] = []

    # 推进单调递增 tender_version
    prev_seq = _safe_non_negative_int(cfg.get(TENDER_VERSION_SEQ_CONFIG_KEY), 0)
    next_seq = prev_seq + 1
    next_fp = compute_tender_docs_fingerprint(current_tender_docs)
    next_version = f"v{next_seq}:{next_fp}"

    cfg[TENDER_VERSION_SEQ_CONFIG_KEY] = next_seq
    cfg[TENDER_VERSION_CONFIG_KEY] = next_version
    cfg[TENDER_DOCS_FP_CONFIG_KEY] = next_fp
    cfg[TENDER_UPDATED_AT_CONFIG_KEY] = datetime.now().isoformat(timespec="seconds")
    project.config = cfg

    await db.flush()

    return {
        "previous_tender_version": old_version,
        "tender_version": next_version,
        "analysis_invalidated": analysis_invalidated,
        "archived_history_id": archived_entry["id"] if archived_entry else None,
        "qa_history_cleared": qa_history_cleared,
    }


def _merge_clean_dimensions(old_dims: dict | None, new_dims: dict | None) -> dict:
    """字段级非破坏合并 15 维度：本轮为空或出错的字段不覆盖旧值，纯 error 维度不落库。"""
    merged: dict[str, Any] = (
        {
            k: v for k, v in old_dims.items()
            if not str(k).startswith("_") and isinstance(v, dict) and "error" not in v
        }
        if isinstance(old_dims, dict)
        else {}
    )
    if not isinstance(new_dims, dict):
        return merged

    for dim_id, new_val in new_dims.items():
        if str(dim_id).startswith("_"):
            continue
        old_val = merged.get(dim_id)
        new_ok = isinstance(new_val, dict) and "error" not in new_val
        old_ok = isinstance(old_val, dict) and "error" not in old_val

        if not new_ok:
            continue

        if not old_ok:
            merged[dim_id] = dict(new_val)
            continue

        combined = dict(old_val)
        for k, v in new_val.items():
            if _is_empty_value(v):
                continue
            combined[k] = v
        merged[dim_id] = combined
    return merged


def _merge_all_dimensions(old_dims: dict | None, new_dims: dict | None) -> dict:
    """合并 clean dimensions 及所有 '_' 内部键（如 _key_points, _mandatory_extract）。"""
    old_d = old_dims if isinstance(old_dims, dict) else {}
    new_d = new_dims if isinstance(new_dims, dict) else {}

    merged: dict[str, Any] = _merge_clean_dimensions(old_d, new_d)

    # 合并内部 '_' 键
    internal_keys = {
        k for k in list(old_d.keys()) + list(new_d.keys())
        if str(k).startswith("_")
    }
    for ik in internal_keys:
        old_v = old_d.get(ik)
        new_v = new_d.get(ik)
        if ik == "_key_points":
            old_valid = isinstance(old_v, dict) and has_valid_key_points(old_v)
            new_valid = isinstance(new_v, dict) and has_valid_key_points(new_v)
            if old_valid and new_valid:
                from services.interpret.skills.key_points_skill import merge_key_points

                merged[ik] = merge_key_points(old_v, new_v)
            elif new_valid:
                merged[ik] = dict(new_v)
            elif old_valid:
                merged[ik] = dict(old_v)
        else:
            if new_v is not None and not _is_empty_value(new_v):
                merged[ik] = dict(new_v) if isinstance(new_v, dict) else new_v
            elif old_v is not None and not _is_empty_value(old_v):
                merged[ik] = dict(old_v) if isinstance(old_v, dict) else old_v

    return merged


async def upsert_analysis(
    db: AsyncSession,
    pid: str,
    *,
    dimensions: dict | None = None,
    scoring_matrix: dict | None = None,
    risk_flags: dict | None = None,
    sections: list | None = None,
    merge: bool = True,
    expected_tender_version: str | None = None,
    expected_doc_ids: Sequence[str] | None = None,
    tender_version: str | None = None,
    require_tender_docs: bool = False,
    check_committed_snapshot: bool = False,
) -> Analysis:
    """创建或更新项目 Analysis 记录（只 flush 不 commit，由调用方统一控制事务）。

    若传入 expected_tender_version / expected_doc_ids / require_tender_docs=True，
    会在当前写事务内重新查询最新 Project 与 Document 列表进行强版本校验，版本不一致或
    附件已删换时抛出 StaleTenderVersionError 并拒绝写入当前 Analysis。
    """
    pid_str = str(pid)
    resolved_version: str | None = tender_version

    if expected_tender_version is not None or expected_doc_ids is not None or require_tender_docs:
        _, _, live_version = await verify_tender_version(
            db,
            pid_str,
            expected_tender_version,
            expected_doc_ids=expected_doc_ids,
            require_tender_docs=(require_tender_docs or expected_tender_version is not None),
            check_committed_snapshot=check_committed_snapshot,
        )
        resolved_version = resolved_version or expected_tender_version or live_version
    elif not resolved_version:
        project = await load_project_fresh(db, pid_str, populate_existing=True)
        if project is not None:
            tender_docs = await load_project_tender_docs(db, pid_str, populate_existing=True)
            if tender_docs:
                resolved_version = resolve_current_tender_version(project, tender_docs)

    clean_scoring = _strip_internal_dict_keys(scoring_matrix) if isinstance(scoring_matrix, dict) else None
    clean_risk = _strip_internal_dict_keys(risk_flags) if isinstance(risk_flags, dict) else None

    result = await db.execute(
        select(Analysis)
        .where(Analysis.project_id == pid_str)
        .execution_options(populate_existing=True)
    )
    analysis = result.scalar_one_or_none()

    if analysis is None:
        initial_dims = (
            _merge_all_dimensions({}, dimensions)
            if (merge and isinstance(dimensions, dict))
            else (dict(dimensions) if isinstance(dimensions, dict) else {})
        )
        analysis = Analysis(
            project_id=pid_str,
            dimensions=initial_dims,
            scoring_matrix=dict(clean_scoring) if isinstance(clean_scoring, dict) else {},
            risk_flags=dict(clean_risk) if isinstance(clean_risk, dict) else {},
            sections=list(sections) if isinstance(sections, list) else [],
        )
        if resolved_version and has_any_analysis_content(analysis):
            tagged_dims = dict(analysis.dimensions or {})
            tagged_dims[TENDER_VERSION_KEY] = resolved_version
            analysis.dimensions = tagged_dims
        db.add(analysis)
        await db.flush()
        return analysis

    # 若既有 Analysis 属于旧版本，禁止将旧版本内容 merge 到新版本中
    existing_ver = get_analysis_tender_version(analysis)
    same_version = (
        not resolved_version
        or not existing_ver
        or existing_ver == resolved_version
    )
    effective_merge = bool(merge and same_version)

    if not same_version:
        analysis.dimensions = {}
        analysis.scoring_matrix = {}
        analysis.risk_flags = {}
        analysis.sections = []

    if dimensions is not None:
        if effective_merge:
            analysis.dimensions = _merge_all_dimensions(analysis.dimensions, dimensions)
        else:
            analysis.dimensions = dict(dimensions)

    if clean_scoring is not None:
        if not effective_merge or _has_scoring_rows(clean_scoring) or not _has_scoring_rows(analysis.scoring_matrix):
            analysis.scoring_matrix = dict(clean_scoring)

    if clean_risk is not None:
        if not effective_merge or _has_risk_entries(clean_risk) or not _has_risk_entries(analysis.risk_flags):
            analysis.risk_flags = dict(clean_risk)

    if sections is not None:
        if not effective_merge or len(sections) > 0 or not (analysis.sections or []):
            analysis.sections = list(sections)

    if resolved_version and has_any_analysis_content(analysis):
        tagged_dims = dict(analysis.dimensions or {}) if isinstance(analysis.dimensions, dict) else {}
        tagged_dims[TENDER_VERSION_KEY] = resolved_version
        analysis.dimensions = tagged_dims

    await db.flush()
    return analysis
