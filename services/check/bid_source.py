"""投标审查定稿来源解析与绑定服务（A1 跨 HTTP / MCP / CheckReport 共用契约）。

规则：
1. 项目审查来源固定持久化在 ``project.config["check_bid_source"]``，包含
   ``source`` ("upload" | "chapters")、``document_id``、``filename``、
   ``content_sha256``、``version`` 等元数据。
2. 上传外部投标定稿后自动绑定至该外部定稿；此后编辑站内章节绝不静默切换回章节。
3. 仅在用户显式调用切换接口时才切换来源；若项目从未选稿且仅有唯一可用来源，
   首次解析时初始化并固定摘要；若同时存在两种来源且从未显式选稿，则报 409 要求显式选择。
4. 若已选定来源失效（外部定稿被删除/不存在/正文为空，或站内章节全部为空），
   必须抛出 ``BidSourceError`` (HTTP 409 / MCP 结构化错误)，严禁静默回退到另一来源。
"""

from __future__ import annotations

import hashlib
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm.attributes import flag_modified

from services.models import Chapter, Document, DocumentType, Project

CHECK_BID_SOURCE_CONFIG_KEY = "check_bid_source"
VALID_BID_SOURCES = ("upload", "chapters")


class BidSourceError(Exception):
    """审查定稿来源无效、缺失或存在歧义时抛出的结构化业务异常。"""

    def __init__(
        self,
        message: str,
        *,
        code: str = "BID_SOURCE_INVALID",
        status_code: int = 409,
        selected: dict[str, Any] | None = None,
        available: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.message = message
        self.code = code
        self.status_code = status_code
        self.selected = selected
        self.available = available

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "success": False,
            "error": self.message,
            "detail": self.message,
            "code": self.code,
            "status_code": self.status_code,
            "action_required": "reselect_bid_source",
        }
        if self.selected is not None:
            payload["selected_source"] = self.selected
        if self.available is not None:
            payload["available"] = self.available
        return payload


@dataclass(frozen=True)
class ResolvedBidSource:
    """一次审查实际使用的定稿正文与快照元数据。"""

    source: str  # "upload" | "chapters"
    document_id: str | None
    filename: str | None
    content_sha256: str
    version: str
    bid_text: str
    selection_version: int = 1
    explicit: bool = False
    updated_at: str = ""

    def to_snapshot(self) -> dict[str, Any]:
        """写入 CheckReport.results / summary 与响应体的标准化选稿快照。"""
        return {
            "source": self.source,
            "document_id": self.document_id,
            "filename": self.filename,
            "content_sha256": self.content_sha256,
            "version": self.version,
            "selection_version": self.selection_version,
            "text_length": len(self.bid_text),
            "explicit": self.explicit,
            "updated_at": self.updated_at,
        }


def compute_content_sha256(text: str) -> str:
    """计算投标正文规范化 SHA-256 摘要（HTTP / MCP / 报告统一口径）。"""
    normalized = (text or "").replace("\r\n", "\n").replace("\r", "\n")
    return hashlib.sha256(normalized.encode("utf-8")).hexdigest()


def build_bid_source_version(
    source: str,
    content_sha256: str,
    *,
    document_id: str | None = None,
) -> str:
    """构造稳定可比对的定稿版本标识。"""
    short_hash = (content_sha256 or "")[:12]
    if source == "upload":
        doc_part = str(document_id or "ephemeral")
        return f"upload:{doc_part}:{short_hash}"
    return f"chapters:{short_hash}"


def make_ephemeral_upload_snapshot(
    bid_text: str,
    *,
    filename: str | None = None,
    document_id: str | None = None,
) -> dict[str, Any]:
    """为无项目绑定的外部上传检查构造标准化选稿快照。"""
    sha = compute_content_sha256(bid_text)
    now_iso = datetime.now(timezone.utc).isoformat()
    return {
        "source": "upload",
        "document_id": str(document_id) if document_id else None,
        "filename": filename or None,
        "content_sha256": sha,
        "version": build_bid_source_version("upload", sha, document_id=document_id),
        "selection_version": 1,
        "text_length": len(bid_text or ""),
        "explicit": True,
        "updated_at": now_iso,
    }


