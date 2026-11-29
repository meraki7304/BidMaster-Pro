from __future__ import annotations

import re
from datetime import datetime
from typing import Any
from uuid import uuid4

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from services.models import Chapter, Outline, Project, ProjectStatus


def get_chapter_versions(project: Project | None, chapter_id: str) -> list[dict]:
    """读取章节历史版本快照（最新在前，最多 5 版）。"""
    if not project or not isinstance(project.config, dict):
        return []
    raw_map = project.config.get("chapter_versions")
    if not isinstance(raw_map, dict):
        return []
    items = raw_map.get(chapter_id)
    if not isinstance(items, list):
        return []
    result: list[dict] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        content = str(item.get("content") or "")
        if not content.strip():
            continue
        result.append({
            "id": str(item.get("id") or ""),
            "content": content,
            "preview": str(item.get("preview") or re.sub(r"\s+", " ", content.strip())[:140]),
            "word_count": int(
                item.get("word_count")
                if item.get("word_count") is not None
                else len(content.strip())
            ),
            "source": str(item.get("source") or "manual_edit"),
            "note": str(item.get("note") or ""),
            "created_at": str(item.get("created_at") or ""),
        })
    return result


def set_chapter_versions(project: Project, chapter_id: str, items: list[dict]) -> list[dict]:
    """持久化章节历史版本快照（上限 5 版），重新赋值 Project.config 触发 JSON 脏追踪。"""
    cfg = dict(project.config or {}) if isinstance(project.config, dict) else {}
    raw_map = cfg.get("chapter_versions")
    ver_map = dict(raw_map) if isinstance(raw_map, dict) else {}
    cleaned = [dict(x) for x in items[:5]]
    ver_map[chapter_id] = cleaned
    cfg["chapter_versions"] = ver_map
    project.config = cfg
    return cleaned


def push_chapter_version(
    project: Project,
    chapter_id: str,
    content: str,
    source: str,
    note: str = "",
) -> list[dict]:
    """压入一条新的章节版本快照（头部插入，去重顶部相同正文，最多保留 5 版）。"""
    text = str(content or "")
    if not text.strip():
        return get_chapter_versions(project, chapter_id)
    versions = get_chapter_versions(project, chapter_id)
    if versions and versions[0].get("content", "").strip() == text.strip():
        return versions
    snap = {
        "id": f"ver_{uuid4().hex[:10]}",
        "content": text,
        "preview": re.sub(r"\s+", " ", text.strip())[:140],
        "word_count": len(text.strip()),
        "source": source,
        "note": note,
        "created_at": datetime.now().isoformat(timespec="seconds"),
    }
    return set_chapter_versions(project, chapter_id, [snap] + versions[:4])


async def sync_chapters_from_outline(
    db: AsyncSession,
    project_id: str,
    outline: Outline,
    outline_data: dict,
) -> list[Chapter]:
    """把大纲的一级章节落库到 chapters 表，并写入 Outline.score_mapping['chapters'][chapter_id]。

    - 按标题匹配已有章节：命中则保留（已生成的正文不丢失），只更新排序和关联；
    - 新章节新建记录；
    - 不在新大纲中的旧章节删除（结构已重排）。
    - 只 flush 不 commit。
    """
    result = await db.execute(select(Chapter).where(Chapter.project_id == project_id))
    existing = {ch.title.strip(): ch for ch in result.scalars().all()}

    seen_titles: set[str] = set()
    synced_chapters: list[tuple[Chapter, dict]] = []
    raw_chapters = outline_data.get("chapters", []) if isinstance(outline_data, dict) else []

    for i, node in enumerate(raw_chapters or []):
        if not isinstance(node, dict):
            continue
        title = (node.get("title") or f"章节 {i + 1}").strip()
        seen_titles.add(title)
        ch = existing.get(title)
        if ch:
            ch.sort_order = i
            ch.outline_id = outline.id
        else:
            ch = Chapter(
                project_id=project_id,
                outline_id=outline.id,
                title=title,
                sort_order=i,
                status="pending",
            )
            db.add(ch)
        synced_chapters.append((ch, node))

    for title, ch in existing.items():
        if title not in seen_titles:
            await db.delete(ch)

    await db.flush()

    # 将章节 ID -> 节点元信息（node_id/chapter_type/score_mapping/req_mapping/target_words）
    # 写入 Outline.score_mapping["chapters"][chapter_id]（免迁移）
    chapter_meta_map: dict[str, dict[str, Any]] = {}
    for ch, node in synced_chapters:
        meta: dict[str, Any] = {
            "node_id": str(node.get("id") or ""),
            "title": ch.title,
        }
        if node.get("chapter_type"):
            meta["chapter_type"] = str(node["chapter_type"])
        if isinstance(node.get("score_mapping"), list):
            meta["score_mapping"] = list(node["score_mapping"])
        if isinstance(node.get("req_mapping"), list):
            meta["req_mapping"] = list(node["req_mapping"])
        if node.get("target_words") is not None:
            meta["target_words"] = node["target_words"]
        chapter_meta_map[str(ch.id)] = meta

    sm = dict(outline.score_mapping) if isinstance(outline.score_mapping, dict) else {}
    sm["chapters"] = chapter_meta_map
    outline.score_mapping = sm

    await db.flush()
    return [ch for ch, _ in synced_chapters]


