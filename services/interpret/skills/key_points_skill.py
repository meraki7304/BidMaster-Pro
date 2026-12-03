from __future__ import annotations

import asyncio
import logging
import re
from dataclasses import dataclass
from typing import Any

from core.skill_engine.base import Skill, SkillContext, SkillResult

logger = logging.getLogger(__name__)

KEY_POINT_CATEGORIES: tuple[str, ...] = (
    "mandatory_technical",
    "qualification_redlines",
    "scoring_points",
    "commercial_contract",
    "submission_format",
    "risk_clarification",
)

CATEGORY_ID_PREFIX: dict[str, str] = {
    "mandatory_technical": "TP",
    "qualification_redlines": "QR",
    "scoring_points": "SP",
    "commercial_contract": "CC",
    "submission_format": "SF",
    "risk_clarification": "RC",
}

STAR_MARKERS: tuple[str, ...] = ("★", "☆")
TRIANGLE_MARKERS: tuple[str, ...] = ("▲", "△", "※")
ALL_PARAM_MARKERS: tuple[str, ...] = STAR_MARKERS + TRIANGLE_MARKERS

REDLINE_KEYWORDS: tuple[str, ...] = (
    "废标",
    "无效标",
    "无效投标",
    "否决投标",
    "实质性",
    "最高限价",
    "投标保证金",
    "不予受理",
    "资格审查不合格",
    "否则按无效标处理",
    "否则投标无效",
    "作无效标处理",
)

_CHAPTER_HEADING_RE = re.compile(
    r"^(?:#{1,6}\s*)?(第[一二三四五六七八九十百零\d]+[章部分篇节].*)$"
)
_SUB_HEADING_RE = re.compile(
    r"^(?:#{1,6}\s+\S.*|[一二三四五六七八九十]+[、.．]\s*\S.*|（[一二三四五六七八九十\d]+）\s*\S.*|\d+(?:\.\d+){1,3}[\s、.．)]+\S.*)$"
)
_INLINE_CLAUSE_RE = re.compile(
    r"(第[一二三四五六七八九十百零\d]+[条款节]|\b\d+(?:\.\d+){1,3}\b|（\d+）|\(\d+\))"
)
_TABLE_SEP_RE = re.compile(r"^[\s|:\-]+$")
_LEGEND_LINE_RE = re.compile(
    r"^(?:注|备注|说明|提示|\d+[.、])?\s*[：:]?\s*.*(?:标注|标有|带有|加注|符号|标记).*(?:[★▲☆△※]|星号|三角).*(?:为|代表|表示|系|属)"
)
_EVIDENCE_HINT_RE = re.compile(
    r"((?:CMA|CNAS|第三方|国家级|省级)?(?:检测|检验|测试)报告|产品彩页|白皮书|官网截图|承诺函|原厂授权(?:函)?|型式试验报告|资质证书|认证证书|合同(?:复印件|扫描件)?|验收报告|社保证明|审计报告|证明材料)"
)
_SPEC_UNIT_RE = re.compile(
    r"(?:≥|≤|>=|<=|>|<|±|\d+\s*(?:Tbps|Gbps|Mbps|GB|TB|MB|ms|μs|%|℃|mm|cm|kg|Hz|kHz|MHz|GHz|W|kW|V|A|万元|元|年|天|小时|台|套|个|人|次))",
    re.IGNORECASE,
)

_DECLARED_TOTAL_SCORE_RE = re.compile(
    r"(?:满分|总分(?:值)?|评标总分|综合评分总分)(?:为|共|共计|合计|[:：])?\s*(\d+(?:\.\d+)?)\s*分"
)
_TIER_PATTERN_RE = re.compile(
    r"(?:(优|良|中|一般|差|较差|合格|不合格|第一档|第二档|第三档|第四档|完全满足|基本满足|不满足)[^，。；;]{0,36}?)?"
    r"(?:得|给|计)\s*(\d+(?:\.\d+)?)(?:\s*[-~～至]\s*(\d+(?:\.\d+)?))?\s*分"
)
_VALID_SCOPES = ("technical", "qualification", "commercial", "format")


def _infer_mandatory_scope(
    *,
    raw_scope: Any = None,
    clause_no: str = "",
    module: str = "",
    requirement: str = "",
    heading: str = "",
) -> str:
    sc = _coerce_str(raw_scope).lower()
    if sc in _VALID_SCOPES:
        return sc
    probe = f"{heading} {clause_no} {module} {requirement}"
    if any(k in probe for k in ("资格审查", "投标人资格", "资格要求", "营业执照", "社保证明", "信用中国", "资质等级", "资格条件", "CS3", "CMMI")):
        if not _SPEC_UNIT_RE.search(requirement) or any(k in (heading + clause_no) for k in ("资格", "资质")):
            return "qualification"
    if any(k in probe for k in ("密封", "装订", "正本", "副本", "骑缝章", "签字", "盖章", "CA证书", "加密上传", "递交方式", "电子投标")):
        return "format"
    if any(k in probe for k in ("最高限价", "投标保证金", "投标有效期", "付款方式", "违约金", "合同价", "报价超过", "垫资", "质保期")):
        if not any(k in (heading + module) for k in ("技术参数", "采购需求", "硬件", "设备")):
            return "commercial"
    return "technical"


def _normalize_source(raw: dict, fallback_quote: str = "") -> dict[str, Any]:
    raw_src = raw.get("source") if isinstance(raw.get("source"), dict) else {}
    doc_id = _coerce_str(raw_src.get("doc_id") or raw.get("doc_id"))
    file_name = _coerce_str(raw_src.get("file_name") or raw.get("file_name"))
    quote = _coerce_str(
        raw_src.get("quote")
        or raw.get("source_quote")
        or raw.get("quote")
        or raw.get("original_text")
        or fallback_quote
    )
    line_start = raw_src.get("line_start")
    line_end = raw_src.get("line_end")
    raw_line_range = raw_src.get("line_range")
    if line_start is None and isinstance(raw_line_range, (list, tuple)) and len(raw_line_range) >= 2:
        line_start = raw_line_range[0]
        line_end = raw_line_range[1]
    page = raw_src.get("page")
    if line_start is None and raw.get("line_no") is not None:
        try:
            line_start = int(raw["line_no"]) + 1
            line_end = line_start
        except (TypeError, ValueError):
            line_start = None
    try:
        line_start = int(line_start) if line_start is not None else None
    except (TypeError, ValueError):
        line_start = None
    try:
        line_end = int(line_end) if line_end is not None else line_start
    except (TypeError, ValueError):
        line_end = line_start
    try:
        page = int(page) if page is not None else None
    except (TypeError, ValueError):
        page = None
    if page is not None and page <= 0:
        page = None

    heading = _coerce_str(raw_src.get("heading") or raw.get("heading") or raw.get("clause_no"))
    raw_verified = raw_src.get("verified")
    if isinstance(raw_verified, bool):
        verified: bool | None = raw_verified
    else:
        verified = None

    line_range = [line_start, line_end] if (line_start is not None and line_end is not None) else None

    return {
        "doc_id": doc_id,
        "file_name": file_name,
        "quote": quote,
        "line_start": line_start,
        "line_end": line_end,
        "line_range": line_range,
        "page": page,
        "heading": heading,
        "verified": verified,
    }


_INCREMENTAL_SCORE_RE = re.compile(
    r"(?:每(?:提供|具备|满足|有|缺|少|负偏离|项|增加|减少|个)|最高(?:得|不超过|限)\s*\d|加\s*\d+(?:\.\d+)?\s*分|扣\s*\d+(?:\.\d+)?\s*分)"
)
_PARTIAL_SCORE_PREFIX_RE = re.compile(
    r"(?:技术|商务|价格|报价|服务|资信|财务|业绩|分项|小项|单项|该项|本项|每项|部分)\s*$"
)
_TOC_DOT_LINE_RE = re.compile(r"(?:[.·…\-_]{4,}|\s{4,})\s*\d+\s*$")


def _normalize_score_tiers(raw_tiers: Any, criteria: str, max_score: float) -> list[dict[str, Any]]:
    tiers: list[dict[str, Any]] = []
    if isinstance(raw_tiers, list):
        for idx, t in enumerate(raw_tiers, start=1):
            if not isinstance(t, dict):
                continue
            level = _coerce_str(t.get("level") or t.get("name") or f"第{idx}档")
            cond = _coerce_str(t.get("condition") or t.get("criteria") or t.get("desc"))
            rng = t.get("range")
            if isinstance(rng, (list, tuple)) and len(rng) >= 2:
                lo = round(_coerce_score(rng[0]), 2)
                hi = round(_coerce_score(rng[1]), 2)
                if lo > hi:
                    lo, hi = hi, lo
                score_range = [lo, hi]
            elif t.get("score") is not None:
                sc = round(_coerce_score(t.get("score")), 2)
                score_range = [sc, sc]
            else:
                score_range = [0.0, max_score]
            tiers.append({"level": level, "range": score_range, "condition": cond})
    if tiers:
        return tiers

    # 若未显式提供档位，尝试从 criteria 文本确定性解析真实多档描述
    # 排除"每提供一个得1分，最高得5分"等累进加/扣分规则，避免拆出虚假档位
    if criteria and not _INCREMENTAL_SCORE_RE.search(criteria):
        segments = re.split(r"[；;。\n]+", criteria)
        idx = 0
        for seg in segments:
            seg = seg.strip()
            if not seg or _INCREMENTAL_SCORE_RE.search(seg):
                continue
            for m in _TIER_PATTERN_RE.finditer(seg):
                idx += 1
                lvl = (m.group(1) or "").strip() or f"第{idx}档"
                v1 = round(float(m.group(2)), 2)
                v2 = round(float(m.group(3)), 2) if m.group(3) else v1
                lo, hi = (v1, v2) if v1 <= v2 else (v2, v1)
                tiers.append({
                    "level": lvl,
                    "range": [lo, hi],
                    "condition": seg[:120],
                })
    return tiers


def _infer_price_formula(category: str, criteria: str, raw_val: Any = None) -> str:
    explicit = _coerce_str(raw_val)
    if explicit:
        return explicit
    if category == "价格" or any(k in criteria for k in ("基准价", "评标基准价", "低价优先")):
        m = re.search(r"([^，。；;]*(?:基准价|最低有效报价|投标报价)[^，。；;]*[×\*÷/][^，。；;]*)", criteria)
        if m:
            return m.group(1).strip()
        if category == "价格" and criteria:
            return criteria[:120]
    return ""


def _infer_is_subjective(category: str, criteria: str, raw_val: Any = None) -> bool:
    if isinstance(raw_val, bool):
        return raw_val
    if isinstance(raw_val, str) and raw_val.strip():
        return _coerce_bool(raw_val, default=False)
    if category == "价格":
        return False
    obj_hits = any(
        k in criteria
        for k in ("每提供一个", "每缺一项", "每负偏离", "扣", "证书", "检测报告", "合同", "审计报告", "社保证明", "基准价")
    )
    subj_hits = any(
        k in criteria
        for k in ("优", "良", "一般", "较差", "酌情", "综合评价", "由评标委员会", "合理", "完善", "可行", "清晰", "针对性")
    )
    if subj_hits and not obj_hits:
        return True
    if subj_hits and category in ("技术", "服务"):
        return True
    return False


def detect_declared_total_score(text: str) -> float | None:
    """从招标文件原文识别声明的评标总分（优先匹配整体总分/满分100分，避免误取分项满分）。"""
    if not text:
        return None
    primary_candidates: list[tuple[int, float]] = []
    fallback_candidates: list[float] = []
    for m in _DECLARED_TOTAL_SCORE_RE.finditer(text):
        try:
            val = float(m.group(1))
        except ValueError:
            continue
        if not (0 < val <= 1000):
            continue
        prefix = text[max(0, m.start() - 10) : m.start()]
        matched_text = m.group(0)
        is_partial = bool(_PARTIAL_SCORE_PREFIX_RE.search(prefix))
        if is_partial:
            fallback_candidates.append(round(val, 2))
            continue
        # 权重优先级：显式 "评标总分/综合评分总分/总分" > 普通 "满分"；常见总分(100)加权
        prio = 2 if "总分" in matched_text else 1
        if abs(val - 100.0) < 1e-6:
            prio += 2
        primary_candidates.append((prio, round(val, 2)))

    if primary_candidates:
        primary_candidates.sort(key=lambda x: -x[0])
        return primary_candidates[0][1]
    if fallback_candidates:
        return max(fallback_candidates)
    return None


@dataclass
class DocBlock:
    start_line: int
    end_line: int
    kind: str  # "table" | "section"
    heading: str
    text: str
    char_len: int
    has_star: bool
    has_triangle: bool
    has_redline: bool
    doc_id: str = ""
    file_name: str = ""
    page_start: int | None = None
    page_end: int | None = None