def normalize_bid_source_snapshot(raw: Any) -> dict[str, Any] | None:
    """清洗外部或报告中的 bid_source 字典，保证核心字段完整统一。"""
    if not isinstance(raw, dict):
        return None
    source = str(raw.get("source") or "").strip().lower()
    if source not in VALID_BID_SOURCES:
        return None
    doc_id_raw = raw.get("document_id")
    doc_id = str(doc_id_raw).strip() if doc_id_raw not in (None, "") else None
    sha = str(raw.get("content_sha256") or "").strip()
    version = str(raw.get("version") or "").strip()
    if not version and sha:
        version = build_bid_source_version(source, sha, document_id=doc_id)
    filename_raw = raw.get("filename")
    filename = str(filename_raw).strip() if filename_raw not in (None, "") else None
    snap: dict[str, Any] = {
        "source": source,
        "document_id": doc_id,
        "filename": filename,
        "content_sha256": sha,
        "version": version,
    }
    if raw.get("selection_version") is not None:
        try:
            snap["selection_version"] = int(raw["selection_version"])
        except (TypeError, ValueError):
            pass
    if raw.get("text_length") is not None:
        try:
            snap["text_length"] = int(raw["text_length"])
        except (TypeError, ValueError):
            pass
    if isinstance(raw.get("explicit"), bool):
        snap["explicit"] = raw["explicit"]
    if raw.get("updated_at"):
        snap["updated_at"] = str(raw["updated_at"])
    return snap


def _assemble_chapters_text(chapters: list[Chapter]) -> tuple[str, list[Chapter]]:
    """统一拼装站内章节正文（HTTP 与 MCP 共用，确保摘要完全一致）。"""
    non_empty = [ch for ch in chapters if ch.content and ch.content.strip()]
    text = "\n\n".join(f"## {ch.title}\n{ch.content or ''}" for ch in non_empty)
    return text, non_empty


def _stored_bid_source(project: Project) -> dict[str, Any] | None:
    cfg = project.config if isinstance(project.config, dict) else {}
    raw = cfg.get(CHECK_BID_SOURCE_CONFIG_KEY)
    if not isinstance(raw, dict):
        return None
    source = str(raw.get("source") or "").strip().lower()
    if source not in VALID_BID_SOURCES:
        return None
    return dict(raw)


def _next_selection_version(project: Project) -> int:
    prev = _stored_bid_source(project)
    if not prev:
        return 1
    try:
        return int(prev.get("selection_version") or 0) + 1
    except (TypeError, ValueError):
        return 1


def _write_project_bid_source_config(project: Project, entry: dict[str, Any]) -> None:
    cfg = dict(project.config or {})
    cfg[CHECK_BID_SOURCE_CONFIG_KEY] = dict(entry)
    project.config = cfg
    flag_modified(project, "config")


async def _load_project_sources(
    db: AsyncSession,
    project_id: str,
) -> tuple[list[Document], list[Chapter]]:
    bid_docs_res = await db.execute(
        select(Document)
        .where(
            Document.project_id == project_id,
            Document.type == DocumentType.BID.value,
        )
        .order_by(Document.created_at.desc())
    )
    bid_docs = list(bid_docs_res.scalars().all())

    chapters_res = await db.execute(
        select(Chapter)
        .where(Chapter.project_id == project_id)
        .order_by(Chapter.sort_order.asc())
    )
    chapters = list(chapters_res.scalars().all())
    return bid_docs, chapters


def _build_available_summary(
    bid_docs: list[Document],
    chapters: list[Chapter],
) -> dict[str, Any]:
    chapters_text, non_empty_chapters = _assemble_chapters_text(chapters)
    chapters_sha = compute_content_sha256(chapters_text) if chapters_text.strip() else None
    chapters_ver = (
        build_bid_source_version("chapters", chapters_sha)
        if chapters_sha
        else None
    )
    ch_ts_list = [
        (ch.updated_at or ch.created_at)
        for ch in non_empty_chapters
        if (ch.updated_at or ch.created_at) is not None
    ]
    latest_ch_ts = max(ch_ts_list).isoformat() if ch_ts_list else None

    uploads: list[dict[str, Any]] = []
    for doc in bid_docs:
        text = doc.parsed_content or ""
        if not text.strip():
            continue
        sha = compute_content_sha256(text)
        uploads.append({
            "document_id": str(doc.id),
            "filename": doc.original_name or "上传投标定稿",
            "file_size": doc.file_size,
            "text_length": len(text),
            "content_sha256": sha,
            "version": build_bid_source_version("upload", sha, document_id=str(doc.id)),
            "created_at": doc.created_at.isoformat() if doc.created_at else None,
        })

    return {
        "chapters": {
            "available": bool(chapters_text.strip()),
            "chapter_count": len(chapters),
            "non_empty_count": len(non_empty_chapters),
            "text_length": len(chapters_text),
            "content_sha256": chapters_sha,
            "version": chapters_ver,
            "updated_at": latest_ch_ts,
        },
        "uploads": uploads,
    }


