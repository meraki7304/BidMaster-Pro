from __future__ import annotations

import copy
import json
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


MAX_OUTLINE_VERSIONS = 20
_VALID_OUTLINE_VERSION_SOURCES = (
    "manual_save",
    "ai_generate",
    "ai_rewrite",
    "template",
    "restore_backup",
)


def _canonicalize_outline_node_for_fp(node: Any) -> dict[str, Any] | None:
    if not isinstance(node, dict):
        return None
    out: dict[str, Any] = {
        "id": _normalize_node_id(node.get("id")),
        "title": str(node.get("title") or "").strip(),
        "level": int(node.get("level") or 1),
    }
    for key in (
        "chapter_type",
        "target_words",
        "page_target",
        "format_locked",
        "is_volume",
        "description",
        "attachment_code",
        "score_mapping",
        "req_mapping",
    ):
        val = node.get(key)
        if val is not None and val != "" and val != []:
            out[key] = val
    raw_children = node.get("children")
    if isinstance(raw_children, list) and raw_children:
        children = [
            c for c in (_canonicalize_outline_node_for_fp(child) for child in raw_children) if c is not None
        ]
        if children:
            out["children"] = children
    return out


def _outline_tree_fingerprint(tree: dict | None, mode: str = "") -> str:
    """计算大纲树的结构内容指纹，用于判断两次大纲是否存在实质变化（忽略 coverage 等派生字段）。"""
    if not isinstance(tree, dict):
        return ""
    raw_chapters = tree.get("chapters")
    if not isinstance(raw_chapters, list) or not raw_chapters:
        return ""
    canon_chapters = [
        c for c in (_canonicalize_outline_node_for_fp(ch) for ch in raw_chapters) if c is not None
    ]
    if not canon_chapters:
        return ""
    payload = {
        "mode": str(mode or "").strip(),
        "chapters": canon_chapters,
    }
    return json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def _extract_outline_chapter_titles(tree: dict | None, limit: int = 12) -> list[str]:
    if not isinstance(tree, dict):
        return []
    raw_chapters = tree.get("chapters")
    if not isinstance(raw_chapters, list):
        return []
    titles: list[str] = []
    for ch in raw_chapters[:limit]:
        if isinstance(ch, dict):
            title = str(ch.get("title") or "").strip()
            if title:
                titles.append(title)
    return titles


def get_outline_versions(project: Project | None) -> list[dict[str, Any]]:
    """读取项目大纲历史版本快照（最新在前，最多保留 20 版）。"""
    if not project or not isinstance(project.config, dict):
        return []
    raw_list = project.config.get("outline_versions")
    if not isinstance(raw_list, list):
        return []
    result: list[dict[str, Any]] = []
    for item in raw_list:
        if not isinstance(item, dict):
            continue
        tree = item.get("tree")
        if not isinstance(tree, dict) or not isinstance(tree.get("chapters"), list) or not tree["chapters"]:
            continue
        vid = str(item.get("version_id") or item.get("id") or "").strip()
        if not vid:
            continue
        chapters = [c for c in tree.get("chapters", []) if isinstance(c, dict)]
        result.append({
            "version_id": vid,
            "tree": copy.deepcopy(tree),
            "mode": str(item.get("mode") or "aligned"),
            "score_mapping": copy.deepcopy(item.get("score_mapping")) if isinstance(item.get("score_mapping"), dict) else {},
            "source": str(item.get("source") or "manual_save"),
            "note": str(item.get("note") or ""),
            "chapters_count": int(
                item.get("chapters_count")
                if item.get("chapters_count") is not None
                else len(chapters)
            ),
            "chapter_titles": _extract_outline_chapter_titles(tree),
            "created_at": str(item.get("created_at") or ""),
        })
    return result[:MAX_OUTLINE_VERSIONS]


