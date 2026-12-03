"""C3 确定性小章节切片与无损回拼引擎。

核心职责：
1. 从一级章节的大纲节点 `outline_node` 提取有序小节（叶子节点）清单 `collect_subsection_units`；
2. 将一级章 Markdown 正文 `Chapter.content` 按标题边界精确切片为：
   preamble（前言引导段） + 各小节片段 `{sub_node_id, title, level, parent_id, parent_title,
   heading_line, formatted_heading, content, start_offset, end_offset, word_count, has_content, matched}`；
3. 对指定 `sub_node_id` 执行替换或按大纲顺序精准插入 `replace_or_insert_subsection`：
   严格基于原字符串偏移量做局部拼接，**同一大章下的其他小节与前言一字不改 100% 原样保留**；
4. 重新校验章节完成态 `evaluate_chapter_status_from_subsections`。
"""

from __future__ import annotations

import re
from typing import Any

from services.generate.skills.content_gen_skill import (
    _norm_heading_cmp,
    classify_chapter_type,
    format_section_heading,
    strip_duplicate_section_heading,
)

_ATX_HEADING_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*#*$")
_FENCE_RE = re.compile(r"^\s*(?:```|~~~)")
_BOLD_STANDALONE_RE = re.compile(r"^\*\*(.+?)\*\*\s*$")
_STRUCTURED_HEADING_RE = re.compile(
    r"^(?:"
    r"#{1,6}\s+\S"
    r"|[一二三四五六七八九十百零]+[、.．]\s*\S"
    r"|[（(][一二三四五六七八九十百零\d]+[）)]\s*\S"
    r"|\d+(?:\.\d+)+[、.．\s]+\S"
    r"|\d+[、.．]\s*\S"
    r"|(?:附件|格式|附表)\s*(?:\d+|[一二三四五六七八九十百零]+)(?:[\s:：、.．\-—]|$)"
    r"|第[一二三四五六七八九十百零\d]+[节条篇部分]\s*\S"
    r")"
)
_NUM_PREFIX_RE = re.compile(r"^\s*(?:#{1,6}\s*)?\*{0,2}\s*(\d+(?:\.\d+)*)(?=[、.．\s\)）]|$)")
_CN_PREFIX_RE = re.compile(
    r"^\s*(?:#{1,6}\s*)?\*{0,2}\s*(?:([一二三四五六七八九十百零]+)[、.．]|[（(]([一二三四五六七八九十百零\d]+)[）)])"
)
_ATTACH_PREFIX_RE = re.compile(
    r"^\s*(?:#{1,6}\s*)?\*{0,2}\s*((?:附件|格式|附表)\s*(?:\d+|[一二三四五六七八九十百零]+))"
)


def _clean_sub_id(raw: Any, fallback: str) -> str:
    if raw is None:
        return fallback
    s = str(raw).strip()
    if not s or s.lower() in ("null", "none", "undefined"):
        return fallback
    return s


def _strip_heading_decorations(line: str) -> str:
    s = (line or "").strip()
    m_atx = _ATX_HEADING_RE.match(s)
    if m_atx:
        s = m_atx.group(2).strip()
    m_bold = _BOLD_STANDALONE_RE.match(s)
    if m_bold:
        s = m_bold.group(1).strip()
    return s.rstrip(":： ").strip()


def _extract_order_token(text: str) -> tuple[str, str] | None:
    """提取标题开头的编号标记（如 ('num', '1.2') / ('attach', '附件5')），用于防跨编号误匹配。"""
    s = (text or "").strip()
    m_att = _ATTACH_PREFIX_RE.match(s)
    if m_att:
        return ("attach", re.sub(r"\s+", "", m_att.group(1)))
    m_num = _NUM_PREFIX_RE.match(s)
    if m_num:
        return ("num", m_num.group(1))
    m_cn = _CN_PREFIX_RE.match(s)
    if m_cn:
        return ("cn", m_cn.group(1) or m_cn.group(2) or "")
    return None


def _extract_atx_hashes(heading_line: str) -> str:
    m = _ATX_HEADING_RE.match((heading_line or "").strip())
    return m.group(1) if m else ""


