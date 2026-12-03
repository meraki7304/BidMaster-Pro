"""模板智能填充会话编排服务：文件校验、用户目录隔离、持久化与原格式重导出。"""
from __future__ import annotations

import asyncio
import io
import json
import logging
import re
import shutil
import uuid
import zipfile
from datetime import datetime
from pathlib import Path
from typing import Any

from fastapi import HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from core.settings import get_settings
from services.template_filler.matcher import match_template_slots, refill_template_slots
from services.template_filler.models import FilledField
from services.template_filler.parser import parse_docx_template
from services.template_filler.writer import write_filled_docx

logger = logging.getLogger(__name__)

MAX_TEMPLATE_FILE_BYTES = 50 * 1024 * 1024  # 50MB
MAX_SESSION_VERSIONS = 20
_DOCX_ZIP_MAGICS: tuple[bytes, ...] = (b"PK\x03\x04", b"PK\x05\x06", b"PK\x07\x08")
_SESSION_ID_RE = re.compile(r"^tf_[a-f0-9]{16}$")


def get_template_filler_root(*, ensure: bool = False) -> Path:
    root = (get_settings().get_uploads_dir() / "template_filler").resolve()
    if ensure:
        root.mkdir(parents=True, exist_ok=True)
    return root


def clean_user_id_segment(user_id: str) -> str:
    uid = str(user_id or "").strip()
    if (
        not uid
        or "/" in uid
        or "\\" in uid
        or ".." in uid
        or uid in (".", "..")
        or "\x00" in uid
    ):
        raise HTTPException(status_code=400, detail="非法用户标识")
    return uid


def validate_session_id(session_id: str) -> str:
    sid = str(session_id or "").strip()
    if not _SESSION_ID_RE.match(sid):
        raise HTTPException(status_code=400, detail="无效的填充会话编号（session_id 格式非法）")
    return sid


def get_user_sessions_root(user_id: str, *, ensure: bool = False) -> Path:
    base = get_template_filler_root(ensure=ensure)
    safe_uid = clean_user_id_segment(user_id)
    target = (base / safe_uid).resolve()
    try:
        target.relative_to(base)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="非法用户会话目录") from exc
    if ensure:
        target.mkdir(parents=True, exist_ok=True)
    return target


def validate_docx_bytes(filename: str | None, content: bytes) -> str:
    """严格校验上传的 .docx 模板：扩展名、大小上限、ZIP 魔数及 word/document.xml 结构。"""
    raw_name = (filename or "").strip()
    clean_name = Path(raw_name).name if raw_name else ""
    ext = Path(clean_name).suffix.lower() if clean_name else ""
    if ext != ".docx":
        raise HTTPException(
            status_code=400,
            detail="仅支持 .docx 格式模板文件（Word 2007+），请将 .doc/.wps/.pdf 等文件另存为 .docx 后再上传",
        )
    if not content:
        raise HTTPException(status_code=400, detail="上传的模板文件内容为空")
    if len(content) > MAX_TEMPLATE_FILE_BYTES:
        raise HTTPException(
            status_code=413,
            detail=f"模板文件大小超过限制（最大 {MAX_TEMPLATE_FILE_BYTES // 1024 // 1024}MB）",
        )
    if len(content) < 4 or content[:4] not in _DOCX_ZIP_MAGICS:
        raise HTTPException(
            status_code=400,
            detail="上传的文件不是有效的 .docx 文档（文件头校验失败，可能已损坏或仅修改了扩展名）",
        )
    try:
        with zipfile.ZipFile(io.BytesIO(content)) as zf:
            names = set(zf.namelist())
            if "word/document.xml" not in names:
                raise HTTPException(
                    status_code=400,
                    detail="上传的压缩包缺少 Word 正文结构（word/document.xml），请确认文件为有效 .docx 文档",
                )
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(
            status_code=400,
            detail="无法解析 .docx 模板文件，文件可能已损坏或受密码加密保护",
        ) from exc
    return clean_name or "模板.docx"


