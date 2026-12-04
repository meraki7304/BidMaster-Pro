from __future__ import annotations

import asyncio
import base64
import copy
import hashlib
import io
from dataclasses import dataclass, field
import json
import logging
import os
import re
import time
import weakref
from datetime import datetime
from pathlib import Path
from typing import Any
from uuid import uuid4

from fastapi import APIRouter, Body, Depends, HTTPException, Query
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select

from services.database import get_db
from services.middleware.rbac_middleware import (
    get_current_user,
    has_permission,
    load_project_with_access,
)
from services.models import Project, Document, Analysis, Outline, Chapter, ProjectStatus, User
from services.llm_factory import get_agent_llm, get_llm_gateway
from services.generate.persistence import (
    get_chapter_versions as _get_chapter_versions,
    get_outline_versions as _get_outline_versions,
    push_chapter_version as _push_chapter_version,
    reconcile_project_status_after_chapter_change as _reconcile_project_status,
    save_chapter_content as _persist_chapter_content,
    set_chapter_versions as _set_chapter_versions,
    sync_chapters_from_outline as _sync_chapters_from_outline,
    upsert_outline,
)
from core.settings import get_settings
from core.skill_engine.base import SkillContext
from core.task_manager import TaskManager, ensure_task_access

logger = logging.getLogger(__name__)
router = APIRouter(dependencies=[Depends(get_current_user)])


_MAX_ILLUSTRATION_VERSIONS = 5
_SAFE_ILLUSTRATION_VERSION_RE = re.compile(r"^[A-Za-z0-9_-]{4,64}$")

# 按事件循环隔离的 chapter_id 写锁表：避免跨测试 loop 绑定冲突，确保同章多小节/配图写回严格串行不丢稿
_CHAPTER_WRITE_LOCKS_BY_LOOP: weakref.WeakKeyDictionary[
    asyncio.AbstractEventLoop, dict[str, asyncio.Lock]
] = weakref.WeakKeyDictionary()
# 同步执行中的整章生成 / 单小节生成互斥登记表
_ACTIVE_CHAPTER_SYNC_GEN: set[str] = set()
_ACTIVE_SUBSECTION_SYNC_GEN: set[tuple[str, str]] = set()


def _get_chapter_write_lock(chapter_id: str) -> asyncio.Lock:
    loop = asyncio.get_running_loop()
    locks = _CHAPTER_WRITE_LOCKS_BY_LOOP.get(loop)
    if locks is None:
        locks = {}
        _CHAPTER_WRITE_LOCKS_BY_LOOP[loop] = locks
    key = str(chapter_id)
    lock = locks.get(key)
    if lock is None:
        lock = asyncio.Lock()
        locks[key] = lock
    return lock


def _chapter_illustration_path(project_id: str, chapter_id: str) -> Path:
    return get_settings().get_projects_dir() / project_id / "illustrations" / f"{chapter_id}.png"


def _chapter_illustration_versions_dir(project_id: str, chapter_id: str) -> Path:
    return get_settings().get_projects_dir() / project_id / "illustrations" / f"{chapter_id}_versions"


def _chapter_illustration_version_path(
    project_id: str,
    chapter_id: str,
    version_id: str,
) -> Path | None:
    vid = str(version_id or "").strip()
    if not vid or not _SAFE_ILLUSTRATION_VERSION_RE.fullmatch(vid):
        return None
    return _chapter_illustration_versions_dir(project_id, chapter_id) / f"{vid}.png"


def _atomic_write_bytes(path: Path, raw_bytes: bytes) -> None:
    """使用同目录临时文件 + os.replace 原子写入二进制文件，防半截损坏。"""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = path.parent / f".{path.name}.{uuid4().hex[:8]}.tmp"
    try:
        tmp_path.write_bytes(raw_bytes)
        os.replace(tmp_path, path)
    except Exception:
        try:
            tmp_path.unlink(missing_ok=True)
        except Exception:
            pass
        raise


def _compute_file_sha256(path: Path) -> str:
    if not path.is_file():
        return ""
    try:
        raw = path.read_bytes()
        return hashlib.sha256(raw).hexdigest() if raw else ""
    except Exception:
        return ""


def _get_chapter_illustration_versions(
    project: Project | None,
    project_id: str,
    chapter_id: str,
    *,
    include_data_url: bool = False,
) -> list[dict[str, Any]]:
    """读取章节持久配图历史版本（仅返回本地磁盘真实存在的图片，最新在前，最多 5 版）。"""
    if not project or not isinstance(project.config, dict):
        return []
    raw_map = project.config.get("chapter_illustration_versions")
    if not isinstance(raw_map, dict):
        return []
    raw_items = raw_map.get(str(chapter_id))
    if not isinstance(raw_items, list):
        return []

    active_sha = _compute_file_sha256(_chapter_illustration_path(project_id, chapter_id))
    result: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for item in raw_items:
        if not isinstance(item, dict):
            continue
        vid = str(item.get("version_id") or "").strip()
        if not vid or vid in seen_ids:
            continue
        vpath = _chapter_illustration_version_path(project_id, chapter_id, vid)
        if vpath is None or not vpath.is_file():
            continue
        try:
            raw = vpath.read_bytes()
        except Exception:
            continue
        if not raw:
            continue
        seen_ids.add(vid)
        item_sha = str(item.get("sha256") or "").strip() or hashlib.sha256(raw).hexdigest()
        entry: dict[str, Any] = {
            "version_id": vid,
            "prompt": str(item.get("prompt") or ""),
            "created_at": str(item.get("created_at") or ""),
            "is_current": bool(active_sha and item_sha == active_sha),
        }
        if include_data_url:
            entry["data_url"] = f"data:image/png;base64,{base64.b64encode(raw).decode('ascii')}"
        result.append(entry)
        if len(result) >= _MAX_ILLUSTRATION_VERSIONS:
            break
    return result


def _set_chapter_illustration_versions(
    project: Project,
    chapter_id: str,
    items: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """持久化章节配图版本元数据至 Project.config['chapter_illustration_versions'][chapter_id]（上限 5 版）。"""
    cfg = dict(project.config or {}) if isinstance(project.config, dict) else {}
    raw_map = cfg.get("chapter_illustration_versions")
    ver_map = dict(raw_map) if isinstance(raw_map, dict) else {}
    cleaned: list[dict[str, Any]] = []
    for item in items[:_MAX_ILLUSTRATION_VERSIONS]:
        if not isinstance(item, dict):
            continue
        vid = str(item.get("version_id") or "").strip()
        if not vid or not _SAFE_ILLUSTRATION_VERSION_RE.fullmatch(vid):
            continue
        entry: dict[str, Any] = {
            "version_id": vid,
            "prompt": str(item.get("prompt") or "")[:1000],
            "created_at": str(item.get("created_at") or datetime.now().isoformat(timespec="seconds")),
        }
        sha = str(item.get("sha256") or "").strip()
        if sha:
            entry["sha256"] = sha
        cleaned.append(entry)
    ver_map[str(chapter_id)] = cleaned
    cfg["chapter_illustration_versions"] = ver_map
    project.config = cfg
    return cleaned


def _prune_illustration_version_files(project_id: str, chapter_id: str, keep_ids: set[str]) -> None:
    """清理超出保留上限的历史配图磁盘文件，避免目录无限膨胀。"""
    vdir = _chapter_illustration_versions_dir(project_id, chapter_id)
    if not vdir.is_dir():
        return
    try:
        for fp in vdir.glob("*.png"):
            if fp.stem not in keep_ids:
                fp.unlink(missing_ok=True)
    except Exception as exc:
        logger.warning(f"[章节配图] 清理过期历史版本文件失败({project_id}/{chapter_id}): {exc}")


def _record_illustration_version_on_project(
    project: Project,
    project_id: str,
    chapter_id: str,
    raw_bytes: bytes,
    *,
    prompt: str = "",
    ensure_existing_snapshot: bool = True,
) -> str:
    """将配图字节写入持久版本目录并更新 Project.config['chapter_illustration_versions']（保留最近 5 版）。"""
    cid = str(chapter_id)
    cfg = project.config if isinstance(project.config, dict) else {}
    raw_map = cfg.get("chapter_illustration_versions") if isinstance(cfg, dict) else {}
    raw_list = raw_map.get(cid) if isinstance(raw_map, dict) else []

    existing: list[dict[str, Any]] = []
    existing_shas: set[str] = set()
    if isinstance(raw_list, list):
        for item in raw_list:
            if not isinstance(item, dict):
                continue
            vid = str(item.get("version_id") or "").strip()
            vpath = _chapter_illustration_version_path(project_id, cid, vid)
            if vpath is None or not vpath.is_file():
                continue
            sha = str(item.get("sha256") or "").strip() or _compute_file_sha256(vpath)
            if sha:
                existing_shas.add(sha)
            existing.append({
                "version_id": vid,
                "prompt": str(item.get("prompt") or ""),
                "created_at": str(item.get("created_at") or ""),
                "sha256": sha,
            })

    # 若磁盘上已有旧配图尚未纳入版本表（如升级前历史数据），先快照保底防覆盖丢失
    if ensure_existing_snapshot:
        cur_path = _chapter_illustration_path(project_id, cid)
        if cur_path.is_file():
            try:
                cur_bytes = cur_path.read_bytes()
            except Exception:
                cur_bytes = b""
            if cur_bytes:
                cur_sha = hashlib.sha256(cur_bytes).hexdigest()
                if cur_sha not in existing_shas:
                    backup_vid = f"imgver_{uuid4().hex[:10]}"
                    backup_path = _chapter_illustration_version_path(project_id, cid, backup_vid)
                    if backup_path is not None:
                        _atomic_write_bytes(backup_path, cur_bytes)
                        existing.insert(0, {
                            "version_id": backup_vid,
                            "prompt": "历史配图备份",
                            "created_at": datetime.now().isoformat(timespec="seconds"),
                            "sha256": cur_sha,
                        })
                        existing_shas.add(cur_sha)

    new_sha = hashlib.sha256(raw_bytes).hexdigest()
    clean_prompt = str(prompt or "").strip()[:1000]
    if (
        existing
        and existing[0].get("sha256") == new_sha
        and (not clean_prompt or existing[0].get("prompt") == clean_prompt)
    ):
        saved_items = _set_chapter_illustration_versions(project, cid, existing)
        _prune_illustration_version_files(project_id, cid, {x["version_id"] for x in saved_items})
        return str(saved_items[0]["version_id"])

    new_vid = f"imgver_{uuid4().hex[:10]}"
    new_vpath = _chapter_illustration_version_path(project_id, cid, new_vid)
    if new_vpath is not None:
        _atomic_write_bytes(new_vpath, raw_bytes)
    new_entry = {
        "version_id": new_vid,
        "prompt": clean_prompt,
        "created_at": datetime.now().isoformat(timespec="seconds"),
        "sha256": new_sha,
    }
    updated = [new_entry] + existing[: _MAX_ILLUSTRATION_VERSIONS - 1]
    saved_items = _set_chapter_illustration_versions(project, cid, updated)
    _prune_illustration_version_files(project_id, cid, {x["version_id"] for x in saved_items})
    return new_vid


def _get_chapter_supplement(project: Project | None, chapter_id: str) -> str:
    """读取章节补充说明（持久化在 Project.config['chapter_supplements'][chapter_id]）。"""
    if not project or not isinstance(project.config, dict):
        return ""
    sups = project.config.get("chapter_supplements")
    if not isinstance(sups, dict):
        return ""
    val = sups.get(chapter_id)
    return str(val) if val is not None else ""


def _set_chapter_supplement(project: Project, chapter_id: str, text: str) -> None:
    """写入章节补充说明，重新赋值 dict 确保 SQLAlchemy 检测 JSON 字段变更。"""
    cfg = dict(project.config or {}) if isinstance(project.config, dict) else {}
    raw_sups = cfg.get("chapter_supplements")
    sups = dict(raw_sups) if isinstance(raw_sups, dict) else {}
    sups[chapter_id] = text
    cfg["chapter_supplements"] = sups
    project.config = cfg


def _get_chapter_revisions(project: Project | None, chapter_id: str) -> list[dict]:
    """读取章节多轮修改建议历史（按时间正序，最多保留最近 20 条）。"""
    if not project or not isinstance(project.config, dict):
        return []
    raw_map = project.config.get("chapter_revision_history")
    if not isinstance(raw_map, dict):
        return []
    items = raw_map.get(chapter_id)
    if not isinstance(items, list):
        return []
    result: list[dict] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        inst = str(item.get("instruction") or "").strip()
        if not inst:
            continue
        result.append({
            "id": str(item.get("id") or ""),
            "instruction": inst,
            "created_at": str(item.get("created_at") or ""),
        })
    return result


def _set_chapter_revisions(project: Project, chapter_id: str, items: list[dict]) -> list[dict]:
    """持久化章节修改建议历史，重新赋值 Project.config 确保 SQLAlchemy 检测 JSON 脏状态。"""
    cfg = dict(project.config or {}) if isinstance(project.config, dict) else {}
    raw_map = cfg.get("chapter_revision_history")
    rev_map = dict(raw_map) if isinstance(raw_map, dict) else {}
    cleaned = [dict(x) for x in items[-20:]]
    rev_map[chapter_id] = cleaned
    cfg["chapter_revision_history"] = rev_map
    project.config = cfg
    return cleaned


def _append_chapter_revision(project: Project, chapter_id: str, instruction: str) -> list[dict]:
    """追加一条生效的章节修改建议；连续完全相同则仅更新时间戳，避免重复条目。"""
    text = (instruction or "").strip()
    current = _get_chapter_revisions(project, chapter_id)
    if not text:
        return current
    now_iso = datetime.now().isoformat(timespec="seconds")
    if current and current[-1].get("instruction", "").strip() == text:
        updated = current[:-1] + [
            {
                "id": current[-1].get("id") or f"rev_{uuid4().hex[:10]}",
                "instruction": text,
                "created_at": now_iso,
            }
        ]
    else:
        updated = current + [
            {
                "id": f"rev_{uuid4().hex[:10]}",
                "instruction": text,
                "created_at": now_iso,
            }
        ]
    return _set_chapter_revisions(project, chapter_id, updated[-20:])


def _delete_chapter_revision(project: Project, chapter_id: str, revision_id: str) -> list[dict]:
    """删除单条章节修改建议历史。"""
    current = _get_chapter_revisions(project, chapter_id)
    updated = [item for item in current if item.get("id") != revision_id]
    return _set_chapter_revisions(project, chapter_id, updated)


def _clear_chapter_revisions(project: Project, chapter_id: str) -> list[dict]:
    """清空章节全部修改建议历史。"""
    return _set_chapter_revisions(project, chapter_id, [])


_MAX_ILLUSTRATION_BYTES = 20 * 1024 * 1024
_MAX_ILLUSTRATION_REDIRECTS = 3


def _is_forbidden_ip_address(ip_obj) -> bool:
    """判定是否为回环/内网/链路本地/元数据/保留/非公网地址（含 IPv4-mapped IPv6）。"""
    mapped = getattr(ip_obj, "ipv4_mapped", None)
    if mapped is not None:
        ip_obj = mapped
    return (
        not ip_obj.is_global
        or ip_obj.is_private
        or ip_obj.is_loopback
        or ip_obj.is_link_local
        or ip_obj.is_multicast
        or ip_obj.is_reserved
        or ip_obj.is_unspecified
    )


async def _validate_safe_remote_image_url(url: str) -> str:
    """校验远程配图 URL，防止 SSRF 访问内网或云元数据端点。"""
    import ipaddress
    import socket
    from urllib.parse import urlparse

    parsed = urlparse((url or "").strip())
    if parsed.scheme not in ("http", "https"):
        raise ValueError("仅允许 http/https 远程图片地址")
    hostname = (parsed.hostname or "").strip().lower()
    if not hostname:
        raise ValueError("远程图片地址缺少主机名")
    if hostname in ("localhost", "localhost.localdomain") or hostname.endswith((".local", ".internal")):
        raise ValueError("禁止访问本地或内网主机地址")

    # 1. 字面量 IP 校验
    try:
        ip_obj = ipaddress.ip_address(hostname.strip("[]"))
    except ValueError:
        ip_obj = None
    if ip_obj is not None:
        if _is_forbidden_ip_address(ip_obj):
            raise ValueError("禁止访问内网、回环或保留 IP 地址")
        return url

    # 2. DNS 解析后逐一校验全部返回 IP
    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    try:
        addr_infos = await asyncio.to_thread(
            socket.getaddrinfo, hostname, port, type=socket.SOCK_STREAM
        )
    except Exception as exc:
        raise ValueError(f"远程图片主机解析失败: {exc}") from exc

    if not addr_infos:
        raise ValueError("远程图片主机未解析到有效 IP")

    for info in addr_infos:
        ip_str = info[4][0]
        try:
            resolved_ip = ipaddress.ip_address(ip_str)
        except ValueError as exc:
            raise ValueError("远程图片主机解析结果无效") from exc
        if _is_forbidden_ip_address(resolved_ip):
            raise ValueError("远程图片域名解析到内网或保留 IP，已拒绝下载")

    return url


def _verify_image_bytes(raw_bytes: bytes) -> bool:
    """使用 Pillow 校验字节流为合法图片（且未超限）。"""
    if not raw_bytes or len(raw_bytes) > _MAX_ILLUSTRATION_BYTES:
        return False
    try:
        from PIL import Image

        with Image.open(io.BytesIO(raw_bytes)) as img:
            img.verify()
        return True
    except Exception:
        return False


async def _download_safe_remote_image(img_url: str) -> bytes | None:
    """安全流式下载远程配图：逐跳 SSRF 校验 + 20MB 硬上限 + Pillow 图片格式验证。"""
    from urllib.parse import urljoin
    import httpx

    current_url = img_url
    async with httpx.AsyncClient(timeout=20, follow_redirects=False) as client:
        for _ in range(_MAX_ILLUSTRATION_REDIRECTS + 1):
            await _validate_safe_remote_image_url(current_url)
            async with client.stream("GET", current_url) as resp:
                if resp.status_code in (301, 302, 303, 307, 308):
                    location = resp.headers.get("location")
                    if not location:
                        return None
                    current_url = urljoin(current_url, location)
                    continue
                if resp.status_code != 200:
                    return None
                content_length = resp.headers.get("content-length")
                if content_length and content_length.isdigit() and int(content_length) > _MAX_ILLUSTRATION_BYTES:
                    raise ValueError("远程图片体积超过 20MB 上限")
                chunks: list[bytes] = []
                total = 0
                async for chunk in resp.aiter_bytes():
                    if not chunk:
                        continue
                    total += len(chunk)
                    if total > _MAX_ILLUSTRATION_BYTES:
                        raise ValueError("远程图片体积超过 20MB 上限")
                    chunks.append(chunk)
                return b"".join(chunks)
    raise ValueError("远程图片重定向次数过多")


async def _save_illustration_data(
    project_id: str,
    chapter_id: str,
    data: dict,
    *,
    prompt: str | None = None,
    project: Project | None = None,
    record_version: bool = True,
) -> Path | None:
    """将 AI 配图结果（base64 或远程 URL）原子持久化到项目章节插图目录，并持久留存最近 5 版磁盘历史。"""
    raw_bytes: bytes | None = None
    b64 = str(data.get("base64") or "").strip()
    img_url = str(data.get("image_url") or data.get("url") or "").strip()
    if b64:
        if "," in b64 and b64.startswith("data:"):
            b64 = b64.split(",", 1)[1]
        try:
            raw_bytes = base64.b64decode(b64)
        except Exception:
            raw_bytes = None
    elif img_url.startswith("data:image/") and "," in img_url:
        try:
            raw_bytes = base64.b64decode(img_url.split(",", 1)[1])
        except Exception:
            raw_bytes = None
    elif img_url.startswith(("http://", "https://")):
        try:
            raw_bytes = await _download_safe_remote_image(img_url)
        except Exception as e:
            logger.warning(f"[章节配图] 远程图片校验或下载失败: {e}")
            raw_bytes = None

    if not raw_bytes:
        return None
    valid_img = await asyncio.to_thread(_verify_image_bytes, raw_bytes)
    if not valid_img:
        logger.warning("[章节配图] 拒绝保存非法图片数据或超过 20MB 的文件")
        return None

    clean_prompt = str(
        prompt
        if prompt is not None
        else (data.get("user_prompt") or data.get("prompt") or "")
    ).strip()[:1000]
    out_path = _chapter_illustration_path(project_id, chapter_id)

    if project is not None:
        if record_version:
            _record_illustration_version_on_project(
                project,
                project_id,
                chapter_id,
                raw_bytes,
                prompt=clean_prompt,
            )
        _atomic_write_bytes(out_path, raw_bytes)
        return out_path

    async with _get_chapter_write_lock(str(chapter_id)):
        if record_version:
            try:
                from services.database import async_session as get_session_factory, is_db_ready

                if is_db_ready():
                    session_factory = get_session_factory()
                    async with session_factory() as ver_db:
                        fresh_project = (
                            await ver_db.execute(
                                select(Project)
                                .where(Project.id == project_id)
                                .execution_options(populate_existing=True)
                            )
                        ).scalar_one_or_none()
                        if fresh_project is not None:
                            _record_illustration_version_on_project(
                                fresh_project,
                                project_id,
                                chapter_id,
                                raw_bytes,
                                prompt=clean_prompt,
                            )
                            await ver_db.commit()
            except Exception as exc:
                logger.warning(
                    f"[章节配图] 记录持久配图历史版本失败({project_id}/{chapter_id}): {exc}"
                )
        _atomic_write_bytes(out_path, raw_bytes)
    return out_path


def _read_chapter_illustration_data_url(project_id: str, chapter_id: str) -> str | None:
    """读取章节已绑定的磁盘配图并编码为 data URL，供前端直接预览且天然兼容鉴权。"""
    p = _chapter_illustration_path(project_id, chapter_id)
    if not p.is_file():
        return None
    try:
        raw = p.read_bytes()
        if not raw:
            return None
        return f"data:image/png;base64,{base64.b64encode(raw).decode('ascii')}"
    except Exception as e:
        logger.warning(f"[章节配图] 读取章节配图失败({project_id}/{chapter_id}): {e}")
        return None


def _resolve_chapter_outline_node(
    outline: Outline | None,
    chapter_id: str | None,
    chapter_title: str,
) -> dict[str, Any] | None:
    """优先按 Outline.score_mapping['chapters'][chapter_id]['node_id'] 精确定位一级章节点，回退按标题匹配。"""
    if not outline or not isinstance(outline.tree, dict):
        return None
    chapters = outline.tree.get("chapters") or []
    if not isinstance(chapters, list):
        return None

    target_node_id = ""
    if chapter_id and isinstance(outline.score_mapping, dict):
        ch_map = outline.score_mapping.get("chapters")
        if isinstance(ch_map, dict):
            meta = ch_map.get(str(chapter_id))
            if isinstance(meta, dict):
                target_node_id = str(meta.get("node_id") or "").strip()

    if target_node_id:
        for node in chapters:
            if isinstance(node, dict) and str(node.get("id") or "").strip() == target_node_id:
                return node

    clean_title = (chapter_title or "").strip()
    if clean_title:
        for node in chapters:
            if isinstance(node, dict) and (node.get("title") or "").strip() == clean_title:
                return node
    return None


def _extract_chapter_outline(outline, chapter_title: str, chapter_id: str | None = None) -> str:
    """从大纲树提取当前章节的子树 JSON，流式与非流式生成共用。"""
    if not outline or not outline.tree:
        return ""
    if isinstance(outline.tree, dict):
        matched = _resolve_chapter_outline_node(outline, chapter_id, chapter_title)
        if matched is not None:
            return json.dumps(matched, ensure_ascii=False)
        return json.dumps(outline.tree.get("chapters", []), ensure_ascii=False)
    return json.dumps(outline.tree, ensure_ascii=False)


def _normalize_target_sub_node_ids(raw: Any) -> list[str] | None:
    """规范化前端传入的 target_sub_node_ids（过滤空串，兼容 list/tuple/逗号分隔字符串）。"""
    if raw is None:
        return None
    if isinstance(raw, str):
        items = [s.strip() for s in raw.split(",") if s.strip()]
        return items or None
    if isinstance(raw, (list, tuple, set)):
        items: list[str] = []
        for x in raw:
            s = str(x or "").strip()
            if s:
                items.append(s)
        return items or None
    return None

# project_id -> task_id，防止同项目大纲任务并发双跑（与 interpret._PROJECT_TASKS 同思路）
_OUTLINE_TASKS: dict[str, str] = {}
# project_id -> task_id，防止同项目批量章节生成任务并发双跑
_BATCH_CHAPTER_TASKS: dict[str, str] = {}
# project_id -> task_id，防止同项目必响应项提取异步任务并发双跑
_MANDATORY_EXTRACT_TASKS: dict[str, str] = {}


@dataclass
class _ChapterStreamJob:
    """单章流式生成的后台执行句柄：独立于 HTTP SSE 连接，支持多端/断线重连挂载。"""

    task_id: str
    project_id: str
    chapter_id: str
    chapter_title: str
    mode: str
    emitted_text: str = ""
    last_progress_event: dict | None = None
    subscribers: list[asyncio.Queue] = field(default_factory=list)
    finished: bool = False
    done_event: dict | None = None
    error_event: dict | None = None

    def broadcast(self, event: dict) -> None:
        if isinstance(event, dict) and ("progress_message" in event or "progress" in event):
            self.last_progress_event = dict(event)
        for q in list(self.subscribers):
            try:
                q.put_nowait(event)
            except Exception:
                pass

    def finish(self, *, done_event: dict | None = None, error_event: dict | None = None) -> None:
        if done_event is not None:
            self.done_event = done_event
        if error_event is not None:
            self.error_event = error_event
        self.finished = True
        key = (str(self.project_id), str(self.chapter_id))
        if _CHAPTER_STREAM_JOBS.get(key) is self:
            _CHAPTER_STREAM_JOBS.pop(key, None)
        final_ev = error_event if error_event is not None else done_event
        for q in list(self.subscribers):
            try:
                if final_ev is not None:
                    q.put_nowait(final_ev)
                else:
                    q.put_nowait(None)
            except Exception:
                pass
        self.subscribers.clear()


# (project_id, chapter_id) -> 正在后台执行的流式生成任务
_CHAPTER_STREAM_JOBS: dict[tuple[str, str], _ChapterStreamJob] = {}


def _running_chapter_stream_job(project_id: str, chapter_id: str) -> _ChapterStreamJob | None:
    key = (str(project_id), str(chapter_id))
    job = _CHAPTER_STREAM_JOBS.get(key)
    if not job or job.finished:
        return None
    from core.task_manager import TaskStatus

    task = TaskManager.instance().get_task(job.task_id)
    if task and task.status in (TaskStatus.PENDING, TaskStatus.RUNNING):
        return job
    return None


def _running_outline_task(project_id: str):
    tid = _OUTLINE_TASKS.get(project_id)
    if not tid:
        return None
    from core.task_manager import TaskStatus

    task = TaskManager.instance().get_task(tid)
    if task and task.status in (TaskStatus.PENDING, TaskStatus.RUNNING):
        return task
    return None


def _running_batch_chapters_task(project_id: str):
    from core.task_manager import TaskStatus

    tm = TaskManager.instance()
    tid = _BATCH_CHAPTER_TASKS.get(str(project_id))
    if tid:
        task = tm.get_task(tid)
        if task and task.status in (TaskStatus.PENDING, TaskStatus.RUNNING):
            return task
    return tm.get_active_task(project_id=str(project_id), task_types={"batch_chapter_gen"})


def _running_mandatory_extract_task(project_id: str):
    from core.task_manager import TaskStatus

    tm = TaskManager.instance()
    tid = _MANDATORY_EXTRACT_TASKS.get(str(project_id))
    if tid:
        task = tm.get_task(tid)
        if task and task.status in (TaskStatus.PENDING, TaskStatus.RUNNING):
            return task
    return tm.get_active_task(project_id=str(project_id), task_types={"mandatory_extract"})


def _get_chapter_gen_conflict(project_id: str, chapter_id: str) -> str | None:
    """检测整章生成或项目批量生成是否正在运行，用于互斥拦截同章并发生成。"""
    pid = str(project_id)
    cid = str(chapter_id)
    if _running_batch_chapters_task(pid) is not None:
        return "当前项目正在执行批量章节生成，请等待完成后再操作该章节"
    if _running_chapter_stream_job(pid, cid) is not None or cid in _ACTIVE_CHAPTER_SYNC_GEN:
        return "该章节正在执行整章生成，请等待完成后再发起新生成"
    tm = TaskManager.instance()
    active_ch_tasks = tm.list_tasks(
        project_id=pid,
        task_types={"chapter_gen"},
        active_only=True,
    )
    for t in active_ch_tasks:
        if str((t.meta or {}).get("chapter_id") or "") == cid:
            return "该章节正在执行整章生成，请等待完成后再发起新生成"
    return None


def _is_subsection_generating(project_id: str, chapter_id: str, sub_node_id: str) -> bool:
    """检测同一 (chapter_id, sub_node_id) 是否已有同步或异步生成任务在途。"""
    pid = str(project_id)
    cid = str(chapter_id)
    sid = str(sub_node_id)
    if (cid, sid) in _ACTIVE_SUBSECTION_SYNC_GEN:
        return True
    tm = TaskManager.instance()
    active_sub_tasks = tm.list_tasks(
        project_id=pid,
        task_types={"subsection_gen"},
        active_only=True,
    )
    for t in active_sub_tasks:
        meta = t.meta or {}
        if str(meta.get("chapter_id") or "") == cid and str(meta.get("sub_node_id") or "") == sid:
            return True
    return False


def clear_project_task_cache(project_id: str) -> None:
    """删除项目时清理内存中的大纲、批量章节、单章流、必响应提取与一键流水线任务映射缓存。"""
    pid = str(project_id)
    _OUTLINE_TASKS.pop(pid, None)
    _PIPELINE_TASKS.pop(pid, None)
    _BATCH_CHAPTER_TASKS.pop(pid, None)
    _MANDATORY_EXTRACT_TASKS.pop(pid, None)
    for key in [k for k in list(_CHAPTER_STREAM_JOBS.keys()) if k[0] == pid]:
        _CHAPTER_STREAM_JOBS.pop(key, None)


# ─────────────────────────────────────────────
# 异步任务端点
# ─────────────────────────────────────────────

@router.get("/task/{task_id}")
async def get_task_status(
    task_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """查询异步任务状态"""
    tm = TaskManager.instance()
    task = tm.get_task(task_id)
    if not task:
        raise HTTPException(status_code=404, detail="任务不存在")
    await ensure_task_access(task, db, current_user)
    return task.to_dict()


# ─────────────────────────────────────────────
# 大纲生成（异步任务模式，支持按修改意见重写）
# ─────────────────────────────────────────────

async def _get_project_multi_doc_corpus(
    db: AsyncSession,
    project: Project,
) -> tuple[str, list[dict[str, Any]]]:
    """组装项目全量非 bid 已解析招标文档的带边界多文件语料（[[DOC:id|file_name]] + [[P:n]]）与文档清单。

    若数据库无 Document 记录（如单测直接 mock get_project_tender_text），自动回退 get_project_tender_text。
    """
    from core.doc_engine.parsers.pdf_parser import PAGE_ANCHOR_RE
    from core.doc_engine.tender_locator import (
        format_multi_doc_tender_text,
        parse_multi_doc_corpus,
    )

    stmt = (
        select(Document)
        .where(
            Document.project_id == project.id,
            Document.type != "bid",
        )
        .order_by(Document.created_at)
        .execution_options(populate_existing=True)
    )
    docs = list((await db.execute(stmt)).scalars().all())
    parsed_docs = [d for d in docs if (d.parsed_content or "").strip()]
    if parsed_docs:
        doc_entries: list[dict[str, Any]] = []
        available_docs: list[dict[str, Any]] = []
        for idx, d in enumerate(parsed_docs, start=1):
            fname = str(d.original_name or f"招标文件{idx}").strip() or f"招标文件{idx}"
            meta = d.doc_metadata if isinstance(d.doc_metadata, dict) else {}
            pc = meta.get("page_count")
            if pc is None:
                p_nums = [
                    int(m.group(1))
                    for ln in (d.parsed_content or "").splitlines()
                    if (m := PAGE_ANCHOR_RE.match(ln.strip()))
                ]
                pc = max(p_nums) if p_nums else None
            else:
                try:
                    pc = int(pc)
                except (TypeError, ValueError):
                    pc = None
            doc_entries.append({
                "doc_id": str(d.id),
                "file_name": fname,
                "text": str(d.parsed_content or ""),
            })
            available_docs.append({
                "doc_id": str(d.id),
                "file_name": fname,
                "page_count": pc,
            })
        return format_multi_doc_tender_text(doc_entries), available_docs

    from services.routers.interpret import get_project_tender_text

    fallback_text = await get_project_tender_text(db, project)
    if not (fallback_text or "").strip():
        return "", []
    parsed_fallback = parse_multi_doc_corpus(fallback_text)
    fallback_avail = [
        {
            "doc_id": str(item.get("doc_id") or ""),
            "file_name": str(item.get("file_name") or "招标文件"),
            "page_count": int(item.get("page_count") or 0) or None,
        }
        for item in parsed_fallback
    ]
    return fallback_text, fallback_avail


class OutlineGenerateRequest(BaseModel):
    """大纲生成 / 按意见重写请求体（全部字段可选，兼容无 body 的旧调用）。"""

    feedback: str | None = Field(default="", description="用户的修改意见或重写要求")
    current_outline: list[dict[str, Any]] | dict[str, Any] | None = Field(
        default=None,
        description="当前已有大纲章节列表或大纲树（未传且存在 feedback 时自动读取项目已保存大纲）",
    )
    mode: str | None = Field(
        default=None,
        description="可选覆盖大纲生成模式（aligned / free）",
    )


async def _do_generate_outline(
    task,
    project_id: str,
    mode: str,
    feedback: str = "",
    current_outline: list[dict[str, Any]] | dict[str, Any] | None = None,
):
    """大纲生成 / 按意见重写的实际执行逻辑（在后台任务中运行，支持取消检查防落库争写）"""
    from services.database import async_session
    from services.interpret.persistence import has_valid_interpret_analysis

    clean_feedback = (feedback or "").strip()

    session_factory = async_session()
    async with session_factory() as db:
        action_label = "大纲生成"
        try:
            if task is not None and task.cancel_event.is_set():
                return {"success": False, "error": "任务已取消"}

            t0 = time.monotonic()
            if task is not None:
                task.progress = 0.1
                task.progress_message = "正在读取招标文件与解读结果..."

            result = await db.execute(select(Project).where(Project.id == project_id))
            project = result.scalar_one_or_none()
            if not project:
                return {"success": False, "error": "项目不存在"}

            tender_text, available_docs = await _get_project_multi_doc_corpus(db, project)
            analysis_result = await db.execute(
                select(Analysis).where(Analysis.project_id == project.id)
            )
            analysis = analysis_result.scalar_one_or_none()

            resolved_current_outline = current_outline
            if clean_feedback and not resolved_current_outline:
                existing_outline_row = (
                    await db.execute(select(Outline).where(Outline.project_id == project.id))
                ).scalar_one_or_none()
                if existing_outline_row and existing_outline_row.tree:
                    resolved_current_outline = existing_outline_row.tree

            has_baseline_outline = bool(
                (isinstance(resolved_current_outline, list) and len(resolved_current_outline) > 0)
                or (
                    isinstance(resolved_current_outline, dict)
                    and isinstance(resolved_current_outline.get("chapters"), list)
                    and len(resolved_current_outline["chapters"]) > 0
                )
            )
            is_rewrite = bool(clean_feedback and has_baseline_outline)
            action_label = "大纲按意见重写" if is_rewrite else "大纲生成"
            logger.info(
                f"[{action_label}] 开始 project_id={project_id}, mode={mode}, "
                f"has_feedback={bool(clean_feedback)}, has_baseline={has_baseline_outline}, docs={len(available_docs)}"
            )
            if task is not None and is_rewrite:
                task.progress_message = "正在读取招标文件、解读结果与当前目录结构..."

            if not tender_text.strip() and not (analysis and has_valid_interpret_analysis(analysis.dimensions)) and not is_rewrite:
                return {"success": False, "error": "请先解析招标文件"}

            logger.info(
                f"[{action_label}] DB查询完成 耗时={time.monotonic()-t0:.2f}s, "
                f"文档长度={len(tender_text)}字符, has_baseline={has_baseline_outline}"
            )

            from services.check.skills._passage_matcher import (
                build_matrix_from_scoring_points,
                extract_analysis_context,
            )

            actx = extract_analysis_context(analysis) if analysis is not None else {}
            scoring_matrix = {}
            if analysis and analysis.scoring_matrix:
                scoring_matrix = analysis.scoring_matrix
            elif actx.get("scoring_points"):
                scoring_matrix = build_matrix_from_scoring_points(actx["scoring_points"])
            elif analysis and analysis.dimensions:
                from services.interpret.skills.scoring_matrix_skill import build_matrix_from_dimensions

                scoring_matrix = build_matrix_from_dimensions(actx.get("clean_dims") or analysis.dimensions)

            if task is not None and task.cancel_event.is_set():
                return {"success": False, "error": "任务已取消"}

            if task is not None:
                task.progress = 0.35
                if is_rewrite:
                    task.progress_message = "原目录基线与评分矩阵已就绪，正在按修改意见重写标书大纲..."
                elif clean_feedback:
                    task.progress_message = "招标语料与评分矩阵已就绪，正在按定制要求编排标书大纲..."
                else:
                    task.progress_message = "评分矩阵构建完成，正在调用 AI 编排标书大纲..."

            from services.generate.skills.outline_gen_skill import OutlineGenSkill

            gateway = await get_agent_llm("outline", db, fallback_gateway=get_llm_gateway())
            skill = OutlineGenSkill()
            skill_params: dict[str, Any] = {
                "mode": mode,
                "document_text": tender_text,
                "scoring_matrix": scoring_matrix,
                "analysis_context": actx,
                "available_docs": available_docs,
            }
            if clean_feedback:
                skill_params["feedback"] = clean_feedback
            if is_rewrite and resolved_current_outline is not None:
                skill_params["current_outline"] = resolved_current_outline

            ctx = SkillContext(
                project_id=project_id,
                db=db,
                llm=gateway,
                parameters=skill_params,
            )

            logger.info(f"[{action_label}] 调用Skill, model={gateway.default_model}")
            skill_result = await skill.safe_execute(ctx)

            logger.info(
                f"[{action_label}] Skill完成, 耗时={time.monotonic()-t0:.1f}s, "
                f"success={skill_result.success}"
            )

            if task is not None and task.cancel_event.is_set():
                await db.rollback()
                return {"success": False, "error": "任务已取消"}

            if skill_result.success:
                raw_outline_data = skill_result.data.get("outline", {})
                outline_data = (
                    {k: v for k, v in raw_outline_data.items() if k != "score_coverage_result"}
                    if isinstance(raw_outline_data, dict)
                    else raw_outline_data
                )
                score_mapping = outline_data.get("score_mapping", {}) if isinstance(outline_data, dict) else {}
                chapters = outline_data.get("chapters", []) if isinstance(outline_data, dict) else []

                if not chapters:
                    return {"success": False, "error": "大纲生成结果为空，请重试"}

                if task is not None and task.cancel_event.is_set():
                    await db.rollback()
                    return {"success": False, "error": "任务已取消"}

                if task is not None:
                    task.progress = 0.85
                    task.progress_message = (
                        f"大纲已按意见重写（共 {len(chapters)} 章），正在写入章节目录..."
                        if is_rewrite
                        else f"大纲结构已生成（共 {len(chapters)} 章），正在写入章节目录..."
                    )

                await upsert_outline(
                    db,
                    project.id,
                    outline_data,
                    mode=mode,
                    score_mapping=score_mapping if isinstance(score_mapping, dict) else {},
                    match_by_node_id=bool(is_rewrite and has_baseline_outline),
                    version_source="ai_rewrite" if is_rewrite else "ai_generate",
                    version_note=(
                        f"AI按意见修改前备份（{clean_feedback[:40]}）"
                        if is_rewrite
                        else "AI重新生成大纲前备份"
                    ),
                )
                await db.commit()
                if task is not None:
                    task.progress = 1.0
                    scoped_lbl = str(
                        (skill_result.data or {}).get("scoped_summary_label")
                        or (outline_data.get("scoped_summary_label") if isinstance(outline_data, dict) else "")
                        or ""
                    ).strip()
                    scoped_tag = f"，已引用 {scoped_lbl}" if scoped_lbl else ""
                    task.progress_message = (
                        f"大纲按意见重写完成（共 {len(chapters)} 章{scoped_tag}）"
                        if is_rewrite
                        else f"大纲生成完成（共 {len(chapters)} 章{scoped_tag}）"
                    )

            return {
                "success": skill_result.success,
                "data": skill_result.data,
                "error": skill_result.error,
                "warnings": skill_result.warnings,
            }
        except asyncio.CancelledError:
            await db.rollback()
            raise
        except Exception as e:
            await db.rollback()
            logger.error(f"[{action_label}] 异常: {e}")
            return {"success": False, "error": str(e)}


@router.get("/{project_id}/outline")
async def get_outline(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """获取已保存的大纲（大纲生成后持久化在 outlines 表，切页/重开不丢）。"""
    project = await load_project_with_access(db, project_id, current_user)

    outline_result = await db.execute(
        select(Outline).where(Outline.project_id == project_id)
    )
    outline = outline_result.scalar_one_or_none()
    version_count = len(_get_outline_versions(project))
    if not outline or not outline.tree:
        return {
            "success": True,
            "has_outline": False,
            "outline": None,
            "mode": None,
            "version_count": version_count,
            "score_coverage_result": None,
            "score_coverage_stale": False,
        }

    outline_tree_resp: Any = outline.tree
    raw_saved_cov = (
        outline.tree.get("score_coverage_result")
        if isinstance(outline.tree, dict)
        else None
    )
    saved_cov: dict[str, Any] | None = None
    score_coverage_stale = False

    if isinstance(raw_saved_cov, dict) and raw_saved_cov:
        from services.interpret.persistence import (
            get_analysis_tender_version,
            has_any_analysis_content,
            load_project_tender_docs,
            resolve_current_tender_version,
        )

        tender_docs = await load_project_tender_docs(
            db, str(project.id), populate_existing=True
        )
        parsed_docs = [d for d in tender_docs if (d.parsed_content or "").strip()]
        current_tv = (
            resolve_current_tender_version(project, tender_docs)
            if tender_docs
            else ""
        )
        ana_row = (
            await db.execute(
                select(Analysis)
                .where(Analysis.project_id == project.id)
                .execution_options(populate_existing=True)
            )
        ).scalar_one_or_none()
        ana_tv = get_analysis_tender_version(ana_row)
        analysis_valid = (
            ana_row is not None
            and has_any_analysis_content(ana_row)
            and (not ana_tv or ana_tv == current_tv)
        )
        saved_tv = str(raw_saved_cov.get("tender_version") or "").strip()
        tv_mismatch = bool(saved_tv and saved_tv != current_tv)

        if parsed_docs and analysis_valid and not tv_mismatch:
            saved_cov = raw_saved_cov
            chapters_for_sig = (
                outline.tree.get("chapters")
                if isinstance(outline.tree, dict)
                else []
            )
            current_fp = _compute_outline_structure_signature(
                chapters_for_sig if isinstance(chapters_for_sig, list) else []
            )
            if "outline_fingerprint" in saved_cov:
                saved_fp = str(saved_cov.get("outline_fingerprint") or "")
                score_coverage_stale = saved_fp != current_fp
        else:
            saved_cov = None
            score_coverage_stale = False
            if isinstance(outline.tree, dict) and "score_coverage_result" in outline.tree:
                outline_tree_resp = {
                    k: v
                    for k, v in outline.tree.items()
                    if k != "score_coverage_result"
                }
    elif isinstance(outline.tree, dict) and "score_coverage_result" in outline.tree:
        outline_tree_resp = {
            k: v for k, v in outline.tree.items() if k != "score_coverage_result"
        }

    return {
        "success": True,
        "has_outline": True,
        "outline": outline_tree_resp,
        "mode": outline.mode,
        "score_mapping": outline.score_mapping,
        "reviewed": outline.reviewed,
        "version_count": version_count,
        "updated_at": outline.updated_at.isoformat() if outline.updated_at else None,
        "score_coverage_result": saved_cov,
        "score_coverage_stale": score_coverage_stale,
    }


@router.get("/{project_id}/outline/versions")
async def list_outline_versions(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """获取大纲历史版本快照列表（最新在前，最多保留 20 版）。"""
    project = await load_project_with_access(db, project_id, current_user)
    versions = _get_outline_versions(project)
    return {
        "success": True,
        "versions": versions,
        "total": len(versions),
    }


@router.post("/{project_id}/outline/versions/{version_id}/restore")
async def restore_outline_version(
    project_id: str,
    version_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """一键回退大纲至指定历史版本（恢复前自动备份当前大纲，并按稳定 node_id 同步章节表）。"""
    project = await load_project_with_access(db, project_id, current_user)
    versions = _get_outline_versions(project)
    target = next((v for v in versions if v.get("version_id") == version_id), None)
    if target is None:
        raise HTTPException(status_code=404, detail="大纲历史版本不存在")

    target_tree = target.get("tree")
    if not isinstance(target_tree, dict) or not isinstance(target_tree.get("chapters"), list):
        raise HTTPException(status_code=400, detail="目标大纲版本数据无效")

    target_mode = str(target.get("mode") or "aligned")
    target_sm = target.get("score_mapping") if isinstance(target.get("score_mapping"), dict) else {}

    outline = await upsert_outline(
        db,
        project_id,
        target_tree,
        mode=target_mode,
        score_mapping=target_sm,
        match_by_node_id=True,
        version_source="restore_backup",
        version_note="回退历史大纲前自动备份",
    )
    await db.commit()

    updated_versions = _get_outline_versions(project)
    return {
        "success": True,
        "restored_version_id": version_id,
        "outline": outline.tree,
        "mode": outline.mode,
        "score_mapping": outline.score_mapping,
        "chapters_synced": len(outline.tree.get("chapters", [])) if isinstance(outline.tree, dict) else 0,
        "versions": updated_versions,
        "version_count": len(updated_versions),
    }


def _nodes_to_outline_tree(nodes: list) -> dict:
    """把前端大纲编辑器的节点树转成 outline.tree 存储格式（{chapters: [...]}）。"""
    def convert(n) -> dict:
        if not isinstance(n, dict):
            return {"title": str(n)}
        d = {
            "title": (n.get("title") or "").strip() or "未命名章节",
            "level": n.get("level", 1),
        }
        if n.get("id"):
            d["id"] = str(n["id"])
        if n.get("chapter_type"):
            d["chapter_type"] = str(n["chapter_type"])
        if n.get("score_mapping"):
            d["score_mapping"] = n["score_mapping"]
        if n.get("req_mapping"):
            d["req_mapping"] = n["req_mapping"]
        if n.get("target_words"):
            d["target_words"] = n["target_words"]
        if n.get("page_target"):
            d["page_target"] = n["page_target"]
        if n.get("format_locked") is not None:
            d["format_locked"] = bool(n["format_locked"])
        if n.get("is_volume") is not None:
            d["is_volume"] = bool(n["is_volume"])
        if n.get("description"):
            d["description"] = str(n["description"])
        children = [convert(c) for c in (n.get("children") or [])]
        if children:
            d["children"] = children
        return d

    return {"chapters": [convert(n) for n in nodes if isinstance(n, dict)]}


@router.put("/{project_id}/outline")
async def save_outline(
    project_id: str,
    body: dict,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """保存用户在大纲编辑器中的修改（重命名/增删/排序/属性），并同步 chapters 表。

    这是"大纲编辑可落库"的关键端点：此前编辑只改前端 state，
    用户手动添加的章节无法生成正文、也不会出现在导出文档中。
    """
    project = await load_project_with_access(db, project_id, current_user)

    nodes = body.get("nodes") if isinstance(body, dict) else None
    allow_empty = bool(body.get("allow_empty", False)) if isinstance(body, dict) else False
    if not isinstance(nodes, list):
        raise HTTPException(status_code=400, detail="大纲内容为空")
    valid_nodes = [n for n in nodes if isinstance(n, dict)]
    if not valid_nodes and (not allow_empty or len(nodes) > 0):
        raise HTTPException(status_code=400, detail="大纲内容为空")

    outline_result = await db.execute(
        select(Outline).where(Outline.project_id == project_id)
    )
    existing_outline = outline_result.scalar_one_or_none()
    tree_data = _nodes_to_outline_tree(valid_nodes)

    # 保存手动大纲时按最新招标文本与解读结果重算 coverage（若无解读/文本则回退保留原 coverage）
    try:
        from services.check.skills._passage_matcher import extract_analysis_context
        from services.generate.skills.outline_gen_skill import compute_outline_coverage

        tender_text, _ = await _get_project_multi_doc_corpus(db, project)
        ana_row = (
            await db.execute(select(Analysis).where(Analysis.project_id == project_id))
        ).scalar_one_or_none()
        actx = extract_analysis_context(ana_row) if ana_row is not None else None
        if tender_text or (actx and actx.get("has_analysis")):
            tree_data["coverage"] = compute_outline_coverage(
                tree_data.get("chapters") or [],
                document_text=tender_text,
                actx=actx,
                scoring_matrix=ana_row.scoring_matrix if ana_row else None,
            )
        elif existing_outline and isinstance(existing_outline.tree, dict) and "coverage" in existing_outline.tree:
            tree_data["coverage"] = existing_outline.tree["coverage"]
    except Exception:
        if existing_outline and isinstance(existing_outline.tree, dict) and "coverage" in existing_outline.tree:
            tree_data["coverage"] = existing_outline.tree["coverage"]

    if (
        existing_outline
        and isinstance(existing_outline.tree, dict)
        and isinstance(existing_outline.tree.get("score_coverage_result"), dict)
        and existing_outline.tree.get("score_coverage_result")
    ):
        tree_data["score_coverage_result"] = copy.deepcopy(
            existing_outline.tree["score_coverage_result"]
        )

    outline = await upsert_outline(
        db,
        project_id,
        tree_data,
        mode=str(body.get("mode") or (existing_outline.mode if existing_outline else "free")),
        score_mapping=existing_outline.score_mapping if existing_outline else {},
        match_by_node_id=True,
        version_source="manual_save",
        version_note="手动保存目录前备份",
    )
    await db.commit()

    return {
        "success": True,
        "chapters_synced": len(outline.tree.get("chapters", [])),
        "coverage": tree_data.get("coverage"),
        "version_count": len(_get_outline_versions(project)),
    }


@router.post("/{project_id}/outline")
async def generate_outline(
    project_id: str,
    mode: str = "aligned",
    body: OutlineGenerateRequest | None = Body(default=None),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """大纲生成 / 按意见重写（异步任务模式）。立即返回 task_id，轮询 GET /generate/task/{task_id}。"""
    project = await load_project_with_access(db, project_id, current_user)

    # 前置校验 outline Agent 启用状态（若已停用立即返回 409）
    await get_agent_llm("outline", db, fallback_gateway=get_llm_gateway())

    feedback = (body.feedback or "").strip() if body else ""
    current_outline = body.current_outline if body else None
    effective_mode = ((body.mode or "").strip() if body and body.mode else "") or mode

    # 前置产物校验：全新生成要求存在非空白已解析招标文档或有效招标解读结果；
    # 先判定是否存在已有大纲基线，再确定 is_rewrite = bool(feedback and has_baseline_outline)
    from services.interpret.persistence import has_valid_interpret_analysis

    tender_text, _ = await _get_project_multi_doc_corpus(db, project)
    ana_row = (
        await db.execute(select(Analysis).where(Analysis.project_id == project.id))
    ).scalar_one_or_none()
    has_valid_analysis = bool(ana_row and has_valid_interpret_analysis(ana_row.dimensions))
    has_baseline_outline = bool(
        (isinstance(current_outline, list) and len(current_outline) > 0)
        or (
            isinstance(current_outline, dict)
            and isinstance(current_outline.get("chapters"), list)
            and len(current_outline["chapters"]) > 0
        )
    )
    if not has_baseline_outline:
        existing_ol = (
            await db.execute(select(Outline).where(Outline.project_id == project.id))
        ).scalar_one_or_none()
        if existing_ol and isinstance(existing_ol.tree, dict) and existing_ol.tree.get("chapters"):
            has_baseline_outline = True

    is_rewrite = bool(feedback and has_baseline_outline)

    if not tender_text.strip() and not has_valid_analysis and not is_rewrite:
        raise HTTPException(
            status_code=400,
            detail="请先解析招标文件或完成招标解读后再生成大纲",
        )

    # 同项目已有大纲任务在跑则直接返回该任务，避免并发双跑竞争写 outlines/chapters
    running = _running_outline_task(project_id)
    if running:
        return {
            "task_id": running.task_id,
            "status": running.status.value,
            "already_running": True,
            "rewritten": bool((running.meta or {}).get("rewritten")),
        }

    task_meta: dict[str, Any] = {
        "mode": effective_mode,
        "rewritten": is_rewrite,
    }
    if feedback:
        task_meta["feedback_preview"] = feedback[:120]

    tm = TaskManager.instance()
    task = await tm.submit(
        "outline_gen",
        _do_generate_outline,
        project_id,
        effective_mode,
        feedback=feedback,
        current_outline=current_outline,
        pass_task=True,
        owner_id=str(current_user.id),
        project_id=str(project_id),
        meta=task_meta,
    )
    # 覆盖前清理终态旧记录，避免字典只增不减
    old_tid = _OUTLINE_TASKS.get(project_id)
    if old_tid:
        from core.task_manager import TaskStatus

        old = TaskManager.instance().get_task(old_tid)
        if not old or old.status not in (TaskStatus.PENDING, TaskStatus.RUNNING):
            _OUTLINE_TASKS.pop(project_id, None)
    _OUTLINE_TASKS[project_id] = task.task_id

    return {
        "task_id": task.task_id,
        "status": "pending",
        "rewritten": is_rewrite,
        "message": (
            "大纲按意见重写任务已提交，请通过 GET /generate/task/{task_id} 查询进度"
            if is_rewrite
            else "大纲生成任务已提交，请通过 GET /generate/task/{task_id} 查询进度"
        ),
    }


_STRUCTURE_TYPE_LABELS: dict[str, str] = {
    "bid_letter": "投标函与资格声明",
    "commercial": "商务标目录",
    "technical": "技术标目录",
    "qualification": "资格审查目录",
    "service": "售后服务方案",
    "military": "部队采购标书（三部分）",
    "部队采购": "部队采购标书（三部分）",
    "部队采购标书": "部队采购标书（三部分）",
    "pricing": "报价文件目录",
    "response": "响应文件目录",
    "full": "完整标书目录",
}

_PIPELINE_STAGE_LABELS: dict[str, str] = {
    "interpret": "招标文件解读",
    "outline": "标书目录生成",
    "content": "章节正文撰写",
    "check": "合规风险自检",
    "format": "版式排版组装",
    "final_check": "终审质量复核",
    "export": "标书文档导出",
}

_RE_FIG_PLACEHOLDER_PROMPT = re.compile(r"[\[【]插图(?:位置)?[：:]\s*([^\]】]{2,60})[\]】]")


def _extract_figure_placeholder_title(content: str) -> str:
    if not content:
        return ""
    m = _RE_FIG_PLACEHOLDER_PROMPT.search(content)
    return m.group(1).strip() if m else ""


def _collect_outline_titles_lower(nodes: list) -> set[str]:
    titles: set[str] = set()
    for node in nodes:
        if isinstance(node, dict):
            t = str(node.get("title") or "").strip().lower()
            if t:
                titles.add(t)
            children = node.get("children")
            if isinstance(children, list) and children:
                titles.update(_collect_outline_titles_lower(children))
        elif isinstance(node, str) and node.strip():
            titles.add(node.strip().lower())
    return titles


def _parse_flat_sections_to_outline_nodes(
    flat_sections: list[dict], structure_type: str
) -> list[dict]:
    roots: list[dict] = []
    last_by_level: dict[int, dict] = {}
    ts = int(time.time() * 1000)
    for idx, sec in enumerate(flat_sections):
        if not isinstance(sec, dict):
            continue
        title = str(sec.get("title") or "").strip() or f"标准章节 {idx + 1}"
        try:
            level = int(sec.get("level") or 1)
        except (TypeError, ValueError):
            level = 1
        node: dict = {
            "id": f"tpl_{structure_type}_{ts}_{idx}_{uuid4().hex[:4]}",
            "title": title,
            "level": level,
            "children": [],
            "status": "pending",
        }
        if isinstance(sec.get("page_target"), (int, float)):
            node["page_target"] = sec["page_target"]
        if sec.get("chapter_type"):
            node["chapter_type"] = str(sec["chapter_type"])
        if sec.get("format_locked") is not None:
            node["format_locked"] = bool(sec["format_locked"])
        if sec.get("is_volume") is not None:
            node["is_volume"] = bool(sec["is_volume"])
        if sec.get("description"):
            node["description"] = str(sec["description"])
        if level <= 1 or 1 not in last_by_level:
            node["level"] = 1
            roots.append(node)
            last_by_level = {1: node}
        else:
            clamped = min(level, 4)
            parent_level = clamped - 1
            while parent_level >= 1 and parent_level not in last_by_level:
                parent_level -= 1
            actual_level = parent_level + 1
            node["level"] = actual_level
            last_by_level[parent_level]["children"].append(node)
            last_by_level[actual_level] = node
            for deeper in list(last_by_level.keys()):
                if deeper > actual_level:
                    del last_by_level[deeper]
    return roots


async def _do_generate_structure(
    task,
    project_id: str,
    structure_type: str,
    apply_mode: str = "append",
) -> dict:
    from services.database import async_session
    from services.generate.skills.structure_template_skill import StructureTemplateSkill

    tpl_label = _STRUCTURE_TYPE_LABELS.get(structure_type, structure_type)
    session_factory = async_session()
    async with session_factory() as bg_db:
        try:
            if task is not None and task.cancel_event.is_set():
                return {"success": False, "error": "任务已取消"}
            if task is not None:
                task.progress = 0.15
                task.progress_message = f"正在读取项目招标文件，准备生成「{tpl_label}」..."

            project = (
                await bg_db.execute(select(Project).where(Project.id == project_id))
            ).scalar_one_or_none()
            if not project:
                return {"success": False, "error": "项目不存在"}

            tender_text, _ = await _get_project_multi_doc_corpus(bg_db, project)
            if task is not None and task.cancel_event.is_set():
                return {"success": False, "error": "任务已取消"}
            if task is not None:
                task.progress = 0.45
                task.progress_message = f"正在生成「{tpl_label}」标准目录骨架..."

            gateway = await get_agent_llm("outline", bg_db, fallback_gateway=get_llm_gateway())
            skill = StructureTemplateSkill()
            ctx = SkillContext(
                project_id=project_id,
                db=bg_db,
                llm=gateway,
                parameters={
                    "structure_type": structure_type,
                    "tender_text": tender_text,
                },
            )
            skill_result = await skill.safe_execute(ctx)
            if not skill_result.success:
                return {
                    "success": False,
                    "data": skill_result.data,
                    "error": skill_result.error or f"生成「{tpl_label}」目录骨架失败",
                }

            if task is not None and task.cancel_event.is_set():
                return {"success": False, "error": "任务已取消"}

            payload = skill_result.data if isinstance(skill_result.data, dict) else {}
            structures = payload.get("structures") if isinstance(payload.get("structures"), dict) else {}
            struct_entry = structures.get(structure_type) if isinstance(structures.get(structure_type), dict) else {}
            flat_sections = struct_entry.get("sections") if isinstance(struct_entry.get("sections"), list) else []
            if not flat_sections:
                return {
                    "success": False,
                    "data": skill_result.data,
                    "error": f"「{tpl_label}」目录骨架返回为空，请稍后重试",
                }

            if task is not None:
                task.progress = 0.80
                task.progress_message = f"正在将「{tpl_label}」自动落库并同步章节列表..."

            template_roots = _parse_flat_sections_to_outline_nodes(flat_sections, structure_type)
            existing_outline = (
                await bg_db.execute(select(Outline).where(Outline.project_id == project.id))
            ).scalar_one_or_none()
            existing_chapters: list = []
            if existing_outline and existing_outline.tree:
                if isinstance(existing_outline.tree, dict):
                    raw_ch = existing_outline.tree.get("chapters") or []
                    if isinstance(raw_ch, list):
                        existing_chapters = list(raw_ch)
                elif isinstance(existing_outline.tree, list):
                    existing_chapters = list(existing_outline.tree)

            effective_mode = "replace" if apply_mode == "replace" or not existing_chapters else "append"
            if effective_mode == "replace":
                final_chapters = template_roots
                added_count = len(template_roots)
            else:
                existing_titles = _collect_outline_titles_lower(existing_chapters)
                non_dup = [
                    node
                    for node in template_roots
                    if str(node.get("title") or "").strip().lower() not in existing_titles
                ]
                added_count = len(non_dup)
                final_chapters = [*existing_chapters, *non_dup]

            if added_count > 0 or effective_mode == "replace":
                tree_data = _nodes_to_outline_tree(final_chapters)
                if (
                    effective_mode == "append"
                    and existing_outline
                    and isinstance(existing_outline.tree, dict)
                    and isinstance(existing_outline.tree.get("score_coverage_result"), dict)
                    and existing_outline.tree.get("score_coverage_result")
                ):
                    tree_data["score_coverage_result"] = copy.deepcopy(
                        existing_outline.tree["score_coverage_result"]
                    )
                await upsert_outline(
                    bg_db,
                    project.id,
                    tree_data,
                    mode=existing_outline.mode if existing_outline else "free",
                    score_mapping=existing_outline.score_mapping if existing_outline else {},
                    match_by_node_id=True,
                    version_source="template",
                    version_note=f"套用模板「{tpl_label}」前备份",
                )
                await bg_db.commit()

            if task is not None:
                task.progress = 1.0
                task.progress_message = (
                    f"已使用「{tpl_label}」替换大纲并自动保存（共 {len(final_chapters)} 章）"
                    if effective_mode == "replace"
                    else (
                        f"已从「{tpl_label}」追加 {added_count} 个章节并自动保存"
                        if added_count > 0
                        else f"「{tpl_label}」章节均已在大纲中，无需重复追加"
                    )
                )

            return {
                "success": True,
                "data": skill_result.data,
                "applied": True,
                "apply_mode": effective_mode,
                "structure_type": structure_type,
                "structure_label": tpl_label,
                "added_count": added_count,
                "total_chapters": len(final_chapters),
                "error": None,
            }
        except asyncio.CancelledError:
            await bg_db.rollback()
            raise
        except Exception as e:
            await bg_db.rollback()
            logger.error(f"[标准目录骨架生成] 异常 project_id={project_id}: {e}")
            return {"success": False, "error": str(e)}


@router.post("/{project_id}/structure/{structure_type}")
async def generate_structure(
    project_id: str,
    structure_type: str,
    async_mode: bool = Query(False, description="是否以异步后台任务方式执行并自动落库大纲"),
    body: dict | None = Body(default=None),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    project = await load_project_with_access(db, project_id, current_user)

    if async_mode:
        payload = body if isinstance(body, dict) else {}
        apply_mode = str(payload.get("apply_mode") or "append").strip().lower()
        if apply_mode not in ("append", "replace"):
            apply_mode = "append"
        tm = TaskManager.instance()
        running = tm.get_active_task(
            project_id=str(project.id),
            task_types={"structure_gen"},
        )
        if running:
            return {
                "task_id": running.task_id,
                "task_type": "structure_gen",
                "status": running.status.value,
                "already_running": True,
            }
        tpl_label = _STRUCTURE_TYPE_LABELS.get(structure_type, structure_type)
        task = await tm.submit(
            "structure_gen",
            _do_generate_structure,
            str(project.id),
            structure_type,
            apply_mode,
            pass_task=True,
            owner_id=str(current_user.id),
            project_id=str(project.id),
            meta={
                "structure_type": structure_type,
                "structure_label": tpl_label,
                "apply_mode": apply_mode,
            },
        )
        return {
            "task_id": task.task_id,
            "task_type": "structure_gen",
            "status": task.status.value,
            "already_running": False,
        }

    tender_text, _ = await _get_project_multi_doc_corpus(db, project)

    from services.generate.skills.structure_template_skill import StructureTemplateSkill

    gateway = await get_agent_llm("outline", db, fallback_gateway=get_llm_gateway())
    skill = StructureTemplateSkill()
    ctx = SkillContext(
        project_id=project_id,
        db=db,
        llm=gateway,
        parameters={
            "structure_type": structure_type,
            "tender_text": tender_text,
        },
    )
    skill_result = await skill.safe_execute(ctx)

    return {
        "success": skill_result.success,
        "data": skill_result.data,
        "error": skill_result.error,
    }


def _collect_outline_node_ids(nodes: list) -> set[str]:
    """递归收集 1~4+ 级大纲树中的全部非空节点 ID。"""
    ids: set[str] = set()
    for node in nodes or []:
        if not isinstance(node, dict):
            continue
        nid = str(node.get("id") or "").strip()
        if nid and nid.lower() not in ("none", "null", "undefined"):
            ids.add(nid)
        children = node.get("children")
        if isinstance(children, list) and children:
            ids.update(_collect_outline_node_ids(children))
    return ids


def _apply_score_mappings_to_outline_tree(
    tree: dict,
    updated_score_mappings: dict[str, list[dict]],
    evaluated_node_ids: set[str],
) -> tuple[dict, bool]:
    """将 AI 语义核对得到的 node_id -> score_mapping 回写到 Outline.tree 对应节点（支持 1~4 级）。"""
    import copy

    chapters = tree.get("chapters")
    if not isinstance(chapters, list) or not chapters:
        return tree, False

    tree_node_ids = _collect_outline_node_ids(chapters)
    matched_mapping_ids = set(updated_score_mappings.keys()) & tree_node_ids
    matched_eval_ids = evaluated_node_ids & tree_node_ids
    if not matched_mapping_ids and not matched_eval_ids:
        return tree, False

    new_tree = copy.deepcopy(tree)
    dirty = False

    def _walk(nodes: list) -> None:
        nonlocal dirty
        for node in nodes:
            if not isinstance(node, dict):
                continue
            nid = str(node.get("id") or "").strip()
            if nid and nid in updated_score_mappings:
                new_val = copy.deepcopy(updated_score_mappings[nid])
                if node.get("score_mapping") != new_val:
                    node["score_mapping"] = new_val
                    dirty = True
            elif nid and nid in matched_eval_ids:
                if isinstance(node.get("score_mapping"), list) and node["score_mapping"]:
                    node["score_mapping"] = []
                    dirty = True
            children = node.get("children")
            if isinstance(children, list) and children:
                _walk(children)

    _walk(new_tree["chapters"])
    return new_tree, dirty


def _apply_recovered_scores_to_analysis(
    analysis: Analysis,
    recovered_scores: list[dict[str, Any]],
    fallback_matrix: dict[str, Any] | None = None,
) -> bool:
    """将恢复出的真实分值持久化回写至 Analysis.scoring_matrix 与 Analysis.dimensions['_key_points']。

    始终使用深拷贝整体重新赋值字典，确保 SQLAlchemy 正确触发 JSON 列 dirty tracking。
    """
    import copy

    from services.check.skills._passage_matcher import _norm_table_item_name, coerce_score

    if analysis is None or not recovered_scores:
        return False

    by_name: dict[str, float] = {}
    by_norm: dict[str, float] = {}
    by_sp_id: dict[str, float] = {}
    by_idx: dict[int, float] = {}

    for rec in recovered_scores:
        if not isinstance(rec, dict):
            continue
        sc = round(coerce_score(rec.get("score")), 2)
        if not (0 < sc <= 100):
            continue
        name = str(rec.get("item_name") or rec.get("item") or rec.get("name") or "").strip()
        if name:
            low = name.lower()
            by_name.setdefault(low, sc)
            norm = _norm_table_item_name(name)
            if norm:
                by_norm.setdefault(norm, sc)
        sp_id = str(rec.get("sp_id") or rec.get("id") or "").strip().lower()
        if sp_id:
            by_sp_id.setdefault(sp_id, sc)
        raw_idx = rec.get("idx")
        if isinstance(raw_idx, int) and not isinstance(raw_idx, bool) and raw_idx > 0:
            by_idx.setdefault(raw_idx, sc)

    if not (by_name or by_norm or by_sp_id or by_idx):
        return False

    def _lookup_recovered(
        row: dict[str, Any],
        *,
        row_pos: int | None = None,
        allow_idx: bool = False,
    ) -> float:
        raw_name = str(row.get("item") or row.get("name") or "").strip()
        if raw_name:
            low = raw_name.lower()
            if low in by_name:
                return by_name[low]
            norm = _norm_table_item_name(raw_name)
            if norm and norm in by_norm:
                return by_norm[norm]
        raw_id = str(row.get("sp_id") or row.get("id") or "").strip().lower()
        if raw_id and raw_id in by_sp_id:
            return by_sp_id[raw_id]
        if allow_idx:
            seq_val = row.get("seq")
            if isinstance(seq_val, int) and not isinstance(seq_val, bool) and seq_val in by_idx:
                return by_idx[seq_val]
            if row_pos is not None and row_pos in by_idx:
                return by_idx[row_pos]
        return 0.0

    any_dirty = False

    # 1) 回写 Analysis.scoring_matrix，并重新计算 total_score 与 category_scores
    base_matrix = (
        analysis.scoring_matrix
        if isinstance(analysis.scoring_matrix, dict) and analysis.scoring_matrix
        else (fallback_matrix if isinstance(fallback_matrix, dict) and fallback_matrix else None)
    )
    if base_matrix is not None:
        matrix_copy = copy.deepcopy(base_matrix)
        matrix_dirty = False

        std_rows: list[Any] | None = None
        for std_key in ("rows", "items", "scoring_points"):
            val = matrix_copy.get(std_key)
            if isinstance(val, list):
                std_rows = val
                break

        if std_rows is not None:
            for pos, r in enumerate(std_rows, start=1):
                if not isinstance(r, dict):
                    continue
                if coerce_score(r.get("score")) > 0:
                    continue
                rec_val = _lookup_recovered(r, row_pos=pos, allow_idx=True)
                if 0 < rec_val <= 100:
                    r["score"] = round(rec_val, 2)
                    if coerce_score(r.get("max_score")) <= 0:
                        r["max_score"] = round(rec_val, 2)
                    matrix_dirty = True
            if matrix_dirty:
                total_score = round(
                    sum(max(0.0, coerce_score(r.get("score"))) for r in std_rows if isinstance(r, dict)),
                    2,
                )
                category_scores: dict[str, float] = {}
                for r in std_rows:
                    if not isinstance(r, dict):
                        continue
                    cat = str(r.get("category") or "未分类").strip() or "未分类"
                    sc = max(0.0, coerce_score(r.get("score")))
                    category_scores[cat] = round(category_scores.get(cat, 0.0) + sc, 2)
                matrix_copy["total_score"] = total_score
                matrix_copy["category_scores"] = category_scores
                matrix_copy["row_count"] = len(std_rows)
        else:
            # 兼容嵌套分类字典旧结构
            row_counter = 0
            total_acc = 0.0
            cat_acc: dict[str, float] = {}

            def _walk_nested(obj: Any, cat_hint: str = "") -> None:
                nonlocal matrix_dirty, row_counter, total_acc
                if isinstance(obj, list):
                    for item in obj:
                        if not isinstance(item, dict):
                            continue
                        row_counter += 1
                        cur_sc = coerce_score(item.get("score"))
                        if cur_sc <= 0:
                            rec_val = _lookup_recovered(item, row_pos=row_counter, allow_idx=True)
                            if 0 < rec_val <= 100:
                                item["score"] = round(rec_val, 2)
                                if coerce_score(item.get("max_score")) <= 0:
                                    item["max_score"] = round(rec_val, 2)
                                cur_sc = round(rec_val, 2)
                                matrix_dirty = True
                        if cur_sc > 0:
                            total_acc += cur_sc
                            cat_key = str(item.get("category") or cat_hint or "未分类").strip() or "未分类"
                            cat_acc[cat_key] = round(cat_acc.get(cat_key, 0.0) + cur_sc, 2)
                elif isinstance(obj, dict):
                    for k, v in obj.items():
                        if k in ("warnings", "errors", "notes", "category_scores"):
                            continue
                        _walk_nested(v, cat_hint=cat_hint or str(k))

            _walk_nested(matrix_copy)
            if matrix_dirty:
                matrix_copy["total_score"] = round(total_acc, 2)
                matrix_copy["category_scores"] = cat_acc

        if matrix_dirty:
            analysis.scoring_matrix = matrix_copy
            any_dirty = True

    # 2) 同步回写 Analysis.dimensions["_key_points"]["scoring_points"] 并重算 summary
    if (
        isinstance(analysis.dimensions, dict)
        and isinstance(analysis.dimensions.get("_key_points"), dict)
        and isinstance(analysis.dimensions["_key_points"].get("scoring_points"), list)
    ):
        dims_copy = copy.deepcopy(analysis.dimensions)
        kp_copy = dims_copy["_key_points"]
        kp_dirty = False
        for pos, sp in enumerate(kp_copy["scoring_points"], start=1):
            if not isinstance(sp, dict):
                continue
            if coerce_score(sp.get("score")) > 0:
                continue
            rec_val = _lookup_recovered(sp, row_pos=pos, allow_idx=False)
            if 0 < rec_val <= 100:
                sp["score"] = round(rec_val, 2)
                if coerce_score(sp.get("max_score")) <= 0:
                    sp["max_score"] = round(rec_val, 2)
                kp_dirty = True
        if kp_dirty:
            from services.interpret.skills.key_points_skill import compute_key_points_summary

            kp_copy["summary"] = compute_key_points_summary(kp_copy)
            analysis.dimensions = dims_copy
            any_dirty = True

    return any_dirty


_SCORE_COVERAGE_TASK_TYPE = "score_coverage_check"


def _compute_outline_structure_signature(chapters: list | None) -> str:
    """按前序深度优先遍历目录节点，生成与前端同构的纯字符串结构签名。"""
    if not isinstance(chapters, list) or not chapters:
        return ""
    parts: list[str] = []

    def _walk(nodes: list, depth: int) -> None:
        for node in nodes:
            if isinstance(node, dict):
                title = str(node.get("title") or "").strip().lower()
                if title:
                    parts.append(f"{depth}:{title}")
                children = node.get("children")
                if isinstance(children, list) and children:
                    _walk(children, depth + 1)
            elif isinstance(node, str):
                title = node.strip().lower()
                if title:
                    parts.append(f"{depth}:{title}")

    _walk(chapters, 1)
    return "|".join(parts)


def _score_matrix_rows_info(matrix: Any) -> tuple[int, int, float]:
    """返回评分矩阵的 (总行数, 有效正分行数, 总分之和)。"""
    from services.check.skills._passage_matcher import coerce_score

    if not matrix:
        return 0, 0, 0.0
    rows: list[Any] = []
    count = 0
    scored_count = 0
    total = 0.0
    if isinstance(matrix, list):
        rows = matrix
    elif isinstance(matrix, dict):
        for std_key in ("rows", "items", "scoring_points"):
            val = matrix.get(std_key)
            if isinstance(val, list):
                rows = val
                break
        else:
            for k, v in matrix.items():
                if k in ("warnings", "errors", "notes", "category_scores"):
                    continue
                if isinstance(v, list):
                    rows.extend(v)
                elif isinstance(v, dict):
                    sc, ssc, ss = _score_matrix_rows_info(v)
                    count += sc
                    scored_count += ssc
                    total += ss
    for r in rows:
        if isinstance(r, dict):
            count += 1
            val = coerce_score(r.get("score"))
            if val > 0:
                scored_count += 1
                total += val
        elif isinstance(r, str) and r.strip():
            count += 1
    return count, scored_count, round(total, 2)


async def _evaluate_score_coverage_impl(
    project_id: str,
    db: AsyncSession,
    current_user: User,
    nodes: list | None = None,
    auto_save: bool = False,
    use_ai: bool = False,
    persist_result: bool = False,
    task: Any = None,
) -> dict:
    async def _check_cancelled() -> None:
        if task is not None and task.cancel_event.is_set():
            await db.rollback()
            raise asyncio.CancelledError("任务已取消")

    def _report_progress(progress: float, message: str) -> None:
        if task is not None and not task.cancel_event.is_set():
            task.progress = progress
            task.progress_message = message

    await _check_cancelled()
    _report_progress(0.12, "正在读取招标解读评分细则与当前目录结构...")

    project = await load_project_with_access(db, project_id, current_user)

    from services.interpret.persistence import (
        load_project_tender_docs,
        resolve_current_tender_version,
    )

    initial_tender_docs = await load_project_tender_docs(
        db, str(project.id), populate_existing=True
    )
    initial_tender_version = (
        resolve_current_tender_version(project, initial_tender_docs)
        if initial_tender_docs
        else ""
    )

    analysis_result = await db.execute(
        select(Analysis).where(Analysis.project_id == project.id)
    )
    analysis = analysis_result.scalar_one_or_none()

    from services.check.skills._passage_matcher import (
        build_matrix_from_scoring_points,
        coerce_score,
        extract_analysis_context,
    )

    analysis_ctx = extract_analysis_context(analysis)
    scoring_points = analysis_ctx.get("scoring_points") or []
    key_points = analysis_ctx.get("key_points")

    def _matrix_has_unscored(matrix: Any) -> bool:
        if not matrix:
            return True
        t_cnt, s_cnt, t_sum = _score_matrix_rows_info(matrix)
        return t_cnt == 0 or s_cnt < t_cnt or t_sum <= 0

    def _should_refresh_matrix(current: Any, candidate: Any) -> bool:
        if not candidate:
            return False
        c_total, c_scored, c_sum = _score_matrix_rows_info(candidate)
        if c_total == 0:
            return False
        if not current:
            return True
        cur_total, cur_scored, cur_sum = _score_matrix_rows_info(current)
        if cur_total == 0:
            return True
        if cur_sum <= 0 and c_sum > 0:
            return True
        if c_scored > cur_scored and c_sum > cur_sum:
            return True
        if cur_scored < cur_total and c_total >= cur_total and (c_scored > cur_scored or c_sum > cur_sum):
            return True
        if c_total >= cur_total and c_scored >= cur_scored and c_sum > cur_sum:
            return True
        return False

    scoring_matrix = analysis.scoring_matrix if analysis and analysis.scoring_matrix else None
    if scoring_matrix and _score_matrix_rows_info(scoring_matrix)[0] == 0:
        scoring_matrix = None

    analysis_dirty = False

    if scoring_points:
        # 优先从 scoring_points 推导评分矩阵；只要存在 score<=0 条目或候选矩阵有效计分项更多/总分更高，立即刷新并回写
        candidate_from_sp = build_matrix_from_scoring_points(scoring_points)
        if _should_refresh_matrix(scoring_matrix, candidate_from_sp):
            scoring_matrix = candidate_from_sp
            if analysis is not None:
                analysis.scoring_matrix = copy.deepcopy(scoring_matrix)
                analysis_dirty = True
                await db.flush()

    if (not scoring_matrix or _matrix_has_unscored(scoring_matrix)) and analysis and analysis.dimensions:
        # 兜底/修复：存在 score<=0 条目或解读仅产出 15 维度 dimensions 时，从 scoring 维度重新推导并按需刷新
        from services.interpret.skills.scoring_matrix_skill import build_matrix_from_dimensions

        candidate_from_dims = build_matrix_from_dimensions(
            analysis_ctx.get("clean_dims") or analysis.dimensions
        )
        if _should_refresh_matrix(scoring_matrix, candidate_from_dims):
            scoring_matrix = candidate_from_dims
            analysis.scoring_matrix = copy.deepcopy(scoring_matrix)
            analysis_dirty = True
            await db.flush()

    if not scoring_matrix and not scoring_points:
        raise HTTPException(
            status_code=400,
            detail="暂无评分矩阵数据：请先在「招标解读」页完成解读（需提取到评分细则），或确认招标文件包含评分办法",
        )

    await _check_cancelled()

    # 当仍存在 score <= 0 的条目时，回溯项目多文档招标原文提取评分相关片段，供表格确定性恢复与 AI 顺带补分使用
    has_unscored_items = (
        (bool(scoring_matrix) and _matrix_has_unscored(scoring_matrix))
        or any(
            isinstance(sp, dict) and coerce_score(sp.get("score")) <= 0
            for sp in scoring_points
        )
    )
    tender_scoring_context = ""
    if has_unscored_items:
        _report_progress(0.28, "正在回溯招标原件评分表补全单项分值...")
        try:
            tender_corpus, _ = await _get_project_multi_doc_corpus(db, project)
            if (tender_corpus or "").strip():
                from services.interpret.skills.key_points_skill import build_topic_context
                from services.interpret.skills.scoring_matrix_skill import (
                    _SCORING_HEADINGS,
                    _SCORING_KEYWORDS,
                )

                tender_scoring_context = build_topic_context(
                    text=tender_corpus,
                    keywords=_SCORING_KEYWORDS,
                    heading_keywords=_SCORING_HEADINGS,
                    budget=24000,
                    table_boost=True,
                )
        except Exception as corpus_err:
            logger.warning(f"[评分覆盖率] 提取招标评分原文片段失败，跳过原文补分: {corpus_err}")
            tender_scoring_context = ""
    else:
        _report_progress(0.28, "已加载评分细则，准备执行 AI 语义逐项对标...")

    await _check_cancelled()

    outline_sections: list = []
    saved_outline = False
    db_outline: Outline | None = None
    if isinstance(nodes, list) and len(nodes) > 0:
        tree_data = _nodes_to_outline_tree(nodes)
        outline_result = await db.execute(
            select(Outline).where(Outline.project_id == project.id)
        )
        db_outline = outline_result.scalar_one_or_none()
        if auto_save:
            if (
                db_outline
                and isinstance(db_outline.tree, dict)
                and "coverage" in db_outline.tree
                and "coverage" not in tree_data
            ):
                tree_data["coverage"] = db_outline.tree["coverage"]
            if (
                db_outline
                and isinstance(db_outline.tree, dict)
                and isinstance(db_outline.tree.get("score_coverage_result"), dict)
                and db_outline.tree.get("score_coverage_result")
                and "score_coverage_result" not in tree_data
            ):
                tree_data["score_coverage_result"] = copy.deepcopy(
                    db_outline.tree["score_coverage_result"]
                )
            db_outline = await upsert_outline(
                db,
                project.id,
                tree_data,
                mode=db_outline.mode if db_outline else "free",
                score_mapping=db_outline.score_mapping if db_outline else {},
                match_by_node_id=True,
                version_source="manual_save",
                version_note="补齐评分章节前备份",
            )
            await db.commit()
            saved_outline = True
        outline_sections = [
            n for n in (tree_data.get("chapters") or []) if isinstance(n, (dict, str))
        ]
    else:
        outline_result = await db.execute(
            select(Outline).where(Outline.project_id == project.id)
        )
        db_outline = outline_result.scalar_one_or_none()
        if db_outline and db_outline.tree:
            # 保留完整章节节点树（含 1~4 级子节），供 ScoreCoverageSkill 递归匹配评分项
            if isinstance(db_outline.tree, dict):
                raw_nodes = db_outline.tree.get("chapters", []) or []
            elif isinstance(db_outline.tree, list):
                raw_nodes = db_outline.tree
            else:
                raw_nodes = []
            outline_sections = [n for n in raw_nodes if isinstance(n, (dict, str))]

    await _check_cancelled()

    from services.generate.skills.structure_template_skill import ScoreCoverageSkill

    gateway = None
    effective_use_ai = bool(use_ai)
    if effective_use_ai:
        from services.llm_factory import AgentDisabledError

        try:
            gateway = await get_agent_llm("outline", db, fallback_gateway=get_llm_gateway())
        except (AgentDisabledError, Exception) as llm_err:
            logger.warning(
                f"[评分覆盖率] 获取 outline Agent LLM 失败，优雅降级为高精度规则核对: {llm_err}"
            )
            gateway = None
            effective_use_ai = False

    skill = ScoreCoverageSkill()
    ctx = SkillContext(
        project_id=project_id,
        db=db,
        llm=gateway,
        parameters={
            "scoring_matrix": scoring_matrix or {},
            "scoring_points": scoring_points,
            "key_points": key_points,
            "outline_sections": outline_sections,
            "use_ai": effective_use_ai,
            "tender_scoring_context": tender_scoring_context,
        },
    )

    if task is not None:
        await _check_cancelled()
        stage3_msg = "正在通过 AI 语义逐项核对评分细则与 1~4 级目录..."
        _report_progress(0.45, stage3_msg)
        skill_exec_task = asyncio.create_task(skill.safe_execute(ctx))

        async def _heartbeat() -> None:
            cur_progress = 0.45
            while not skill_exec_task.done():
                if task.cancel_event.is_set():
                    skill_exec_task.cancel()
                    return
                try:
                    await asyncio.wait_for(task.cancel_event.wait(), timeout=1.2)
                    skill_exec_task.cancel()
                    return
                except asyncio.TimeoutError:
                    if not skill_exec_task.done() and not task.cancel_event.is_set():
                        cur_progress = min(0.85, round(cur_progress + 0.05, 2))
                        task.progress = cur_progress
                        task.progress_message = stage3_msg

        heartbeat_task = asyncio.create_task(_heartbeat())
        try:
            skill_result = await skill_exec_task
        except asyncio.CancelledError:
            if not skill_exec_task.done():
                skill_exec_task.cancel()
                try:
                    await skill_exec_task
                except BaseException:
                    pass
            await db.rollback()
            raise asyncio.CancelledError("任务已取消")
        finally:
            if not heartbeat_task.done():
                heartbeat_task.cancel()
                try:
                    await heartbeat_task
                except BaseException:
                    pass

        await _check_cancelled()
    else:
        skill_result = await skill.safe_execute(ctx)

    _report_progress(0.92, "正在汇总缺漏项建议并持久化保存核对结果...")
    await _check_cancelled()

    needs_commit = analysis_dirty
    tender_version_drifted = False
    live_tender_version = initial_tender_version

    if skill_result.success and isinstance(skill_result.data, dict):
        # 写回前复查当前招标附件版本，防止任务执行期间附件被删换导致旧版本结果污染库
        fresh_project = (
            await db.execute(
                select(Project)
                .where(Project.id == project.id)
                .execution_options(populate_existing=True)
            )
        ).scalar_one_or_none()
        live_tender_docs = await load_project_tender_docs(
            db, str(project.id), populate_existing=True
        )
        live_tender_version = (
            resolve_current_tender_version(fresh_project or project, live_tender_docs)
            if live_tender_docs
            else ""
        )
        if initial_tender_version and live_tender_version != initial_tender_version:
            tender_version_drifted = True

        skill_result.data["checked_at"] = datetime.now().isoformat(timespec="seconds")
        skill_result.data["outline_fingerprint"] = _compute_outline_structure_signature(
            outline_sections
        )
        skill_result.data["tender_version"] = live_tender_version

    # 若本次从招标原文表格 / AI 核对 / 增强解析中恢复出了真实分值，持久化回写 Analysis.scoring_matrix 与 _key_points
    if (
        not tender_version_drifted
        and skill_result.success
        and isinstance(skill_result.data, dict)
        and analysis is not None
    ):
        recovered_scores = skill_result.data.get("recovered_scores")
        if isinstance(recovered_scores, list) and recovered_scores:
            if _apply_recovered_scores_to_analysis(
                analysis,
                recovered_scores,
                fallback_matrix=scoring_matrix if isinstance(scoring_matrix, dict) else None,
            ):
                needs_commit = True
        elif analysis_dirty and isinstance(scoring_matrix, dict):
            pre_recovered = [
                {
                    "idx": pos,
                    "sp_id": str(r.get("id") or r.get("sp_id") or ""),
                    "item_name": str(r.get("item") or r.get("name") or ""),
                    "score": coerce_score(r.get("score")),
                }
                for pos, r in enumerate(scoring_matrix.get("rows") or [], start=1)
                if isinstance(r, dict) and coerce_score(r.get("score")) > 0
            ]
            if pre_recovered and _apply_recovered_scores_to_analysis(
                analysis,
                pre_recovered,
                fallback_matrix=scoring_matrix,
            ):
                needs_commit = True

    # AI 语义核对成功后，将更新后的节点 score_mapping 缓存回写到 Outline.tree（下次普通打开 0 延迟秒读）
    if (
        not tender_version_drifted
        and effective_use_ai
        and skill_result.success
        and isinstance(skill_result.data, dict)
        and skill_result.data.get("used_ai")
        and db_outline is not None
        and isinstance(db_outline.tree, dict)
    ):
        updated_score_mappings = skill_result.data.get("node_score_mappings")
        if isinstance(updated_score_mappings, dict):
            evaluated_ids = _collect_outline_node_ids(outline_sections)
            updated_tree, dirty = _apply_score_mappings_to_outline_tree(
                db_outline.tree,
                updated_score_mappings,
                evaluated_ids,
            )
            if dirty:
                db_outline.tree = updated_tree
                needs_commit = True

    # 持久化最新核对结果到 Outline.tree["score_coverage_result"]（刷新页面秒级回显不丢失）
    if (
        not tender_version_drifted
        and (persist_result or effective_use_ai or auto_save)
        and skill_result.success
        and isinstance(skill_result.data, dict)
        and db_outline is not None
        and isinstance(db_outline.tree, dict)
    ):
        updated_tree = dict(db_outline.tree)
        updated_tree["score_coverage_result"] = copy.deepcopy(skill_result.data)
        db_outline.tree = updated_tree
        needs_commit = True

    if needs_commit:
        await _check_cancelled()
        await db.commit()

    if skill_result.success and isinstance(skill_result.data, dict):
        rate = skill_result.data.get("coverage_rate", 0)
        _report_progress(1.0, f"评分项 AI 核对完成（覆盖率 {rate}%，结果已保存）")
    else:
        _report_progress(1.0, skill_result.error or "评分项核对失败")

    resp = {
        "success": skill_result.success,
        "data": skill_result.data,
        "error": skill_result.error,
    }
    if saved_outline:
        resp["saved"] = True
    return resp


async def _do_evaluate_score_coverage_task(
    task,
    project_id: str,
    user_id: str,
    nodes: list | None = None,
    auto_save: bool = False,
    use_ai: bool = False,
) -> dict:
    """后台异步执行评分项漏项核对，回报分阶段进度并持久化结果。"""
    from services.database import async_session
    from services.middleware.rbac_middleware import get_or_create_local_user

    session_factory = async_session()
    async with session_factory() as bg_db:
        try:
            if task is not None and task.cancel_event.is_set():
                raise asyncio.CancelledError("任务已取消")

            bg_user: User | None = None
            if user_id:
                bg_user = (
                    await bg_db.execute(select(User).where(User.id == str(user_id)))
                ).scalar_one_or_none()
            if bg_user is None and not get_settings().is_auth_required():
                bg_user = await get_or_create_local_user(bg_db)
            if bg_user is None:
                return {"success": False, "error": "用户不存在或会话已失效"}

            return await _evaluate_score_coverage_impl(
                project_id=project_id,
                db=bg_db,
                current_user=bg_user,
                nodes=nodes,
                auto_save=auto_save,
                use_ai=use_ai,
                persist_result=True,
                task=task,
            )
        except asyncio.CancelledError:
            await bg_db.rollback()
            raise
        except HTTPException as http_exc:
            await bg_db.rollback()
            detail = str(http_exc.detail or "评分项核对失败")
            if task is not None:
                task.progress_message = detail
            return {
                "success": False,
                "error": detail,
                "status_code": http_exc.status_code,
            }
        except Exception as e:
            await bg_db.rollback()
            logger.error(f"[评分覆盖率后台核对] 异常 project_id={project_id}: {e}")
            return {"success": False, "error": str(e)}


@router.get("/{project_id}/score-coverage")
async def get_score_coverage(
    project_id: str,
    use_ai: bool = False,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    return await _evaluate_score_coverage_impl(
        project_id=project_id,
        db=db,
        current_user=current_user,
        use_ai=use_ai,
    )


@router.post("/{project_id}/score-coverage")
async def evaluate_score_coverage(
    project_id: str,
    use_ai: bool = False,
    async_mode: bool = Query(
        False,
        description="是否以异步后台任务方式执行核对并实时回报进度",
    ),
    body: dict | None = Body(default=None),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """实时评估大纲评分覆盖率：支持传入前端未落库节点树、按需 AI 语义核对、异步后台任务进度回报与结果持久化。"""
    payload = body if isinstance(body, dict) else {}
    nodes = payload.get("nodes")
    auto_save = bool(payload.get("auto_save", False))
    effective_use_ai = bool(payload.get("use_ai", use_ai))
    effective_async = bool(async_mode or payload.get("async_mode", False))
    persist = bool(payload.get("persist", False))

    if not effective_async:
        return await _evaluate_score_coverage_impl(
            project_id=project_id,
            db=db,
            current_user=current_user,
            nodes=nodes if isinstance(nodes, list) else None,
            auto_save=auto_save,
            use_ai=effective_use_ai,
            persist_result=persist,
        )

    project = await load_project_with_access(db, project_id, current_user)

    # 快速预检项目是否存在可用评分数据，缺失时立即抛 400 让前端秒级感知
    analysis = (
        await db.execute(select(Analysis).where(Analysis.project_id == project.id))
    ).scalar_one_or_none()
    from services.check.skills._passage_matcher import extract_analysis_context

    analysis_ctx = extract_analysis_context(analysis)
    scoring_points = analysis_ctx.get("scoring_points") or []
    scoring_matrix = analysis.scoring_matrix if analysis and analysis.scoring_matrix else None
    if scoring_matrix and _score_matrix_rows_info(scoring_matrix)[0] == 0:
        scoring_matrix = None
    if not scoring_matrix and not scoring_points and analysis and analysis.dimensions:
        from services.interpret.skills.scoring_matrix_skill import build_matrix_from_dimensions

        candidate_from_dims = build_matrix_from_dimensions(
            analysis_ctx.get("clean_dims") or analysis.dimensions
        )
        if _score_matrix_rows_info(candidate_from_dims)[0] > 0:
            scoring_matrix = candidate_from_dims
    if not scoring_matrix and not scoring_points:
        raise HTTPException(
            status_code=400,
            detail="暂无评分矩阵数据：请先在「招标解读」页完成解读（需提取到评分细则），或确认招标文件包含评分办法",
        )

    tm = TaskManager.instance()
    active_tasks = tm.list_tasks(
        project_id=str(project.id),
        task_types={_SCORE_COVERAGE_TASK_TYPE},
        active_only=True,
    )
    running = active_tasks[0] if active_tasks else None
    if running is not None:
        if not auto_save and not running.cancel_event.is_set():
            return {
                "task_id": running.task_id,
                "task_type": _SCORE_COVERAGE_TASK_TYPE,
                "status": running.status.value,
                "already_running": True,
            }
        if auto_save:
            for active_t in active_tasks:
                tm.cancel_task(active_t.task_id)

    task = await tm.submit(
        _SCORE_COVERAGE_TASK_TYPE,
        _do_evaluate_score_coverage_task,
        str(project.id),
        str(current_user.id),
        nodes if isinstance(nodes, list) else None,
        auto_save,
        effective_use_ai,
        pass_task=True,
        owner_id=str(current_user.id),
        project_id=str(project.id),
        meta={"use_ai": effective_use_ai, "auto_save": auto_save},
    )
    return {
        "task_id": task.task_id,
        "task_type": _SCORE_COVERAGE_TASK_TYPE,
        "status": task.status.value,
        "already_running": False,
    }


@router.get("/{project_id}/chapters")
async def list_chapters(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """列出项目章节（大纲生成后自动落库），供前端下拉选择，无需手输章节ID。"""
    project = await load_project_with_access(db, project_id, current_user)

    chapter_result = await db.execute(
        select(Chapter)
        .where(Chapter.project_id == project_id)
        .order_by(Chapter.sort_order)
    )
    chapters = chapter_result.scalars().all()

    outline_result = await db.execute(
        select(Outline).where(Outline.project_id == project_id)
    )
    outline = outline_result.scalar_one_or_none()

    # 兼容历史项目：章节表为空但已存在大纲时，自动从大纲补建章节（无需重新生成大纲）
    if not chapters:
        if outline and isinstance(outline.tree, dict) and outline.tree.get("chapters"):
            await _sync_chapters_from_outline(db, project_id, outline, outline.tree)
            await db.commit()
            chapter_result = await db.execute(
                select(Chapter)
                .where(Chapter.project_id == project_id)
                .order_by(Chapter.sort_order)
            )
            chapters = chapter_result.scalars().all()

    from services.company_vault import evaluate_chapters_export_readiness
    from services.generate.skills.content_gen_skill import strip_leaked_selfcheck
    from services.generate.subsection_ops import parse_chapter_subsections

    chapter_readiness = evaluate_chapters_export_readiness(chapters)

    chapter_items: list[dict[str, Any]] = []
    for ch in chapters:
        outline_node = _resolve_chapter_outline_node(outline, str(ch.id), ch.title)
        parsed_subs = (
            parse_chapter_subsections(strip_leaked_selfcheck(ch.content or ""), outline_node)["subsections"]
            if outline_node is not None
            else []
        )
        chapter_items.append({
            "id": ch.id,
            "node_id": str(outline_node.get("id") or "") if isinstance(outline_node, dict) else "",
            "title": ch.title,
            "status": ch.status,
            "mode": ch.mode,
            "word_count": ch.word_count,
            "sort_order": ch.sort_order,
            "has_supplement": bool(_get_chapter_supplement(project, ch.id).strip()),
            "has_illustration": _chapter_illustration_path(project_id, ch.id).exists(),
            "revision_count": len(_get_chapter_revisions(project, ch.id)),
            "version_count": len(_get_chapter_versions(project, ch.id)),
            "subsections": [
                {
                    "sub_node_id": s["sub_node_id"],
                    "title": s["title"],
                    "level": s["level"],
                    "parent_id": s["parent_id"],
                    "parent_title": s["parent_title"],
                    "ancestor_ids": s.get("ancestor_ids", []),
                    "ancestor_titles": s.get("ancestor_titles", []),
                    "word_count": s["word_count"],
                    "has_content": s["has_content"],
                    "matched": s["matched"],
                }
                for s in parsed_subs
            ],
        })

    return {
        "success": True,
        "chapters": chapter_items,
        "completed_chapters": chapter_readiness["completed_chapters"],
        "total_chapters": chapter_readiness["total_chapters"],
        "progress_ratio": chapter_readiness["progress_ratio"],
        "can_formal_export": chapter_readiness["can_formal_export"],
        "can_draft_export": chapter_readiness["can_draft_export"],
        "unready_chapters": chapter_readiness["unready_chapters"],
    }


@router.get("/{project_id}/content/{chapter_id}")
async def get_chapter_content(
    project_id: str,
    chapter_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """读取章节已生成正文、用户补充说明及本章关联招标要点提示。"""
    project = await load_project_with_access(db, project_id, current_user)

    chapter_result = await db.execute(
        select(Chapter).where(Chapter.id == chapter_id, Chapter.project_id == project_id)
    )
    chapter = chapter_result.scalar_one_or_none()
    if not chapter:
        raise HTTPException(status_code=404, detail="章节不存在")

    outline_result = await db.execute(
        select(Outline).where(Outline.project_id == project_id)
    )
    outline = outline_result.scalar_one_or_none()
    chapter_outline_text = _extract_chapter_outline(outline, chapter.title, chapter_id=str(chapter.id))

    analysis_result = await db.execute(
        select(Analysis).where(Analysis.project_id == project_id)
    )
    analysis = analysis_result.scalar_one_or_none()

    from services.generate.skills.content_gen_skill import strip_leaked_selfcheck

    clean_chapter_text = strip_leaked_selfcheck(chapter.content or "")
    illustration_data_url = _read_chapter_illustration_data_url(project_id, chapter.id)
    return {
        "success": True,
        "chapter": {
            "id": chapter.id,
            "title": chapter.title,
            "content": clean_chapter_text,
            "status": chapter.status,
            "mode": chapter.mode,
            "word_count": len(clean_chapter_text.strip()) if clean_chapter_text else 0,
            "sort_order": chapter.sort_order,
            "supplement": _get_chapter_supplement(project, chapter.id),
            "has_illustration": illustration_data_url is not None,
            "illustration_data_url": illustration_data_url,
            "illustration_version_count": len(
                _get_chapter_illustration_versions(project, project_id, chapter.id)
            ),
            "chapter_hints": _build_chapter_hints(analysis, chapter.title, chapter_outline_text),
            "revision_history": _get_chapter_revisions(project, chapter.id),
            "versions": _get_chapter_versions(project, chapter.id),
        },
    }


@router.put("/{project_id}/content/{chapter_id}")
async def save_chapter_content(
    project_id: str,
    chapter_id: str,
    body: dict,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """手动编辑/保存章节正文或本章用户补充说明。"""
    project = await load_project_with_access(db, project_id, current_user)

    chapter_result = await db.execute(
        select(Chapter).where(Chapter.id == chapter_id, Chapter.project_id == project_id)
    )
    chapter = chapter_result.scalar_one_or_none()
    if not chapter:
        raise HTTPException(status_code=404, detail="章节不存在")

    payload = body if isinstance(body, dict) else {}

    if "content" in payload and payload["content"] is not None:
        from services.generate.skills.content_gen_skill import strip_leaked_selfcheck

        new_content = strip_leaked_selfcheck(str(payload["content"]))
        normalized_content = new_content if new_content.strip() else ""
        old_content = strip_leaked_selfcheck(chapter.content or "")
        if old_content.strip() and normalized_content.strip() != old_content.strip():
            _push_chapter_version(
                project,
                chapter.id,
                old_content,
                source="manual_edit",
                note="手动修改前版本",
            )
        chapter.content = normalized_content
        chapter.word_count = len(normalized_content.strip())
        chapter.status = "generated" if normalized_content else "pending"
        if normalized_content and project.status in (
            ProjectStatus.CREATED.value,
            ProjectStatus.INTERPRETING.value,
            ProjectStatus.ANALYZING.value,
            ProjectStatus.OUTLINING.value,
        ):
            project.status = ProjectStatus.GENERATING.value
        elif not normalized_content:
            await db.flush()
            await _reconcile_project_status_strict(db, project)

    if "supplement" in payload and payload["supplement"] is not None:
        _set_chapter_supplement(project, chapter.id, str(payload["supplement"]))

    await db.commit()

    return {
        "success": True,
        "chapter": {
            "id": chapter.id,
            "title": chapter.title,
            "content": chapter.content or "",
            "status": chapter.status,
            "mode": chapter.mode,
            "word_count": chapter.word_count,
            "sort_order": chapter.sort_order,
            "supplement": _get_chapter_supplement(project, chapter.id),
            "has_illustration": _chapter_illustration_path(project_id, chapter.id).exists(),
            "revision_history": _get_chapter_revisions(project, chapter.id),
            "versions": _get_chapter_versions(project, chapter.id),
        },
    }


@router.delete("/{project_id}/content/{chapter_id}/revisions/{revision_id}")
async def delete_chapter_revision(
    project_id: str,
    chapter_id: str,
    revision_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """删除单条章节多轮修改建议记录。"""
    project = await load_project_with_access(db, project_id, current_user)
    chapter_result = await db.execute(
        select(Chapter).where(Chapter.id == chapter_id, Chapter.project_id == project_id)
    )
    chapter = chapter_result.scalar_one_or_none()
    if not chapter:
        raise HTTPException(status_code=404, detail="章节不存在")

    updated_list = _delete_chapter_revision(project, chapter.id, revision_id)
    await db.commit()
    return {"success": True, "revision_history": updated_list}


@router.delete("/{project_id}/content/{chapter_id}/revisions")
async def clear_chapter_revisions(
    project_id: str,
    chapter_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """清空指定章节的全部多轮修改建议记录。"""
    project = await load_project_with_access(db, project_id, current_user)
    chapter_result = await db.execute(
        select(Chapter).where(Chapter.id == chapter_id, Chapter.project_id == project_id)
    )
    chapter = chapter_result.scalar_one_or_none()
    if not chapter:
        raise HTTPException(status_code=404, detail="章节不存在")

    _clear_chapter_revisions(project, chapter.id)
    await db.commit()
    return {"success": True, "revision_history": []}


@router.post("/{project_id}/content/{chapter_id}/versions/{version_id}/restore")
async def restore_chapter_version(
    project_id: str,
    chapter_id: str,
    version_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """回退章节正文至指定历史版本快照，并按大纲小节覆盖度真实评估状态、同步项目状态。"""
    await load_project_with_access(db, project_id, current_user)
    await db.rollback()

    from services.database import async_session as get_session_factory
    from services.generate.subsection_ops import (
        collect_subsection_units,
        evaluate_chapter_status_from_subsections,
    )

    async with _get_chapter_write_lock(str(chapter_id)):
        session_factory = get_session_factory()
        async with session_factory() as write_db:
            project = (
                await write_db.execute(
                    select(Project)
                    .where(Project.id == project_id)
                    .execution_options(populate_existing=True)
                )
            ).scalar_one_or_none()
            if not project:
                raise HTTPException(status_code=404, detail="项目不存在")
            chapter = (
                await write_db.execute(
                    select(Chapter)
                    .where(Chapter.id == chapter_id, Chapter.project_id == project_id)
                    .execution_options(populate_existing=True)
                )
            ).scalar_one_or_none()
            if not chapter:
                raise HTTPException(status_code=404, detail="章节不存在")

            versions = _get_chapter_versions(project, chapter.id)
            target = next((v for v in versions if v.get("id") == version_id), None)
            if target is None:
                raise HTTPException(status_code=404, detail="历史版本不存在")

            target_content = str(target.get("content") or "")
            old_content = chapter.content or ""
            if old_content.strip() != target_content.strip():
                remaining = [v for v in versions if v.get("id") != version_id]
                _set_chapter_versions(project, chapter.id, remaining)
                if old_content.strip():
                    _push_chapter_version(
                        project,
                        chapter.id,
                        old_content,
                        source="rollback_backup",
                        note="回退前自动备份",
                    )

            outline = (
                await write_db.execute(
                    select(Outline)
                    .where(Outline.project_id == project_id)
                    .execution_options(populate_existing=True)
                )
            ).scalar_one_or_none()
            outline_node = _resolve_chapter_outline_node(outline, str(chapter.id), chapter.title)

            chapter.content = target_content
            chapter.word_count = len(target_content.strip())
            if outline_node is not None and collect_subsection_units(outline_node):
                # 传入 current_status="pending"，确保仅含部分小节的历史快照恢复后标为 partial 而非洗白为 generated
                chapter.status = evaluate_chapter_status_from_subsections(
                    target_content,
                    outline_node,
                    current_status="pending",
                )
            else:
                chapter.status = "generated" if target_content.strip() else "pending"

            if (
                chapter.status == "generated"
                and target_content.strip()
                and project.status
                in (
                    ProjectStatus.CREATED.value,
                    ProjectStatus.INTERPRETING.value,
                    ProjectStatus.ANALYZING.value,
                    ProjectStatus.OUTLINING.value,
                )
            ):
                project.status = ProjectStatus.GENERATING.value

            await write_db.flush()
            await _reconcile_project_status_strict(write_db, project)
            await write_db.commit()

            return {
                "success": True,
                "chapter": {
                    "id": chapter.id,
                    "title": chapter.title,
                    "content": chapter.content or "",
                    "status": chapter.status,
                    "mode": chapter.mode,
                    "word_count": chapter.word_count,
                    "sort_order": chapter.sort_order,
                    "supplement": _get_chapter_supplement(project, chapter.id),
                    "has_illustration": _chapter_illustration_path(project_id, chapter.id).exists(),
                    "revision_history": _get_chapter_revisions(project, chapter.id),
                    "versions": _get_chapter_versions(project, chapter.id),
                },
            }


@router.put("/{project_id}/content/{chapter_id}/illustration")
async def save_chapter_illustration(
    project_id: str,
    chapter_id: str,
    body: dict,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """把前端预览或生成的配图原子绑定到指定章节，并留存最近 5 版磁盘历史，供导出 Word/PDF 嵌入。"""
    await load_project_with_access(db, project_id, current_user)
    chapter = (
        await db.execute(
            select(Chapter).where(Chapter.id == chapter_id, Chapter.project_id == project_id)
        )
    ).scalar_one_or_none()
    if not chapter:
        raise HTTPException(status_code=404, detail="章节不存在")

    await db.rollback()
    saved = await _save_illustration_data(project_id, chapter_id, body or {})
    if not saved:
        raise HTTPException(status_code=400, detail="无效的配图数据")

    from services.database import async_session as get_session_factory

    versions: list[dict[str, Any]] = []
    async with get_session_factory()() as read_db:
        fresh_project = (
            await read_db.execute(
                select(Project)
                .where(Project.id == project_id)
                .execution_options(populate_existing=True)
            )
        ).scalar_one_or_none()
        versions = _get_chapter_illustration_versions(
            fresh_project, project_id, chapter_id, include_data_url=True
        )
    return {
        "success": True,
        "chapter_id": chapter_id,
        "saved": True,
        "illustration_data_url": _read_chapter_illustration_data_url(project_id, chapter_id),
        "versions": versions,
    }


@router.get("/{project_id}/content/{chapter_id}/illustration/versions")
async def list_chapter_illustration_versions(
    project_id: str,
    chapter_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """获取章节持久化的 AI 配图历史版本列表（纯本地磁盘图片，最多保留最近 5 版，最新在前）。"""
    project = await load_project_with_access(db, project_id, current_user)
    chapter = (
        await db.execute(
            select(Chapter).where(Chapter.id == chapter_id, Chapter.project_id == project_id)
        )
    ).scalar_one_or_none()
    if not chapter:
        raise HTTPException(status_code=404, detail="章节不存在")

    current_data_url = _read_chapter_illustration_data_url(project_id, chapter.id)
    versions = _get_chapter_illustration_versions(
        project, project_id, chapter.id, include_data_url=True
    )
    return {
        "success": True,
        "chapter_id": chapter.id,
        "has_illustration": current_data_url is not None,
        "illustration_data_url": current_data_url,
        "versions": versions,
        "total": len(versions),
    }


@router.post("/{project_id}/content/{chapter_id}/illustration/versions/{version_id}/restore")
async def restore_chapter_illustration_version(
    project_id: str,
    chapter_id: str,
    version_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """一键将章节配图恢复为指定本地历史版本（使用临时文件原子替换）。"""
    await load_project_with_access(db, project_id, current_user)
    chapter_exists = (
        await db.execute(
            select(Chapter.id).where(Chapter.id == chapter_id, Chapter.project_id == project_id)
        )
    ).scalar_one_or_none()
    if not chapter_exists:
        raise HTTPException(status_code=404, detail="章节不存在")

    vpath = _chapter_illustration_version_path(project_id, chapter_id, version_id)
    if vpath is None or not vpath.is_file():
        raise HTTPException(status_code=404, detail="历史配图版本不存在")

    await db.rollback()
    from services.database import async_session as get_session_factory

    async with _get_chapter_write_lock(str(chapter_id)):
        async with get_session_factory()() as write_db:
            project = (
                await write_db.execute(
                    select(Project)
                    .where(Project.id == project_id)
                    .execution_options(populate_existing=True)
                )
            ).scalar_one_or_none()
            if not project:
                raise HTTPException(status_code=404, detail="项目不存在")

            versions_meta = _get_chapter_illustration_versions(project, project_id, chapter_id)
            target = next((v for v in versions_meta if v.get("version_id") == version_id), None)
            if target is None or not vpath.is_file():
                raise HTTPException(status_code=404, detail="历史配图版本不存在")

            raw_bytes = vpath.read_bytes()
            valid_img = await asyncio.to_thread(_verify_image_bytes, raw_bytes)
            if not valid_img:
                raise HTTPException(status_code=400, detail="历史配图文件已损坏，无法恢复")

            # 若当前磁盘存在尚未纳入版本表的配图（如旧版直接写入的磁盘文件），先保底备份再恢复目标版
            cur_path = _chapter_illustration_path(project_id, chapter_id)
            if cur_path.is_file():
                cur_bytes = cur_path.read_bytes()
                if cur_bytes:
                    cur_sha = hashlib.sha256(cur_bytes).hexdigest()
                    raw_vers = (
                        (project.config or {}).get("chapter_illustration_versions", {}).get(str(chapter_id), [])
                        if isinstance(project.config, dict)
                        else []
                    )
                    already_recorded = any(
                        isinstance(it, dict)
                        and (
                            str(it.get("sha256") or "") == cur_sha
                            or (
                                (vp := _chapter_illustration_version_path(project_id, chapter_id, str(it.get("version_id") or "")))
                                is not None
                                and _compute_file_sha256(vp) == cur_sha
                            )
                        )
                        for it in (raw_vers if isinstance(raw_vers, list) else [])
                    )
                    if not already_recorded:
                        _record_illustration_version_on_project(
                            project,
                            project_id,
                            chapter_id,
                            cur_bytes,
                            prompt="回退前配图备份",
                            ensure_existing_snapshot=False,
                        )
                        await write_db.commit()

            _atomic_write_bytes(cur_path, raw_bytes)
            updated_versions = _get_chapter_illustration_versions(
                project, project_id, chapter_id, include_data_url=True
            )
            return {
                "success": True,
                "chapter_id": chapter_id,
                "restored_version_id": version_id,
                "has_illustration": True,
                "prompt": str(target.get("prompt") or ""),
                "illustration_data_url": f"data:image/png;base64,{base64.b64encode(raw_bytes).decode('ascii')}",
                "versions": updated_versions,
            }


@router.delete("/{project_id}/content/{chapter_id}/illustration")
async def delete_chapter_illustration(
    project_id: str,
    chapter_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """移除并解绑当前章节配图（自动保留历史版本供误删找回）。"""
    await load_project_with_access(db, project_id, current_user)
    chapter_exists = (
        await db.execute(
            select(Chapter.id).where(Chapter.id == chapter_id, Chapter.project_id == project_id)
        )
    ).scalar_one_or_none()
    if not chapter_exists:
        raise HTTPException(status_code=404, detail="章节不存在")

    await db.rollback()
    from services.database import async_session as get_session_factory

    async with _get_chapter_write_lock(str(chapter_id)):
        async with get_session_factory()() as write_db:
            project = (
                await write_db.execute(
                    select(Project)
                    .where(Project.id == project_id)
                    .execution_options(populate_existing=True)
                )
            ).scalar_one_or_none()
            if not project:
                raise HTTPException(status_code=404, detail="项目不存在")

            cur_path = _chapter_illustration_path(project_id, chapter_id)
            existed = cur_path.is_file()
            if existed:
                try:
                    cur_bytes = cur_path.read_bytes()
                except Exception:
                    cur_bytes = b""
                if cur_bytes:
                    cur_sha = hashlib.sha256(cur_bytes).hexdigest()
                    raw_vers = (
                        (project.config or {}).get("chapter_illustration_versions", {}).get(str(chapter_id), [])
                        if isinstance(project.config, dict)
                        else []
                    )
                    already_recorded = any(
                        isinstance(it, dict)
                        and (
                            str(it.get("sha256") or "") == cur_sha
                            or (
                                (vp := _chapter_illustration_version_path(project_id, chapter_id, str(it.get("version_id") or "")))
                                is not None
                                and _compute_file_sha256(vp) == cur_sha
                            )
                        )
                        for it in (raw_vers if isinstance(raw_vers, list) else [])
                    )
                    if not already_recorded:
                        _record_illustration_version_on_project(
                            project,
                            project_id,
                            chapter_id,
                            cur_bytes,
                            prompt="移除前保留的章节配图",
                            ensure_existing_snapshot=False,
                        )
                        await write_db.commit()
                cur_path.unlink(missing_ok=True)

            versions = _get_chapter_illustration_versions(
                project, project_id, chapter_id, include_data_url=True
            )
            return {
                "success": True,
                "chapter_id": chapter_id,
                "removed": existed,
                "has_illustration": False,
                "versions": versions,
            }


# ─────────────────────────────────────────────
# C3：单小节切片读取、独立保存与独立 AI 生成/按意见修改
# ─────────────────────────────────────────────


class SubsectionSaveRequest(BaseModel):
    content: str = Field(default="", description="单小节正文 Markdown 内容")
    heading_line: str = Field(default="", description="可选自定义标题行（留空自动沿用原标题或章节风格）")


class SubsectionGenerateRequest(BaseModel):
    mode: str = Field(default="A", description="写作模式 A/B/C/D")
    revision_instruction: str = Field(default="", description="单小节修改意见（为空则按大纲独立生成本小节）")
    supplement: str | None = Field(default=None, description="可选章节补充素材")
    current_subsection_content: str | None = Field(
        default=None,
        description="可选前端内存中该小节的最新正文（改写时作为基线）",
    )
    use_existing_content: bool = Field(
        default=False,
        description="是否强制携带当前小节已有旧正文作为优化基线",
    )
    apply_revision_history: bool = Field(default=True, description="是否携带章节历史修改建议约束")
    async_mode: bool = Field(default=False, description="是否以异步后台任务模式执行")


def _serialize_chapter_payload(project: Project, project_id: str, chapter: Chapter) -> dict[str, Any]:
    return {
        "id": chapter.id,
        "title": chapter.title,
        "content": chapter.content or "",
        "status": chapter.status,
        "mode": chapter.mode,
        "word_count": chapter.word_count,
        "sort_order": chapter.sort_order,
        "supplement": _get_chapter_supplement(project, chapter.id),
        "has_illustration": _chapter_illustration_path(project_id, chapter.id).exists(),
        "revision_history": _get_chapter_revisions(project, chapter.id),
        "versions": _get_chapter_versions(project, chapter.id),
    }


@router.get("/{project_id}/content/{chapter_id}/subsections")
async def get_chapter_subsections(
    project_id: str,
    chapter_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """返回指定一级章的大纲小节清单及每小节在当前正文中的匹配片段、字数与就绪状态。"""
    await load_project_with_access(db, project_id, current_user)
    chapter = (
        await db.execute(
            select(Chapter).where(Chapter.id == chapter_id, Chapter.project_id == project_id)
        )
    ).scalar_one_or_none()
    if not chapter:
        raise HTTPException(status_code=404, detail="章节不存在")

    outline = (
        await db.execute(select(Outline).where(Outline.project_id == project_id))
    ).scalar_one_or_none()
    outline_node = _resolve_chapter_outline_node(outline, str(chapter.id), chapter.title)

    from services.generate.skills.content_gen_skill import strip_leaked_selfcheck
    from services.generate.subsection_ops import parse_chapter_subsections

    clean_text = strip_leaked_selfcheck(chapter.content or "")
    parsed = parse_chapter_subsections(clean_text, outline_node)
    subs = parsed["subsections"]

    return {
        "success": True,
        "chapter_id": chapter.id,
        "chapter_title": chapter.title,
        "chapter_status": chapter.status,
        "word_count": len(clean_text.strip()),
        "preamble": parsed["preamble"],
        "subsections": subs,
        "total_subsections": len(subs),
        "completed_subsections": sum(1 for s in subs if s["has_content"]),
    }


@router.put("/{project_id}/content/{chapter_id}/subsection/{sub_node_id}")
async def save_chapter_subsection(
    project_id: str,
    chapter_id: str,
    sub_node_id: str,
    body: SubsectionSaveRequest,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """手动编辑并仅保存单个小节正文：加章级写锁后重查最新快照无损回拼进 Chapter.content 并压入备份。"""
    await load_project_with_access(db, project_id, current_user)
    chapter_exists = (
        await db.execute(
            select(Chapter.id).where(Chapter.id == chapter_id, Chapter.project_id == project_id)
        )
    ).scalar_one_or_none()
    if not chapter_exists:
        raise HTTPException(status_code=404, detail="章节不存在")
    await db.rollback()

    from services.database import async_session as get_session_factory
    from services.generate.skills.content_gen_skill import strip_leaked_selfcheck
    from services.generate.subsection_ops import (
        collect_subsection_units,
        evaluate_chapter_status_from_subsections,
        parse_chapter_subsections,
        replace_or_insert_subsection,
    )

    async with _get_chapter_write_lock(str(chapter_id)):
        async with get_session_factory()() as write_db:
            project = (
                await write_db.execute(
                    select(Project)
                    .where(Project.id == project_id)
                    .execution_options(populate_existing=True)
                )
            ).scalar_one_or_none()
            chapter = (
                await write_db.execute(
                    select(Chapter)
                    .where(Chapter.id == chapter_id, Chapter.project_id == project_id)
                    .execution_options(populate_existing=True)
                )
            ).scalar_one_or_none()
            if not project or not chapter:
                raise HTTPException(status_code=404, detail="章节不存在")

            outline = (
                await write_db.execute(
                    select(Outline)
                    .where(Outline.project_id == project_id)
                    .execution_options(populate_existing=True)
                )
            ).scalar_one_or_none()
            outline_node = _resolve_chapter_outline_node(outline, str(chapter.id), chapter.title)
            if outline_node is None:
                raise HTTPException(status_code=404, detail="未找到该章节对应的大纲结构")

            units = collect_subsection_units(outline_node)
            target_unit = next((u for u in units if u["sub_node_id"] == sub_node_id), None)
            if target_unit is None:
                raise HTTPException(status_code=404, detail=f"未找到小节节点: {sub_node_id}")

            old_content = strip_leaked_selfcheck(chapter.content or "")
            incoming_sub = strip_leaked_selfcheck(str(body.content or ""))
            splice_res = replace_or_insert_subsection(
                old_content,
                outline_node,
                sub_node_id,
                incoming_sub,
                heading_line=body.heading_line,
                chapter_title=chapter.title,
            )
            merged_content = splice_res["content"]
            sub_title = str(target_unit["title"])

            if old_content.strip() and merged_content.strip() != old_content.strip():
                _push_chapter_version(
                    project,
                    chapter.id,
                    old_content,
                    source="manual_edit",
                    note=f"小节修改：《{sub_title}》",
                )

            chapter.content = merged_content
            chapter.word_count = len(merged_content.strip())
            chapter.status = evaluate_chapter_status_from_subsections(
                merged_content,
                outline_node,
                current_status=chapter.status or "pending",
            )

            if merged_content.strip() and chapter.status != "partial" and project.status in (
                ProjectStatus.CREATED.value,
                ProjectStatus.INTERPRETING.value,
                ProjectStatus.ANALYZING.value,
                ProjectStatus.OUTLINING.value,
            ):
                project.status = ProjectStatus.GENERATING.value
            elif not merged_content.strip() or chapter.status in ("pending", "partial"):
                await write_db.flush()
                await _reconcile_project_status_strict(write_db, project)

            await write_db.commit()

            reparsed = parse_chapter_subsections(merged_content, outline_node)
            updated_sub = next(
                (s for s in reparsed["subsections"] if s["sub_node_id"] == sub_node_id),
                None,
            )
            return {
                "success": True,
                "action": splice_res["action"],
                "chapter": _serialize_chapter_payload(project, project_id, chapter),
                "subsection": updated_sub,
                "subsections": reparsed["subsections"],
            }


async def _prepare_subsection_generation_snapshot(
    db: AsyncSession,
    project: Project,
    chapter: Chapter,
    outline: Outline | None,
    outline_node: dict[str, Any],
    units: list[dict[str, Any]],
    target_unit: dict[str, Any],
    *,
    mode: str = "A",
    revision_instruction: str = "",
    supplement: str | None = None,
    current_subsection_content: str | None = None,
    use_existing_content: bool = False,
    apply_revision_history: bool = True,
    gateway: Any = None,
    task: Any = None,
) -> dict[str, Any]:
    """短读阶段：纯只读加载单小节生成所需上下文快照，绝不执行 db.flush() 或持有写锁。"""
    import copy

    from services.company_vault import CERT_PLACEHOLDER_RE, parse_cert_tag_match
    from services.generate.skills.content_gen_skill import (
        NO_KB_ERROR,
        ContentGenSkill,
        _cert_dedup_keys,
        plan_cert_ownership,
        resolve_content_llm_params,
        strip_leaked_selfcheck,
    )
    from services.generate.subsection_ops import parse_chapter_subsections

    project_id = str(project.id)
    chapter_id = str(chapter.id)
    chapter_title = str(chapter.title or "")
    sub_node_id = str(target_unit["sub_node_id"])
    sub_title = str(target_unit["title"])
    leaf_type = str(target_unit["chapter_type"])
    eff_mode = (mode or "A").strip().upper() or "A"
    if eff_mode not in ("A", "B", "C", "D"):
        return {
            "ok": False,
            "error_result": {
                "success": False,
                "error": f"未知模式: {eff_mode}（可选 A/B/C/D）",
                "status_code": 400,
            },
        }

    if task is not None:
        task.progress = 0.15
        task.progress_message = f"正在准备小节《{sub_title}》上下文与招标要求..."

    # 严禁在 LLM 调用前 flush 写库：先在内存记录待落库 supplement，待写阶段加章锁一并提交
    should_save_supplement = bool(supplement is not None and supplement.strip())
    effective_supplement = (
        str(supplement)
        if should_save_supplement
        else _get_chapter_supplement(project, chapter.id)
    )

    chapter_outline_text = _extract_chapter_outline(outline, chapter_title, chapter_id=chapter_id)
    sub_user_instruction = "\n".join(
        p for p in ((revision_instruction or "").strip(), (effective_supplement or "").strip()) if p
    )
    ctx_bundle = await _build_chapter_tender_context_bundle(
        db,
        project,
        chapter_title,
        chapter_outline_text,
        chapter_id=chapter_id,
        outline=outline,
        budget=10000,
        user_instruction=sub_user_instruction,
        sub_title=sub_title,
    )
    tender_context = ctx_bundle["text"]
    tender_raw_text = ctx_bundle.get("tender_raw_text", "")
    scoped_context = ctx_bundle.get("scoped_context")
    if task is not None and isinstance(scoped_context, dict):
        if scoped_context.get("matched") and scoped_context.get("summary_label"):
            task.progress_message = (
                f"已引用 {scoped_context['summary_label']}，正在准备小节《{sub_title}》上下文..."
            )
        elif scoped_context.get("has_scope") and scoped_context.get("unmatched_hint"):
            task.progress_message = f"提示：{str(scoped_context['unmatched_hint'])[:80]}"
    outline_manifest = ctx_bundle.get("outline_manifest", "")
    project_info = ctx_bundle.get("project_info")
    score_items = ctx_bundle["score_items"]
    star_items = ctx_bundle["star_items"]
    target_words = ctx_bundle["target_words"]
    company_context, is_dark_bid = await _resolve_generation_company_context(db, project)

    kb_context = ""
    if eff_mode in ("A", "B"):
        from services.generate.skills.knowledge_assist_skill import (
            format_kb_context,
            search_all_knowledge,
        )

        query = f"{chapter_title} {sub_title}".strip()
        kb_context = format_kb_context(await search_all_knowledge(query, top_k=5))
    if eff_mode == "B" and not kb_context:
        return {
            "ok": False,
            "error_result": {"success": False, "error": NO_KB_ERROR, "status_code": 400},
        }

    snapshot_chapter_content = strip_leaked_selfcheck(chapter.content or "")
    parsed_before = parse_chapter_subsections(snapshot_chapter_content, outline_node)
    target_before = next(
        (s for s in parsed_before["subsections"] if s["sub_node_id"] == sub_node_id),
        None,
    )
    existing_sub_text = (
        strip_leaked_selfcheck(current_subsection_content)
        if current_subsection_content is not None
        else (target_before["content"] if target_before else "")
    )

    # 收集同章其余已写小节摘要（防重复）与其余小节已出现的证照占位符（防重复挂载）
    other_summaries: list[str] = []
    other_sub_cert_keys: set[tuple[str, str]] = set()
    other_sub_cert_owners: dict[tuple[str, str], str] = {}
    for s in parsed_before["subsections"]:
        if s["sub_node_id"] == sub_node_id:
            continue
        if s["has_content"]:
            compact = re.sub(r"\s+", " ", s["content"]).strip()[:140]
            other_summaries.append(f"- {s['title']}: {compact}")
            if not is_dark_bid and "[[证照" in s["content"]:
                for m in CERT_PLACEHOLDER_RE.finditer(s["content"]):
                    info = parse_cert_tag_match(m)
                    for k in _cert_dedup_keys(info["slot_key"], info["keyword"]):
                        other_sub_cert_keys.add(k)
                        other_sub_cert_owners.setdefault(k, s["title"])

    outline_node_copy = copy.deepcopy(outline_node)
    outline_tree = (
        copy.deepcopy(outline.tree)
        if outline and outline.tree
        else {"chapters": [outline_node_copy]}
    )
    cert_plan = plan_cert_ownership(outline_tree) if not is_dark_bid else None
    pre_seen_keys: set[tuple[str, str]] = set(other_sub_cert_keys)
    pre_seen_owners: dict[tuple[str, str], str] = dict(other_sub_cert_owners)
    if not is_dark_bid and outline_tree:
        scope_keys, scope_owners = await _collect_same_scope_seen_certs(
            db, project_id, chapter_id, chapter_title, outline_tree
        )
        pre_seen_keys.update(scope_keys)
        for k, v in scope_owners.items():
            pre_seen_owners.setdefault(k, v)

    rev_text = (revision_instruction or "").strip()
    prior_instructions = (
        [r["instruction"] for r in _get_chapter_revisions(project, chapter.id)]
        if apply_revision_history
        else []
    )
    all_unit_titles = [str(u["title"]) for u in units]
    per_sec = max(600, target_words // max(len(units), 1))

    if gateway is None:
        gateway = await get_agent_llm("content", db, fallback_gateway=get_llm_gateway())

    use_stream = hasattr(gateway, "stream_chat")
    should_keep_existing_sub = bool(
        existing_sub_text.strip()
        and (
            rev_text
            or use_existing_content
            or (current_subsection_content is not None and current_subsection_content.strip())
        )
    )
    leaf_prepared = ContentGenSkill.prepare_leaf_context(
        mode=eff_mode,
        chapter_title=chapter_title,
        unit=target_unit,
        all_unit_titles=all_unit_titles,
        tender_context=tender_context,
        tender_raw_text=tender_raw_text,
        kb_context=kb_context,
        score_items=score_items,
        star_items=star_items,
        user_supplement=effective_supplement,
        written_summaries=other_summaries,
        revision_instruction=rev_text,
        existing_content=existing_sub_text if should_keep_existing_sub else "",
        revision_history=prior_instructions,
        per_section_words=per_sec,
        company_context=company_context,
        is_dark_bid=is_dark_bid,
        cert_plan=cert_plan,
        json_output=not use_stream,
        include_selfcheck=False,
        outline_tree=outline_tree,
        outline_manifest=outline_manifest,
        project_info=project_info,
        scoped_context=scoped_context,
    )
    leaf_temp, leaf_max_tokens = resolve_content_llm_params(
        gateway, eff_mode, leaf_prepared["leaf_words"]
    )

    return {
        "ok": True,
        "project_id": project_id,
        "chapter_id": chapter_id,
        "chapter_title": chapter_title,
        "outline_node": outline_node_copy,
        "sub_node_id": sub_node_id,
        "sub_title": sub_title,
        "formatted_heading": str(target_unit["formatted_heading"]),
        "leaf_type": leaf_type,
        "eff_mode": eff_mode,
        "rev_text": rev_text,
        "should_save_supplement": should_save_supplement,
        "effective_supplement": effective_supplement,
        "is_dark_bid": is_dark_bid,
        "pre_seen_keys": pre_seen_keys,
        "pre_seen_owners": pre_seen_owners,
        "gateway": gateway,
        "use_stream": use_stream,
        "leaf_prepared": leaf_prepared,
        "leaf_temp": leaf_temp,
        "leaf_max_tokens": leaf_max_tokens,
    }


async def _run_subsection_llm_and_commit(
    snapshot: dict[str, Any],
    *,
    task: Any = None,
) -> dict[str, Any]:
    """无锁调用 LLM -> 获取按 chapter_id 维度的进程内锁 -> 全新写会话重查最新 Chapter/Project 合并提交。"""
    from services.database import async_session as get_session_factory
    from services.generate.skills.content_gen_skill import (
        ContentGenSkill,
        deduplicate_cert_placeholders_in_text,
        extract_selfcheck_block,
        is_valid_leaf_body,
        normalize_generated_placeholders,
        strip_disallowed_illustrations,
        strip_duplicate_section_heading,
        strip_leaked_selfcheck,
    )
    from services.generate.subsection_ops import (
        collect_subsection_units,
        evaluate_chapter_status_from_subsections,
        parse_chapter_subsections,
        replace_or_insert_subsection,
    )

    project_id = snapshot["project_id"]
    chapter_id = snapshot["chapter_id"]
    chapter_title = snapshot["chapter_title"]
    outline_node = snapshot["outline_node"]
    sub_node_id = snapshot["sub_node_id"]
    sub_title = snapshot["sub_title"]
    formatted_heading = snapshot["formatted_heading"]
    leaf_type = snapshot["leaf_type"]
    eff_mode = snapshot["eff_mode"]
    rev_text = snapshot["rev_text"]
    should_save_supplement = snapshot["should_save_supplement"]
    effective_supplement = snapshot["effective_supplement"]
    is_dark_bid = snapshot["is_dark_bid"]
    pre_seen_keys = snapshot["pre_seen_keys"]
    pre_seen_owners = snapshot["pre_seen_owners"]
    gateway = snapshot["gateway"]
    use_stream = snapshot["use_stream"]
    leaf_prepared = snapshot["leaf_prepared"]
    leaf_temp = snapshot["leaf_temp"]
    leaf_max_tokens = snapshot["leaf_max_tokens"]

    if task is not None:
        if task.cancel_event.is_set():
            return {"success": False, "error": "任务已取消", "status_code": 499}
        task.progress = 0.45
        task.progress_message = (
            f"正在按意见重写小节《{sub_title}》..."
            if rev_text
            else f"正在撰写小节《{sub_title}》..."
        )

    # ── 阶段 2：完全释放 DB 事务与写锁后调用 LLM ──
    if use_stream:
        stream_kwargs: dict[str, object] = {
            "messages": leaf_prepared["messages"],
            "max_tokens": leaf_max_tokens,
        }
        if leaf_temp is not None:
            stream_kwargs["temperature"] = leaf_temp
        chunks: list[str] = []
        async for chunk in gateway.stream_chat(**stream_kwargs):
            if task is not None and task.cancel_event.is_set():
                return {"success": False, "error": "任务已取消", "status_code": 499}
            if chunk:
                chunks.append(str(chunk))
        raw_leaf = "".join(chunks)
    else:
        raw_leaf = await ContentGenSkill._invoke_leaf_llm(
            gateway,
            leaf_prepared["messages"],
            temperature=leaf_temp,
            max_tokens=leaf_max_tokens,
        )

    if task is not None and task.cancel_event.is_set():
        return {"success": False, "error": "任务已取消", "status_code": 499}

    cleaned_leaf, _ = extract_selfcheck_block(raw_leaf)
    cleaned_leaf = strip_duplicate_section_heading(
        cleaned_leaf,
        sub_title,
        formatted_heading,
        chapter_title=chapter_title,
    )
    cleaned_leaf = strip_disallowed_illustrations(cleaned_leaf, leaf_type)
    cleaned_leaf = normalize_generated_placeholders(cleaned_leaf, is_dark_bid=is_dark_bid)
    if not is_dark_bid:
        cleaned_leaf, _ = deduplicate_cert_placeholders_in_text(
            cleaned_leaf,
            seen_keys=set(pre_seen_keys),
            forbidden_slot_to_owner=leaf_prepared.get("forbidden_certs") or {},
            current_section_title=sub_title,
            seen_owner_map=dict(pre_seen_owners),
        )
    cleaned_leaf = strip_disallowed_illustrations(cleaned_leaf, leaf_type).strip()

    if not is_valid_leaf_body(cleaned_leaf, leaf_type):
        return {
            "success": False,
            "error": f"小节《{sub_title}》生成内容过短或为空，请重试",
            "status_code": 502,
        }

    # ── 阶段 3：按 chapter_id 加进程内锁 -> 全新写会话重查最新 Chapter/Project 合并提交 ──
    async with _get_chapter_write_lock(chapter_id):
        async with get_session_factory()() as write_db:
            fresh_project = (
                await write_db.execute(
                    select(Project)
                    .where(Project.id == project_id)
                    .execution_options(populate_existing=True)
                )
            ).scalar_one_or_none()
            fresh_chapter = (
                await write_db.execute(
                    select(Chapter)
                    .where(Chapter.id == chapter_id, Chapter.project_id == project_id)
                    .execution_options(populate_existing=True)
                )
            ).scalar_one_or_none()
            if fresh_project is None or fresh_chapter is None:
                return {"success": False, "error": "项目或章节已不存在", "status_code": 404}

            fresh_outline = (
                await write_db.execute(
                    select(Outline)
                    .where(Outline.project_id == project_id)
                    .execution_options(populate_existing=True)
                )
            ).scalar_one_or_none()
            fresh_outline_node = _resolve_chapter_outline_node(
                fresh_outline, str(fresh_chapter.id), fresh_chapter.title
            )
            effective_outline_node = outline_node
            if fresh_outline_node is not None:
                fresh_units = collect_subsection_units(fresh_outline_node)
                if any(u["sub_node_id"] == sub_node_id for u in fresh_units):
                    effective_outline_node = fresh_outline_node

            latest_chapter_content = strip_leaked_selfcheck(fresh_chapter.content or "")
            splice_res = replace_or_insert_subsection(
                latest_chapter_content,
                effective_outline_node,
                sub_node_id,
                cleaned_leaf,
                chapter_title=fresh_chapter.title,
            )
            merged_content = splice_res["content"]

            if latest_chapter_content.strip() and merged_content.strip() != latest_chapter_content.strip():
                _push_chapter_version(
                    fresh_project,
                    fresh_chapter.id,
                    latest_chapter_content,
                    source="ai_rewrite" if rev_text else "ai_generate",
                    note=f"小节修改：《{sub_title}》",
                )

            if should_save_supplement:
                _set_chapter_supplement(fresh_project, fresh_chapter.id, effective_supplement)

            fresh_chapter.content = merged_content
            fresh_chapter.mode = eff_mode
            fresh_chapter.word_count = len(merged_content.strip())
            fresh_chapter.status = evaluate_chapter_status_from_subsections(
                merged_content,
                effective_outline_node,
                current_status=fresh_chapter.status or "pending",
            )

            if (
                merged_content.strip()
                and fresh_chapter.status != "partial"
                and fresh_project.status
                in (
                    ProjectStatus.CREATED.value,
                    ProjectStatus.INTERPRETING.value,
                    ProjectStatus.ANALYZING.value,
                    ProjectStatus.OUTLINING.value,
                )
            ):
                fresh_project.status = ProjectStatus.GENERATING.value
            elif not merged_content.strip() or fresh_chapter.status in ("pending", "partial"):
                await write_db.flush()
                await _reconcile_project_status_strict(write_db, fresh_project)

            await write_db.commit()

            reparsed = parse_chapter_subsections(merged_content, effective_outline_node)
            updated_sub = next(
                (s for s in reparsed["subsections"] if s["sub_node_id"] == sub_node_id),
                None,
            )

            if task is not None:
                task.progress = 1.0
                task.progress_message = f"小节《{sub_title}》已完成（{len(cleaned_leaf)} 字）"

            return {
                "success": True,
                "action": splice_res["action"],
                "content": cleaned_leaf,
                "word_count": len(cleaned_leaf),
                "chapter": _serialize_chapter_payload(fresh_project, project_id, fresh_chapter),
                "subsection": updated_sub,
                "subsections": reparsed["subsections"],
            }


async def _execute_generate_subsection(
    db: AsyncSession,
    project: Project,
    chapter: Chapter,
    outline: Outline | None,
    outline_node: dict[str, Any],
    units: list[dict[str, Any]],
    target_unit: dict[str, Any],
    *,
    mode: str = "A",
    revision_instruction: str = "",
    supplement: str | None = None,
    current_subsection_content: str | None = None,
    use_existing_content: bool = False,
    apply_revision_history: bool = True,
    gateway: Any = None,
    task: Any = None,
) -> dict[str, Any]:
    """执行单小节独立 AI 生成或按意见定向重写：短读快照 -> 释放事务无锁调 LLM -> 章级锁新会话合并提交。"""
    prep = await _prepare_subsection_generation_snapshot(
        db,
        project,
        chapter,
        outline,
        outline_node,
        units,
        target_unit,
        mode=mode,
        revision_instruction=revision_instruction,
        supplement=supplement,
        current_subsection_content=current_subsection_content,
        use_existing_content=use_existing_content,
        apply_revision_history=apply_revision_history,
        gateway=gateway,
        task=task,
    )
    if not prep.get("ok"):
        return prep["error_result"]

    # 显式结束读事务，彻底释放连接/快照后再调用长耗时 LLM
    if db is not None:
        await db.rollback()

    return await _run_subsection_llm_and_commit(prep, task=task)


async def _run_generate_subsection_task(
    task,
    project_id: str,
    chapter_id: str,
    sub_node_id: str,
    req_dict: dict[str, Any],
) -> dict[str, Any]:
    from services.database import async_session
    from services.generate.subsection_ops import collect_subsection_units

    session_factory = async_session()
    try:
        # 阶段 1：独立短读会话，读取快照后立即关闭连接，绝不跨 LLM 持会话或锁
        async with session_factory() as read_db:
            project = (
                await read_db.execute(
                    select(Project)
                    .where(Project.id == project_id)
                    .execution_options(populate_existing=True)
                )
            ).scalar_one_or_none()
            chapter = (
                await read_db.execute(
                    select(Chapter)
                    .where(Chapter.id == chapter_id, Chapter.project_id == project_id)
                    .execution_options(populate_existing=True)
                )
            ).scalar_one_or_none()
            outline = (
                await read_db.execute(
                    select(Outline)
                    .where(Outline.project_id == project_id)
                    .execution_options(populate_existing=True)
                )
            ).scalar_one_or_none()
            if not project or not chapter:
                return {"success": False, "error": "项目或章节不存在"}
            outline_node = _resolve_chapter_outline_node(outline, str(chapter.id), chapter.title)
            if outline_node is None:
                return {"success": False, "error": "未找到该章节对应的大纲结构"}
            units = collect_subsection_units(outline_node)
            target_unit = next((u for u in units if u["sub_node_id"] == sub_node_id), None)
            if target_unit is None:
                return {"success": False, "error": f"未找到小节节点: {sub_node_id}"}
            gateway = await get_agent_llm("content", read_db, fallback_gateway=get_llm_gateway())
            prep = await _prepare_subsection_generation_snapshot(
                read_db,
                project,
                chapter,
                outline,
                outline_node,
                units,
                target_unit,
                mode=str(req_dict.get("mode") or "A"),
                revision_instruction=str(req_dict.get("revision_instruction") or ""),
                supplement=req_dict.get("supplement"),
                current_subsection_content=req_dict.get("current_subsection_content"),
                use_existing_content=bool(req_dict.get("use_existing_content", False)),
                apply_revision_history=bool(req_dict.get("apply_revision_history", True)),
                gateway=gateway,
                task=task,
            )

        if not prep.get("ok"):
            return prep["error_result"]

        # 阶段 2 + 3：无锁调用 LLM -> 章级锁独立写会话合并落库
        return await _run_subsection_llm_and_commit(prep, task=task)
    except asyncio.CancelledError:
        raise
    except Exception as e:
        logger.error(f"[单小节生成] 异常({project_id}/{chapter_id}/{sub_node_id}): {e}")
        return {"success": False, "error": str(e)}


@router.post("/{project_id}/content/{chapter_id}/subsection/{sub_node_id}/generate")
async def generate_chapter_subsection(
    project_id: str,
    chapter_id: str,
    sub_node_id: str,
    body: SubsectionGenerateRequest | None = Body(default=None),
    async_mode: bool = Query(default=False, description="是否以异步后台任务执行"),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """单独生成空白小节或按修改意见定向重写指定小节，无损替换回 Chapter.content（同章其他小节一字不改）。"""
    project = await load_project_with_access(db, project_id, current_user)
    chapter = (
        await db.execute(
            select(Chapter).where(Chapter.id == chapter_id, Chapter.project_id == project_id)
        )
    ).scalar_one_or_none()
    if not chapter:
        raise HTTPException(status_code=404, detail="章节不存在")

    outline = (
        await db.execute(select(Outline).where(Outline.project_id == project_id))
    ).scalar_one_or_none()
    outline_node = _resolve_chapter_outline_node(outline, str(chapter.id), chapter.title)
    if outline_node is None:
        raise HTTPException(status_code=404, detail="未找到该章节对应的大纲结构")

    from services.generate.subsection_ops import collect_subsection_units

    units = collect_subsection_units(outline_node)
    target_unit = next((u for u in units if u["sub_node_id"] == sub_node_id), None)
    if target_unit is None:
        raise HTTPException(status_code=404, detail=f"未找到小节节点: {sub_node_id}")

    # 互斥校验：整章/批量生成运行中禁止同章小节并发生成；同章同小节正在生成中防重拦截（允许同章不同小节并发无损合入）
    chapter_conflict = _get_chapter_gen_conflict(project_id, chapter.id)
    if chapter_conflict:
        raise HTTPException(status_code=409, detail=chapter_conflict)
    if _is_subsection_generating(project_id, chapter.id, sub_node_id):
        raise HTTPException(
            status_code=409,
            detail=f"小节《{target_unit['title']}》正在生成中，请等待当前任务完成",
        )

    req = body or SubsectionGenerateRequest()
    use_async = bool(async_mode or req.async_mode)

    # 前置校验 content Agent 启用状态（若已停用立即返回 409）
    gateway = await get_agent_llm("content", db, fallback_gateway=get_llm_gateway())

    if use_async:
        tm = TaskManager.instance()
        task = await tm.submit(
            "subsection_gen",
            _run_generate_subsection_task,
            project_id,
            chapter_id,
            sub_node_id,
            req.model_dump(),
            pass_task=True,
            owner_id=str(current_user.id),
            project_id=str(project_id),
            meta={
                "chapter_id": str(chapter.id),
                "chapter_title": chapter.title,
                "sub_node_id": sub_node_id,
                "sub_title": target_unit["title"],
                "rewritten": bool((req.revision_instruction or "").strip()),
            },
        )
        return {
            "success": True,
            "task_id": task.task_id,
            "status": "pending",
            "chapter_id": chapter.id,
            "sub_node_id": sub_node_id,
            "sub_title": target_unit["title"],
        }

    sync_key = (str(chapter.id), str(sub_node_id))
    _ACTIVE_SUBSECTION_SYNC_GEN.add(sync_key)
    try:
        result = await _execute_generate_subsection(
            db,
            project,
            chapter,
            outline,
            outline_node,
            units,
            target_unit,
            mode=req.mode,
            revision_instruction=req.revision_instruction,
            supplement=req.supplement,
            current_subsection_content=req.current_subsection_content,
            use_existing_content=req.use_existing_content,
            apply_revision_history=req.apply_revision_history,
            gateway=gateway,
        )
    finally:
        _ACTIVE_SUBSECTION_SYNC_GEN.discard(sync_key)
    if not result.get("success"):
        status_code = int(result.get("status_code") or 500)
        raise HTTPException(status_code=status_code, detail=str(result.get("error") or "小节生成失败"))
    return result


def _score_item_relevance(text_haystack: str, chapter_title: str, chapter_keywords: list[str]) -> int:
    """计算某条评分项或技术参数与当前章节标题/大纲的语义相关性得分。"""
    if not text_haystack:
        return 0
    hay = text_haystack.lower()
    title_l = (chapter_title or "").strip().lower()
    score = 0
    if title_l and (title_l in hay or hay in title_l):
        score += 10
    for kw in chapter_keywords:
        kl = kw.lower()
        if kl and kl in hay:
            score += 3 if kl in title_l else 2
    return score


def _build_chapter_hints(
    analysis: Analysis | None,
    chapter_title: str,
    chapter_outline: str = "",
) -> dict:
    """按章节标题与大纲匹配关联的评分细则得分点（最多 6 条）与 ★/▲ 实质性参数（最多 8 条）。"""
    if analysis is None:
        return {"scoring_points": [], "mandatory_params": []}

    from services.check.skills._passage_matcher import (
        extract_analysis_context,
        extract_query_keywords,
    )

    analysis_ctx = extract_analysis_context(analysis)
    chapter_keywords = extract_query_keywords(
        [chapter_title, (chapter_outline or "")[:800]],
        max_keywords=28,
    )

    # 1) 关联评分细则得分点（最多 6 条）
    scoring_hints: list[dict] = []
    scoring_points = analysis_ctx.get("scoring_points") or []
    if scoring_points:
        scored_sp: list[tuple[int, float, dict]] = []
        for sp in scoring_points:
            if not isinstance(sp, dict):
                continue
            hay = (
                f"{sp.get('category', '')} {sp.get('item', '')} "
                f"{sp.get('suggested_section', '')} {sp.get('full_score_criteria', '')} "
                f"{sp.get('evidence_or_focus', '')}"
            )
            rel = _score_item_relevance(hay, chapter_title, chapter_keywords)
            scored_sp.append((rel, float(sp.get("score") or 0), sp))
        matched_sp = [x for x in scored_sp if x[0] > 0]
        matched_sp.sort(key=lambda x: (-x[0], -x[1]))
        for _, _, sp in matched_sp[:6]:
            item_name = str(sp.get("item") or "").strip()
            if not item_name:
                continue
            scoring_hints.append({
                "item": item_name,
                "category": str(sp.get("category") or "").strip(),
                "score": float(sp.get("score") or 0),
                "full_score_criteria": str(sp.get("full_score_criteria") or "").strip(),
                "clause_no": str(sp.get("clause_no") or "").strip(),
                "evidence_or_focus": str(sp.get("evidence_or_focus") or "").strip(),
            })

    # 2) 关联 ★/▲ 实质性与重要参数（最多 8 条；合并 _key_points 与已持久化的 _mandatory_extract）
    mandatory_tech: list[dict] = []
    seen_reqs: set[str] = set()

    def _append_mt(entry: dict) -> None:
        req = str(entry.get("requirement") or entry.get("content") or "").strip()
        if not req:
            return
        norm = re.sub(r"\s+", "", req)[:60]
        if norm in seen_reqs:
            return
        seen_reqs.add(norm)
        marker = str(
            entry.get("marker")
            or ("★" if "★" in req else ("▲" if "▲" in req else ""))
        ).strip()
        mandatory_tech.append({
            "marker": marker,
            "clause_no": str(entry.get("clause_no") or "").strip(),
            "module": str(entry.get("module") or entry.get("category") or "").strip(),
            "requirement": req,
            "evidence_required": str(entry.get("evidence_required") or "").strip(),
        })

    for mt in analysis_ctx.get("mandatory_technical") or []:
        if isinstance(mt, dict):
            _append_mt(mt)

    raw_dims = (
        analysis.get("dimensions")
        if isinstance(analysis, dict)
        else getattr(analysis, "dimensions", None)
    )
    if isinstance(raw_dims, dict) and isinstance(raw_dims.get("_mandatory_extract"), dict):
        for mp in raw_dims["_mandatory_extract"].get("mandatory_params") or []:
            if isinstance(mp, dict):
                _append_mt(mp)

    mandatory_hints: list[dict] = []
    if mandatory_tech:
        scored_mt: list[tuple[int, int, dict]] = []
        for mt in mandatory_tech:
            hay = f"{mt['module']} {mt['clause_no']} {mt['requirement']} {mt['evidence_required']}"
            rel = _score_item_relevance(hay, chapter_title, chapter_keywords)
            marker_prio = 2 if mt["marker"] == "★" else (1 if mt["marker"] == "▲" else 0)
            scored_mt.append((rel, marker_prio, mt))
        matched_mt = [x for x in scored_mt if x[0] > 0]
        matched_mt.sort(key=lambda x: (-x[0], -x[1]))
        chosen_mt = [x[2] for x in matched_mt[:8]]
        if not chosen_mt and any(
            w in (chapter_title or "")
            for w in ("技术参数", "参数偏离", "技术偏离", "实质性要求", "点对点")
        ):
            star_sorted = sorted(scored_mt, key=lambda x: -x[1])
            chosen_mt = [x[2] for x in star_sorted if x[1] > 0][:8]
        mandatory_hints = chosen_mt

    return {
        "scoring_points": scoring_hints,
        "mandatory_params": mandatory_hints,
    }


async def _build_chapter_tender_context_bundle(
    db: AsyncSession,
    project: Project,
    chapter_title: str,
    chapter_outline: str = "",
    *,
    chapter_id: str | None = None,
    outline: Outline | None = None,
    budget: int = 10000,
    user_instruction: str = "",
    sub_title: str = "",
) -> dict:
    """构建章节专属招标上下文结构化包，返回 {text, score_items, star_items, chapter_type, target_words, scoped_context, ...}。

    融合五层信息：
    0) 当 user_instruction 指定了具体文件名/页码范围/章节时，精准切片召回带 `[第 N 页]` 标注的原文并置顶；
    1) 项目概况、商务/废标硬红线（商务章额外注入 qualification_redlines）；
    2) 优先按 Outline.score_mapping['chapters'][chapter_id] 精确提取，再以关键词补足评分点（带 SP-xxx）；
    3) 合并 _key_points.mandatory_technical 与 _mandatory_extract，优先精确映射再补足 ★/▲ 参数（带 TP-xxx）；
    4) 按章节/小节/用户指令关键词从招标文件全书智能召回相关原文片段。
    """
    from services.check.skills._passage_matcher import (
        extract_analysis_context,
        extract_query_keywords,
        extract_starred_lines,
        select_relevant_passages,
    )
    from services.generate.skills.content_gen_skill import (
        OUTLINE_MANIFEST_TYPES,
        STRICT_NON_TECH_TYPES,
        classify_chapter_type,
        estimate_chapter_target_words,
        extract_known_project_facts,
        format_known_project_facts,
        format_outline_directory_manifest,
    )

    tender_text, available_docs = await _get_project_multi_doc_corpus(db, project)
    analysis_result = await db.execute(
        select(Analysis).where(Analysis.project_id == project.id)
    )
    analysis = analysis_result.scalar_one_or_none()
    analysis_ctx = extract_analysis_context(analysis)

    clean_user_instr = (user_instruction or "").strip()
    clean_sub_title = (sub_title or "").strip()
    scoped_context: dict[str, Any] = {
        "has_scope": False,
        "use_headings_as_outline": False,
        "directives": [],
        "matched": False,
        "summary_label": "",
        "scoped_text": "",
        "extracted_headings": [],
        "unmatched_hint": "",
    }
    if clean_user_instr and tender_text:
        try:
            from core.doc_engine.tender_locator import extract_scoped_context

            ana_sections = analysis_ctx.get("sections") or (
                (analysis_ctx.get("document_structure") or {}).get("sections")
                if isinstance(analysis_ctx.get("document_structure"), dict)
                else None
            )
            scoped_context = extract_scoped_context(
                tender_text,
                clean_user_instr,
                available_docs=available_docs,
                sections=ana_sections if isinstance(ana_sections, list) and ana_sections else None,
                max_chars=min(max(budget, 8000), 20000),
            )
        except Exception as e:
            logger.debug(f"[章节上下文] extract_scoped_context 跳过: {e}")

    outline_node: dict | None = None
    if isinstance(chapter_outline, str) and chapter_outline.strip().startswith("{"):
        try:
            parsed_n = json.loads(chapter_outline)
            if isinstance(parsed_n, dict):
                outline_node = parsed_n
        except Exception:
            outline_node = None

    chapter_meta: dict = {}
    if outline and isinstance(outline.score_mapping, dict):
        ch_map = outline.score_mapping.get("chapters")
        if isinstance(ch_map, dict) and chapter_id and isinstance(ch_map.get(chapter_id), dict):
            chapter_meta = ch_map[chapter_id]

    meta_type = str(chapter_meta.get("chapter_type") or "").strip().lower()
    inferred_type = classify_chapter_type(chapter_title, outline_node)
    if meta_type and meta_type != "tech":
        chapter_type = "cover" if inferred_type == "cover" else meta_type
    else:
        chapter_type = inferred_type

    raw_tw = chapter_meta.get("target_words") or (outline_node.get("target_words") if outline_node else None)
    if isinstance(raw_tw, (int, float)) and int(raw_tw) >= 150 and chapter_type not in STRICT_NON_TECH_TYPES:
        target_words = int(raw_tw)
    else:
        target_words = estimate_chapter_target_words(chapter_title, outline_node, chapter_type)

    chapter_keywords = extract_query_keywords(
        [chapter_title, clean_sub_title, clean_user_instr[:600], chapter_outline[:800]],
        max_keywords=32,
    )
    is_strict_non_tech = chapter_type in STRICT_NON_TECH_TYPES
    is_tech_chapter = (not is_strict_non_tech) and (
        chapter_type in ("tech", "deviation", "impl", "service")
        or any(
            w in (chapter_title or "")
            for w in ("技术", "参数", "方案", "架构", "偏离", "需求", "性能", "安全", "指标", "设备", "系统", "实施", "运维", "售后")
        )
    )

    sections: list[str] = []
    extra_keywords: list[str] = []

    # 0) 招标已知客观元信息（全类型小节统一置顶注入，严禁模型对已知事实写“待填写”）
    project_facts = extract_known_project_facts(
        project=project,
        analysis_ctx=analysis_ctx,
        tender_text=tender_text,
    )
    project_facts_text = format_known_project_facts(project_facts, include_header=True)
    if project_facts_text:
        sections.append(project_facts_text)

    # 0.5) 若命中用户指定的具体文件/页码范围/章节，置顶注入带 [第 N 页] 标注的精准原文（绝不剥离页码标注！）
    scoped_block = ""
    if scoped_context.get("matched") and str(scoped_context.get("scoped_text") or "").strip():
        scoped_label = str(scoped_context.get("summary_label") or "目标范围").strip()
        scoped_block = (
            f"【用户指定招标范围原文（{scoped_label}，最高优先级参考）】\n"
            f"{str(scoped_context['scoped_text']).strip()}"
        )
        sections.append(scoped_block)
    elif scoped_context.get("has_scope") and str(scoped_context.get("unmatched_hint") or "").strip():
        sections.append(f"【用户指定招标范围未命中提示】\n{scoped_context['unmatched_hint']}")

    # 生成完整项目大纲目录清单（供索引表/偏离表/商务资信准确填入真实章节与附件标题）
    outline_tree_src = (
        outline.tree
        if (outline and outline.tree)
        else ({"chapters": [outline_node]} if isinstance(outline_node, dict) else None)
    )
    outline_manifest = (
        format_outline_directory_manifest(outline_tree_src, current_chapter_title=chapter_title)
        if outline_tree_src is not None
        else ""
    )

    # 1) 项目概况与商务/废标红线（~1300 字）
    overview_lines: list[str] = []
    pinfo = analysis_ctx.get("project_info") or {}
    if pinfo.get("project_overview") and chapter_type != "cover":
        overview_lines.append(f"- 项目概况：{pinfo['project_overview'][:260]}")

    if chapter_type != "cover":
        comm_items = analysis_ctx.get("commercial_contract") or []
        redline_comm = [c for c in comm_items if c.get("is_redline")] + [c for c in comm_items if not c.get("is_redline")]
        for cc in redline_comm[:6]:
            topic = str(cc.get("topic") or "").strip()
            val = str(cc.get("value") or "").strip()
            detail = str(cc.get("detail") or "").strip()
            if topic or val:
                flag = "[红线]" if cc.get("is_redline") else ""
                overview_lines.append(f"- {flag}{topic}：{val}" + (f"（{detail[:80]}）" if detail and detail != val else ""))

        dq_items = analysis_ctx.get("disqualification_clauses") or []
        if dq_items:
            overview_lines.append("- 关键废标红线提示：" + "；".join(str(d.get("content") or "")[:60] for d in dq_items[:4]))

    # 商务资信/格式/索引章补充全量资格门槛红线
    if chapter_type in ("business", "form", "index"):
        qr_items = analysis_ctx.get("qualification_redlines") or []
        for qr in qr_items[:10]:
            q_id = str(qr.get("id") or "")
            q_clause = str(qr.get("clause_no") or "")
            q_req = str(qr.get("requirement") or "").strip()
            q_ev = str(qr.get("evidence_required") or "").strip()
            if q_req:
                overview_lines.append(
                    f"- [资格门槛 {q_id}] {q_clause} {q_req}" + (f"（佐证：{q_ev}）" if q_ev else "")
                )

    if overview_lines:
        sections.append("【一、项目概况与商务/资格硬红线】\n" + "\n".join(overview_lines)[:1800])

    if outline_manifest and chapter_type in OUTLINE_MANIFEST_TYPES:
        sections.append(outline_manifest[:3500])

    # 2) 与当前章节匹配的评分细则得分点（优先大纲节点显式映射，其次关键词相关性）
    scoring_points = analysis_ctx.get("scoring_points") or []
    chosen_sp: list[dict] = []
    if scoring_points:
        if chapter_type == "index" and (
            "资格" not in (chapter_title or "")
            or any(k in (chapter_title or "") for k in ("评标", "评分", "评审"))
        ):
            # 评标/评分索引表需要全量评分条目以便逐行对标填入真实所在章节
            chosen_sp = list(scoring_points[:16])
        else:
            mapped_sp_ids: set[str] = set()
            raw_sm_entries: list[Any] = list(chapter_meta.get("score_mapping") or [])

            def _collect_node_sm(node: Any) -> None:
                if not isinstance(node, dict):
                    return
                if isinstance(node.get("score_mapping"), list):
                    raw_sm_entries.extend(node["score_mapping"])
                for child in node.get("children") or []:
                    _collect_node_sm(child)

            _collect_node_sm(outline_node)
            for raw_sm in raw_sm_entries:
                if isinstance(raw_sm, str):
                    mapped_sp_ids.add(raw_sm.strip())
                elif isinstance(raw_sm, dict):
                    sid = str(raw_sm.get("sp_id") or raw_sm.get("id") or "").strip()
                    if sid:
                        mapped_sp_ids.add(sid)

            seen_sp_ids: set[str] = set()
            for sp in scoring_points:
                sid = str(sp.get("id") or "")
                if sid and sid in mapped_sp_ids and sid not in seen_sp_ids:
                    chosen_sp.append(sp)
                    seen_sp_ids.add(sid)

            if len(chosen_sp) < 8:
                scored_sp: list[tuple[int, float, dict]] = []
                for sp in scoring_points:
                    sid = str(sp.get("id") or "")
                    if sid and sid in seen_sp_ids:
                        continue
                    hay = f"{sp.get('category', '')} {sp.get('item', '')} {sp.get('suggested_section', '')} {sp.get('full_score_criteria', '')} {sp.get('evidence_or_focus', '')}"
                    rel = _score_item_relevance(hay, chapter_title, chapter_keywords)
                    scored_sp.append((rel, float(sp.get("score") or 0), sp))
                matched_sp = [x for x in scored_sp if x[0] > 0]
                matched_sp.sort(key=lambda x: (-x[0], -x[1]))
                for _, _, sp in matched_sp[: max(0, 8 - len(chosen_sp))]:
                    chosen_sp.append(sp)
                if not chosen_sp and not is_strict_non_tech:
                    scored_sp.sort(key=lambda x: -x[1])
                    chosen_sp = [x[2] for x in scored_sp[:4]]

        sp_lines: list[str] = []
        for sp in chosen_sp:
            sp_id = str(sp.get("id") or "").strip()
            item_name = str(sp.get("item") or "").strip()
            cat = str(sp.get("category") or "")
            sc = sp.get("score", 0)
            crit = str(sp.get("full_score_criteria") or "").strip()
            focus = str(sp.get("evidence_or_focus") or "").strip()
            clause = str(sp.get("clause_no") or "").strip()
            tag = f"[{sp_id}] " if sp_id else ""
            sp_lines.append(
                f"- {tag}[{cat}] {item_name}（{sc}分）{clause}"
                + (f"｜满分标准：{crit}" if crit else "")
                + (f"｜得分抓手：{focus}" if focus else "")
            )
            extra_keywords.extend(extract_query_keywords([item_name, crit[:80]], max_keywords=6))
        if sp_lines:
            sections.append("【二、本章关联评分细则与满分得分点（务必逐点回应）】\n" + "\n".join(sp_lines)[:2200])

    # 3) 与当前章节匹配的 ★/▲ 强制与重要技术参数（合并 _key_points + _mandatory_extract）
    mandatory_tech: list[dict] = []
    seen_mt_norm: set[str] = set()

    def _merge_mt(entry: dict) -> None:
        req = str(entry.get("requirement") or entry.get("content") or "").strip()
        if not req:
            return
        nk = re.sub(r"\s+", "", req)[:60]
        if nk in seen_mt_norm:
            return
        seen_mt_norm.add(nk)
        marker = str(entry.get("marker") or ("★" if "★" in req else ("▲" if "▲" in req else ""))).strip()
        mandatory_tech.append({
            "id": str(entry.get("id") or f"TP-{len(mandatory_tech) + 1:03d}"),
            "clause_no": str(entry.get("clause_no") or ""),
            "module": str(entry.get("module") or entry.get("category") or ""),
            "marker": marker,
            "requirement": req,
            "evidence_required": str(entry.get("evidence_required") or ""),
        })

    for mt in analysis_ctx.get("mandatory_technical") or []:
        if isinstance(mt, dict):
            _merge_mt(mt)
    raw_dims = analysis.dimensions if (analysis and isinstance(analysis.dimensions, dict)) else {}
    if isinstance(raw_dims.get("_mandatory_extract"), dict):
        for mp in raw_dims["_mandatory_extract"].get("mandatory_params") or []:
            if isinstance(mp, dict):
                _merge_mt(mp)
    if not mandatory_tech and tender_text:
        for h in extract_starred_lines(tender_text, context_lines=0)[:60]:
            _merge_mt({
                "clause_no": h.get("section") or "",
                "module": "",
                "marker": h.get("marker") or "",
                "requirement": h.get("line") or "",
                "evidence_required": "",
            })

    chosen_mt: list[dict] = []
    if mandatory_tech and chapter_type not in ("cover", "index", "pricing"):
        if chapter_type == "deviation":
            # 偏离表章节：全量传递全部 ★/▲ 条款，不设 12 条上限
            chosen_mt = list(mandatory_tech)
        else:
            mapped_req_ids: set[str] = set()
            for raw_rm in (chapter_meta.get("req_mapping") or []) + (
                (outline_node.get("req_mapping") or []) if isinstance(outline_node, dict) and isinstance(outline_node.get("req_mapping"), list) else []
            ):
                if isinstance(raw_rm, str):
                    mapped_req_ids.add(raw_rm.strip())
                elif isinstance(raw_rm, dict):
                    rid = str(raw_rm.get("req_id") or raw_rm.get("id") or "").strip()
                    if rid:
                        mapped_req_ids.add(rid)

            seen_chosen_ids: set[str] = set()
            for mt in mandatory_tech:
                if mt["id"] in mapped_req_ids and mt["id"] not in seen_chosen_ids:
                    chosen_mt.append(mt)
                    seen_chosen_ids.add(mt["id"])

            scored_mt: list[tuple[int, int, dict]] = []
            for mt in mandatory_tech:
                if mt["id"] in seen_chosen_ids:
                    continue
                hay = f"{mt.get('module', '')} {mt.get('clause_no', '')} {mt.get('requirement', '')} {mt.get('evidence_required', '')}"
                rel = _score_item_relevance(hay, chapter_title, chapter_keywords)
                marker_prio = 2 if mt.get("marker") == "★" else (1 if mt.get("marker") == "▲" else 0)
                scored_mt.append((rel, marker_prio, mt))
            matched_mt = [x for x in scored_mt if x[0] > 0]
            matched_mt.sort(key=lambda x: (-x[0], -x[1]))
            for _, _, mt in matched_mt[: max(0, 12 - len(chosen_mt))]:
                chosen_mt.append(mt)
                seen_chosen_ids.add(mt["id"])
            if is_tech_chapter and len(chosen_mt) < 8:
                star_extras = [x[2] for x in scored_mt if x[1] >= 2 and x[2]["id"] not in seen_chosen_ids]
                chosen_mt.extend(star_extras[: max(0, 8 - len(chosen_mt))])

        mt_lines: list[str] = []
        for mt in chosen_mt:
            rid = str(mt.get("id") or "")
            mk = str(mt.get("marker") or "")
            clause = str(mt.get("clause_no") or "")
            mod = f"[{mt['module']}] " if mt.get("module") else ""
            req = str(mt.get("requirement") or "").strip()
            ev = str(mt.get("evidence_required") or "").strip()
            if req:
                tag = f"[{rid}] " if rid else ""
                mt_lines.append(f"- {tag}{mk}{clause} {mod}{req}" + (f"（须提供佐证：{ev}）" if ev else ""))
                extra_keywords.extend(extract_query_keywords([mt.get("module", ""), req[:80]], max_keywords=5))
        if mt_lines:
            mt_budget = 6000 if chapter_type == "deviation" else 2200
            sections.append("【三、本章关联 ★/▲ 实质性与重要技术参数（必须明确点对点应答）】\n" + "\n".join(mt_lines)[:mt_budget])

    # 4) 按章节关键词从招标文件全书智能召回相关原文片段（填充剩余预算）
    used_chars = sum(len(s) + 2 for s in sections)
    remaining_budget = max(3000, budget - used_chars)
    if tender_text and chapter_type != "cover":
        from core.doc_engine.parsers.pdf_parser import strip_page_anchors

        default_tail_kws = (
            ["报价", "价格", "投标文件格式", "附件"]
            if chapter_type in ("pricing", "form", "index")
            else ["技术要求", "采购需求", "评分标准"]
        )
        search_kws = list(dict.fromkeys(chapter_keywords + extra_keywords + default_tail_kws))
        excerpt = select_relevant_passages(
            strip_page_anchors(tender_text),
            keywords=search_kws,
            budget=remaining_budget,
            include_starred=is_tech_chapter,
        )
        if excerpt:
            sections.append(f"【四、招标文件相关原文片段（全书智能召回）】\n{excerpt}")

    effective_output_budget = (
        min(24000, max(budget, len(scoped_block) + 4500))
        if scoped_block
        else budget
    )
    return {
        "text": "\n\n".join(sections)[:effective_output_budget],
        "tender_raw_text": tender_text,
        "available_docs": available_docs,
        "scoped_context": scoped_context,
        "outline_node": outline_node,
        "outline_manifest": outline_manifest,
        "project_info": project_facts,
        "project_facts_text": project_facts_text,
        "score_items": chosen_sp,
        "star_items": chosen_mt,
        "chapter_type": chapter_type,
        "target_words": target_words,
    }


async def _build_chapter_tender_context(
    db: AsyncSession,
    project: Project,
    chapter_title: str,
    chapter_outline: str = "",
    budget: int = 10000,
    *,
    user_instruction: str = "",
    sub_title: str = "",
) -> str:
    """兼容封装：返回章节专属招标上下文文本字符串。"""
    bundle = await _build_chapter_tender_context_bundle(
        db,
        project,
        chapter_title,
        chapter_outline,
        budget=budget,
        user_instruction=user_instruction,
        sub_title=sub_title,
    )
    return bundle["text"]


async def _resolve_generation_company_context(
    db: AsyncSession,
    project: Project,
) -> tuple[str, bool]:
    """为章节正文生成解析安全的企业公开上下文与暗标标识。

    - 若项目已选技术标暗标模板（strip_metadata=True 或 template == '技术标暗标'），
      返回 ("", True)，确保绝不向 LLM 注入任何企业信息。
    - 否则仅按白名单构建不含身份证号/股东/银行账号的公开企业概要与可用证照槽位。
    """
    from services.company_vault import (
        build_llm_safe_company_context,
        load_profile_assets,
        resolve_company_profile_for_project,
    )
    from services.format.skills.docx_format_skill import DocxFormatSkill, normalize_template_name

    raw_tpl = (project.config or {}).get("export_template") if isinstance(project.config, dict) else None
    template = normalize_template_name(raw_tpl) if raw_tpl != "none" else "none"
    tpl_cfg = DocxFormatSkill._load_template_config(template) if template != "none" else {}
    is_dark_bid = bool(tpl_cfg.get("strip_metadata", False)) or template == "技术标暗标"
    if is_dark_bid:
        return ("", True)

    profile = await resolve_company_profile_for_project(db, project)
    if profile is None:
        return ("", False)
    assets = await load_profile_assets(db, profile.id)
    return (build_llm_safe_company_context(profile, assets), False)


async def _collect_same_scope_seen_certs(
    db: AsyncSession,
    project_id: str,
    current_chapter_id: str,
    current_chapter_title: str,
    outline_tree: dict | list | None,
) -> tuple[set[tuple[str, str]], dict[tuple[str, str], str]]:
    """收集同一分册作用域内、其他已生成章节已经输出的证照 key（独立分册间完全隔离，互不误删）。"""
    from services.company_vault import CERT_PLACEHOLDER_RE, parse_cert_tag_match
    from services.generate.skills.content_gen_skill import (
        _cert_dedup_keys,
        resolve_volume_scopes,
    )

    is_multi_vol, scope_map = resolve_volume_scopes(outline_tree)
    cur_scope = scope_map.get((current_chapter_title or "").strip(), "__single_book__")
    # 独立分册模式下，单册仅包含自身章节，不跨分册继承已输出证照
    if is_multi_vol:
        return set(), {}

    sibling_rows = (
        await db.execute(
            select(Chapter)
            .where(Chapter.project_id == project_id)
            .order_by(Chapter.sort_order)
        )
    ).scalars().all()
    seen_keys: set[tuple[str, str]] = set()
    seen_owners: dict[tuple[str, str], str] = {}
    for ch in sibling_rows:
        if str(ch.id) == str(current_chapter_id):
            continue
        ch_title = str(ch.title or "").strip()
        if scope_map and scope_map.get(ch_title, "__single_book__") != cur_scope:
            continue
        body = str(ch.content or "")
        if "[[证照" not in body:
            continue
        for m in CERT_PLACEHOLDER_RE.finditer(body):
            info = parse_cert_tag_match(m)
            for k in _cert_dedup_keys(info["slot_key"], info["keyword"]):
                seen_keys.add(k)
                seen_owners.setdefault(k, ch_title)
    return seen_keys, seen_owners


@router.post("/{project_id}/content/{chapter_id}")
async def generate_chapter(
    project_id: str,
    chapter_id: str,
    mode: str = "A",
    enable_illustration: bool = False,
    illustration_provider: str = "default",
    illustration_model: str = "",
    illustration_size: str = "landscape_16_9",
    remove_watermark: bool = True,
    supplement: str = "",
    revision_instruction: str = "",
    use_existing_content: bool = False,
    apply_revision_history: bool = True,
    target_sub_node_ids: list[str] | None = Query(default=None),
    body: dict[str, Any] | list[str] | None = Body(default=None),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    project = await load_project_with_access(db, project_id, current_user)

    body_dict = body if isinstance(body, dict) else {}
    body_target_ids = body if isinstance(body, list) else body_dict.get("target_sub_node_ids")
    effective_target_sub_ids = _normalize_target_sub_node_ids(
        body_target_ids if body_target_ids is not None else target_sub_node_ids
    )
    if body_dict:
        if body_dict.get("mode") is not None and mode == "A":
            mode = str(body_dict["mode"] or "A")
        if not supplement and body_dict.get("supplement") is not None:
            supplement = str(body_dict["supplement"])
        if not revision_instruction and body_dict.get("revision_instruction") is not None:
            revision_instruction = str(body_dict["revision_instruction"])
        if not use_existing_content and body_dict.get("use_existing_content") is not None:
            use_existing_content = bool(body_dict["use_existing_content"])
        if body_dict.get("apply_revision_history") is not None:
            apply_revision_history = bool(body_dict["apply_revision_history"])
    current_content_arg = (
        str(body_dict["current_content"])
        if ("current_content" in body_dict and body_dict["current_content"] is not None)
        else None
    )

    chapter_result = await db.execute(
        select(Chapter).where(Chapter.id == chapter_id, Chapter.project_id == project_id)
    )
    chapter = chapter_result.scalar_one_or_none()
    if not chapter:
        raise HTTPException(status_code=404, detail="章节不存在")

    chapter_conflict = _get_chapter_gen_conflict(project_id, chapter.id)
    if chapter_conflict:
        raise HTTPException(status_code=409, detail=chapter_conflict)

    cid = str(chapter.id)
    chapter_title = str(chapter.title or "")

    # ── 阶段 1：短读快照（严禁在 LLM 调用前 flush 持 SQLite 写锁） ──
    should_save_supplement = bool((supplement or "").strip())
    effective_supplement = (
        supplement if should_save_supplement else _get_chapter_supplement(project, chapter.id)
    )

    rev_text = (revision_instruction or "").strip()
    prior_instructions = (
        [r["instruction"] for r in _get_chapter_revisions(project, chapter.id)]
        if apply_revision_history
        else []
    )

    outline_result = await db.execute(
        select(Outline).where(Outline.project_id == project.id)
    )
    outline = outline_result.scalar_one_or_none()
    chapter_outline_node = _resolve_chapter_outline_node(outline, cid, chapter_title)
    chapter_outline_text = _extract_chapter_outline(outline, chapter_title, chapter_id=cid)

    from services.generate.subsection_ops import (
        evaluate_chapter_status_from_subsections,
        resolve_target_subsection_units,
    )

    target_resolution = resolve_target_subsection_units(
        chapter_outline_node,
        target_sub_node_ids=effective_target_sub_ids,
        revision_instruction=rev_text,
    )
    is_targeted_subs = bool(target_resolution.get("is_targeted"))

    base_chapter_md = (
        current_content_arg
        if (current_content_arg is not None and current_content_arg.strip())
        else (chapter.content or "")
    )
    existing_text = (
        base_chapter_md
        if (is_targeted_subs or (rev_text and (use_existing_content or bool(base_chapter_md))))
        else ""
    )

    ch_user_instruction = "\n".join(
        p for p in (rev_text, (effective_supplement or "").strip()) if p
    )
    ctx_bundle = await _build_chapter_tender_context_bundle(
        db,
        project,
        chapter_title,
        chapter_outline_text,
        chapter_id=cid,
        outline=outline,
        budget=10000,
        user_instruction=ch_user_instruction,
    )
    company_context, is_dark_bid = await _resolve_generation_company_context(db, project)

    from services.database import async_session as get_session_factory
    from services.generate.skills.content_gen_skill import (
        ContentGenSkill,
        deduplicate_cert_placeholders_in_text,
        plan_cert_ownership,
    )

    outline_tree = outline.tree if outline and outline.tree else None
    cert_plan = plan_cert_ownership(outline_tree) if (outline_tree and not is_dark_bid) else None
    pre_seen_keys: set[tuple[str, str]] = set()
    pre_seen_owners: dict[tuple[str, str], str] = {}
    if not is_dark_bid and outline_tree:
        pre_seen_keys, pre_seen_owners = await _collect_same_scope_seen_certs(
            db, project_id, cid, chapter_title, outline_tree
        )

    normalized_illustration_provider = (
        "" if (illustration_provider or "").strip().lower() in ("", "default") else illustration_provider.strip()
    )

    gateway = await get_agent_llm("content", db, fallback_gateway=get_llm_gateway())

    # 显式结束读事务后再调用 LLM，杜绝跨 LLM 持 SQLite 锁
    await db.rollback()

    eff_mode = (mode or "A").strip().upper() or "A"

    async def _load_sync_sub_context(unit: dict[str, Any]) -> dict[str, Any]:
        sub_title_val = str(unit.get("title") or "").strip()
        loaded: dict[str, Any] = {}
        try:
            async with get_session_factory()() as read_db:
                read_proj = (
                    await read_db.execute(
                        select(Project)
                        .where(Project.id == project_id)
                        .execution_options(populate_existing=True)
                    )
                ).scalar_one_or_none()
                read_outline = (
                    await read_db.execute(
                        select(Outline)
                        .where(Outline.project_id == project_id)
                        .execution_options(populate_existing=True)
                    )
                ).scalar_one_or_none()
                if read_proj is not None:
                    sub_bundle = await _build_chapter_tender_context_bundle(
                        read_db,
                        read_proj,
                        chapter_title,
                        chapter_outline_text,
                        chapter_id=cid,
                        outline=read_outline,
                        budget=10000,
                        user_instruction=ch_user_instruction,
                        sub_title=sub_title_val,
                    )
                    loaded["tender_context"] = sub_bundle["text"]
                    loaded["tender_raw_text"] = sub_bundle.get("tender_raw_text", "")
                    loaded["scoped_context"] = sub_bundle.get("scoped_context")
                    loaded["score_items"] = sub_bundle["score_items"]
                    loaded["star_items"] = sub_bundle["star_items"]
        except Exception as sub_ctx_err:
            logger.debug(f"[同步多小节生成] 小节上下文加载回退章节级({sub_title_val}): {sub_ctx_err}")
        if eff_mode in ("A", "B"):
            try:
                from services.generate.skills.knowledge_assist_skill import (
                    format_kb_context,
                    search_all_knowledge,
                )

                sub_kb = format_kb_context(
                    await search_all_knowledge(f"{chapter_title} {sub_title_val}".strip(), top_k=5)
                )
                if sub_kb:
                    loaded["kb_context"] = sub_kb
            except Exception:
                pass
        return loaded

    _ACTIVE_CHAPTER_SYNC_GEN.add(cid)
    try:
        # ── 阶段 2：无锁调用 LLM ──
        skill = ContentGenSkill()
        ctx = SkillContext(
            project_id=project_id,
            db=None,
            llm=gateway,
            parameters={
                "mode": eff_mode,
                "chapter_title": chapter_title,
                "chapter_outline": chapter_outline_text,
                "tender_context": ctx_bundle["text"],
                "tender_raw_text": ctx_bundle.get("tender_raw_text", ""),
                "outline_tree": outline_tree,
                "outline_manifest": ctx_bundle.get("outline_manifest", ""),
                "project_info": ctx_bundle.get("project_info"),
                "scoped_context": ctx_bundle.get("scoped_context"),
                "cert_plan": cert_plan,
                "score_items": ctx_bundle["score_items"],
                "star_items": ctx_bundle["star_items"],
                "chapter_type": ctx_bundle["chapter_type"],
                "word_count": ctx_bundle["target_words"],
                "user_supplement": effective_supplement,
                "revision_instruction": rev_text,
                "existing_content": existing_text,
                "revision_history": prior_instructions,
                "company_context": company_context,
                "is_dark_bid": is_dark_bid,
                "enable_illustration": enable_illustration,
                "illustration_provider": normalized_illustration_provider,
                "illustration_model": (illustration_model or "").strip(),
                "illustration_size": illustration_size,
                "remove_watermark": remove_watermark,
                "target_sub_node_ids": effective_target_sub_ids,
                "pre_seen_cert_keys": pre_seen_keys,
                "pre_seen_cert_owners": pre_seen_owners,
                "sub_context_loader": _load_sync_sub_context if is_targeted_subs else None,
            },
        )
        skill_result = await skill.safe_execute(ctx)

        if skill_result.success and skill_result.data:
            new_content = str(skill_result.data.get("content") or "")
            targeted_sub_ids = list(skill_result.data.get("targeted_subsections") or [])
            if new_content.strip() and not targeted_sub_ids and not is_dark_bid and pre_seen_keys:
                deduped_content, reps = deduplicate_cert_placeholders_in_text(
                    new_content,
                    seen_keys=set(pre_seen_keys),
                    current_section_title=chapter_title,
                    seen_owner_map=dict(pre_seen_owners),
                )
                if reps:
                    new_content = deduped_content
                    skill_result.data["content"] = new_content
                    skill_result.data["word_count"] = len(new_content.strip())
                    skill_result.data["cert_dedup_replacements"] = (
                        list(skill_result.data.get("cert_dedup_replacements") or []) + reps
                    )

            # ── 阶段 3：按 chapter_id 加进程内锁 -> 全新写会话重查最新记录落库 ──
            async with _get_chapter_write_lock(cid):
                async with get_session_factory()() as write_db:
                    fresh_project = (
                        await write_db.execute(
                            select(Project)
                            .where(Project.id == project_id)
                            .execution_options(populate_existing=True)
                        )
                    ).scalar_one_or_none()
                    fresh_chapter = (
                        await write_db.execute(
                            select(Chapter)
                            .where(Chapter.id == cid, Chapter.project_id == project_id)
                            .execution_options(populate_existing=True)
                        )
                    ).scalar_one_or_none()
                    if fresh_project is not None and fresh_chapter is not None:
                        if new_content.strip():
                            final_status = (
                                evaluate_chapter_status_from_subsections(
                                    new_content,
                                    chapter_outline_node,
                                    current_status=fresh_chapter.status or "pending",
                                )
                                if targeted_sub_ids
                                else "generated"
                            )
                            backup_note = (
                                f"定向更新 {len(targeted_sub_ids)} 个小节前备份"
                                if targeted_sub_ids
                                else (
                                    f"重写前备份（建议：{rev_text[:36]}）"
                                    if rev_text
                                    else "重新生成前备份"
                                )
                            )
                            await _persist_chapter_content(
                                write_db,
                                project_id,
                                fresh_chapter.id,
                                new_content,
                                mode=eff_mode,
                                status=final_status,
                                source="ai_rewrite" if rev_text else "ai_generate",
                                note=backup_note,
                            )
                            if rev_text:
                                _append_chapter_revision(fresh_project, fresh_chapter.id, rev_text)
                        if should_save_supplement:
                            _set_chapter_supplement(fresh_project, fresh_chapter.id, effective_supplement)
                        illustration = skill_result.data.get("illustration")
                        if isinstance(illustration, dict):
                            await _save_illustration_data(
                                project_id,
                                fresh_chapter.id,
                                illustration,
                                project=fresh_project,
                            )
                        await write_db.commit()
    finally:
        _ACTIVE_CHAPTER_SYNC_GEN.discard(cid)

    return {
        "success": skill_result.success,
        "data": skill_result.data,
        "error": skill_result.error,
        "warnings": skill_result.warnings,
    }


def _make_chapter_job_stream_response(job: _ChapterStreamJob) -> StreamingResponse:
    """将 SSE 连接挂接到后台 _ChapterStreamJob（客户端断连只退订队列，绝不取消后台任务）。"""
    queue: asyncio.Queue = asyncio.Queue()
    # 在任何 await 之前同步抓取快照并登记订阅队列，保证不漏不重任何正文片段
    initial_text = job.emitted_text
    initial_progress = job.last_progress_event
    already_finished = job.finished
    done_ev = job.done_event
    err_ev = job.error_event
    if not already_finished:
        job.subscribers.append(queue)

    async def event_generator():
        try:
            if initial_progress and not already_finished:
                yield f"data: {json.dumps(initial_progress, ensure_ascii=False)}\n\n"
            if initial_text:
                yield f"data: {json.dumps({'content': initial_text}, ensure_ascii=False)}\n\n"
            if already_finished:
                if err_ev is not None:
                    yield f"data: {json.dumps(err_ev, ensure_ascii=False)}\n\n"
                elif done_ev is not None:
                    yield f"data: {json.dumps(done_ev, ensure_ascii=False)}\n\n"
                return
            while True:
                item = await queue.get()
                if item is None:
                    break
                yield f"data: {json.dumps(item, ensure_ascii=False)}\n\n"
                if item.get("done") or item.get("error"):
                    break
        finally:
            if queue in job.subscribers:
                job.subscribers.remove(queue)

    headers = {
        # SSE 标准头：禁用代理/浏览器缓冲，长连接不被中间层掐断
        "Cache-Control": "no-cache",
        "X-Accel-Buffering": "no",
    }
    if job.task_id:
        headers["X-Task-Id"] = job.task_id

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers=headers,
    )


async def _stream_generate_chapter_impl(
    project_id: str,
    chapter_id: str,
    *,
    mode: str = "A",
    supplement: str | None = None,
    revision_instruction: str = "",
    use_existing_content: bool = False,
    apply_revision_history: bool = True,
    current_content: str | None = None,
    target_sub_node_ids: list[str] | None = None,
    enable_illustration: bool = False,
    illustration_provider: str = "default",
    illustration_model: str = "",
    illustration_size: str = "landscape_16_9",
    remove_watermark: bool = True,
    illustration_prompt: str = "",
    attach_only: bool = False,
    db: AsyncSession,
    current_user: User,
) -> StreamingResponse:
    """流式生成/按建议重写章节正文的核心实现（后台独立完成 + 可重连流式缓冲）。"""
    import copy

    # GET EventSource 端点也会写库并触发 LLM 生成，必须显式按 write 鉴权
    project = await load_project_with_access(db, project_id, current_user, access="write")

    chapter_result = await db.execute(
        select(Chapter).where(Chapter.id == chapter_id, Chapter.project_id == project_id)
    )
    chapter = chapter_result.scalar_one_or_none()
    if not chapter:
        raise HTTPException(status_code=404, detail="章节不存在")

    # 若该章节已有运行中的后台流式任务，直接幂等挂接，不重复调 LLM 也不改写 supplement/备份
    existing_job = _running_chapter_stream_job(project_id, chapter.id)
    if existing_job is not None:
        return _make_chapter_job_stream_response(existing_job)

    # 仅重连模式：若后台任务在请求到达前刚好完成，直接返回完成事件而不重复触发生成
    if attach_only:
        already_done = {
            "done": True,
            "already_finished": True,
            "word_count": chapter.word_count or len((chapter.content or "").strip()),
            "illustration_saved": _chapter_illustration_path(project_id, chapter.id).exists(),
            "revision_count": len(_get_chapter_revisions(project, chapter.id)),
            "version_count": len(_get_chapter_versions(project, chapter.id)),
        }

        async def _already_done_gen():
            yield f"data: {json.dumps(already_done, ensure_ascii=False)}\n\n"

        return StreamingResponse(
            _already_done_gen(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )

    # 前置获取 content Agent LLM（若停用立即抛 AgentDisabledError -> 409）
    gateway = await get_agent_llm("content", db, fallback_gateway=get_llm_gateway())

    if supplement is not None:
        effective_supplement = supplement
        _set_chapter_supplement(project, chapter.id, effective_supplement)
        await db.commit()
    else:
        effective_supplement = _get_chapter_supplement(project, chapter.id)

    outline_result = await db.execute(
        select(Outline).where(Outline.project_id == project.id)
    )
    outline = outline_result.scalar_one_or_none()
    chapter_outline_node = _resolve_chapter_outline_node(outline, str(chapter.id), chapter.title)

    from services.generate.subsection_ops import (
        collect_subsection_units,
        evaluate_chapter_status_from_subsections,
        extract_leaf_unit_existing_contents,
        parse_chapter_subsections,
        replace_or_insert_subsection,
        resolve_target_subsection_units,
    )

    # 重写前自动同步编辑器未保存修改并备份原稿，防止人工编辑丢失
    if current_content is not None:
        old_db_content = chapter.content or ""
        if current_content.strip() != old_db_content.strip():
            sync_changed = False
            if old_db_content.strip():
                _push_chapter_version(
                    project,
                    chapter.id,
                    old_db_content,
                    source="manual_edit",
                    note="重写前自动备份原稿",
                )
                sync_changed = True
            if current_content.strip():
                from services.routers.projects import advance_project_status

                chapter.content = current_content
                chapter.word_count = len(current_content.strip())
                chapter.status = (
                    evaluate_chapter_status_from_subsections(
                        current_content,
                        chapter_outline_node,
                        current_status=chapter.status or "pending",
                    )
                    if chapter_outline_node is not None
                    else "generated"
                )
                if chapter.status != "partial":
                    advance_project_status(project, ProjectStatus.GENERATING.value)
                sync_changed = True
            if sync_changed:
                await db.commit()

    rev_text = (revision_instruction or "").strip()
    existing_text = (
        (chapter.content or "")
        if (rev_text and (use_existing_content or bool(chapter.content)))
        else ""
    )
    prior_instructions = (
        [r["instruction"] for r in _get_chapter_revisions(project, chapter.id)]
        if apply_revision_history
        else []
    )

    chapter_outline_text = _extract_chapter_outline(outline, chapter.title, chapter_id=str(chapter.id))

    stream_user_instruction = "\n".join(
        p for p in (rev_text, (effective_supplement or "").strip()) if p
    )
    ctx_bundle = await _build_chapter_tender_context_bundle(
        db,
        project,
        chapter.title,
        chapter_outline_text,
        chapter_id=chapter.id,
        outline=outline,
        budget=10000,
        user_instruction=stream_user_instruction,
    )
    tender_context = ctx_bundle["text"]
    tender_raw_text = ctx_bundle.get("tender_raw_text", "")
    scoped_context = ctx_bundle.get("scoped_context")
    outline_node = chapter_outline_node or ctx_bundle.get("outline_node")
    outline_manifest = ctx_bundle.get("outline_manifest", "")
    project_info = ctx_bundle.get("project_info")
    score_items = ctx_bundle["score_items"]
    star_items = ctx_bundle["star_items"]
    chapter_type = ctx_bundle["chapter_type"]
    target_words = ctx_bundle["target_words"]
    company_context, is_dark_bid = await _resolve_generation_company_context(db, project)

    # 按 UI 四模式语义构建 prompt（A=知识库+大纲/B=纯知识库/C=纯大纲/D=自由生成），
    # 与非流式端点共用 ContentGenSkill.build_messages / prepare_leaf_context，保证两条生成路径行为一致
    mode = (mode or "A").strip().upper() or "A"
    kb_context = ""
    if mode in ("A", "B"):
        from services.generate.skills.knowledge_assist_skill import (
            format_kb_context,
            search_all_knowledge,
        )

        query = f"{chapter.title} {chapter_outline_text[:500]}".strip()
        kb_context = format_kb_context(await search_all_knowledge(query, top_k=5))

    from services.generate.skills.content_gen_skill import (
        ILLUSTRATION_ALLOWED_TYPES,
        NO_KB_ERROR,
        SELFCHECK_DELIMITER,
        SELFCHECK_MARKER_RE,
        TEMPLATE_DRIVEN_TYPES,
        ContentGenSkill,
        _cert_dedup_keys,
        collect_generation_units,
        deduplicate_cert_placeholders_in_text,
        extract_selfcheck_block,
        extract_tender_attachment_template,
        get_section_cert_constraints,
        is_valid_leaf_body,
        lint_bid_text,
        normalize_generated_placeholders,
        plan_cert_ownership,
        resolve_content_llm_params,
        strip_disallowed_illustrations,
        strip_duplicate_section_heading,
        strip_leaked_selfcheck,
        verify_chapter_selfcheck,
    )

    outline_tree = copy.deepcopy(outline.tree) if (outline and outline.tree) else None
    chapter_outline_node_copy = copy.deepcopy(outline_node) if isinstance(outline_node, dict) else None
    normalized_target_sub_ids = _normalize_target_sub_node_ids(target_sub_node_ids)
    target_resolution = resolve_target_subsection_units(
        chapter_outline_node_copy,
        target_sub_node_ids=normalized_target_sub_ids,
        revision_instruction=rev_text,
    )
    is_targeted_subs = bool(target_resolution.get("is_targeted"))
    target_units: list[dict[str, Any]] = list(target_resolution.get("target_units") or [])
    target_source = str(target_resolution.get("source") or "none")
    working_base_md = strip_leaked_selfcheck(
        current_content
        if (current_content is not None and current_content.strip())
        else (chapter.content or "")
    )

    leaf_units = collect_generation_units(outline_node)
    leaf_existing_map: dict[int, str] = {}
    leaf_rewrite_preamble = ""
    if not is_targeted_subs and len(leaf_units) >= 2 and rev_text and existing_text:
        leaf_match = extract_leaf_unit_existing_contents(existing_text, outline_node, leaf_units)
        if leaf_match["can_leaf_rewrite"]:
            leaf_existing_map = leaf_match["by_index"]
            leaf_rewrite_preamble = leaf_match["preamble"]
    use_leaf_stream = (
        not is_targeted_subs
        and len(leaf_units) >= 2
        and (not (rev_text and existing_text) or bool(leaf_existing_map))
    )
    if is_targeted_subs:
        all_sub_units_for_illust = collect_subsection_units(chapter_outline_node_copy)
        chapter_allows_illust = any(
            u["chapter_type"] in ILLUSTRATION_ALLOWED_TYPES for u in all_sub_units_for_illust
        )
    else:
        chapter_allows_illust = (
            any(u["chapter_type"] in ILLUSTRATION_ALLOWED_TYPES for u in leaf_units)
            if use_leaf_stream
            else (chapter_type in ILLUSTRATION_ALLOWED_TYPES)
        )
    cert_plan = (
        plan_cert_ownership(
            outline_tree
            if outline_tree is not None
            else ({"chapters": [chapter_outline_node_copy]} if isinstance(chapter_outline_node_copy, dict) else None)
        )
        if not is_dark_bid
        else None
    )
    pre_seen_keys: set[tuple[str, str]] = set()
    pre_seen_owners: dict[tuple[str, str], str] = {}
    if not is_dark_bid and outline_tree:
        pre_seen_keys, pre_seen_owners = await _collect_same_scope_seen_certs(
            db, project_id, str(chapter.id), chapter.title, outline_tree
        )

    precheck_error: str | None = None
    messages: list[dict] = []
    single_forbidden_certs: dict[str, str] = {}
    try:
        if mode not in ("A", "B", "C", "D"):
            precheck_error = f"未知模式: {mode}（可选 A/B/C/D）"
        elif mode == "B" and not kb_context:
            precheck_error = NO_KB_ERROR
        elif not use_leaf_stream and not is_targeted_subs:
            single_tpl_snippet = ""
            if chapter_type in TEMPLATE_DRIVEN_TYPES or (
                isinstance(outline_node, dict) and outline_node.get("format_locked")
            ):
                single_tpl_snippet = extract_tender_attachment_template(
                    tender_raw_text or tender_context,
                    chapter.title,
                    max_chars=3500,
                )
            single_allowed_certs: list[str] = []
            if not is_dark_bid and cert_plan:
                single_allowed_certs, single_forbidden_certs, _ = get_section_cert_constraints(
                    cert_plan, chapter.title
                )
            messages = ContentGenSkill.build_messages(
                mode,
                chapter.title,
                chapter_outline_text,
                tender_context,
                kb_context,
                word_count=target_words,
                user_supplement=effective_supplement,
                revision_instruction=rev_text,
                existing_content=existing_text,
                revision_history=prior_instructions,
                chapter_type=chapter_type,
                score_items=score_items,
                star_items=star_items,
                include_selfcheck=True,
                company_context=company_context,
                is_dark_bid=is_dark_bid,
                tender_template_snippet=single_tpl_snippet,
                allowed_cert_slots=single_allowed_certs,
                forbidden_cert_slots=single_forbidden_certs,
                allow_illustration_placeholder=(chapter_type in ILLUSTRATION_ALLOWED_TYPES),
                outline_manifest=outline_manifest,
                project_info=project_info,
                scoped_context=scoped_context,
            )
    except ValueError as e:
        precheck_error = str(e)

    # 模式前置校验失败（如B模式无知识库）：直接返回标准 error 事件，100% 兼容存量测试
    if precheck_error:
        async def _precheck_error_gen():
            yield f"data: {json.dumps({'error': precheck_error}, ensure_ascii=False)}\n\n"

        return StreamingResponse(
            _precheck_error_gen(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )

    stream_temp, stream_max_tokens = resolve_content_llm_params(gateway, mode, target_words)

    # 在提交后台任务前再次检查（await 期间可能有并发请求已创建）
    existing_job = _running_chapter_stream_job(project_id, chapter.id)
    if existing_job is not None:
        return _make_chapter_job_stream_response(existing_job)

    cid = str(chapter.id)
    ctitle = str(chapter.title)
    pid = str(project_id)

    job = _ChapterStreamJob(
        task_id="",
        project_id=pid,
        chapter_id=cid,
        chapter_title=ctitle,
        mode=mode,
    )

    async def _save_partial_bg(raw_partial: str) -> tuple[bool, int]:
        from services.database import async_session

        partial, _ = extract_selfcheck_block(raw_partial)
        m_sc = SELFCHECK_MARKER_RE.search(partial)
        if m_sc:
            partial = partial[: m_sc.start()].rstrip()
        wc = len(partial.strip())
        if wc <= 200:
            return False, wc
        try:
            session_factory = async_session()
            async with session_factory() as bg_db:
                bg_project = (
                    await bg_db.execute(select(Project).where(Project.id == pid))
                ).scalar_one_or_none()
                bg_chapter = (
                    await bg_db.execute(
                        select(Chapter).where(Chapter.id == cid, Chapter.project_id == pid)
                    )
                ).scalar_one_or_none()
                if bg_project is not None and bg_chapter is not None:
                    old_content = bg_chapter.content or ""
                    if old_content.strip() and old_content.strip() != partial.strip():
                        _push_chapter_version(
                            bg_project,
                            bg_chapter.id,
                            old_content,
                            source="ai_rewrite",
                            note="流式中断前原稿备份",
                        )
                    bg_chapter.content = partial
                    bg_chapter.mode = mode
                    bg_chapter.status = "partial"
                    bg_chapter.word_count = wc
                    await bg_db.flush()
                    await _reconcile_project_status_strict(bg_db, bg_project)
                    await bg_db.commit()
                    return True, wc
        except Exception:
            logger.exception("[章节流式] 后台保存半途内容失败")
        return False, wc

    async def _run_job(task):
        from core.llm_gateway.gateway import is_fatal_llm_error
        from services.database import async_session

        collected_content: list[str] = []
        targeted_working_md = working_base_md
        targeted_generated_results: list[tuple[str, str]] = []
        holdback = ""
        in_selfcheck = False
        emitted_chars = 0
        delim_len = max(len(SELFCHECK_DELIMITER) + 4, 20)
        scoped_suffix = (
            f"（已引用 {scoped_context['summary_label']}）"
            if isinstance(scoped_context, dict)
            and scoped_context.get("matched")
            and scoped_context.get("summary_label")
            else ""
        )
        task.progress_message = (
            f"正在定向更新《{ctitle}》选中的 {len(target_units)} 个小节{scoped_suffix}..."
            if is_targeted_subs
            else f"正在生成《{ctitle}》{scoped_suffix}..."
        )
        if scoped_suffix:
            job.broadcast({"progress": 0.05, "progress_message": task.progress_message})
        completeness_report: dict[str, Any] | None = None

        def _emit(part: str, *, custom_progress_msg: str | None = None, custom_progress: float | None = None) -> None:
            nonlocal emitted_chars
            if not part:
                return
            emitted_chars += len(part)
            job.emitted_text += part
            if custom_progress is not None:
                task.progress = min(0.95, custom_progress)
            else:
                task.progress = min(0.92, round(len(job.emitted_text) / max(target_words, 600), 2))
            if custom_progress_msg is not None:
                task.progress_message = custom_progress_msg
            else:
                task.progress_message = f"正在生成《{ctitle}》（已产出 {len(job.emitted_text)} 字）"
            job.broadcast({"content": part})

        def _emit_replace(
            full_text: str,
            *,
            custom_progress_msg: str | None = None,
            custom_progress: float | None = None,
        ) -> None:
            if not full_text:
                return
            job.emitted_text = full_text
            if custom_progress is not None:
                task.progress = min(0.95, custom_progress)
            if custom_progress_msg is not None:
                task.progress_message = custom_progress_msg
            ev: dict[str, Any] = {"content": full_text, "replace": True}
            if custom_progress is not None:
                ev["progress"] = task.progress
            if custom_progress_msg is not None:
                ev["progress_message"] = custom_progress_msg
            job.broadcast(ev)

        try:
            model_sc: dict[str, Any] | None = None
            if is_targeted_subs and isinstance(chapter_outline_node_copy, dict):
                session_factory_read = async_session()
                all_sub_units = collect_subsection_units(chapter_outline_node_copy)
                all_unit_titles = [str(u["title"]) for u in all_sub_units]
                per_sec = max(600, target_words // max(len(all_sub_units), 1))
                parsed_before = parse_chapter_subsections(targeted_working_md, chapter_outline_node_copy)
                sub_by_id = {
                    str(s["sub_node_id"]): s for s in (parsed_before.get("subsections") or [])
                }
                target_id_set = {str(u["sub_node_id"]) for u in target_units}

                seen_cert_keys = set(pre_seen_keys)
                seen_cert_owners = dict(pre_seen_owners)
                written_summaries: list[str] = []
                for s in parsed_before.get("subsections") or []:
                    if str(s.get("sub_node_id") or "") in target_id_set:
                        continue
                    if s.get("has_content"):
                        compact_other = re.sub(r"\s+", " ", str(s.get("content") or "")).strip()[:140]
                        if compact_other:
                            written_summaries.append(f"- {s['title']}: {compact_other}")
                        if not is_dark_bid and "[[证照" in str(s.get("content") or ""):
                            from services.company_vault import CERT_PLACEHOLDER_RE, parse_cert_tag_match

                            for m_cert in CERT_PLACEHOLDER_RE.finditer(str(s["content"])):
                                info = parse_cert_tag_match(m_cert)
                                for k_cert in _cert_dedup_keys(info["slot_key"], info["keyword"]):
                                    seen_cert_keys.add(k_cert)
                                    seen_cert_owners.setdefault(k_cert, str(s["title"]))

                total_targets = len(target_units)
                retried_sections = []
                missing_sections = []
                max_leaf_retries = 2

                for idx, unit in enumerate(target_units):
                    if task.cancel_event.is_set():
                        raise asyncio.CancelledError("任务已取消")
                    sub_id = str(unit["sub_node_id"])
                    sub_title = str(unit["title"])
                    leaf_type = str(unit["chapter_type"])
                    m = idx + 1
                    old_sub_body = str((sub_by_id.get(sub_id) or {}).get("content") or "")
                    is_rewrite_sub = bool(rev_text and old_sub_body.strip())
                    action_verb = "重写" if is_rewrite_sub else "生成"

                    base_prog = round((idx / max(total_targets, 1)) * 0.90, 3)
                    sub_msg = f"正在定向{action_verb}小节 ({m}/{total_targets})：{sub_title}..."
                    task.progress = base_prog
                    task.progress_message = sub_msg
                    task.meta["sub_section_index"] = m
                    task.meta["sub_section_total"] = total_targets
                    task.meta["sub_section_title"] = sub_title
                    job.broadcast({"progress": base_prog, "progress_message": sub_msg})

                    # 短读检索该小节专属招标上下文（结合父章标题 + 小节标题 + 补充素材 + 修改意见，支持指定页码）
                    sub_tender_ctx = tender_context
                    sub_tender_raw = tender_raw_text
                    sub_scoped_ctx = scoped_context
                    sub_scores = score_items
                    sub_stars = star_items
                    try:
                        async with session_factory_read() as read_db:
                            read_proj = (
                                await read_db.execute(
                                    select(Project)
                                    .where(Project.id == pid)
                                    .execution_options(populate_existing=True)
                                )
                            ).scalar_one_or_none()
                            read_outline = (
                                await read_db.execute(
                                    select(Outline)
                                    .where(Outline.project_id == pid)
                                    .execution_options(populate_existing=True)
                                )
                            ).scalar_one_or_none()
                            if read_proj is not None:
                                sub_bundle = await _build_chapter_tender_context_bundle(
                                    read_db,
                                    read_proj,
                                    ctitle,
                                    chapter_outline_text,
                                    chapter_id=cid,
                                    outline=read_outline,
                                    budget=10000,
                                    user_instruction=stream_user_instruction,
                                    sub_title=sub_title,
                                )
                                sub_tender_ctx = sub_bundle["text"]
                                sub_tender_raw = sub_bundle.get("tender_raw_text", "")
                                sub_scoped_ctx = sub_bundle.get("scoped_context")
                                sub_scores = sub_bundle["score_items"]
                                sub_stars = sub_bundle["star_items"]
                    except Exception as sub_ctx_err:
                        logger.debug(
                            f"[章节流式定向小节] 小节上下文加载回退章节级({sub_title}): {sub_ctx_err}"
                        )

                    sub_kb_ctx = kb_context
                    if mode in ("A", "B"):
                        try:
                            from services.generate.skills.knowledge_assist_skill import (
                                format_kb_context,
                                search_all_knowledge,
                            )

                            sub_kb_found = format_kb_context(
                                await search_all_knowledge(f"{ctitle} {sub_title}".strip(), top_k=5)
                            )
                            if sub_kb_found:
                                sub_kb_ctx = sub_kb_found
                        except Exception:
                            pass

                    leaf_body = ""
                    leaf_prepared: dict[str, Any] = {}
                    for attempt in range(max_leaf_retries + 1):
                        if task.cancel_event.is_set():
                            raise asyncio.CancelledError("任务已取消")
                        retry_hint = ""
                        if attempt > 0:
                            if sub_title not in retried_sections:
                                retried_sections.append(sub_title)
                            retry_hint = (
                                f"【缺漏小节自动补齐重试（第{attempt}次）】前次生成遗漏了「{sub_title}」，"
                                f"请务必围绕「{sub_title}」完整输出符合招标格式要求的实质正文/表格，不得留空。"
                            )
                            retry_msg = (
                                f"正在重试定向{action_verb}小节 ({m}/{total_targets}，第{attempt}次)：{sub_title}..."
                            )
                            task.progress_message = retry_msg
                            job.broadcast({"progress": base_prog, "progress_message": retry_msg})

                        leaf_prepared = ContentGenSkill.prepare_leaf_context(
                            mode=mode,
                            chapter_title=ctitle,
                            unit=unit,
                            all_unit_titles=all_unit_titles,
                            tender_context=sub_tender_ctx,
                            tender_raw_text=sub_tender_raw,
                            kb_context=sub_kb_ctx,
                            score_items=sub_scores,
                            star_items=sub_stars,
                            user_supplement=effective_supplement,
                            written_summaries=written_summaries,
                            revision_instruction=rev_text,
                            existing_content=old_sub_body if is_rewrite_sub else "",
                            revision_history=prior_instructions,
                            per_section_words=per_sec,
                            company_context=company_context,
                            is_dark_bid=is_dark_bid,
                            cert_plan=cert_plan,
                            json_output=False,
                            include_selfcheck=False,
                            retry_hint=retry_hint,
                            outline_tree=outline_tree,
                            outline_manifest=outline_manifest,
                            project_info=project_info,
                            scoped_context=sub_scoped_ctx,
                            is_chapter_leaf_rewrite=False,
                        )
                        leaf_temp, leaf_max_tokens = resolve_content_llm_params(
                            gateway, mode, leaf_prepared["leaf_words"]
                        )
                        try:
                            leaf_chunks: list[str] = []
                            if hasattr(gateway, "stream_chat"):
                                leaf_kwargs: dict[str, object] = {
                                    "messages": leaf_prepared["messages"],
                                    "max_tokens": leaf_max_tokens,
                                }
                                if leaf_temp is not None:
                                    leaf_kwargs["temperature"] = leaf_temp
                                async for chunk in gateway.stream_chat(**leaf_kwargs):
                                    if task.cancel_event.is_set():
                                        raise asyncio.CancelledError("任务已取消")
                                    if chunk:
                                        leaf_chunks.append(str(chunk))
                                raw_leaf = "".join(leaf_chunks)
                            else:
                                raw_leaf = await ContentGenSkill._invoke_leaf_llm(
                                    gateway,
                                    leaf_prepared["messages"],
                                    temperature=leaf_temp,
                                    max_tokens=leaf_max_tokens,
                                )
                            cleaned_leaf, _ = extract_selfcheck_block(raw_leaf)
                            cleaned_leaf = strip_duplicate_section_heading(
                                cleaned_leaf,
                                sub_title,
                                unit["formatted_heading"],
                                chapter_title=ctitle,
                            )
                            cleaned_leaf = strip_disallowed_illustrations(cleaned_leaf, leaf_type)
                            cleaned_leaf = normalize_generated_placeholders(
                                cleaned_leaf, is_dark_bid=is_dark_bid
                            )
                            if is_valid_leaf_body(cleaned_leaf, leaf_type):
                                leaf_body = cleaned_leaf
                                break
                        except asyncio.CancelledError:
                            raise
                        except Exception as leaf_err:
                            if is_fatal_llm_error(leaf_err):
                                raise
                            logger.warning(
                                f"[章节流式定向小节] 《{ctitle}》小节 {m}/{total_targets}「{sub_title}」"
                                f"第 {attempt + 1} 次尝试异常: {leaf_err}"
                            )

                    if not is_valid_leaf_body(leaf_body, leaf_type):
                        missing_sections.append(sub_title)
                        continue

                    if not is_dark_bid:
                        leaf_body, _ = deduplicate_cert_placeholders_in_text(
                            leaf_body,
                            seen_keys=seen_cert_keys,
                            forbidden_slot_to_owner=leaf_prepared.get("forbidden_certs") or {},
                            current_section_title=sub_title,
                            seen_owner_map=seen_cert_owners,
                        )
                    leaf_body = strip_disallowed_illustrations(leaf_body, leaf_type).strip()

                    splice_res = replace_or_insert_subsection(
                        targeted_working_md,
                        chapter_outline_node_copy,
                        sub_id,
                        leaf_body,
                        chapter_title=ctitle,
                    )
                    targeted_working_md = splice_res["content"]
                    targeted_generated_results.append((sub_id, leaf_body))

                    done_prog = round((m / max(total_targets, 1)) * 0.90, 3)
                    done_msg = f"已完成定向{action_verb}小节 ({m}/{total_targets})：{sub_title}"
                    _emit_replace(
                        targeted_working_md,
                        custom_progress_msg=done_msg,
                        custom_progress=done_prog,
                    )

                    compact = re.sub(r"\s+", " ", leaf_body)[:140]
                    if compact:
                        written_summaries.append(f"- {sub_title}: {compact}")

                if not targeted_generated_results:
                    raise RuntimeError("选中的目标小节未能生成有效正文，请重试")

                clean_content = targeted_working_md
                completeness_report = {
                    "expected_sections": total_targets,
                    "completed_sections": len(targeted_generated_results),
                    "retried_sections": retried_sections,
                    "missing_sections": missing_sections,
                    "complete": len(missing_sections) == 0,
                }
            elif use_leaf_stream:
                total_units = len(leaf_units)
                all_unit_titles = [str(u["title"]) for u in leaf_units]
                per_sec = max(600, target_words // max(total_units, 1))
                seen_cert_keys = set(pre_seen_keys)
                seen_cert_owners = dict(pre_seen_owners)
                written_summaries: list[str] = []
                retried_sections: list[str] = []
                missing_sections: list[str] = []
                assembled_sections: list[str] = []
                emitted_ancestor_ids: set[str] = set()
                max_leaf_retries = 2
                emitted_preamble = False

                if leaf_rewrite_preamble.strip():
                    preamble_clean = leaf_rewrite_preamble.strip()
                    emitted_preamble = True
                    collected_content.append(preamble_clean)
                    _emit(
                        preamble_clean,
                        custom_progress_msg=f"正在按意见逐节精修《{ctitle}》...",
                        custom_progress=0.02,
                    )

                for idx, unit in enumerate(leaf_units):
                    if task.cancel_event.is_set():
                        raise asyncio.CancelledError("任务已取消")
                    sub_title = str(unit["title"])
                    leaf_type = str(unit["chapter_type"])
                    k = idx + 1
                    base_prog = round((idx / max(total_units, 1)) * 0.90, 3)
                    sub_msg = f"正在生成《{ctitle}》子节 {k}/{total_units}：{sub_title}"
                    task.progress = base_prog
                    task.progress_message = sub_msg
                    task.meta["sub_section_index"] = k
                    task.meta["sub_section_total"] = total_units
                    task.meta["sub_section_title"] = sub_title

                    leaf_body = ""
                    leaf_prepared: dict[str, Any] = {}
                    for attempt in range(max_leaf_retries + 1):
                        if task.cancel_event.is_set():
                            raise asyncio.CancelledError("任务已取消")
                        retry_hint = ""
                        if attempt > 0:
                            if sub_title not in retried_sections:
                                retried_sections.append(sub_title)
                            retry_hint = (
                                f"【缺漏小节自动补齐重试（第{attempt}次）】前次生成遗漏了「{sub_title}」，"
                                f"请务必围绕「{sub_title}」完整输出符合招标格式要求的实质正文/表格，不得留空。"
                            )
                            task.progress_message = (
                                f"正在补齐《{ctitle}》子节 {k}/{total_units}（第{attempt}次重试）：{sub_title}"
                            )
                        leaf_prepared = ContentGenSkill.prepare_leaf_context(
                            mode=mode,
                            chapter_title=ctitle,
                            unit=unit,
                            all_unit_titles=all_unit_titles,
                            tender_context=tender_context,
                            tender_raw_text=tender_raw_text,
                            kb_context=kb_context,
                            score_items=score_items,
                            star_items=star_items,
                            user_supplement=effective_supplement,
                            written_summaries=written_summaries,
                            revision_instruction=rev_text,
                            existing_content=leaf_existing_map.get(idx, ""),
                            revision_history=prior_instructions,
                            per_section_words=per_sec,
                            company_context=company_context,
                            is_dark_bid=is_dark_bid,
                            cert_plan=cert_plan,
                            json_output=False,
                            include_selfcheck=False,
                            retry_hint=retry_hint,
                            outline_tree=outline_tree,
                            outline_manifest=outline_manifest,
                            project_info=project_info,
                            scoped_context=scoped_context,
                            is_chapter_leaf_rewrite=bool(rev_text and leaf_existing_map),
                        )
                        leaf_temp, leaf_max_tokens = resolve_content_llm_params(
                            gateway, mode, leaf_prepared["leaf_words"]
                        )
                        try:
                            leaf_chunks: list[str] = []
                            if hasattr(gateway, "stream_chat"):
                                leaf_kwargs: dict[str, object] = {
                                    "messages": leaf_prepared["messages"],
                                    "max_tokens": leaf_max_tokens,
                                }
                                if leaf_temp is not None:
                                    leaf_kwargs["temperature"] = leaf_temp
                                async for chunk in gateway.stream_chat(**leaf_kwargs):
                                    if task.cancel_event.is_set():
                                        raise asyncio.CancelledError("任务已取消")
                                    if chunk:
                                        leaf_chunks.append(str(chunk))
                                raw_leaf = "".join(leaf_chunks)
                            else:
                                raw_leaf = await ContentGenSkill._invoke_leaf_llm(
                                    gateway,
                                    leaf_prepared["messages"],
                                    temperature=leaf_temp,
                                    max_tokens=leaf_max_tokens,
                                )
                            cleaned_leaf, _ = extract_selfcheck_block(raw_leaf)
                            cleaned_leaf = strip_duplicate_section_heading(
                                cleaned_leaf,
                                sub_title,
                                unit["formatted_heading"],
                                chapter_title=ctitle,
                            )
                            cleaned_leaf = strip_disallowed_illustrations(cleaned_leaf, leaf_type)
                            cleaned_leaf = normalize_generated_placeholders(
                                cleaned_leaf, is_dark_bid=is_dark_bid
                            )
                            if is_valid_leaf_body(cleaned_leaf, leaf_type):
                                leaf_body = cleaned_leaf
                                break
                        except asyncio.CancelledError:
                            raise
                        except Exception as leaf_err:
                            if is_fatal_llm_error(leaf_err):
                                raise
                            logger.warning(
                                f"[章节流式逐节] 《{ctitle}》子节 {k}/{total_units}「{sub_title}」第 {attempt + 1} 次尝试异常: {leaf_err}"
                            )

                    if not is_valid_leaf_body(leaf_body, leaf_type):
                        missing_sections.append(sub_title)
                        continue

                    if not is_dark_bid:
                        leaf_body, _ = deduplicate_cert_placeholders_in_text(
                            leaf_body,
                            seen_keys=seen_cert_keys,
                            forbidden_slot_to_owner=leaf_prepared.get("forbidden_certs") or {},
                            current_section_title=sub_title,
                            seen_owner_map=seen_cert_owners,
                        )
                    leaf_body = strip_disallowed_illustrations(leaf_body, leaf_type)

                    sec_parts: list[str] = []
                    for a_id, a_heading in zip(
                        unit.get("ancestor_ids") or [],
                        unit.get("ancestor_headings") or [],
                    ):
                        if a_id not in emitted_ancestor_ids:
                            emitted_ancestor_ids.add(a_id)
                            sec_parts.append(str(a_heading))
                    leaf_heading = str(
                        unit.get("markdown_heading")
                        or f"{'#' * max(2, min(int(unit.get('depth') or 2), 6))} {unit['formatted_heading']}"
                    )
                    sec_parts.append(f"{leaf_heading}\n{leaf_body}")
                    section_block = "\n\n".join(sec_parts)
                    assembled_sections.append(section_block)

                    emit_prefix = "\n\n" if (len(assembled_sections) > 1 or emitted_preamble) else ""
                    emitted_block = emit_prefix + section_block
                    collected_content.append(emitted_block)
                    _emit(
                        emitted_block,
                        custom_progress_msg=f"正在生成《{ctitle}》子节 {k}/{total_units}：{sub_title}",
                        custom_progress=round((k / max(total_units, 1)) * 0.92, 3),
                    )
                    compact = re.sub(r"\s+", " ", leaf_body)[:140]
                    written_summaries.append(f"- {sub_title}: {compact}")

                joined_leaves = "\n\n".join(assembled_sections)
                clean_content = (
                    f"{leaf_rewrite_preamble.strip()}\n\n{joined_leaves}"
                    if (emitted_preamble and joined_leaves)
                    else (leaf_rewrite_preamble.strip() if emitted_preamble else joined_leaves)
                )
                completeness_report = {
                    "expected_sections": total_units,
                    "completed_sections": len(assembled_sections),
                    "retried_sections": retried_sections,
                    "missing_sections": missing_sections,
                    "complete": len(missing_sections) == 0,
                }
            else:
                stream_kwargs: dict[str, object] = {
                    "messages": messages,
                    "max_tokens": stream_max_tokens,
                }
                if stream_temp is not None:
                    stream_kwargs["temperature"] = stream_temp

                async for chunk in gateway.stream_chat(**stream_kwargs):
                    if task.cancel_event.is_set():
                        raise asyncio.CancelledError("任务已取消")
                    collected_content.append(chunk)
                    if in_selfcheck:
                        continue
                    holdback += chunk
                    m = SELFCHECK_MARKER_RE.search(holdback)
                    if m and (emitted_chars + m.start() >= 20):
                        _emit(holdback[: m.start()])
                        holdback = ""
                        in_selfcheck = True
                    elif len(holdback) > delim_len:
                        emit_part = holdback[:-delim_len]
                        holdback = holdback[-delim_len:]
                        _emit(emit_part)

                if task.cancel_event.is_set():
                    raise asyncio.CancelledError("任务已取消")

                if holdback and not in_selfcheck:
                    _emit(holdback)

                raw_full = "".join(collected_content)
                clean_content, model_sc = extract_selfcheck_block(raw_full)
                clean_content = strip_disallowed_illustrations(clean_content, chapter_type)
                clean_content = normalize_generated_placeholders(
                    clean_content, is_dark_bid=is_dark_bid
                )
                if not is_dark_bid and (single_forbidden_certs or pre_seen_keys):
                    clean_content, _ = deduplicate_cert_placeholders_in_text(
                        clean_content,
                        seen_keys=set(pre_seen_keys),
                        forbidden_slot_to_owner=single_forbidden_certs,
                        current_section_title=ctitle,
                        seen_owner_map=dict(pre_seen_owners),
                    )

            session_factory = async_session()
            revision_count = 0
            version_count = 0
            illustration_saved = _chapter_illustration_path(pid, cid).exists()

            async with _get_chapter_write_lock(cid):
                async with session_factory() as bg_db:
                    if is_targeted_subs and isinstance(chapter_outline_node_copy, dict) and targeted_generated_results:
                        bg_chapter = (
                            await bg_db.execute(
                                select(Chapter)
                                .where(Chapter.id == cid, Chapter.project_id == pid)
                                .execution_options(populate_existing=True)
                            )
                        ).scalar_one_or_none()
                        if bg_chapter is not None:
                            latest_db_md = strip_leaked_selfcheck(bg_chapter.content or "")
                            if latest_db_md != working_base_md:
                                remerged_md = latest_db_md
                                for sub_id_done, sub_body_done in targeted_generated_results:
                                    remerged_md = replace_or_insert_subsection(
                                        remerged_md,
                                        chapter_outline_node_copy,
                                        sub_id_done,
                                        sub_body_done,
                                        chapter_title=ctitle,
                                    )["content"]
                                clean_content = remerged_md
                            final_status = evaluate_chapter_status_from_subsections(
                                clean_content,
                                chapter_outline_node_copy,
                                current_status=bg_chapter.status or "pending",
                            )
                        else:
                            final_status = evaluate_chapter_status_from_subsections(
                                clean_content,
                                chapter_outline_node_copy,
                                current_status="pending",
                            )
                        backup_note = f"定向更新 {len(target_units)} 个小节前备份"
                    else:
                        final_status = "generated"
                        backup_note = (
                            f"重写前备份（建议：{rev_text[:36]}）"
                            if rev_text
                            else "重新生成前备份"
                        )

                    if clean_content.strip():
                        await _persist_chapter_content(
                            bg_db,
                            pid,
                            cid,
                            clean_content,
                            mode=mode,
                            status=final_status,
                            source="ai_rewrite" if rev_text else "ai_generate",
                            note=backup_note,
                        )
                        bg_project = (
                            await bg_db.execute(
                                select(Project)
                                .where(Project.id == pid)
                                .execution_options(populate_existing=True)
                            )
                        ).scalar_one_or_none()
                        if rev_text and bg_project is not None:
                            _append_chapter_revision(bg_project, cid, rev_text)
                        await bg_db.commit()
                    else:
                        bg_project = (
                            await bg_db.execute(
                                select(Project)
                                .where(Project.id == pid)
                                .execution_options(populate_existing=True)
                            )
                        ).scalar_one_or_none()

                    if bg_project is not None:
                        revision_count = len(_get_chapter_revisions(bg_project, cid))
                        version_count = len(_get_chapter_versions(bg_project, cid))

            # 定向多小节模式：若并发写回导致落库快照与流式快照有差异，补充发送最终完整 replace 快照
            if is_targeted_subs and clean_content.strip() and job.emitted_text != clean_content:
                _emit_replace(
                    clean_content,
                    custom_progress_msg=f"已完成定向更新 {len(targeted_generated_results)} 个小节",
                    custom_progress=0.95,
                )

            # 若开启了自动配图、本章允许配图（tech/impl）且尚无已绑定图片，在无 DB 事务状态下尝试自动生成并原子落盘
            illustration_error: str | None = None
            if enable_illustration and chapter_allows_illust and not illustration_saved:
                task.progress_message = f"《{ctitle}》正文已完成，正在生成 AI 配图..."
                try:
                    from services.generate.skills.ai_image_skill import AiImageSkill

                    normalized_illustration_provider = (
                        ""
                        if (illustration_provider or "").strip().lower() in ("", "default")
                        else illustration_provider.strip()
                    )
                    fig_title = _extract_figure_placeholder_title(clean_content)
                    img_prompt = (
                        illustration_prompt.strip()
                        or (
                            f"Professional technical diagram for bidding document: {fig_title} ({ctitle})"
                            if fig_title
                            else f"Professional technical diagram for bidding section: {ctitle}"
                        )
                    )
                    img_params: dict[str, object] = {
                        "prompt": img_prompt,
                        "provider_id": normalized_illustration_provider,
                        "provider": normalized_illustration_provider,
                        "image_size": illustration_size,
                        "remove_watermark": remove_watermark,
                        "chapter_title": ctitle,
                    }
                    if (illustration_model or "").strip():
                        img_params["model"] = illustration_model.strip()
                    img_ctx = SkillContext(
                        project_id=pid,
                        db=None,
                        llm=gateway,
                        parameters=img_params,
                    )
                    img_res = await asyncio.wait_for(
                        AiImageSkill().safe_execute(img_ctx), timeout=115.0
                    )
                    if img_res.success and isinstance(img_res.data, dict):
                        saved_p = await _save_illustration_data(
                            pid,
                            cid,
                            img_res.data,
                            prompt=img_prompt,
                        )
                        illustration_saved = saved_p is not None
                        if not illustration_saved:
                            illustration_error = "AI 配图生成返回成功但图片下载或保存失败"
                            logger.warning(f"[章节流式] {illustration_error}({ctitle})")
                    elif not img_res.success:
                        illustration_error = str(img_res.error or "AI 配图生成失败").strip()
                        logger.warning(f"[章节流式] 自动配图失败({ctitle}): {illustration_error}")
                except asyncio.TimeoutError:
                    illustration_error = "AI 配图生成超时（超过 115 秒），请检查配图模型服务状态"
                    logger.warning(f"[章节流式] {illustration_error}({ctitle})")
                except Exception as img_err:
                    illustration_error = str(img_err).strip() or "AI 配图生成异常"
                    logger.warning(f"[章节流式] 自动配图异常({ctitle}): {illustration_error}")

            lint_report = lint_bid_text(clean_content)
            selfcheck_report = (
                verify_chapter_selfcheck(
                    clean_content,
                    score_items=score_items,
                    star_items=star_items,
                    model_selfcheck=model_sc,
                )
                if (score_items or star_items or model_sc)
                else None
            )

            word_count = len(clean_content.strip())
            done_event: dict[str, object] = {
                "done": True,
                "task_id": task.task_id,
                "word_count": word_count,
                "illustration_saved": illustration_saved,
                "revision_count": revision_count,
                "version_count": version_count,
                "chapter_type": chapter_type,
                "lint": lint_report,
                "selfcheck": selfcheck_report,
            }
            if is_targeted_subs:
                done_event["targeted_subsections"] = [str(u["sub_node_id"]) for u in target_units]
                done_event["targeted_source"] = target_source
            if completeness_report is not None:
                done_event["completeness"] = completeness_report
            if illustration_error:
                done_event["illustration_error"] = illustration_error
                task.meta["illustration_error"] = illustration_error
            task.progress = 1.0
            task.progress_message = f"《{ctitle}》生成完成（{word_count} 字）"
            job.finish(done_event=done_event)
            ret_payload: dict[str, object] = {
                "success": True,
                "chapter_id": cid,
                "chapter_title": ctitle,
                "word_count": word_count,
                "illustration_saved": illustration_saved,
            }
            if is_targeted_subs:
                ret_payload["targeted_subsections"] = [str(u["sub_node_id"]) for u in target_units]
                ret_payload["targeted_source"] = target_source
            if completeness_report is not None:
                ret_payload["completeness"] = completeness_report
            if illustration_error:
                ret_payload["illustration_error"] = illustration_error
                ret_payload["warnings"] = [f"《{ctitle}》AI 配图失败：{illustration_error}"]
            return ret_payload
        except asyncio.CancelledError:
            partial_src = (
                (targeted_working_md if targeted_generated_results else "")
                if is_targeted_subs
                else "".join(collected_content)
            )
            partial_saved, partial_wc = await _save_partial_bg(partial_src)
            err_ev: dict[str, object] = {"error": "生成已取消", "cancelled": True}
            if partial_saved:
                err_ev["partial_saved"] = True
                err_ev["word_count"] = partial_wc
            job.finish(error_event=err_ev)
            raise
        except Exception as e:
            partial_src = (
                (targeted_working_md if targeted_generated_results else "")
                if is_targeted_subs
                else "".join(collected_content)
            )
            partial_saved, partial_wc = await _save_partial_bg(partial_src)
            err_ev = (
                {"error": str(e), "partial_saved": True, "word_count": partial_wc}
                if partial_saved
                else {"error": str(e)}
            )
            job.finish(error_event=err_ev)
            raise

    tm = TaskManager.instance()
    task_meta: dict[str, Any] = {
        "chapter_id": cid,
        "chapter_title": ctitle,
        "mode": mode,
    }
    if is_targeted_subs:
        task_meta["targeted_subsections"] = [str(u["sub_node_id"]) for u in target_units]
        task_meta["targeted_source"] = target_source
    task = await tm.submit(
        "chapter_gen",
        _run_job,
        pass_task=True,
        owner_id=str(current_user.id),
        project_id=pid,
        meta=task_meta,
    )
    job.task_id = task.task_id
    _CHAPTER_STREAM_JOBS[(pid, cid)] = job

    return _make_chapter_job_stream_response(job)


@router.get("/{project_id}/content/stream/{chapter_id}")
async def stream_generate_chapter(
    project_id: str,
    chapter_id: str,
    mode: str = "A",
    enable_illustration: bool = False,
    illustration_provider: str = "default",
    illustration_model: str = "",
    illustration_size: str = "landscape_16_9",
    remove_watermark: bool = True,
    illustration_prompt: str = "",
    supplement: str = "",
    revision_instruction: str = "",
    use_existing_content: bool = False,
    apply_revision_history: bool = True,
    target_sub_node_ids: str = "",
    attach_only: bool = False,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """流式生成章节正文（GET SSE，兼容 EventSource）。"""
    supplement_arg = supplement if (supplement or "").strip() else None
    return await _stream_generate_chapter_impl(
        project_id=project_id,
        chapter_id=chapter_id,
        mode=mode,
        supplement=supplement_arg,
        revision_instruction=revision_instruction,
        use_existing_content=use_existing_content,
        apply_revision_history=apply_revision_history,
        target_sub_node_ids=_normalize_target_sub_node_ids(target_sub_node_ids),
        enable_illustration=enable_illustration,
        illustration_provider=illustration_provider,
        illustration_model=illustration_model,
        illustration_size=illustration_size,
        remove_watermark=remove_watermark,
        illustration_prompt=illustration_prompt,
        attach_only=attach_only,
        db=db,
        current_user=current_user,
    )


@router.post("/{project_id}/content/stream/{chapter_id}")
async def stream_generate_chapter_post(
    project_id: str,
    chapter_id: str,
    body: dict | None = Body(default=None),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """流式生成或按建议重写章节正文（POST SSE，支持大段补充素材与修改建议，无 URL 长度限制）。"""
    payload = body if isinstance(body, dict) else {}
    supplement_arg = (
        str(payload["supplement"])
        if ("supplement" in payload and payload["supplement"] is not None)
        else None
    )
    current_content_arg = (
        str(payload["current_content"])
        if ("current_content" in payload and payload["current_content"] is not None)
        else None
    )
    target_sub_ids_arg = _normalize_target_sub_node_ids(payload.get("target_sub_node_ids"))
    raw_apply_history = payload.get("apply_revision_history")
    apply_revision_history = True if raw_apply_history is None else bool(raw_apply_history)
    return await _stream_generate_chapter_impl(
        project_id=project_id,
        chapter_id=chapter_id,
        mode=str(payload.get("mode") or "A"),
        supplement=supplement_arg,
        revision_instruction=str(payload.get("revision_instruction") or ""),
        use_existing_content=bool(payload.get("use_existing_content", False)),
        apply_revision_history=apply_revision_history,
        current_content=current_content_arg,
        target_sub_node_ids=target_sub_ids_arg,
        enable_illustration=bool(payload.get("enable_illustration", False)),
        illustration_provider=str(payload.get("illustration_provider") or "default"),
        illustration_model=str(payload.get("illustration_model") or ""),
        illustration_size=str(payload.get("illustration_size") or "landscape_16_9"),
        remove_watermark=bool(payload.get("remove_watermark", True)),
        illustration_prompt=str(payload.get("illustration_prompt") or ""),
        attach_only=bool(payload.get("attach_only", False)),
        db=db,
        current_user=current_user,
    )


def _is_retryable_llm_error(exc: Exception) -> bool:
    """判断 LLM 流式/生成异常是否属于可退避重试的限流（429）或瞬时网络/超时错误。"""
    if isinstance(exc, (asyncio.TimeoutError, TimeoutError, ConnectionError)):
        return True
    try:
        import httpx

        if isinstance(
            exc,
            (
                httpx.TimeoutException,
                httpx.ConnectError,
                httpx.RemoteProtocolError,
                httpx.ReadError,
            ),
        ):
            return True
    except Exception:
        pass
    status_code = getattr(exc, "status_code", None)
    if status_code is None:
        resp = getattr(exc, "response", None)
        status_code = getattr(resp, "status_code", None)
    if status_code in (429, 502, 503, 504):
        return True
    msg = str(exc or "").lower()
    retry_tokens = (
        "429",
        "too many requests",
        "rate limit",
        "ratelimit",
        "timed out",
        "timeout",
        "temporarily unavailable",
        "service unavailable",
        "502",
        "503",
        "504",
    )
    return any(tok in msg for tok in retry_tokens)


async def _do_batch_chapters(
    task,
    project_id: str,
    target_ids: list[str],
    *,
    mode: str = "A",
    concurrency: int = 3,
    enable_illustration: bool = False,
    illustration_provider: str = "default",
    illustration_model: str = "",
    illustration_size: str = "landscape_16_9",
    remove_watermark: bool = True,
) -> dict:
    """后台受控并发异步批量生成章节正文：
    - Step A 毫秒级只读事务构造上下文并立即释放数据库连接；
    - Step B 无 DB 会话并发执行知识库检索与流式 LLM 生成（支持 429/瞬时超时指数退避重试及取消即刻中断）；
    - Step C write_lock 保护毫秒级原子写库，正文落库即对外可见，可选配图并发执行不阻塞其他章写库。
    """
    from services.database import async_session
    from services.generate.skills.content_gen_skill import (
        ILLUSTRATION_ALLOWED_TYPES,
        NO_KB_ERROR,
        TEMPLATE_DRIVEN_TYPES,
        ContentGenSkill,
        collect_generation_units,
        deduplicate_cert_placeholders_in_text,
        deduplicate_volume_chapters,
        extract_selfcheck_block,
        extract_tender_attachment_template,
        get_section_cert_constraints,
        is_valid_leaf_body,
        normalize_generated_placeholders,
        plan_cert_ownership,
        resolve_content_llm_params,
        strip_disallowed_illustrations,
        strip_duplicate_section_heading,
    )

    session_factory = async_session()
    total = len(target_ids)
    try:
        eff_concurrency = max(1, min(int(concurrency or 3), 5))
    except (TypeError, ValueError):
        eff_concurrency = 3

    norm_mode = (mode or "A").strip().upper() or "A"
    semaphore = asyncio.Semaphore(eff_concurrency)
    write_lock = asyncio.Lock()
    state_lock = asyncio.Lock()

    active_map: dict[str, dict[str, object]] = {}
    completed_chapter_ids: list[str] = []
    completed_illustration_chapter_ids: list[str] = []
    completed_count = 0
    failed: list[dict[str, str]] = []
    warnings: list[str] = []
    project_missing = False
    batch_outline_tree: dict | list | None = None
    batch_is_dark_bid = False

    # 预读项目大纲以规划同分册证照主挂载（确保并发生成多章时各章即时知晓本册主挂载归属）
    batch_cert_plan: dict[str, Any] | None = None
    try:
        async with session_factory() as init_db:
            init_proj = (
                await init_db.execute(select(Project).where(Project.id == project_id))
            ).scalar_one_or_none()
            if init_proj is not None:
                _, batch_is_dark_bid = await _resolve_generation_company_context(init_db, init_proj)
                init_outline = (
                    await init_db.execute(select(Outline).where(Outline.project_id == project_id))
                ).scalar_one_or_none()
                if init_outline and init_outline.tree:
                    batch_outline_tree = init_outline.tree
                    if not batch_is_dark_bid:
                        batch_cert_plan = plan_cert_ownership(batch_outline_tree)
    except Exception:
        batch_cert_plan = None

    task.meta["concurrency"] = eff_concurrency
    task.meta["active_chapter_ids"] = []
    task.meta["active_chapters"] = []
    task.meta["completed_chapter_ids"] = []
    task.meta["completed_illustration_chapter_ids"] = []

    def _sync_progress_locked(last_completed_title: str = "") -> None:
        """在持有 state_lock 时原子同步 task.progress / task.meta / task.progress_message（含子节进度）。"""
        active_items = [
            {
                "chapter_id": k,
                "title": str(v.get("title") or ""),
                "chars": int(v.get("chars") or 0),
                "phase": str(v.get("phase") or "content"),
                "sub_index": int(v.get("sub_index") or 0),
                "sub_total": int(v.get("sub_total") or 0),
                "sub_title": str(v.get("sub_title") or ""),
            }
            for k, v in active_map.items()
        ]
        active_ids = [item["chapter_id"] for item in active_items]
        task.meta["active_chapter_ids"] = active_ids
        task.meta["active_chapters"] = active_items
        task.meta["completed_count"] = completed_count
        task.meta["completed_chapter_ids"] = list(completed_chapter_ids)
        task.meta["completed_illustration_chapter_ids"] = list(completed_illustration_chapter_ids)
        if active_items:
            task.meta["current_chapter_id"] = active_items[0]["chapter_id"]
            task.meta["current_chapter_title"] = active_items[0]["title"]
            if active_items[0]["sub_total"] > 1:
                task.meta["sub_section_index"] = active_items[0]["sub_index"]
                task.meta["sub_section_total"] = active_items[0]["sub_total"]
                task.meta["sub_section_title"] = active_items[0]["sub_title"]
        else:
            task.meta["current_chapter_id"] = None
            task.meta["current_chapter_title"] = ""

        in_flight_fraction = 0.0
        for info in active_map.values():
            phase = str(info.get("phase") or "content")
            if phase == "illustration":
                in_flight_fraction += 0.90
            else:
                sub_tot = int(info.get("sub_total") or 0)
                sub_idx = int(info.get("sub_index") or 0)
                if sub_tot > 1 and sub_idx > 0:
                    in_flight_fraction += min(0.88, (sub_idx - 0.3) / max(sub_tot, 1))
                else:
                    chars_val = int(info.get("chars") or 0)
                    target_words_val = int(info.get("target_words") or 600)
                    in_flight_fraction += min(0.85, chars_val / max(target_words_val, 600))

        task.progress = min(
            0.99,
            round((completed_count + in_flight_fraction) / max(total, 1), 4),
        )

        if active_items:
            first_item = active_items[0]
            first_title = first_item["title"]
            sub_idx = int(first_item.get("sub_index") or 0)
            sub_tot = int(first_item.get("sub_total") or 0)
            sub_suffix = f" 子节 {sub_idx}/{sub_tot}" if (sub_tot > 1 and sub_idx > 0) else ""
            illustrating_cnt = sum(1 for item in active_items if item["phase"] == "illustration")
            if illustrating_cnt == len(active_items):
                task.progress_message = (
                    f"正在生成章节配图（已完成 {completed_count}/{total} 章）"
                )
            elif len(active_items) == 1 and first_title:
                task.progress_message = (
                    f"正在编写《{first_title}》{sub_suffix}（已完成 {completed_count}/{total} 章）"
                )
            elif first_title:
                task.progress_message = (
                    f"正在编写《{first_title}》{sub_suffix}等章节（已完成 {completed_count}/{total} 章）"
                )
            else:
                task.progress_message = f"正在编写章节正文（已完成 {completed_count}/{total} 章）"
        elif last_completed_title:
            task.progress_message = f"已完成 {completed_count}/{total} 章（刚完成：《{last_completed_title}》）"
        else:
            task.progress_message = f"已完成 {completed_count}/{total} 章"

    async def _sleep_cancellable(delay: float) -> None:
        if task.cancel_event.is_set():
            raise asyncio.CancelledError("任务已取消")
        try:
            await asyncio.wait_for(task.cancel_event.wait(), timeout=delay)
            raise asyncio.CancelledError("任务已取消")
        except asyncio.TimeoutError:
            if task.cancel_event.is_set():
                raise asyncio.CancelledError("任务已取消")

    from core.llm_gateway.gateway import is_fatal_llm_error

    fatal_abort_error: str | None = None

    async def _process_chapter(cid: str) -> None:
        nonlocal completed_count, project_missing, fatal_abort_error

        if task.cancel_event.is_set():
            raise asyncio.CancelledError("任务已取消")
        if fatal_abort_error is not None:
            return

        async with semaphore:
            if task.cancel_event.is_set():
                raise asyncio.CancelledError("任务已取消")
            if fatal_abort_error is not None:
                return

            # 跳过当前正在单章流式生成中的章节，杜绝同章双任务并发写库冲突
            if _running_chapter_stream_job(project_id, cid) is not None:
                logger.info(f"[批量生成] 跳过正在单章流式生成中的章节 chapter_id={cid}")
                return

            ch_title = ""
            entered_active = False
            try:
                # ── Step A：毫秒级只读事务，读取上下文与网关后立即释放 DB 连接 ──
                async with session_factory() as read_db:
                    project = (
                        await read_db.execute(select(Project).where(Project.id == project_id))
                    ).scalar_one_or_none()
                    if not project:
                        async with state_lock:
                            project_missing = True
                        return

                    chapter = (
                        await read_db.execute(
                            select(Chapter).where(Chapter.id == cid, Chapter.project_id == project_id)
                        )
                    ).scalar_one_or_none()
                    if not chapter:
                        async with state_lock:
                            failed.append({"chapter_id": cid, "title": cid, "error": "章节不存在"})
                            _sync_progress_locked()
                        return

                    ch_title = str(chapter.title or "")
                    effective_supplement = _get_chapter_supplement(project, chapter.id)
                    prior_instructions = [
                        r["instruction"] for r in _get_chapter_revisions(project, chapter.id)
                    ]
                    outline = (
                        await read_db.execute(select(Outline).where(Outline.project_id == project.id))
                    ).scalar_one_or_none()
                    chapter_outline_text = _extract_chapter_outline(outline, chapter.title)
                    batch_user_instruction = "\n".join(
                        p for p in ((effective_supplement or "").strip(), *(r.strip() for r in prior_instructions[-3:] if r and r.strip())) if p
                    )
                    ctx_bundle = await _build_chapter_tender_context_bundle(
                        read_db,
                        project,
                        chapter.title,
                        chapter_outline_text,
                        chapter_id=chapter.id,
                        outline=outline,
                        budget=10000,
                        user_instruction=batch_user_instruction,
                    )
                    company_context, is_dark_bid = await _resolve_generation_company_context(read_db, project)
                    gateway = await get_agent_llm("content", read_db, fallback_gateway=get_llm_gateway())
                    ch_outline_tree = outline.tree if outline and outline.tree else batch_outline_tree
                # read_db 上下文已退出，连接已归还

                if task.cancel_event.is_set():
                    raise asyncio.CancelledError("任务已取消")

                target_words = int(ctx_bundle.get("target_words") or 2000)
                outline_node = ctx_bundle.get("outline_node")
                tender_raw_text = ctx_bundle.get("tender_raw_text", "")
                ch_outline_manifest = ctx_bundle.get("outline_manifest", "")
                ch_project_info = ctx_bundle.get("project_info")
                ch_type = str(ctx_bundle.get("chapter_type") or "tech")
                leaf_units = collect_generation_units(outline_node)
                use_leaf_mode = len(leaf_units) >= 2
                chapter_allows_illust = (
                    any(u["chapter_type"] in ILLUSTRATION_ALLOWED_TYPES for u in leaf_units)
                    if use_leaf_mode
                    else (ch_type in ILLUSTRATION_ALLOWED_TYPES)
                )
                effective_cert_plan = batch_cert_plan
                if effective_cert_plan is None and not is_dark_bid:
                    effective_cert_plan = plan_cert_ownership(
                        ch_outline_tree
                        if ch_outline_tree is not None
                        else ({"chapters": [outline_node]} if isinstance(outline_node, dict) else None)
                    )

                async with state_lock:
                    active_map[cid] = {
                        "title": ch_title,
                        "chars": 0,
                        "phase": "content",
                        "target_words": target_words,
                        "sub_index": 0,
                        "sub_total": len(leaf_units) if use_leaf_mode else 0,
                        "sub_title": "",
                    }
                    entered_active = True
                    _sync_progress_locked()

                # ── Step B：纯异步无 DB 并发阶段（知识库检索 + 按叶子逐节或单节 LLM 生成 + 重试补齐） ──
                kb_context = ""
                if norm_mode in ("A", "B"):
                    from services.generate.skills.knowledge_assist_skill import (
                        format_kb_context,
                        search_all_knowledge,
                    )

                    query = f"{ch_title} {chapter_outline_text[:500]}".strip()
                    kb_context = format_kb_context(await search_all_knowledge(query, top_k=5))

                if task.cancel_event.is_set():
                    raise asyncio.CancelledError("任务已取消")

                if norm_mode == "B" and not kb_context:
                    async with state_lock:
                        failed.append({"chapter_id": cid, "title": ch_title, "error": NO_KB_ERROR})
                    return

                clean_content = ""
                retry_delays = (2.0, 4.0)

                if use_leaf_mode:
                    total_units = len(leaf_units)
                    all_unit_titles = [str(u["title"]) for u in leaf_units]
                    per_sec = max(600, target_words // max(total_units, 1))
                    if hasattr(gateway, "stream_chat"):
                        leaf_bodies: list[str | None] = [None] * total_units
                        leaf_meta: list[dict[str, Any]] = [{} for _ in range(total_units)]
                        written_summaries: list[str] = []
                        total_chars_acc = 0

                        async def _run_batch_leaf(u_idx: int, *, retry_hint: str = "") -> tuple[str, dict[str, Any]]:
                            nonlocal total_chars_acc
                            unit = leaf_units[u_idx]
                            sub_title = str(unit["title"])
                            leaf_type = str(unit["chapter_type"])
                            prepared = ContentGenSkill.prepare_leaf_context(
                                mode=norm_mode,
                                chapter_title=ch_title,
                                unit=unit,
                                all_unit_titles=all_unit_titles,
                                tender_context=ctx_bundle["text"],
                                tender_raw_text=tender_raw_text,
                                kb_context=kb_context,
                                score_items=ctx_bundle["score_items"],
                                star_items=ctx_bundle["star_items"],
                                user_supplement=effective_supplement,
                                written_summaries=written_summaries,
                                revision_history=prior_instructions,
                                per_section_words=per_sec,
                                company_context=company_context,
                                is_dark_bid=is_dark_bid,
                                cert_plan=effective_cert_plan,
                                json_output=False,
                                include_selfcheck=False,
                                retry_hint=retry_hint,
                                outline_tree=ch_outline_tree,
                                outline_manifest=ch_outline_manifest,
                                project_info=ch_project_info,
                                scoped_context=ctx_bundle.get("scoped_context"),
                            )
                            leaf_temp, leaf_max_tokens = resolve_content_llm_params(
                                gateway, norm_mode, prepared["leaf_words"]
                            )
                            for net_try in range(len(retry_delays) + 1):
                                if task.cancel_event.is_set():
                                    raise asyncio.CancelledError("任务已取消")
                                try:
                                    s_kwargs: dict[str, object] = {
                                        "messages": prepared["messages"],
                                        "max_tokens": leaf_max_tokens,
                                    }
                                    if leaf_temp is not None:
                                        s_kwargs["temperature"] = leaf_temp
                                    collected_leaf: list[str] = []
                                    leaf_chars = 0
                                    last_rep = 0
                                    async for chunk in gateway.stream_chat(**s_kwargs):
                                        if task.cancel_event.is_set():
                                            raise asyncio.CancelledError("任务已取消")
                                        tc = str(chunk or "")
                                        if not tc:
                                            continue
                                        collected_leaf.append(tc)
                                        leaf_chars += len(tc)
                                        if leaf_chars - last_rep >= 80 or last_rep == 0:
                                            last_rep = leaf_chars
                                            async with state_lock:
                                                if cid in active_map:
                                                    active_map[cid]["chars"] = total_chars_acc + leaf_chars
                                                    _sync_progress_locked()
                                    raw_leaf = "".join(collected_leaf)
                                    cleaned_leaf, _ = extract_selfcheck_block(raw_leaf)
                                    cleaned_leaf = strip_duplicate_section_heading(
                                        cleaned_leaf,
                                        sub_title,
                                        unit["formatted_heading"],
                                        chapter_title=ch_title,
                                    )
                                    cleaned_leaf = strip_disallowed_illustrations(cleaned_leaf, leaf_type)
                                    cleaned_leaf = normalize_generated_placeholders(
                                        cleaned_leaf, is_dark_bid=is_dark_bid
                                    )
                                    if is_valid_leaf_body(cleaned_leaf, leaf_type):
                                        total_chars_acc += len(cleaned_leaf)
                                    return cleaned_leaf, prepared
                                except asyncio.CancelledError:
                                    raise
                                except Exception as net_exc:
                                    if is_fatal_llm_error(net_exc):
                                        async with state_lock:
                                            if fatal_abort_error is None:
                                                fatal_abort_error = str(net_exc)
                                        raise
                                    if net_try < len(retry_delays) and _is_retryable_llm_error(net_exc):
                                        await _sleep_cancellable(retry_delays[net_try])
                                        continue
                                    raise
                            return "", prepared

                        # 逐节生成主轮
                        for u_idx, unit in enumerate(leaf_units):
                            sub_title = str(unit["title"])
                            leaf_type = str(unit["chapter_type"])
                            async with state_lock:
                                if cid in active_map:
                                    active_map[cid]["sub_index"] = u_idx + 1
                                    active_map[cid]["sub_total"] = total_units
                                    active_map[cid]["sub_title"] = sub_title
                                    active_map[cid]["phase"] = "content"
                                    _sync_progress_locked()
                            try:
                                body_u, prep_u = await _run_batch_leaf(u_idx)
                                leaf_meta[u_idx] = prep_u
                                if is_valid_leaf_body(body_u, leaf_type):
                                    leaf_bodies[u_idx] = body_u
                                    written_summaries.append(
                                        f"- {sub_title}: {re.sub(r'\\s+', ' ', body_u)[:140]}"
                                    )
                            except asyncio.CancelledError:
                                raise
                            except Exception as leaf_exc:
                                if is_fatal_llm_error(leaf_exc):
                                    raise
                                logger.warning(
                                    f"[批量逐节] 《{ch_title}》子节 {u_idx + 1}/{total_units}「{sub_title}」首次失败待补齐: {leaf_exc}"
                                )

                        # 完整性对账：缺漏小节自动单独补齐重试（最多 2 次）
                        for u_idx, unit in enumerate(leaf_units):
                            sub_title = str(unit["title"])
                            leaf_type = str(unit["chapter_type"])
                            if is_valid_leaf_body(leaf_bodies[u_idx], leaf_type):
                                continue
                            for retry_no in range(1, 3):
                                async with state_lock:
                                    if cid in active_map:
                                        active_map[cid]["sub_index"] = u_idx + 1
                                        active_map[cid]["sub_total"] = total_units
                                        active_map[cid]["sub_title"] = f"{sub_title}（补齐重试{retry_no}）"
                                        _sync_progress_locked()
                                try:
                                    hint = (
                                        f"【缺漏小节自动补齐重试（第{retry_no}次）】请完整输出「{sub_title}」实质正文/表格，严禁留空。"
                                    )
                                    body_u, prep_u = await _run_batch_leaf(u_idx, retry_hint=hint)
                                    leaf_meta[u_idx] = prep_u
                                    if is_valid_leaf_body(body_u, leaf_type):
                                        leaf_bodies[u_idx] = body_u
                                        written_summaries.append(
                                            f"- {sub_title}: {re.sub(r'\\s+', ' ', body_u)[:140]}"
                                        )
                                        break
                                except asyncio.CancelledError:
                                    raise
                                except Exception as retry_exc:
                                    if is_fatal_llm_error(retry_exc):
                                        raise
                                    logger.warning(
                                        f"[批量完整性补齐] 《{ch_title}》子节「{sub_title}」第{retry_no}次重试异常: {retry_exc}"
                                    )

                        # 严格按大纲顺序拼装 + 确定性证照/插图后处理
                        local_seen_certs: set[tuple[str, str]] = set()
                        local_cert_owners: dict[tuple[str, str], str] = {}
                        assembled_parts: list[str] = []
                        emitted_ancestor_ids_batch: set[str] = set()
                        for u_idx, unit in enumerate(leaf_units):
                            sub_title = str(unit["title"])
                            leaf_type = str(unit["chapter_type"])
                            body_u = leaf_bodies[u_idx]
                            if not is_valid_leaf_body(body_u, leaf_type):
                                continue
                            assert body_u is not None
                            if not is_dark_bid:
                                body_u, _ = deduplicate_cert_placeholders_in_text(
                                    body_u,
                                    seen_keys=local_seen_certs,
                                    forbidden_slot_to_owner=(leaf_meta[u_idx] or {}).get("forbidden_certs") or {},
                                    current_section_title=sub_title,
                                    seen_owner_map=local_cert_owners,
                                )
                            body_u = strip_disallowed_illustrations(body_u, leaf_type)
                            unit_blocks: list[str] = []
                            for a_id, a_heading in zip(
                                unit.get("ancestor_ids") or [],
                                unit.get("ancestor_headings") or [],
                            ):
                                if a_id not in emitted_ancestor_ids_batch:
                                    emitted_ancestor_ids_batch.add(a_id)
                                    unit_blocks.append(str(a_heading))
                            leaf_heading_u = str(
                                unit.get("markdown_heading")
                                or f"{'#' * max(2, min(int(unit.get('depth') or 2), 6))} {unit['formatted_heading']}"
                            )
                            unit_blocks.append(f"{leaf_heading_u}\n{body_u}")
                            assembled_parts.append("\n\n".join(unit_blocks))
                        clean_content = "\n\n".join(assembled_parts)
                        async with state_lock:
                            if cid in active_map:
                                active_map[cid]["chars"] = len(clean_content.strip())
                                _sync_progress_locked()
                    else:
                        async def _on_sec_prog(k: int, n_tot: int, stitle: str, _st: str) -> None:
                            async with state_lock:
                                if cid in active_map:
                                    active_map[cid]["sub_index"] = k
                                    active_map[cid]["sub_total"] = n_tot
                                    active_map[cid]["sub_title"] = stitle
                                    _sync_progress_locked()

                        skill = ContentGenSkill()
                        skill_res = await skill.safe_execute(
                            SkillContext(
                                project_id=project_id,
                                db=None,
                                llm=gateway,
                                parameters={
                                    "mode": norm_mode,
                                    "chapter_title": ch_title,
                                    "chapter_outline": chapter_outline_text,
                                    "tender_context": ctx_bundle["text"],
                                    "tender_raw_text": tender_raw_text,
                                    "outline_tree": ch_outline_tree,
                                    "outline_manifest": ch_outline_manifest,
                                    "project_info": ch_project_info,
                                    "scoped_context": ctx_bundle.get("scoped_context"),
                                    "cert_plan": effective_cert_plan,
                                    "kb_context": kb_context,
                                    "score_items": ctx_bundle["score_items"],
                                    "star_items": ctx_bundle["star_items"],
                                    "chapter_type": ch_type,
                                    "word_count": target_words,
                                    "user_supplement": effective_supplement,
                                    "revision_history": prior_instructions,
                                    "company_context": company_context,
                                    "is_dark_bid": is_dark_bid,
                                    "section_progress_callback": _on_sec_prog,
                                    "cancel_event": task.cancel_event,
                                },
                            )
                        )
                        if not skill_res.success or not skill_res.data:
                            err_text = skill_res.error or "章节生成失败"
                            if is_fatal_llm_error(err_text):
                                async with state_lock:
                                    if fatal_abort_error is None:
                                        fatal_abort_error = err_text
                            async with state_lock:
                                failed.append({"chapter_id": cid, "title": ch_title, "error": err_text})
                            return
                        clean_content = str(skill_res.data.get("content") or "")
                        async with state_lock:
                            if cid in active_map:
                                active_map[cid]["chars"] = len(clean_content.strip())
                                _sync_progress_locked()
                else:
                    single_tpl_snippet = ""
                    if ch_type in TEMPLATE_DRIVEN_TYPES or (
                        isinstance(outline_node, dict) and outline_node.get("format_locked")
                    ):
                        single_tpl_snippet = extract_tender_attachment_template(
                            tender_raw_text or ctx_bundle["text"],
                            ch_title,
                            max_chars=3500,
                        )
                    single_allowed_certs: list[str] = []
                    single_forbidden_certs: dict[str, str] = {}
                    if not is_dark_bid and effective_cert_plan:
                        single_allowed_certs, single_forbidden_certs, _ = get_section_cert_constraints(
                            effective_cert_plan, ch_title
                        )

                    messages = ContentGenSkill.build_messages(
                        norm_mode,
                        ch_title,
                        chapter_outline_text,
                        ctx_bundle["text"],
                        kb_context,
                        word_count=target_words,
                        user_supplement=effective_supplement,
                        revision_instruction="",
                        existing_content="",
                        revision_history=prior_instructions,
                        chapter_type=ch_type,
                        score_items=ctx_bundle["score_items"],
                        star_items=ctx_bundle["star_items"],
                        include_selfcheck=True,
                        company_context=company_context,
                        is_dark_bid=is_dark_bid,
                        tender_template_snippet=single_tpl_snippet,
                        allowed_cert_slots=single_allowed_certs,
                        forbidden_cert_slots=single_forbidden_certs,
                        allow_illustration_placeholder=(ch_type in ILLUSTRATION_ALLOWED_TYPES),
                        outline_manifest=ch_outline_manifest,
                        project_info=ch_project_info,
                        scoped_context=ctx_bundle.get("scoped_context"),
                    )
                    stream_temp, stream_max_tokens = resolve_content_llm_params(
                        gateway, norm_mode, target_words
                    )

                    for attempt in range(len(retry_delays) + 1):
                        if task.cancel_event.is_set():
                            raise asyncio.CancelledError("任务已取消")
                        try:
                            if hasattr(gateway, "stream_chat"):
                                stream_kwargs: dict[str, object] = {
                                    "messages": messages,
                                    "max_tokens": stream_max_tokens,
                                }
                                if stream_temp is not None:
                                    stream_kwargs["temperature"] = stream_temp
                                collected: list[str] = []
                                char_count = 0
                                last_reported_chars = 0
                                async for chunk in gateway.stream_chat(**stream_kwargs):
                                    if task.cancel_event.is_set():
                                        raise asyncio.CancelledError("任务已取消")
                                    text_chunk = str(chunk or "")
                                    if not text_chunk:
                                        continue
                                    collected.append(text_chunk)
                                    char_count += len(text_chunk)
                                    if char_count - last_reported_chars >= 80 or last_reported_chars == 0:
                                        last_reported_chars = char_count
                                        async with state_lock:
                                            if cid in active_map:
                                                active_map[cid]["chars"] = char_count
                                                active_map[cid]["phase"] = "content"
                                                _sync_progress_locked()
                                async with state_lock:
                                    if cid in active_map:
                                        active_map[cid]["chars"] = char_count
                                        _sync_progress_locked()
                                raw_full = "".join(collected)
                                clean_content, _ = extract_selfcheck_block(raw_full)
                                clean_content = strip_disallowed_illustrations(clean_content, ch_type)
                                clean_content = normalize_generated_placeholders(
                                    clean_content, is_dark_bid=is_dark_bid
                                )
                                if not is_dark_bid and single_forbidden_certs:
                                    clean_content, _ = deduplicate_cert_placeholders_in_text(
                                        clean_content,
                                        forbidden_slot_to_owner=single_forbidden_certs,
                                        current_section_title=ch_title,
                                    )
                            else:
                                skill = ContentGenSkill()
                                skill_res = await skill.safe_execute(
                                    SkillContext(
                                        project_id=project_id,
                                        db=None,
                                        llm=gateway,
                                        parameters={
                                            "mode": norm_mode,
                                            "chapter_title": ch_title,
                                            "chapter_outline": chapter_outline_text,
                                            "tender_context": ctx_bundle["text"],
                                            "tender_raw_text": tender_raw_text,
                                            "outline_tree": ch_outline_tree,
                                            "outline_manifest": ch_outline_manifest,
                                            "project_info": ch_project_info,
                                            "cert_plan": effective_cert_plan,
                                            "kb_context": kb_context,
                                            "score_items": ctx_bundle["score_items"],
                                            "star_items": ctx_bundle["star_items"],
                                            "chapter_type": ch_type,
                                            "word_count": target_words,
                                            "user_supplement": effective_supplement,
                                            "revision_history": prior_instructions,
                                            "company_context": company_context,
                                            "is_dark_bid": is_dark_bid,
                                        },
                                    )
                                )
                                if not skill_res.success or not skill_res.data:
                                    err_text = skill_res.error or "章节生成失败"
                                    if is_fatal_llm_error(err_text):
                                        async with state_lock:
                                            if fatal_abort_error is None:
                                                fatal_abort_error = err_text
                                            failed.append({
                                                "chapter_id": cid,
                                                "title": ch_title,
                                                "error": err_text,
                                            })
                                        return
                                    if attempt < len(retry_delays) and _is_retryable_llm_error(RuntimeError(err_text)):
                                        raise RuntimeError(err_text)
                                    async with state_lock:
                                        failed.append({
                                            "chapter_id": cid,
                                            "title": ch_title,
                                            "error": err_text,
                                        })
                                    return
                                clean_content = str(skill_res.data.get("content") or "")
                                async with state_lock:
                                    if cid in active_map:
                                        active_map[cid]["chars"] = len(clean_content.strip())
                                        _sync_progress_locked()
                            break
                        except asyncio.CancelledError:
                            raise
                        except Exception as llm_exc:
                            if is_fatal_llm_error(llm_exc):
                                async with state_lock:
                                    if fatal_abort_error is None:
                                        fatal_abort_error = str(llm_exc)
                                raise
                            if attempt < len(retry_delays) and _is_retryable_llm_error(llm_exc):
                                delay = retry_delays[attempt]
                                logger.warning(
                                    f"[批量并发生成] 《{ch_title}》触发限流/瞬时超时（第 {attempt + 1} 次重试，{delay}s 后重试）: {llm_exc}"
                                )
                                async with state_lock:
                                    if cid in active_map:
                                        active_map[cid]["chars"] = 0
                                        _sync_progress_locked()
                                await _sleep_cancellable(delay)
                                continue
                            raise

                if task.cancel_event.is_set():
                    raise asyncio.CancelledError("任务已取消")

                if not clean_content.strip():
                    async with state_lock:
                        failed.append({"chapter_id": cid, "title": ch_title, "error": "生成正文为空"})
                    return

                # ── Step C：毫秒级原子写事务（write_lock 串行化落库，绝不跨 LLM 持锁） ──
                async with write_lock:
                    if task.cancel_event.is_set():
                        raise asyncio.CancelledError("任务已取消")
                    async with session_factory() as write_db:
                        await _persist_chapter_content(
                            write_db,
                            project_id,
                            cid,
                            clean_content,
                            mode=norm_mode,
                            status="generated",
                            source="ai_generate",
                            note="批量生成前备份",
                        )
                        await write_db.commit()

                # 正文一落库立即追加 completed_chapter_ids，前端不等配图就能立刻刷绿可读
                need_illustration = (
                    enable_illustration
                    and chapter_allows_illust
                    and not _chapter_illustration_path(project_id, cid).exists()
                )
                async with state_lock:
                    if cid not in completed_chapter_ids:
                        completed_chapter_ids.append(cid)
                    task.meta["completed_chapter_ids"] = list(completed_chapter_ids)
                    task.meta["last_completed_chapter_id"] = cid
                    if need_illustration and cid in active_map:
                        active_map[cid]["phase"] = "illustration"
                        active_map[cid]["chars"] = len(clean_content.strip())
                        _sync_progress_locked()

                # 可选自动配图：释放 write_lock 后并发执行，不阻塞其他章节写库
                if need_illustration:
                    if task.cancel_event.is_set():
                        raise asyncio.CancelledError("任务已取消")
                    try:
                        from services.generate.skills.ai_image_skill import AiImageSkill

                        normalized_provider = (
                            ""
                            if (illustration_provider or "").strip().lower() in ("", "default")
                            else illustration_provider.strip()
                        )
                        fig_title = _extract_figure_placeholder_title(clean_content)
                        img_params: dict[str, object] = {
                            "prompt": (
                                f"Professional technical diagram for bidding document: {fig_title} ({ch_title})"
                                if fig_title
                                else f"Professional technical diagram for bidding section: {ch_title}"
                            ),
                            "provider_id": normalized_provider,
                            "provider": normalized_provider,
                            "image_size": illustration_size,
                            "remove_watermark": remove_watermark,
                            "chapter_title": ch_title,
                            "cancel_event": task.cancel_event,
                        }
                        if (illustration_model or "").strip():
                            img_params["model"] = illustration_model.strip()
                        img_ctx = SkillContext(
                            project_id=project_id,
                            db=None,
                            llm=gateway,
                            parameters=img_params,
                        )
                        img_res = await asyncio.wait_for(
                            AiImageSkill().safe_execute(img_ctx), timeout=115.0
                        )
                        if img_res.success and isinstance(img_res.data, dict):
                            saved_p = await _save_illustration_data(project_id, cid, img_res.data)
                            if saved_p is None:
                                warn_msg = f"《{ch_title}》AI 配图失败：图片下载或落盘失败"
                                async with state_lock:
                                    warnings.append(warn_msg)
                                logger.warning(f"[批量生成] {warn_msg}")
                            else:
                                async with state_lock:
                                    if cid not in completed_illustration_chapter_ids:
                                        completed_illustration_chapter_ids.append(cid)
                                    task.meta["completed_illustration_chapter_ids"] = list(
                                        completed_illustration_chapter_ids
                                    )
                        else:
                            err_detail = str(img_res.error or "AI 配图生成失败").strip()
                            warn_msg = f"《{ch_title}》AI 配图失败：{err_detail}"
                            async with state_lock:
                                warnings.append(warn_msg)
                            logger.warning(f"[批量生成] {warn_msg}")
                    except asyncio.CancelledError:
                        raise
                    except asyncio.TimeoutError:
                        warn_msg = f"《{ch_title}》AI 配图超时（超过 115 秒）"
                        async with state_lock:
                            warnings.append(warn_msg)
                        logger.warning(f"[批量生成] {warn_msg}")
                    except Exception as img_err:
                        warn_msg = f"《{ch_title}》AI 配图失败：{str(img_err).strip() or '未知异常'}"
                        async with state_lock:
                            warnings.append(warn_msg)
                        logger.warning(f"[批量生成] {warn_msg}")

                async with state_lock:
                    active_map.pop(cid, None)
                    entered_active = False
                    completed_count += 1
                    task.meta["completed_count"] = completed_count
                    task.meta["last_completed_chapter_id"] = cid
                    _sync_progress_locked(last_completed_title=ch_title)
            except asyncio.CancelledError:
                raise
            except Exception as ch_err:
                logger.error(f"[批量生成] 章节生成异常({ch_title or cid}): {ch_err}")
                async with state_lock:
                    failed.append({"chapter_id": cid, "title": ch_title or cid, "error": str(ch_err)})
            finally:
                if entered_active:
                    async with state_lock:
                        active_map.pop(cid, None)
                        _sync_progress_locked()

    worker_tasks = [asyncio.create_task(_process_chapter(cid)) for cid in target_ids]

    async def _watch_cancel() -> None:
        await task.cancel_event.wait()
        for wt in worker_tasks:
            if not wt.done():
                wt.cancel()

    cancel_watcher = asyncio.create_task(_watch_cancel())
    try:
        await asyncio.gather(*worker_tasks)
    except asyncio.CancelledError:
        for wt in worker_tasks:
            if not wt.done():
                wt.cancel()
        await asyncio.gather(*worker_tasks, return_exceptions=True)
        async with state_lock:
            active_map.clear()
            task.meta["active_chapter_ids"] = []
            task.meta["active_chapters"] = []
            task.meta["current_chapter_id"] = None
            task.meta["current_chapter_title"] = ""
        raise
    finally:
        if not cancel_watcher.done():
            cancel_watcher.cancel()
            await asyncio.gather(cancel_watcher, return_exceptions=True)
        unfinished = [wt for wt in worker_tasks if not wt.done()]
        if unfinished:
            for wt in unfinished:
                wt.cancel()
            await asyncio.gather(*unfinished, return_exceptions=True)

    if project_missing:
        return {
            "success": False,
            "error": "项目不存在",
            "total": total,
            "completed": completed_count,
            "failed": failed,
        }

    # 批量并发生成结束后，在同分册作用域内做一次确定性跨章证照去重对账（独立分册互不干扰）
    if not batch_is_dark_bid and len(completed_chapter_ids) >= 2 and not fatal_abort_error:
        try:
            async with session_factory() as dedup_db:
                all_chs = (
                    await dedup_db.execute(
                        select(Chapter)
                        .where(Chapter.project_id == project_id)
                        .order_by(Chapter.sort_order)
                    )
                ).scalars().all()
                ch_dicts = [
                    {
                        "id": str(c.id),
                        "title": str(c.title or ""),
                        "content": str(c.content or ""),
                    }
                    for c in all_chs
                    if c.content and c.content.strip()
                ]
                if len(ch_dicts) >= 2:
                    deduped = deduplicate_volume_chapters(ch_dicts, batch_outline_tree)
                    changed_any = False
                    ch_by_id = {str(c.id): c for c in all_chs}
                    for orig, upd in zip(ch_dicts, deduped):
                        if upd["content"] != orig["content"]:
                            ch_obj = ch_by_id.get(orig["id"])
                            if ch_obj is not None:
                                ch_obj.content = upd["content"]
                                ch_obj.word_count = len(upd["content"].strip())
                                changed_any = True
                    if changed_any:
                        await dedup_db.commit()
        except Exception as dedup_err:
            logger.warning(f"[批量生成] 跨章证照去重对账异常（已跳过）: {dedup_err}")

    task.meta["active_chapter_ids"] = []
    task.meta["active_chapters"] = []
    task.meta["current_chapter_id"] = None
    task.meta["current_chapter_title"] = ""
    task.meta["completed_count"] = completed_count
    task.meta["completed_chapter_ids"] = list(completed_chapter_ids)
    task.meta["completed_illustration_chapter_ids"] = list(completed_illustration_chapter_ids)
    task.progress = 1.0
    if fatal_abort_error:
        task.progress_message = f"批量生成已中止：{fatal_abort_error}"
    else:
        task.progress_message = (
            f"批量生成完成（成功 {completed_count}/{total} 章）"
            if not failed
            else f"批量生成结束（成功 {completed_count}/{total} 章，失败 {len(failed)} 章）"
        )
    return {
        "success": len(failed) == 0 and fatal_abort_error is None,
        "total": total,
        "completed": completed_count,
        "failed": failed,
        "warnings": warnings,
        "concurrency": eff_concurrency,
        "error": (
            fatal_abort_error
            if fatal_abort_error
            else (
                f"以下 {len(failed)} 章生成失败：{'、'.join(f['title'] for f in failed)}"
                if failed
                else None
            )
        ),
    }


@router.post("/{project_id}/chapters/batch")
async def batch_generate_chapters(
    project_id: str,
    body: dict | None = Body(default=None),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """真正的后台受控并发异步批量章节生成端点：立即返回 task_id，逐章落库，支持切页与中途查看已完成章节。"""
    await load_project_with_access(db, project_id, current_user)

    # 防重入：同项目已有活跃批量生成任务时幂等返回
    running = _running_batch_chapters_task(project_id)
    if running is not None:
        return {
            "task_id": running.task_id,
            "task_type": "batch_chapter_gen",
            "status": running.status.value,
            "already_running": True,
            "total_chapters": running.meta.get("total_chapters", 0),
            "concurrency": running.meta.get("concurrency", 3),
        }

    # 前置校验 content Agent 启用状态（若已停用立即返回 409）
    await get_agent_llm("content", db, fallback_gateway=get_llm_gateway())

    payload = body if isinstance(body, dict) else {}
    raw_chapter_ids = payload.get("chapter_ids")
    chapter_ids = (
        [str(x).strip() for x in raw_chapter_ids if str(x).strip()]
        if isinstance(raw_chapter_ids, list)
        else None
    )
    force = bool(payload.get("force", False))
    mode = str(payload.get("mode") or "A").strip().upper() or "A"
    raw_concurrency = payload.get("concurrency")
    try:
        parsed_concurrency = int(raw_concurrency) if raw_concurrency is not None else 3
    except (TypeError, ValueError):
        parsed_concurrency = 3
    concurrency = max(1, min(parsed_concurrency, 5))
    enable_illustration = bool(payload.get("enable_illustration", False))
    illustration_provider = str(payload.get("illustration_provider") or "default")
    illustration_model = str(payload.get("illustration_model") or "")
    illustration_size = str(payload.get("illustration_size") or "landscape_16_9")
    remove_watermark = bool(payload.get("remove_watermark", True))

    chapters = (
        await db.execute(
            select(Chapter)
            .where(Chapter.project_id == project_id)
            .order_by(Chapter.sort_order)
        )
    ).scalars().all()
    if not chapters:
        raise HTTPException(status_code=400, detail="当前项目暂无章节，请先生成或保存标书大纲")

    if chapter_ids:
        wanted = set(chapter_ids)
        targets = [ch for ch in chapters if ch.id in wanted]
    elif force:
        targets = list(chapters)
    else:
        targets = [
            ch
            for ch in chapters
            if (ch.status not in ("generated", "done")) or not (ch.content or "").strip()
        ]

    if not targets:
        raise HTTPException(
            status_code=400,
            detail="没有待生成的章节（所有章节已生成；如需全部重生成请传 force=true）",
        )

    # 排除正在单章流式生成中的章节，防止同章并发双跑写库冲突
    targets = [
        ch for ch in targets if _running_chapter_stream_job(project_id, ch.id) is None
    ]
    if not targets:
        raise HTTPException(
            status_code=409,
            detail="待生成章节当前正在单章流式生成中，请等待完成后再启动批量生成",
        )

    target_ids = [ch.id for ch in targets]
    first_ch = targets[0]

    tm = TaskManager.instance()
    task = await tm.submit(
        "batch_chapter_gen",
        _do_batch_chapters,
        str(project_id),
        target_ids,
        mode=mode,
        concurrency=concurrency,
        enable_illustration=enable_illustration,
        illustration_provider=illustration_provider,
        illustration_model=illustration_model,
        illustration_size=illustration_size,
        remove_watermark=remove_watermark,
        pass_task=True,
        timeout=3600,
        owner_id=str(current_user.id),
        project_id=str(project_id),
        meta={
            "total_chapters": len(target_ids),
            "completed_count": 0,
            "completed_chapter_ids": [],
            "completed_illustration_chapter_ids": [],
            "concurrency": concurrency,
            "active_chapter_ids": [],
            "active_chapters": [],
            "current_chapter_id": first_ch.id,
            "current_chapter_title": first_ch.title,
            "mode": mode,
            "force": force,
        },
    )
    _BATCH_CHAPTER_TASKS[str(project_id)] = task.task_id

    return {
        "task_id": task.task_id,
        "task_type": "batch_chapter_gen",
        "status": task.status.value,
        "already_running": False,
        "total_chapters": len(target_ids),
        "concurrency": concurrency,
    }


def _resolve_export_template(project: Project, template: str | None) -> str:
    """解析导出排版模板：显式非默认参数优先，缺省/default 时优先读 project.config['export_template']。"""
    t = (template or "").strip()
    if t and t.lower() != "default":
        return t
    if isinstance(project.config, dict):
        saved = str(project.config.get("export_template") or "").strip()
        if saved:
            return saved
    return "通用标准标书"


_EXPAND_MODE_LABELS: dict[str, str] = {
    "expand": "扩写充实",
    "polish": "专业润色",
    "condense": "精简去水",
    "quantify": "量化指标",
    "rewrite": "重写精修",
}


async def _do_expand_chapter(
    task,
    project_id: str,
    chapter_id: str,
    mode: str,
    original_text: str,
    instruction: str,
    target_words,
) -> dict:
    from services.database import async_session
    from services.generate.skills.content_expand_skill import ContentExpandSkill

    mode_label = _EXPAND_MODE_LABELS.get(mode, mode)
    session_factory = async_session()
    async with session_factory() as bg_db:
        try:
            if task is not None and task.cancel_event.is_set():
                return {"success": False, "error": "任务已取消"}
            if task is not None:
                task.progress = 0.15
                task.progress_message = f"正在加载章节上下文与关联招标要求..."

            project = (
                await bg_db.execute(select(Project).where(Project.id == project_id))
            ).scalar_one_or_none()
            chapter = (
                await bg_db.execute(
                    select(Chapter).where(
                        Chapter.id == chapter_id, Chapter.project_id == project_id
                    )
                )
            ).scalar_one_or_none()
            if not project or not chapter:
                return {"success": False, "error": "项目或章节不存在"}

            outline = (
                await bg_db.execute(select(Outline).where(Outline.project_id == project.id))
            ).scalar_one_or_none()
            chapter_outline_text = _extract_chapter_outline(outline, chapter.title)
            expand_budget = 10000 if (instruction or "").strip() else 4000
            tender_context = await _build_chapter_tender_context(
                bg_db,
                project,
                chapter.title,
                chapter_outline_text,
                budget=expand_budget,
                user_instruction=instruction,
            )

            if task is not None and task.cancel_event.is_set():
                return {"success": False, "error": "任务已取消"}
            if task is not None:
                task.progress = 0.45
                scoped_hint_tag = ""
                if isinstance(tender_context, str) and "【用户指定招标范围原文（" in tender_context:
                    m_lbl = re.search(r"【用户指定招标范围原文（([^，）]+)", tender_context)
                    if m_lbl:
                        scoped_hint_tag = f"（已引用 {m_lbl.group(1)}）"
                task.progress_message = f"AI 正在对《{chapter.title}》执行「{mode_label}」{scoped_hint_tag}..."

            gateway = await get_agent_llm("content", bg_db, fallback_gateway=get_llm_gateway())
            skill = ContentExpandSkill()
            skill_result = await skill.safe_execute(
                SkillContext(
                    project_id=project_id,
                    db=bg_db,
                    llm=gateway,
                    parameters={
                        "text": original_text,
                        "mode": mode,
                        "instruction": instruction,
                        "target_words": target_words,
                        "tender_context": tender_context,
                    },
                )
            )
            if task is not None and task.cancel_event.is_set():
                return {"success": False, "error": "任务已取消"}
            if not skill_result.success:
                return {
                    "success": False,
                    "data": None,
                    "error": skill_result.error or "内容扩写/润色失败",
                }

            if task is not None:
                task.progress = 0.92
                task.progress_message = "正在整理精修对比预览..."

            data = skill_result.data if isinstance(skill_result.data, dict) else {}
            revised_text = str(data.get("content") or "")
            if task is not None:
                task.progress = 1.0
                task.progress_message = f"《{chapter.title}》{mode_label}精修完成"
            return {
                "success": True,
                "data": {
                    "original": original_text,
                    "revised": revised_text,
                    "word_count": len(revised_text.strip()),
                    "applied": False,
                    "mode": mode,
                    "chapter_id": chapter_id,
                    "changes_summary": str(data.get("changes_summary") or ""),
                },
                "error": None,
            }
        except asyncio.CancelledError:
            await bg_db.rollback()
            raise
        except Exception as e:
            await bg_db.rollback()
            logger.error(f"[章节精修] 异常 project_id={project_id}, chapter_id={chapter_id}: {e}")
            return {"success": False, "data": None, "error": str(e)}


@router.post("/{project_id}/content/{chapter_id}/expand")
async def expand_chapter_content(
    project_id: str,
    chapter_id: str,
    async_mode: bool = Query(False, description="是否以异步后台任务执行章节精修"),
    body: dict | None = Body(default=None),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """章节局部或全文 AI 扩写/润色/精简/量化（仅返回预览结果，不自动覆盖数据库）。"""
    project = await load_project_with_access(db, project_id, current_user)
    chapter = (
        await db.execute(
            select(Chapter).where(Chapter.id == chapter_id, Chapter.project_id == project_id)
        )
    ).scalar_one_or_none()
    if not chapter:
        raise HTTPException(status_code=404, detail="章节不存在")

    payload = body if isinstance(body, dict) else {}
    mode = str(payload.get("mode") or "polish").strip().lower()
    if mode not in ("expand", "polish", "condense", "quantify", "rewrite"):
        raise HTTPException(
            status_code=400,
            detail=f"不支持的模式: {mode}，可选: expand|polish|condense|quantify",
        )

    selection = str(payload.get("selection") or "").strip()
    original_text = selection if selection else (chapter.content or "").strip()
    if not original_text:
        raise HTTPException(status_code=400, detail="待处理的章节正文或选中文本为空")

    instruction = str(payload.get("instruction") or "").strip()
    target_words = payload.get("target_words")

    if async_mode:
        tm = TaskManager.instance()
        active_expand = tm.list_tasks(
            project_id=str(project.id),
            task_types={"chapter_expand"},
            active_only=True,
        )
        running = next(
            (t for t in active_expand if str(t.meta.get("chapter_id") or "") == str(chapter_id)),
            None,
        )
        if running:
            return {
                "task_id": running.task_id,
                "task_type": "chapter_expand",
                "status": running.status.value,
                "already_running": True,
            }
        task = await tm.submit(
            "chapter_expand",
            _do_expand_chapter,
            str(project.id),
            str(chapter_id),
            mode,
            original_text,
            instruction,
            target_words,
            pass_task=True,
            owner_id=str(current_user.id),
            project_id=str(project.id),
            meta={
                "chapter_id": str(chapter_id),
                "chapter_title": chapter.title,
                "action": mode,
                "mode": mode,
                "has_selection": bool(selection),
            },
        )
        return {
            "task_id": task.task_id,
            "task_type": "chapter_expand",
            "status": task.status.value,
            "already_running": False,
        }

    outline = (
        await db.execute(select(Outline).where(Outline.project_id == project.id))
    ).scalar_one_or_none()
    chapter_outline_text = _extract_chapter_outline(outline, chapter.title)
    expand_budget = 10000 if (instruction or "").strip() else 4000
    tender_context = await _build_chapter_tender_context(
        db,
        project,
        chapter.title,
        chapter_outline_text,
        budget=expand_budget,
        user_instruction=instruction,
    )

    from services.generate.skills.content_expand_skill import ContentExpandSkill

    gateway = await get_agent_llm("content", db, fallback_gateway=get_llm_gateway())
    skill = ContentExpandSkill()
    skill_result = await skill.safe_execute(
        SkillContext(
            project_id=project_id,
            db=db,
            llm=gateway,
            parameters={
                "text": original_text,
                "mode": mode,
                "instruction": instruction,
                "target_words": target_words,
                "tender_context": tender_context,
            },
        )
    )
    if not skill_result.success:
        return {
            "success": False,
            "data": None,
            "error": skill_result.error or "内容扩写/润色失败",
        }

    data = skill_result.data if isinstance(skill_result.data, dict) else {}
    revised_text = str(data.get("content") or "")
    return {
        "success": True,
        "data": {
            "original": original_text,
            "revised": revised_text,
            "word_count": len(revised_text.strip()),
            "applied": False,
            "mode": mode,
            "changes_summary": str(data.get("changes_summary") or ""),
        },
        "error": None,
    }


# project_id -> task_id，防止同项目一键 7-Agent 流水线并发双跑
_PIPELINE_TASKS: dict[str, str] = {}


def _running_pipeline_task(project_id: str):
    tid = _PIPELINE_TASKS.get(project_id)
    if not tid:
        return None
    from core.task_manager import TaskStatus

    task = TaskManager.instance().get_task(tid)
    if task and task.status in (TaskStatus.PENDING, TaskStatus.RUNNING):
        return task
    return None


async def _do_run_pipeline(
    task,
    project_id: str,
    start_stage: str = "interpret",
    skip_gates: bool = False,
    mode: str = "A",
    template: str = "",
    output_format: str = "docx",
    max_concurrent: int = 3,
) -> dict:
    """后台运行 MultiAgentPipelineSkill：各阶段独立解析对应 Agent 网关并在落库后立即 commit。"""
    from services.database import async_session
    from services.generate.skills.multi_agent_pipeline_skill import MultiAgentPipelineSkill

    session_factory = async_session()
    async with session_factory() as db:
        try:
            proj = (
                await db.execute(select(Project).where(Project.id == project_id))
            ).scalar_one_or_none()
            if not proj:
                return {"success": False, "error": "项目不存在"}

            async def _on_pipeline_progress(_skill_name: str, _event: str, data: dict):
                if task.cancel_event.is_set():
                    raise asyncio.CancelledError("任务已取消")
                if isinstance(data, dict) and data.get("total"):
                    done_raw = float(data.get("done", 0) or 0)
                    total = max(int(data.get("total", 1) or 1), 1)
                    stage_id = data.get("stage")
                    stage_label = str(data.get("stage_name") or stage_id or "").strip()
                    task.progress = min(0.98, round(done_raw / total, 4))
                    if stage_id:
                        task.meta["current_stage"] = str(stage_id)
                    if "completed_chapters" in data:
                        task.meta["completed_chapters"] = int(data.get("completed_chapters") or 0)
                    if "total_chapters" in data:
                        task.meta["total_chapters"] = int(data.get("total_chapters") or 0)
                    if "active_chapter_ids" in data and isinstance(data.get("active_chapter_ids"), list):
                        task.meta["active_chapter_ids"] = [str(x) for x in data["active_chapter_ids"]]
                    done_display = (
                        int(done_raw)
                        if abs(done_raw - round(done_raw)) < 1e-6
                        else round(done_raw, 1)
                    )
                    if stage_id == "content" and "completed_chapters" in data and stage_label:
                        task.progress_message = f"一键流水线进行中：{stage_label}"
                    else:
                        task.progress_message = (
                            f"一键流水线进行中（{done_display}/{total}）：{stage_label}"
                            if stage_label
                            else f"一键流水线进行中（{done_display}/{total}）"
                        )

            try:
                eff_max_concurrent = max(1, min(int(max_concurrent or 3), 5))
            except (TypeError, ValueError):
                eff_max_concurrent = 3

            effective_template = _resolve_export_template(proj, template or None)
            skill = MultiAgentPipelineSkill()
            ctx = SkillContext(
                project_id=project_id,
                db=db,
                llm=get_llm_gateway(),
                parameters={
                    "project_id": project_id,
                    "start_stage": start_stage,
                    "skip_gates": skip_gates,
                    "mode": mode,
                    "template": effective_template,
                    "output_format": output_format,
                    "max_concurrent": eff_max_concurrent,
                    "commit_each_stage": True,
                    "cancel_event": task.cancel_event,
                },
                progress_callback=_on_pipeline_progress,
            )
            result = await skill.safe_execute(ctx)
            # 兜底提交尾部未提交变更（前序已完成阶段已在各自阶段内逐段 commit）
            await db.commit()

            inner_data = result.data if isinstance(result.data, dict) else {}
            stage_results = (
                inner_data.get("stage_results")
                if isinstance(inner_data.get("stage_results"), dict)
                else {}
            )
            errors = (
                inner_data.get("errors")
                if isinstance(inner_data.get("errors"), list)
                else []
            )
            next_stage_map = {
                "interpret": "outline",
                "outline": "content",
                "content": "check",
                "check": "format",
                "format": "final_check",
                "final_check": "export",
            }
            gate_blocked = False
            blocked_stage: str | None = None
            resume_stage: str | None = None
            blocked_reason = ""
            for st_id, st_obj in stage_results.items():
                if isinstance(st_obj, dict) and st_obj.get("gate_blocked"):
                    gate_blocked = True
                    blocked_stage = str(st_id)
                    stage_ok = st_obj.get("success") is True
                    resume_stage = next_stage_map.get(blocked_stage) if stage_ok else blocked_stage
                    blocked_reason = str(
                        st_obj.get("error") or st_obj.get("gate_reason") or ""
                    ).strip()
                    break

            first_err_msg = ""
            if not gate_blocked and errors:
                first_err = errors[0]
                if isinstance(first_err, dict):
                    if not resume_stage and isinstance(first_err.get("stage"), str):
                        resume_stage = first_err["stage"]
                    first_err_msg = str(first_err.get("error") or "").strip()
                else:
                    first_err_msg = str(first_err).strip()

            stage_display = _PIPELINE_STAGE_LABELS.get(
                str(resume_stage or blocked_stage or ""),
                str(resume_stage or blocked_stage or ""),
            )
            blocked_display = _PIPELINE_STAGE_LABELS.get(
                str(blocked_stage or ""),
                str(blocked_stage or ""),
            )
            top_error = (
                (blocked_reason or f"自动流程已在「{blocked_display}」阶段暂停，等待人工确认后继续")
                if gate_blocked
                else (result.error or first_err_msg or None)
            )

            task.progress = 1.0
            if result.success and not gate_blocked:
                task.progress_message = "全流程自动生成已完成"
            elif gate_blocked:
                task.progress_message = (
                    f"自动流程已暂停，等待人工确认（待继续：{stage_display}）"
                )
            else:
                task.progress_message = "全流程自动生成未完全通过"

            return {
                "success": result.success,
                "data": result.data,
                "error": top_error,
                "warnings": result.warnings,
                "gate_blocked": gate_blocked,
                "resume_stage": resume_stage,
                "errors": errors,
            }
        except asyncio.CancelledError:
            await db.rollback()
            raise
        except Exception as e:
            await db.rollback()
            logger.error(f"[一键流水线] 异常: {e}")
            return {"success": False, "error": str(e)}


@router.post("/{project_id}/pipeline")
async def run_generation_pipeline(
    project_id: str,
    body: dict | None = Body(default=None),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """异步启动 7-Agent 标书生成流水线（支持人工审核闸门），轮询复用 GET /generate/task/{task_id}。"""
    from services.generate.skills.multi_agent_pipeline_skill import PIPELINE_STAGES

    project = await load_project_with_access(db, project_id, current_user)
    payload = body if isinstance(body, dict) else {}
    start_stage = str(payload.get("start_stage") or "interpret").strip()
    valid_stages = {s["id"] for s in PIPELINE_STAGES}
    if start_stage not in valid_stages:
        raise HTTPException(
            status_code=400,
            detail=f"无效起始阶段: {start_stage}，合法值: {', '.join(s['id'] for s in PIPELINE_STAGES)}",
        )

    # 前置校验：从 interpret/outline 启动且项目尚无章节时，要求存在已解析的非空白招标文档
    if start_stage in ("interpret", "outline"):
        has_chapter = (
            await db.execute(
                select(Chapter.id).where(Chapter.project_id == project.id).limit(1)
            )
        ).scalar_one_or_none()
        if has_chapter is None:
            tender_text, _ = await _get_project_multi_doc_corpus(db, project)
            if not tender_text.strip():
                raise HTTPException(
                    status_code=400,
                    detail="请先上传并解析招标文件后再启动流水线",
                )

    skip_gates = bool(payload.get("skip_gates", False))
    mode = str(payload.get("mode") or "A").strip().upper() or "A"
    template = str(payload.get("template") or "").strip()
    output_format = str(payload.get("output_format") or "docx").strip().lower()
    try:
        max_concurrent = max(1, min(int(payload.get("max_concurrent", 3) or 3), 5))
    except (TypeError, ValueError):
        max_concurrent = 3

    running = _running_pipeline_task(project_id)
    if running:
        return {
            "task_id": running.task_id,
            "status": running.status.value,
            "already_running": True,
            "start_stage": start_stage,
            "skip_gates": skip_gates,
        }

    tm = TaskManager.instance()
    task = await tm.submit(
        "multi_agent_pipeline",
        _do_run_pipeline,
        project_id,
        start_stage,
        skip_gates,
        mode,
        template,
        output_format,
        max_concurrent,
        pass_task=True,
        owner_id=str(current_user.id),
        project_id=str(project_id),
    )
    old_tid = _PIPELINE_TASKS.get(project_id)
    if old_tid:
        from core.task_manager import TaskStatus

        old = TaskManager.instance().get_task(old_tid)
        if not old or old.status not in (TaskStatus.PENDING, TaskStatus.RUNNING):
            _PIPELINE_TASKS.pop(project_id, None)
    _PIPELINE_TASKS[project_id] = task.task_id

    return {
        "task_id": task.task_id,
        "status": "pending",
        "already_running": False,
        "start_stage": start_stage,
        "skip_gates": skip_gates,
    }


@router.get("/{project_id}/pipeline/gates")
async def get_pipeline_gates(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """查询项目流水线全部人工审核闸门状态。"""
    from core.agent_engine.gate_keeper import GateKeeper

    await load_project_with_access(db, project_id, current_user)
    keeper = GateKeeper()
    return {"success": True, "gates": keeper.list_gates(project_id)}


@router.post("/{project_id}/pipeline/gates/{stage}/approve")
async def approve_pipeline_gate(
    project_id: str,
    stage: str,
    body: dict | None = Body(default=None),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """人工审核通过指定流水线闸门。"""
    from core.agent_engine.gate_keeper import GATE_DEFINITIONS, GateKeeper

    await load_project_with_access(db, project_id, current_user)
    valid_stages = {g["stage"] for g in GATE_DEFINITIONS}
    if stage not in valid_stages:
        raise HTTPException(
            status_code=400,
            detail=f"未知闸门阶段: {stage}，合法值: {', '.join(sorted(valid_stages))}",
        )

    payload = body if isinstance(body, dict) else {}
    notes = str(payload.get("notes") or "").strip()
    reviewer = str(
        getattr(current_user, "name", "")
        or getattr(current_user, "email", "")
        or current_user.id
    )

    keeper = GateKeeper()
    try:
        keeper.mark_passed(project_id, stage, reviewer=reviewer, notes=notes)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))

    if stage == "outline_review":
        outline = (
            await db.execute(select(Outline).where(Outline.project_id == project_id))
        ).scalar_one_or_none()
        if outline is not None:
            outline.reviewed = True
            await db.commit()

    return {"success": True, "stage": stage, "gate_passed": True, "gates": keeper.list_gates(project_id)}


@router.delete("/{project_id}/pipeline/gates/{stage}")
async def reset_pipeline_gate(
    project_id: str,
    stage: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """重置指定流水线闸门为待审核状态。"""
    from core.agent_engine.gate_keeper import GATE_DEFINITIONS, GateKeeper

    await load_project_with_access(db, project_id, current_user)
    valid_stages = {g["stage"] for g in GATE_DEFINITIONS}
    if stage not in valid_stages:
        raise HTTPException(
            status_code=400,
            detail=f"未知闸门阶段: {stage}，合法值: {', '.join(sorted(valid_stages))}",
        )

    keeper = GateKeeper()
    try:
        keeper.reset(project_id, stage)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))

    if stage == "outline_review":
        outline = (
            await db.execute(select(Outline).where(Outline.project_id == project_id))
        ).scalar_one_or_none()
        if outline is not None:
            outline.reviewed = False
            await db.commit()

    return {"success": True, "stage": stage, "gates": keeper.list_gates(project_id)}


async def _reconcile_project_status_strict(
    db: AsyncSession,
    project: Project | None,
) -> None:
    """在保留既有状态回退逻辑基础上，确保含 partial/空白/未就绪章节时不会保留或误推进 completed 终态。"""
    await _reconcile_project_status(db, project)
    if project is None:
        return
    cur_status = project.status.value if isinstance(project.status, ProjectStatus) else str(project.status or "")
    if cur_status != ProjectStatus.COMPLETED.value:
        return

    from services.company_vault import evaluate_chapters_export_readiness

    ch_rows = (
        await db.execute(
            select(Chapter)
            .where(Chapter.project_id == project.id)
            .order_by(Chapter.sort_order)
        )
    ).scalars().all()
    readiness = evaluate_chapters_export_readiness(ch_rows)
    if not readiness["can_formal_export"]:
        project.status = (
            ProjectStatus.GENERATING.value
            if readiness["completed_chapters"] > 0
            else ProjectStatus.OUTLINING.value
        )
        await db.flush()


async def _build_project_export_readiness_payload(
    db: AsyncSession,
    project: Project,
    *,
    template: str | None = None,
    company_profile_id: str | None = None,
    user_id: str | None = None,
) -> dict[str, Any]:
    """统一导出前就绪预检：汇总章节完整度（A3）、暗标防泄密与版本摘要（A4）、企业档案与证照核验。"""
    from services.company_vault import (
        build_export_readiness_report,
        extract_project_known_meta,
        load_profile_assets,
        resolve_company_profile_for_project,
        resolve_dark_bid_identity_profiles,
    )
    from services.format.skills.bid_docx_export_skill import normalize_export_template
    from services.format.skills.docx_format_skill import DocxFormatSkill

    effective_template = _resolve_export_template(project, template)
    norm_tpl = normalize_export_template(effective_template) if effective_template != "none" else "none"
    tpl_cfg = DocxFormatSkill._load_template_config(norm_tpl) if norm_tpl != "none" else {}
    is_dark_bid = bool(tpl_cfg.get("strip_metadata", False)) or norm_tpl == "技术标暗标"

    ch_rows = list(
        (
            await db.execute(
                select(Chapter)
                .where(Chapter.project_id == project.id)
                .order_by(Chapter.sort_order.asc())
            )
        ).scalars().all()
    )
    non_empty_chapters = [
        (str(c.id), str(c.title or ""), str(c.content or ""))
        for c in ch_rows
        if c.content and c.content.strip()
    ]

    profile = await resolve_company_profile_for_project(
        db, project, explicit_profile_id=company_profile_id
    )
    extra_dark_profiles: list[Any] = []
    if is_dark_bid:
        dark_primary, dark_all = await resolve_dark_bid_identity_profiles(
            db,
            project,
            explicit_profile_id=company_profile_id,
            user_id=user_id,
        )
        if profile is None:
            profile = dark_primary
        extra_dark_profiles = dark_all

    assets = await load_profile_assets(db, profile.id if profile else None)

    analysis_row = (
        await db.execute(
            select(Analysis)
            .where(Analysis.project_id == project.id)
            .order_by(Analysis.created_at.desc())
            .limit(1)
        )
    ).scalars().first()
    project_meta = extract_project_known_meta(project, analysis_row)

    return build_export_readiness_report(
        project_id=str(project.id),
        template=norm_tpl,
        is_dark_bid=is_dark_bid,
        chapters=non_empty_chapters,
        profile=profile,
        assets=assets,
        project_meta=project_meta,
        all_chapters=ch_rows,
        extra_dark_bid_profiles=extra_dark_profiles if is_dark_bid else None,
        project=project,
    )


@router.get("/{project_id}/export/readiness")
async def get_project_export_readiness(
    project_id: str,
    template: str | None = Query(None, description="可选指定导出模板；缺省读取项目配置"),
    company_profile_id: str | None = Query(None, description="可选指定企业档案ID"),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """查询项目导出前完整就绪状态（含章节完整度、未就绪明细、暗标泄密定位与导出版本摘要）。"""
    project = await load_project_with_access(db, project_id, current_user)
    return await _build_project_export_readiness_payload(
        db,
        project,
        template=template,
        company_profile_id=company_profile_id,
        user_id=str(current_user.id),
    )


@router.post("/{project_id}/export/readiness")
async def post_project_export_readiness(
    project_id: str,
    body: dict | None = Body(default=None),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """POST 形式导出前完整就绪预检接口，便于前端携带模板与企业档案参数调用。"""
    project = await load_project_with_access(db, project_id, current_user)
    payload = body if isinstance(body, dict) else {}
    req_tpl = str(payload["template"]).strip() if payload.get("template") is not None else None
    req_pid = (
        str(payload["company_profile_id"]).strip()
        if payload.get("company_profile_id") is not None
        else None
    )
    return await _build_project_export_readiness_payload(
        db,
        project,
        template=req_tpl,
        company_profile_id=req_pid,
        user_id=str(current_user.id),
    )


async def _mark_project_completed_on_export(
    db: AsyncSession,
    project: Project,
    current_user: User | None = None,
    *,
    is_draft: bool = False,
) -> bool:
    """正式全量导出标书成功后推进项目至 completed 终态。

    草稿导出（is_draft=True）或存在任意未就绪章节（partial/空白/pending/generating/failed）时严禁推进 completed！
    仅项目本人导出时推进，管理员跨用户导出审阅不改写状态。
    """
    if is_draft:
        return False
    if current_user is not None:
        if str(project.user_id) != str(current_user.id):
            return False
    else:
        from core.usage_context import current_usage_context

        ctx = current_usage_context()
        if ctx is not None and ctx.user_id and str(project.user_id) != str(ctx.user_id):
            return False

    from services.company_vault import evaluate_chapters_export_readiness

    ch_rows = (
        await db.execute(
            select(Chapter)
            .where(Chapter.project_id == project.id)
            .order_by(Chapter.sort_order)
        )
    ).scalars().all()
    readiness = evaluate_chapters_export_readiness(ch_rows)
    if not readiness["can_formal_export"]:
        return False

    cur = project.status.value if isinstance(project.status, ProjectStatus) else str(project.status or "")
    if cur not in (ProjectStatus.COMPLETED.value, ProjectStatus.ARCHIVED.value):
        project.status = ProjectStatus.COMPLETED.value
        await db.commit()
        return True
    return False


def _build_export_skill_error_response(skill_res, fallback: str):
    """将 SkillResult 失败统一映射为结构化 HTTP 错误（门禁拦截保留明细 JSONResponse）。"""
    error = str(skill_res.error or fallback)
    if isinstance(skill_res.data, dict) and skill_res.data.get("blocked"):
        return JSONResponse(
            status_code=int(skill_res.data.get("status_code") or 400),
            content={"detail": error, **skill_res.data},
        )
    if "项目不存在" in error:
        raise HTTPException(status_code=404, detail=error)
    if "没有已生成正文" in error or "导出已拦截" in error:
        raise HTTPException(status_code=400, detail=error)
    raise HTTPException(status_code=500, detail=error)


@router.get("/{project_id}/export/docx")
async def export_bid_docx(
    project_id: str,
    template: str | None = Query(None, description="排版模板：通用标准标书/政府采购标书/工程建设标书/自定义模板名/none(不排版)"),
    copy_type: str = Query("正本", description="正本/副本标识"),
    company_profile_id: str | None = Query(None, description="可选指定企业档案ID"),
    enable_watermark: bool | None = Query(None, description="是否对嵌入证照叠加动态水印"),
    watermark_text: str | None = Query(None, description="自定义证照动态水印文案"),
    allow_expired_certs: bool = Query(False, description="是否允许引用已过期证照导出草稿"),
    is_draft: bool = Query(False, description="是否显式导出草稿版本（允许导出已有正文的未完稿章节，绝不推进完成态）"),
    export_version: str | None = Query(None, description="可选绑定导出前预检版本摘要"),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """把已生成正文的章节组装为 Word 文档（.docx）供下载。

    组装/排版逻辑统一在 BidDocxExportSkill（导出智能体的 docx_export 工具同源），
    这里只是 HTTP 薄封装。
    """
    from urllib.parse import quote

    from fastapi.responses import FileResponse

    from services.format.skills.bid_docx_export_skill import BidDocxExportSkill

    project = await load_project_with_access(db, project_id, current_user)
    effective_template = _resolve_export_template(project, template)

    export_params: dict[str, Any] = {
        "project_id": project_id,
        "template": effective_template,
        "copy_type": copy_type,
        "allow_expired_certs": allow_expired_certs,
        "is_draft": is_draft,
        "user_id": str(current_user.id),
    }
    if export_version:
        export_params["expected_export_version"] = export_version
    if company_profile_id is not None:
        export_params["company_profile_id"] = company_profile_id
    if enable_watermark is not None:
        export_params["enable_watermark"] = enable_watermark
    if watermark_text is not None:
        export_params["watermark_text"] = watermark_text

    result = await BidDocxExportSkill().safe_execute(
        SkillContext(
            project_id=project_id,
            db=db,
            llm=get_llm_gateway(),
            parameters=export_params,
        )
    )
    if not result.success:
        return _build_export_skill_error_response(result, "导出失败")

    await _mark_project_completed_on_export(db, project, current_user, is_draft=is_draft)

    data = result.data or {}
    headers = {
        "X-Generated-Chapters": str(data.get("generated_chapters", "")),
        "X-Completed-Chapters": str(data.get("progress_ratio", data.get("generated_chapters", ""))),
        "X-Export-Is-Draft": "true" if data.get("is_draft", is_draft) else "false",
    }
    if data.get("export_id"):
        headers["X-Export-Id"] = str(data["export_id"])
    if data.get("export_version"):
        headers["X-Export-Version"] = str(data["export_version"])
    if data.get("download_url"):
        headers["X-Export-Download-Url"] = str(data["download_url"])
    if data.get("format_warning"):
        headers["X-Format-Warning"] = quote(str(data["format_warning"]))

    return FileResponse(
        data["output_path"],
        media_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        filename=data.get("filename") or ("【草稿】投标文件_草稿.docx" if is_draft else "投标文件.docx"),
        headers=headers,
    )


@router.get("/{project_id}/export/pdf")
async def export_bid_pdf(
    project_id: str,
    template: str | None = Query(None, description="排版模板：通用标准标书/政府采购标书/工程建设标书/自定义模板名/none(不排版)"),
    copy_type: str = Query("正本", description="正本/副本标识"),
    company_profile_id: str | None = Query(None, description="可选指定企业档案ID"),
    enable_watermark: bool | None = Query(None, description="是否对嵌入证照叠加动态水印"),
    watermark_text: str | None = Query(None, description="自定义证照动态水印文案"),
    allow_expired_certs: bool = Query(False, description="是否允许引用已过期证照导出草稿"),
    is_draft: bool = Query(False, description="是否显式导出草稿版本"),
    export_version: str | None = Query(None, description="可选绑定导出前预检版本摘要"),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """将项目已生成章节先按模板组装排版为 Word，再高保真转换为带目录书签与页码的 PDF。"""
    import shutil
    from urllib.parse import quote

    from fastapi.responses import FileResponse

    from services.company_vault import (
        build_dark_bid_identity_probes,
        format_dark_bid_leak_error,
        resolve_dark_bid_identity_profiles,
        scan_pdf_file_for_dark_bid_leaks,
    )
    from services.format.skills.bid_docx_export_skill import BidDocxExportSkill, write_export_manifest
    from services.format.skills.pdf_export_skill import PdfExportSkill

    project = await load_project_with_access(db, project_id, current_user)
    effective_template = _resolve_export_template(project, template)

    export_params: dict[str, Any] = {
        "project_id": project_id,
        "template": effective_template,
        "copy_type": copy_type,
        "allow_expired_certs": allow_expired_certs,
        "is_draft": is_draft,
        "user_id": str(current_user.id),
    }
    if export_version:
        export_params["expected_export_version"] = export_version
    if company_profile_id is not None:
        export_params["company_profile_id"] = company_profile_id
    if enable_watermark is not None:
        export_params["enable_watermark"] = enable_watermark
    if watermark_text is not None:
        export_params["watermark_text"] = watermark_text

    docx_res = await BidDocxExportSkill().safe_execute(
        SkillContext(
            project_id=project_id,
            db=db,
            llm=get_llm_gateway(),
            parameters=export_params,
        )
    )
    if not docx_res.success:
        return _build_export_skill_error_response(docx_res, "生成Word前置文档失败")

    docx_data = docx_res.data or {}
    docx_out = str(docx_data["output_path"])
    export_dir = Path(docx_out).parent
    is_dark_bid = bool(docx_data.get("is_dark_bid", False))
    actual_export_version = str(docx_data.get("export_version") or "")
    actual_export_id = str(docx_data.get("export_id") or "")

    dark_probes: list[tuple[str, str]] = []
    if is_dark_bid:
        dark_primary, dark_all = await resolve_dark_bid_identity_profiles(
            db,
            project,
            explicit_profile_id=company_profile_id,
            user_id=str(current_user.id),
        )
        dark_probes = build_dark_bid_identity_probes(
            dark_primary,
            extra_profiles=dark_all,
            project=project,
        )

    pdf_res = await PdfExportSkill().safe_execute(
        SkillContext(
            project_id=project_id,
            db=db,
            llm=None,
            parameters={
                "input_path": docx_out,
                "output_dir": str(export_dir),
                "template": effective_template,
                "is_dark_bid": is_dark_bid,
                "dark_bid_probes": dark_probes if is_dark_bid else None,
                "export_version": actual_export_version,
            },
        )
    )
    if not pdf_res.success:
        if isinstance(pdf_res.data, dict) and pdf_res.data.get("blocked"):
            shutil.rmtree(export_dir, ignore_errors=True)
            return JSONResponse(
                status_code=int(pdf_res.data.get("status_code") or 400),
                content={"detail": pdf_res.error or "暗标 PDF 检测到敏感身份信息泄露", **pdf_res.data},
            )
        raise HTTPException(status_code=500, detail=pdf_res.error or "导出PDF失败")

    pdf_data = pdf_res.data or {}
    pdf_out = str(pdf_data["output_path"])
    docx_filename = str(docx_data.get("filename") or ("【草稿】投标文件_草稿.docx" if is_draft else "投标文件.docx"))
    pdf_filename = Path(docx_filename).with_suffix(".pdf").name

    # A4：暗标 PDF 最终产物双重门禁检查，命中敏感身份词立即销毁并拦截
    if is_dark_bid and dark_probes:
        pdf_leaks = scan_pdf_file_for_dark_bid_leaks(
            pdf_out,
            dark_probes,
            artifact_name=pdf_filename,
        )
        if pdf_leaks:
            shutil.rmtree(export_dir, ignore_errors=True)
            err_msg = format_dark_bid_leak_error(pdf_leaks, export_version=actual_export_version)
            return JSONResponse(
                status_code=400,
                content={
                    "detail": err_msg,
                    "blocked": True,
                    "code": "DARK_BID_IDENTITY_LEAK",
                    "block_reason": "dark_bid_identity_leak",
                    "export_version": actual_export_version,
                    "leaks": pdf_leaks,
                    "dark_bid_leaks": pdf_leaks,
                },
            )

    if actual_export_id:
        write_export_manifest(
            export_dir,
            {
                "export_id": actual_export_id,
                "project_id": str(project.id),
                "export_type": "pdf",
                "export_version": actual_export_version,
                "is_draft": bool(is_draft),
                "template": effective_template,
                "primary_file": Path(pdf_out).name,
                "download_filename": pdf_filename,
                "created_at": datetime.now().isoformat(timespec="seconds"),
            },
        )

    await _mark_project_completed_on_export(db, project, current_user, is_draft=is_draft)

    headers = {
        "X-Generated-Chapters": str(docx_data.get("generated_chapters", "")),
        "X-Completed-Chapters": str(docx_data.get("progress_ratio", docx_data.get("generated_chapters", ""))),
        "X-Export-Is-Draft": "true" if docx_data.get("is_draft", is_draft) else "false",
        "X-Pdf-Pages": str(pdf_data.get("page_count", 0)),
        "X-Pdf-Bookmarks": str(pdf_data.get("bookmark_count", 0)),
        "X-Pdf-Method": str(pdf_data.get("method", "")),
    }
    if actual_export_id:
        headers["X-Export-Id"] = actual_export_id
    if actual_export_version:
        headers["X-Export-Version"] = actual_export_version
    if docx_data.get("download_url"):
        headers["X-Export-Download-Url"] = str(docx_data["download_url"])
    if docx_data.get("format_warning"):
        headers["X-Format-Warning"] = quote(str(docx_data["format_warning"]))

    return FileResponse(
        pdf_out,
        media_type="application/pdf",
        filename=pdf_filename,
        headers=headers,
    )


@router.get("/{project_id}/export/package")
async def export_bid_package(
    project_id: str,
    template: str | None = Query(None, description="排版模板：通用标准标书/政府采购标书/工程建设标书/自定义模板名/none"),
    include_pdf: bool = Query(True, description="是否同时转换并打包PDF"),
    copy_type: str = Query("正本", description="正本/副本标识"),
    company_profile_id: str | None = Query(None, description="可选指定企业档案ID"),
    enable_watermark: bool | None = Query(None, description="是否对嵌入证照叠加动态水印"),
    watermark_text: str | None = Query(None, description="自定义证照动态水印文案"),
    allow_expired_certs: bool = Query(False, description="是否允许引用已过期证照导出草稿"),
    is_draft: bool = Query(False, description="是否显式导出草稿版本"),
    export_version: str | None = Query(None, description="可选绑定导出前预检版本摘要"),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """一键打包导出项目的 Word + PDF 压缩包（.zip）。"""
    from urllib.parse import quote

    from fastapi.responses import FileResponse

    from services.format.skills.bid_package_skill import BidPackageSkill

    project = await load_project_with_access(db, project_id, current_user)
    effective_template = _resolve_export_template(project, template)

    pkg_params: dict[str, Any] = {
        "project_id": project_id,
        "template": effective_template,
        "copy_type": copy_type,
        "include_pdf": include_pdf,
        "fresh_export": True,
        "allow_expired_certs": allow_expired_certs,
        "is_draft": is_draft,
        "user_id": str(current_user.id),
    }
    if export_version:
        pkg_params["expected_export_version"] = export_version
    if company_profile_id is not None:
        pkg_params["company_profile_id"] = company_profile_id
    if enable_watermark is not None:
        pkg_params["enable_watermark"] = enable_watermark
    if watermark_text is not None:
        pkg_params["watermark_text"] = watermark_text

    pkg_res = await BidPackageSkill().safe_execute(
        SkillContext(
            project_id=project_id,
            db=db,
            llm=get_llm_gateway(),
            parameters=pkg_params,
        )
    )
    if not pkg_res.success:
        return _build_export_skill_error_response(pkg_res, "打包导出失败")

    await _mark_project_completed_on_export(db, project, current_user, is_draft=is_draft)

    pkg_data = pkg_res.data or {}
    headers = {
        "X-Generated-Chapters": str(pkg_data.get("generated_chapters", "")),
        "X-Completed-Chapters": str(pkg_data.get("progress_ratio", pkg_data.get("generated_chapters", ""))),
        "X-Export-Is-Draft": "true" if pkg_data.get("is_draft", is_draft) else "false",
        "X-Bundle-Files": str(len(pkg_data.get("files") or [])),
        "X-Export-All-Completed": "true" if pkg_data.get("all_completed", True) else "false",
    }
    if pkg_data.get("export_id"):
        headers["X-Export-Id"] = str(pkg_data["export_id"])
    if pkg_data.get("export_version"):
        headers["X-Export-Version"] = str(pkg_data["export_version"])
    if pkg_data.get("download_url"):
        headers["X-Export-Download-Url"] = str(pkg_data["download_url"])
    if pkg_res.warnings:
        headers["X-Format-Warning"] = quote("；".join(pkg_res.warnings))

    return FileResponse(
        pkg_data["output_path"],
        media_type="application/zip",
        filename=pkg_data.get("filename") or ("【草稿】投标文件_草稿.zip" if is_draft else "投标文件.zip"),
        headers=headers,
    )


_EXPORT_TYPE_LABELS: dict[str, str] = {
    "docx": "Word 标书",
    "pdf": "PDF 标书",
    "package": "完整投标包（Word + PDF）",
}


async def _do_export_project_task(
    task,
    project_id: str,
    export_type: str,
    template: str,
    copy_type: str = "正本",
    include_pdf: bool = True,
    company_profile_id: str | None = None,
    enable_watermark: bool | None = None,
    watermark_text: str | None = None,
    allow_expired_certs: bool = False,
    is_draft: bool = False,
    expected_export_version: str | None = None,
    user_id: str | None = None,
) -> dict:
    """后台异步导出 Word / PDF / 完整投标包，分阶段回写进度并保留隔离 export_id 落盘文件供下载。"""
    import shutil

    from services.company_vault import (
        build_dark_bid_identity_probes,
        evaluate_chapters_export_readiness,
        format_dark_bid_leak_error,
        resolve_dark_bid_identity_profiles,
        scan_pdf_file_for_dark_bid_leaks,
    )
    from services.database import async_session
    from services.format.skills.bid_docx_export_skill import BidDocxExportSkill, write_export_manifest
    from services.format.skills.bid_package_skill import BidPackageSkill
    from services.format.skills.pdf_export_skill import PdfExportSkill

    session_factory = async_session()
    async with session_factory() as bg_db:
        try:
            if task is not None and task.cancel_event.is_set():
                return {"success": False, "error": "导出任务已取消"}

            if task is not None:
                task.progress = 0.15
                task.progress_message = "正在读取封面、目录与排版模板配置..."

            project = (
                await bg_db.execute(select(Project).where(Project.id == project_id))
            ).scalar_one_or_none()
            if not project:
                return {"success": False, "error": "项目不存在"}

            ch_rows = (
                await bg_db.execute(
                    select(Chapter)
                    .where(Chapter.project_id == project_id)
                    .order_by(Chapter.sort_order)
                )
            ).scalars().all()
            readiness = evaluate_chapters_export_readiness(ch_rows)
            if not is_draft and not readiness["can_formal_export"]:
                return {
                    "success": False,
                    "error": readiness["blocking_reason"],
                    "code": "EXPORT_CHAPTERS_UNREADY" if readiness["can_draft_export"] else "EXPORT_NO_CONTENT",
                    "unready_chapters": readiness["unready_chapters"],
                }
            if is_draft and not readiness["can_draft_export"]:
                return {"success": False, "error": readiness["blocking_reason"], "code": "EXPORT_NO_CONTENT"}

            if task is not None and task.cancel_event.is_set():
                return {"success": False, "error": "导出任务已取消"}

            common_company_params: dict[str, Any] = {
                "allow_expired_certs": allow_expired_certs,
                "is_draft": is_draft,
            }
            if expected_export_version:
                common_company_params["expected_export_version"] = expected_export_version
            if user_id:
                common_company_params["user_id"] = user_id
            if company_profile_id is not None:
                common_company_params["company_profile_id"] = company_profile_id
            if enable_watermark is not None:
                common_company_params["enable_watermark"] = enable_watermark
            if watermark_text is not None:
                common_company_params["watermark_text"] = watermark_text

            warnings: list[str] = []
            missing_items: list[dict[str, Any]] = []
            all_completed = True
            export_id = ""
            export_version = ""
            download_url = ""
            out_path: Path
            filename: str
            media_type: str
            generated_chapters = ""
            extra_headers: dict[str, str] = {}

            if export_type == "docx":
                if task is not None:
                    task.progress = 0.45
                    task.progress_message = "正在组装全部章节正文与企业证照/AI 配图..."

                res = await BidDocxExportSkill().safe_execute(
                    SkillContext(
                        project_id=project_id,
                        db=bg_db,
                        llm=get_llm_gateway(),
                        parameters={
                            "project_id": project_id,
                            "template": template,
                            "copy_type": copy_type,
                            **common_company_params,
                        },
                    )
                )
                if not res.success:
                    return {"success": False, "error": res.error or "导出 Word 失败", **(res.data or {})}
                if task is not None and task.cancel_event.is_set():
                    return {"success": False, "error": "导出任务已取消"}
                if task is not None:
                    task.progress = 0.78
                    task.progress_message = "正在核验排版文档并写入导出目录..."
                data = res.data or {}
                out_path = Path(str(data["output_path"]))
                filename = str(data.get("filename") or ("【草稿】投标文件_草稿.docx" if is_draft else "投标文件.docx"))
                media_type = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                generated_chapters = str(data.get("generated_chapters", ""))
                export_id = str(data.get("export_id", ""))
                export_version = str(data.get("export_version", ""))
                download_url = str(data.get("download_url", ""))
                if data.get("format_warning"):
                    warnings.append(str(data["format_warning"]))

            elif export_type == "pdf":
                if task is not None:
                    task.progress = 0.45
                    task.progress_message = "正在组装全部章节正文、企业证照与 Word 版式..."

                docx_res = await BidDocxExportSkill().safe_execute(
                    SkillContext(
                        project_id=project_id,
                        db=bg_db,
                        llm=get_llm_gateway(),
                        parameters={
                            "project_id": project_id,
                            "template": template,
                            "copy_type": copy_type,
                            **common_company_params,
                        },
                    )
                )
                if not docx_res.success:
                    return {"success": False, "error": docx_res.error or "生成 Word 前置文档失败", **(docx_res.data or {})}
                if task is not None and task.cancel_event.is_set():
                    return {"success": False, "error": "导出任务已取消"}

                docx_data = docx_res.data or {}
                docx_out = str(docx_data["output_path"])
                export_dir = Path(docx_out).parent
                is_dark_bid = bool(docx_data.get("is_dark_bid", False))
                export_id = str(docx_data.get("export_id", ""))
                export_version = str(docx_data.get("export_version", ""))
                download_url = str(docx_data.get("download_url", ""))
                if docx_data.get("format_warning"):
                    warnings.append(str(docx_data["format_warning"]))

                dark_probes: list[tuple[str, str]] = []
                if is_dark_bid:
                    dark_primary, dark_all = await resolve_dark_bid_identity_profiles(
                        bg_db,
                        project,
                        explicit_profile_id=company_profile_id,
                        user_id=user_id,
                    )
                    dark_probes = build_dark_bid_identity_probes(
                        dark_primary,
                        extra_profiles=dark_all,
                        project=project,
                    )

                if task is not None:
                    task.progress = 0.78
                    task.progress_message = "正在将标书高保真转换为带目录书签的 PDF..."

                pdf_res = await PdfExportSkill().safe_execute(
                    SkillContext(
                        project_id=project_id,
                        db=bg_db,
                        llm=None,
                        parameters={
                            "input_path": docx_out,
                            "output_dir": str(export_dir),
                            "template": template,
                            "is_dark_bid": is_dark_bid,
                            "dark_bid_probes": dark_probes if is_dark_bid else None,
                            "export_version": export_version,
                        },
                    )
                )
                if not pdf_res.success:
                    if isinstance(pdf_res.data, dict) and pdf_res.data.get("blocked"):
                        shutil.rmtree(export_dir, ignore_errors=True)
                    return {"success": False, "error": pdf_res.error or "导出 PDF 失败", **(pdf_res.data or {})}

                pdf_data = pdf_res.data or {}
                docx_filename = str(docx_data.get("filename") or ("【草稿】投标文件_草稿.docx" if is_draft else "投标文件.docx"))
                filename = Path(docx_filename).with_suffix(".pdf").name
                out_path = Path(str(pdf_data["output_path"]))

                if is_dark_bid and dark_probes:
                    pdf_leaks = scan_pdf_file_for_dark_bid_leaks(
                        out_path,
                        dark_probes,
                        artifact_name=filename,
                    )
                    if pdf_leaks:
                        shutil.rmtree(export_dir, ignore_errors=True)
                        return {
                            "success": False,
                            "error": format_dark_bid_leak_error(pdf_leaks, export_version=export_version),
                            "blocked": True,
                            "code": "DARK_BID_IDENTITY_LEAK",
                            "export_version": export_version,
                            "leaks": pdf_leaks,
                        }

                if export_id:
                    write_export_manifest(
                        export_dir,
                        {
                            "export_id": export_id,
                            "project_id": str(project.id),
                            "export_type": "pdf",
                            "export_version": export_version,
                            "is_draft": bool(is_draft),
                            "template": template,
                            "primary_file": out_path.name,
                            "download_filename": filename,
                            "created_at": datetime.now().isoformat(timespec="seconds"),
                        },
                    )

                media_type = "application/pdf"
                generated_chapters = str(docx_data.get("generated_chapters", ""))
                extra_headers = {
                    "X-Pdf-Pages": str(pdf_data.get("page_count", 0)),
                    "X-Pdf-Bookmarks": str(pdf_data.get("bookmark_count", 0)),
                    "X-Pdf-Method": str(pdf_data.get("method", "")),
                }

            else:  # package
                if task is not None:
                    task.progress = 0.45
                    task.progress_message = "正在组装全部章节正文、企业证照并生成投标文件包..."

                pkg_res = await BidPackageSkill().safe_execute(
                    SkillContext(
                        project_id=project_id,
                        db=bg_db,
                        llm=get_llm_gateway(),
                        parameters={
                            "project_id": project_id,
                            "template": template,
                            "copy_type": copy_type,
                            "include_pdf": include_pdf,
                            "fresh_export": True,
                            **common_company_params,
                        },
                    )
                )
                if not pkg_res.success:
                    return {"success": False, "error": pkg_res.error or "打包导出失败", **(pkg_res.data or {})}
                if task is not None and task.cancel_event.is_set():
                    return {"success": False, "error": "导出任务已取消"}
                if task is not None:
                    task.progress = 0.78
                    task.progress_message = "正在封包校验 Word 与 PDF 投标文件..."

                pkg_data = pkg_res.data or {}
                out_path = Path(str(pkg_data["output_path"]))
                filename = str(pkg_data.get("filename") or ("【草稿】投标文件_草稿.zip" if is_draft else "投标文件.zip"))
                media_type = "application/zip"
                generated_chapters = str(pkg_data.get("generated_chapters", ""))
                export_id = str(pkg_data.get("export_id", ""))
                export_version = str(pkg_data.get("export_version", ""))
                download_url = str(pkg_data.get("download_url", ""))
                all_completed = bool(pkg_data.get("all_completed", True))
                missing_items = list(pkg_data.get("missing_items") or [])
                extra_headers = {
                    "X-Bundle-Files": str(len(pkg_data.get("files") or [])),
                    "X-Export-All-Completed": "true" if all_completed else "false",
                }
                if pkg_res.warnings:
                    warnings.extend([str(w) for w in pkg_res.warnings if w])

            if not out_path.exists() or not out_path.is_file():
                return {"success": False, "error": "导出文件生成异常：输出文件不存在"}

            if task is not None:
                task.progress = 0.95
                task.progress_message = "草稿导出已完成..." if is_draft else "正在更新项目完成状态..."

            await _mark_project_completed_on_export(bg_db, project, is_draft=is_draft)

            extra_headers["X-Export-Is-Draft"] = "true" if is_draft else "false"
            if export_id:
                extra_headers["X-Export-Id"] = export_id
            if export_version:
                extra_headers["X-Export-Version"] = export_version

            if task is not None:
                task.meta["filename"] = filename
                task.meta["media_type"] = media_type
                task.meta["is_draft"] = bool(is_draft)
                task.meta["export_id"] = export_id
                task.progress = 1.0
                task.progress_message = f"{'草稿' if is_draft else '导出'}文件已就绪：{filename}"

            return {
                "success": True,
                "export_type": export_type,
                "export_id": export_id,
                "export_version": export_version,
                "is_draft": bool(is_draft),
                "download_url": download_url,
                "status": "completed" if all_completed else "partial",
                "all_completed": all_completed,
                "missing_items": missing_items,
                "filename": filename,
                "file_path": str(out_path),
                "media_type": media_type,
                "generated_chapters": generated_chapters,
                "extra_headers": extra_headers,
                "warnings": warnings,
            }
        except asyncio.CancelledError:
            await bg_db.rollback()
            raise
        except Exception as e:
            await bg_db.rollback()
            logger.error(f"[异步导出] 异常 project_id={project_id}, type={export_type}: {e}")
            return {"success": False, "error": str(e)}


@router.post("/{project_id}/export-task/{export_type}")
async def start_project_export_task(
    project_id: str,
    export_type: str,
    body: dict | None = Body(default=None),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """提交项目 Word / PDF / 完整投标包 后台异步导出任务，返回 task_id 供前端轮询进度与下载。"""
    exp_type = str(export_type or "").strip().lower()
    if exp_type not in ("docx", "pdf", "package"):
        raise HTTPException(
            status_code=400,
            detail=f"不支持的导出类型: {export_type}，可选: docx | pdf | package",
        )

    project = await load_project_with_access(db, project_id, current_user)
    payload = body if isinstance(body, dict) else {}
    raw_template = payload.get("template")
    effective_template = _resolve_export_template(
        project, str(raw_template) if raw_template is not None else None
    )
    copy_type = str(payload.get("copy_type") or "正本").strip() or "正本"
    include_pdf = bool(payload.get("include_pdf", True))
    company_profile_id = (
        str(payload["company_profile_id"]).strip()
        if ("company_profile_id" in payload and payload["company_profile_id"] is not None)
        else None
    )
    enable_watermark = (
        bool(payload["enable_watermark"])
        if ("enable_watermark" in payload and payload["enable_watermark"] is not None)
        else None
    )
    watermark_text = (
        str(payload["watermark_text"])
        if ("watermark_text" in payload and payload["watermark_text"] is not None)
        else None
    )
    allow_expired_certs = bool(payload.get("allow_expired_certs", False))
    is_draft = bool(payload.get("is_draft", False))
    expected_export_version = (
        str(payload["export_version"]).strip()
        if ("export_version" in payload and payload["export_version"] is not None and str(payload["export_version"]).strip())
        else None
    )

    # 提交异步导出任务前即刻执行 A3 章节完整性、A4 暗标敏感身份、版本摘要与过期证照门禁快速拦截
    from services.company_vault import (
        build_dark_bid_identity_probes,
        compute_export_version,
        evaluate_chapters_export_readiness,
        find_referenced_expired_assets,
        format_dark_bid_leak_error,
        load_profile_assets,
        resolve_company_profile_for_project,
        resolve_dark_bid_identity_profiles,
        scan_dark_bid_literal_leaks,
    )
    from services.format.skills.bid_docx_export_skill import normalize_export_template
    from services.format.skills.docx_format_skill import DocxFormatSkill

    norm_tpl = normalize_export_template(effective_template) if effective_template != "none" else "none"
    tpl_cfg = DocxFormatSkill._load_template_config(norm_tpl) if norm_tpl != "none" else {}
    is_dark_bid = bool(tpl_cfg.get("strip_metadata", False)) or norm_tpl == "技术标暗标"

    ch_rows = list(
        (
            await db.execute(
                select(Chapter)
                .where(Chapter.project_id == project.id)
                .order_by(Chapter.sort_order)
            )
        ).scalars().all()
    )
    chapter_readiness = evaluate_chapters_export_readiness(ch_rows)

    prof = await resolve_company_profile_for_project(
        db, project, explicit_profile_id=company_profile_id
    )
    dark_primary = prof
    dark_all: list[Any] = []
    if is_dark_bid:
        dark_primary, dark_all = await resolve_dark_bid_identity_profiles(
            db,
            project,
            explicit_profile_id=company_profile_id,
            user_id=str(current_user.id),
        )
        if prof is None:
            prof = dark_primary

    actual_export_version = compute_export_version(
        project_id=str(project.id),
        template=norm_tpl,
        chapters=ch_rows,
        profile=prof,
        project=project,
    )

    if expected_export_version and expected_export_version != actual_export_version:
        return JSONResponse(
            status_code=409,
            content={
                "detail": "导出已拦截：当前标书内容、模板或企业档案已变更，与预检版本摘要不一致，请重新执行导出前预检。",
                "code": "EXPORT_VERSION_MISMATCH",
                "export_version": actual_export_version,
                "expected_export_version": expected_export_version,
            },
        )

    if not is_draft and not chapter_readiness["can_formal_export"]:
        return JSONResponse(
            status_code=400,
            content={
                "detail": chapter_readiness["blocking_reason"],
                "code": "EXPORT_CHAPTERS_UNREADY" if chapter_readiness["can_draft_export"] else "EXPORT_NO_CONTENT",
                "block_reason": "incomplete_chapters",
                "export_version": actual_export_version,
                **chapter_readiness,
            },
        )
    if is_draft and not chapter_readiness["can_draft_export"]:
        return JSONResponse(
            status_code=400,
            content={
                "detail": chapter_readiness["blocking_reason"],
                "code": "EXPORT_NO_CONTENT",
                "block_reason": "no_content",
                "export_version": actual_export_version,
                **chapter_readiness,
            },
        )

    if is_dark_bid:
        target_chapters = [c for c in ch_rows if c.content and c.content.strip()]
        dark_probes = build_dark_bid_identity_probes(
            dark_primary,
            extra_profiles=dark_all,
            project=project,
        )
        pre_leaks = scan_dark_bid_literal_leaks(target_chapters, dark_primary, probes=dark_probes)
        if pre_leaks:
            return JSONResponse(
                status_code=400,
                content={
                    "detail": format_dark_bid_leak_error(pre_leaks, export_version=actual_export_version),
                    "blocked": True,
                    "code": "DARK_BID_IDENTITY_LEAK",
                    "block_reason": "dark_bid_identity_leak",
                    "export_version": actual_export_version,
                    "leaks": pre_leaks,
                    "dark_bid_leaks": pre_leaks,
                },
            )
    elif not allow_expired_certs and not is_draft and prof is not None:
        prof_assets = await load_profile_assets(db, prof.id)
        if prof_assets:
            ch_pairs = [(c.title or "", c.content or "") for c in ch_rows if c.content and c.content.strip()]
            expired_refs = find_referenced_expired_assets(ch_pairs, prof_assets)
            if expired_refs:
                desc = "、".join(
                    f"{item['title']}(到期日:{item['expires_at']})"
                    for item in expired_refs[:5]
                )
                raise HTTPException(
                    status_code=400,
                    detail=f"导出已拦截：标书引用的证照已过期（{desc}），请先更新证照或勾选允许导出草稿",
                )

    tm = TaskManager.instance()
    active_exports = tm.list_tasks(
        project_id=str(project.id),
        task_types={"project_export"},
        active_only=True,
    )
    running = next(
        (
            t
            for t in active_exports
            if str(t.meta.get("export_type") or "") == exp_type
            and bool(t.meta.get("is_draft", False)) == is_draft
        ),
        None,
    )
    if running:
        return {
            "task_id": running.task_id,
            "task_type": "project_export",
            "status": running.status.value,
            "already_running": True,
            "is_draft": is_draft,
            "export_version": actual_export_version,
        }

    exp_label = _EXPORT_TYPE_LABELS.get(exp_type, exp_type)
    if is_draft:
        exp_label = f"{exp_label}（草稿）"
    task = await tm.submit(
        "project_export",
        _do_export_project_task,
        str(project.id),
        exp_type,
        effective_template,
        copy_type,
        include_pdf,
        company_profile_id,
        enable_watermark,
        watermark_text,
        allow_expired_certs,
        is_draft,
        expected_export_version,
        str(current_user.id),
        pass_task=True,
        owner_id=str(current_user.id),
        project_id=str(project.id),
        meta={
            "export_type": exp_type,
            "export_label": exp_label,
            "template": effective_template,
            "copy_type": copy_type,
            "is_draft": is_draft,
            "export_version": actual_export_version,
        },
    )
    return {
        "task_id": task.task_id,
        "task_type": "project_export",
        "status": task.status.value,
        "already_running": False,
        "is_draft": is_draft,
        "export_version": actual_export_version,
    }


@router.get("/{project_id}/export-task/{task_id}/download")
async def download_project_export_task(
    project_id: str,
    task_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """下载异步导出任务生成的 Word / PDF / 完整投标包文件。"""
    from urllib.parse import quote

    from fastapi.responses import FileResponse

    from core.settings import get_settings
    from core.task_manager import TaskStatus

    await load_project_with_access(db, project_id, current_user)
    task = TaskManager.instance().get_task(task_id)
    if (
        not task
        or task.task_type != "project_export"
        or str(task.project_id or "") != str(project_id)
    ):
        raise HTTPException(status_code=404, detail="导出任务不存在或无权访问")

    if task.status in (TaskStatus.PENDING, TaskStatus.RUNNING):
        raise HTTPException(status_code=409, detail="导出任务尚在进行中，请稍后下载")

    res = task.result if isinstance(task.result, dict) else {}
    if task.status != TaskStatus.COMPLETED or not res.get("success"):
        raise HTTPException(
            status_code=400,
            detail=str(res.get("error") or task.error or "导出任务未成功完成"),
        )

    raw_path = str(res.get("file_path") or "").strip()
    if not raw_path:
        raise HTTPException(status_code=404, detail="导出文件路径缺失")

    exports_root = get_settings().get_exports_dir().resolve()
    resolved_path = Path(raw_path).resolve()
    try:
        resolved_path.relative_to(exports_root)
    except ValueError:
        raise HTTPException(status_code=403, detail="非法导出文件路径")

    if not resolved_path.exists() or not resolved_path.is_file():
        raise HTTPException(status_code=404, detail="导出文件已过期或不存在，请重新导出")

    filename = str(res.get("filename") or resolved_path.name)
    media_type = str(res.get("media_type") or "application/octet-stream")
    headers: dict[str, str] = {
        "X-Export-Is-Draft": "true" if res.get("is_draft") else "false",
    }
    if res.get("export_id"):
        headers["X-Export-Id"] = str(res["export_id"])
    if res.get("export_version"):
        headers["X-Export-Version"] = str(res["export_version"])
    if res.get("generated_chapters"):
        headers["X-Generated-Chapters"] = str(res["generated_chapters"])
    extra_headers = res.get("extra_headers")
    if isinstance(extra_headers, dict):
        for hk, hv in extra_headers.items():
            headers[str(hk)] = str(hv)
    warnings = res.get("warnings")
    if isinstance(warnings, list) and warnings:
        headers["X-Format-Warning"] = quote("；".join(str(w) for w in warnings if w))

    return FileResponse(
        str(resolved_path),
        media_type=media_type,
        filename=filename,
        headers=headers,
    )


@router.get("/{project_id}/mandatory-extract")
async def get_mandatory_requirements(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """读取已持久化的全书实质性要求提取结果（存于 Analysis.dimensions['_mandatory_extract']）。"""
    project = await load_project_with_access(db, project_id, current_user)

    analysis_result = await db.execute(
        select(Analysis).where(Analysis.project_id == project.id)
    )
    analysis = analysis_result.scalar_one_or_none()
    saved = None
    if analysis and isinstance(analysis.dimensions, dict):
        raw = analysis.dimensions.get("_mandatory_extract")
        if isinstance(raw, dict) and raw:
            saved = raw

    return {
        "success": True,
        "has_data": bool(saved),
        "data": saved,
    }


async def _do_mandatory_extract(
    task,
    project_id: str,
    *,
    expected_tender_version: str | None = None,
) -> dict:
    """后台异步提取全书实质性要求：读阶段快照 expected_tender_version，LLM 完成后在独立写会话校验版本防串版写回。"""
    from services.check.skills._passage_matcher import extract_analysis_context
    from services.database import async_session
    from services.generate.skills.mandatory_req_extract_skill import MandatoryReqExtractSkill
    from services.interpret.persistence import (
        TENDER_VERSION_KEY,
        StaleTenderVersionError,
        load_project_tender_docs,
        resolve_current_tender_version,
        verify_tender_version,
    )

    session_factory = async_session()
    try:
        if task is not None and task.cancel_event.is_set():
            return {"success": False, "error": "任务已取消"}
        if task is not None:
            task.progress = 0.15
            task.progress_message = "正在读取招标文件与已有解读上下文..."

        # ── 阶段 1：短读快照招标正文、Analysis 与 expected_tender_version，随后释放连接 ──
        async with session_factory() as read_db:
            project = (
                await read_db.execute(
                    select(Project)
                    .where(Project.id == project_id)
                    .execution_options(populate_existing=True)
                )
            ).scalar_one_or_none()
            if not project:
                return {"success": False, "error": "项目不存在"}
            tender_docs = await load_project_tender_docs(
                read_db, str(project.id), populate_existing=True
            )
            live_version = resolve_current_tender_version(project, tender_docs)
            if expected_tender_version is not None and live_version != expected_tender_version:
                err_msg = (
                    f"招标附件版本已变更（期望 {expected_tender_version}，当前 {live_version}），"
                    "旧实质性要求提取任务结果已过期并丢弃"
                )
                if task is not None:
                    task.progress_message = err_msg
                return {
                    "success": False,
                    "stale": True,
                    "discarded": True,
                    "data": None,
                    "expected_tender_version": expected_tender_version,
                    "current_tender_version": live_version,
                    "error": err_msg,
                    "warnings": [],
                }
            target_version = expected_tender_version or live_version
            expected_doc_ids = [str(d.id) for d in tender_docs]
            tender_text = "\n\n".join(
                d.parsed_content for d in tender_docs if (d.parsed_content or "").strip()
            )
            if not tender_text:
                return {"success": False, "error": "请先解析招标文件"}
            analysis = (
                await read_db.execute(
                    select(Analysis)
                    .where(Analysis.project_id == project.id)
                    .execution_options(populate_existing=True)
                )
            ).scalar_one_or_none()
            analysis_ctx = extract_analysis_context(analysis)
            gateway = await get_agent_llm("interpret", read_db, fallback_gateway=get_llm_gateway())

        if task is not None and task.cancel_event.is_set():
            return {"success": False, "error": "任务已取消"}
        if task is not None:
            task.progress = 0.35
            task.progress_message = "正在提取招标文件 ★/▲ 实质性要求与废标红线..."

        # ── 阶段 2：无锁调用 LLM ──
        skill = MandatoryReqExtractSkill()
        ctx = SkillContext(
            project_id=project_id,
            db=None,
            llm=gateway,
            parameters={
                "document_text": tender_text,
                "analysis_context": analysis_ctx,
            },
        )
        skill_result = await skill.safe_execute(ctx)

        if task is not None and task.cancel_event.is_set():
            return {"success": False, "error": "任务已取消"}

        # ── 阶段 3：独立写会话校验 tender_version 未变后再重查最新 Analysis 合并提交 ──
        if skill_result.success and isinstance(skill_result.data, dict):
            if task is not None:
                task.progress = 0.88
                task.progress_message = "提取完成，正在核验招标文件版本并合并写入分析记录..."
            async with session_factory() as write_db:
                try:
                    await verify_tender_version(
                        write_db,
                        str(project_id),
                        target_version,
                        expected_doc_ids=expected_doc_ids,
                        require_tender_docs=True,
                        check_committed_snapshot=True,
                    )
                    fresh_analysis = (
                        await write_db.execute(
                            select(Analysis)
                            .where(Analysis.project_id == project_id)
                            .execution_options(populate_existing=True)
                        )
                    ).scalar_one_or_none()
                    if fresh_analysis is None:
                        fresh_analysis = Analysis(
                            project_id=project_id,
                            dimensions={
                                TENDER_VERSION_KEY: target_version,
                                "_mandatory_extract": skill_result.data,
                            },
                        )
                        write_db.add(fresh_analysis)
                    else:
                        dims = (
                            dict(fresh_analysis.dimensions or {})
                            if isinstance(fresh_analysis.dimensions, dict)
                            else {}
                        )
                        dims[TENDER_VERSION_KEY] = target_version
                        dims["_mandatory_extract"] = skill_result.data
                        fresh_analysis.dimensions = dims
                    await write_db.commit()
                except StaleTenderVersionError as stale_exc:
                    await write_db.rollback()
                    if task is not None:
                        task.progress_message = "招标附件已变更或删除，旧实质性要求提取结果已丢弃"
                    return {
                        "success": False,
                        "stale": True,
                        "discarded": True,
                        "data": None,
                        "expected_tender_version": target_version,
                        "current_tender_version": stale_exc.current_version,
                        "error": str(stale_exc),
                        "warnings": [],
                    }

        if task is not None:
            task.progress = 1.0
            task.progress_message = (
                "实质性要求提取完成" if skill_result.success else (skill_result.error or "提取失败")
            )
        return {
            "success": skill_result.success,
            "data": skill_result.data,
            "tender_version": target_version,
            "error": skill_result.error,
            "warnings": skill_result.warnings,
        }
    except asyncio.CancelledError:
        raise
    except Exception as e:
        logger.error(f"[实质性要求提取] 后台任务异常: {e}")
        return {"success": False, "error": str(e)}


@router.post("/{project_id}/mandatory-extract")
async def extract_mandatory_requirements(
    project_id: str,
    async_mode: bool = Query(False),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    project = await load_project_with_access(db, project_id, current_user)

    from services.check.skills._passage_matcher import extract_analysis_context
    from services.database import async_session as get_session_factory
    from services.generate.skills.mandatory_req_extract_skill import MandatoryReqExtractSkill
    from services.interpret.persistence import (
        TENDER_VERSION_KEY,
        StaleTenderVersionError,
        load_project_tender_docs,
        resolve_current_tender_version,
        verify_tender_version,
    )

    tender_docs = await load_project_tender_docs(db, str(project.id), populate_existing=True)
    tender_text = "\n\n".join(
        d.parsed_content for d in tender_docs if (d.parsed_content or "").strip()
    )
    if not tender_text:
        raise HTTPException(status_code=400, detail="请先解析招标文件")

    expected_tender_version = resolve_current_tender_version(project, tender_docs)
    expected_doc_ids = [str(d.id) for d in tender_docs]

    # 前置校验 interpret Agent 启用状态（若已停用立即返回 409）
    gateway = await get_agent_llm("interpret", db, fallback_gateway=get_llm_gateway())

    if async_mode:
        tm = TaskManager.instance()
        running = _running_mandatory_extract_task(project_id)
        if running is not None:
            running_ver = str((running.meta or {}).get("tender_version") or "").strip()
            if not running_ver or running_ver == expected_tender_version:
                return {
                    "task_id": running.task_id,
                    "task_type": "mandatory_extract",
                    "status": running.status.value,
                    "already_running": True,
                    "tender_version": expected_tender_version,
                }
            tm.cancel_task(running.task_id)

        task = await tm.submit(
            "mandatory_extract",
            _do_mandatory_extract,
            str(project_id),
            expected_tender_version=expected_tender_version,
            pass_task=True,
            owner_id=str(current_user.id),
            project_id=str(project_id),
            meta={"tender_version": expected_tender_version},
        )
        _MANDATORY_EXTRACT_TASKS[str(project_id)] = task.task_id
        return {
            "task_id": task.task_id,
            "task_type": "mandatory_extract",
            "status": task.status.value,
            "already_running": False,
            "tender_version": expected_tender_version,
        }

    analysis_result = await db.execute(
        select(Analysis).where(Analysis.project_id == project.id)
    )
    analysis = analysis_result.scalar_one_or_none()
    analysis_ctx = extract_analysis_context(analysis)

    # 释放短读事务后再调用 LLM，避免跨 LLM 持锁
    await db.rollback()

    skill = MandatoryReqExtractSkill()
    ctx = SkillContext(
        project_id=project_id,
        db=None,
        llm=gateway,
        parameters={
            "document_text": tender_text,
            "analysis_context": analysis_ctx,
        },
    )
    skill_result = await skill.safe_execute(ctx)

    if skill_result.success and isinstance(skill_result.data, dict):
        async with get_session_factory()() as write_db:
            try:
                await verify_tender_version(
                    write_db,
                    str(project_id),
                    expected_tender_version,
                    expected_doc_ids=expected_doc_ids,
                    require_tender_docs=True,
                    check_committed_snapshot=True,
                )
                fresh_analysis = (
                    await write_db.execute(
                        select(Analysis)
                        .where(Analysis.project_id == project_id)
                        .execution_options(populate_existing=True)
                    )
                ).scalar_one_or_none()
                if fresh_analysis is None:
                    fresh_analysis = Analysis(
                        project_id=project_id,
                        dimensions={
                            TENDER_VERSION_KEY: expected_tender_version,
                            "_mandatory_extract": skill_result.data,
                        },
                    )
                    write_db.add(fresh_analysis)
                else:
                    dims = (
                        dict(fresh_analysis.dimensions or {})
                        if isinstance(fresh_analysis.dimensions, dict)
                        else {}
                    )
                    dims[TENDER_VERSION_KEY] = expected_tender_version
                    dims["_mandatory_extract"] = skill_result.data
                    fresh_analysis.dimensions = dims
                await write_db.commit()
            except StaleTenderVersionError as stale_exc:
                await write_db.rollback()
                raise HTTPException(
                    status_code=409,
                    detail=str(stale_exc),
                ) from stale_exc

    return {
        "success": skill_result.success,
        "data": skill_result.data,
        "tender_version": expected_tender_version,
        "error": skill_result.error,
        "warnings": skill_result.warnings,
    }
