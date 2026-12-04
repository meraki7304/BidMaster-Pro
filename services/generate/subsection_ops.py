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

from collections.abc import Sequence
import re
from typing import Any

from services.generate.skills.content_gen_skill import (
    _HEADING_PREFIX_STRIP_RE,
    _norm_heading_cmp,
    _parse_cn_or_int,
    classify_chapter_type,
    collect_generation_units,
    format_markdown_heading,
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
    """从一级章节大纲节点递归提取有序叶子小节清单（支持二级/三级/四级及任意深度展开）。

    - 当节点无 `children` 时作为叶子单元输出，`level` / `depth` 反映真实层级（2、3、4……）；
    - 记录完整祖先链（`ancestor_ids` / `ancestor_titles` / `ancestor_depths` / `ancestor_headings`），
      同时保留向后兼容字段（`parent_id` / `parent_title` / `parent_group_title` / `group_heading` /
      `emit_group_headings` / `emit_group_heading`）。
    """
    return collect_generation_units(
        outline_node,
        parent_format_locked=parent_format_locked,
    )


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
    *,
    expected_level: int | None = None,
) -> int:
    """计算某一行与目标小节标题的匹配置信度（0 表示不匹配）。"""
    if not _is_heading_candidate_line(raw_line):
        return 0

    stripped = _strip_heading_decorations(raw_line)
    if not stripped:
        return 0

    t_raw = _strip_heading_decorations(target_title)
    t_fmt = _strip_heading_decorations(formatted_heading)
    atx_hashes = _extract_atx_hashes(raw_line)
    is_explicit_heading = bool(
        atx_hashes
        or _STRUCTURED_HEADING_RE.match(raw_line.strip())
        or _BOLD_STANDALONE_RE.match(raw_line.strip())
    )
    level_bonus = (
        2
        if (expected_level is not None and atx_hashes and len(atx_hashes) == max(2, min(int(expected_level), 6)))
        else 0
    )

    # Tier 1: 去装饰后完全一致
    if stripped.lower() == t_raw.lower() or (t_fmt and stripped.lower() == t_fmt.lower()):
        return (100 if is_explicit_heading else 95) + level_bonus

    line_tok = _extract_order_token(raw_line)
    title_tok = _extract_order_token(target_title) or _extract_order_token(formatted_heading)

    # 若双方都显式带有同类编号（如 1.1 vs 1.2、2.1.1 vs 2.1.1.1 或 附件1 vs 附件2）但编号不同，坚决拒绝误配
    if line_tok and title_tok and line_tok[0] == title_tok[0] and line_tok[1] != title_tok[1]:
        return 0

    line_core = _norm_heading_cmp(stripped)
    title_core = _norm_heading_cmp(t_raw) or _norm_heading_cmp(t_fmt)
    if not line_core or not title_core:
        return 0

    # Tier 2: 核心标题完全一致（允许不同的编号或 # 前缀风格，如 "## 1.2 架构设计" vs "二、架构设计"）
    if line_core == title_core:
        if line_tok and title_tok and line_tok == title_tok:
            return 98 + level_bonus
        return (90 if is_explicit_heading else 80) + level_bonus

    # Tier 3: 显式标题行且核心标题包含关系（防模型在小节标题尾部附加简短括号说明）
    if is_explicit_heading and len(title_core) >= 4:
        if title_core in line_core and len(line_core) <= len(title_core) + 12:
            return 72 + level_bonus
        if line_core in title_core and len(line_core) >= 4 and len(title_core) <= len(line_core) + 8:
            return 68 + level_bonus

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

    # 1) 为每个叶子单元（2/3/4+ 级）匹配最可靠的标题行（高分优先 + 顺次单调优先）
    unit_matches: dict[int, dict[str, Any]] = {}
    used_line_indices: set[int] = set()

    all_pairs: list[tuple[int, int, int, dict[str, Any]]] = []
    for u_idx, unit in enumerate(units):
        u_level = int(unit.get("level") or 2)
        for ln in candidate_lines:
            sc = _score_heading_line_match(
                ln["raw"],
                unit["title"],
                unit["formatted_heading"],
                expected_level=u_level,
            )
            if sc > 0:
                all_pairs.append((sc, u_idx, ln["line_index"], ln))

    all_pairs.sort(key=lambda item: (-item[0], item[1], item[2]))
    for sc, u_idx, line_idx, ln in all_pairs:
        if u_idx in unit_matches or line_idx in used_line_indices:
            continue
        unit_matches[u_idx] = ln
        used_line_indices.add(line_idx)

    # 2) 递归识别全部祖先分组标题行（二级、三级……避免任意层级祖先标题被吞进相邻小节正文）
    group_specs: dict[str, dict[str, Any]] = {}
    group_order: list[str] = []
    for unit in units:
        anc_ids = unit.get("ancestor_ids") or []
        anc_titles = unit.get("ancestor_titles") or []
        anc_depths = unit.get("ancestor_depths") or []
        anc_plain = unit.get("ancestor_plain_headings") or []
        for a_idx, aid in enumerate(anc_ids):
            if not aid or aid in group_specs:
                continue
            a_title = str(anc_titles[a_idx] if a_idx < len(anc_titles) else "")
            a_level = int(anc_depths[a_idx] if a_idx < len(anc_depths) else (a_idx + 2))
            a_plain_h = str(anc_plain[a_idx] if a_idx < len(anc_plain) else a_title)
            group_specs[aid] = {
                "parent_id": aid,
                "parent_title": a_title,
                "group_heading": a_plain_h,
                "level": a_level,
                "order": len(group_order),
            }
            group_order.append(aid)

    group_pairs: list[tuple[int, int, int, str, dict[str, Any]]] = []
    for aid in group_order:
        gspec = group_specs[aid]
        for ln in candidate_lines:
            if ln["line_index"] in used_line_indices:
                continue
            sc = _score_heading_line_match(
                ln["raw"],
                gspec["parent_title"],
                gspec["group_heading"],
                expected_level=gspec["level"],
            )
            if sc >= 72:
                group_pairs.append((sc, gspec["order"], ln["line_index"], aid, ln))

    group_pairs.sort(key=lambda item: (-item[0], item[1], item[2]))
    group_matches: dict[str, dict[str, Any]] = {}
    for sc, _ord, line_idx, aid, ln in group_pairs:
        if aid in group_matches or line_idx in used_line_indices:
            continue
        group_matches[aid] = ln
        used_line_indices.add(line_idx)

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
    for aid, ln in group_matches.items():
        boundaries.append({
            "kind": "group",
            "parent_id": aid,
            "level": group_specs[aid]["level"],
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
                "level": b.get("level", 2),
            }

    preamble = text[: boundaries[0]["start"]].strip("\r\n") if boundaries else text.strip("\r\n")

    subsections: list[dict[str, Any]] = []
    for u_idx, unit in enumerate(units):
        span = unit_spans.get(u_idx)
        base_fields = {
            "sub_node_id": unit["sub_node_id"],
            "title": unit["title"],
            "level": unit["level"],
            "parent_id": unit["parent_id"],
            "parent_title": unit["parent_title"],
            "ancestor_ids": list(unit.get("ancestor_ids") or []),
            "ancestor_titles": list(unit.get("ancestor_titles") or []),
            "ancestor_headings": list(unit.get("ancestor_headings") or []),
            "group_heading": unit["group_heading"],
            "formatted_heading": unit["formatted_heading"],
            "chapter_type": unit["chapter_type"],
        }
        if span is not None:
            body_text = span["content"]
            wc = len(body_text.strip())
            subsections.append({
                **base_fields,
                "heading_line": span["heading_line"],
                "content": body_text,
                "start_offset": span["start_offset"],
                "end_offset": span["end_offset"],
                "word_count": wc,
                "has_content": wc > 0,
                "matched": True,
            })
        else:
            subsections.append({
                **base_fields,
                "heading_line": "",
                "content": "",
                "start_offset": None,
                "end_offset": None,
                "word_count": 0,
                "has_content": False,
                "matched": False,
            })

    return {
        "preamble": preamble,
        "subsections": subsections,
        "group_boundaries": group_boundaries,
    }


def _detect_chapter_atx_style(
    parsed_subsections: list[dict[str, Any]],
    group_boundaries: dict[str, dict[str, Any]],
) -> tuple[bool, list[tuple[int, int]]]:
    """检测本章已有结构标题是否使用 Markdown ATX `#` 风格，并返回 `(has_any_matched, [(level, hash_count), ...])`。"""
    has_any_matched = False
    refs: list[tuple[int, int]] = []

    for s in parsed_subsections:
        if s.get("matched"):
            has_any_matched = True
            h = _extract_atx_hashes(s.get("heading_line", ""))
            if h:
                refs.append((int(s.get("level") or 2), len(h)))

    for gb in group_boundaries.values():
        has_any_matched = True
        h = _extract_atx_hashes(gb.get("heading_line", ""))
        if h:
            refs.append((int(gb.get("level") or 2), len(h)))

    return has_any_matched, refs


def _infer_heading_line_for_level(
    base_heading: str,
    target_level: int,
    parsed_subsections: list[dict[str, Any]],
    group_boundaries: dict[str, dict[str, Any]],
    *,
    custom_heading_line: str = "",
) -> str:
    """根据本章已有小节/组头的标题风格（Markdown `#` 级别或纯序号标题）推断目标层级的标题行。

    - 若已有同层级 ATX 标题，直接沿用其 `#` 数量；
    - 若已有其他层级 ATX 标题，按层级差推算 `'#' * clamp(ref_hashes + delta, 2, 6)`；
    - 若本章已有标题但全部为纯文本无 `#`，保持纯文本风格；
    - 若本章为空（尚无任何已匹配标题），默认输出标准 Markdown 树形标题 `'#' * clamp(target_level, 2, 6)`。
    """
    if custom_heading_line.strip():
        return custom_heading_line.strip()

    clean_base = re.sub(r"^#+\s*", "", (base_heading or "").strip()).strip()
    if not clean_base:
        return ""

    has_any_matched, refs = _detect_chapter_atx_style(parsed_subsections, group_boundaries)
    if refs:
        for ref_level, ref_hash_len in refs:
            if ref_level == target_level:
                return f"{'#' * ref_hash_len} {clean_base}"
        ref_level, ref_hash_len = refs[0]
        count = max(2, min(6, ref_hash_len + (target_level - ref_level)))
        return f"{'#' * count} {clean_base}"

    if has_any_matched:
        return clean_base

    return format_markdown_heading(clean_base, target_level)


def _infer_heading_line_for_insert(
    unit: dict[str, Any],
    parsed_subsections: list[dict[str, Any]],
    group_boundaries: dict[str, dict[str, Any]],
    *,
    custom_heading_line: str = "",
) -> str:
    """根据本章已有小节的标题风格推断新插入小节的标题行（支持 2/3/4+ 级）。"""
    target_level = int(unit.get("level") or 2)
    base_heading = str(unit.get("formatted_heading") or unit.get("title") or "").strip()
    return _infer_heading_line_for_level(
        base_heading,
        target_level,
        parsed_subsections,
        group_boundaries,
        custom_heading_line=custom_heading_line,
    )


def _infer_group_heading_line(
    unit: dict[str, Any],
    parsed_subsections: list[dict[str, Any]],
    group_boundaries: dict[str, dict[str, Any]],
    *,
    ancestor_heading: str | None = None,
    ancestor_level: int | None = None,
) -> str:
    raw_group = str(
        ancestor_heading
        if ancestor_heading is not None
        else (unit.get("group_heading") or unit.get("parent_title") or "")
    ).strip()
    if not raw_group:
        return ""
    lvl = (
        int(ancestor_level)
        if ancestor_level is not None
        else max(2, int(unit.get("level") or 3) - 1)
    )
    return _infer_heading_line_for_level(
        raw_group,
        lvl,
        parsed_subsections,
        group_boundaries,
    )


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
    target_ancestor_ids = list(unit.get("ancestor_ids") or [])
    target_ancestor_depths = list(unit.get("ancestor_depths") or [])
    target_ancestor_plain = list(unit.get("ancestor_plain_headings") or [])
    target_ancestor_titles = list(unit.get("ancestor_titles") or [])
    target_ancestor_set = set(target_ancestor_ids)

    # 逐级检查祖先标题（如 ## 2.1 -> ### 2.1.1），仅补齐正文中尚未出现的缺失祖先标题，绝不重复输出
    for a_idx, aid in enumerate(target_ancestor_ids):
        if not aid or aid in group_boundaries:
            continue
        a_depth = int(target_ancestor_depths[a_idx] if a_idx < len(target_ancestor_depths) else (a_idx + 2))
        a_plain = str(
            target_ancestor_plain[a_idx]
            if a_idx < len(target_ancestor_plain)
            else (target_ancestor_titles[a_idx] if a_idx < len(target_ancestor_titles) else "")
        )
        group_line = _infer_group_heading_line(
            unit,
            subsections,
            group_boundaries,
            ancestor_heading=a_plain,
            ancestor_level=a_depth,
        )
        if group_line:
            block_parts.append(group_line)

    block_parts.append(f"{effective_heading}\n{clean_body}")
    new_block = "\n\n".join(block_parts)

    # 查找位于目标小节之后的第一个已匹配小节或非共享祖先组头，确定精准插入点
    anchor_offset: int | None = None
    for nxt_idx in range(target_idx + 1, len(subsections)):
        nxt = subsections[nxt_idx]
        cand_offsets: list[int] = []
        if nxt["matched"] and nxt["start_offset"] is not None:
            cand_offsets.append(int(nxt["start_offset"]))
        for nxt_aid in nxt.get("ancestor_ids") or []:
            if nxt_aid and nxt_aid not in target_ancestor_set and nxt_aid in group_boundaries:
                cand_offsets.append(int(group_boundaries[nxt_aid]["start_offset"]))
        if cand_offsets:
            anchor_offset = min(cand_offsets)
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


_WHOLE_CHAPTER_CUE_RE = re.compile(
    r"(?:整章|全文|全章|所有小节|所有子节|每一小?节|全部小节|全部子节|通篇)"
)
_BOOK_DOC_REF_RE = re.compile(
    r"《[^》]{1,120}(?:\.(?:pdf|docx?|xlsx?|txt)|招标|采购|合同|评标|文件|版|v\d)[^》]*》",
    re.IGNORECASE,
)
_FILENAME_TOKEN_RE = re.compile(
    r"[A-Za-z0-9_\-\u4e00-\u9fff.]+\.(?:pdf|docx?|xlsx?|txt)",
    re.IGNORECASE,
)
_UNIT_DOTTED_NUM_PREFIX_RE = re.compile(
    r"^\s*(?:#{1,6}\s*)?\*{0,2}\s*(\d+(?:\.\d+)+)(?!\d)"
)
_MULTI_LEVEL_NUM_RE = re.compile(r"(?<![\d.])(\d+(?:\.\d+)+)(?![\d.])")
_NUM_PRECEDING_EXCLUDE_RE = re.compile(
    r"(?:"
    r"<=|>=|≤|≥|<|>|=|≈|±|"
    r"(?<![A-Za-z])(?:GB/T|GB|ISO|IEC|IEEE|YD/T|JR/T|GA/T|SJ/T|HTTP/|TLS|SSL|USB|HDMI|Wi-?Fi|PCIe|version|ver|v)\s*|"
    r"(?:页|章|版|版本|条|条款|款|￥|¥|\$|RMB|人民币|预算|限价|金额|报价|"
    r"不超过|不低于|不少于|不高于|小于|大于|低于|高于|等于|约为|达到|控制在|至少|至多|超过)\s*"
    r")$",
    re.IGNORECASE,
)
_NUM_FOLLOWING_EXCLUDE_RE = re.compile(
    r"^\s*(?:"
    r"%|％|‰|"
    r"万元|亿元|(?:万|亿)(?=$|[\s，,。；;、）)元条人次台套个项])|"
    r"元(?=$|[\s，,。；;、）)整以])|"
    r"页(?=$|[\s，,。；;、）)码内起至到\-~—])|"
    r"日历天|工作日|"
    r"日(?=$|[\s，,。；;、）)内前起至])|"
    r"天(?=$|[\s，,。；;、）)内前])|"
    r"小时|分钟|毫秒|微秒|"
    r"时(?=$|[\s，,。；;、）)内])|"
    r"分值|得分|分(?=$|[\s，,。；;、）)以])|"
    r"秒(?!杀)|"
    r"个月|年(?=$|[\s，,。；;、）)内前])|月(?=$|[\s，,。；;、）)内前])|周(?=$|[\s，,。；;、）)内前])|"
    r"倍(?=$|[\s，,。；;、）)以])|"
    r"版|版本|章|条(?!款响应|款说明|款对照)|款|"
    r"℃|°C|㎡|m²|m2|"
    r"(?:ms|us|ns|s|h|hr|min|gb|mb|kb|tb|pb|gbps|mbps|kbps|tbps|mhz|ghz|hz|kw|mw|ma|db|mm|cm|km|kg|ml|tps|qps|iops|fps|rpm|dpi|ppi)(?![A-Za-z0-9_])"
    r")",
    re.IGNORECASE,
)
_ORDINAL_SUB_LIST_RE = re.compile(
    r"第\s*(\d+|[一二三四五六七八九十百]+)"
    r"((?:\s*[、,，和及与]\s*(?:第\s*)?(?:\d+|[一二三四五六七八九十百]+))*)"
    r"\s*(?:小节|子节|节)(?![章节])"
)
_ORDINAL_ITEM_RE = re.compile(r"\d+|[一二三四五六七八九十百]+")
_ATTACH_MENTION_RE = re.compile(
    r"(附件|格式|附表)\s*(\d+|[一二三四五六七八九十百]+)"
)


def _extract_unit_dotted_number(title: str) -> str:
    """提取小节标题行首的多级编号（如 '3.2'、'2.1.1'），兼容编号后有无空格。"""
    m = _UNIT_DOTTED_NUM_PREFIX_RE.match(str(title or ""))
    return m.group(1) if m else ""


def _extract_unit_core_title(title: str) -> str:
    """剥离小节标题装饰符号与前导编号，返回核心标题词。"""
    stripped = _strip_heading_decorations(str(title or ""))
    if not stripped:
        return ""
    core = _HEADING_PREFIX_STRIP_RE.sub("", stripped).strip()
    return core or stripped


def _extract_unit_attach_key(title: str) -> tuple[str, int] | None:
    """提取附件/格式/附表编号归一化键（如 ('附件', 1)）。"""
    stripped = _strip_heading_decorations(str(title or ""))
    m = _ATTACH_MENTION_RE.match(stripped)
    if not m:
        return None
    num = _parse_cn_or_int(m.group(2))
    if num is None:
        return None
    return (m.group(1), num)


def _mask_external_doc_refs(instruction: str) -> str:
    """屏蔽带文件名/外部文档特征的片段，避免文件名版本号或附件号误触发本章节小节匹配。"""
    masked = _BOOK_DOC_REF_RE.sub(lambda m: " " * len(m.group(0)), instruction)
    masked = _FILENAME_TOKEN_RE.sub(lambda m: " " * len(m.group(0)), masked)
    return masked


def resolve_target_subsection_units(
    outline_node: dict[str, Any] | None,
    *,
    target_sub_node_ids: Sequence[str] | None = None,
    revision_instruction: str = "",
) -> dict[str, Any]:
    """解析多小节定向生成/重写目标单元集合（支持显式多选与自然语言小节识别）。

    基于 `collect_subsection_units(outline_node)` 返回与 `replace_or_insert_subsection`
    完全一致的叶子小节清单：
    - 路径 A（`target_sub_node_ids` 非空）：按大纲顺序精确匹配 `sub_node_id`，
      并兼容匹配二级分组 `parent_id` 时展开其下全部叶子单元；
    - 路径 B（`target_sub_node_ids` 为空且 `revision_instruction` 非空）：
      1) 若包含全章词（整章/全文/全章/所有小节/每一节/全部小节等），返回 `is_targeted=False`；
      2) 否则识别多级编号（排除参数/标准/版本/页码/条款等数值）、中文/数字小节序号（第2小节/第二小节）、
         附件编号以及长度 >= 3 的核心小节标题；
      3) 仅当命中本章严格子集（`1 <= len(matched) < len(units)`）时返回 `is_targeted=True`。
    """
    empty_res: dict[str, Any] = {
        "is_targeted": False,
        "target_units": [],
        "target_sub_node_ids": [],
        "source": "none",
    }
    units = collect_subsection_units(outline_node)
    if not units:
        return empty_res

    # ── 路径 A：显式多选 target_sub_node_ids ──
    explicit_ids: list[str] = []
    if target_sub_node_ids is not None:
        if isinstance(target_sub_node_ids, str):
            explicit_ids = [s.strip() for s in target_sub_node_ids.split(",") if s.strip()]
        else:
            explicit_ids = [str(x).strip() for x in target_sub_node_ids if str(x or "").strip()]

    if explicit_ids:
        id_set = set(explicit_ids)
        matched_units = [
            u
            for u in units
            if bool(
                id_set
                & {
                    str(u.get("sub_node_id") or "").strip(),
                    *(
                        str(aid).strip()
                        for aid in (u.get("ancestor_ids") or [])
                        if str(aid or "").strip()
                    ),
                }
            )
        ]
        if matched_units:
            return {
                "is_targeted": True,
                "target_units": matched_units,
                "target_sub_node_ids": [str(u["sub_node_id"]) for u in matched_units],
                "source": "explicit",
            }
        return empty_res

    # ── 路径 B：自然语言小节识别（需存在 >=2 个小节且命中严格子集） ──
    rev_text = str(revision_instruction or "").strip()
    if not rev_text or len(units) < 2:
        return empty_res

    if _WHOLE_CHAPTER_CUE_RE.search(rev_text):
        return empty_res

    masked = _mask_external_doc_refs(rev_text)
    masked_lower = masked.lower()
    matched_indices: set[int] = set()

    # ① 提取指令中的合法多级小节编号（支持二级 3.2、三级 2.1.1、四级 3.2.1.1），严格排除参数数值/标准号/版本号/页码/条款
    extracted_nums: set[str] = set()
    for m in _MULTI_LEVEL_NUM_RE.finditer(masked):
        num_str = m.group(1)
        first_seg = num_str.split(".", 1)[0]
        if len(first_seg) >= 4:
            continue
        prefix = masked[: m.start()]
        suffix = masked[m.end() :]
        if _NUM_PRECEDING_EXCLUDE_RE.search(prefix):
            continue
        if _NUM_FOLLOWING_EXCLUDE_RE.search(suffix):
            continue
        extracted_nums.add(num_str)

    unit_leaf_nums = [_extract_unit_dotted_number(str(u.get("title") or "")) for u in units]
    unit_ancestor_nums = [
        [
            _extract_unit_dotted_number(str(at or ""))
            for at in (u.get("ancestor_titles") or [])
            if at
        ]
        for u in units
    ]
    leaf_num_set = {n for n in unit_leaf_nums if n}

    if extracted_nums:
        for idx, leaf_num in enumerate(unit_leaf_nums):
            if leaf_num and leaf_num in extracted_nums:
                matched_indices.add(idx)
        # 若编号命中任意祖先父节点（二级 3.2 / 三级 3.2.1）或作为叶子编号前缀（3.2.1 -> 3.2.1.*），自动展开其下全部叶子单元
        non_leaf_extracted = [n for n in extracted_nums if n not in leaf_num_set]
        if non_leaf_extracted:
            for idx, (leaf_num, anc_nums) in enumerate(zip(unit_leaf_nums, unit_ancestor_nums)):
                if any(an in non_leaf_extracted for an in anc_nums if an):
                    matched_indices.add(idx)
                    continue
                if leaf_num and any(leaf_num.startswith(f"{n}.") for n in non_leaf_extracted):
                    matched_indices.add(idx)

    # ①-b 支持中文/数字序号小节指代（如 第2小节 / 第二小节 / 第2、4小节），排除“第X章第Y节”外部章引用
    for m in _ORDINAL_SUB_LIST_RE.finditer(masked):
        if re.search(r"章\s*$", masked[: m.start()]):
            continue
        raw_tokens = [m.group(1)] + _ORDINAL_ITEM_RE.findall(m.group(2) or "")
        for tok in raw_tokens:
            ord_num = _parse_cn_or_int(tok)
            if ord_num is not None and 1 <= ord_num <= len(units):
                matched_indices.add(ord_num - 1)

    # ①-c 附件/格式/附表小节编号匹配（仅当大纲小节本身带附件号时启用，且排除外部附件页码引用）
    unit_attach_keys = [_extract_unit_attach_key(str(u.get("title") or "")) for u in units]
    if any(k is not None for k in unit_attach_keys):
        mentioned_attach: set[tuple[str, int]] = set()
        for m in _ATTACH_MENTION_RE.finditer(masked):
            after = masked[m.end() :]
            if re.match(r"^\s*(?:第\s*\d+\s*页|[\-\—_])", after):
                continue
            num = _parse_cn_or_int(m.group(2))
            if num is not None:
                mentioned_attach.add((m.group(1), num))
        if mentioned_attach:
            for idx, akey in enumerate(unit_attach_keys):
                if akey is not None and akey in mentioned_attach:
                    matched_indices.add(idx)

    # ② 小节核心标题匹配（剥离前导编号后长度 >= 3，在指令中原样出现即归入命中集合）
    for idx, u in enumerate(units):
        core = _extract_unit_core_title(str(u.get("title") or ""))
        if len(core) >= 3 and core.lower() in masked_lower:
            matched_indices.add(idx)

    # ②-b 若未直接点名具体叶子小节，但点名了某个二级/三级父分组的核心标题（>=3字），展开该分组下全部叶子
    if not matched_indices:
        for idx, u in enumerate(units):
            for at in u.get("ancestor_titles") or []:
                anc_core = _extract_unit_core_title(str(at or ""))
                if len(anc_core) >= 3 and anc_core.lower() in masked_lower:
                    matched_indices.add(idx)
                    break

    if 1 <= len(matched_indices) < len(units):
        matched_units = [u for idx, u in enumerate(units) if idx in matched_indices]
        return {
            "is_targeted": True,
            "target_units": matched_units,
            "target_sub_node_ids": [str(u["sub_node_id"]) for u in matched_units],
            "source": "natural_language",
        }
    return empty_res
