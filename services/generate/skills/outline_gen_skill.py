"""大纲生成 Skill v6.0.0 — 三路召回 + 结构化映射校验 + 覆盖度诊断。

核心能力：
1. 三路召回 build_outline_context(text, actx)：
   ① 锚点正则定位“投标文件格式/组成/构成/评标办法/评分标准”整章并抽取法定必备目录骨架；
   ② 全量 scoring_points（含 sp_id、分值、score_tiers）；
   ③ 全量 ★/▲ 条款与资格废标红线。
2. 节点增强：id、chapter_type、score_mapping[{sp_id, score}]、req_mapping[{req_id, marker, clause_no}]、target_words；
   顶层新增 coverage{unmapped_sp, unmapped_req, format_missing}。
3. 兼容兜底：Step1/Step2 保留"一级目录"/"二三级子目录"提示词契约；LLM 返回简版章节时采用双字词组+关键词重合度算法精准兜底填充映射。
"""

from __future__ import annotations

import logging
import re
import time
from typing import Any

from core.skill_engine.base import Skill, SkillContext, SkillResult
from services.generate.skills.content_gen_skill import (
    classify_chapter_type,
    estimate_chapter_target_words,
)

logger = logging.getLogger(__name__)

_FORMAT_ANCHOR_RE = re.compile(
    r"(?:投标文件(?:的)?(?:组成|构成|格式|编制)|响应文件(?:的)?(?:组成|构成|格式)|评标办法|评分标准)"
)
_FORMAT_ONLY_RE = re.compile(
    r"(?:投标文件(?:的)?(?:组成|构成|格式|编制)|响应文件(?:的)?(?:组成|构成|格式))"
)
_MAJOR_HEADING_RE = re.compile(
    r"^(?:#{1,2}\s+\S|第[一二三四五六七八九十百零\d]+[章部分篇]\s*\S)"
)
# 仅匹配单级目录条目，排除 1.1 / 3.1.1 等多级正文编号
_LIST_ITEM_RE = re.compile(
    r"^(?:（[一二三四五六七八九十\d]+）|\([一二三四五六七八九十\d]+\)|[一二三四五六七八九十]+[、.．]|\d+(?!\.\d)[、.．)]\s*)(.+)$"
)
_TOC_LINE_RE = re.compile(r"(?:[.·…\-_]{4,}|\s{4,})\s*\d+\s*$")
_LEAD_IN_PHRASE_RE = re.compile(
    r"(?:应包括|包括以下|包括下列|由以下|由下列|组成如下|构成如下|如下内容|详见下表|详见附件)"
)
_STOP_BIGRAMS = {
    "投标", "文件", "招标", "项目", "方案", "部分", "内容", "要求", "说明", "标准",
    "评分", "细则", "设计", "建设", "系统", "服务", "管理", "相关", "以及", "及其",
    "等级", "保护", "能力", "评价", "指标", "体系", "情况", "响应", "综合", "评审",
    "质量", "保障", "控制", "规范", "措施", "总体", "核心", "主要", "基本", "其他",
}


def _resolve_outline_temperature(llm: Any, explicit_temp: Any = None) -> float | None:
    """C1 温度裁定：AgentScopedLLM 默认传 None 以尊重用户配置的 Agent 温度；裸网关回退 0.2。"""
    if explicit_temp is not None:
        return float(explicit_temp)
    if hasattr(llm, "agent_key"):
        return None
    return 0.2


def _bigrams(text: str) -> set[str]:
    clean = re.sub(r"[^\u4e00-\u9fffA-Za-z0-9]+", "", (text or "").lower())
    if len(clean) < 2:
        return {clean} if clean else set()
    return {clean[i : i + 2] for i in range(len(clean) - 1) if clean[i : i + 2] not in _STOP_BIGRAMS}


def _keyword_bigram_score(query_text: str, candidate_text: str) -> float:
    """基于关键词（jieba/编号）+ 双字词组重合度的语义匹配得分（替代旧单字重合）。"""
    from services.check.skills._passage_matcher import extract_query_keywords

    q = (query_text or "").strip()
    c = (candidate_text or "").strip()
    if not q or not c:
        return 0.0

    ql = q.lower()
    cl = c.lower()
    score = 0.0
    if len(ql) >= 2 and (ql in cl or (len(cl) >= 2 and cl in ql)):
        score += 12.0

    kws = extract_query_keywords([q], max_keywords=16)
    for kw in kws:
        if kw in _STOP_BIGRAMS:
            continue
        if kw.lower() in cl:
            score += 4.0

    bg_q = _bigrams(q)
    bg_c = _bigrams(c)
    if bg_q and bg_c:
        overlap = len(bg_q & bg_c)
        score += overlap * 2.5

    return score


def _extract_anchored_format_section(text: str, max_chars: int = 6000) -> tuple[str, list[str]]:
    """锚点正则定位“投标文件组成/构成/格式/评标办法/评分标准”整章并抽取必备组成目录顺序。

    - 跳过目录区点线行，防止目录行抢占锚点；
    - 遇到下一同级章或下一个新锚点标题立即分段，防止“评标办法”吞掉后续“投标文件格式”；
    - 预算优先分配给“投标文件组成/格式”段，剩余预算补充评标办法段；
    - 排除 1.1/3.1.1 多级正文编号与引导句，精准抽取必备目录骨架。
    """
    if not text:
        return "", []

    from core.doc_engine.parsers.pdf_parser import strip_page_anchors

    clean_text = strip_page_anchors(text)
    lines = clean_text.splitlines()
    n = len(lines)
    format_segments: list[str] = []
    eval_segments: list[str] = []
    required_chapters: list[str] = []
    seen_req_titles: set[str] = set()
    used_ranges: list[tuple[int, int]] = []

    in_toc_section = False
    i = 0
    while i < n:
        line = lines[i].strip()
        if not line:
            i += 1
            continue

        # 跳过目录区与目录点线行
        if re.match(r"^(?:#{1,3}\s*)?目\s*录\s*$", line):
            in_toc_section = True
            i += 1
            continue
        if _TOC_LINE_RE.search(line):
            i += 1
            continue
        if in_toc_section:
            if _MAJOR_HEADING_RE.match(line) and not _TOC_LINE_RE.search(line) and not re.search(r"\s+\d{1,3}\s*$", line):
                in_toc_section = False
            else:
                i += 1
                continue

        if _FORMAT_ANCHOR_RE.search(line) and len(line) <= 100:
            is_format_anchor = bool(_FORMAT_ONLY_RE.search(line))
            start = i
            j = i + 1
            chars = len(line) + 1
            while j < n and chars < max_chars:
                nxt = lines[j].strip()
                if j > start + 1 and nxt:
                    # 遇到新章标题或下一个独立锚点标题即切段（绝不吞掉下一锚点章）
                    if _MAJOR_HEADING_RE.match(nxt):
                        break
                    if len(nxt) <= 60 and _FORMAT_ANCHOR_RE.search(nxt) and not _LIST_ITEM_RE.match(nxt):
                        # 仅当锚点性质切换（如评标办法 -> 投标文件格式）或新小节标题时分段
                        if bool(_FORMAT_ONLY_RE.search(nxt)) != is_format_anchor:
                            break
                chars += len(lines[j]) + 1
                j += 1

            if not any(s <= start < e for s, e in used_ranges):
                used_ranges.append((start, j))
                seg_lines = [ln for ln in lines[start:j] if not _TOC_LINE_RE.search(ln.strip())]
                seg_text = "\n".join(seg_lines)
                if is_format_anchor:
                    format_segments.append(seg_text)
                    for raw_ln in seg_lines[1:60]:
                        st = raw_ln.strip()
                        if not st or len(st) > 70:
                            continue
                        if _MAJOR_HEADING_RE.match(st):
                            break
                        if _LEAD_IN_PHRASE_RE.search(st):
                            continue
                        m = _LIST_ITEM_RE.match(st)
                        if m:
                            cand = m.group(1).strip().strip("；;。，,：:")
                            cand = re.split(r"[（(：:；;。]", cand)[0].strip()
                            if (
                                2 <= len(cand) <= 28
                                and not _LEAD_IN_PHRASE_RE.search(cand)
                                and cand not in seen_req_titles
                            ):
                                seen_req_titles.add(cand)
                                required_chapters.append(cand)
                else:
                    eval_segments.append(seg_text)
            i = j
            continue
        i += 1

    # 预算优先保障“投标文件格式/组成”段，剩余预算再拼评标办法段
    ordered_parts: list[str] = []
    used_len = 0
    for seg in format_segments + eval_segments:
        if not seg.strip():
            continue
        sep_cost = 6 if ordered_parts else 0
        remain = max_chars - used_len - sep_cost
        if remain <= 120:
            break
        piece = seg if len(seg) <= remain else seg[:remain]
        ordered_parts.append(piece)
        used_len += len(piece) + sep_cost

    return "\n\n……\n\n".join(ordered_parts), required_chapters