def _format_loc_tag(file_name: str = "", page_start: int | None = None, page_end: int | None = None) -> str:
    fn = (file_name or "").strip()
    p_str = ""
    if page_start is not None and page_start > 0:
        if page_end is not None and page_end > page_start:
            p_str = f"第 {page_start}-{page_end} 页"
        else:
            p_str = f"第 {page_start} 页"
    if fn and p_str:
        return f"[文件：{fn} | {p_str}]"
    if fn:
        return f"[文件：{fn}]"
    if p_str:
        return f"[{p_str}]"
    return ""


def _annotate_segment_anchors(text: str) -> str:
    """将内部锚点 [[DOC:id|name]] 与 [[P:n]] 转为可读定位前缀（如 [文件：xxx.pdf | 第 12 页]）。"""
    if not text or ("[[DOC:" not in text and "[[P:" not in text):
        return text

    from core.doc_engine.parsers.pdf_parser import DOC_ANCHOR_RE, PAGE_ANCHOR_RE

    raw_lines = text.splitlines()
    out_lines: list[str] = []
    current_file = ""
    i = 0
    n = len(raw_lines)
    while i < n:
        st = raw_lines[i].strip()
        dm = DOC_ANCHOR_RE.match(st)
        if dm:
            current_file = dm.group(2).strip()
            # 若紧邻下一非空行就是 [[P:n]]，合并为单行 [文件：xxx | 第 n 页]
            nxt = i + 1
            while nxt < n and not raw_lines[nxt].strip():
                nxt += 1
            if nxt < n:
                pm = PAGE_ANCHOR_RE.match(raw_lines[nxt].strip())
                if pm:
                    out_lines.append(_format_loc_tag(current_file, int(pm.group(1))))
                    i = nxt + 1
                    continue
            if current_file:
                out_lines.append(_format_loc_tag(current_file, None))
            i += 1
            continue

        pm = PAGE_ANCHOR_RE.match(st)
        if pm:
            out_lines.append(_format_loc_tag(current_file, int(pm.group(1))))
            i += 1
            continue

        out_lines.append(raw_lines[i])
        i += 1
    return "\n".join(out_lines)


def _coerce_score(value: Any) -> float:
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return float(value)
    if isinstance(value, str):
        m = re.search(r"\d+(?:\.\d+)?", value)
        if m:
            return float(m.group())
    return 0.0


def _coerce_str(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return value.strip()
    if isinstance(value, bool):
        return "是" if value else "否"
    if isinstance(value, (int, float)):
        return str(value)
    if isinstance(value, list):
        parts = [_coerce_str(v) for v in value]
        return "；".join(p for p in parts if p)
    if isinstance(value, dict):
        parts = [f"{k}: {_coerce_str(v)}" for k, v in value.items() if _coerce_str(v)]
        return "；".join(parts)
    return str(value).strip()


def _coerce_bool(value: Any, default: bool = False) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    if isinstance(value, str):
        low = value.strip().lower()
        if low in ("true", "1", "yes", "y", "是", "废标", "红线"):
            return True
        if low in ("false", "0", "no", "n", "否", "非废标"):
            return False
    return default


def _normalize_severity(value: Any) -> str:
    raw = _coerce_str(value).lower()
    if raw in ("critical", "致命", "极高", "严重"):
        return "critical"
    if raw in ("high", "高", "较高", "重要"):
        return "high"
    if raw in ("medium", "中", "中等", "一般"):
        return "medium"
    if raw in ("low", "低", "轻微"):
        return "low"
    if "致命" in raw or "废标" in raw or "critical" in raw:
        return "critical"
    if "高" in raw or "high" in raw:
        return "high"
    if "低" in raw or "low" in raw:
        return "low"
    return "medium"


def _is_table_line(line: str) -> bool:
    s = line.strip()
    if not s or "|" not in s:
        return False
    if s.count("|") >= 2:
        return True
    if s.startswith("|") or s.endswith("|"):
        return True
    return False


def _is_heading_line(line: str) -> tuple[bool, bool]:
    """返回 (is_heading, is_major_chapter)。"""
    s = line.strip()
    if not s or len(s) > 80 or _is_table_line(s):
        return False, False
    if _CHAPTER_HEADING_RE.match(s):
        return True, True
    if _SUB_HEADING_RE.match(s) and not s.endswith(("。", "；", ";")):
        return True, False
    return False, False


def parse_document_blocks(text: str, max_section_chars: int = 3200, max_table_chars: int = 4800) -> list[DocBlock]:
    """将长招标书按文件边界、章节标题与连续表格块(`|`)切分为语义完整块，保留所属文件与页码元信息。"""
    from core.doc_engine.parsers.pdf_parser import DOC_ANCHOR_RE, PAGE_ANCHOR_RE
    from core.doc_engine.tender_locator import build_multi_doc_line_index

    lines = text.splitlines()
    n = len(lines)
    line_meta = build_multi_doc_line_index(text, default_file_name="")
    blocks: list[DocBlock] = []
    current_chapter = ""
    current_sub = ""

    def _cur_heading() -> str:
        if current_chapter and current_sub and current_sub != current_chapter:
            return f"{current_chapter} / {current_sub}"
        return current_sub or current_chapter

    def _resolve_span_meta(start: int, end: int) -> tuple[str, str, int | None, int | None]:
        doc_id = ""
        file_name = ""
        pages: list[int] = []
        for idx0 in range(max(0, start), min(n, end)):
            info = line_meta.get(idx0 + 1)
            if not info:
                continue
            if not doc_id and info.get("doc_id"):
                doc_id = str(info["doc_id"])
            if not file_name and info.get("file_name"):
                file_name = str(info["file_name"])
            p = info.get("page")
            if isinstance(p, int) and p > 0:
                pages.append(p)
        page_start = min(pages) if pages else None
        page_end = max(pages) if pages else None
        return doc_id, file_name, page_start, page_end

    def _make_block(start: int, end: int, kind: str, heading: str, chunk_lines: list[str]) -> DocBlock:
        blk_text = "\n".join(chunk_lines)
        doc_id, file_name, page_start, page_end = _resolve_span_meta(start, end)
        return DocBlock(
            start_line=start,
            end_line=end,
            kind=kind,
            heading=heading,
            text=blk_text,
            char_len=len(blk_text),
            has_star=any(m in blk_text for m in STAR_MARKERS),
            has_triangle=any(m in blk_text for m in TRIANGLE_MARKERS),
            has_redline=any(kw in blk_text for kw in REDLINE_KEYWORDS),
            doc_id=doc_id,
            file_name=file_name,
            page_start=page_start,
            page_end=page_end,
        )

    i = 0
    sec_start = 0
    sec_lines: list[str] = []
    sec_chars = 0
    sec_heading = ""

    def _flush_sec(end_idx: int) -> None:
        nonlocal sec_lines, sec_chars
        if sec_lines and any(
            ln.strip()
            and not DOC_ANCHOR_RE.match(ln.strip())
            and not PAGE_ANCHOR_RE.match(ln.strip())
            for ln in sec_lines
        ):
            blocks.append(_make_block(sec_start, end_idx, "section", sec_heading, sec_lines))
        sec_lines = []
        sec_chars = 0

    while i < n:
        line = lines[i]
        stripped = line.strip()

        # 0) 多文件边界：强制切块并重置当前章节状态，杜绝跨文件合并
        if DOC_ANCHOR_RE.match(stripped):
            _flush_sec(i)
            current_chapter = ""
            current_sub = ""
            i += 1
            sec_start = i
            sec_heading = ""
            continue

        # 页码锚点：保留在行索引中，不单独构成文本块
        if PAGE_ANCHOR_RE.match(stripped):
            if sec_lines:
                sec_lines.append(line)
            i += 1
            if not sec_lines:
                sec_start = i
            continue

        # 1) 连续表格块（含 `|` 的连续行，允许跨页锚点 [[P:n]] 桥接，保留完整表头）
        if _is_table_line(line):
            tbl_start = i
            j = i
            while j < n:
                cur_s = lines[j].strip()
                if DOC_ANCHOR_RE.match(cur_s):
                    break
                if _is_table_line(lines[j]):
                    j += 1
                    continue
                if (not cur_s or PAGE_ANCHOR_RE.match(cur_s)) and j + 1 < n:
                    k = j + 1
                    while k < n and (not lines[k].strip() or PAGE_ANCHOR_RE.match(lines[k].strip())):
                        k += 1
                    if k < n and _is_table_line(lines[k]):
                        j = k
                        continue
                break
            # 去掉尾部空行与页码锚点
            while j > tbl_start and (not lines[j - 1].strip() or PAGE_ANCHOR_RE.match(lines[j - 1].strip())):
                j -= 1

            raw_tbl_lines = [ln for ln in lines[tbl_start:j] if not PAGE_ANCHOR_RE.match(ln.strip())]
            # 至少两行或包含多列管道符才按独立表格块处理
            if len(raw_tbl_lines) >= 2 or line.count("|") >= 2:
                _flush_sec(tbl_start)
                tbl_lines = raw_tbl_lines
                heading = _cur_heading()
                total_len = sum(len(ln) + 1 for ln in tbl_lines)
                if total_len <= max_table_chars:
                    blocks.append(_make_block(tbl_start, j, "table", heading, tbl_lines))
                else:
                    # 超大表格按行切分，并在每片顶部保留表头行（前1-2行）
                    header_rows = tbl_lines[:2] if len(tbl_lines) >= 2 and _TABLE_SEP_RE.match(tbl_lines[1]) else tbl_lines[:1]
                    header_len = sum(len(ln) + 1 for ln in header_rows)
                    cur_chunk = list(header_rows)
                    cur_len = header_len
                    chunk_start = tbl_start
                    offset = len(header_rows)
                    for idx_rel in range(offset, len(tbl_lines)):
                        row_line = tbl_lines[idx_rel]
                        if cur_len + len(row_line) + 1 > max_table_chars and len(cur_chunk) > len(header_rows):
                            blocks.append(_make_block(chunk_start, min(j, tbl_start + idx_rel), "table", heading, cur_chunk))
                            cur_chunk = list(header_rows) + [row_line]
                            cur_len = header_len + len(row_line) + 1
                            chunk_start = min(j, tbl_start + idx_rel)
                        else:
                            cur_chunk.append(row_line)
                            cur_len += len(row_line) + 1
                    if len(cur_chunk) > len(header_rows) or chunk_start == tbl_start:
                        blocks.append(_make_block(chunk_start, j, "table", heading, cur_chunk))
                i = j
                sec_start = i
                sec_heading = _cur_heading()
                continue

        # 2) 章节标题边界切分
        is_hdr, is_major = _is_heading_line(line)
        if is_hdr:
            _flush_sec(i)
            clean_hdr = stripped.lstrip("#").strip()
            if is_major:
                current_chapter = clean_hdr
                current_sub = ""
            else:
                current_sub = clean_hdr
            sec_start = i
            sec_heading = _cur_heading()
            sec_lines = [line]
            sec_chars = len(line) + 1
            i += 1
            continue

        # 3) 普通正文累积
        if not sec_lines:
            sec_start = i
            sec_heading = _cur_heading()
        sec_lines.append(line)
        sec_chars += len(line) + 1
        if sec_chars >= max_section_chars or len(sec_lines) >= 60:
            _flush_sec(i + 1)
            sec_start = i + 1
            sec_heading = _cur_heading()
        i += 1

    _flush_sec(n)
    return blocks


def _extract_evidence_hint(text: str) -> str:
    found: list[str] = []
    for m in _EVIDENCE_HINT_RE.finditer(text):
        token = m.group(1).strip()
        if token and token not in found:
            found.append(token)
    return "、".join(found[:4])


def _extract_table_row_fields(
    line: str,
    header_cells: list[str],
    default_clause: str,
    default_module: str,
) -> tuple[str, str, str, str]:
    """从含 `|` 的表格行提取 (clause_no, module, requirement, evidence_required)。"""
    cells = [c.strip() for c in line.strip().strip("|").split("|")]
    non_empty = [c for c in cells if c]
    if not non_empty:
        return default_clause, default_module, line.strip(), ""

    clause_no = default_clause
    module = default_module
    req_parts: list[str] = []
    evidence = ""

    if header_cells and len(header_cells) == len(cells):
        for hdr, val in zip(header_cells, cells):
            if not val:
                continue
            h_low = hdr.lower()
            if any(k in h_low for k in ("序号", "条款", "编号", "项号")):
                if val not in clause_no:
                    clause_no = f"{default_clause} {val}".strip() if default_clause else val
            elif any(k in h_low for k in ("设备", "模块", "名称", "系统", "产品", "类别", "分项")):
                module = val
            elif any(k in h_low for k in ("证明", "佐证", "材料", "检测", "验收材料")):
                evidence = val
            else:
                req_parts.append(f"{hdr}: {val}" if hdr else val)
        requirement = "；".join(req_parts) if req_parts else " | ".join(non_empty)
    else:
        # 无匹配表头：智能判断首列序号/模块
        idx = 0
        if len(non_empty) >= 3 and re.match(r"^[★▲☆△※]?\s*\d+(?:\.\d+)*$", non_empty[0]):
            seq_val = non_empty[0].lstrip("★▲☆△※").strip()
            clause_no = f"{default_clause} {seq_val}".strip() if default_clause else seq_val
            idx = 1
        if len(non_empty) - idx >= 2 and len(non_empty[idx]) <= 32 and not _SPEC_UNIT_RE.search(non_empty[idx]):
            cand_mod = non_empty[idx].lstrip("★▲☆△※").strip()
            if cand_mod:
                module = cand_mod
            req_cells = non_empty[idx:]
        else:
            req_cells = non_empty[idx:]
        requirement = " | ".join(req_cells) if req_cells else " | ".join(non_empty)

    if not evidence:
        evidence = _extract_evidence_hint(line)
    return clause_no, module, requirement, evidence


def scan_starred_lines(text: str, context_lines: int = 3) -> list[dict]:
    """确定性扫描全书所有包含 ★/▲/☆/△/※ 的参数或要求行（带 ±3 行上下文、多文件与页码定位）。"""
    from core.doc_engine.parsers.pdf_parser import DOC_ANCHOR_RE, PAGE_ANCHOR_RE
    from core.doc_engine.tender_locator import build_multi_doc_line_index

    lines = text.splitlines()
    n = len(lines)
    line_meta = build_multi_doc_line_index(text, default_file_name="")
    current_chapter = ""
    current_sub = ""
    current_table_headers: list[str] = []
    in_table = False

    hits: list[dict] = []
    seen_line_nos: set[int] = set()

    for i, line in enumerate(lines):
        stripped = line.strip()
        if DOC_ANCHOR_RE.match(stripped):
            current_chapter = ""
            current_sub = ""
            in_table = False
            current_table_headers = []
            continue
        if PAGE_ANCHOR_RE.match(stripped):
            continue
        if not stripped:
            if in_table and (i + 1 >= n or not _is_table_line(lines[i + 1])):
                in_table = False
                current_table_headers = []
            continue

        if _is_table_line(line):
            if not in_table:
                in_table = True
                if not _TABLE_SEP_RE.match(stripped) and not any(m in stripped for m in ALL_PARAM_MARKERS):
                    current_table_headers = [c.strip() for c in stripped.strip("|").split("|")]
                else:
                    current_table_headers = []
        else:
            in_table = False
            current_table_headers = []
            is_hdr, is_major = _is_heading_line(line)
            if is_hdr:
                clean_hdr = stripped.lstrip("#").strip()
                if is_major:
                    current_chapter = clean_hdr
                    current_sub = ""
                else:
                    current_sub = clean_hdr

        if not any(m in stripped for m in ALL_PARAM_MARKERS):
            continue
        if _TABLE_SEP_RE.match(stripped):
            continue
        # 仅跳过纯符号图例说明行（非表格且无参数数值单位）
        if (
            not _is_table_line(line)
            and _LEGEND_LINE_RE.match(stripped)
            and not _SPEC_UNIT_RE.search(stripped)
        ):
            continue
        if i in seen_line_nos:
            continue
        seen_line_nos.add(i)

        has_star = any(m in stripped for m in STAR_MARKERS)
        level = "star" if has_star else "triangle"
        marker = "★" if has_star else "▲"

        # 计算默认条款号和模块
        base_clause = current_chapter or current_sub
        inline_m = _INLINE_CLAUSE_RE.search(stripped)
        if inline_m and inline_m.group(1) not in base_clause:
            default_clause = f"{current_chapter} {inline_m.group(1)}".strip() if current_chapter else inline_m.group(1)
        else:
            default_clause = base_clause
        default_module = current_sub or current_chapter or "通用技术/服务要求"

        if _is_table_line(line):
            clause_no, module, requirement, evidence = _extract_table_row_fields(
                stripped, current_table_headers, default_clause, default_module
            )
            source_quote = stripped
        else:
            req_text = stripped
            # 如果该行只有标记符或极短标题，向后拼一行以保留完整条款
            if len(re.sub(r"[★▲☆△※\s\d.、:：]", "", req_text)) < 6 and i + 1 < n and lines[i + 1].strip():
                req_text = f"{req_text} {lines[i + 1].strip()}"
            clause_no = default_clause
            module = default_module
            requirement = req_text
            source_quote = req_text
            neighbor_text = " ".join(
                lines[k].strip() for k in range(max(0, i - 1), min(n, i + 2))
            )
            evidence = _extract_evidence_hint(neighbor_text)

        ctx_start = max(0, i - context_lines)
        ctx_end = min(n, i + context_lines + 1)
        context_snippet = "\n".join(lines[ctx_start:ctx_end])
        heading_str = (
            f"{current_chapter} / {current_sub}"
            if (current_chapter and current_sub and current_sub != current_chapter)
            else (current_sub or current_chapter)
        )
        scope = _infer_mandatory_scope(
            clause_no=clause_no,
            module=module,
            requirement=requirement,
            heading=heading_str,
        )
        meta_info = line_meta.get(i + 1) or {}

        hits.append({
            "line_no": i,
            "start_line": ctx_start,
            "end_line": ctx_end,
            "clause_no": clause_no,
            "module": module,
            "requirement": requirement,
            "level": level,
            "marker": marker,
            "scope": scope,
            "evidence_required": evidence,
            "source_quote": source_quote,
            "heading": heading_str,
            "source": {
                "doc_id": meta_info.get("doc_id") or "",
                "file_name": meta_info.get("file_name") or "",
                "quote": source_quote,
                "line_start": i + 1,
                "line_end": i + 1,
                "line_range": [i + 1, i + 1],
                "page": meta_info.get("page"),
                "heading": heading_str,
                "verified": True,
            },
            "context": context_snippet,
            "table_headers": list(current_table_headers) if in_table else [],
        })

    return hits


def scan_redline_lines(text: str, context_lines: int = 3) -> list[dict]:
    """确定性扫描全书包含废标/无效标/否决投标/实质性/最高限价/投标保证金的关键行（带 ±3 行上下文）。"""
    lines = text.splitlines()
    n = len(lines)
    current_heading = ""
    raw_windows: list[tuple[int, int, str, set[str]]] = []

    for i, line in enumerate(lines):
        is_hdr, _ = _is_heading_line(line)
        if is_hdr:
            current_heading = line.strip().lstrip("#").strip()
        matched = {kw for kw in REDLINE_KEYWORDS if kw in line}
        if matched:
            s = max(0, i - context_lines)
            e = min(n, i + context_lines + 1)
            raw_windows.append((s, e, current_heading, matched))

    if not raw_windows:
        return []

    # 合并重叠/相邻窗口
    merged: list[list[Any]] = []
    for s, e, hdr, kws in raw_windows:
        if merged and s <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], e)
            merged[-1][3].update(kws)
            if not merged[-1][2] and hdr:
                merged[-1][2] = hdr
        else:
            merged.append([s, e, hdr, set(kws)])

    results: list[dict] = []
    for s, e, hdr, kws in merged:
        results.append({
            "start_line": s,
            "end_line": e,
            "heading": hdr,
            "matched_keywords": sorted(kws),
            "context": "\n".join(lines[s:e]),
        })
    return results