def collect_subsection_units(
    outline_node: dict[str, Any] | None,
    *,
    parent_format_locked: bool = False,
) -> list[dict[str, Any]]:
    """从一级章节大纲节点提取有序叶子小节清单（支持二级叶子与二级分组→三级叶子）。

    - 二级子节点若无三级子项，自身为 level=2 叶子小节；
    - 二级子节点若有三级子项（>=1 个），展开为 level=3 叶子小节，保留所属二级分组元信息
      （parent_id / parent_title / group_heading / emit_group_heading）。
    """
    if not isinstance(outline_node, dict):
        return []
    raw_children = outline_node.get("children")
    if not isinstance(raw_children, list):
        return []
    direct_children = [c for c in raw_children if isinstance(c, dict)]
    if not direct_children:
        return []

    root_locked = bool(parent_format_locked or outline_node.get("format_locked"))
    units: list[dict[str, Any]] = []
    for p_idx, child in enumerate(direct_children):
        child_id = _clean_sub_id(child.get("id"), f"sub_{p_idx + 1}")
        child_title = str(child.get("title") or f"小节{p_idx + 1}").strip()
        child_locked = bool(root_locked or child.get("format_locked"))
        child_heading = format_section_heading(child_title, p_idx, depth=2)
        sub_children = [gc for gc in (child.get("children") or []) if isinstance(gc, dict)]
        if sub_children:
            for gc_idx, gc in enumerate(sub_children):
                gc_id = _clean_sub_id(gc.get("id"), f"{child_id}_{gc_idx + 1}")
                gc_title = str(gc.get("title") or f"子项{gc_idx + 1}").strip()
                gc_locked = bool(child_locked or gc.get("format_locked"))
                units.append({
                    "index": len(units),
                    "sub_node_id": gc_id,
                    "title": gc_title,
                    "level": 3,
                    "depth": 3,
                    "node": gc,
                    "parent_id": child_id,
                    "parent_title": child_title,
                    "parent_group_title": child_title,
                    "group_heading": child_heading,
                    "emit_group_heading": child_heading if gc_idx == 0 else None,
                    "formatted_heading": format_section_heading(gc_title, gc_idx, depth=3),
                    "sibling_index": gc_idx,
                    "chapter_type": classify_chapter_type(gc_title, gc),
                    "format_locked": gc_locked,
                })
        else:
            units.append({
                "index": len(units),
                "sub_node_id": child_id,
                "title": child_title,
                "level": 2,
                "depth": 2,
                "node": child,
                "parent_id": None,
                "parent_title": None,
                "parent_group_title": None,
                "group_heading": None,
                "emit_group_heading": None,
                "formatted_heading": child_heading,
                "sibling_index": p_idx,
                "chapter_type": classify_chapter_type(child_title, child),
                "format_locked": child_locked,
            })
    return units


def _scan_lines_with_offsets(text: str) -> list[dict[str, Any]]:
    """逐行扫描原文并记录每行精确字符起止偏移与代码块状态。"""
    lines: list[dict[str, Any]] = []
    in_fence = False
    for m in re.finditer(r"[^\n]*(?:\n|$)", text):
        if m.start() == len(text) and m.end() == len(text):
            break
        raw_with_nl = m.group(0)
        raw_line = raw_with_nl[:-1] if raw_with_nl.endswith("\n") else raw_with_nl
        if raw_line.endswith("\r"):
            raw_line = raw_line[:-1]
        is_fence_line = bool(_FENCE_RE.match(raw_line))
        lines.append({
            "line_index": len(lines),
            "start": m.start(),
            "end": m.end(),
            "line_end": m.start() + len(raw_line),
            "raw": raw_line,
            "in_fence": in_fence or is_fence_line,
        })
        if is_fence_line:
            in_fence = not in_fence
    return lines


def _is_heading_candidate_line(raw_line: str) -> bool:
    s = raw_line.strip()
    if not s or len(s) > 120:
        return False
    if s.startswith("|") or s.startswith(">"):
        return False
    if re.match(r"^[-*+]\s+\S", s) and not _BOLD_STANDALONE_RE.match(s):
        return False
    if _STRUCTURED_HEADING_RE.match(s) or _BOLD_STANDALONE_RE.match(s):
        return True
    # 简短独立行（无句号/分号结尾）也允许作为无前缀标题候选
    if len(s) <= 60 and not s.endswith(("。", "；", ";", "！", "!", "？", "?")):
        return True
    return False