def build_outline_context(
    text: str,
    actx: dict[str, Any] | None = None,
    scoring_matrix: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """三路召回构建大纲生成上下文（彻底替代 [:8000] 头部盲截）：
    ① 投标文件组成/格式/评标办法锚点整章 + 必备目录骨架；
    ② 全量 scoring_points（含 sp_id、分值、档位）；
    ③ 全量 ★/▲ 条款与废标资格红线。
    """
    from services.interpret.skills.key_points_skill import build_topic_context, scan_starred_lines

    actx = actx if isinstance(actx, dict) else {}

    # ── 路 1：锚点格式/组成整章召回 ──
    format_section, required_chapters = _extract_anchored_format_section(text, max_chars=6000)
    if not format_section and text:
        format_section = build_topic_context(
            text=text,
            keywords=["投标文件", "组成", "格式", "目录", "评标办法", "评分标准", "采购需求", "资格要求"],
            heading_keywords=["投标文件", "评标办法", "评分标准", "采购需求", "招标公告"],
            budget=6000,
            include_head_chars=2200,
            table_boost=True,
        )

    # ── 路 2：全量 scoring_points ──
    scoring_points: list[dict[str, Any]] = []
    raw_sps = actx.get("scoring_points")
    if isinstance(raw_sps, list) and raw_sps:
        for idx, sp in enumerate(raw_sps, start=1):
            if not isinstance(sp, dict):
                continue
            item = str(sp.get("item") or sp.get("name") or "").strip()
            if not item:
                continue
            scoring_points.append({
                "sp_id": str(sp.get("id") or f"SP-{idx:03d}"),
                "category": str(sp.get("category") or "未分类"),
                "item": item,
                "score": float(sp.get("score") or 0),
                "full_score_criteria": str(sp.get("full_score_criteria") or sp.get("criteria") or ""),
                "score_tiers": sp.get("score_tiers") if isinstance(sp.get("score_tiers"), list) else [],
                "suggested_section": str(sp.get("suggested_section") or sp.get("response_section") or ""),
                "clause_no": str(sp.get("clause_no") or ""),
            })
    elif isinstance(scoring_matrix, dict):
        rows = scoring_matrix.get("rows") or scoring_matrix.get("items") or []
        for idx, r in enumerate(rows, start=1):
            if not isinstance(r, dict):
                continue
            item = str(r.get("item") or r.get("name") or "").strip()
            if not item:
                continue
            scoring_points.append({
                "sp_id": str(r.get("id") or f"SP-{idx:03d}"),
                "category": str(r.get("category") or "未分类"),
                "item": item,
                "score": float(r.get("score") or 0),
                "full_score_criteria": str(r.get("criteria") or r.get("full_score_criteria") or ""),
                "score_tiers": r.get("score_tiers") if isinstance(r.get("score_tiers"), list) else [],
                "suggested_section": str(r.get("response_section") or r.get("suggested_section") or ""),
                "clause_no": str(r.get("clause_no") or ""),
            })

    sp_lines: list[str] = []
    for sp in scoring_points:
        tier_str = ""
        if sp["score_tiers"]:
            tier_str = "｜档位:" + "/".join(
                f"{t.get('level', '')}{t.get('range', '')}" for t in sp["score_tiers"][:4] if isinstance(t, dict)
            )
        crit = sp["full_score_criteria"][:80]
        sp_lines.append(
            f"- [{sp['sp_id']}] [{sp['category']}] {sp['item']} ({sp['score']:g}分)"
            + (f"｜{crit}" if crit else "")
            + tier_str
        )
    scoring_text = "\n".join(sp_lines)

    # ── 路 3：全量 ★/▲ 条款与废标资格红线 ──
    mandatory_reqs: list[dict[str, Any]] = []
    seen_req: set[str] = set()

    def _add_req(req_id: str, marker: str, clause_no: str, text_val: str, module: str = "") -> None:
        clean_t = str(text_val or "").strip()
        if not clean_t:
            return
        fp = re.sub(r"\s+", "", clean_t)[:50]
        if fp in seen_req:
            return
        seen_req.add(fp)
        mandatory_reqs.append({
            "req_id": req_id,
            "marker": marker,
            "clause_no": clause_no,
            "module": module,
            "requirement": clean_t,
        })

    for idx, mt in enumerate(actx.get("mandatory_technical") or [], start=1):
        if isinstance(mt, dict):
            _add_req(
                req_id=str(mt.get("id") or f"TP-{idx:03d}"),
                marker=str(mt.get("marker") or ""),
                clause_no=str(mt.get("clause_no") or ""),
                text_val=str(mt.get("requirement") or ""),
                module=str(mt.get("module") or ""),
            )

    for idx, dq in enumerate(actx.get("disqualification_clauses") or [], start=1):
        if isinstance(dq, dict):
            _add_req(
                req_id=str(dq.get("id") or f"DQ-{idx:03d}"),
                marker="红线",
                clause_no=str(dq.get("clause_no") or ""),
                text_val=str(dq.get("content") or dq.get("requirement") or ""),
                module=str(dq.get("category") or "资格废标"),
            )

    if not mandatory_reqs and text:
        for idx, hit in enumerate(scan_starred_lines(text, context_lines=0)[:50], start=1):
            _add_req(
                req_id=f"TP-{idx:03d}",
                marker=str(hit.get("marker") or ""),
                clause_no=str(hit.get("clause_no") or ""),
                text_val=str(hit.get("requirement") or ""),
                module=str(hit.get("module") or ""),
            )

    req_lines = [
        f"- [{r['req_id']}] {r['marker']} {r['clause_no']} {r['module']} {r['requirement'][:100]}".strip()
        for r in mandatory_reqs
    ]
    mandatory_text = "\n".join(req_lines)

    # 汇总三路文本
    summary_parts: list[str] = []
    if required_chapters:
        summary_parts.append(
            "【法定必备投标文件组成骨架（必须按顺序完整保留）】\n"
            + "\n".join(f"{i}. {t}" for i, t in enumerate(required_chapters, 1))
        )
    if format_section:
        summary_parts.append(f"【一、投标文件组成/格式与评标办法原文】\n{format_section}")
    if scoring_text:
        summary_parts.append(f"【二、全量评分细则（含 sp_id）】\n{scoring_text}")
    if mandatory_text:
        summary_parts.append(f"【三、全量 ★/▲ 实质性要求与废标资格红线（含 req_id）】\n{mandatory_text[:4000]}")

    return {
        "format_section": format_section,
        "required_chapters": required_chapters,
        "scoring_points": scoring_points,
        "scoring_text": scoring_text,
        "mandatory_reqs": mandatory_reqs,
        "mandatory_text": mandatory_text,
        "summary_text": "\n\n".join(summary_parts)[:16000],
    }


# ─────────────────────────────────────────────
# 节点归一化、校验与覆盖度计算
# ─────────────────────────────────────────────

def _fix_outline_node(node: dict, parent_id: str = "", seq: int = 0, level: int = 1) -> dict:
    """Fix and normalize a single outline node while preserving enriched fields."""
    node_id = str(node.get("id", "")).strip()
    if not node_id or node_id in (" ", "null", "None"):
        node_id = f"{parent_id}.{seq}" if parent_id else str(seq)

    try:
        node_level = int(node.get("level", level))
    except (ValueError, TypeError):
        node_level = level

    title = str(node.get("title", "")).strip()
    title = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f]", "", title)
    if re.match(r"^[:\s]*null\s*$", title, re.IGNORECASE):
        title = ""
    title = re.sub(r"^:\s*", "", title)
    if not title:
        title = f"章节 {node_id}"

    children = node.get("children", [])
    if not isinstance(children, list):
        children = []

    fixed_children = []
    for i, child in enumerate(children):
        if isinstance(child, dict):
            fixed_children.append(_fix_outline_node(child, node_id, i + 1, node_level + 1))

    fixed: dict[str, Any] = {
        "id": node_id,
        "title": title,
        "level": node_level,
        "children": fixed_children,
    }
    if node_level == 1:
        ctype = classify_chapter_type(title, node)
        fixed["chapter_type"] = ctype
        raw_tw = node.get("target_words")
        fixed["target_words"] = (
            int(raw_tw)
            if isinstance(raw_tw, (int, float)) and int(raw_tw) >= 500
            else estimate_chapter_target_words(title, fixed, ctype)
        )
        if isinstance(node.get("score_mapping"), list):
            fixed["score_mapping"] = list(node["score_mapping"])
        else:
            fixed["score_mapping"] = []
        if isinstance(node.get("req_mapping"), list):
            fixed["req_mapping"] = list(node["req_mapping"])
        else:
            fixed["req_mapping"] = []
    if node.get("description"):
        fixed["description"] = str(node["description"]).strip()
    return fixed