def build_output_filename(original_filename: str) -> str:
    clean = Path(original_filename or "模板.docx").name
    stem = Path(clean).stem or "模板"
    stem = re.sub(r'[\\/:*?"<>|\r\n]+', "_", stem).strip("._ ") or "模板"
    return f"{stem}_已填充.docx"


def parse_kb_names_param(raw: str | None) -> list[str] | None:
    """解析表单参数 `kb_names`：
    - None 或空白字符串 -> None（表示检索全部可用知识库）
    - JSON 字符串数组（如 '["产品库","业绩库"]' 或 '[]'） -> list[str]
    - 逗号分隔字符串（兼容中英文逗号） -> list[str]
    """
    if raw is None:
        return None
    text = raw.strip()
    if not text:
        return None
    if text.startswith("["):
        try:
            parsed = json.loads(text)
            if isinstance(parsed, list):
                return [str(item).strip() for item in parsed if str(item or "").strip()]
        except json.JSONDecodeError:
            pass
    parts = [p.strip() for p in re.split(r"[,，;；]+", text) if p.strip()]
    return parts if parts else None


def _compute_summary(fields: list[FilledField]) -> dict[str, int]:
    total = len(fields)
    filled = sum(1 for f in fields if f.status == "filled" and str(f.filled_value or "").strip())
    return {
        "total_fields": total,
        "filled_count": filled,
        "unfilled_count": max(0, total - filled),
    }


def _build_values_snapshot(fields: list[FilledField]) -> dict[str, str]:
    return {f.field_id: str(f.filled_value or "") for f in fields}


def _build_fields_meta_snapshot(fields: list[FilledField]) -> dict[str, dict[str, str]]:
    return {
        f.field_id: {
            "status": f.status,
            "source": str(f.source or ""),
            "evidence": str(f.evidence or ""),
        }
        for f in fields
    }


def _format_field_preview(
    fields: list[FilledField],
    field_ids: list[str],
    limit: int = 3,
) -> str:
    label_by_id = {f.field_id: (f.label or f.field_id) for f in fields}
    labels = [label_by_id.get(fid, fid) for fid in field_ids]
    if not labels:
        return ""
    if len(labels) <= limit:
        return "、".join(labels)
    return f"{'、'.join(labels[:limit])} 等 {len(labels)} 项"


def _to_public_version(entry: dict[str, Any]) -> dict[str, Any]:
    raw_source = str(entry.get("source") or "initial")
    if raw_source not in ("initial", "manual_edit", "ai_refill"):
        raw_source = "manual_edit"
    vals = entry.get("values_snapshot")
    values_snapshot = (
        {str(k): str(v or "") for k, v in vals.items()} if isinstance(vals, dict) else {}
    )
    total = int(entry.get("total_fields") or len(values_snapshot))
    filled = int(
        entry.get("filled_count")
        if entry.get("filled_count") is not None
        else sum(1 for v in values_snapshot.values() if str(v or "").strip())
    )
    return {
        "version_id": str(entry.get("version_id") or ""),
        "version_no": int(entry.get("version_no") or 1),
        "source": raw_source,
        "note": str(entry.get("note") or ""),
        "changed_field_ids": [str(x) for x in (entry.get("changed_field_ids") or [])],
        "changed_field_labels": [str(x) for x in (entry.get("changed_field_labels") or [])],
        "values_snapshot": values_snapshot,
        "filled_count": filled,
        "total_fields": total,
        "created_at": str(entry.get("created_at") or ""),
    }