def _merge_line_intervals(intervals: list[tuple[int, int]]) -> list[tuple[int, int]]:
    if not intervals:
        return []
    ordered = sorted(intervals)
    merged: list[list[int]] = [[ordered[0][0], ordered[0][1]]]
    for s, e in ordered[1:]:
        if s <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], e)
        else:
            merged.append([s, e])
    return [(s, e) for s, e in merged]


def build_topic_context(
    text: str,
    keywords: list[str],
    heading_keywords: list[str] | None = None,
    budget: int = 36000,
    include_starred: bool = False,
    include_redlines: bool = False,
    include_head_chars: int = 0,
    table_boost: bool = True,
    blocks: list[DocBlock] | None = None,
    starred_hits: list[dict] | None = None,
    redline_hits: list[dict] | None = None,
) -> str:
    """按章节标题、表格块与确定性 ★/▲/红线 扫描，为指定主题召回全书高相关片段（保留文件名与页码前缀）。"""
    from core.doc_engine.parsers.pdf_parser import DOC_ANCHOR_RE, PAGE_ANCHOR_RE
    from core.doc_engine.tender_locator import build_multi_doc_line_index

    if len(text) <= budget:
        return _annotate_segment_anchors(text)

    lines = text.splitlines()
    n = len(lines)
    line_meta = build_multi_doc_line_index(text, default_file_name="")
    doc_blocks = blocks if blocks is not None else parse_document_blocks(text)
    h_keywords = heading_keywords or []

    # 1) 必选固定窗口：★/▲ 行窗口（上限 45% 防止饿死常规核心技术/采购标的块）、红线窗口、头部概况
    pinned_intervals: list[tuple[int, int]] = []
    pinned_chars = 0

    def _try_pin_intervals(raw_ivs: list[tuple[int, int]], max_cap: int) -> None:
        nonlocal pinned_chars
        merged_new = _merge_line_intervals(raw_ivs)
        for s, e in merged_new:
            seg = "\n".join(lines[s:e])
            if pinned_chars + len(seg) <= max_cap:
                pinned_intervals.append((s, e))
                pinned_chars += len(seg) + 8
                continue
            # 单个连续大区间（如连续上百行 ★ 参数）超限时，按行截取至 max_cap，避免整段被跳过
            remain = max_cap - pinned_chars
            if remain < 200:
                continue
            acc = 0
            cut = s
            while cut < e:
                ln_len = len(lines[cut]) + 1
                if acc + ln_len > remain and cut > s:
                    break
                acc += ln_len
                cut += 1
            if cut > s:
                pinned_intervals.append((s, cut))
                pinned_chars += acc + 8

    if include_starred:
        s_hits = starred_hits if starred_hits is not None else scan_starred_lines(text, context_lines=3)
        if s_hits:
            star_cap = int(budget * 0.45)
            full_ivs = [(h["start_line"], h["end_line"]) for h in s_hits]
            merged_star = _merge_line_intervals(full_ivs)
            est_len = sum(len("\n".join(lines[s:e])) + 8 for s, e in merged_star)
            if est_len <= star_cap:
                _try_pin_intervals(merged_star, star_cap)
            else:
                # 极多星标行时收敛为 ±1 行，优先保证星标行进入上下文且不挤压常规采购需求块
                tight_ivs = [(max(0, h["line_no"] - 1), min(n, h["line_no"] + 2)) for h in s_hits]
                merged_tight = _merge_line_intervals(tight_ivs)
                est_tight = sum(len("\n".join(lines[s:e])) + 8 for s, e in merged_tight)
                if est_tight <= star_cap:
                    _try_pin_intervals(merged_tight, star_cap)
                else:
                    # 极端情况仅保留命中行本身
                    exact_ivs = [(h["line_no"], h["line_no"] + 1) for h in s_hits]
                    _try_pin_intervals(exact_ivs, star_cap)

    if include_redlines:
        r_hits = redline_hits if redline_hits is not None else scan_redline_lines(text, context_lines=3)
        if r_hits:
            red_cap = min(int(budget * 0.72), pinned_chars + int(budget * 0.30))
            _try_pin_intervals([(h["start_line"], h["end_line"]) for h in r_hits], red_cap)

    if include_head_chars > 0:
        acc = 0
        head_end = 0
        while head_end < n and acc < include_head_chars:
            acc += len(lines[head_end]) + 1
            head_end += 1
        if head_end > 0:
            _try_pin_intervals([(0, head_end)], min(budget, pinned_chars + include_head_chars + 200))

    selected_intervals = _merge_line_intervals(pinned_intervals)

    def _interval_overlap_ratio(s: int, e: int) -> float:
        span = max(1, e - s)
        covered = 0
        for ps, pe in selected_intervals:
            ov = max(0, min(e, pe) - max(s, ps))
            covered += ov
        return covered / span

    # 2) 按块打分（章节标题加权 + 表格保护加权 + 关键词覆盖 + ★/▲加权）
    scored_blocks: list[tuple[float, DocBlock]] = []
    for blk in doc_blocks:
        txt = blk.text
        distinct_hits = 0
        total_hits = 0
        for kw in keywords:
            cnt = txt.count(kw)
            if cnt > 0:
                distinct_hits += 1
                total_hits += min(cnt, 6)
        heading_bonus = sum(16.0 for hk in h_keywords if hk in blk.heading)
        if distinct_hits == 0 and heading_bonus == 0 and not (include_starred and (blk.has_star or blk.has_triangle)):
            continue

        score = distinct_hits * 5.0 + total_hits * 1.5 + heading_bonus
        if table_boost and blk.kind == "table" and (distinct_hits > 0 or heading_bonus > 0):
            score += 14.0
        if blk.has_star:
            score += 12.0 if include_starred else 4.0
        if blk.has_triangle:
            score += 8.0 if include_starred else 2.5
        if blk.has_redline and include_redlines:
            score += 8.0
        scored_blocks.append((score, blk))

    scored_blocks.sort(key=lambda item: item[0], reverse=True)

    # 3) 贪心填充剩余预算
    # 当启用 include_starred 且星号行占比高时，先为非星号常规核心块（采购标的清单/功能/工期/人员/SLA）
    # 预留第一轮配额（最高 35% 预算），彻底杜绝超大 ★ 段落把普通采购需求块全部挤出上下文；
    # 第二轮再按总分降序填满全部剩余预算，保证不浪费任何额度。
    used_chars = sum(len("\n".join(lines[s:e])) + 16 for s, e in selected_intervals)
    chosen_blocks: list[DocBlock] = []
    chosen_block_ids: set[int] = set()

    if include_starred and (pinned_chars > 0 or any(b.has_star or b.has_triangle for _, b in scored_blocks)):
        non_star_reserve = int(budget * 0.35)
        non_star_used = 0
        for blk_idx, (_score, blk) in enumerate(scored_blocks):
            if blk.has_star or blk.has_triangle:
                continue
            if _interval_overlap_ratio(blk.start_line, blk.end_line) >= 0.85:
                continue
            est_add = blk.char_len + 64
            if non_star_used + est_add > non_star_reserve or used_chars + est_add > budget:
                continue
            chosen_blocks.append(blk)
            chosen_block_ids.add(blk_idx)
            selected_intervals = _merge_line_intervals(selected_intervals + [(blk.start_line, blk.end_line)])
            used_chars += est_add
            non_star_used += est_add

    for blk_idx, (_score, blk) in enumerate(scored_blocks):
        if blk_idx in chosen_block_ids:
            continue
        if _interval_overlap_ratio(blk.start_line, blk.end_line) >= 0.85:
            continue
        est_add = blk.char_len + 64
        if used_chars + est_add > budget:
            continue
        chosen_blocks.append(blk)
        selected_intervals = _merge_line_intervals(selected_intervals + [(blk.start_line, blk.end_line)])
        used_chars += est_add

    if not selected_intervals:
        head = _annotate_segment_anchors(text[: int(budget * 0.65)])
        tail = _annotate_segment_anchors(text[-int(budget * 0.30):]) if len(text) > budget else ""
        return (head + "\n\n……\n\n" + tail) if tail else head

    # 4) 按原文行号顺序输出，并附加文件/页码与章节上下文标识（跨文件重置章节标题）
    line_headings: list[str] = [""] * n
    cur_c = ""
    cur_s = ""
    for idx, ln in enumerate(lines):
        st = ln.strip()
        if DOC_ANCHOR_RE.match(st):
            cur_c = ""
            cur_s = ""
            line_headings[idx] = ""
            continue
        if PAGE_ANCHOR_RE.match(st):
            line_headings[idx] = f"{cur_c} / {cur_s}" if (cur_c and cur_s) else (cur_s or cur_c)
            continue
        is_h, is_m = _is_heading_line(ln)
        if is_h:
            ch = st.lstrip("#").strip()
            if is_m:
                cur_c = ch
                cur_s = ""
            else:
                cur_s = ch
        line_headings[idx] = f"{cur_c} / {cur_s}" if (cur_c and cur_s) else (cur_s or cur_c)

    parts: list[str] = []
    total_out = 0
    for s, e in selected_intervals:
        raw_seg = "\n".join(lines[s:e]).strip()
        if not raw_seg:
            continue
        seg = _annotate_segment_anchors(raw_seg).strip()
        if not seg:
            continue

        # 提取片段起始处的文件名与页码信息
        seg_file = ""
        seg_page: int | None = None
        for probe_idx in range(s, min(e, n)):
            st_p = lines[probe_idx].strip()
            if not st_p or DOC_ANCHOR_RE.match(st_p) or PAGE_ANCHOR_RE.match(st_p):
                continue
            info = line_meta.get(probe_idx + 1) or {}
            seg_file = str(info.get("file_name") or "")
            p_val = info.get("page")
            seg_page = p_val if (isinstance(p_val, int) and p_val > 0) else None
            break
        if not seg_file and seg_page is None and s < n:
            info = line_meta.get(s + 1) or {}
            seg_file = str(info.get("file_name") or "")
            p_val = info.get("page")
            seg_page = p_val if (isinstance(p_val, int) and p_val > 0) else None

        loc_tag = _format_loc_tag(seg_file, seg_page)
        hdr = line_headings[s] if s < n else ""
        header_pieces: list[str] = []
        if loc_tag and loc_tag not in seg[:120]:
            header_pieces.append(loc_tag)
        if hdr and hdr not in seg[:120]:
            header_pieces.append(f"【定位：{hdr}】")
        prefix = (" ".join(header_pieces) + "\n") if header_pieces else ""
        chunk = prefix + seg
        if total_out + len(chunk) + 6 > budget:
            remain = budget - total_out - 6
            if remain > 200:
                parts.append(chunk[:remain])
            break
        parts.append(chunk)
        total_out += len(chunk) + 6

    return "\n\n……\n\n".join(parts)