def _fix_outline(data: dict) -> dict:
    """Fix and normalize the entire outline structure."""
    if not isinstance(data, dict):
        logger.warning(f"[OutlineGenSkill] _fix_outline: data不是dict, type={type(data)}")
        return {"chapters": []}

    chapters = data.get("chapters", [])
    if not isinstance(chapters, list):
        for key in ("sections", "items", "nodes", "outline"):
            alt = data.get(key)
            if isinstance(alt, list):
                chapters = alt
                break
        else:
            chapters = []

    fixed_chapters = []
    for i, chapter in enumerate(chapters):
        if isinstance(chapter, dict):
            fixed_chapters.append(_fix_outline_node(chapter, "", i + 1, 1))
        elif isinstance(chapter, str):
            fixed_chapters.append(_fix_outline_node({"title": chapter.strip() or f"章节 {i+1}"}, "", i + 1, 1))

    result: dict[str, Any] = {"chapters": fixed_chapters}
    score_mapping = data.get("score_mapping", {})
    if score_mapping and isinstance(score_mapping, dict):
        result["score_mapping"] = score_mapping
    return result


def _collect_node_text(node: dict) -> str:
    parts = [str(node.get("title") or ""), str(node.get("description") or "")]
    for c in node.get("children") or []:
        if isinstance(c, dict):
            parts.append(_collect_node_text(c))
    return " ".join(p for p in parts if p)