def _append_version(
    meta: dict[str, Any],
    *,
    fields: list[FilledField],
    source: str,
    note: str,
    changed_field_ids: list[str],
    created_at: str | None = None,
    preserve_version_id: str | None = None,
) -> dict[str, Any]:
    """向会话元数据追加一轮版本快照（最多保留最近 MAX_SESSION_VERSIONS 轮）。"""
    versions: list[dict[str, Any]] = list(meta.get("versions") or [])
    prev_max_no = max((int(v.get("version_no") or 0) for v in versions), default=0)
    next_no = max(int(meta.get("version_counter") or 0), prev_max_no) + 1
    version_id = f"v{next_no}_{uuid.uuid4().hex[:8]}"

    label_by_id = {f.field_id: (f.label or f.field_id) for f in fields}
    unique_changed = list(dict.fromkeys(str(fid) for fid in changed_field_ids if str(fid)))
    summary = _compute_summary(fields)

    entry: dict[str, Any] = {
        "version_id": version_id,
        "version_no": next_no,
        "source": source,
        "note": note,
        "changed_field_ids": unique_changed,
        "changed_field_labels": [label_by_id.get(fid, fid) for fid in unique_changed],
        "values_snapshot": _build_values_snapshot(fields),
        "fields_meta_snapshot": _build_fields_meta_snapshot(fields),
        "filled_count": summary["filled_count"],
        "total_fields": summary["total_fields"],
        "created_at": created_at or datetime.now().isoformat(),
    }
    versions.append(entry)

    while len(versions) > MAX_SESSION_VERSIONS:
        drop_idx = 0
        if (
            preserve_version_id
            and str(versions[0].get("version_id") or "") == preserve_version_id
            and len(versions) > 1
        ):
            drop_idx = 1
        versions.pop(drop_idx)

    meta["versions"] = versions
    meta["version_counter"] = next_no
    meta["current_version_id"] = version_id
    meta["current_version_no"] = next_no
    return entry


def _ensure_session_versions(meta: dict[str, Any], fields: list[FilledField]) -> bool:
    """兼容旧版无 versions 字段的会话，惰性补齐第 1 轮快照。"""
    versions = meta.get("versions")
    if isinstance(versions, list) and versions:
        cur_id = str(meta.get("current_version_id") or "")
        matched = next((v for v in versions if str(v.get("version_id") or "") == cur_id), None)
        if matched is None:
            latest = versions[-1]
            meta["current_version_id"] = str(latest.get("version_id") or "")
            meta["current_version_no"] = int(latest.get("version_no") or len(versions))
            return True
        if not meta.get("current_version_no"):
            meta["current_version_no"] = int(matched.get("version_no") or 1)
            return True
        return False

    summary = _compute_summary(fields)
    filled_ids = [
        f.field_id for f in fields if f.status == "filled" and str(f.filled_value or "").strip()
    ]
    _append_version(
        meta,
        fields=fields,
        source="initial",
        note=f"初始智能填充（已补充 {summary['filled_count']}/{summary['total_fields']} 项）",
        changed_field_ids=filled_ids,
        created_at=str(meta.get("created_at") or datetime.now().isoformat()),
    )
    return True