def set_outline_versions(project: Project, items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """持久化大纲历史版本快照（上限 20 版），重新赋值 Project.config 触发 JSON 脏追踪。"""
    cfg = dict(project.config or {}) if isinstance(project.config, dict) else {}
    cleaned: list[dict[str, Any]] = []
    for item in items[:MAX_OUTLINE_VERSIONS]:
        if not isinstance(item, dict):
            continue
        tree = item.get("tree")
        if not isinstance(tree, dict) or not isinstance(tree.get("chapters"), list) or not tree["chapters"]:
            continue
        entry = {
            "version_id": str(item.get("version_id") or item.get("id") or f"olver_{uuid4().hex[:10]}"),
            "tree": copy.deepcopy(tree),
            "mode": str(item.get("mode") or "aligned"),
            "score_mapping": copy.deepcopy(item.get("score_mapping")) if isinstance(item.get("score_mapping"), dict) else {},
            "source": str(item.get("source") or "manual_save"),
            "note": str(item.get("note") or ""),
            "chapters_count": int(
                item.get("chapters_count")
                if item.get("chapters_count") is not None
                else len([c for c in tree.get("chapters", []) if isinstance(c, dict)])
            ),
            "created_at": str(item.get("created_at") or datetime.now().isoformat(timespec="seconds")),
        }
        cleaned.append(entry)
    cfg["outline_versions"] = cleaned
    project.config = cfg
    return get_outline_versions(project)


def push_outline_version(
    project: Project,
    tree: dict | None,
    *,
    mode: str = "aligned",
    score_mapping: dict | None = None,
    source: str = "manual_save",
    note: str = "",
) -> list[dict[str, Any]]:
    """压入一条新的大纲历史版本快照（头部插入，顶部同指纹去重，最多保留 20 版）。"""
    if not isinstance(tree, dict) or not isinstance(tree.get("chapters"), list) or not tree["chapters"]:
        return get_outline_versions(project)
    new_fp = _outline_tree_fingerprint(tree, mode)
    if not new_fp:
        return get_outline_versions(project)

    versions = get_outline_versions(project)
    if versions:
        top = versions[0]
        top_fp = _outline_tree_fingerprint(top.get("tree"), str(top.get("mode") or ""))
        if top_fp == new_fp:
            return versions

    clean_source = source if source in _VALID_OUTLINE_VERSION_SOURCES else "manual_save"
    chapters = [c for c in tree.get("chapters", []) if isinstance(c, dict)]
    snap = {
        "version_id": f"olver_{uuid4().hex[:10]}",
        "tree": copy.deepcopy(tree),
        "mode": str(mode or "aligned"),
        "score_mapping": copy.deepcopy(score_mapping) if isinstance(score_mapping, dict) else {},
        "source": clean_source,
        "note": str(note or ""),
        "chapters_count": len(chapters),
        "created_at": datetime.now().isoformat(timespec="seconds"),
    }
    return set_outline_versions(project, [snap] + versions[: MAX_OUTLINE_VERSIONS - 1])


_POSITIONAL_NODE_ID_RE = re.compile(r"^\d+(?:\.\d+)*$")


def _normalize_node_id(raw_id: Any) -> str:
    """规范化大纲节点 ID；空串/None/'null'/'none'/'undefined' 视为缺失 ID。"""
    if raw_id is None:
        return ""
    nid = str(raw_id).strip()
    if not nid or nid.lower() in ("null", "none", "undefined"):
        return ""
    return nid


def _is_positional_node_id(nid: str) -> bool:
    """判断节点 ID 是否为 AI 生成的纯位置序号（如 '1'、'2'、'1.1'、'2.3.1'）。"""
    return bool(nid and _POSITIONAL_NODE_ID_RE.fullmatch(nid))


def _extract_prev_chapter_node_ids(outline: Outline | None) -> dict[str, str]:
    """从 Outline.score_mapping['chapters'] 提取旧 chapter_id -> node_id 映射。"""
    mapping: dict[str, str] = {}
    if outline is None or not isinstance(outline.score_mapping, dict):
        return mapping
    old_ch_map = outline.score_mapping.get("chapters")
    if not isinstance(old_ch_map, dict):
        return mapping
    for cid, meta in old_ch_map.items():
        if isinstance(meta, dict):
            old_nid = _normalize_node_id(meta.get("node_id"))
            if old_nid:
                mapping[str(cid)] = old_nid
    return mapping


def _generate_unique_node_id(used_ids: set[str]) -> str:
    """生成不与 used_ids 冲突的稳定节点 ID。"""
    while True:
        cand = f"node_{uuid4().hex[:12]}"
        if cand not in used_ids:
            used_ids.add(cand)
            return cand


def _ensure_tree_node_ids(
    nodes: list[dict],
    *,
    reserved_ids: set[str] | None = None,
    replace_positional_ids: bool = False,
) -> tuple[list[dict], dict[str, str]]:
    """深拷贝大纲节点树并为缺失/重复（及可选纯位置序号）顶层及子级节点补齐稳定唯一 id。

    顶层节点先锁定唯一 ID（保护与 chapters 表绑定的顶层 node_id 不被子级节点抢占），
    再递归为各层子级节点补齐缺失或重复的 ID，且避开 reserved_ids（如已删旧节点 ID）。
    返回 (normalized_nodes, top_id_remap)，其中 top_id_remap 记录被替换的唯一顶层旧 ID -> 新稳定 ID。
    """
    used_ids: set[str] = set(reserved_ids or ())

    def _collect_declared(items: list[Any]) -> None:
        for item in items:
            if not isinstance(item, dict):
                continue
            nid = _normalize_node_id(item.get("id"))
            if nid:
                used_ids.add(nid)
            children = item.get("children")
            if isinstance(children, list) and children:
                _collect_declared(children)

    _collect_declared(nodes)

    top_raw_counts: dict[str, int] = defaultdict(int)
    for item in nodes:
        if isinstance(item, dict):
            rnid = _normalize_node_id(item.get("id"))
            if rnid:
                top_raw_counts[rnid] += 1

    seen_in_tree: set[str] = set()
    top_clones: list[dict] = []
    top_id_remap: dict[str, str] = {}
    for item in nodes:
        if not isinstance(item, dict):
            continue
        node_copy = dict(item)
        orig_nid = _normalize_node_id(node_copy.get("id"))
        should_replace = (
            not orig_nid
            or orig_nid in seen_in_tree
            or (replace_positional_ids and _is_positional_node_id(orig_nid))
        )
        nid = _generate_unique_node_id(used_ids) if should_replace else orig_nid
        if should_replace and orig_nid and top_raw_counts.get(orig_nid) == 1:
            top_id_remap[orig_nid] = nid
        seen_in_tree.add(nid)
        used_ids.add(nid)
        node_copy["id"] = nid
        top_clones.append(node_copy)

    def _clone_children(items: list[Any]) -> list[dict]:
        fixed: list[dict] = []
        for item in items:
            if not isinstance(item, dict):
                continue
            child_copy = dict(item)
            cid = _normalize_node_id(child_copy.get("id"))
            if not cid or cid in seen_in_tree or (replace_positional_ids and _is_positional_node_id(cid)):
                cid = _generate_unique_node_id(used_ids)
            seen_in_tree.add(cid)
            used_ids.add(cid)
            child_copy["id"] = cid
            raw_grand = child_copy.get("children")
            if isinstance(raw_grand, list):
                child_copy["children"] = _clone_children(raw_grand)
            fixed.append(child_copy)
        return fixed

    for top_node in top_clones:
        raw_children = top_node.get("children")
        if isinstance(raw_children, list):
            top_node["children"] = _clone_children(raw_children)

    return top_clones, top_id_remap


def _remap_score_mapping_node_ids(
    raw_map: dict[str, Any],
    id_remap: dict[str, str],
) -> dict[str, Any]:
    """将 score_mapping 顶层（除 chapters 元信息外）指向旧位置序号的字符串值同步更新为新稳定节点 ID。"""
    if not id_remap:
        return dict(raw_map)
    remapped: dict[str, Any] = {}
    for k, v in raw_map.items():
        if k != "chapters" and isinstance(v, str) and v in id_remap:
            remapped[k] = id_remap[v]
        else:
            remapped[k] = v
    return remapped


async def sync_chapters_from_outline(
    db: AsyncSession,
    project_id: str,
    outline: Outline,
    outline_data: dict,
    *,
    match_by_node_id: bool = True,
    prev_chapter_node_ids: dict[str, str] | None = None,
) -> list[Chapter]:
    """把大纲的一级章节落库到 chapters 表，并写入 Outline.score_mapping['chapters'][chapter_id]。

    匹配与迁移策略：
    - 当 match_by_node_id=True（手动编辑大纲或直调入口默认）：稳定节点 ID 绝对优先
      1. 未显式传入 prev_chapter_node_ids 时，自动从 outline.score_mapping['chapters'] 提取旧映射；
      2. 第一遍：凡是新大纲节点带非空 id，只允许与 prev_chapter_node_ids 中拥有相同 old_nid 的既有 Chapter 匹配，
         原地更新 title/sort_order（正文/历史版本/补充说明/修改建议/磁盘配图严格跟对节点 ID）；
         - 拥有 old_nid 但未出现在新大纲中的既有 Chapter 绝不降级标题匹配，走删除与元数据/配图清理流程；
         - 带非空 id 但不在旧映射中的新节点绝不按标题匹配旧章节，必须新建空白 pending 章节；
      3. 第二遍：仅当既有 Chapter 确实没有 old_nid 且新节点也确实没有 id 时，走保守历史标题队列匹配；
      4. 同步完成前为整棵大纲树缺失/重复的顶层及子级节点补齐稳定唯一 id，回写 outline.tree 与 score_mapping['chapters']。
    - 当 match_by_node_id=False（AI 全新生成或按意见重写大纲，如 upsert_outline 默认）：
      1. 绝不把 AI 产出的位置序号（'1'、'2' 等）当作跨轮次稳定 node_id 匹配旧章节；
      2. 仅对新旧大纲中均唯一出现的标题做保守保留，其余新建空白 pending 章节，未保留旧章节彻底清理；
      3. 为落库大纲节点统一分配全新稳定 node_<hex> UUID 替代裸数字位置序号，避免后续编辑与位置序号混淆。
    - 只 flush 不 commit。
    """
    result = await db.execute(
        select(Chapter)
        .where(Chapter.project_id == project_id)
        .order_by(Chapter.sort_order.asc(), Chapter.created_at.asc())
    )
    existing_chapters = list(result.scalars().all())

    raw_lookup = (
        _extract_prev_chapter_node_ids(outline)
        if prev_chapter_node_ids is None
        else prev_chapter_node_ids
    )
    node_id_lookup: dict[str, str] = {}
    for cid, raw_nid in (raw_lookup or {}).items():
        clean_nid = _normalize_node_id(raw_nid)
        if clean_nid:
            node_id_lookup[str(cid)] = clean_nid

    raw_chapters = outline_data.get("chapters", []) if isinstance(outline_data, dict) else []
    valid_nodes = [node for node in (raw_chapters or []) if isinstance(node, dict)]
    raw_nids = [_normalize_node_id(node.get("id")) for node in valid_nodes]

    matched_ch_ids: set[str] = set()
    assignments: list[Chapter | None] = [None] * len(valid_nodes)

    if match_by_node_id:
        remaining_by_node_id: dict[str, list[Chapter]] = defaultdict(list)
        legacy_without_id_by_title: dict[str, list[Chapter]] = defaultdict(list)
        for ch in existing_chapters:
            old_nid = node_id_lookup.get(str(ch.id), "")
            if old_nid:
                # 已绑定稳定 node_id 的章节绝不进入无 ID 历史标题池（防止删后同名复活或互换串绑）
                remaining_by_node_id[old_nid].append(ch)
            else:
                legacy_without_id_by_title[(ch.title or "").strip()].append(ch)

        # 第一遍：稳定节点 ID 绝对优先（仅匹配相同 old_nid 的既有 Chapter）
        if remaining_by_node_id:
            for i, nid in enumerate(raw_nids):
                if not nid:
                    continue
                queue = remaining_by_node_id.get(nid)
                while queue:
                    cand = queue.pop(0)
                    if str(cand.id) not in matched_ch_ids:
                        assignments[i] = cand
                        matched_ch_ids.add(str(cand.id))
                        break

        # 第二遍：仅对“旧 Chapter 无 old_nid 且新节点无 id”的历史节点做保守标题兼容匹配
        if legacy_without_id_by_title:
            for i, node in enumerate(valid_nodes):
                if assignments[i] is not None or raw_nids[i]:
                    continue
                title = (node.get("title") or f"章节 {i + 1}").strip()
                queue = legacy_without_id_by_title.get(title)
                while queue:
                    cand = queue.pop(0)
                    if str(cand.id) not in matched_ch_ids:
                        assignments[i] = cand
                        matched_ch_ids.add(str(cand.id))
                        break
    else:
        # AI 全新生成/重写大纲模式：绝不按位置序号匹配旧章节，仅对新旧均唯一的标题做保守保留
        existing_by_title: dict[str, list[Chapter]] = defaultdict(list)
        for ch in existing_chapters:
            existing_by_title[(ch.title or "").strip()].append(ch)

        new_title_counts: dict[str, int] = defaultdict(int)
        node_titles: list[str] = []
        for i, node in enumerate(valid_nodes):
            title = (node.get("title") or f"章节 {i + 1}").strip()
            node_titles.append(title)
            new_title_counts[title] += 1

        for i, title in enumerate(node_titles):
            if not title or new_title_counts[title] != 1:
                continue
            cands = existing_by_title.get(title)
            if cands and len(cands) == 1 and str(cands[0].id) not in matched_ch_ids:
                assignments[i] = cands[0]
                matched_ch_ids.add(str(cands[0].id))

    # 为大纲树中缺失/重复（及 AI 模式下裸数字位置序号）顶层及子级节点补齐稳定唯一 id，并回写 outline.tree
    normalized_nodes, top_id_remap = _ensure_tree_node_ids(
        valid_nodes,
        reserved_ids=set(node_id_lookup.values()),
        replace_positional_ids=not match_by_node_id,
    )
    if isinstance(outline_data, dict):
        updated_tree = dict(outline_data)
    elif isinstance(outline.tree, dict):
        updated_tree = dict(outline.tree)
    else:
        updated_tree = {}
    updated_tree["chapters"] = normalized_nodes
    if top_id_remap and isinstance(updated_tree.get("score_mapping"), dict):
        updated_tree["score_mapping"] = _remap_score_mapping_node_ids(
            updated_tree["score_mapping"],
            top_id_remap,
        )
    outline.tree = updated_tree

    synced_chapters: list[tuple[Chapter, dict]] = []
    for i, node in enumerate(normalized_nodes):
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
            "node_id": _normalize_node_id(node.get("id")),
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

    sm = (
        _remap_score_mapping_node_ids(outline.score_mapping, top_id_remap)
        if isinstance(outline.score_mapping, dict)
        else {}
    )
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
    version_source: str = "manual_save",
    version_note: str = "",
    record_version: bool = True,
) -> Outline:
    """创建或更新项目大纲并同步 chapters 表与文件系统闸门（只 flush 不 commit）。

    当覆盖已有非空大纲且内容存在实质变化时，自动将旧版大纲快照压入 project.config["outline_versions"]（最多 20 版）。
    """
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

    # 覆写前抓取旧大纲快照（用于历史版本压栈）及旧 chapter_id -> node_id 映射（用于稳定 ID 匹配）
    prev_chapter_node_ids = _extract_prev_chapter_node_ids(existing)
    old_tree_snapshot: dict | None = None
    old_mode_snapshot: str = "aligned"
    old_sm_snapshot: dict = {}
    if (
        record_version
        and existing is not None
        and isinstance(existing.tree, dict)
        and isinstance(existing.tree.get("chapters"), list)
        and existing.tree["chapters"]
    ):
        old_tree_snapshot = copy.deepcopy(existing.tree)
        old_mode_snapshot = str(existing.mode or "aligned")
        old_sm_snapshot = copy.deepcopy(existing.score_mapping) if isinstance(existing.score_mapping, dict) else {}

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

    if project is not None and old_tree_snapshot is not None:
        old_fp = _outline_tree_fingerprint(old_tree_snapshot, old_mode_snapshot)
        new_fp = _outline_tree_fingerprint(outline.tree if isinstance(outline.tree, dict) else None, str(outline.mode or ""))
        if old_fp and old_fp != new_fp:
            default_note = version_note or {
                "manual_save": "手动保存目录前备份",
                "ai_generate": "AI重新生成大纲前备份",
                "ai_rewrite": "AI按意见修改大纲前备份",
                "template": "套用目录模板前备份",
                "restore_backup": "回退历史大纲前自动备份",
            }.get(version_source, "大纲变更前备份")
            push_outline_version(
                project,
                old_tree_snapshot,
                mode=old_mode_snapshot,
                score_mapping=old_sm_snapshot,
                source=version_source,
                note=default_note,
            )
            await db.flush()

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
