"""基于招标文件原文的即时问答技能（带分节/关键词相关性召回与原文子串核验）。"""
from __future__ import annotations

import asyncio
import logging
import re
from typing import Any, Sequence

from core.doc_engine.parsers.pdf_parser import (
    DOC_ANCHOR_RE,
    PAGE_ANCHOR_RE,
    build_line_page_index,
    get_page_for_line,
    strip_page_anchors,
)
from core.doc_engine.tender_locator import (
    build_multi_doc_line_index,
    extract_scoped_context,
    format_multi_doc_tender_text,
)
from core.skill_engine.base import Skill, SkillContext, SkillResult
from services.interpret.skills.key_points_skill import (
    _char_bigrams,
    _is_heading_line,
    _is_text_covered,
    _norm_compare_text,
    parse_document_blocks,
)

logger = logging.getLogger(__name__)

_CHAPTER_CLAUSE_RE = re.compile(
    r"(第[一二三四五六七八九十百零\d]+[章部分篇节条款]|\b\d+(?:\.\d+){1,3}\b)"
)
_ASCII_TOKEN_RE = re.compile(r"[A-Za-z0-9★▲☆△※][A-Za-z0-9._\-+%/★▲☆△※]{1,24}")
_CJK_SEGMENT_RE = re.compile(r"[\u4e00-\u9fff]{2,}")

_QUESTION_STOPWORDS: frozenset[str] = frozenset({
    "请问", "是否", "有没有", "有无", "是什么", "怎么", "怎样", "如何", "多少", "哪些", "哪个",
    "哪里", "哪天", "什么时候", "何时", "可以", "能否", "需要", "要求", "规定", "说明", "关于",
    "招标文件", "招标书", "文件中", "原文", "一下", "具体", "详细", "帮我", "查看", "确认",
    "告诉", "解释", "以及", "或者", "还是", "但是", "如果", "按照", "根据", "本项目", "项目",
    "请重点", "重新", "梳理", "补充", "修正", "核查", "细化", "调整",
})

# 招投标高频同义/关联扩展词，提升用户口语提问对招标书正式条款的召回率
_DOMAIN_SYNONYMS: tuple[tuple[tuple[str, ...], tuple[str, ...]], ...] = (
    (("联合体", "联合投标"), ("联合体", "联合投标", "牵头人", "联合体协议")),
    (("质保", "质保期", "保修", "维护期", "起算"), ("质保", "质保期", "保修", "保修期", "质量保证", "免费维护", "起算", "验收合格", "终验")),
    (("付款", "支付", "结算", "预付款", "尾款"), ("付款", "支付", "结算", "预付款", "进度款", "尾款", "质保金", "发票")),
    (("保证金", "保函"), ("保证金", "保函", "投标保证", "履约保证", "退还", "账户")),
    (("业绩", "案例", "加分"), ("业绩", "类似项目", "合同", "验收报告", "加分", "评分")),
    (("工期", "交货", "交付", "服务期", "完工"), ("工期", "交货期", "交付", "服务期", "完工", "日历天", "工作日")),
    (("废标", "无效", "否决", "红线", "实质性"), ("废标", "无效标", "无效投标", "否决投标", "实质性", "★", "不予受理")),
    (("预算", "限价", "控制价", "报价"), ("预算", "最高限价", "控制价", "拦标价", "报价", "万元")),
    (("开标", "截止", "递交", "密封", "电子标"), ("开标", "投标截止", "递交", "密封", "电子投标", "CA", "正本", "副本")),
    (("资质", "资格", "证书", "人员", "项目经理", "社保"), ("资质", "资格", "证书", "等级", "项目经理", "社保", "营业执照")),
    (("分包", "转包"), ("分包", "转包", "主体", "关键性工作")),
    (("进口", "原产地"), ("进口", "进口产品", "原产地")),
    (("中小企业", "小微", "价格扣除"), ("中小企业", "小微企业", "价格扣除", "专门面向", "采购政策")),
    (("评分", "分值", "权重", "打分", "评标"), ("评分", "分值", "权重", "评标办法", "评分标准", "评分细则", "得分", "加分", "扣分")),
    (("违约", "罚则", "赔偿", "违约金"), ("违约", "违约金", "罚则", "赔偿", "解除合同")),
    (("验收", "测试", "试运行"), ("验收", "初验", "终验", "试运行", "验收标准")),
    (("答疑", "澄清", "质疑", "异议"), ("答疑", "澄清", "质疑", "异议", "截止")),
)