def _write_meta_json(meta_path: Path, meta: dict[str, Any]) -> None:
    tmp_path = meta_path.with_suffix(".tmp.json")
    tmp_path.write_text(
        json.dumps(meta, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    tmp_path.replace(meta_path)


def _validate_version_id(version_id: str) -> str:
    vid = str(version_id or "").strip()
    if (
        not vid
        or len(vid) > 64
        or "/" in vid
        or "\\" in vid
        or ".." in vid
        or "\x00" in vid
    ):
        raise HTTPException(status_code=400, detail="无效的历史版本编号")
    return vid


def _build_public_response(
    *,
    session_id: str,
    original_filename: str,
    output_filename: str,
    fields: list[FilledField],
    meta: dict[str, Any] | None = None,
    refilled_field_ids: list[str] | None = None,
    locked_field_count: int = 0,
) -> dict[str, Any]:
    versions_raw = list((meta or {}).get("versions") or [])
    public_versions = [_to_public_version(v) for v in versions_raw]
    cur_vid = str(
        (meta or {}).get("current_version_id")
        or (public_versions[-1]["version_id"] if public_versions else "")
    )
    cur_vno = int(
        (meta or {}).get("current_version_no")
        or (public_versions[-1]["version_no"] if public_versions else 1)
    )
    return {
        "session_id": session_id,
        "original_filename": original_filename,
        "output_filename": output_filename,
        "summary": _compute_summary(fields),
        "fields": [f.to_public_dict() for f in fields],
        "current_version_id": cur_vid,
        "current_version_no": cur_vno,
        "version_count": len(public_versions),
        "versions": public_versions,
        "refilled_field_ids": list(refilled_field_ids or []),
        "locked_field_count": int(locked_field_count or 0),
    }


def _resolve_user_session_dir(user_id: str, session_id: str) -> Path:
    """解析并严格鉴权目标会话目录：跨用户访问明确返回 403，不存在返回 404。"""
    sid = validate_session_id(session_id)
    base_root = get_template_filler_root(ensure=False)
    user_root = get_user_sessions_root(user_id, ensure=False)
    candidate = (user_root / sid).resolve()
    try:
        candidate.relative_to(user_root)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="非法会话路径") from exc

    meta_file = candidate / "meta.json"
    if candidate.is_dir() and meta_file.is_file():
        try:
            meta = json.loads(meta_file.read_text(encoding="utf-8"))
        except Exception as exc:
            raise HTTPException(status_code=500, detail="会话元数据已损坏") from exc
        if str(meta.get("owner_id") or "") != str(user_id):
            raise HTTPException(status_code=403, detail="无权访问他人的模板填充会话")
        return candidate

    # 检查该 session_id 是否归属其他用户（严格防跨用户越权访问）
    if base_root.is_dir():
        for child in base_root.iterdir():
            if not child.is_dir() or child.name == user_root.name:
                continue
            other_dir = (child / sid).resolve()
            try:
                other_dir.relative_to(base_root)
            except ValueError:
                continue
            if (other_dir / "meta.json").is_file():
                raise HTTPException(status_code=403, detail="无权访问他人的模板填充会话")

    raise HTTPException(status_code=404, detail="填充会话不存在或已过期，请重新上传模板")


async def analyze_and_fill_template(
    *,
    filename: str | None,
    content: bytes,
    user_id: str,
    db: AsyncSession,
    kb_names_raw: str | None = None,
    extra_instruction: str | None = None,
    allow_sensitive: bool = True,
) -> dict[str, Any]:
    """上传 Word 模板 -> 解析槽位 -> 多源匹配 -> 无损回写 -> 保存会话并返回结果。"""
    original_filename = validate_docx_bytes(filename, content)
    output_filename = build_output_filename(original_filename)
    kb_names = parse_kb_names_param(kb_names_raw)

    session_id = f"tf_{uuid.uuid4().hex[:16]}"
    user_root = get_user_sessions_root(user_id, ensure=True)
    session_dir = (user_root / session_id).resolve()
    try:
        session_dir.relative_to(user_root)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="非法会话目录") from exc
    session_dir.mkdir(parents=True, exist_ok=True)

    original_path = session_dir / "original.docx"
    filled_path = session_dir / "filled.docx"
    meta_path = session_dir / "meta.json"

    try:
        original_path.write_bytes(content)

        # 1. 无损槽位解析
        try:
            slots = await asyncio.to_thread(parse_docx_template, original_path)
        except Exception as exc:
            logger.warning("解析 .docx 模板失败 [%s]: %s", original_filename, exc)
            raise HTTPException(
                status_code=400,
                detail="无法解析该 Word 模板文件，请确认文件未损坏且为标准 .docx 文档",
            ) from exc

        # 2. 两级多源匹配（本地企业档案优先 + 知识库 RAG & LLM 零幻觉抽取）
        fields = await match_template_slots(
            slots,
            db=db,
            kb_names=kb_names,
            extra_instruction=extra_instruction,
            allow_sensitive=allow_sensitive,
        )

        # 3. 基于原始模板副本 100% 原格式无损回写
        await asyncio.to_thread(write_filled_docx, original_path, filled_path, fields)

        # 4. 持久化会话元数据与初始版本 v1（供后续 apply-edits / refill-fields / restore / download 使用）
        now_iso = datetime.now().isoformat()
        summary = _compute_summary(fields)
        meta_payload: dict[str, Any] = {
            "session_id": session_id,
            "owner_id": str(user_id),
            "original_filename": original_filename,
            "output_filename": output_filename,
            "kb_names": kb_names,
            "extra_instruction": (extra_instruction or "").strip(),
            "created_at": now_iso,
            "updated_at": now_iso,
            "fields": [f.to_storage_dict() for f in fields],
            "versions": [],
            "version_counter": 0,
            "current_version_id": "",
            "current_version_no": 1,
        }
        initial_filled_ids = [
            f.field_id
            for f in fields
            if f.status == "filled" and str(f.filled_value or "").strip()
        ]
        _append_version(
            meta_payload,
            fields=fields,
            source="initial",
            note=f"初始智能填充（已补充 {summary['filled_count']}/{summary['total_fields']} 项）",
            changed_field_ids=initial_filled_ids,
            created_at=now_iso,
        )
        _write_meta_json(meta_path, meta_payload)

        return _build_public_response(
            session_id=session_id,
            original_filename=original_filename,
            output_filename=output_filename,
            fields=fields,
            meta=meta_payload,
        )
    except HTTPException:
        shutil.rmtree(session_dir, ignore_errors=True)
        raise
    except Exception:
        shutil.rmtree(session_dir, ignore_errors=True)
        raise