# ---------------------------------------------------------------------------
# 6 大主题提示词配置
# ---------------------------------------------------------------------------

TOPIC_SPECS: list[dict[str, Any]] = [
    {
        "key": "mandatory_technical",
        "title": "★/▲ 技术与服务具体参数",
        "budget": 40000,
        "include_starred": True,
        "include_redlines": False,
        "include_head_chars": 0,
        "table_boost": True,
        "keywords": [
            "★", "▲", "☆", "△", "※", "技术参数", "技术要求", "采购需求", "性能指标",
            "规格", "配置", "服务要求", "功能要求", "检测报告", "CMA", "CNAS",
            "彩页", "标准", "接口", "并发", "吞吐", "响应时间", "设备", "系统", "参数",
            "采购标的", "货物清单", "设备清单", "数量", "交付物", "工期", "驻场", "人员配置", "培训", "售后", "运维", "SLA",
        ],
        "heading_keywords": [
            "采购需求", "技术需求", "技术参数", "技术规格", "项目需求", "货物需求",
            "服务内容", "技术标准", "功能要求", "设备清单", "货物清单", "运维服务",
        ],
        "system_prompt": (
            "你是资深招投标技术评审专家。请从给定的招标文件片段中，完整、逐条提取所有"
            "带 ★/▲/☆/△/※ 标记的实质性/重要技术参数，以及非星号的核心采购标的/货物清单、核心功能与性能指标、实施工期、驻场人员配置、培训与售后运维SLA要求。\n"
            "严格要求：\n"
            "1. 返回 JSON 对象，顶层键必须是 \"mandatory_technical\"（数组）。\n"
            "2. 数组中每条必须包含以下字段：\n"
            "   - \"clause_no\": 章节或条款号（如 \"第四章 3.2.1\"）\n"
            "   - \"module\": 所属设备/系统/服务模块\n"
            "   - \"requirement\": 具体技术或服务参数指标要求（必须保留精确数值、数量、单位、范围，严禁笼统概括）\n"
            "   - \"level\": \"star\"（带★/☆或实质性强制项）| \"triangle\"（带▲/△/※或重要项）| \"normal\"（一般核心采购标的/功能/服务参数）\n"
            "   - \"marker\": \"★\" | \"▲\" | \"\"\n"
            "   - \"scope\": \"technical\" | \"qualification\" | \"commercial\" | \"format\"（按条款实际性质归类）\n"
            "   - \"evidence_required\": 所需证明材料（如 CMA检测报告/CNAS报告/彩页/白皮书/承诺函，无则填 \"\"）\n"
            "   - \"source_quote\": 原文关键句摘录\n"
            "3. 凡出现 ★、▲、☆、△、※ 的条目必须 100% 逐条列出，绝不合并遗漏；常规核心采购标的清单与服务SLA要求也应完整提取（level 填 normal）。\n"
            "4. 仅提取原文确有依据的内容，严禁编造。无内容时返回 {\"mandatory_technical\": []}。"
        ),
    },
    {
        "key": "qualification_redlines",
        "title": "资格门槛与废标红线",
        "budget": 36000,
        "include_starred": False,
        "include_redlines": True,
        "include_head_chars": 2500,
        "table_boost": True,
        "keywords": [
            "资格", "资质", "废标", "无效标", "无效投标", "否决投标", "实质性", "业绩",
            "合同", "验收报告", "社保", "人员", "项目经理", "注册资金", "财务", "审计",
            "联合体", "分包", "转包", "信用中国", "资格审查", "符合性审查", "拒绝", "强制", "★",
            "中小企业", "进口产品",
        ],
        "heading_keywords": [
            "投标人资格", "资格要求", "资格审查", "符合性审查", "废标", "无效投标",
            "投标人须知", "前附表", "招标公告", "评标办法",
        ],
        "system_prompt": (
            "你是招投标合规与资格审查专家。请从给定的招标文件片段中，逐条提取所有投标人"
            "资格门槛条件（特定资质、业绩年限/金额、人员证书与社保、财务注册金、联合体/分包限制、中小企业/进口产品限制）"
            "以及全部废标/无效标/否决投标红线条款。\n"
            "严格要求：\n"
            "1. 返回 JSON 对象，顶层键必须是 \"qualification_redlines\"（数组）。\n"
            "2. 数组中每条必须包含以下字段：\n"
            "   - \"clause_no\": 条款号或章节位置\n"
            "   - \"category\": 仅限以下之一：\"特定资质\" | \"业绩要求\" | \"人员社保\" | \"财务注册金\" | \"废标红线\" | \"联合体与分包\"\n"
            "   - \"requirement\": 具体资格门槛或废标红线要求（保留精确金额、年限、证书全称、人数）\n"
            "   - \"is_disqualification\": 布尔值 true/false（不满足是否直接导致废标/无效标/资格审查不通过）\n"
            "   - \"evidence_required\": 须提供的证书/合同/验收报告/社保证明/承诺函等，无则填 \"\"\n"
            "   - \"consequence\": 不满足后果（如 \"资格审查不通过\" / \"作无效标处理\" / \"废标\"）\n"
            "3. 仅提取原文确有依据的内容，严禁编造。无内容时返回 {\"qualification_redlines\": []}。"
        ),
    },
    {
        "key": "scoring_points",
        "title": "评分细则得分点拆解",
        "budget": 38000,
        "include_starred": False,
        "include_redlines": False,
        "include_head_chars": 0,
        "table_boost": True,
        "keywords": [
            "评分", "评标", "分值", "分数", "得分", "满分", "加分", "扣分", "权重",
            "综合评分", "评分标准", "评分细则", "价格分", "技术分", "商务分", "服务分",
            "基准价", "评审因素", "评审标准", "档次", "优", "良",
        ],
        "heading_keywords": [
            "评标办法", "评分标准", "评分细则", "评审标准", "评审办法", "评分表", "打分表",
        ],
        "system_prompt": (
            "你是招投标评分规则拆解专家。请从给定的招标文件片段中，完整提取评分表中的"
            "每一个具体评分项（包括价格分、技术分、商务分、服务分等全部子项），绝不合并遗漏。\n"
            "严格要求：\n"
            "1. 返回 JSON 对象，顶层键必须是 \"scoring_points\"（数组）。\n"
            "2. 数组中每条必须包含以下字段：\n"
            "   - \"clause_no\": 条款号或评分表序号\n"
            "   - \"category\": 仅限 \"技术\" | \"商务\" | \"价格\" | \"服务\"\n"
            "   - \"item\": 评分项具体名称\n"
            "   - \"score\": 数字类型分值（如 10.0，严禁带“分”字）\n"
            "   - \"max_score\": 数字类型满分值（默认等于 score）\n"
            "   - \"full_score_criteria\": 拿满分的具体档位与评判细则（保留精确分档和扣分/加分规则）\n"
            "   - \"score_tiers\": 分档数组 [{\"level\": \"优\", \"range\": [20, 25], \"condition\": \"...\"}]\n"
            "   - \"price_formula\": 价格分计算公式（仅价格分填写，其余填 \"\"）\n"
            "   - \"is_subjective\": 布尔值 true/false（是否为主观评审项）\n"
            "   - \"evidence_or_focus\": 得分抓手或需提供的佐证材料（如合同/检测报告/证书/方案要点）\n"
            "   - \"suggested_section\": 建议在投标文件中对应的应答章节名称\n"
            "   - \"source_quote\": 原文关键句摘录\n"
            "3. 所有子评分项分值之和应尽量对齐招标总分（通常 100 分）。无内容时返回 {\"scoring_points\": []}。"
        ),
    },
    {
        "key": "commercial_contract",
        "title": "商务报价与合同硬指标",
        "budget": 36000,
        "include_starred": False,
        "include_redlines": True,
        "include_head_chars": 2500,
        "table_boost": True,
        "keywords": [
            "预算", "最高限价", "控制价", "拦标价", "分项限价", "保证金", "保函", "有效期", "工期",
            "交货期", "服务期", "质保", "保修", "运维", "付款", "支付", "预付款",
            "验收", "违约", "罚则", "赔偿", "履约保证金", "履约保函", "报价", "万元", "税率",
            "代理服务费", "招标代理服务费", "中标服务费", "知识产权", "保密",
        ],
        "heading_keywords": [
            "投标人须知前附表", "前附表", "招标公告", "合同", "商务条款", "付款", "验收", "投标报价", "代理服务费",
        ],
        "system_prompt": (
            "你是招投标商务与合同法务专家。请从给定的招标文件片段中，逐项提取预算/最高限价、"
            "投标保证金、履约保证金、招标代理服务费、投标有效期、工期/交货期、质保期、付款方式、违约责任、验收标准、知识产权与保密等核心商务与合同硬指标。\n"
            "严格要求：\n"
            "1. 返回 JSON 对象，顶层键必须是 \"commercial_contract\"（数组）。\n"
            "2. 数组中每条必须包含以下字段：\n"
            "   - \"clause_no\": 条款号或章节位置\n"
            "   - \"topic\": 优先使用以下主题：\"预算与最高限价\" | \"投标保证金\" | \"履约保证金\" | \"招标代理服务费\" | \"投标有效期\" | \"工期/交货期\" | \"质保期\" | \"付款方式\" | \"违约责任\" | \"验收标准\" | \"知识产权与保密\" | \"其他商务合同条款\"\n"
            "   - \"value\": 核心数值或结论（必须精确，如 \"最高限价480万元\" / \"90日历天\" / \"免费质保3年\" / \"中标金额5%\"）\n"
            "   - \"detail\": 具体规则说明（如超限价作无效标、分期付款比例、逾期违约金比例、代理费承担方与计费标准）\n"
            "   - \"is_redline\": 布尔值 true/false（是否属于触碰即废标或重大财务红线的硬约束）\n"
            "3. 仅提取原文确有依据的内容，严禁编造。无内容时返回 {\"commercial_contract\": []}。"
        ),
    },
    {
        "key": "submission_format",
        "title": "签署封装与递交硬性要求",
        "budget": 36000,
        "include_starred": False,
        "include_redlines": False,
        "include_head_chars": 3000,
        "table_boost": True,
        "keywords": [
            "正本", "副本", "份数", "装订", "分册", "胶装", "签字", "盖章", "公章", "法定代表人",
            "授权委托书", "骑缝章", "密封", "包装", "外封", "电子标", "CA", "加密",
            "解密", "电子投标", "答疑", "澄清", "踏勘", "投标截止", "开标时间", "开标地点", "递交", "上传",
            "投标有效期", "样品", "样机", "演示", "述标", "答辩", "U盘",
        ],
        "heading_keywords": [
            "投标人须知前附表", "前附表", "招标公告", "投标文件", "签署", "密封", "递交", "开标", "答疑", "电子", "样品", "演示",
        ],
        "system_prompt": (
            "你是招投标文件编制与开标实务专家。请从给定的招标文件片段中，提取所有关于投标文件"
            "正副本份数与分册装订、签字盖章/骑缝章、密封包装、电子标CA与格式、投标有效期、样品/演示/述标要求、现场踏勘与答疑澄清截止、投标截止与开标时间地点的硬性要求。\n"
            "严格要求：\n"
            "1. 返回 JSON 对象，顶层键必须是 \"submission_format\"（数组）。\n"
            "2. 数组中每条必须包含以下字段：\n"
            "   - \"clause_no\": 条款号或章节位置\n"
            "   - \"topic\": 优先使用以下主题：\"正副本与分册装订\" | \"签字盖章/骑缝章\" | \"密封包装\" | \"电子标CA与格式\" | \"投标有效期\" | \"样品/演示/述标\" | \"现场踏勘与答疑\" | \"投标截止与开标\" | \"其他递交要求\"\n"
            "   - \"requirement\": 具体硬性要求（精确份数、分册胶装、签章主体、加密解密规则、样品/述标时长等）\n"
            "   - \"deadline_or_location\": 对应时间节点或地点（如精确到年月日时分及开标室/样品送达地址，无则填 \"\"）\n"
            "3. 仅提取原文确有依据的内容，严禁编造。无内容时返回 {\"submission_format\": []}。"
        ),
    },
    {
        "key": "risk_clarification",
        "title": "排他倾向风险与质疑澄清要点",
        "budget": 36000,
        "include_starred": True,
        "include_redlines": True,
        "include_head_chars": 2000,
        "table_boost": True,
        "keywords": [
            "指定", "品牌", "型号", "专利", "唯一", "原厂", "授权", "售后服务承诺函",
            "本地", "驻点", "注册地", "排他", "倾向", "特定", "★", "▲", "废标",
            "质疑", "投诉", "工期", "垫资", "违约金", "主观", "不退还", "无条件", "矛盾", "不一致",
        ],
        "heading_keywords": [
            "采购需求", "技术参数", "评标办法", "评分标准", "合同", "违约", "资格要求", "前附表",
        ],
        "system_prompt": (
            "你是资深招投标风控与质疑顾问。请审查给定的招标文件片段，识别潜在的控标/排他性技术参数、"
            "倾向性或主观无标准评分项、苛刻不合理商务/工期/付款/违约条款，以及前后矛盾或模糊需澄清的条款。\n"
            "严格要求：\n"
            "1. 返回 JSON 对象，顶层键必须是 \"risk_clarification\"（数组）。\n"
            "2. 数组中每条必须包含以下字段：\n"
            "   - \"clause_no\": 条款号或章节位置\n"
            "   - \"category\": 仅限以下之一：\"排他性参数\" | \"倾向性评分\" | \"苛刻商务条款\" | \"前后矛盾\"\n"
            "   - \"severity\": 仅限 \"critical\" | \"high\" | \"medium\" | \"low\"\n"
            "   - \"clause_content\": 原文问题条款内容\n"
            "   - \"analysis\": 风险与控标倾向分析\n"
            "   - \"action_suggestion\": 应对策略或答疑质疑澄清要点\n"
            "3. 必须基于原文真实条款分析，严禁无中生有。无明显风险时返回 {\"risk_clarification\": []}。"
        ),
    },
]