async def upsert_outline(
    db: AsyncSession,
    pid: str,
    tree: dict,
    *,
    mode: str = "aligned",
    score_mapping: dict | None = None,
) -> Outline:
    """创建或更新项目大纲并同步 chapters 表（只 flush 不 commit）。"""
    tree_copy = dict(tree) if isinstance(tree, dict) else {"chapters": []}
    if score_mapping is not None:
        sm_copy = dict(score_mapping)
    elif isinstance(tree_copy.get("score_mapping"), dict):
        sm_copy = dict(tree_copy["score_mapping"])
    else:
        sm_copy = {}

    existing = (
        await db.execute(select(Outline).where(Outline.project_id == pid))
    ).scalar_one_or_none()
    if existing:
        existing.mode = mode
        existing.tree = tree_copy
        existing.score_mapping = sm_copy
        existing.reviewed = False
        outline = existing
    else:
        outline = Outline(
            project_id=pid,
            mode=mode,
            tree=tree_copy,
            score_mapping=sm_copy,
            reviewed=False,
        )
        db.add(outline)

    await db.flush()
    await sync_chapters_from_outline(db, pid, outline, tree_copy)

    project = (
        await db.execute(select(Project).where(Project.id == pid))
    ).scalar_one_or_none()
    if project and project.status in (
        ProjectStatus.CREATED.value,
        ProjectStatus.INTERPRETING.value,
        ProjectStatus.ANALYZING.value,
    ):
        project.status = ProjectStatus.OUTLINING.value
        await db.flush()

    return outline


async def save_chapter_content(
    db: AsyncSession,
    pid: str,
    cid: str,
    content: str,
    *,
    mode: str = "A",
    status: str = "generated",
    source: str = "ai_generate",
    note: str = "",
) -> Chapter | None:
    """保存章节正文并自动保留历史版本快照（只 flush 不 commit）。"""
    chapter = (
        await db.execute(
            select(Chapter).where(Chapter.id == cid, Chapter.project_id == pid)
        )
    ).scalar_one_or_none()
    if chapter is None:
        return None

    project = (
        await db.execute(select(Project).where(Project.id == pid))
    ).scalar_one_or_none()

    new_content = str(content or "")
    old_content = chapter.content or ""
    if project is not None and old_content.strip() and old_content.strip() != new_content.strip():
        default_note = note or (
            "手动修改前版本"
            if source == "manual_edit"
            else ("重写前备份" if source == "ai_rewrite" else "重新生成前备份")
        )
        push_chapter_version(
            project,
            chapter.id,
            old_content,
            source=source,
            note=default_note,
        )

    chapter.content = new_content
    chapter.mode = mode
    chapter.word_count = len(new_content.strip())
    chapter.status = status if new_content.strip() else "pending"

    if project is not None and new_content.strip() and project.status in (
        ProjectStatus.CREATED.value,
        ProjectStatus.INTERPRETING.value,
        ProjectStatus.ANALYZING.value,
        ProjectStatus.OUTLINING.value,
    ):
        project.status = ProjectStatus.GENERATING.value

    await db.flush()
    return chapter