def _apply_manual_updates_to_fields(
    fields: list[FilledField],
    updates: dict[str, str] | None,
) -> list[str]:
    """将人工编辑字典原地合并到字段列表，返回真实发生值变化的 field_id 列表。"""
    clean_updates = updates if isinstance(updates, dict) else {}
    changed_ids: list[str] = []
    for fld in fields:
        if fld.field_id not in clean_updates:
            continue
        new_val = str(clean_updates[fld.field_id] or "").strip()
        old_val = str(fld.filled_value or "").strip()
        if new_val == old_val:
            continue
        fld.filled_value = new_val
        if new_val:
            fld.status = "filled"
            fld.source = "人工编辑"
            fld.evidence = "用户手动修改/补填"
        else:
            fld.status = "unfilled"
            fld.source = ""
            fld.evidence = ""
        changed_ids.append(fld.field_id)
    return changed_ids


async def apply_template_edits(
    *,
    session_id: str,
    updates: dict[str, str],
    user_id: str,
) -> dict[str, Any]:
    """合并用户手动修改/补填的字段值，自动记录版本快照并无损重生成 .docx。"""
    session_dir = _resolve_user_session_dir(user_id, session_id)
    original_path = session_dir / "original.docx"
    filled_path = session_dir / "filled.docx"
    meta_path = session_dir / "meta.json"

    if not original_path.is_file():
        raise HTTPException(status_code=404, detail="原始模板文件已丢失，请重新上传")

    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    fields = [FilledField.from_storage_dict(item) for item in (meta.get("fields") or [])]
    _ensure_session_versions(meta, fields)

    changed_field_ids = _apply_manual_updates_to_fields(fields, updates)

    # 始终基于 original.docx 原位重生成，避免多次写入污染排版
    await asyncio.to_thread(write_filled_docx, original_path, filled_path, fields)

    now_iso = datetime.now().isoformat()
    if changed_field_ids:
        preview = _format_field_preview(fields, changed_field_ids)
        _append_version(
            meta,
            fields=fields,
            source="manual_edit",
            note=f"人工编辑 {len(changed_field_ids)} 项：{preview}",
            changed_field_ids=changed_field_ids,
            created_at=now_iso,
        )

    meta["updated_at"] = now_iso
    meta["fields"] = [f.to_storage_dict() for f in fields]
    _write_meta_json(meta_path, meta)

    return _build_public_response(
        session_id=str(meta.get("session_id") or session_id),
        original_filename=str(meta.get("original_filename") or "模板.docx"),
        output_filename=str(meta.get("output_filename") or "模板_已填充.docx"),
        fields=fields,
        meta=meta,
    )


