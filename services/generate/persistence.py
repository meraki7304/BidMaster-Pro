from __future__ import annotations

import re
from collections import defaultdict
from datetime import datetime
from typing import Any
from uuid import uuid4

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from services.models import Chapter, Outline, Project, ProjectStatus


async def reconcile_project_status_after_chapter_change(
    db: AsyncSession,
    project: Project | None,
) -> None:
    """章节正文清零、转草稿或删章后，若非空非 partial 章节数降为 0，自动回退项目状态。"""
    if project is None:
        return
    cur_status = project.status.value if isinstance(project.status, ProjectStatus) else str(project.status or "")
    if cur_status not in (
        ProjectStatus.GENERATING.value,
        ProjectStatus.CHECKING.value,
        ProjectStatus.FORMATTING.value,
        ProjectStatus.COMPLETED.value,
    ):
        return

    chapters = (
        await db.execute(select(Chapter).where(Chapter.project_id == project.id))
    ).scalars().all()
    has_completed_body = any(
        bool((ch.content or "").strip()) and (ch.status or "") != "partial"
        for ch in chapters
    )
    if has_completed_body:
        return

    outline = (
        await db.execute(select(Outline).where(Outline.project_id == project.id))
    ).scalar_one_or_none()
    has_outline_tree = bool(outline and isinstance(outline.tree, dict) and outline.tree.get("chapters"))
    if has_outline_tree or len(chapters) > 0:
        project.status = ProjectStatus.OUTLINING.value
    else:
        project.status = ProjectStatus.INTERPRETING.value
    await db.flush()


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
    *,
    match_by_node_id: bool = False,
    prev_chapter_node_ids: dict[str, str] | None = None,
) -> list[Chapter]:
    """把大纲的一级章节落库到 chapters 表，并写入 Outline.score_mapping['chapters'][chapter_id]。

    两阶段安全匹配：
    1. 第一遍按标题队列（defaultdict(list) + pop(0)）精确匹配保留，消除同名节点覆盖与幽灵章节；
    2. 第二遍当 match_by_node_id=True 时，按旧 node_id 匹配剩余章节并原地更新标题，保留正文/版本/补充说明/配图；
    3. 新章节新建记录，最终确认删除的旧章节同步清理 project.config 孤儿元数据与磁盘配图。
    - 只 flush 不 commit。
    """
    result = await db.execute(
        select(Chapter)
        .where(Chapter.project_id == project_id)
        .order_by(Chapter.sort_order.asc(), Chapter.created_at.asc())
    )
    existing_chapters = list(result.scalars().all())

    remaining_by_title: dict[str, list[Chapter]] = defaultdict(list)
    remaining_by_node_id: dict[str, list[Chapter]] = defaultdict(list)
    node_id_lookup = prev_chapter_node_ids or {}
    for ch in existing_chapters:
        remaining_by_title[(ch.title or "").strip()].append(ch)
        old_nid = str(node_id_lookup.get(str(ch.id)) or "").strip()
        if old_nid:
            remaining_by_node_id[old_nid].append(ch)

    raw_chapters = outline_data.get("chapters", []) if isinstance(outline_data, dict) else []
    valid_nodes = [node for node in (raw_chapters or []) if isinstance(node, dict)]

    matched_ch_ids: set[str] = set()
    assignments: list[Chapter | None] = [None] * len(valid_nodes)

    # 第一遍：按标题队列精确匹配保留
    for i, node in enumerate(valid_nodes):
        title = (node.get("title") or f"章节 {i + 1}").strip()
        queue = remaining_by_title.get(title)
        while queue:
            cand = queue.pop(0)
            if str(cand.id) not in matched_ch_ids:
                assignments[i] = cand
                matched_ch_ids.add(str(cand.id))
                break

    # 第二遍：手动编辑大纲时，按旧 node_id 匹配剩余章节并原地更新标题（保留正文/版本/补充说明/配图）
    if match_by_node_id and node_id_lookup:
        for i, node in enumerate(valid_nodes):
            if assignments[i] is not None:
                continue
            nid = str(node.get("id") or "").strip()
            if not nid:
                continue
            queue = remaining_by_node_id.get(nid)
            while queue:
                cand = queue.pop(0)
                if str(cand.id) not in matched_ch_ids:
                    assignments[i] = cand
                    matched_ch_ids.add(str(cand.id))
                    break

    synced_chapters: list[tuple[Chapter, dict]] = []
    for i, node in enumerate(valid_nodes):
        title = (node.get("title") or f"章节 {i + 1}").strip()
        ch = assignments[i]
        if ch is not None:
            ch.title = title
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

    removed_ids: list[str] = []
    for ch in existing_chapters:
        if str(ch.id) not in matched_ch_ids:
            removed_ids.append(str(ch.id))
            await db.delete(ch)

    if removed_ids:
        project_obj = (
            await db.execute(select(Project).where(Project.id == project_id))
        ).scalar_one_or_none()
        if project_obj is not None and isinstance(project_obj.config, dict):
            cfg = dict(project_obj.config)
            changed = False
            for map_key in ("chapter_supplements", "chapter_revision_history", "chapter_versions"):
                raw_map = cfg.get(map_key)
                if isinstance(raw_map, dict):
                    new_map = dict(raw_map)
                    removed_any = False
                    for cid in removed_ids:
                        if cid in new_map:
                            new_map.pop(cid, None)
                            removed_any = True
                    if removed_any:
                        cfg[map_key] = new_map
                        changed = True
            if changed:
                project_obj.config = cfg

        try:
            from core.settings import get_settings

            ill_dir = get_settings().get_projects_dir() / str(project_id) / "illustrations"
            for cid in removed_ids:
                ill_path = ill_dir / f"{cid}.png"
                if ill_path.is_file():
                    ill_path.unlink(missing_ok=True)
        except Exception:
            pass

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
    match_by_node_id: bool = False,
) -> Outline:
    """创建或更新项目大纲并同步 chapters 表与文件系统闸门（只 flush 不 commit）。"""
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

    # 覆写 existing.score_mapping 前先提取旧 chapter_id -> node_id 映射供安全匹配重命名章节
    prev_chapter_node_ids: dict[str, str] = {}
    if existing and isinstance(existing.score_mapping, dict):
        old_ch_map = existing.score_mapping.get("chapters")
        if isinstance(old_ch_map, dict):
            for cid, meta in old_ch_map.items():
                if isinstance(meta, dict):
                    old_nid = str(meta.get("node_id") or "").strip()
                    if old_nid:
                        prev_chapter_node_ids[str(cid)] = old_nid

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
    await sync_chapters_from_outline(
        db,
        pid,
        outline,
        tree_copy,
        match_by_node_id=match_by_node_id,
        prev_chapter_node_ids=prev_chapter_node_ids,
    )

    # 大纲变更时同步重置文件系统 outline_review 闸门，与 outline.reviewed=False 保持一致
    try:
        from core.agent_engine.gate_keeper import GateKeeper

        GateKeeper().reset(str(pid), "outline_review")
    except Exception:
        pass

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
    else:
        await reconcile_project_status_after_chapter_change(db, project)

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

    from services.generate.skills.content_gen_skill import strip_leaked_selfcheck

    new_content = strip_leaked_selfcheck(str(content or ""))
    normalized_content = new_content if new_content.strip() else ""
    old_content = strip_leaked_selfcheck(chapter.content or "")
    if project is not None and old_content.strip() and old_content.strip() != normalized_content.strip():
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

    chapter.content = normalized_content
    chapter.mode = mode
    chapter.word_count = len(normalized_content.strip())
    chapter.status = status if normalized_content else "pending"

    if project is not None and normalized_content and chapter.status != "partial" and project.status in (
        ProjectStatus.CREATED.value,
        ProjectStatus.INTERPRETING.value,
        ProjectStatus.ANALYZING.value,
        ProjectStatus.OUTLINING.value,
    ):
        project.status = ProjectStatus.GENERATING.value

    await db.flush()
    if not normalized_content or chapter.status in ("pending", "partial"):
        await reconcile_project_status_after_chapter_change(db, project)
    return chapter