_NOT_MENTIONED_MARKERS: tuple[str, ...] = (
    "招标文件未提及",
    "招标文件中未提及",
    "原文未提及",
    "文中未提及",
    "未在招标文件中提及",
    "招标文件未作规定",
    "招标文件未明确规定",
    "未见相关条款",
)


def _trim_stopword_edges(segment: str) -> str:
    """剥离中文短语首尾的疑问/虚词，保留核心实体词。"""
    s = segment.strip()
    changed = True
    while changed and len(s) >= 2:
        changed = False
        for sw in sorted(_QUESTION_STOPWORDS, key=len, reverse=True):
            if s == sw:
                return ""
            if s.startswith(sw) and len(s) - len(sw) >= 2:
                s = s[len(sw):]
                changed = True
            elif s.endswith(sw) and len(s) - len(sw) >= 2:
                s = s[: -len(sw)]
                changed = True
    return s


def extract_query_keywords(
    question: str,
    history: Sequence[dict[str, Any]] | None = None,
) -> tuple[list[str], list[str]]:
    """从提问（及必要的上一轮上下文）提取高区分度关键词与章节标题线索。"""
    raw_q = (question or "").strip()
    probe_text = raw_q

    # 短追问（如“那具体比例是多少？”）自动拼接上一轮用户问题以补全指代实体
    if len(raw_q) <= 18 and history:
        for turn in reversed(history):
            if not isinstance(turn, dict):
                continue
            prev_q = ""
            if turn.get("role") == "user":
                prev_q = str(turn.get("content") or "").strip()
            elif turn.get("question"):
                prev_q = str(turn.get("question") or "").strip()
            if prev_q:
                probe_text = f"{raw_q} {prev_q}"
                break

    keywords: list[str] = []
    heading_hints: list[str] = []
    seen_kw: set[str] = set()
    seen_hd: set[str] = set()

    def _add_kw(token: str) -> None:
        t = token.strip()
        if not t or t in _QUESTION_STOPWORDS or t in seen_kw:
            return
        if len(t) == 1 and t not in ("★", "▲", "☆", "△", "※"):
            return
        seen_kw.add(t)
        keywords.append(t)

    def _add_hd(token: str) -> None:
        t = token.strip()
        if not t or t in seen_hd:
            return
        seen_hd.add(t)
        heading_hints.append(t)

    # 1) 精确章节号 / 条款号
    for m in _CHAPTER_CLAUSE_RE.finditer(probe_text):
        tok = m.group(1).strip()
        _add_kw(tok)
        _add_hd(tok)

    # 2) 英文/数字/符号词元（如 ISO9001, CMMI3, 200ms, ★）
    for m in _ASCII_TOKEN_RE.finditer(probe_text):
        _add_kw(m.group(0))

    # 3) 领域同义词扩展
    for triggers, expanded in _DOMAIN_SYNONYMS:
        if any(tr in probe_text for tr in triggers):
            for exp in expanded:
                _add_kw(exp)
                if len(exp) >= 2:
                    _add_hd(exp)

    # 4) 中文核心短语与滑窗子词（覆盖任意专业词汇，如特定设备/协议/专有名词）
    for seg in _CJK_SEGMENT_RE.findall(probe_text):
        cleaned = _trim_stopword_edges(seg)
        if not cleaned or cleaned in _QUESTION_STOPWORDS:
            continue
        if len(cleaned) <= 8:
            _add_kw(cleaned)
        # 切分 2~4 字子词覆盖复合词（如“质保期起算” -> “质保期”、“起算”、“质保”）
        if len(cleaned) >= 4:
            for width in (4, 3, 2):
                for start in range(0, len(cleaned) - width + 1):
                    sub = cleaned[start : start + width]
                    if sub not in _QUESTION_STOPWORDS:
                        _add_kw(sub)
                        if len(keywords) >= 48:
                            break
                if len(keywords) >= 48:
                    break

    return keywords[:48], heading_hints[:24]


