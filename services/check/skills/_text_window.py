"""单项检查空文本校验与多窗口关键词精准召回工具（替代硬截断 [:3000]/[:4000]）。"""

from __future__ import annotations

import re
from typing import Sequence


def validate_non_empty_texts(
    tender_text: str | None = None,
    bid_text: str | None = None,
    *,
    require_tender: bool = True,
    require_bid: bool = True,
) -> str | None:
    """校验必要文本非空；若为空返回清晰的中文错误提示，否则返回 None。"""
    missing: list[str] = []
    if require_tender and not (isinstance(tender_text, str) and tender_text.strip()):
        missing.append("招标文件")
    if require_bid and not (isinstance(bid_text, str) and bid_text.strip()):
        missing.append("投标文件")
    if missing:
        return f"{'和'.join(missing)}内容不能为空"
    return None


def _merge_spans(spans: list[tuple[int, int]], gap: int = 120) -> list[tuple[int, int]]:
    if not spans:
        return []
    ordered = sorted(spans, key=lambda s: (s[0], s[1]))
    merged: list[tuple[int, int]] = [ordered[0]]
    for start, end in ordered[1:]:
        prev_start, prev_end = merged[-1]
        if start <= prev_end + gap:
            merged[-1] = (prev_start, max(prev_end, end))
        else:
            merged.append((start, end))
    return merged


def extract_keyword_windows(
    text: str,
    keywords: Sequence[str],
    *,
    max_chars: int = 8000,
    window_before: int = 240,
    window_after: int = 560,
    head_chars: int = 1200,
    max_windows: int = 12,
) -> str:
    """在长文档中按关键词多窗口精准召回相关上下文，保留头部概览并维持原文顺序。

    当文档总长度不超过 max_chars 时直接返回原文，不做任何截断。
    """
    if not isinstance(text, str) or not text.strip():
        return ""
    total_len = len(text)
    if total_len <= max_chars:
        return text

    clean_keywords = [kw.strip() for kw in keywords if isinstance(kw, str) and kw.strip()]
    head_len = min(head_chars, max_chars // 3, total_len)

    # 没有关键词时采取头+中+尾均匀采样，避免丢失文末表格
    if not clean_keywords:
        mid_start = max(head_len, (total_len - head_len) // 2)
        tail_start = max(mid_start + head_len, total_len - head_len)
        spans = _merge_spans([
            (0, head_len),
            (mid_start, min(total_len, mid_start + head_len)),
            (tail_start, total_len),
        ])
        return _assemble_spans(text, spans, max_chars)

    pattern = re.compile("|".join(re.escape(kw) for kw in clean_keywords), re.IGNORECASE)

    # 收集所有命中位置并按块聚合评分（命中关键词种类越多、位置越重要得分越高）
    hit_positions: list[tuple[int, str]] = [
        (m.start(), m.group(0).lower()) for m in pattern.finditer(text)
    ]

    if not hit_positions:
        # 关键词零命中时回退为头+尾窗口，保证不截断文末关键内容
        tail_budget = max(0, max_chars - head_len - 16)
        tail_start = max(head_len, total_len - tail_budget)
        spans = _merge_spans([(0, head_len), (tail_start, total_len)])
        return _assemble_spans(text, spans, max_chars)

    # 将相近命中聚成候选窗口，避免同一段反复占满配额
    cluster_step = max(200, (window_before + window_after) // 2)
    candidates: list[dict] = []
    for pos, kw in hit_positions:
        if pos < head_len:
            continue
        if candidates and pos - candidates[-1]["last_pos"] <= cluster_step:
            cand = candidates[-1]
            cand["last_pos"] = pos
            cand["end"] = min(total_len, pos + window_after)
            cand["hits"] += 1
            cand["unique_kws"].add(kw)
        else:
            candidates.append({
                "start": max(0, pos - window_before),
                "end": min(total_len, pos + window_after),
                "last_pos": pos,
                "hits": 1,
                "unique_kws": {kw},
            })

    # 按不同关键词命中数优先、总命中数次之排序，挑选高价值窗口
    candidates.sort(
        key=lambda c: (len(c["unique_kws"]), c["hits"], c["start"]),
        reverse=True,
    )

    selected_spans: list[tuple[int, int]] = [(0, head_len)]
    used_budget = head_len

    for cand in candidates:
        if len(selected_spans) >= max_windows + 1:
            break
        span = (cand["start"], cand["end"])
        span_len = span[1] - span[0]
        if used_budget + span_len + 12 > max_chars:
            remaining = max_chars - used_budget - 12
            if remaining >= 200:
                selected_spans.append((span[0], min(span[1], span[0] + remaining)))
                used_budget += remaining + 12
            break
        selected_spans.append(span)
        used_budget += span_len + 12

    merged = _merge_spans(selected_spans, gap=120)
    return _assemble_spans(text, merged, max_chars)


def _assemble_spans(text: str, spans: list[tuple[int, int]], max_chars: int) -> str:
    sep = "\n...\n"
    parts: list[str] = []
    current_len = 0
    for idx, (start, end) in enumerate(spans):
        chunk = text[start:end].strip()
        if not chunk:
            continue
        prefix_len = len(sep) if parts else 0
        if current_len + prefix_len + len(chunk) > max_chars:
            remain = max_chars - current_len - prefix_len
            if remain <= 0:
                break
            chunk = chunk[:remain]
        parts.append(chunk)
        current_len += prefix_len + len(chunk)
        if current_len >= max_chars:
            break
    return sep.join(parts)
