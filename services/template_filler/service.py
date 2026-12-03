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
from services.template_filler.matcher import match_template_slots
from services.template_filler.models import FilledField
from services.template_filler.parser import parse_docx_template
from services.template_filler.writer import write_filled_docx

logger = logging.getLogger(__name__)

MAX_TEMPLATE_FILE_BYTES = 50 * 1024 * 1024  # 50MB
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


def _build_public_response(
    *,
    session_id: str,
    original_filename: str,
    output_filename: str,
    fields: list[FilledField],
) -> dict[str, Any]:
    return {
        "session_id": session_id,
        "original_filename": original_filename,
        "output_filename": output_filename,
        "summary": _compute_summary(fields),
        "fields": [f.to_public_dict() for f in fields],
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

        # 4. 持久化会话元数据（供后续 apply-edits 与 download 使用）
        now_iso = datetime.now().isoformat()
        meta_payload = {
            "session_id": session_id,
            "owner_id": str(user_id),
            "original_filename": original_filename,
            "output_filename": output_filename,
            "kb_names": kb_names,
            "created_at": now_iso,
            "updated_at": now_iso,
            "fields": [f.to_storage_dict() for f in fields],
        }
        meta_path.write_text(
            json.dumps(meta_payload, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )

        return _build_public_response(
            session_id=session_id,
            original_filename=original_filename,
            output_filename=output_filename,
            fields=fields,
        )
    except HTTPException:
        shutil.rmtree(session_dir, ignore_errors=True)
        raise
    except Exception:
        shutil.rmtree(session_dir, ignore_errors=True)
        raise


async def apply_template_edits(
    *,
    session_id: str,
    updates: dict[str, str],
    user_id: str,
) -> dict[str, Any]:
    """合并用户手动修改/补填的字段值，基于原始模板副本重新生成 .docx 并返回最新状态。"""
    session_dir = _resolve_user_session_dir(user_id, session_id)
    original_path = session_dir / "original.docx"
    filled_path = session_dir / "filled.docx"
    meta_path = session_dir / "meta.json"

    if not original_path.is_file():
        raise HTTPException(status_code=404, detail="原始模板文件已丢失，请重新上传")

    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    fields = [FilledField.from_storage_dict(item) for item in (meta.get("fields") or [])]

    clean_updates = updates if isinstance(updates, dict) else {}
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

    # 始终基于 original.docx 原位重生成，避免多次写入污染排版
    await asyncio.to_thread(write_filled_docx, original_path, filled_path, fields)

    meta["updated_at"] = datetime.now().isoformat()
    meta["fields"] = [f.to_storage_dict() for f in fields]
    meta_path.write_text(
        json.dumps(meta, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )

    return _build_public_response(
        session_id=str(meta.get("session_id") or session_id),
        original_filename=str(meta.get("original_filename") or "模板.docx"),
        output_filename=str(meta.get("output_filename") or "模板_已填充.docx"),
        fields=fields,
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