def _normalize_documents_input(
    documents: Sequence[dict[str, Any]] | None,
    document_text: str | None = None,
) -> list[dict[str, Any]]:
    docs: list[dict[str, Any]] = []
    if documents:
        for idx, item in enumerate(documents, 1):
            if not isinstance(item, dict):
                continue
            content = str(item.get("content") or item.get("parsed_content") or item.get("text") or "")
            if not content.strip():
                continue
            doc_id = str(item.get("doc_id") or item.get("id") or "").strip()
            name = str(item.get("doc_name") or item.get("file_name") or item.get("original_name") or f"招标文件{idx}").strip()
            entry: dict[str, Any] = {"doc_id": doc_id, "doc_name": name, "content": content}
            if item.get("page_count") is not None:
                entry["page_count"] = item.get("page_count")
            docs.append(entry)
    if not docs and document_text and document_text.strip():
        docs.append({"doc_id": "", "doc_name": "招标文件", "content": document_text})
    return docs


def _format_section_or_doc(doc_name: str, heading: str, *, multi_doc: bool) -> str:
    clean_doc = (doc_name or "").strip()
    clean_hd = (heading or "").strip()
    if multi_doc and clean_doc and clean_hd:
        return f"{clean_doc} · {clean_hd}"
    if clean_hd:
        return clean_hd
    if clean_doc:
        return clean_doc
    return "招标文件正文"


def _resolve_effective_sections_for_scope(
    sections: Sequence[dict[str, Any]] | None,
    corpus_text: str,
) -> list[dict[str, Any]] | None:
    """仅当传入 sections 包含可用坐标（line_start 或语料含页码时的 page_start）时透传，否则交由 SectionDetector 按语料重算。"""
    if not sections:
        return None
    clean_secs = [dict(s) for s in sections if isinstance(s, dict) and str(s.get("title") or "").strip()]
    if not clean_secs:
        return None
    has_line_coords = any(s.get("line_start") is not None and s.get("line_end") is not None for s in clean_secs)
    if has_line_coords:
        return clean_secs
    corpus_has_pages = any(PAGE_ANCHOR_RE.match(ln.strip()) for ln in corpus_text.splitlines())
    has_page_coords = any(s.get("page_start") is not None for s in clean_secs)
    if corpus_has_pages and has_page_coords:
        return clean_secs
    return None