# ---------------------------------------------------------------------------
# 归一化、去重、★/▲ 确定性兜底与非破坏合并
# ---------------------------------------------------------------------------

def _extract_list_from_llm_response(result: Any, primary_key: str) -> list[dict]:
    if isinstance(result, list):
        return [x for x in result if isinstance(x, dict)]
    if not isinstance(result, dict):
        return []
    fallback_keys: dict[str, tuple[str, ...]] = {
        "mandatory_technical": ("mandatory_technical", "items", "params", "technical_params", "mandatory_params"),
        "qualification_redlines": ("qualification_redlines", "items", "redlines", "disqualification_clauses"),
        "scoring_points": ("scoring_points", "items", "scoring_items", "评分细则", "rows"),
        "commercial_contract": ("commercial_contract", "items", "commercial_items", "contract_terms"),
        "submission_format": ("submission_format", "items", "submission_items"),
        "risk_clarification": ("risk_clarification", "items", "risks", "risk_items"),
    }
    for k in fallback_keys.get(primary_key, (primary_key, "items")):
        val = result.get(k)
        if isinstance(val, list):
            return [x for x in val if isinstance(x, dict)]
    return []


def _norm_compare_text(text: str) -> str:
    s = re.sub(r"[★▲☆△※\s|｜,，.。;；:：、()（）\[\]【】\"'“”‘’\-—_]+", "", text or "")
    return s.lower()


def _char_bigrams(s: str) -> set[str]:
    if len(s) < 2:
        return {s} if s else set()
    return {s[i : i + 2] for i in range(len(s) - 1)}


def _extract_key_numbers(text: str) -> list[str]:
    return re.findall(r"\d+(?:\.\d+)?", text or "")


def _is_text_covered(needle_text: str, haystack_text: str) -> bool:
    core_n = _norm_compare_text(needle_text)
    core_h = _norm_compare_text(haystack_text)
    if not core_n or not core_h:
        return False
    if len(core_n) >= 6 and core_n in core_h:
        return True
    if len(core_h) >= 8 and core_h in core_n:
        return True
    # 长句按子串滑窗 + bigram 重叠度判断
    if len(core_n) >= 14:
        mid = len(core_n) // 2
        probes = [core_n[:12], core_n[max(0, mid - 6) : mid + 6], core_n[-12:]]
        if sum(1 for p in probes if p in core_h) >= 2:
            return True
    bg_n = _char_bigrams(core_n)
    bg_h = _char_bigrams(core_h)
    overlap = len(bg_n & bg_h) / max(1, len(bg_n))
    if overlap >= 0.55:
        nums_n = _extract_key_numbers(needle_text)
        if not nums_n:
            return True
        matched_nums = sum(1 for num in nums_n if num in haystack_text)
        if matched_nums / len(nums_n) >= 0.5:
            return True
    return False


def _normalize_mandatory_item(raw: dict) -> dict | None:
    req = _coerce_str(raw.get("requirement") or raw.get("content") or raw.get("description") or raw.get("param"))
    quote = _coerce_str(raw.get("source_quote") or raw.get("quote") or raw.get("original_text"))
    if not req and quote:
        req = quote
    if not req:
        return None
    if not quote:
        quote = req

    raw_level = _coerce_str(raw.get("level")).lower()
    raw_marker = _coerce_str(raw.get("marker"))
    combined = f"{raw_marker} {req} {quote}"

    if (
        raw_level in ("star", "★", "☆", "mandatory", "实质性", "星号")
        or any(m in raw_marker for m in STAR_MARKERS)
        or any(m in combined for m in STAR_MARKERS)
    ):
        level, marker = "star", "★"
    elif (
        raw_level in ("triangle", "▲", "△", "※", "important", "重要", "三角")
        or any(m in raw_marker for m in TRIANGLE_MARKERS)
        or any(m in combined for m in TRIANGLE_MARKERS)
    ):
        level, marker = "triangle", "▲"
    else:
        level, marker = "normal", ""

    clause_no = _coerce_str(raw.get("clause_no") or raw.get("clause_number") or raw.get("location"))
    module = _coerce_str(raw.get("module") or raw.get("system") or raw.get("device") or raw.get("category"))
    scope = _infer_mandatory_scope(
        raw_scope=raw.get("scope"),
        clause_no=clause_no,
        module=module,
        requirement=req,
        heading=_coerce_str(raw.get("heading")),
    )
    return {
        "id": _coerce_str(raw.get("id")),
        "clause_no": clause_no,
        "module": module,
        "requirement": req,
        "level": level,
        "marker": marker,
        "scope": scope,
        "evidence_required": _coerce_str(raw.get("evidence_required") or raw.get("evidence")),
        "source_quote": quote,
        "source": _normalize_source(raw, fallback_quote=quote),
    }


def _normalize_qualification_item(raw: dict) -> dict | None:
    req = _coerce_str(raw.get("requirement") or raw.get("description") or raw.get("content"))
    if not req:
        return None
    cat = _coerce_str(raw.get("category"))
    valid_cats = ("特定资质", "业绩要求", "人员社保", "财务注册金", "废标红线", "联合体与分包")
    if cat not in valid_cats:
        if any(k in (cat + req) for k in ("废标", "无效", "否决", "实质性")):
            cat = "废标红线"
        elif any(k in (cat + req) for k in ("业绩", "合同", "类似项目")):
            cat = "业绩要求"
        elif any(k in (cat + req) for k in ("社保", "项目经理", "人员", "工程师")):
            cat = "人员社保"
        elif any(k in (cat + req) for k in ("注册资金", "财务", "审计", "净资产")):
            cat = "财务注册金"
        elif any(k in (cat + req) for k in ("联合体", "分包", "转包")):
            cat = "联合体与分包"
        else:
            cat = "特定资质"

    consequence = _coerce_str(raw.get("consequence"))
    default_disq = (
        cat == "废标红线"
        or any(k in (req + consequence) for k in ("废标", "无效", "否决", "资格审查不通过", "拒绝"))
    )
    is_disq = _coerce_bool(raw.get("is_disqualification"), default=default_disq)
    if not consequence:
        consequence = "资格审查不通过/废标" if is_disq else "影响评审响应"

    return {
        "id": _coerce_str(raw.get("id")),
        "clause_no": _coerce_str(raw.get("clause_no") or raw.get("clause_number") or raw.get("location")),
        "category": cat,
        "requirement": req,
        "is_disqualification": is_disq,
        "evidence_required": _coerce_str(raw.get("evidence_required") or raw.get("evidence")),
        "consequence": consequence,
        "source": _normalize_source(raw, fallback_quote=req),
    }


def _normalize_scoring_item(raw: dict) -> dict | None:
    item_name = _coerce_str(raw.get("item") or raw.get("name") or raw.get("scoring_item"))
    criteria = _coerce_str(raw.get("full_score_criteria") or raw.get("criteria") or raw.get("description"))
    if not item_name and criteria:
        item_name = criteria[:40]
    if not item_name:
        return None

    raw_cat = _coerce_str(raw.get("category"))
    if "价格" in raw_cat or "报价" in raw_cat:
        cat = "价格"
    elif "商务" in raw_cat or "资信" in raw_cat or "业绩" in raw_cat:
        cat = "商务"
    elif "服务" in raw_cat or "售后" in raw_cat or "运维" in raw_cat:
        cat = "服务"
    elif "技术" in raw_cat or "方案" in raw_cat:
        cat = "技术"
    else:
        cat = raw_cat if raw_cat in ("技术", "商务", "价格", "服务") else "技术"

    score_val = round(_coerce_score(raw.get("score", raw.get("max_score", raw.get("weight", 0)))), 2)
    max_score_val = round(_coerce_score(raw.get("max_score", score_val)), 2) or score_val
    return {
        "id": _coerce_str(raw.get("id")),
        "clause_no": _coerce_str(raw.get("clause_no") or raw.get("clause_number") or raw.get("seq")),
        "category": cat,
        "item": item_name,
        "score": score_val,
        "max_score": max_score_val,
        "full_score_criteria": criteria,
        "score_tiers": _normalize_score_tiers(raw.get("score_tiers"), criteria, max_score_val),
        "price_formula": _infer_price_formula(cat, criteria, raw.get("price_formula")),
        "is_subjective": _infer_is_subjective(cat, criteria, raw.get("is_subjective")),
        "evidence_or_focus": _coerce_str(raw.get("evidence_or_focus") or raw.get("evidence") or raw.get("focus")),
        "suggested_section": _coerce_str(raw.get("suggested_section") or raw.get("response_section")),
        "source": _normalize_source(raw, fallback_quote=criteria or item_name),
    }