def _enrich_and_compute_coverage(
    outline: dict[str, Any],
    outline_ctx: dict[str, Any],
    mode: str,
) -> dict[str, Any]:
    """校验 LLM 填充的 sp_id/req_id，用双字词组+关键词算法兜底填充缺失映射，并计算 coverage。"""
    chapters = outline.get("chapters") or []
    scoring_points = outline_ctx.get("scoring_points") or []
    mandatory_reqs = outline_ctx.get("mandatory_reqs") or []
    required_chapters = outline_ctx.get("required_chapters") or []

    sp_by_id = {sp["sp_id"]: sp for sp in scoring_points}
    req_by_id = {r["req_id"]: r for r in mandatory_reqs}

    chapter_texts = {ch["id"]: _collect_node_text(ch) for ch in chapters if isinstance(ch, dict)}

    mapped_sp_ids: set[str] = set()
    mapped_req_ids: set[str] = set()
    legacy_score_map: dict[str, str] = {}

    # 1) 校验每个章节已有的 score_mapping / req_mapping（只接受真实存在的 ID）
    for ch in chapters:
        if not isinstance(ch, dict):
            continue
        ch["chapter_type"] = classify_chapter_type(ch.get("title", ""), ch)
        if not ch.get("target_words"):
            ch["target_words"] = estimate_chapter_target_words(ch.get("title", ""), ch, ch["chapter_type"])

        valid_sp_list: list[dict[str, Any]] = []
        seen_sp_local: set[str] = set()
        for entry in ch.get("score_mapping") or []:
            sp_id = ""
            if isinstance(entry, str):
                sp_id = entry.strip()
            elif isinstance(entry, dict):
                sp_id = str(entry.get("sp_id") or entry.get("id") or "").strip()
            if sp_id in sp_by_id and sp_id not in seen_sp_local:
                seen_sp_local.add(sp_id)
                sp_obj = sp_by_id[sp_id]
                valid_sp_list.append({"sp_id": sp_id, "score": sp_obj["score"]})
                mapped_sp_ids.add(sp_id)
                legacy_score_map[sp_obj["item"]] = ch["id"]
        ch["score_mapping"] = valid_sp_list

        valid_req_list: list[dict[str, Any]] = []
        seen_req_local: set[str] = set()
        for entry in ch.get("req_mapping") or []:
            req_id = ""
            if isinstance(entry, str):
                req_id = entry.strip()
            elif isinstance(entry, dict):
                req_id = str(entry.get("req_id") or entry.get("id") or "").strip()
            if req_id in req_by_id and req_id not in seen_req_local:
                seen_req_local.add(req_id)
                r_obj = req_by_id[req_id]
                valid_req_list.append({
                    "req_id": req_id,
                    "marker": r_obj["marker"],
                    "clause_no": r_obj["clause_no"],
                })
                mapped_req_ids.add(req_id)
        ch["req_mapping"] = valid_req_list

    # 2) 对未映射的 scoring_points 用高置信双字词组/关键词重合度兜底映射（>=6.0），低置信项保留在 unmapped_sp
    unmapped_sp: list[str] = []
    auto_mapped_sp: list[str] = []
    if chapters:
        for sp in scoring_points:
            sp_id = sp["sp_id"]
            if sp_id in mapped_sp_ids:
                continue
            query = f"{sp['item']} {sp.get('suggested_section', '')}".strip()
            best_ch: dict | None = None
            best_val = 0.0
            for ch in chapters:
                sc = _keyword_bigram_score(query, chapter_texts.get(ch["id"], ch["title"]))
                if sp.get("suggested_section"):
                    sc += _keyword_bigram_score(sp["suggested_section"], ch["title"]) * 1.2
                if sc > best_val:
                    best_val = sc
                    best_ch = ch
            if best_ch is not None and best_val >= 6.0:
                best_ch["score_mapping"].append({"sp_id": sp_id, "score": sp["score"], "auto": True})
                mapped_sp_ids.add(sp_id)
                auto_mapped_sp.append(sp_id)
                legacy_score_map[sp["item"]] = best_ch["id"]
            else:
                unmapped_sp.append(sp_id)
    else:
        unmapped_sp = [sp["sp_id"] for sp in scoring_points]

    # 3) 对未映射的 ★/▲ 与废标红线用高置信双字词组/关键词重合度兜底映射（>=6.0）；
    # 绝不把未映射 ★ 盲塞进偏离章抹平 unmapped_req，确保前端能真实告警缺失覆盖
    unmapped_req: list[str] = []
    auto_mapped_req: list[str] = []
    if chapters:
        for req in mandatory_reqs:
            req_id = req["req_id"]
            if req_id in mapped_req_ids:
                continue
            query = f"{req.get('module', '')} {req.get('requirement', '')[:80]}".strip()
            best_ch = None
            best_val = 0.0
            for ch in chapters:
                sc = _keyword_bigram_score(query, chapter_texts.get(ch["id"], ch["title"]))
                if sc > best_val:
                    best_val = sc
                    best_ch = ch
            if best_ch is not None and best_val >= 6.0:
                best_ch["req_mapping"].append({
                    "req_id": req_id,
                    "marker": req["marker"],
                    "clause_no": req["clause_no"],
                    "auto": True,
                })
                mapped_req_ids.add(req_id)
                auto_mapped_req.append(req_id)
            else:
                unmapped_req.append(req_id)
    else:
        unmapped_req = [r["req_id"] for r in mandatory_reqs]

    # 4) 检查法定必备组成骨架覆盖情况
    format_missing: list[str] = []
    for req_title in required_chapters:
        matched = any(
            _keyword_bigram_score(req_title, ch.get("title", "")) >= 5.0
            for ch in chapters
            if isinstance(ch, dict)
        )
        if not matched:
            format_missing.append(req_title)

    # 未对应项的可读明细（条款号 / 要求摘要），供前端定位；unmapped_sp / unmapped_req 仍保留内部 ID 以兼容旧调用方
    sp_by_id = {sp["sp_id"]: sp for sp in scoring_points}
    req_by_id = {r["req_id"]: r for r in mandatory_reqs}
    unmapped_sp_items = [
        {
            "sp_id": sp_id,
            "item": str(sp_by_id.get(sp_id, {}).get("item") or ""),
            "score": sp_by_id.get(sp_id, {}).get("score"),
        }
        for sp_id in unmapped_sp
    ]
    unmapped_req_items = [
        {
            "req_id": req_id,
            "marker": str(req_by_id.get(req_id, {}).get("marker") or ""),
            "clause_no": str(req_by_id.get(req_id, {}).get("clause_no") or ""),
            "requirement": str(req_by_id.get(req_id, {}).get("requirement") or "")[:120],
        }
        for req_id in unmapped_req
    ]

    outline["score_mapping"] = legacy_score_map
    outline["coverage"] = {
        "unmapped_sp": unmapped_sp,
        "unmapped_req": unmapped_req,
        "unmapped_sp_items": unmapped_sp_items,
        "unmapped_req_items": unmapped_req_items,
        "format_missing": format_missing,
        "auto_mapped_sp": auto_mapped_sp,
        "auto_mapped_req": auto_mapped_req,
    }
    return outline