def retrieve_relevant_passages(
    documents: Sequence[dict[str, Any]] | None,
    question: str,
    *,
    document_text: str | None = None,
    history: Sequence[dict[str, Any]] | None = None,
    sections: Sequence[dict[str, Any]] | None = None,
    budget: int = 20000,
    max_chunks: int = 12,
) -> list[dict[str, Any]]:
    """从当前全部招标文件中召回高相关原文切片；若指令指定文件名/页码范围/章节，优先将带 [第 N 页] 标注的精准范围原文置顶注入。"""
    docs = _normalize_documents_input(documents, document_text)
    if not docs:
        return []

    multi_doc = len(docs) > 1
    total_raw_len = sum(len(strip_page_anchors(d["content"])) for d in docs)

    # 0) 优先检测“按文件名 + 页码范围 / 章节”精准范围指令并置顶注入带 [第 N 页] 标注的原文
    pinned_scoped_entries: list[dict[str, Any]] = []
    scoped_used_chars = 0
    if (question or "").strip():
        corpus_text = format_multi_doc_tender_text([
            {
                "doc_id": d.get("doc_id") or f"doc_{idx}",
                "file_name": d["doc_name"],
                "text": d["content"],
            }
            for idx, d in enumerate(docs, 1)
        ])
        available_docs = [
            {
                "doc_id": d.get("doc_id") or f"doc_{idx}",
                "file_name": d["doc_name"],
                "page_count": d.get("page_count"),
            }
            for idx, d in enumerate(docs, 1)
        ]
        effective_sections = _resolve_effective_sections_for_scope(sections, corpus_text)
        scoped = extract_scoped_context(
            corpus_text,
            question,
            available_docs=available_docs,
            sections=effective_sections,
            max_chars=max(4000, int(budget * 0.78)),
        )
        if scoped.get("matched") and scoped.get("scoped_text"):
            scoped_text = str(scoped["scoped_text"]).strip()
            summary_label = str(scoped.get("summary_label") or "").strip()
            first_page = None
            for d_item in scoped.get("directives") or []:
                if isinstance(d_item, dict) and d_item.get("page_start") is not None:
                    first_page = int(d_item["page_start"])
                    break
            scoped_entry: dict[str, Any] = {
                "doc_idx": -1,
                "blk_idx": -1,
                "doc_name": summary_label or "精准范围原文",
                "heading": summary_label,
                "section_or_doc": f"精准范围定位 · {summary_label}" if summary_label else "精准范围定位",
                "kind": "scoped",
                "text": scoped_text,
                "start_line": 1,
                "end_line": max(1, len(scoped_text.splitlines())),
                "page": first_page,
                "has_star": any(m in scoped_text for m in ("★", "☆")),
                "has_redline": False,
                "score": 9999.0,
                "is_scoped": True,
                "scope_label": summary_label,
            }
            pinned_scoped_entries.append(scoped_entry)
            scoped_used_chars = len(scoped_text) + len(scoped_entry["section_or_doc"]) + 40
        elif scoped.get("has_scope") and scoped.get("unmatched_hint"):
            hint_text = f"【范围定位提示】{scoped['unmatched_hint']}"
            pinned_scoped_entries.append({
                "doc_idx": -1,
                "blk_idx": -1,
                "doc_name": "范围定位提示",
                "heading": "范围定位提示",
                "section_or_doc": "范围定位提示",
                "kind": "scoped_hint",
                "text": hint_text,
                "start_line": 1,
                "end_line": 1,
                "page": None,
                "has_star": False,
                "has_redline": False,
                "score": 9998.0,
                "is_scoped": True,
                "scope_label": "",
            })
            scoped_used_chars = len(hint_text) + 40

    # 切块并附带文档名、行号与页码
    all_chunks: list[dict[str, Any]] = []
    for doc_idx, doc in enumerate(docs):
        raw_content = doc["content"]
        page_index = build_line_page_index(raw_content)
        blocks = parse_document_blocks(raw_content, max_section_chars=1800, max_table_chars=3200)
        for blk_idx, blk in enumerate(blocks):
            clean_txt = strip_page_anchors(blk.text).strip()
            if not clean_txt:
                continue
            page_no = blk.page_start if blk.page_start is not None else (
                get_page_for_line(blk.start_line + 1, page_index, one_based=True) if page_index else None
            )
            eff_doc_name = blk.file_name or doc["doc_name"]
            section_or_doc = _format_section_or_doc(eff_doc_name, blk.heading, multi_doc=multi_doc)
            all_chunks.append({
                "doc_idx": doc_idx,
                "blk_idx": blk_idx,
                "doc_name": eff_doc_name,
                "heading": blk.heading,
                "section_or_doc": section_or_doc,
                "kind": blk.kind,
                "text": clean_txt,
                "start_line": blk.start_line + 1,
                "end_line": blk.end_line,
                "page": page_no,
                "has_star": blk.has_star,
                "has_redline": blk.has_redline,
                "score": 0.0,
            })

    if not all_chunks:
        return pinned_scoped_entries

    remaining_budget = max(0, budget - scoped_used_chars)
    remaining_slots = max(0, max_chunks - len(pinned_scoped_entries))

    # 若已命中精准范围且剩余预算不足，直接返回精准置顶范围原文
    if pinned_scoped_entries and pinned_scoped_entries[0].get("kind") == "scoped":
        if remaining_budget < 1200 or remaining_slots == 0:
            return pinned_scoped_entries

    # 短/中篇招标书总长在预算内时全量保留（若已有精准范围置顶，保留在最前面并在剩余预算内补充其他片段）
    if not pinned_scoped_entries and total_raw_len <= budget and len(all_chunks) <= max_chunks * 2:
        return all_chunks

    keywords, heading_hints = extract_query_keywords(question, history)
    q_norm = _norm_compare_text(question)
    q_bigrams = _char_bigrams(q_norm) if len(q_norm) >= 2 else set()
    clause_tokens = [m.group(1) for m in _CHAPTER_CLAUSE_RE.finditer(question or "")]

    for chunk in all_chunks:
        txt = chunk["text"]
        hd = chunk["heading"] or ""
        score = 0.0
        distinct_hits = 0
        total_hits = 0

        for kw in keywords:
            cnt = txt.count(kw)
            if cnt > 0:
                distinct_hits += 1
                total_hits += min(cnt, 5)
                if len(kw) >= 3:
                    score += 4.0
                if kw in clause_tokens:
                    score += 25.0

        hd_bonus = 0.0
        for hh in heading_hints:
            if hh and hh in hd:
                hd_bonus += 12.0
                if hh in clause_tokens:
                    hd_bonus += 20.0

        score += distinct_hits * 8.0 + total_hits * 1.8 + hd_bonus

        if chunk["kind"] == "table" and (distinct_hits > 0 or hd_bonus > 0):
            score += 6.0

        # 双字重合度兜底（无词典也能召回冷门专有名词）
        if q_bigrams:
            chunk_norm = _norm_compare_text(txt[:2400])
            c_bigrams = _char_bigrams(chunk_norm)
            if c_bigrams:
                ov = len(q_bigrams & c_bigrams)
                if ov >= 2:
                    score += (ov / max(1, len(q_bigrams))) * 14.0

        chunk["score"] = round(score, 3)

    ranked = sorted(all_chunks, key=lambda c: (-c["score"], c["doc_idx"], c["blk_idx"]))
    chosen_keys: set[tuple[int, int]] = set()
    chosen: list[dict[str, Any]] = []
    used_chars = scoped_used_chars

    by_pos = {(c["doc_idx"], c["blk_idx"]): c for c in all_chunks}

    def _try_add(item: dict[str, Any]) -> bool:
        nonlocal used_chars
        key = (item["doc_idx"], item["blk_idx"])
        if key in chosen_keys:
            return False
        est = len(item["text"]) + len(item["section_or_doc"]) + 32
        if used_chars + est > budget and (chosen or pinned_scoped_entries):
            return False
        chosen_keys.add(key)
        chosen.append(item)
        used_chars += est
        return True

    top_positive = [c for c in ranked if c["score"] > 0]
    for item in top_positive:
        if len(chosen) >= remaining_slots:
            break
        if _try_add(item) and item["score"] >= 16.0 and len(chosen) < remaining_slots:
            # 高相关命中块顺带补取紧邻下一块，防条款跨段截断
            nxt = by_pos.get((item["doc_idx"], item["blk_idx"] + 1))
            if nxt is not None and nxt["score"] >= 0:
                if used_chars + len(nxt["text"]) + 40 <= budget and len(chosen) < remaining_slots:
                    _try_add(nxt)

    # 若提问完全未命中任何片段，补充头部概况块以便模型准确确认“招标文件未提及”
    if not chosen and not pinned_scoped_entries:
        for item in all_chunks[: min(4, len(all_chunks))]:
            if not _try_add(item):
                break

    chosen.sort(key=lambda c: (c["doc_idx"], c["blk_idx"]))
    return pinned_scoped_entries + chosen