async def refill_template_fields(
    *,
    session_id: str,
    field_ids: list[str],
    instruction: str = "",
    kb_names: list[str] | None = None,
    current_values: dict[str, str] | None = None,
    user_id: str,
    db: AsyncSession,
    allow_sensitive: bool = True,
) -> dict[str, Any]:
    """仅对指定 `field_ids` 执行 AI 定向优化重填，锁定其余所有字段 100% 不动并保存新版本快照。"""
    session_dir = _resolve_user_session_dir(user_id, session_id)
    original_path = session_dir / "original.docx"
    filled_path = session_dir / "filled.docx"
    meta_path = session_dir / "meta.json"

    if not original_path.is_file():
        raise HTTPException(status_code=404, detail="原始模板文件已丢失，请重新上传")

    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    fields = [FilledField.from_storage_dict(item) for item in (meta.get("fields") or [])]
    _ensure_session_versions(meta, fields)

    requested_ids = list(
        dict.fromkeys(str(fid or "").strip() for fid in (field_ids or []) if str(fid or "").strip())
    )
    if not requested_ids:
        raise HTTPException(status_code=400, detail="请至少选择一个需要 AI 优化重填的字段")

    field_by_id = {f.field_id: f for f in fields}
    valid_target_ids = [fid for fid in requested_ids if fid in field_by_id]
    if not valid_target_ids:
        raise HTTPException(status_code=400, detail="指定的字段编号在当前填充会话中不存在")
    target_id_set = set(valid_target_ids)

    # 1. 先同步锁定前端未保存的最新人工修改值（确保非目标字段的手改值 100% 保留，目标字段也能基于最新值继续优化）
    synced_changed_ids = _apply_manual_updates_to_fields(fields, current_values)
    locked_manual_synced = [fid for fid in synced_changed_ids if fid not in target_id_set]

    # 2. 解析知识库范围：显式传入则优先采用（含空列表 []），未传则沿用会话初始配置
    if kb_names is not None:
        effective_kb_names: list[str] | None = [
            str(n).strip() for n in kb_names if str(n or "").strip()
        ]
    else:
        saved_kbs = meta.get("kb_names")
        effective_kb_names = list(saved_kbs) if isinstance(saved_kbs, list) else None

    target_fields = [field_by_id[fid] for fid in valid_target_ids]
    locked_fields = [f for f in fields if f.field_id not in target_id_set]
    before_ai_values = {fid: str(field_by_id[fid].filled_value or "").strip() for fid in valid_target_ids}

    # 3. 仅对目标字段执行 AI 定向优化/重填（敏感字段受 allow_sensitive 保护且绝不外发 LLM）
    ai_updates = await refill_template_slots(
        target_fields,
        locked_fields=locked_fields,
        db=db,
        kb_names=effective_kb_names,
        instruction=instruction,
        allow_sensitive=allow_sensitive,
    )

    # 4. 严格只写回 target_id_set 中的字段；其余字段 100% 锁定不动
    ai_changed_ids: list[str] = []
    for fid in valid_target_ids:
        hit = ai_updates.get(fid)
        if hit is None:
            continue
        new_val, src, ev = hit
        clean_val = str(new_val or "").strip()
        if not clean_val:
            continue
        fld = field_by_id[fid]
        if clean_val != before_ai_values[fid] or fld.status != "filled":
            fld.filled_value = clean_val
            fld.status = "filled"
            fld.source = src or "AI定向优化"
            fld.evidence = ev or "AI 定向优化"
            ai_changed_ids.append(fid)

    # 5. 基于原始模板副本无损重生成输出 .docx
    await asyncio.to_thread(write_filled_docx, original_path, filled_path, fields)

    now_iso = datetime.now().isoformat()
    clean_instr = (instruction or "").strip()
    if ai_changed_ids:
        preview = _format_field_preview(fields, ai_changed_ids)
        instr_brief = (
            f"（指令：{clean_instr[:28]}{'…' if len(clean_instr) > 28 else ''}）"
            if clean_instr
            else ""
        )
        note = f"AI 定向优化 {len(ai_changed_ids)} 项：{preview}{instr_brief}"
        if locked_manual_synced:
            note += f"；同步锁定 {len(locked_manual_synced)} 项人工修改"
        _append_version(
            meta,
            fields=fields,
            source="ai_refill",
            note=note,
            changed_field_ids=[*ai_changed_ids, *locked_manual_synced],
            created_at=now_iso,
        )
    elif locked_manual_synced:
        preview = _format_field_preview(fields, locked_manual_synced)
        _append_version(
            meta,
            fields=fields,
            source="manual_edit",
            note=f"同步锁定 {len(locked_manual_synced)} 项人工修改：{preview}",
            changed_field_ids=locked_manual_synced,
            created_at=now_iso,
        )

    meta["updated_at"] = now_iso
    meta["fields"] = [f.to_storage_dict() for f in fields]
    _write_meta_json(meta_path, meta)

    return _build_public_response(
        session_id=str(meta.get("session_id") or session_id),
        original_filename=str(meta.get("original_filename") or "模板.docx"),
        output_filename=str(meta.get("output_filename") or "模板_已填充.docx"),
        fields=fields,
        meta=meta,
        refilled_field_ids=ai_changed_ids,
        locked_field_count=len(locked_fields),
    )