def _score_heading_line_match(
    raw_line: str,
    target_title: str,
    formatted_heading: str,
) -> int:
    """计算某一行与目标小节标题的匹配置信度（0 表示不匹配）。"""
    if not _is_heading_candidate_line(raw_line):
        return 0

    stripped = _strip_heading_decorations(raw_line)
    if not stripped:
        return 0

    t_raw = _strip_heading_decorations(target_title)
    t_fmt = _strip_heading_decorations(formatted_heading)
    is_explicit_heading = bool(
        _ATX_HEADING_RE.match(raw_line.strip())
        or _STRUCTURED_HEADING_RE.match(raw_line.strip())
        or _BOLD_STANDALONE_RE.match(raw_line.strip())
    )

    # Tier 1: 去装饰后完全一致
    if stripped.lower() == t_raw.lower() or (t_fmt and stripped.lower() == t_fmt.lower()):
        return 100 if is_explicit_heading else 95

    line_tok = _extract_order_token(raw_line)
    title_tok = _extract_order_token(target_title) or _extract_order_token(formatted_heading)

    # 若双方都显式带有同类编号（如 1.1 vs 1.2 或 附件1 vs 附件2）但编号不同，坚决拒绝误配
    if line_tok and title_tok and line_tok[0] == title_tok[0] and line_tok[1] != title_tok[1]:
        return 0

    line_core = _norm_heading_cmp(stripped)
    title_core = _norm_heading_cmp(t_raw) or _norm_heading_cmp(t_fmt)
    if not line_core or not title_core:
        return 0

    # Tier 2: 核心标题完全一致（允许不同的编号或 # 前缀风格，如 "## 1.2 架构设计" vs "二、架构设计"）
    if line_core == title_core:
        if line_tok and title_tok and line_tok == title_tok:
            return 98
        return 90 if is_explicit_heading else 80

    # Tier 3: 显式标题行且核心标题包含关系（防模型在小节标题尾部附加简短括号说明）
    if is_explicit_heading and len(title_core) >= 4:
        if title_core in line_core and len(line_core) <= len(title_core) + 12:
            return 72
        if line_core in title_core and len(line_core) >= 4 and len(title_core) <= len(line_core) + 8:
            return 68

    return 0


def _trim_section_end_offset(text: str, start_offset: int, raw_end_offset: int) -> int:
    """回退掉小节末尾仅用于分隔下一节的尾部空行/换行符，返回小节自身最后一个有效字符之后的位置。"""
    end = raw_end_offset
    while end > start_offset and text[end - 1] in (" ", "\t", "\r", "\n"):
        end -= 1
    return end


def _extract_body_after_heading(text: str, heading_line_end: int, section_end: int) -> str:
    if section_end <= heading_line_end:
        return ""
    raw_after = text[heading_line_end:section_end]
    # 剥离紧跟标题行后的换行与开头空行，保留正文自身内部缩进与格式
    if raw_after.startswith("\r\n"):
        raw_after = raw_after[2:]
    elif raw_after.startswith("\n"):
        raw_after = raw_after[1:]
    return raw_after.strip("\r\n")