def _normalize_commercial_item(raw: dict) -> dict | None:
    topic = _coerce_str(raw.get("topic") or raw.get("category") or raw.get("name"))
    val = _coerce_str(raw.get("value") or raw.get("amount") or raw.get("conclusion"))
    detail = _coerce_str(raw.get("detail") or raw.get("description") or raw.get("requirement"))
    if not val and not detail:
        return None
    if not val:
        val = detail[:60]

    valid_topics = (
        "预算与最高限价",
        "投标保证金",
        "履约保证金",
        "招标代理服务费",
        "投标有效期",
        "工期/交货期",
        "质保期",
        "付款方式",
        "违约责任",
        "验收标准",
        "知识产权与保密",
        "其他商务合同条款",
    )
    if topic not in valid_topics:
        probe = f"{topic} {val} {detail}"
        if any(k in probe for k in ("履约保证金", "履约保函", "履约担保")):
            topic = "履约保证金"
        elif any(k in probe for k in ("招标代理服务费", "代理服务费", "招标代理费", "中标服务费", "代理费")):
            topic = "招标代理服务费"
        elif any(k in probe for k in ("最高限价", "预算", "控制价", "拦标价", "分项限价")):
            topic = "预算与最高限价"
        elif any(k in probe for k in ("保证金", "保函")):
            topic = "投标保证金"
        elif "有效期" in probe:
            topic = "投标有效期"
        elif any(k in probe for k in ("工期", "交货", "服务期", "完工", "交付期", "实施周期")):
            topic = "工期/交货期"
        elif any(k in probe for k in ("质保", "保修", "维保", "运维期", "免费维护")):
            topic = "质保期"
        elif any(k in probe for k in ("付款", "支付", "结算", "预付款", "进度款", "尾款")):
            topic = "付款方式"
        elif any(k in probe for k in ("违约", "罚", "赔偿")):
            topic = "违约责任"
        elif any(k in probe for k in ("知识产权", "著作权", "版权", "专利权", "保密", "涉密")):
            topic = "知识产权与保密"
        elif any(k in probe for k in ("验收", "初验", "终验", "试运行")):
            topic = "验收标准"
        else:
            topic = topic if (topic and len(topic) <= 16) else "其他商务合同条款"

    default_redline = topic in ("预算与最高限价", "投标保证金", "履约保证金", "投标有效期") or any(
        k in detail for k in ("废标", "无效", "否决", "超过最高限价")
    )
    return {
        "id": _coerce_str(raw.get("id")),
        "clause_no": _coerce_str(raw.get("clause_no") or raw.get("clause_number") or raw.get("location")),
        "topic": topic,
        "value": val,
        "detail": detail,
        "is_redline": _coerce_bool(raw.get("is_redline"), default=default_redline),
        "source": _normalize_source(raw, fallback_quote=detail or val),
    }


def _normalize_submission_item(raw: dict) -> dict | None:
    topic = _coerce_str(raw.get("topic") or raw.get("category") or raw.get("name"))
    req = _coerce_str(raw.get("requirement") or raw.get("detail") or raw.get("description"))
    dl = _coerce_str(raw.get("deadline_or_location") or raw.get("deadline") or raw.get("location"))
    if not req and not dl:
        return None
    if not req:
        req = dl

    valid_topics = (
        "正副本与分册装订",
        "正副本份数",
        "签字盖章/骑缝章",
        "密封包装",
        "电子标CA与格式",
        "投标有效期",
        "样品/演示/述标",
        "现场踏勘与答疑",
        "答疑截止",
        "投标截止与开标",
        "其他递交要求",
    )
    if topic not in valid_topics:
        probe = f"{topic} {req} {dl}"
        if any(k in probe for k in ("样品", "样机", "演示", "述标", "答辩", "讲解", "现场测试", "POC")):
            topic = "样品/演示/述标"
        elif "有效期" in probe:
            topic = "投标有效期"
        elif any(k in probe for k in ("正本", "副本", "份数", "装订", "分册", "胶装", "U盘", "光盘")):
            topic = "正副本与分册装订"
        elif any(k in probe for k in ("签字", "盖章", "骑缝章", "公章", "授权", "签章")):
            topic = "签字盖章/骑缝章"
        elif any(k in probe for k in ("密封", "包装", "外封", "信封", "封套")):
            topic = "密封包装"
        elif any(k in probe for k in ("电子", "CA", "加密", "解密", "格式", "上传")):
            topic = "电子标CA与格式"
        elif any(k in probe for k in ("答疑", "澄清", "踏勘", "标前会")):
            topic = "现场踏勘与答疑"
        elif any(k in probe for k in ("开标", "投标截止", "递交时间", "递交地点", "截止时间")):
            topic = "投标截止与开标"
        else:
            topic = topic if (topic and len(topic) <= 16) else "其他递交要求"

    return {
        "id": _coerce_str(raw.get("id")),
        "clause_no": _coerce_str(raw.get("clause_no") or raw.get("clause_number")),
        "topic": topic,
        "requirement": req,
        "deadline_or_location": dl,
        "source": _normalize_source(raw, fallback_quote=req or dl),
    }


def _normalize_risk_item(raw: dict) -> dict | None:
    content = _coerce_str(raw.get("clause_content") or raw.get("content") or raw.get("clause") or raw.get("title"))
    analysis = _coerce_str(raw.get("analysis") or raw.get("reason") or raw.get("description"))
    if not content and not analysis:
        return None
    if not content:
        content = analysis[:80]

    cat = _coerce_str(raw.get("category"))
    valid_cats = ("排他性参数", "倾向性评分", "苛刻商务条款", "前后矛盾")
    if cat not in valid_cats:
        probe = f"{cat} {content} {analysis}"
        if any(k in probe for k in ("排他", "品牌", "型号", "专利", "原厂", "唯一", "exclusionary")):
            cat = "排他性参数"
        elif any(k in probe for k in ("评分", "分值", "权重", "主观", "biased")):
            cat = "倾向性评分"
        elif any(k in probe for k in ("矛盾", "不一致", "冲突", "模糊", "笔误")):
            cat = "前后矛盾"
        else:
            cat = "苛刻商务条款"

    return {
        "id": _coerce_str(raw.get("id")),
        "clause_no": _coerce_str(raw.get("clause_no") or raw.get("clause_number") or raw.get("location")),
        "category": cat,
        "severity": _normalize_severity(raw.get("severity")),
        "clause_content": content,
        "analysis": analysis,
        "action_suggestion": _coerce_str(
            raw.get("action_suggestion") or raw.get("suggestion") or raw.get("negotiation_points")
        ),
        "source": _normalize_source(raw, fallback_quote=content),
    }


_CATEGORY_NORMALIZERS = {
    "mandatory_technical": _normalize_mandatory_item,
    "qualification_redlines": _normalize_qualification_item,
    "scoring_points": _normalize_scoring_item,
    "commercial_contract": _normalize_commercial_item,
    "submission_format": _normalize_submission_item,
    "risk_clarification": _normalize_risk_item,
}


def _item_fingerprint(category: str, item: dict) -> str:
    if category == "mandatory_technical":
        return _norm_compare_text(item.get("requirement", ""))
    if category == "qualification_redlines":
        return _norm_compare_text(f"{item.get('category', '')}{item.get('requirement', '')}")
    if category == "scoring_points":
        return _norm_compare_text(f"{item.get('category', '')}{item.get('item', '')}")
    if category == "commercial_contract":
        return _norm_compare_text(f"{item.get('topic', '')}{item.get('value', '')}")
    if category == "submission_format":
        return _norm_compare_text(f"{item.get('topic', '')}{item.get('requirement', '')}")
    if category == "risk_clarification":
        return _norm_compare_text(f"{item.get('category', '')}{item.get('clause_content', '')}")
    return _norm_compare_text(str(item))


def _deduplicate_category(category: str, items: list[dict]) -> list[dict]:
    deduped: list[dict] = []
    seen_fps: list[str] = []
    for item in items:
        fp = _item_fingerprint(category, item)
        if not fp:
            continue
        matched_idx: int | None = None
        for idx, existing_fp in enumerate(seen_fps):
            if fp == existing_fp:
                matched_idx = idx
                break
            # 高度相似时去重（例如同一评分项或同一参数被重复抽出）
            if len(fp) >= 10 and len(existing_fp) >= 10 and (fp in existing_fp or existing_fp in fp):
                matched_idx = idx
                break
        if matched_idx is None:
            deduped.append(dict(item))
            seen_fps.append(fp)
        else:
            # 补全已有条目中的空字段，并保留更高严重级别/星标级别
            target = deduped[matched_idx]
            for k, v in item.items():
                if k == "id":
                    continue
                if target.get(k) in (None, "", 0, 0.0) and v not in (None, "", 0, 0.0):
                    target[k] = v
            if category == "mandatory_technical":
                rank = {"star": 2, "triangle": 1, "normal": 0}
                if rank.get(item.get("level", "normal"), 0) > rank.get(target.get("level", "normal"), 0):
                    target["level"] = item["level"]
                    target["marker"] = item["marker"]
    return deduped


def _reindex_category(category: str, items: list[dict]) -> list[dict]:
    prefix = CATEGORY_ID_PREFIX[category]
    out: list[dict] = []
    for idx, item in enumerate(items, 1):
        copy = dict(item)
        copy["id"] = f"{prefix}-{idx:03d}"
        out.append(copy)
    return out


def compute_key_points_summary(kp: dict, declared_total_score: float | None = None) -> dict:
    """严格由代码精确统计 summary，不依赖 LLM 口算。"""
    mt = kp.get("mandatory_technical") if isinstance(kp.get("mandatory_technical"), list) else []
    qr = kp.get("qualification_redlines") if isinstance(kp.get("qualification_redlines"), list) else []
    sp = kp.get("scoring_points") if isinstance(kp.get("scoring_points"), list) else []
    cc = kp.get("commercial_contract") if isinstance(kp.get("commercial_contract"), list) else []
    sf = kp.get("submission_format") if isinstance(kp.get("submission_format"), list) else []
    rc = kp.get("risk_clarification") if isinstance(kp.get("risk_clarification"), list) else []

    star_cnt = sum(1 for x in mt if isinstance(x, dict) and x.get("level") == "star")
    tri_cnt = sum(1 for x in mt if isinstance(x, dict) and x.get("level") == "triangle")
    disq_cnt = sum(1 for x in qr if isinstance(x, dict) and bool(x.get("is_disqualification")))
    scoring_cnt = len(sp)
    total_score = round(sum(_coerce_score(x.get("score", 0)) for x in sp if isinstance(x, dict)), 2)
    high_risk_cnt = sum(
        1 for x in rc if isinstance(x, dict) and x.get("severity") in ("critical", "high")
    )
    total_points = len(mt) + len(qr) + len(sp) + len(cc) + len(sf) + len(rc)

    if declared_total_score is None:
        old_sum = kp.get("summary")
        if isinstance(old_sum, dict) and isinstance(old_sum.get("score_sum_check"), dict):
            declared_total_score = old_sum["score_sum_check"].get("declared")

    declared_val = round(float(declared_total_score), 2) if declared_total_score is not None else None
    gap_val = round(declared_val - total_score, 2) if declared_val is not None else None

    return {
        "total_points": total_points,
        "star_mandatory_count": star_cnt,
        "triangle_important_count": tri_cnt,
        "disqualification_count": disq_cnt,
        "scoring_items_count": scoring_cnt,
        "total_score": total_score,
        "high_risk_count": high_risk_cnt,
        "score_sum_check": {
            "declared": declared_val,
            "extracted": total_score,
            "gap": gap_val,
        },
    }