def list_session_versions(
    *,
    session_id: str,
    user_id: str,
) -> dict[str, Any]:
    """查询指定填充会话的历史版本栈（校验用户归属）。"""
    session_dir = _resolve_user_session_dir(user_id, session_id)
    meta_path = session_dir / "meta.json"
    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    fields = [FilledField.from_storage_dict(item) for item in (meta.get("fields") or [])]

    if _ensure_session_versions(meta, fields):
        _write_meta_json(meta_path, meta)

    versions_raw = list(meta.get("versions") or [])
    public_versions = [_to_public_version(v) for v in versions_raw]
    cur_vid = str(
        meta.get("current_version_id")
        or (public_versions[-1]["version_id"] if public_versions else "")
    )
    cur_vno = int(
        meta.get("current_version_no")
        or (public_versions[-1]["version_no"] if public_versions else 1)
    )
    return {
        "session_id": str(meta.get("session_id") or session_id),
        "current_version_id": cur_vid,
        "current_version_no": cur_vno,
        "version_count": len(public_versions),
        "versions": public_versions,
    }


async def restore_session_version(
    *,
    session_id: str,
    version_id: str,
    user_id: str,
    current_values: dict[str, str] | None = None,
) -> dict[str, Any]:
    """一键回退到指定历史版本：回退前自动保护当前未保存/当前轮状态，回退后立即重生成 .docx。"""
    session_dir = _resolve_user_session_dir(user_id, session_id)
    vid = _validate_version_id(version_id)
    original_path = session_dir / "original.docx"
    filled_path = session_dir / "filled.docx"
    meta_path = session_dir / "meta.json"

    if not original_path.is_file():
        raise HTTPException(status_code=404, detail="原始模板文件已丢失，请重新上传")

    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    fields = [FilledField.from_storage_dict(item) for item in (meta.get("fields") or [])]
    _ensure_session_versions(meta, fields)

    versions: list[dict[str, Any]] = list(meta.get("versions") or [])
    target_version = next(
        (v for v in versions if str(v.get("version_id") or "") == vid),
        None,
    )
    if target_version is None:
        raise HTTPException(status_code=404, detail="指定的历史版本不存在或已被清理")

    now_iso = datetime.now().isoformat()

    # 1. 回退前自动保护：优先保存前端尚未应用的本地修改；否则若当前状态未入栈则自动补存当前轮快照
    unsaved_fields = [FilledField.from_storage_dict(f.to_storage_dict()) for f in fields]
    unsaved_changed_ids = _apply_manual_updates_to_fields(unsaved_fields, current_values)
    if unsaved_changed_ids:
        preview = _format_field_preview(unsaved_fields, unsaved_changed_ids)
        _append_version(
            meta,
            fields=unsaved_fields,
            source="manual_edit",
            note=f"回退前自动保护未保存修改（{len(unsaved_changed_ids)} 项：{preview}）",
            changed_field_ids=unsaved_changed_ids,
            created_at=now_iso,
            preserve_version_id=vid,
        )
    else:
        current_snap = _build_values_snapshot(fields)
        cur_vid = str(meta.get("current_version_id") or "")
        active_ver = next(
            (v for v in (meta.get("versions") or []) if str(v.get("version_id") or "") == cur_vid),
            None,
        )
        active_snap = dict(active_ver.get("values_snapshot") or {}) if active_ver else {}
        if active_ver is None or active_snap != current_snap:
            diff_ids = [
                fid
                for fid, val in current_snap.items()
                if str(active_snap.get(fid, "") or "") != val
            ]
            _append_version(
                meta,
                fields=fields,
                source="manual_edit",
                note="回退前自动保护当前轮状态",
                changed_field_ids=diff_ids,
                created_at=now_iso,
                preserve_version_id=vid,
            )

    # 2. 按目标版本快照恢复全部字段值与来源元数据
    val_snap = dict(target_version.get("values_snapshot") or {})
    meta_snap = dict(target_version.get("fields_meta_snapshot") or {})
    for fld in fields:
        restored_val = str(val_snap.get(fld.field_id, "") or "")
        fld.filled_value = restored_val
        fm = meta_snap.get(fld.field_id)
        if isinstance(fm, dict):
            raw_status = str(fm.get("status") or "")
            if restored_val.strip() and (raw_status == "filled" or not raw_status):
                fld.status = "filled"
                fld.source = str(fm.get("source") or "")
                fld.evidence = str(fm.get("evidence") or "")
            elif restored_val.strip():
                fld.status = "filled"
                fld.source = str(fm.get("source") or "版本恢复")
                fld.evidence = str(fm.get("evidence") or "")
            else:
                fld.status = "unfilled"
                fld.source = ""
                fld.evidence = ""
        else:
            if restored_val.strip():
                fld.status = "filled"
                fld.source = fld.source or "版本恢复"
            else:
                fld.status = "unfilled"
                fld.source = ""
                fld.evidence = ""

    # 3. 基于 original.docx 立即无损重生成对应版本 .docx 供即刻下载
    await asyncio.to_thread(write_filled_docx, original_path, filled_path, fields)

    meta["fields"] = [f.to_storage_dict() for f in fields]
    meta["current_version_id"] = str(target_version.get("version_id") or vid)
    meta["current_version_no"] = int(target_version.get("version_no") or 1)
    meta["updated_at"] = now_iso
    _write_meta_json(meta_path, meta)

    return _build_public_response(
        session_id=str(meta.get("session_id") or session_id),
        original_filename=str(meta.get("original_filename") or "模板.docx"),
        output_filename=str(meta.get("output_filename") or "模板_已填充.docx"),
        fields=fields,
        meta=meta,
    )


def resolve_download_docx(
    *,
    session_id: str,
    user_id: str,
) -> tuple[Path, str]:
    """校验归属后返回填充完成的 `.docx` 文件路径及建议下载文件名。"""
    session_dir = _resolve_user_session_dir(user_id, session_id)
    filled_path = session_dir / "filled.docx"
    meta_path = session_dir / "meta.json"
    if not filled_path.is_file():
        raise HTTPException(status_code=404, detail="已填充文档不存在或已过期")
    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    output_filename = str(meta.get("output_filename") or "模板_已填充.docx")
    return filled_path, output_filename