def parse_chapter_subsections(
    chapter_content: str,
    outline_node: dict[str, Any] | None,
) -> dict[str, Any]:
    """按大纲小节顺序确定性切分一级章 Markdown 正文。

    返回：
    {
      "preamble": str,
      "subsections": [
        {
          "sub_node_id": str,
          "title": str,
          "level": int,
          "parent_id": str | None,
          "parent_title": str | None,
          "group_heading": str | None,
          "heading_line": str,
          "formatted_heading": str,
          "content": str,
          "start_offset": int | None,
          "end_offset": int | None,
          "word_count": int,
          "has_content": bool,
          "matched": bool,
          "chapter_type": str,
        },
        ...
      ],
      "group_boundaries": {parent_id: {"start_offset": int, "end_offset": int, "heading_line": str}},
    }
    """
    text = str(chapter_content or "")
    units = collect_subsection_units(outline_node)
    if not units:
        return {
            "preamble": text,
            "subsections": [],
            "group_boundaries": {},
        }

    lines = _scan_lines_with_offsets(text)
    candidate_lines = [ln for ln in lines if not ln["in_fence"] and _is_heading_candidate_line(ln["raw"])]

    # 1) 为每个叶子单元匹配最可靠的标题行（高分优先 + 顺次单调优先）
    unit_matches: dict[int, dict[str, Any]] = {}
    used_line_indices: set[int] = set()

    # 收集全部候选配对 (score, unit_idx, line_idx)
    all_pairs: list[tuple[int, int, int, dict[str, Any]]] = []
    for u_idx, unit in enumerate(units):
        for ln in candidate_lines:
            sc = _score_heading_line_match(ln["raw"], unit["title"], unit["formatted_heading"])
            if sc > 0:
                all_pairs.append((sc, u_idx, ln["line_index"], ln))

    # 先按高分匹配（尽量保证顺序递增：同分时优先行号靠前且符合大纲顺序）
    # 使用动态规划 / 贪心：对每个分数档从高到低匹配，保证一对一
    all_pairs.sort(key=lambda item: (-item[0], item[1], item[2]))
    for sc, u_idx, line_idx, ln in all_pairs:
        if u_idx in unit_matches or line_idx in used_line_indices:
            continue
        unit_matches[u_idx] = ln
        used_line_indices.add(line_idx)

    # 2) 识别二级分组标题行（用于三级叶子章节的组头边界，避免组头被吞进上一个小节正文）
    group_specs: dict[str, dict[str, Any]] = {}
    for unit in units:
        pid = unit.get("parent_id")
        if pid and pid not in group_specs:
            group_specs[pid] = {
                "parent_id": pid,
                "parent_title": str(unit.get("parent_title") or ""),
                "group_heading": str(unit.get("group_heading") or ""),
            }

    group_matches: dict[str, dict[str, Any]] = {}
    for pid, gspec in group_specs.items():
        best_ln: dict[str, Any] | None = None
        best_sc = 0
        for ln in candidate_lines:
            if ln["line_index"] in used_line_indices:
                continue
            sc = _score_heading_line_match(ln["raw"], gspec["parent_title"], gspec["group_heading"])
            if sc > best_sc:
                best_sc = sc
                best_ln = ln
        if best_ln is not None and best_sc >= 72:
            group_matches[pid] = best_ln
            used_line_indices.add(best_ln["line_index"])

    # 3) 组装全部结构边界并按原文偏移排序
    boundaries: list[dict[str, Any]] = []
    for u_idx, ln in unit_matches.items():
        boundaries.append({
            "kind": "unit",
            "unit_index": u_idx,
            "start": ln["start"],
            "line_end": ln["line_end"],
            "end": ln["end"],
            "raw": ln["raw"],
        })
    for pid, ln in group_matches.items():
        boundaries.append({
            "kind": "group",
            "parent_id": pid,
            "start": ln["start"],
            "line_end": ln["line_end"],
            "end": ln["end"],
            "raw": ln["raw"],
        })
    boundaries.sort(key=lambda b: b["start"])

    # 为每个边界计算其截止位置（下一边界起点或文末）
    unit_spans: dict[int, dict[str, Any]] = {}
    group_boundaries: dict[str, dict[str, Any]] = {}
    for b_idx, b in enumerate(boundaries):
        raw_next_start = boundaries[b_idx + 1]["start"] if b_idx + 1 < len(boundaries) else len(text)
        trimmed_end = _trim_section_end_offset(text, b["start"], raw_next_start)
        if b["kind"] == "unit":
            body = _extract_body_after_heading(text, b["line_end"], trimmed_end)
            unit_spans[b["unit_index"]] = {
                "heading_line": b["raw"],
                "start_offset": b["start"],
                "end_offset": max(b["line_end"], trimmed_end),
                "raw_end_offset": raw_next_start,
                "content": body,
            }
        else:
            group_boundaries[b["parent_id"]] = {
                "heading_line": b["raw"],
                "start_offset": b["start"],
                "end_offset": b["line_end"],
            }

    preamble = text[: boundaries[0]["start"]].strip("\r\n") if boundaries else text.strip("\r\n")

    subsections: list[dict[str, Any]] = []
    for u_idx, unit in enumerate(units):
        span = unit_spans.get(u_idx)
        if span is not None:
            body_text = span["content"]
            wc = len(body_text.strip())
            subsections.append({
                "sub_node_id": unit["sub_node_id"],
                "title": unit["title"],
                "level": unit["level"],
                "parent_id": unit["parent_id"],
                "parent_title": unit["parent_title"],
                "group_heading": unit["group_heading"],
                "heading_line": span["heading_line"],
                "formatted_heading": unit["formatted_heading"],
                "content": body_text,
                "start_offset": span["start_offset"],
                "end_offset": span["end_offset"],
                "word_count": wc,
                "has_content": wc > 0,
                "matched": True,
                "chapter_type": unit["chapter_type"],
            })
        else:
            subsections.append({
                "sub_node_id": unit["sub_node_id"],
                "title": unit["title"],
                "level": unit["level"],
                "parent_id": unit["parent_id"],
                "parent_title": unit["parent_title"],
                "group_heading": unit["group_heading"],
                "heading_line": "",
                "formatted_heading": unit["formatted_heading"],
                "content": "",
                "start_offset": None,
                "end_offset": None,
                "word_count": 0,
                "has_content": False,
                "matched": False,
                "chapter_type": unit["chapter_type"],
            })

    return {
        "preamble": preamble,
        "subsections": subsections,
        "group_boundaries": group_boundaries,
    }