def bind_uploaded_bid_document(
    project: Project,
    doc: Document,
    *,
    bid_text: str | None = None,
    explicit: bool = True,
) -> dict[str, Any]:
    """将项目审查定稿来源固定绑定到指定外部上传 Document（仅更新内存 config + flag_modified）。"""
    text = bid_text if bid_text is not None else (doc.parsed_content or "")
    sha = compute_content_sha256(text)
    doc_id = str(doc.id)
    now_iso = datetime.now(timezone.utc).isoformat()
    entry = {
        "source": "upload",
        "document_id": doc_id,
        "filename": doc.original_name or "上传投标定稿",
        "content_sha256": sha,
        "version": build_bid_source_version("upload", sha, document_id=doc_id),
        "selection_version": _next_selection_version(project),
        "text_length": len(text),
        "explicit": explicit,
        "updated_at": now_iso,
    }
    _write_project_bid_source_config(project, entry)
    return entry


async def set_project_bid_source(
    db: AsyncSession,
    project: Project,
    *,
    source: str,
    document_id: str | None = None,
) -> ResolvedBidSource:
    """显式切换项目审查定稿来源（PUT /api/check/bid-source/{project_id} 调用）。"""
    norm_source = str(source or "").strip().lower()
    if norm_source not in VALID_BID_SOURCES:
        raise BidSourceError(
            f"不支持的审查定稿来源：{source}（仅支持 upload 或 chapters）",
            code="BID_SOURCE_INVALID_TYPE",
            status_code=400,
        )

    bid_docs, chapters = await _load_project_sources(db, str(project.id))
    available = _build_available_summary(bid_docs, chapters)
    now_iso = datetime.now(timezone.utc).isoformat()
    sel_ver = _next_selection_version(project)

    if norm_source == "chapters":
        chapters_text, _ = _assemble_chapters_text(chapters)
        if not chapters_text.strip():
            raise BidSourceError(
                "当前项目站内章节正文均为空，无法切换为站内章节审查，请先生成/编辑章节或上传外部定稿",
                code="BID_SOURCE_INVALID",
                status_code=409,
                selected=_stored_bid_source(project),
                available=available,
            )
        sha = compute_content_sha256(chapters_text)
        version = build_bid_source_version("chapters", sha)
        entry = {
            "source": "chapters",
            "document_id": None,
            "filename": "站内生成章节",
            "content_sha256": sha,
            "version": version,
            "selection_version": sel_ver,
            "text_length": len(chapters_text),
            "explicit": True,
            "updated_at": now_iso,
        }
        _write_project_bid_source_config(project, entry)
        await db.flush()
        return ResolvedBidSource(
            source="chapters",
            document_id=None,
            filename="站内生成章节",
            content_sha256=sha,
            version=version,
            bid_text=chapters_text,
            selection_version=sel_ver,
            explicit=True,
            updated_at=now_iso,
        )

    # norm_source == "upload"
    target_doc: Document | None = None
    if document_id:
        for d in bid_docs:
            if str(d.id) == str(document_id):
                target_doc = d
                break
        if target_doc is None:
            raise BidSourceError(
                f"指定的外部投标定稿（{document_id}）不存在或已被删除，请重新选择审查定稿来源",
                code="BID_SOURCE_INVALID",
                status_code=409,
                selected=_stored_bid_source(project),
                available=available,
            )
    else:
        non_empty_docs = [d for d in bid_docs if (d.parsed_content or "").strip()]
        if not non_empty_docs:
            raise BidSourceError(
                "项目下没有可用的外部上传投标定稿，请先上传定稿或切换为站内章节",
                code="BID_SOURCE_INVALID",
                status_code=409,
                selected=_stored_bid_source(project),
                available=available,
            )
        target_doc = non_empty_docs[0]

    doc_text = target_doc.parsed_content or ""
    if not doc_text.strip():
        raise BidSourceError(
            f"外部投标定稿（{target_doc.original_name or target_doc.id}）解析正文为空，请重新上传或切换为站内章节",
            code="BID_SOURCE_INVALID",
            status_code=409,
            selected=_stored_bid_source(project),
            available=available,
        )

    entry = bind_uploaded_bid_document(project, target_doc, bid_text=doc_text, explicit=True)
    await db.flush()
    return ResolvedBidSource(
        source="upload",
        document_id=entry["document_id"],
        filename=entry["filename"],
        content_sha256=entry["content_sha256"],
        version=entry["version"],
        bid_text=doc_text,
        selection_version=entry["selection_version"],
        explicit=True,
        updated_at=entry["updated_at"],
    )