def verify_qa_citations(
    citations: Sequence[dict[str, Any]] | None,
    documents: Sequence[dict[str, Any]] | None,
    *,
    document_text: str | None = None,
) -> list[dict[str, Any]]:
    """对问答返回的引用片段做招标原文子串核验，返回带 verified 标记的规范化 citations 列表。"""
    if not citations:
        return []

    docs = _normalize_documents_input(documents, document_text)
    multi_doc = len(docs) > 1

    # 预先为每份文档构建清洁文本、归一化文本、行标题与多文件页码索引
    doc_indices: list[dict[str, Any]] = []
    for doc in docs:
        raw_content = doc["content"]
        clean_content = strip_page_anchors(raw_content).replace("\r\n", "\n")
        norm_full = _norm_compare_text(clean_content)
        lines = raw_content.splitlines()
        line_meta = build_multi_doc_line_index(raw_content, default_file_name=doc["doc_name"])

        line_headings: list[str] = [""] * len(lines)
        cur_c = ""
        cur_s = ""
        for idx, ln in enumerate(lines):
            if DOC_ANCHOR_RE.match(ln.strip()):
                cur_c = ""
                cur_s = ""
                line_headings[idx] = ""
                continue
            is_h, is_m = _is_heading_line(ln)
            if is_h:
                ch = ln.strip().lstrip("#").strip()
                if is_m:
                    cur_c = ch
                    cur_s = ""
                else:
                    cur_s = ch
            line_headings[idx] = f"{cur_c} / {cur_s}" if (cur_c and cur_s) else (cur_s or cur_c)

        clean_lines = [strip_page_anchors(ln) for ln in lines]
        norm_lines = [_norm_compare_text(ln) for ln in clean_lines]
        doc_indices.append({
            "doc_id": doc.get("doc_id") or "",
            "doc_name": doc["doc_name"],
            "clean_content": clean_content,
            "norm_full": norm_full,
            "lines": clean_lines,
            "norm_lines": norm_lines,
            "line_headings": line_headings,
            "line_meta": line_meta,
        })

    def _locate_quote(quote: str) -> tuple[bool, str, int | None, int | None, str, str]:
        clean_q = quote.strip().replace("\r\n", "\n")
        norm_q = _norm_compare_text(clean_q)
        if not clean_q or len(norm_q) < 4:
            return False, "", None, None, "", ""

        for idx_obj in doc_indices:
            clean_content: str = idx_obj["clean_content"]
            norm_full: str = idx_obj["norm_full"]
            lines: list[str] = idx_obj["lines"]
            norm_lines: list[str] = idx_obj["norm_lines"]
            line_headings: list[str] = idx_obj["line_headings"]
            line_meta: dict[int, dict[str, Any]] = idx_obj["line_meta"]
            doc_id: str = idx_obj["doc_id"]
            doc_name: str = idx_obj["doc_name"]

            # 1) 精确原文子串匹配
            exact_hit = clean_q in clean_content
            # 2) 忽略空白与标点差异的归一化子串匹配（至少 6 个有效字符防短串误命中）
            norm_hit = len(norm_q) >= 6 and norm_q in norm_full

            if exact_hit or norm_hit:
                matched_line_1b: int | None = None
                matched_heading = ""
                # 定位最先命中的行号与章节标题
                probe_first_line = _norm_compare_text(clean_q.splitlines()[0]) if clean_q else norm_q
                probe_key = probe_first_line[:24] if len(probe_first_line) >= 6 else norm_q[:24]
                for li, nln in enumerate(norm_lines):
                    if not nln:
                        continue
                    if (
                        (probe_key and probe_key in nln)
                        or (len(nln) >= 6 and nln in norm_q)
                        or (clean_q in lines[li])
                    ):
                        matched_line_1b = li + 1
                        matched_heading = line_headings[li]
                        break
                if matched_line_1b is None and exact_hit:
                    pos = clean_content.find(clean_q)
                    if pos >= 0:
                        est_line = clean_content[:pos].count("\n") + 1
                        if 1 <= est_line <= len(lines):
                            matched_line_1b = est_line
                            matched_heading = line_headings[est_line - 1]
                meta_hit = line_meta.get(matched_line_1b) if matched_line_1b else None
                page_no = meta_hit.get("page") if isinstance(meta_hit, dict) else None
                eff_file_name = (meta_hit.get("file_name") if isinstance(meta_hit, dict) else None) or doc_name
                eff_doc_id = (meta_hit.get("doc_id") if isinstance(meta_hit, dict) else None) or doc_id
                sec_label = _format_section_or_doc(eff_file_name, matched_heading, multi_doc=multi_doc)
                return True, sec_label, matched_line_1b, page_no, eff_file_name, eff_doc_id

            # 3) 跨行/表格折行容错核验（仅对 >=10 字长引用且双行窗口覆盖率达标生效）
            if len(norm_q) >= 10:
                n_lines = len(lines)
                for li in range(n_lines):
                    if not norm_lines[li]:
                        continue
                    win = lines[li]
                    if li + 1 < n_lines and lines[li + 1].strip():
                        win = win + "\n" + lines[li + 1]
                    if _is_text_covered(clean_q, win):
                        line_1b = li + 1
                        meta_hit = line_meta.get(line_1b)
                        page_no = meta_hit.get("page") if isinstance(meta_hit, dict) else None
                        eff_file_name = (meta_hit.get("file_name") if isinstance(meta_hit, dict) else None) or doc_name
                        eff_doc_id = (meta_hit.get("doc_id") if isinstance(meta_hit, dict) else None) or doc_id
                        sec_label = _format_section_or_doc(
                            eff_file_name, line_headings[li], multi_doc=multi_doc
                        )
                        return True, sec_label, line_1b, page_no, eff_file_name, eff_doc_id

        return False, "", None, None, "", ""

    verified_list: list[dict[str, Any]] = []
    seen_quotes: set[str] = set()
    for raw in citations:
        if not isinstance(raw, dict):
            continue
        quote = str(raw.get("quote") or raw.get("text") or raw.get("excerpt") or "").strip()
        if not quote:
            continue
        q_key = _norm_compare_text(quote)
        if q_key and q_key in seen_quotes:
            continue
        if q_key:
            seen_quotes.add(q_key)

        raw_section = str(
            raw.get("section_or_doc")
            or raw.get("section")
            or raw.get("source")
            or raw.get("doc_name")
            or ""
        ).strip()
        is_verified, located_sec, line_start, page_no, file_name, doc_id = _locate_quote(quote)
        entry: dict[str, Any] = {
            "section_or_doc": raw_section or located_sec or "招标文件原文",
            "quote": quote[:600],
            "verified": is_verified,
        }
        if file_name:
            entry["file_name"] = file_name
        if doc_id:
            entry["doc_id"] = doc_id
        if line_start is not None:
            entry["line_start"] = line_start
        if page_no is not None:
            entry["page"] = page_no
        verified_list.append(entry)

    return verified_list