def _infer_heading_line_for_insert(
    unit: dict[str, Any],
    parsed_subsections: list[dict[str, Any]],
    group_boundaries: dict[str, dict[str, Any]],
    *,
    custom_heading_line: str = "",
) -> str:
    """根据本章已有小节的标题风格（Markdown `#` 级别或纯序号标题）推断新插入小节的标题行。"""
    if custom_heading_line.strip():
        return custom_heading_line.strip()

    target_level = int(unit.get("level") or 2)
    base_heading = str(unit.get("formatted_heading") or unit.get("title") or "").strip()

    # 优先沿用同层级已匹配小节的 # 前缀风格
    same_level_hashes = [
        _extract_atx_hashes(s["heading_line"])
        for s in parsed_subsections
        if s.get("matched") and int(s.get("level") or 2) == target_level
    ]
    if any(same_level_hashes):
        hashes = next(h for h in same_level_hashes if h)
        return f"{hashes} {base_heading}"

    # 其次根据其他已匹配小节或组头推断 # 层级
    any_hashes = [
        (int(s.get("level") or 2), _extract_atx_hashes(s["heading_line"]))
        for s in parsed_subsections
        if s.get("matched") and _extract_atx_hashes(s["heading_line"])
    ]
    if any_hashes:
        ref_level, ref_hashes = any_hashes[0]
        delta = target_level - ref_level
        count = max(2, min(6, len(ref_hashes) + delta))
        return f"{'#' * count} {base_heading}"

    if group_boundaries:
        first_gb = next(iter(group_boundaries.values()))
        g_hashes = _extract_atx_hashes(first_gb.get("heading_line", ""))
        if g_hashes:
            count = max(2, min(6, len(g_hashes) + (1 if target_level >= 3 else 0)))
            return f"{'#' * count} {base_heading}"

    return base_heading


def _infer_group_heading_line(
    unit: dict[str, Any],
    parsed_subsections: list[dict[str, Any]],
    group_boundaries: dict[str, dict[str, Any]],
) -> str:
    raw_group = str(unit.get("group_heading") or unit.get("parent_title") or "").strip()
    if not raw_group:
        return ""
    if group_boundaries:
        first_gb = next(iter(group_boundaries.values()))
        g_hashes = _extract_atx_hashes(first_gb.get("heading_line", ""))
        if g_hashes:
            return f"{g_hashes} {raw_group}"
    for s in parsed_subsections:
        if s.get("matched"):
            h = _extract_atx_hashes(s.get("heading_line", ""))
            if h:
                lvl = int(s.get("level") or 2)
                count = max(2, min(5, len(h) - (1 if lvl >= 3 else 0)))
                return f"{'#' * count} {raw_group}"
    return raw_group