async def resolve_project_bid_source(
    db: AsyncSession,
    project: Project,
    *,
    persist_auto: bool = True,
) -> ResolvedBidSource:
    """严格解析项目当前生效的审查定稿来源。

    - 若已绑定 ``project.config["check_bid_source"]``：严格按绑定来源读取，绝不静默切换/回退；
      一旦目标外部定稿不存在/正文为空，或选定站内章节但全部章节为空，立即抛 ``BidSourceError(409)``。
    - 若从未绑定：
      - 仅有唯一可用来源（仅上传定稿或仅站内章节）-> 初始化并固定摘要；
      - 两种来源同时存在 -> 抛 ``BidSourceError(409, code="BID_SOURCE_AMBIGUOUS")`` 要求用户显式选择；
      - 两者皆无 -> 抛 ``BidSourceError(400, code="BID_SOURCE_EMPTY")``。
    """
    bid_docs, chapters = await _load_project_sources(db, str(project.id))
    available = _build_available_summary(bid_docs, chapters)
    stored = _stored_bid_source(project)

    if stored is not None:
        sel_source = str(stored["source"]).lower()
        try:
            sel_ver = int(stored.get("selection_version") or 1)
        except (TypeError, ValueError):
            sel_ver = 1
        explicit = bool(stored.get("explicit", True))
        updated_at = str(stored.get("updated_at") or "")

        if sel_source == "upload":
            target_id = str(stored.get("document_id") or "").strip()
            target_doc = next((d for d in bid_docs if str(d.id) == target_id), None) if target_id else None
            if target_doc is None:
                fname = stored.get("filename") or target_id or "外部定稿"
                raise BidSourceError(
                    f"当前选定的外部投标定稿（{fname}）已不存在或已被删除，请重新选择审查定稿来源（重新上传定稿或显式切换为站内章节），系统不会静默回退。",
                    code="BID_SOURCE_INVALID",
                    status_code=409,
                    selected=stored,
                    available=available,
                )
            doc_text = target_doc.parsed_content or ""
            if not doc_text.strip():
                fname = target_doc.original_name or str(target_doc.id)
                raise BidSourceError(
                    f"当前选定的外部投标定稿（{fname}）解析正文为空，请重新选择审查定稿来源，系统不会静默回退。",
                    code="BID_SOURCE_INVALID",
                    status_code=409,
                    selected=stored,
                    available=available,
                )
            sha = compute_content_sha256(doc_text)
            version = build_bid_source_version("upload", sha, document_id=str(target_doc.id))
            filename = target_doc.original_name or stored.get("filename") or "上传投标定稿"
            if persist_auto and (
                stored.get("content_sha256") != sha
                or stored.get("version") != version
                or stored.get("filename") != filename
            ):
                updated_entry = {
                    **stored,
                    "filename": filename,
                    "content_sha256": sha,
                    "version": version,
                    "text_length": len(doc_text),
                }
                _write_project_bid_source_config(project, updated_entry)
                await db.flush()
            return ResolvedBidSource(
                source="upload",
                document_id=str(target_doc.id),
                filename=filename,
                content_sha256=sha,
                version=version,
                bid_text=doc_text,
                selection_version=sel_ver,
                explicit=explicit,
                updated_at=updated_at,
            )

        # sel_source == "chapters"
        chapters_text, _ = _assemble_chapters_text(chapters)
        if not chapters_text.strip():
            raise BidSourceError(
                "当前选定的审查定稿来源为「站内章节」，但所有章节正文均为空，请先补充章节内容或重新选择外部上传定稿，系统不会静默回退。",
                code="BID_SOURCE_INVALID",
                status_code=409,
                selected=stored,
                available=available,
            )
        sha = compute_content_sha256(chapters_text)
        version = build_bid_source_version("chapters", sha)
        if persist_auto and (
            stored.get("content_sha256") != sha or stored.get("version") != version
        ):
            updated_entry = {
                **stored,
                "filename": stored.get("filename") or "站内生成章节",
                "content_sha256": sha,
                "version": version,
                "text_length": len(chapters_text),
                "updated_at": datetime.now(timezone.utc).isoformat(),
            }
            _write_project_bid_source_config(project, updated_entry)
            await db.flush()
            updated_at = updated_entry["updated_at"]
        return ResolvedBidSource(
            source="chapters",
            document_id=None,
            filename=str(stored.get("filename") or "站内生成章节"),
            content_sha256=sha,
            version=version,
            bid_text=chapters_text,
            selection_version=sel_ver,
            explicit=explicit,
            updated_at=updated_at,
        )

    # 项目从未选稿：检查可用来源
    non_empty_docs = [d for d in bid_docs if (d.parsed_content or "").strip()]
    chapters_text, _ = _assemble_chapters_text(chapters)
    has_upload = bool(non_empty_docs)
    has_chapters = bool(chapters_text.strip())

    if has_upload and has_chapters:
        raise BidSourceError(
            "项目同时存在外部上传定稿与站内章节且尚未指定审查定稿来源，请先通过选稿接口显式选择审查来源。",
            code="BID_SOURCE_AMBIGUOUS",
            status_code=409,
            selected=None,
            available=available,
        )

    if has_upload:
        doc = non_empty_docs[0]
        doc_text = doc.parsed_content or ""
        sha = compute_content_sha256(doc_text)
        version = build_bid_source_version("upload", sha, document_id=str(doc.id))
        now_iso = datetime.now(timezone.utc).isoformat()
        if persist_auto:
            entry = bind_uploaded_bid_document(project, doc, bid_text=doc_text, explicit=False)
            await db.flush()
            now_iso = entry["updated_at"]
            sel_ver = entry["selection_version"]
        else:
            sel_ver = 1
        return ResolvedBidSource(
            source="upload",
            document_id=str(doc.id),
            filename=doc.original_name or "上传投标定稿",
            content_sha256=sha,
            version=version,
            bid_text=doc_text,
            selection_version=sel_ver,
            explicit=False,
            updated_at=now_iso,
        )

    if has_chapters:
        sha = compute_content_sha256(chapters_text)
        version = build_bid_source_version("chapters", sha)
        now_iso = datetime.now(timezone.utc).isoformat()
        if persist_auto:
            entry = {
                "source": "chapters",
                "document_id": None,
                "filename": "站内生成章节",
                "content_sha256": sha,
                "version": version,
                "selection_version": 1,
                "text_length": len(chapters_text),
                "explicit": False,
                "updated_at": now_iso,
            }
            _write_project_bid_source_config(project, entry)
            await db.flush()
        return ResolvedBidSource(
            source="chapters",
            document_id=None,
            filename="站内生成章节",
            content_sha256=sha,
            version=version,
            bid_text=chapters_text,
            selection_version=1,
            explicit=False,
            updated_at=now_iso,
        )

    raise BidSourceError(
        "投标文件内容为空，请先在「投标生成」编写章节或上传外部投标定稿",
        code="BID_SOURCE_EMPTY",
        status_code=400,
        selected=None,
        available=available,
    )


async def inspect_project_bid_source(
    db: AsyncSession,
    project: Project,
) -> dict[str, Any]:
    """只读检查项目当前选稿状态（供 GET /api/check/bid-source/{project_id} 及前端展示使用）。"""
    bid_docs, chapters = await _load_project_sources(db, str(project.id))
    available = _build_available_summary(bid_docs, chapters)
    stored = _stored_bid_source(project)

    try:
        resolved = await resolve_project_bid_source(db, project, persist_auto=False)
        return {
            "project_id": str(project.id),
            "status": "valid",
            "code": None,
            "error": None,
            "selected": stored,
            "effective": resolved.to_snapshot(),
            "auto_detected": stored is None,
            "available": available,
        }
    except BidSourceError as exc:
        status = (
            "empty"
            if exc.code == "BID_SOURCE_EMPTY"
            else ("ambiguous" if exc.code == "BID_SOURCE_AMBIGUOUS" else "invalid")
        )
        return {
            "project_id": str(project.id),
            "status": status,
            "code": exc.code,
            "error": exc.message,
            "selected": stored,
            "effective": None,
            "auto_detected": False,
            "available": available,
        }