def verify_items_sources(items: list[dict], document_text: str) -> list[dict]:
    """统一多文件原文引用核验器：支持 key_points 各分类条目、评分矩阵行及风险预警条目。

    基于 build_multi_doc_line_index 精确回填 doc_id / file_name / page / line_range / line_start / line_end / heading / quote / verified，
    彻底消除跨 PDF/DOCX 串页污染。
    """
    if not isinstance(items, list) or not items or not document_text:
        return items

    from collections import Counter, defaultdict

    from core.doc_engine.parsers.pdf_parser import DOC_ANCHOR_RE, PAGE_ANCHOR_RE
    from core.doc_engine.tender_locator import build_multi_doc_line_index

    lines = document_text.splitlines()
    n = len(lines)
    if n == 0:
        return items

    multi_line_index = build_multi_doc_line_index(document_text, default_file_name="")

    # 预计算每行的最近章节标题、归一化文本、TOC 行标记与双字词组倒排索引（跨文件重置标题与 TOC 状态）
    line_headings: list[str] = [""] * n
    line_norms: list[str] = [""] * n
    is_skip_line: list[bool] = [False] * n
    bigram_index: dict[str, list[int]] = defaultdict(list)

    cur_c = ""
    cur_s = ""
    in_toc_section = False
    for idx, ln in enumerate(lines):
        st = ln.strip()
        if DOC_ANCHOR_RE.match(st):
            cur_c = ""
            cur_s = ""
            in_toc_section = False
            is_skip_line[idx] = True
            line_headings[idx] = ""
            continue
        if not st or PAGE_ANCHOR_RE.match(st):
            is_skip_line[idx] = True
            line_headings[idx] = f"{cur_c} / {cur_s}" if (cur_c and cur_s) else (cur_s or cur_c)
            continue

        # 识别目录区与目录点线行
        if re.match(r"^(?:#{1,3}\s*)?目\s*录\s*$", st):
            in_toc_section = True
            is_skip_line[idx] = True
            continue
        if _TOC_DOT_LINE_RE.search(st):
            is_skip_line[idx] = True
            continue
        if in_toc_section:
            is_h_check, is_m_check = _is_heading_line(ln)
            if is_m_check and not _TOC_DOT_LINE_RE.search(st):
                in_toc_section = False
            elif len(st) <= 45 and re.search(r"\s+\d{1,3}\s*$", st):
                is_skip_line[idx] = True
                continue

        is_h, is_m = _is_heading_line(ln)
        if is_h:
            ch = st.lstrip("#").strip()
            if is_m:
                cur_c = ch
                cur_s = ""
            else:
                cur_s = ch
        line_headings[idx] = f"{cur_c} / {cur_s}" if (cur_c and cur_s) else (cur_s or cur_c)
        norm_ln = _norm_compare_text(ln)
        line_norms[idx] = norm_ln
        if len(norm_ln) >= 4:
            for bg in _char_bigrams(norm_ln):
                bigram_index[bg].append(idx)

    # 过滤极高频停用双字（出现在 >35% 行），保证倒排检索高效
    max_df = max(50, int(n * 0.35))

    def _top_candidate_lines(norm_probe: str, limit: int = 32) -> list[int]:
        bgs = _char_bigrams(norm_probe)
        if not bgs:
            return []
        rare_bgs = [bg for bg in bgs if bg in bigram_index and len(bigram_index[bg]) <= max_df]
        use_bgs = rare_bgs if rare_bgs else [bg for bg in bgs if bg in bigram_index]
        if not use_bgs:
            return []
        counts: Counter[int] = Counter()
        for bg in use_bgs:
            for line_idx in bigram_index[bg]:
                counts[line_idx] += 1
        return [idx for idx, _cnt in counts.most_common(limit)]

    def _collect_probes(item: dict) -> tuple[list[tuple[str, str]], list[tuple[str, str]]]:
        """返回 (strong_probes, weak_probes)，每项为 (raw_text, norm_text)，按归一化长度降序。"""
        src = item.get("source") if isinstance(item.get("source"), dict) else {}
        strong: list[tuple[str, str]] = []
        weak: list[tuple[str, str]] = []
        seen_norm: set[str] = set()

        for val in (
            src.get("quote"),
            item.get("source_quote"),
            item.get("requirement"),
            item.get("clause_content"),
            item.get("content"),
            item.get("full_score_criteria"),
            item.get("criteria"),
            item.get("detail"),
        ):
            s = _coerce_str(val)
            ns = _norm_compare_text(s)
            if not ns or ns in seen_norm:
                continue
            seen_norm.add(ns)
            if len(ns) >= 8:
                strong.append((s, ns))
            elif len(ns) >= 4:
                weak.append((s, ns))

        for val in (item.get("item"), item.get("title"), item.get("value")):
            s = _coerce_str(val)
            ns = _norm_compare_text(s)
            if not ns or ns in seen_norm or len(ns) < 3:
                continue
            seen_norm.add(ns)
            weak.append((s, ns))

        strong.sort(key=lambda pair: -len(pair[1]))
        weak.sort(key=lambda pair: -len(pair[1]))
        return strong, weak

    def _locate_with_probes(
        probes: list[tuple[str, str]],
        hint_line_1based: int | None,
        *,
        allow_window: bool = True,
    ) -> tuple[int, int, str, str] | None:
        if not probes:
            return None

        # 1) 若已有有效行号提示且非跳过行，先验证提示行及邻近 ±1 行
        if hint_line_1based is not None and 1 <= hint_line_1based <= n:
            idx0 = hint_line_1based - 1
            if not is_skip_line[idx0] and line_norms[idx0]:
                win_s = max(0, idx0 - 1)
                win_e = min(n, idx0 + 2)
                win_text = "\n".join(lines[k] for k in range(win_s, win_e) if not is_skip_line[k])
                for p_raw, p_norm in probes:
                    if p_norm in line_norms[idx0] or _is_text_covered(p_raw, lines[idx0]):
                        return hint_line_1based, hint_line_1based, lines[idx0].strip(), "exact"
                    if allow_window and _is_text_covered(p_raw, win_text):
                        return hint_line_1based, hint_line_1based, lines[idx0].strip(), "window"

        # 2) 使用双字词组倒排索引预筛 Top 候选行做精确匹配与跨行窗口匹配
        for p_raw, p_norm in probes:
            cand_lines = _top_candidate_lines(p_norm, limit=32)
            # 先找精确子串命中
            for idx in cand_lines:
                ln_norm = line_norms[idx]
                if not ln_norm:
                    continue
                if p_norm in ln_norm or (len(ln_norm) >= 8 and ln_norm in p_norm):
                    return idx + 1, idx + 1, lines[idx].strip(), "exact"

            # 再在 Top 候选行上做单行/双行滑窗核验（O(1) 常数窗口）
            if allow_window:
                for idx in cand_lines[:20]:
                    if _is_text_covered(p_raw, lines[idx]):
                        return idx + 1, idx + 1, lines[idx].strip(), "window"
                    if idx + 1 < n and not is_skip_line[idx + 1] and line_norms[idx + 1]:
                        pair = lines[idx] + "\n" + lines[idx + 1]
                        if _is_text_covered(p_raw, pair):
                            return idx + 1, idx + 2, pair.strip(), "window"

        return None

    def _apply_line_meta(src_dict: dict[str, Any], line_1b: int | None) -> None:
        if line_1b is not None and line_1b in multi_line_index:
            meta = multi_line_index[line_1b]
            src_dict["doc_id"] = meta.get("doc_id") or ""
            src_dict["file_name"] = meta.get("file_name") or ""
            p_val = meta.get("page")
            src_dict["page"] = p_val if (isinstance(p_val, int) and p_val > 0) else None
        else:
            src_dict.setdefault("doc_id", "")
            src_dict.setdefault("file_name", "")

    for item in items:
        if not isinstance(item, dict):
            continue
        src = dict(item.get("source")) if isinstance(item.get("source"), dict) else _normalize_source(item)
        strong_probes, weak_probes = _collect_probes(item)

        loc = _locate_with_probes(strong_probes, src.get("line_start"), allow_window=True)
        if loc is not None:
            l_start, l_end, matched_quote, quality = loc
            src["quote"] = src.get("quote") or matched_quote[:240]
            src["line_start"] = l_start
            src["line_end"] = l_end
            src["line_range"] = [l_start, l_end]
            _apply_line_meta(src, l_start)
            src["heading"] = (
                line_headings[l_start - 1]
                or src.get("heading")
                or _coerce_str(item.get("clause_no") or item.get("location"))
            )
            src["verified"] = True
            src["match_quality"] = quality
        else:
            weak_loc = _locate_with_probes(weak_probes, src.get("line_start"), allow_window=False)
            if weak_loc is not None:
                l_start, l_end, _mq, _q = weak_loc
                src["line_start"] = l_start
                src["line_end"] = l_end
                src["line_range"] = [l_start, l_end]
                _apply_line_meta(src, l_start)
                src["heading"] = (
                    line_headings[l_start - 1]
                    or src.get("heading")
                    or _coerce_str(item.get("clause_no") or item.get("location"))
                )
                src["verified"] = False
                src["match_quality"] = "weak"
            else:
                src["verified"] = False
                src["match_quality"] = "none"
                if src.get("line_start") is not None:
                    _apply_line_meta(src, src["line_start"])
                    if src.get("line_end") is not None:
                        src["line_range"] = [src["line_start"], src["line_end"]]
                else:
                    src.setdefault("doc_id", "")
                    src.setdefault("file_name", "")
                    src.setdefault("line_range", None)
        item["source"] = src

    return items


def verify_quotes(key_points: dict, document_text: str) -> dict:
    """回原文核验 6 大类所有条目的 quote，并回填精确 doc_id / file_name / page / line_range / heading / verified。"""
    if not isinstance(key_points, dict) or not document_text:
        return key_points

    all_items: list[dict] = []
    for cat in KEY_POINT_CATEGORIES:
        cat_items = key_points.get(cat)
        if isinstance(cat_items, list):
            for item in cat_items:
                if isinstance(item, dict):
                    all_items.append(item)

    if all_items:
        verify_items_sources(all_items, document_text)

    return key_points


def normalize_key_points(raw: dict | None) -> dict:
    """将任意原始 key_points 字典严格归一化为前后端共享契约结构。"""
    src = raw if isinstance(raw, dict) else {}
    normalized: dict[str, Any] = {}
    for cat in KEY_POINT_CATEGORIES:
        raw_list = src.get(cat)
        if not isinstance(raw_list, list):
            raw_list = []
        norm_fn = _CATEGORY_NORMALIZERS[cat]
        cleaned: list[dict] = []
        for entry in raw_list:
            if isinstance(entry, dict):
                item = norm_fn(entry)
                if item:
                    cleaned.append(item)
        deduped = _deduplicate_category(cat, cleaned)
        if cat == "mandatory_technical":
            level_order = {"star": 0, "triangle": 1, "normal": 2}
            deduped.sort(key=lambda x: level_order.get(x.get("level", "normal"), 2))
        normalized[cat] = _reindex_category(cat, deduped)
    normalized["summary"] = compute_key_points_summary(normalized)
    return normalized


def reconcile_starred_mandatory(
    mandatory_items: list[dict],
    scanned_starred: list[dict],
) -> tuple[list[dict], int]:
    """用全文确定性扫描到的 ★/▲ 条款行兜底核对，确保 100% 不漏项。返回 (合并后列表, 新增兜底条数)。"""
    items = [dict(x) for x in mandatory_items]
    supplemented = 0

    for det in scanned_starred:
        det_req = det.get("requirement", "")
        det_quote = det.get("source_quote", "")
        probe = det_req or det_quote
        if not probe:
            continue

        matched_item: dict | None = None
        for existing in items:
            haystack = " ".join([
                existing.get("module", ""),
                existing.get("requirement", ""),
                existing.get("source_quote", ""),
            ])
            if _is_text_covered(probe, haystack) or (det_quote and _is_text_covered(det_quote, haystack)):
                matched_item = existing
                break

        if matched_item is not None:
            # 已覆盖：补齐可能缺失的星标等级/条款号/佐证
            rank = {"star": 2, "triangle": 1, "normal": 0}
            if rank.get(det["level"], 0) > rank.get(matched_item.get("level", "normal"), 0):
                matched_item["level"] = det["level"]
                matched_item["marker"] = det["marker"]
            if not matched_item.get("clause_no") and det.get("clause_no"):
                matched_item["clause_no"] = det["clause_no"]
            if not matched_item.get("module") and det.get("module"):
                matched_item["module"] = det["module"]
            if not matched_item.get("evidence_required") and det.get("evidence_required"):
                matched_item["evidence_required"] = det["evidence_required"]
            if not matched_item.get("source_quote") and det.get("source_quote"):
                matched_item["source_quote"] = det["source_quote"]
            if not matched_item.get("scope") and det.get("scope"):
                matched_item["scope"] = det["scope"]
            if isinstance(det.get("source"), dict):
                cur_src = dict(matched_item.get("source") or {})
                det_src = det["source"]
                if not cur_src.get("doc_id") and det_src.get("doc_id"):
                    cur_src["doc_id"] = det_src["doc_id"]
                if not cur_src.get("file_name") and det_src.get("file_name"):
                    cur_src["file_name"] = det_src["file_name"]
                if cur_src.get("page") is None and det_src.get("page") is not None:
                    cur_src["page"] = det_src["page"]
                if cur_src.get("line_start") is None and det_src.get("line_start") is not None:
                    cur_src["line_start"] = det_src["line_start"]
                    cur_src["line_end"] = det_src.get("line_end", det_src["line_start"])
                    cur_src["line_range"] = [cur_src["line_start"], cur_src["line_end"]]
                if not cur_src.get("heading") and det_src.get("heading"):
                    cur_src["heading"] = det_src["heading"]
                if not cur_src.get("quote") and det_src.get("quote"):
                    cur_src["quote"] = det_src["quote"]
                cur_src["verified"] = True
                matched_item["source"] = cur_src
        else:
            det_line_1b = (int(det["line_no"]) + 1) if det.get("line_no") is not None else None
            det_source = (
                dict(det["source"])
                if isinstance(det.get("source"), dict)
                else {
                    "quote": det_quote or det_req,
                    "line_start": det_line_1b,
                    "line_end": det_line_1b,
                    "page": None,
                    "heading": det.get("heading") or det.get("clause_no", ""),
                    "verified": True if det_line_1b is not None else None,
                }
            )
            items.append({
                "id": "",
                "clause_no": det.get("clause_no", ""),
                "module": det.get("module", ""),
                "requirement": det_req,
                "level": det["level"],
                "marker": det["marker"],
                "scope": det.get("scope") or _infer_mandatory_scope(
                    clause_no=det.get("clause_no", ""),
                    module=det.get("module", ""),
                    requirement=det_req,
                    heading=det.get("heading", ""),
                ),
                "evidence_required": det.get("evidence_required", ""),
                "source_quote": det_quote or det_req,
                "source": det_source,
            })
            supplemented += 1

    deduped = _deduplicate_category("mandatory_technical", items)
    level_order = {"star": 0, "triangle": 1, "normal": 2}
    deduped.sort(key=lambda x: level_order.get(x.get("level", "normal"), 2))
    return _reindex_category("mandatory_technical", deduped), supplemented