def replace_or_insert_subsection(
    chapter_content: str,
    outline_node: dict[str, Any] | None,
    sub_node_id: str,
    new_subsection_content: str,
    *,
    heading_line: str = "",
    chapter_title: str = "",
) -> dict[str, Any]:
    """无损替换或按大纲顺序精准插入目标小节正文。

    铁律：只操作目标小节自身的字符范围，同一大章下的前言与其他小节逐字原样保留。
    """
    text = str(chapter_content or "")
    units = collect_subsection_units(outline_node)
    target_idx = next((i for i, u in enumerate(units) if u["sub_node_id"] == sub_node_id), None)
    if target_idx is None:
        raise KeyError(f"未在大纲中找到小节: {sub_node_id}")

    unit = units[target_idx]
    parsed = parse_chapter_subsections(text, outline_node)
    subsections = parsed["subsections"]
    group_boundaries = parsed["group_boundaries"]
    target_sub = subsections[target_idx]

    # 若用户或 LLM 在正文首行重复写了本小节标题，剥离首行避免双重标题
    clean_body = strip_duplicate_section_heading(
        str(new_subsection_content or ""),
        unit["title"],
        target_sub["heading_line"] or unit["formatted_heading"],
        chapter_title=chapter_title,
    ).strip("\r\n")

    if target_sub["matched"] and target_sub["start_offset"] is not None and target_sub["end_offset"] is not None:
        start_off = int(target_sub["start_offset"])
        end_off = int(target_sub["end_offset"])
        before = text[:start_off]
        after = text[end_off:]
        effective_heading = heading_line.strip() or target_sub["heading_line"] or unit["formatted_heading"]

        if clean_body.strip():
            replacement_block = f"{effective_heading}\n{clean_body}"
            merged = before + replacement_block + after
        else:
            # 目标小节被手动清空：安全移除该小节块，不触动前后其他小节内容
            if before.strip() and after.strip():
                merged = before.rstrip("\r\n") + "\n\n" + after.lstrip("\r\n")
            elif before.strip():
                merged = before.rstrip("\r\n")
            elif after.strip():
                merged = after.lstrip("\r\n")
            else:
                merged = ""

        return {
            "content": merged,
            "action": "replaced" if clean_body.strip() else "cleared",
            "heading_line": effective_heading,
            "subsection_content": clean_body,
        }

    # 目标小节尚未在正文中出现：按大纲顺序计算精确插入点
    if not clean_body.strip():
        return {
            "content": text,
            "action": "noop",
            "heading_line": "",
            "subsection_content": "",
        }

    effective_heading = _infer_heading_line_for_insert(
        unit,
        subsections,
        group_boundaries,
        custom_heading_line=heading_line,
    )
    block_parts: list[str] = []
    parent_id = unit.get("parent_id")
    if parent_id and parent_id not in group_boundaries:
        group_line = _infer_group_heading_line(unit, subsections, group_boundaries)
        if group_line:
            block_parts.append(group_line)
    block_parts.append(f"{effective_heading}\n{clean_body}")
    new_block = "\n\n".join(block_parts)

    # 查找位于目标小节之后的第一个已匹配小节（若其属于另一二级分组且该分组头存在，则插在分组头之前）
    anchor_offset: int | None = None
    for nxt_idx in range(target_idx + 1, len(subsections)):
        nxt = subsections[nxt_idx]
        if nxt["matched"] and nxt["start_offset"] is not None:
            cand_offset = int(nxt["start_offset"])
            nxt_parent = nxt.get("parent_id")
            if nxt_parent and nxt_parent != parent_id and nxt_parent in group_boundaries:
                gb_start = int(group_boundaries[nxt_parent]["start_offset"])
                if gb_start < cand_offset:
                    cand_offset = gb_start
            anchor_offset = cand_offset
            break

    if anchor_offset is not None:
        before = text[:anchor_offset]
        after = text[anchor_offset:]
        if not before:
            merged = f"{new_block}\n\n{after}"
        elif before.endswith("\n\n"):
            merged = f"{before}{new_block}\n\n{after}"
        elif before.endswith("\n"):
            merged = f"{before}\n{new_block}\n\n{after}"
        else:
            merged = f"{before}\n\n{new_block}\n\n{after}"
    else:
        if not text.strip():
            merged = new_block
        elif text.endswith("\n\n"):
            merged = f"{text}{new_block}"
        elif text.endswith("\n"):
            merged = f"{text}\n{new_block}"
        else:
            merged = f"{text}\n\n{new_block}"

    return {
        "content": merged,
        "action": "inserted",
        "heading_line": effective_heading,
        "subsection_content": clean_body,
    }


def evaluate_chapter_status_from_subsections(
    chapter_content: str,
    outline_node: dict[str, Any] | None,
    current_status: str = "pending",
) -> str:
    """根据大纲小节覆盖情况重新校验一级章节的完成状态。

    - 全章正文为空 -> 'pending'；
    - 无大纲子节 -> 'generated'；
    - 全部应有小节均已有内容 -> 'generated'；
    - 部分小节已有内容 -> 若原状态已为 'generated' 则保持 'generated'，否则置为 'partial'。
    """
    text = str(chapter_content or "")
    if not text.strip():
        return "pending"
    parsed = parse_chapter_subsections(text, outline_node)
    subs = parsed["subsections"]
    if not subs:
        return "generated"
    if all(bool(s.get("has_content")) for s in subs):
        return "generated"
    if str(current_status or "").strip() in ("generated", "done"):
        return "generated"
    return "partial"