def compute_outline_coverage(
    chapters: list[dict[str, Any]],
    document_text: str = "",
    actx: dict[str, Any] | None = None,
    scoring_matrix: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """针对当前大纲章节列表无副作用地重算根节点 coverage（供 PUT /outline 保存时调用）。"""
    outline_ctx = build_outline_context(
        document_text or "",
        actx=actx if isinstance(actx, dict) else None,
        scoring_matrix=scoring_matrix if isinstance(scoring_matrix, dict) else None,
    )
    cloned_chapters = [
        _fix_outline_node(dict(ch), "", idx + 1, 1)
        for idx, ch in enumerate(chapters or [])
        if isinstance(ch, dict)
    ]
    enriched = _enrich_and_compute_coverage({"chapters": cloned_chapters}, outline_ctx, mode="aligned")
    return enriched.get("coverage", {"unmapped_sp": [], "unmapped_req": [], "format_missing": []})


def _validate_outline(outline: dict) -> str | None:
    """校验大纲结构完整性，返回错误信息或 None。"""
    chapters = outline.get("chapters", [])
    if not chapters:
        return "大纲章节为空"
    if len(chapters) < 3:
        return f"一级目录数量过少({len(chapters)}个)，至少需要3个"
    chapters_with_children = sum(1 for c in chapters if c.get("children"))
    if chapters_with_children < len(chapters) * 0.5:
        return f"大部分一级目录缺少二级子目录({chapters_with_children}/{len(chapters)})"
    return None


# ─────────────────────────────────────────────
# 已有大纲摘要与章节匹配（供按意见重写大纲使用）
# ─────────────────────────────────────────────

_HEADING_PREFIX_RE = re.compile(
    r"^(?:第[一二三四五六七八九十百零\d]+[章部分节篇]\s*|[一二三四五六七八九十]+[、.．]\s*|\d+(?:\.\d+)*[、.．\s]+)"
)


def _strip_heading_prefix(title: str) -> str:
    cleaned = str(title or "").strip()
    return _HEADING_PREFIX_RE.sub("", cleaned).strip() or cleaned


def _normalize_current_outline_chapters(current_outline: Any) -> list[dict[str, Any]]:
    """将已有大纲（list[dict] 或 {chapters: [...]}）统一规范为一级章节 dict 列表。"""
    if isinstance(current_outline, dict):
        for key in ("chapters", "sections", "items", "nodes", "outline"):
            val = current_outline.get(key)
            if isinstance(val, list):
                return [x for x in val if isinstance(x, dict)]
        return []
    if isinstance(current_outline, list):
        return [x for x in current_outline if isinstance(x, dict)]
    return []


def _format_outline_summary(chapters: list[dict[str, Any]], max_chars: int = 4500) -> str:
    """将已有大纲树格式化为紧凑可读的层级文本摘要，供 LLM 按意见定向重写。"""
    if not chapters:
        return ""
    lines: list[str] = []
    used = 0
    truncated = False

    def _append_line(line: str) -> bool:
        nonlocal used, truncated
        cost = len(line) + (1 if lines else 0)
        if used + cost > max_chars - 24:
            truncated = True
            return False
        lines.append(line)
        used += cost
        return True

    for i, ch in enumerate(chapters, start=1):
        if not isinstance(ch, dict):
            continue
        title = str(ch.get("title") or f"章节 {i}").strip()
        meta_parts: list[str] = []
        ctype = str(ch.get("chapter_type") or "").strip()
        if ctype:
            meta_parts.append(ctype)
        raw_sp = ch.get("score_mapping")
        if isinstance(raw_sp, list) and raw_sp:
            sp_tags: list[str] = []
            for entry in raw_sp[:6]:
                if isinstance(entry, str) and entry.strip():
                    sp_tags.append(entry.strip())
                elif isinstance(entry, dict):
                    sid = str(entry.get("sp_id") or entry.get("id") or "").strip()
                    if sid:
                        sp_tags.append(sid)
            if sp_tags:
                meta_parts.append("评分:" + ",".join(sp_tags))
        meta_suffix = f" [{' | '.join(meta_parts)}]" if meta_parts else ""
        if not _append_line(f"{i}. {title}{meta_suffix}"):
            break

        children = ch.get("children") if isinstance(ch.get("children"), list) else []
        for j, sub in enumerate(children, start=1):
            if not isinstance(sub, dict):
                continue
            sub_title = str(sub.get("title") or "").strip()
            if not sub_title:
                continue
            if not _append_line(f"   {i}.{j} {sub_title}"):
                break
            sub_children = sub.get("children") if isinstance(sub.get("children"), list) else []
            for k, leaf in enumerate(sub_children, start=1):
                if not isinstance(leaf, dict):
                    continue
                leaf_title = str(leaf.get("title") or "").strip()
                if not leaf_title:
                    continue
                if not _append_line(f"      {i}.{j}.{k} {leaf_title}"):
                    break
            if truncated:
                break
        if truncated:
            break

    if truncated:
        lines.append("...（其余目录略）")
    return "\n".join(lines)


def _find_matching_existing_chapter(
    new_title: str,
    existing_chapters: list[dict[str, Any]],
) -> dict[str, Any] | None:
    """按标题在已有大纲中定位与新一级章节最匹配的旧章（用于 Step2 延续合理子节）。"""
    if not new_title or not existing_chapters:
        return None
    norm_new = _strip_heading_prefix(new_title).lower()
    raw_new = new_title.strip().lower()

    for ch in existing_chapters:
        old_title = str(ch.get("title") or "").strip()
        if not old_title:
            continue
        if old_title.lower() == raw_new or _strip_heading_prefix(old_title).lower() == norm_new:
            return ch

    best_ch: dict[str, Any] | None = None
    best_score = 0.0
    for ch in existing_chapters:
        old_title = str(ch.get("title") or "").strip()
        if not old_title:
            continue
        sc = _keyword_bigram_score(norm_new, _strip_heading_prefix(old_title))
        if sc > best_score:
            best_score = sc
            best_ch = ch
    return best_ch if best_score >= 8.0 else None


def _format_single_chapter_suboutline(chapter: dict[str, Any], max_chars: int = 1200) -> str:
    """格式化单个已有章节的二三级子目录摘要，供 Step2 参考。"""
    children = chapter.get("children") if isinstance(chapter.get("children"), list) else []
    if not children:
        return ""
    lines: list[str] = []
    used = 0
    for j, sub in enumerate(children, start=1):
        if not isinstance(sub, dict):
            continue
        sub_title = str(sub.get("title") or "").strip()
        if not sub_title:
            continue
        line = f"- {j}. {sub_title}"
        if used + len(line) + 1 > max_chars:
            break
        lines.append(line)
        used += len(line) + 1
        sub_children = sub.get("children") if isinstance(sub.get("children"), list) else []
        for k, leaf in enumerate(sub_children, start=1):
            if not isinstance(leaf, dict):
                continue
            leaf_title = str(leaf.get("title") or "").strip()
            if not leaf_title:
                continue
            leaf_line = f"  - {j}.{k} {leaf_title}"
            if used + len(leaf_line) + 1 > max_chars:
                break
            lines.append(leaf_line)
            used += len(leaf_line) + 1
    return "\n".join(lines)


# ─────────────────────────────────────────────
# Prompt 模板（保留 "一级目录" / "二三级子目录" 关键子串以兼容测试桩）
# ─────────────────────────────────────────────

def _build_step1_messages(
    outline_ctx: dict[str, Any],
    mode: str,
    feedback: str = "",
    current_outline_summary: str = "",
) -> list[dict]:
    """构建 Step1 一级目录生成的消息列表（系统提示词保留 '一级目录'）。"""
    required_chapters = outline_ctx.get("required_chapters") or []
    scoring_text = outline_ctx.get("scoring_text") or ""
    mandatory_text = outline_ctx.get("mandatory_text") or ""
    format_section = outline_ctx.get("format_section") or ""
    clean_feedback = (feedback or "").strip()
    clean_existing = (current_outline_summary or "").strip()

    skeleton_rule = ""
    if required_chapters:
        skeleton_rule = (
            "【硬约束】招标文件已明确规定投标文件必备组成顺序，一级目录必须完整保留以下章节名称与顺序，不得遗漏：\n"
            + "\n".join(f"  {i}. {t}" for i, t in enumerate(required_chapters, 1))
            + "\n\n"
        )

    feedback_rule = ""
    if clean_feedback:
        feedback_rule = (
            "\n\n【用户修改/重写指令（高优先级）】\n"
            "本次为按用户修改意见定向重写标书一级目录：\n"
            "1. 必须逐条严格落实用户的修改意见（包括新增/删除/合并/拆分章节、调整章节顺序、补充专项方案或突出特定侧重点、调整篇幅权重等）；\n"
            "2. 对用户未要求改动的原有合理章节，尽量保持名称与结构延续性；\n"
            "3. 在满足用户修改意见的同时，不得丢失招标文件的实质性响应、法定必备组成、评分项（score_mapping）与 ★/▲ 条款（req_mapping）覆盖；\n"
            "4. 若用户明确指定章节数量或结构精简要求，优先遵从用户意见；仍严格按上述 JSON 格式输出完整一级目录。"
        )

    if mode == "aligned" and scoring_text:
        system_msg = (
            "你是一个专业的标书编写专家。根据提供的招标文件三路召回上下文和评分标准，"
            "生成投标文件的一级目录结构。\n\n"
            + skeleton_rule
            + "要求：\n"
            "1. 一级目录名称要专业、准确，符合投标文件规范。\n"
            "2. 一级目录名称要尽量与招标文件必备组成和评分标准中的章节名称一致。\n"
            "3. 一级目录必须覆盖所有评分项（在每章 score_mapping 中填入对应 sp_id 数组）和全部 ★/▲ 实质性条款（在 req_mapping 中填入对应 req_id 数组）。\n"
            "4. 一般包含8-15个一级章节，为每章标注 chapter_type（business|tech|impl|service|deviation|form）。\n"
            "5. 必须包含：投标函、资格审查、技术方案、商务报价等基本章节。\n"
            "6. 返回标准 JSON 格式，只返回 JSON，不要输出任何其他内容。\n\n"
            "JSON 格式要求：\n"
            '{"chapters": [{"title": "章节标题", "chapter_type": "tech", "description": "本章内容概述", '
            '"score_mapping": ["SP-001"], "req_mapping": ["TP-001"]}]}'
            + feedback_rule
        )
        user_msgs = [
            {"role": "user", "content": f"招标文件组成与格式核心原文：\n{format_section[:6000]}"},
            {"role": "user", "content": f"全量评分标准（含 sp_id）：\n{scoring_text[:5000]}"},
        ]
        if mandatory_text:
            user_msgs.append({"role": "user", "content": f"全量 ★/▲ 与废标红线（含 req_id）：\n{mandatory_text[:4000]}"})
        if clean_feedback:
            if clean_existing:
                user_msgs.append({
                    "role": "user",
                    "content": f"当前已有标书目录结构（请在此基线上按用户意见定向重写）：\n{clean_existing}",
                })
            user_msgs.append({
                "role": "user",
                "content": f"用户修改意见（必须逐条严格落实）：\n{clean_feedback[:3000]}",
            })
            user_msgs.append({
                "role": "user",
                "content": "请结合以上招标文件要求、评分标准、实质性条款、当前已有目录与用户修改意见，输出修订后的完整一级目录结构（JSON）。",
            })
        else:
            user_msgs.append({"role": "user", "content": "请根据以上招标文件、评分标准与实质性要求，生成投标文件的一级目录结构。"})
    else:
        system_msg = (
            "你是一个专业的标书编写专家。根据提供的招标文件内容，"
            "生成投标文件的一级目录结构。\n\n"
            + skeleton_rule
            + "要求：\n"
            "1. 一级目录名称要专业、准确，符合投标文件规范。\n"
            "2. 一般包含8-15个一级章节，为每章标注 chapter_type（business|tech|impl|service|deviation|form）。\n"
            "3. 必须包含：投标函、资格审查、技术方案、商务报价等基本章节。\n"
            "4. 返回标准 JSON 格式，只返回 JSON，不要输出任何其他内容。\n\n"
            "JSON 格式要求：\n"
            '{"chapters": [{"title": "章节标题", "chapter_type": "tech", "description": "本章内容概述"}]}'
            + feedback_rule
        )
        user_msgs = [
            {"role": "user", "content": f"招标文件核心上下文：\n{outline_ctx.get('summary_text', '')[:8000]}"},
        ]
        if clean_feedback:
            if clean_existing:
                user_msgs.append({
                    "role": "user",
                    "content": f"当前已有标书目录结构（请在此基线上按用户意见定向重写）：\n{clean_existing}",
                })
            user_msgs.append({
                "role": "user",
                "content": f"用户修改意见（必须逐条严格落实）：\n{clean_feedback[:3000]}",
            })
            user_msgs.append({
                "role": "user",
                "content": "请结合以上招标文件内容、当前已有目录与用户修改意见，输出修订后的完整一级目录结构（JSON）。",
            })
        else:
            user_msgs.append({"role": "user", "content": "请根据以上招标文件内容，生成投标文件的一级目录结构。"})

    return [{"role": "system", "content": system_msg}] + user_msgs


def _select_chapter_step2_context(
    chapter: dict[str, Any],
    outline_ctx: dict[str, Any],
) -> str:
    """为 Step2 提取与当前一级章节直接相关的评分项与 ★/▲ 条款（取代原 scoring_text[:500]）。"""
    title = str(chapter.get("title") or "")
    desc = str(chapter.get("description") or "")
    ch_query = f"{title} {desc}".strip()

    sp_ids = set()
    for entry in chapter.get("score_mapping") or []:
        if isinstance(entry, str):
            sp_ids.add(entry.strip())
        elif isinstance(entry, dict):
            sp_ids.add(str(entry.get("sp_id") or entry.get("id") or "").strip())

    req_ids = set()
    for entry in chapter.get("req_mapping") or []:
        if isinstance(entry, str):
            req_ids.add(entry.strip())
        elif isinstance(entry, dict):
            req_ids.add(str(entry.get("req_id") or entry.get("id") or "").strip())

    chosen_sp: list[dict] = []
    for sp in outline_ctx.get("scoring_points") or []:
        if sp["sp_id"] in sp_ids:
            chosen_sp.append(sp)
    if not chosen_sp:
        scored = [
            (_keyword_bigram_score(f"{sp['item']} {sp.get('suggested_section', '')}", ch_query), sp)
            for sp in (outline_ctx.get("scoring_points") or [])
        ]
        scored = [x for x in scored if x[0] > 0]
        scored.sort(key=lambda x: -x[0])
        chosen_sp = [x[1] for x in scored[:6]]

    chosen_req: list[dict] = []
    for req in outline_ctx.get("mandatory_reqs") or []:
        if req["req_id"] in req_ids:
            chosen_req.append(req)
    if not chosen_req:
        scored_r = [
            (_keyword_bigram_score(f"{r.get('module', '')} {r.get('requirement', '')[:60]}", ch_query), r)
            for r in (outline_ctx.get("mandatory_reqs") or [])
        ]
        scored_r = [x for x in scored_r if x[0] > 0]
        scored_r.sort(key=lambda x: -x[0])
        chosen_req = [x[1] for x in scored_r[:6]]

    parts: list[str] = []
    if chosen_sp:
        parts.append(
            "本章关联评分标准：\n"
            + "\n".join(
                f"- [{sp['sp_id']}] {sp['item']}({sp['score']:g}分)：{sp.get('full_score_criteria', '')[:100]}"
                for sp in chosen_sp
            )
        )
    if chosen_req:
        parts.append(
            "本章关联 ★/▲ 实质性要求：\n"
            + "\n".join(
                f"- [{r['req_id']}] {r.get('marker', '')} {r.get('requirement', '')[:100]}"
                for r in chosen_req
            )
        )
    return "\n\n".join(parts)[:2000]


def _build_step2_messages(
    chapter_title: str,
    chapter_desc: str,
    chapter_context: str,
    feedback: str = "",
    existing_suboutline: str = "",
) -> list[dict]:
    """构建 Step2 二三级子目录生成的消息列表（系统提示词保留 '二三级子目录'）。"""
    clean_feedback = (feedback or "").strip()
    clean_existing_sub = (existing_suboutline or "").strip()

    feedback_rule = ""
    if clean_feedback:
        feedback_rule = (
            "\n\n【用户修改/重写指令（高优先级）】\n"
            "本次为按用户修改意见定向重写目录，请严格落实用户意见中涉及本章的所有要求：\n"
            "- 若用户要求精简、缩减或取消三级子目录（如仅保留一二级目录），请严格遵从，可将二级节点的 children 置为空数组 []；\n"
            "- 若用户要求突出某类方案或增删特定子节，请在本章子目录中充分体现；\n"
            "- 对用户未要求改动的原有合理子节可适当保留延续性，同时确保覆盖本章关联的评分点与★要求。"
        )

    system_msg = (
        "你是专业的标书目录规划专家。为指定一级章节生成二三级子目录。\n\n"
        "【严格规则】\n"
        "1. 只生成3-5个二级目录，每个二级下2-3个三级目录，确保覆盖本章关联的评分点与★要求\n"
        "2. 每个目录节点只有title字段，不要添加description等其他字段\n"
        "3. 不要生成超过3级的目录\n"
        "4. 只返回JSON，不要输出任何解释\n\n"
        "【输出格式】\n"
        '{"children": [{"title": "二级标题", "children": [{"title": "三级标题"}]}]}'
        + feedback_rule
    )

    user_content = f"一级章节：{chapter_title}"
    if chapter_desc:
        user_content += f"\n说明：{chapter_desc[:120]}"

    user_msgs = [{"role": "user", "content": user_content}]
    if chapter_context:
        user_msgs.append({"role": "user", "content": chapter_context})
    if clean_feedback:
        if clean_existing_sub:
            user_msgs.append({
                "role": "user",
                "content": f"本章原有子目录参考：\n{clean_existing_sub}",
            })
        user_msgs.append({
            "role": "user",
            "content": f"用户全局修改意见（凡涉及本章内容、层级或篇幅的要求必须严格落实）：\n{clean_feedback[:2000]}",
        })
        user_msgs.append({"role": "user", "content": "请结合本章关联要点与用户修改意见，生成修订后的子目录（JSON）。"})
    else:
        user_msgs.append({"role": "user", "content": "请生成该一级章节下的二三级子目录。"})

    return [{"role": "system", "content": system_msg}] + user_msgs


def _build_one_shot_messages(
    outline_ctx: dict[str, Any],
    mode: str,
    feedback: str = "",
    current_outline_summary: str = "",
) -> list[dict]:
    """构建一次性生成完整大纲的消息列表（保留 '一级目录' 关键词）。"""
    clean_feedback = (feedback or "").strip()
    clean_existing = (current_outline_summary or "").strip()

    feedback_rule = ""
    if clean_feedback:
        feedback_rule = (
            "\n\n【用户修改/重写指令（高优先级）】\n"
            "本次为按用户修改意见定向重写标书目录：\n"
            "1. 必须逐条严格落实用户的修改意见（包括新增/删除/合并/拆分章节、调整章节顺序或层级深度、突出特定业务侧重点等）；\n"
            "2. 若用户要求精简或取消三级子目录，请严格遵从，不必强行凑满三级；\n"
            "3. 对用户未要求改动的原有合理章节，尽量保持名称与结构延续性；\n"
            "4. 在满足用户修改意见的同时，不得丢失招标文件的实质性响应、评分项（score_mapping）与 ★/▲ 条款（req_mapping）覆盖。"
        )

    system_msg = (
        "你是具有十年经验的资深投标文件目录规划专家。"
        "请根据招标文件内容生成完整的三级目录大纲。\n\n"
        "要求：\n"
        "1. 目录结构要全面覆盖投标文件的所有必要章节。\n"
        "2. 章节名称要专业、准确，符合投标文件规范。\n"
        "3. 一级目录8-15个，每个一级目录下3-5个二级节，每个二级节下2-3个三级小节。\n"
        "4. 必须包含：投标函、资格审查、技术方案、商务报价等基本章节。\n"
        "5. 返回标准 JSON 格式，只返回 JSON，不要输出任何其他内容。\n\n"
        "JSON 格式要求：\n"
        '{"chapters": [{"id": "1", "title": "章节标题", "level": 1, "chapter_type": "tech", '
        '"score_mapping": ["SP-001"], "req_mapping": ["TP-001"], '
        '"children": [{"id": "1.1", "title": "子标题", "level": 2, '
        '"children": [{"id": "1.1.1", "title": "小节标题", "level": 3, "children": []}]}]}]}'
        + feedback_rule
    )

    user_msgs = [{"role": "user", "content": f"招标文件三路召回上下文：\n{outline_ctx.get('summary_text', '')[:12000]}"}]
    if clean_feedback:
        if clean_existing:
            user_msgs.append({
                "role": "user",
                "content": f"当前已有标书目录结构（请在此基线上按用户意见定向重写）：\n{clean_existing}",
            })
        user_msgs.append({
            "role": "user",
            "content": f"用户修改意见（必须逐条严格落实）：\n{clean_feedback[:3000]}",
        })
        if mode == "aligned":
            user_msgs.append({"role": "user", "content": "请结合招标文件要求、当前已有目录与用户修改意见，输出修订后的完整目录大纲（JSON），确保覆盖所有评分要点与★条款。"})
        else:
            user_msgs.append({"role": "user", "content": "请结合招标文件内容、当前已有目录与用户修改意见，输出修订后的完整目录大纲（JSON）。"})
    elif mode == "aligned":
        user_msgs.append({"role": "user", "content": "请生成完整的三级目录大纲，确保覆盖所有评分要点与★条款。"})
    else:
        user_msgs.append({"role": "user", "content": "请生成完整的三级目录大纲。"})

    return [{"role": "system", "content": system_msg}] + user_msgs


# ─────────────────────────────────────────────
# 主 Skill 类
# ─────────────────────────────────────────────

class OutlineGenSkill(Skill):
    name = "outline_gen"
    description = "大纲生成(三路召回+分步模式+按意见重写+映射校验与覆盖度计算)"
    category = "generate"
    version = "6.1.0"
    triggers = ["大纲", "目录", "提纲"]

    STEP2_MAX_TOKENS = 2048

    async def execute(self, ctx: SkillContext) -> SkillResult:
        mode = ctx.parameters.get("mode", "aligned")
        document_text = ctx.parameters.get("document_text", "")
        scoring_matrix = ctx.parameters.get("scoring_matrix", {})
        analysis_context = ctx.parameters.get("analysis_context")
        feedback = str(
            ctx.parameters.get("feedback")
            or ctx.parameters.get("revision_instruction")
            or ""
        ).strip()
        current_outline = ctx.parameters.get("current_outline")

        # 若调用方未显式传 analysis_context 但传了 db+project_id，自动从 Analysis 加载
        if analysis_context is None and ctx.db is not None and ctx.project_id:
            try:
                from sqlalchemy import select
                from services.check.skills._passage_matcher import extract_analysis_context
                from services.models import Analysis

                ana = (
                    await ctx.db.execute(select(Analysis).where(Analysis.project_id == ctx.project_id))
                ).scalar_one_or_none()
                if ana is not None:
                    analysis_context = extract_analysis_context(ana)
            except Exception as e:
                logger.debug(f"[OutlineGenSkill] 自动读取 Analysis 跳过: {e}")

        # 若存在修改意见但未传入当前大纲基线，尝试从数据库读取项目当前已保存的大纲
        if feedback and not current_outline and ctx.db is not None and ctx.project_id:
            try:
                from sqlalchemy import select
                from services.models import Outline

                existing_ol = (
                    await ctx.db.execute(select(Outline).where(Outline.project_id == ctx.project_id))
                ).scalar_one_or_none()
                if existing_ol and existing_ol.tree:
                    current_outline = existing_ol.tree
            except Exception as e:
                logger.debug(f"[OutlineGenSkill] 自动读取已有大纲跳过: {e}")

        existing_chapters = _normalize_current_outline_chapters(current_outline) if feedback else []

        if not document_text and not existing_chapters:
            return SkillResult(success=False, error="招标文件内容为空")

        outline_ctx = build_outline_context(
            document_text,
            actx=analysis_context if isinstance(analysis_context, dict) else None,
            scoring_matrix=scoring_matrix if isinstance(scoring_matrix, dict) else None,
        )

        logger.info(
            f"[OutlineGenSkill] mode={mode}, 文档长度={len(document_text)}字符, "
            f"scoring_points={len(outline_ctx['scoring_points'])}, "
            f"mandatory_reqs={len(outline_ctx['mandatory_reqs'])}, "
            f"required_chapters={len(outline_ctx['required_chapters'])}, "
            f"has_feedback={bool(feedback)}, baseline_chapters={len(existing_chapters)}"
        )

        try:
            result = await self._step_by_step_generate(
                ctx,
                outline_ctx,
                mode,
                feedback=feedback,
                existing_chapters=existing_chapters,
            )
            outline = result.data.get("outline", {})
            validation_error = _validate_outline(outline)
            if validation_error:
                logger.warning(
                    f"[OutlineGenSkill] 分步生成结果校验失败: {validation_error}，降级到一次性生成"
                )
                result = await self._one_shot_generate(
                    ctx,
                    outline_ctx,
                    mode,
                    feedback=feedback,
                    existing_chapters=existing_chapters,
                )
            return result
        except Exception as e:
            logger.warning(f"[OutlineGenSkill] 分步生成异常: {e}，降级到一次性生成")
            return await self._one_shot_generate(
                ctx,
                outline_ctx,
                mode,
                feedback=feedback,
                existing_chapters=existing_chapters,
            )

    async def _step_by_step_generate(
        self,
        ctx: SkillContext,
        outline_ctx: dict[str, Any],
        mode: str,
        *,
        feedback: str = "",
        existing_chapters: list[dict[str, Any]] | None = None,
    ) -> SkillResult:
        """分步生成大纲：先一级目录 → 再逐个二三级子目录 → 校验并计算覆盖度。"""
        t0 = time.monotonic()
        clean_feedback = (feedback or "").strip()
        baseline_chapters = list(existing_chapters or []) if clean_feedback else []
        current_outline_summary = (
            _format_outline_summary(baseline_chapters) if clean_feedback and baseline_chapters else ""
        )

        # ── Step 1: 生成一级目录 ──
        messages = _build_step1_messages(
            outline_ctx,
            mode,
            feedback=clean_feedback,
            current_outline_summary=current_outline_summary,
        )
        logger.info(
            f"[OutlineGenSkill] Step1: 生成一级目录, mode={mode}, has_feedback={bool(clean_feedback)}"
        )

        llm_temp = _resolve_outline_temperature(ctx.llm, ctx.parameters.get("temperature"))
        step1_kwargs: dict[str, Any] = {"messages": messages}
        if llm_temp is not None:
            step1_kwargs["temperature"] = llm_temp
        step1_result = await ctx.llm.collect_json(**step1_kwargs)
        top_chapters = step1_result.get("chapters", []) if isinstance(step1_result, dict) else []
        if not isinstance(top_chapters, list) or not top_chapters:
            logger.warning("[OutlineGenSkill] Step1: 一级目录为空")
            raise ValueError("一级目录生成结果为空")

        logger.info(
            f"[OutlineGenSkill] Step1完成: {len(top_chapters)}个一级目录, 耗时={time.monotonic()-t0:.1f}s"
        )

        # ── Step 2: 逐个一级目录生成二三级子目录 ──
        full_chapters: list[dict[str, Any]] = []
        for i, chapter in enumerate(top_chapters):
            if not isinstance(chapter, dict):
                continue
            chapter_title = str(chapter.get("title") or f"章节{i + 1}").strip()
            chapter_desc = str(chapter.get("description") or "").strip()
            ch_step2_ctx = _select_chapter_step2_context(chapter, outline_ctx)

            existing_suboutline = ""
            if clean_feedback and baseline_chapters:
                matched_old = _find_matching_existing_chapter(chapter_title, baseline_chapters)
                if matched_old is not None:
                    existing_suboutline = _format_single_chapter_suboutline(matched_old)

            child_messages = _build_step2_messages(
                chapter_title,
                chapter_desc,
                ch_step2_ctx,
                feedback=clean_feedback,
                existing_suboutline=existing_suboutline,
            )

            try:
                step2_kwargs: dict[str, Any] = {
                    "messages": child_messages,
                    "max_tokens": self.STEP2_MAX_TOKENS,
                }
                if llm_temp is not None:
                    step2_kwargs["temperature"] = llm_temp
                child_result = await ctx.llm.collect_json(**step2_kwargs)
                children = child_result.get("children", []) if isinstance(child_result, dict) else []
                if not isinstance(children, list):
                    children = []
            except Exception as e:
                logger.warning(f"[OutlineGenSkill] Step2: '{chapter_title}' 子目录生成失败: {e}")
                children = []

            fixed_children = []
            for j, child in enumerate(children):
                if not isinstance(child, dict):
                    continue
                child_title = str(child.get("title", "")).strip()
                if not child_title:
                    continue
                child_id = f"{i + 1}.{j + 1}"

                sub_children = child.get("children", [])
                if not isinstance(sub_children, list):
                    sub_children = []
                fixed_sub = []
                for k, sub in enumerate(sub_children):
                    if isinstance(sub, dict):
                        sub_title = str(sub.get("title", "")).strip()
                        if sub_title:
                            fixed_sub.append({
                                "id": f"{child_id}.{k + 1}",
                                "title": sub_title,
                                "level": 3,
                                "children": [],
                            })

                fixed_children.append({
                    "id": child_id,
                    "title": child_title,
                    "level": 2,
                    "children": fixed_sub,
                })

            raw_node = {
                "id": str(i + 1),
                "title": chapter_title,
                "level": 1,
                "chapter_type": chapter.get("chapter_type"),
                "description": chapter_desc,
                "score_mapping": chapter.get("score_mapping") if isinstance(chapter.get("score_mapping"), list) else [],
                "req_mapping": chapter.get("req_mapping") if isinstance(chapter.get("req_mapping"), list) else [],
                "target_words": chapter.get("target_words"),
                "children": fixed_children,
            }
            full_chapters.append(_fix_outline_node(raw_node, "", i + 1, 1))

        outline = _enrich_and_compute_coverage({"chapters": full_chapters}, outline_ctx, mode)
        return SkillResult(
            success=True,
            data={"outline": outline, "mode": mode, "rewritten": bool(clean_feedback)},
        )

    async def _one_shot_generate(
        self,
        ctx: SkillContext,
        outline_ctx: dict[str, Any],
        mode: str,
        *,
        feedback: str = "",
        existing_chapters: list[dict[str, Any]] | None = None,
    ) -> SkillResult:
        """一次性生成完整大纲（降级方案）。"""
        clean_feedback = (feedback or "").strip()
        baseline_chapters = list(existing_chapters or []) if clean_feedback else []
        current_outline_summary = (
            _format_outline_summary(baseline_chapters) if clean_feedback and baseline_chapters else ""
        )
        logger.info(f"[OutlineGenSkill] 使用一次性生成模式, has_feedback={bool(clean_feedback)}")
        messages = _build_one_shot_messages(
            outline_ctx,
            mode,
            feedback=clean_feedback,
            current_outline_summary=current_outline_summary,
        )
        llm_temp = _resolve_outline_temperature(ctx.llm, ctx.parameters.get("temperature"))
        os_kwargs: dict[str, Any] = {"messages": messages}
        if llm_temp is not None:
            os_kwargs["temperature"] = llm_temp
        result = await ctx.llm.collect_json(**os_kwargs)
        fixed = _fix_outline(result)
        enriched = _enrich_and_compute_coverage(fixed, outline_ctx, mode)
        return SkillResult(
            success=True,
            data={"outline": enriched, "mode": mode, "rewritten": bool(clean_feedback)},
        )