def merge_key_points(old_kp: dict | None, new_kp: dict | None) -> dict:
    """按 6 大类非破坏合并：本轮某类为空则保留旧值，非空则去重合并并重算 summary。"""
    old_norm = normalize_key_points(old_kp) if isinstance(old_kp, dict) and old_kp else None
    new_norm = normalize_key_points(new_kp) if isinstance(new_kp, dict) and new_kp else None

    if old_norm is None and new_norm is None:
        return normalize_key_points({})
    if old_norm is None:
        return new_norm  # type: ignore[return-value]
    if new_norm is None:
        return old_norm

    merged: dict[str, Any] = {}
    for cat in KEY_POINT_CATEGORIES:
        old_list = old_norm.get(cat, [])
        new_list = new_norm.get(cat, [])
        if not new_list:
            merged[cat] = _reindex_category(cat, old_list)
        elif not old_list:
            merged[cat] = _reindex_category(cat, new_list)
        else:
            # 淘汰旧轮明确核验失败(verified=False)且本轮未命中的幻觉条目，保留已核验或历史未核验旧条目
            new_fps = [_item_fingerprint(cat, x) for x in new_list]
            filtered_old: list[dict] = []
            for old_item in old_list:
                src = old_item.get("source") if isinstance(old_item.get("source"), dict) else {}
                if src.get("verified") is False:
                    old_fp = _item_fingerprint(cat, old_item)
                    matched_in_new = any(
                        old_fp == nfp
                        or (len(old_fp) >= 10 and len(nfp) >= 10 and (old_fp in nfp or nfp in old_fp))
                        for nfp in new_fps
                        if nfp
                    )
                    if not matched_in_new:
                        continue
                filtered_old.append(old_item)
            # 以新结果为主体，保留旧结果中新轮未提取到的独立条目并补全空字段
            combined = _deduplicate_category(cat, list(new_list) + filtered_old)
            if cat == "mandatory_technical":
                level_order = {"star": 0, "triangle": 1, "normal": 2}
                combined.sort(key=lambda x: level_order.get(x.get("level", "normal"), 2))
            merged[cat] = _reindex_category(cat, combined)

    # 继承 declared_total_score 以保留 score_sum_check
    declared_score = None
    for cand_kp in (new_kp, old_kp):
        if isinstance(cand_kp, dict) and isinstance(cand_kp.get("summary"), dict):
            ssc = cand_kp["summary"].get("score_sum_check")
            if isinstance(ssc, dict) and ssc.get("declared") is not None:
                declared_score = ssc["declared"]
                break
    merged["summary"] = compute_key_points_summary(merged, declared_total_score=declared_score)
    return merged


def build_risk_flags_from_key_points(key_points: dict | None) -> dict:
    """当 analysis.risk_flags 为空但 key_points.risk_clarification 非空时，自动构造结构化 risk_flags。"""
    if not isinstance(key_points, dict):
        return {}
    rc_list = key_points.get("risk_clarification")
    if not isinstance(rc_list, list) or not rc_list:
        return {}

    cat_map = {
        "排他性参数": "exclusionary",
        "倾向性评分": "biased_scoring",
        "苛刻商务条款": "unreasonable",
        "前后矛盾": "compliance",
    }
    by_severity = {"critical": 0, "high": 0, "medium": 0, "low": 0}
    risks: list[dict] = []
    recommendations: list[str] = []

    for idx, rc in enumerate(rc_list, 1):
        if not isinstance(rc, dict):
            continue
        sev = _normalize_severity(rc.get("severity"))
        by_severity[sev] = by_severity.get(sev, 0) + 1
        cn_cat = _coerce_str(rc.get("category")) or "风险项"
        content = _coerce_str(rc.get("clause_content"))
        suggestion = _coerce_str(rc.get("action_suggestion"))
        risk_entry: dict[str, Any] = {
            "category": cat_map.get(cn_cat, cn_cat),
            "title": f"{cn_cat}（{rc.get('clause_no') or f'第{idx}项'}）",
            "content": content,
            "location": _coerce_str(rc.get("clause_no")),
            "severity": sev,
            "analysis": _coerce_str(rc.get("analysis")),
            "legal_basis": "",
            "suggestion": suggestion,
            "negotiation_points": suggestion,
        }
        if isinstance(rc.get("source"), dict):
            risk_entry["source"] = dict(rc["source"])
        risks.append(risk_entry)
        if suggestion and suggestion not in recommendations:
            recommendations.append(suggestion)

    if not risks:
        return {}

    if by_severity["critical"] > 0:
        overall = "critical"
    elif by_severity["high"] > 0:
        overall = "high"
    elif by_severity["medium"] > 0:
        overall = "medium"
    else:
        overall = "low"

    return {
        "total_risks": len(risks),
        "by_severity": by_severity,
        "risks": risks,
        "overall_risk_level": overall,
        "has_critical_risks": (by_severity["critical"] + by_severity["high"]) > 0,
        "actionable_recommendations": recommendations[:8],
        "source": "key_points",
    }


# ---------------------------------------------------------------------------
# KeyPointsExtractSkill
# ---------------------------------------------------------------------------

class KeyPointsExtractSkill(Skill):
    name = "key_points_extract"
    description = "全量招标重点提炼(6大类具体条目级要点，带★/▲确定性扫描兜底)"
    category = "interpret"
    version = "1.0.0"
    triggers = ["重点提炼", "重点解读", "关键点提取", "招标重点"]

    async def execute(self, ctx: SkillContext) -> SkillResult:
        document_text = ctx.parameters.get("document_text") or ctx.parameters.get("tender_text") or ""
        if not document_text.strip():
            return SkillResult(success=False, error="招标文件内容为空")

        max_concurrent = int(ctx.parameters.get("max_concurrent", 3))
        semaphore = asyncio.Semaphore(max(1, max_concurrent))
        progress_cb = ctx.parameters.get("progress_callback") or ctx.progress_callback
        cancel_event = ctx.parameters.get("cancel_event")

        # 一次性预扫描全书块、★/▲ 标记行与红线行（覆盖 5万~20万字长标书，不做头部盲截）
        blocks = parse_document_blocks(document_text)
        starred_hits = scan_starred_lines(document_text, context_lines=3)
        redline_hits = scan_redline_lines(document_text, context_lines=3)

        done_count = 0
        total = len(TOPIC_SPECS)
        warnings: list[str] = []
        raw_results: dict[str, list[dict]] = {cat: [] for cat in KEY_POINT_CATEGORIES}

        async def _report_progress(topic_key: str) -> None:
            nonlocal done_count
            done_count += 1
            if cancel_event is not None and cancel_event.is_set():
                raise asyncio.CancelledError("任务已取消")
            if progress_cb:
                await progress_cb(self.name, "progress", {
                    "done": done_count,
                    "total": total,
                    "topic": topic_key,
                })

        from core.llm_gateway.gateway import is_fatal_llm_error

        fatal_error: str | None = None

        async def _extract_topic(spec: dict[str, Any]) -> tuple[str, list[dict], str | None]:
            nonlocal fatal_error
            topic_key = spec["key"]
            if cancel_event is not None and cancel_event.is_set():
                raise asyncio.CancelledError("任务已取消")
            if fatal_error is not None:
                return topic_key, [], fatal_error

            async with semaphore:
                if cancel_event is not None and cancel_event.is_set():
                    raise asyncio.CancelledError("任务已取消")
                if fatal_error is not None:
                    return topic_key, [], fatal_error

                context_text = build_topic_context(
                    text=document_text,
                    keywords=spec["keywords"],
                    heading_keywords=spec["heading_keywords"],
                    budget=spec["budget"],
                    include_starred=spec["include_starred"],
                    include_redlines=spec["include_redlines"],
                    include_head_chars=spec["include_head_chars"],
                    table_boost=spec["table_boost"],
                    blocks=blocks,
                    starred_hits=starred_hits,
                    redline_hits=redline_hits,
                )

                extra_note = ""
                if topic_key == "mandatory_technical" and starred_hits:
                    extra_note = (
                        f"\n【系统提示】全文确定性扫描共发现 {len(starred_hits)} 条带 ★/▲/☆/△/※ 标记行，"
                        "已全部包含在下方片段中，请逐条完整提取，绝不遗漏。\n"
                    )

                messages = [
                    {"role": "system", "content": spec["system_prompt"]},
                    {
                        "role": "user",
                        "content": (
                            f"请提取「{spec['title']}」的全部具体要点，返回严格 JSON。\n"
                            f"{extra_note}\n招标文件相关片段：\n{context_text}"
                        ),
                    },
                ]

                last_error: Exception | None = None
                for attempt in range(3):
                    if cancel_event is not None and cancel_event.is_set():
                        raise asyncio.CancelledError("任务已取消")
                    if fatal_error is not None:
                        return topic_key, [], fatal_error
                    try:
                        res = await ctx.llm.collect_json(messages=messages, temperature=0.0)
                        extracted = _extract_list_from_llm_response(res, topic_key)
                        await _report_progress(topic_key)
                        return topic_key, extracted, None
                    except asyncio.CancelledError:
                        raise
                    except Exception as e:
                        last_error = e
                        if is_fatal_llm_error(e):
                            if fatal_error is None:
                                fatal_error = str(e)
                            break
                        if attempt < 2:
                            await asyncio.sleep(1.0 * (attempt + 1))

                await _report_progress(topic_key)
                warn_msg = (
                    fatal_error
                    if fatal_error is not None
                    else f"重点提炼[{spec['title']}]失败（已重试2次）: {last_error}"
                )
                logger.warning(warn_msg)
                return topic_key, [], warn_msg

        tasks = [_extract_topic(spec) for spec in TOPIC_SPECS]
        completed = await asyncio.gather(*tasks, return_exceptions=True)

        for item in completed:
            if isinstance(item, asyncio.CancelledError):
                raise item
            if isinstance(item, Exception):
                warnings.append(f"重点提炼子任务异常: {item}")
                continue
            topic_key, extracted_list, warn_msg = item
            raw_results[topic_key] = extracted_list
            if warn_msg:
                warnings.append(warn_msg)

        normalized = normalize_key_points(raw_results)

        # 确定性兜底：任何被 LLM 遗漏的 ★/▲/☆/△/※ 参数行自动补入 mandatory_technical
        if starred_hits:
            reconciled, added_cnt = reconcile_starred_mandatory(
                normalized["mandatory_technical"], starred_hits
            )
            normalized["mandatory_technical"] = reconciled
            if added_cnt > 0:
                logger.info(
                    f"[KeyPointsExtractSkill] 确定性扫描自动兜底补充 {added_cnt} 条 ★/▲ 参数"
                )

        # 回原文核验 6 大类条目的 quote 并补充精确行号/页码/标题定位（放入线程避免长文档阻塞事件循环）
        normalized = await asyncio.to_thread(verify_quotes, normalized, document_text)
        declared_score = detect_declared_total_score(document_text)
        normalized["summary"] = compute_key_points_summary(
            normalized, declared_total_score=declared_score
        )

        total_points = int((normalized.get("summary") or {}).get("total_points", 0) or 0)
        if len(warnings) >= len(TOPIC_SPECS) and total_points == 0:
            return SkillResult(
                success=False,
                error=warnings[0],
                data=normalized,
                warnings=warnings,
            )

        return SkillResult(
            success=True,
            data=normalized,
            warnings=warnings,
        )