def extract_leaf_unit_existing_contents(
    chapter_content: str,
    outline_node: dict[str, Any] | None,
    leaf_units: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """按叶子生成单元（collect_generation_units）提取已有章节正文中的对应旧子节内容。

    用于多子节长章节按意见重写时保持逐节流式重写（不退化为单次 LLM 重写导致 12,000 字截断腰斩）：
    - 当成功匹配到至少一半以上的非空旧子节（matched_count * 2 >= total_count 且 total_count >= 2）时，
      can_leaf_rewrite = True，每个叶子单元携带自身旧正文逐节改写，未涉及小节保留原稿核心内容。
    """
    from services.generate.skills.content_gen_skill import collect_generation_units

    text = str(chapter_content or "")
    units = list(leaf_units) if leaf_units is not None else collect_generation_units(outline_node)
    total_count = len(units)
    if not text.strip() or total_count == 0:
        return {
            "preamble": "",
            "by_index": {},
            "matched_count": 0,
            "total_count": total_count,
            "can_leaf_rewrite": False,
        }

    parsed = parse_chapter_subsections(text, outline_node)
    parsed_subs = parsed.get("subsections") or []
    used_sub_indices: set[int] = set()
    by_index: dict[int, str] = {}

    for u_idx, unit in enumerate(units):
        u_title = str(unit.get("title") or "").strip()
        u_norm = _norm_heading_cmp(u_title)
        u_node = unit.get("node") if isinstance(unit.get("node"), dict) else {}
        u_id = str(unit.get("sub_node_id") or u_node.get("id") or "").strip()

        matched_body = ""
        # 1) 优先按 sub_node_id 精确匹配
        if u_id:
            for s_idx, sub in enumerate(parsed_subs):
                if s_idx in used_sub_indices:
                    continue
                if str(sub.get("sub_node_id") or "").strip() == u_id and sub.get("matched"):
                    used_sub_indices.add(s_idx)
                    matched_body = str(sub.get("content") or "").strip()
                    break

        # 2) 按标题完全一致或归一化一致匹配
        if not matched_body and u_title:
            for s_idx, sub in enumerate(parsed_subs):
                if s_idx in used_sub_indices or not sub.get("matched"):
                    continue
                s_title = str(sub.get("title") or "").strip()
                if s_title.lower() == u_title.lower() or (u_norm and _norm_heading_cmp(s_title) == u_norm):
                    used_sub_indices.add(s_idx)
                    matched_body = str(sub.get("content") or "").strip()
                    break

        # 3) 兼容 collect_generation_units（1个三级子节点不展开）与 collect_subsection_units（1个也展开）的差异
        if not matched_body and int(unit.get("depth") or 2) == 2:
            grouped_parts: list[str] = []
            for s_idx, sub in enumerate(parsed_subs):
                if s_idx in used_sub_indices or not sub.get("matched"):
                    continue
                p_title = str(sub.get("parent_title") or "").strip()
                if p_title and (
                    p_title.lower() == u_title.lower()
                    or (u_norm and _norm_heading_cmp(p_title) == u_norm)
                ):
                    used_sub_indices.add(s_idx)
                    sub_h = str(sub.get("heading_line") or sub.get("formatted_heading") or "").strip()
                    sub_body = str(sub.get("content") or "").strip()
                    if sub_body:
                        grouped_parts.append(f"{sub_h}\n{sub_body}" if sub_h else sub_body)
            if grouped_parts:
                matched_body = "\n\n".join(grouped_parts)

        if matched_body:
            by_index[u_idx] = matched_body

    matched_count = len(by_index)
    can_leaf_rewrite = bool(total_count >= 2 and matched_count >= 1 and (matched_count * 2 >= total_count))
    return {
        "preamble": str(parsed.get("preamble") or ""),
        "by_index": by_index,
        "matched_count": matched_count,
        "total_count": total_count,
        "can_leaf_rewrite": can_leaf_rewrite,
    }