def _format_history_messages(history: Sequence[dict[str, Any]] | None, max_turns: int = 6) -> list[dict[str, str]]:
    """将多轮对话历史规整为 OpenAI/Anthropic 兼容的 user/assistant 消息序列。"""
    if not history:
        return []
    messages: list[dict[str, str]] = []
    recent = list(history)[-max_turns:]
    for item in recent:
        if not isinstance(item, dict):
            continue
        role = str(item.get("role") or "").strip().lower()
        if role in ("user", "assistant"):
            content = str(item.get("content") or "").strip()
            if content:
                messages.append({"role": role, "content": content[:2000]})
        else:
            q = str(item.get("question") or "").strip()
            a = str(item.get("answer") or "").strip()
            if q:
                messages.append({"role": "user", "content": q[:1000]})
            if a:
                messages.append({"role": "assistant", "content": a[:1500]})
    return messages[-(max_turns * 2) :]


class TenderQASkill(Skill):
    name = "tender_qa"
    description = "基于招标文件原文的即时追问问答（带相关性召回与原文引用核验）"
    category = "interpret"
    version = "1.0.0"
    triggers = ["招标问答", "原文追问", "核查条款"]

    async def execute(self, ctx: SkillContext) -> SkillResult:
        question = str(ctx.parameters.get("question") or "").strip()
        if not question:
            return SkillResult(success=False, error="提问内容不能为空")

        documents = ctx.parameters.get("documents")
        document_text = str(ctx.parameters.get("document_text") or "")
        history = ctx.parameters.get("history") or []
        sections = ctx.parameters.get("sections")
        budget = int(ctx.parameters.get("budget") or 28000)

        docs = _normalize_documents_input(documents, document_text)
        if not docs:
            return SkillResult(success=False, error="请先解析招标文件")

        passages = await asyncio.to_thread(
            retrieve_relevant_passages,
            docs,
            question,
            history=history,
            sections=sections,
            budget=budget,
        )

        context_blocks: list[str] = []
        for idx, p in enumerate(passages, 1):
            if p.get("is_scoped"):
                header = f"【精准定位原文 | {p['section_or_doc']}】"
            else:
                loc_parts = [p["section_or_doc"]]
                if p.get("page") is not None:
                    loc_parts.append(f"第{p['page']}页")
                loc_parts.append(f"第{p['start_line']}行起")
                header = f"【片段 {idx} | {' · '.join(loc_parts)}】"
            context_blocks.append(f"{header}\n{p['text']}")
        context_text = "\n\n---\n\n".join(context_blocks)

        system_prompt = (
            "你是严谨的招标文件原文问答专家。你的任务是根据提供的【招标文件原文片段】回答用户的具体问题。\n"
            "必须严格遵守以下规则：\n"
            "1. 只能依据下方【招标文件原文片段】中的明确表述作答，严禁依据常识推测、外推或编造招标文件中不存在的内容。\n"
            "2. 如果原文片段中确实未提及该问题或无法从中确定答案，必须明确回复「招标文件未提及...」，并将 not_mentioned 设为 true，citations 设为 []。\n"
            "3. 如果原文提及，回答必须直接、准确、包含具体金额/比例/天数/时间节点/条款号与条件限制，并在 citations 中提供 1~5 条支撑答案的原文逐字摘录（quote 必须直接逐字复制自原文，禁止改写或拼接）。\n"
            "4. 若用户是在多轮对话中追问，可结合对话历史理解指代对象，但一切结论与引用仍须严格来自原文片段。\n"
            "5. 必须输出严格 JSON 对象，格式如下：\n"
            "{\n"
            '  "answer": "基于招标文件原文的准确回答",\n'
            '  "not_mentioned": false,\n'
            '  "citations": [\n'
            '    {"section_or_doc": "章节或文档定位", "quote": "逐字复制自原文的关键原句"}\n'
            "  ]\n"
            "}"
        )

        messages: list[dict[str, str]] = [{"role": "system", "content": system_prompt}]
        messages.extend(_format_history_messages(history))
        messages.append({
            "role": "user",
            "content": (
                f"【招标文件原文片段】\n{context_text}\n\n"
                f"【当前问题】\n{question}\n\n"
                "请严格依据以上原文片段回答，并输出 JSON。"
            ),
        })

        raw_res = await ctx.llm.collect_json(messages=messages, temperature=0.0)
        if not isinstance(raw_res, dict):
            return SkillResult(success=False, error="模型未返回有效的结构化问答结果")

        answer = str(raw_res.get("answer") or raw_res.get("response") or "").strip()
        if not answer:
            return SkillResult(success=False, error="模型返回回答为空，请重试")

        raw_citations = raw_res.get("citations")
        if not isinstance(raw_citations, list):
            raw_citations = []

        verified_citations = await asyncio.to_thread(
            verify_qa_citations,
            raw_citations,
            docs,
        )

        raw_not_mentioned = raw_res.get("not_mentioned")
        if isinstance(raw_not_mentioned, bool):
            not_mentioned = raw_not_mentioned
        else:
            not_mentioned = (
                len(verified_citations) == 0
                and any(marker in answer for marker in _NOT_MENTIONED_MARKERS)
            )

        return SkillResult(
            success=True,
            data={
                "answer": answer,
                "citations": verified_citations,
                "not_mentioned": not_mentioned,
                "retrieved_passages_count": len(passages),
            },
        )
