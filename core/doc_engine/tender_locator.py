from __future__ import annotations

from pathlib import Path
import re
from typing import Any

from core.doc_engine.parsers.pdf_parser import (
    DOC_ANCHOR_RE,
    PAGE_ANCHOR_RE,
    strip_page_anchors,
)
from core.doc_engine.section_detector import SectionDetector

# ============================================================================
# 中文 / 阿拉伯数字解析工具
# ============================================================================

_CN_DIGIT_MAP = {
    "零": 0,
    "〇": 0,
    "一": 1,
    "二": 2,
    "两": 2,
    "三": 3,
    "四": 4,
    "五": 5,
    "六": 6,
    "七": 7,
    "八": 8,
    "九": 9,
}
_CN_UNIT_MAP = {"十": 10, "百": 100, "千": 1000}
_CN_SIMPLE_DIGITS = "零〇一二三四五六七八九"
_NUM_TOKEN_PAT = r"(?:\d{1,4}|[一二两三四五六七八九十百千零〇]{1,7})"


def _parse_cn_or_int(token: str) -> int | None:
    """将阿拉伯数字或中文数字（如 '30'、'十二'、'四十五'、'一百零八'）转为正整数。"""
    s = (token or "").strip()
    if not s:
        return None
    if s.isdigit():
        val = int(s)
        return val if val > 0 else None

    total = 0
    current = 0
    seen = False
    for ch in s:
        if ch in _CN_DIGIT_MAP:
            current = _CN_DIGIT_MAP[ch]
            seen = True
        elif ch in _CN_UNIT_MAP:
            unit = _CN_UNIT_MAP[ch]
            if current == 0:
                current = 1
            total += current * unit
            current = 0
            seen = True
        else:
            return None
    total += current
    return total if (seen and total > 0) else None


def _int_to_cn_simple(n: int) -> str:
    """将常用正整数（1~99）转为中文数字，用于匹配 '附件2' <-> '附件二'、'第3章' <-> '第三章'。"""
    if n <= 0 or n >= 100:
        return str(n)
    digits = "零一二三四五六七八九"
    if n < 10:
        return digits[n]
    tens, ones = divmod(n, 10)
    if tens == 1:
        return "十" + (digits[ones] if ones else "")
    return digits[tens] + "十" + (digits[ones] if ones else "")


def _normalize_match_key(text: str) -> str:
    return re.sub(r"[\s_\-—()（）《》「」『』\[\]【】\.。:：、]+", "", (text or "")).lower()


# ============================================================================
# 多文件语料封装、解析、行索引与标注渲染
# ============================================================================


def _sanitize_anchor_part(value: str) -> str:
    return re.sub(r"[\|\[\]\r\n]+", "_", str(value or "")).strip()


def format_multi_doc_tender_text(docs: list[dict[str, Any]]) -> str:
    """将多份招标文件封装为带 `[[DOC:{doc_id}|{safe_name}]]` 边界头的统一语料文本。"""
    if not docs:
        return ""
    blocks: list[str] = []
    for idx, doc in enumerate(docs, start=1):
        if not isinstance(doc, dict):
            continue
        raw_content = doc.get("text")
        if raw_content is None:
            raw_content = doc.get("parsed_content")
        if raw_content is None:
            raw_content = doc.get("content")
        content = str(raw_content or "").strip()
        if not content:
            continue

        raw_id = doc.get("doc_id")
        if raw_id is None:
            raw_id = doc.get("id")
        safe_id = _sanitize_anchor_part(str(raw_id or ""))

        raw_name = doc.get("file_name") or doc.get("original_name") or doc.get("name") or f"招标文件{idx}"
        safe_name = _sanitize_anchor_part(str(raw_name)) or f"招标文件{idx}"

        first_line = content.splitlines()[0].strip() if content else ""
        if DOC_ANCHOR_RE.match(first_line):
            blocks.append(content)
        else:
            blocks.append(f"[[DOC:{safe_id}|{safe_name}]]\n{content}")
    return "\n\n".join(blocks)


def parse_multi_doc_corpus(text: str, default_file_name: str = "招标文件") -> list[dict[str, Any]]:
    """解析带或不带 `[[DOC:...]]` 的语料文本，按文档拆分并独立维护页码（绝不跨文件串页）。"""
    if not text or not text.strip():
        return []

    raw_docs: list[dict[str, Any]] = []
    current_doc: dict[str, Any] | None = None

    for line in text.splitlines():
        stripped = line.strip()
        doc_m = DOC_ANCHOR_RE.match(stripped)
        if doc_m:
            doc_id = doc_m.group(1).strip()
            file_name = doc_m.group(2).strip() or default_file_name
            current_doc = {
                "doc_id": doc_id,
                "file_name": file_name,
                "lines": [],
            }
            raw_docs.append(current_doc)
            continue

        if current_doc is None:
            if not stripped:
                continue
            current_doc = {
                "doc_id": "",
                "file_name": default_file_name,
                "lines": [],
            }
            raw_docs.append(current_doc)
        current_doc["lines"].append(line)

    result: list[dict[str, Any]] = []
    for entry in raw_docs:
        doc_lines: list[str] = entry["lines"]
        # 去掉文档首尾多余空行
        while doc_lines and not doc_lines[0].strip():
            doc_lines.pop(0)
        while doc_lines and not doc_lines[-1].strip():
            doc_lines.pop()

        raw_text = "\n".join(doc_lines)
        clean_text = strip_page_anchors(raw_text).strip()

        pages_lines: dict[int, list[str]] = {}
        current_page: int | None = None
        for ln in doc_lines:
            pm = PAGE_ANCHOR_RE.match(ln.strip())
            if pm:
                current_page = int(pm.group(1))
                pages_lines.setdefault(current_page, [])
            elif current_page is not None:
                pages_lines[current_page].append(ln)

        pages: dict[int, str] = {}
        for pno, p_lines in sorted(pages_lines.items()):
            pages[pno] = "\n".join(p_lines).strip()

        page_count = max(pages.keys()) if pages else 0
        result.append({
            "doc_id": entry["doc_id"],
            "file_name": entry["file_name"],
            "raw_text": raw_text,
            "clean_text": clean_text,
            "page_count": page_count,
            "pages": pages,
        })

    return result


def build_multi_doc_line_index(text: str, default_file_name: str = "招标文件") -> dict[int, dict[str, Any]]:
    """返回原始 `text.splitlines()` 的 1-based 行号 -> `{doc_id, file_name, page}` 映射。"""
    if not text:
        return {}

    index: dict[int, dict[str, Any]] = {}
    current_doc_id = ""
    current_file_name = default_file_name
    current_page: int | None = None

    for line_no, line in enumerate(text.splitlines(), start=1):
        stripped = line.strip()
        doc_m = DOC_ANCHOR_RE.match(stripped)
        if doc_m:
            current_doc_id = doc_m.group(1).strip()
            current_file_name = doc_m.group(2).strip() or default_file_name
            current_page = None
            index[line_no] = {
                "doc_id": current_doc_id,
                "file_name": current_file_name,
                "page": None,
            }
            continue

        page_m = PAGE_ANCHOR_RE.match(stripped)
        if page_m:
            current_page = int(page_m.group(1))
            index[line_no] = {
                "doc_id": current_doc_id,
                "file_name": current_file_name,
                "page": current_page,
            }
            continue

        index[line_no] = {
            "doc_id": current_doc_id,
            "file_name": current_file_name,
            "page": current_page,
        }

    return index


def render_page_annotated_text(text: str, *, include_doc_header: bool = True) -> str:
    """将 `[[DOC:id|name]]` 渲染为 `=== 文件：{name} ===`，`[[P:n]]` 渲染为 `[第 {n} 页]`。"""
    if not text:
        return ""
    out_lines: list[str] = []
    for line in text.splitlines():
        stripped = line.strip()
        doc_m = DOC_ANCHOR_RE.match(stripped)
        if doc_m:
            if include_doc_header:
                file_name = doc_m.group(2).strip()
                out_lines.append(f"=== 文件：{file_name} ===")
            continue
        page_m = PAGE_ANCHOR_RE.match(stripped)
        if page_m:
            pno = int(page_m.group(1))
            out_lines.append(f"[第 {pno} 页]")
            continue
        out_lines.append(line)

    while out_lines and not out_lines[0].strip():
        out_lines.pop(0)
    return "\n".join(out_lines)


# ============================================================================
# 自然语言范围指令解析与精准切片提取
# ============================================================================

_OUTLINE_HEADING_INTENT_PATTERNS = [
    re.compile(
        r"(?:标题|小标题|章节标题|条款标题|目录结构|目录)[^，,。；;\n]{0,8}"
        r"(?:就是|作为|当做|当作|当成|用作|设为|做成|当|做|作)[^，,。；;\n]{0,6}(?:大纲|目录|框架|结构)"
    ),
    re.compile(
        r"(?:提取|抽取|复用|沿用|照搬|采用|取)[^，,。；;\n]{0,16}(?:标题|目录)[^，,。；;\n]{0,10}"
        r"(?:做|作为|当|作|生成|建|形成|搭建)[^，,。；;\n]{0,8}(?:大纲|目录)"
    ),
    re.compile(
        r"(?:按|按照|根据|以|用|把|将|指定)[^。；;\n]{0,90}(?:页|章|节|文件|附件)[^，,。；;\n]{0,12}"
        r"的?(?:标题|章节标题|小标题|目录)[^，,。；;\n]{0,12}(?:来)?(?:生成|作为|做|当|作|建|构|组织|编排|就是)"
    ),
    re.compile(
        r"(?:按|按照|根据|用|以|把|将|指定)[^。；;\n]{0,90}的?(?:标题|章节标题|小标题|目录)"
        r"(?:来)?(?:生成|作为大纲|做大纲|当大纲|就是大纲|作为目录|做目录|当目录|就是目录)"
    ),
    re.compile(
        r"(?:大纲|目录)[^，,。；;\n]{0,12}(?:直接)?(?:采用|沿用|照搬|按|用)[^。；;\n]{0,90}(?:标题|目录)"
    ),
    re.compile(
        r"(?:按|按照|根据|依据|依照|以|用|把|将|参考|参照|引用|指定)[^。；;\n]{0,90}"
        r"(?:页|[Pp]\.?\s*\d|第\s*(?:\d+|[一二两三四五六七八九十百千零〇]+)\s*(?:部分|[章篇编册卷节]))"
        r"[^，,。；;\n]{0,16}(?:来)?(?:生成|重新生成|重写|重构|重建|编排|制定|输出|构建)(?:标书|投标|最终|完整|新)?(?:大纲|目录)"
    ),
    re.compile(r"(?:作为|当作|当做|当成|用作|当)(?:标书|投标|最终|完整)?(?:大纲|目录)"),
]

_QUOTED_NAME_RE = re.compile(r"《([^》]{1,120})》|「([^」]{1,120})」|『([^』]{1,120})』|“([^”]{1,120})”|\"([^\"]{1,120})\"")
_FILE_EXT_HINT_RE = re.compile(r"\.(?:pdf|docx?|wps|txt|md|html?|rtf)$", re.IGNORECASE)
_FILE_NOUN_HINT_RE = re.compile(r"(?:文件|标书|附件|需求|规范|清单|办法|须知|合同|方案|手册|说明书|图纸|目录)")
_MAIN_DOC_REF_RE = re.compile(r"(?:主招标文件|主标书|主文件|招标文件正文|主本)")
_ORDINAL_FILE_RE = re.compile(rf"第\s*({_NUM_TOKEN_PAT})\s*[个份本册]?\s*(?:招标)?文件")
_ATTACH_REF_RE = re.compile(rf"附件\s*({_NUM_TOKEN_PAT})")

_PAGE_RANGE_CONNECTOR_PAT = r"(?:(?:开始|起)\s*)?(?:到|至|~|～|-|—|–|－)"

_PAGE_RANGE_PATTERNS = [
    # 从第12页开始到第25页 / 第12页起至第25页 / 第30页到第45页 / 第30-45页 / 第五页到第十二页
    re.compile(
        rf"(?:从\s*)?第\s*({_NUM_TOKEN_PAT})\s*页?\s*{_PAGE_RANGE_CONNECTOR_PAT}\s*第?\s*({_NUM_TOKEN_PAT})\s*页"
    ),
    # 12页起至25页 / 12页到25页 / 12页开始到第25页 / 30~45页 / 30至45页 / 30-45页
    re.compile(
        rf"(?:从\s*|(?<![A-Za-z0-9\.\-]))({_NUM_TOKEN_PAT})\s*页?\s*{_PAGE_RANGE_CONNECTOR_PAT}\s*第?\s*({_NUM_TOKEN_PAT})\s*页"
    ),
    # 第25页-42 / 25页到42（前数显式带“页”，后数省略“页”且不接其他单位）
    re.compile(
        rf"(?:从\s*|(?<![A-Za-z0-9\.\-]))第?\s*({_NUM_TOKEN_PAT})\s*页\s*{_PAGE_RANGE_CONNECTOR_PAT}\s*第?\s*(\d{{1,4}})"
        rf"(?![A-Za-z0-9\.])(?!\s*(?:%|％|万元|亿元|元|天|年|月|日|小时|分钟|秒|章|节|条|款|分|项|份|个|台|套))"
    ),
    # 页码 25-42 / 页码范围：25~42 / 页码范围 25到42页
    re.compile(
        rf"页码(?:范围)?\s*[:：为]?\s*(?:从\s*)?第?\s*(\d{{1,4}})\s*页?\s*{_PAGE_RANGE_CONNECTOR_PAT}\s*第?\s*(\d{{1,4}})\s*页?(?![A-Za-z0-9])"
    ),
    # P30-P45 / p12~18 / P.10-20 / 从P12起至P25
    re.compile(
        rf"(?:从\s*|(?<![A-Za-z0-9]))[Pp]\.?\s*(\d{{1,4}})\s*{_PAGE_RANGE_CONNECTOR_PAT}\s*[Pp]?\.?\s*(\d{{1,4}})(?![A-Za-z0-9])"
    ),
]

_SINGLE_PAGE_PATTERNS = [
    re.compile(rf"第\s*({_NUM_TOKEN_PAT})\s*页"),
    re.compile(r"(?<![A-Za-z0-9])[Pp]\.?\s*(\d{1,4})(?![A-Za-z0-9级])"),
]

_SEC_UNIT_PAT = r"(?:部分|[章篇编册卷节])"
_SECTION_RANGE_RE = re.compile(
    rf"(?:从\s*)?第\s*({_NUM_TOKEN_PAT})\s*({_SEC_UNIT_PAT})\s*{_PAGE_RANGE_CONNECTOR_PAT}\s*第?\s*({_NUM_TOKEN_PAT})\s*({_SEC_UNIT_PAT})"
)
_SINGLE_SECTION_RE = re.compile(rf"第\s*({_NUM_TOKEN_PAT})\s*({_SEC_UNIT_PAT})")
_SECTION_INLINE_HINT_RE = re.compile(
    r"^(?:[ \t:：]+)([\u4e00-\u9fffA-Za-z0-9()（）\-_]{2,24})"
)
_SECTION_TITLE_TRAILING_STOP_RE = re.compile(
    r"(?:的(?:标题|目录|内容|要求|条款|规定|部分|章节|大纲|参数|评分|细则).*|"
    r"(?:标题|目录)(?:就是|作为|做|当|生成).*|"
    r"(?:作为|当作|当成|做|生成|写|撰写|修改|重写|扩写|润色|参考|依据|对照|对比).*|"
    r"(?:和|与|及|到|至|第\s*(?:\d|[一二两三四五六七八九十])).*|"
    r"[里中内下].*)$"
)
_CLAUSE_BREAK_RE = re.compile(r"[。；;\n]")
_PAGE_AHEAD_RE = re.compile(
    rf"^\s*(?:的|中|里)?\s*(?:从\s*)?(?:"
    rf"第\s*{_NUM_TOKEN_PAT}\s*页"
    rf"|页码(?:范围)?\s*[:：为]?\s*(?:从\s*)?第?\s*\d"
    rf"|[Pp]\.?\s*\d"
    rf"|{_NUM_TOKEN_PAT}\s*页?\s*{_PAGE_RANGE_CONNECTOR_PAT}\s*第?\s*{_NUM_TOKEN_PAT}\s*页?"
    rf")"
)
_PAGE_OR_SECTION_AHEAD_RE = re.compile(
    rf"^\s*(?:的|中|里)?\s*(?:从\s*)?(?:"
    rf"第\s*{_NUM_TOKEN_PAT}\s*(?:页|{_SEC_UNIT_PAT})"
    rf"|页码(?:范围)?\s*[:：为]?\s*(?:从\s*)?第?\s*\d"
    rf"|[Pp]\.?\s*\d"
    rf"|{_NUM_TOKEN_PAT}\s*页?\s*{_PAGE_RANGE_CONNECTOR_PAT}\s*第?\s*{_NUM_TOKEN_PAT}\s*页?"
    rf")"
)

_PREFIX_LEADING_MODIFIER_RE = re.compile(
    r"^(?:"
    r"请|帮我|帮忙|麻烦你|麻烦|能否|可以|需要|想要|希望|要|"
    r"另外|同时|然后|接着|并且|而且|以及|还有|再|也|并|和|与|及|跟|同|"
    r"直接|仅|只|严格|重点|主要|优先|具体|完整|全面|逐条|逐项"
    r")[\s、]*"
)
_PREFIX_LEADING_PREP_RE = re.compile(
    r"^(?:"
    r"按照|根据|依据|依照|参照|参考|对照|对比|比较|结合|针对|围绕|基于|通过|"
    r"采用|沿用|复用|提取|抽取|照搬|指定|选择|选用|查看|查阅|引用|摘取|截取|"
    r"整理|编写|撰写|生成|改写|重写|修改|补充|核查|检查|分析|解读|套用|对齐|响应|落实|"
    r"按|把|将|用|以|从|取|拿|看|读"
    r")[\s、]*"
)
_PREFIX_LEADING_DETERMINER_RE = re.compile(
    r"^(?:"
    r"(?:项目|我们|刚才|已)?(?:中|里)?(?:已)?上传的|这里的|其中的|其中|上述|这里|里面|"
    r"这(?:个|份|本|册)?|那(?:个|份|本|册)?|某(?:个|份|本|册)?|该|此|本"
    r")[\s、]*"
)
_PREFIX_TRAILING_LOC_RE = re.compile(r"[\s、]*(?:里面|当中|之中|的|里|中|内|上|下|从|自|由)+$")
_PREFIX_TRAILING_DEMO_FILE_RE = re.compile(
    r"[\s、]*(?:那|这|该|此)(?:份|个|本|册|篇|版)?(?:招标|采购|投标)?(?:文件|文档|资料|材料|附件|正文|电子版|扫描件)?$"
)
_PREFIX_TRAILING_GENERIC_FILE_RE = re.compile(
    r"[\s、]*(?:电子版|扫描件|终稿|定稿|文件|文档|资料|材料|正文|\.?pdf|\.?docx?|\.?wps|\.?txt)$",
    re.IGNORECASE,
)
_GENERIC_ALIAS_STOPWORDS = frozenset({
    "文件",
    "文档",
    "资料",
    "材料",
    "附件",
    "正文",
    "内容",
    "部分",
    "章节",
    "页码",
    "范围",
    "这个",
    "那个",
    "这份",
    "那份",
    "某个",
    "某份",
    "这里",
    "那里",
    "里面",
    "其中",
    "上述",
    "前面",
    "后面",
    "以下",
    "以上",
    "电子版",
    "扫描件",
})


def _detect_outline_heading_intent(instruction: str) -> bool:
    s = (instruction or "").strip()
    if not s:
        return False
    return any(pat.search(s) for pat in _OUTLINE_HEADING_INTENT_PATTERNS)


def _spans_overlap(a: tuple[int, int], b: tuple[int, int]) -> bool:
    return a[0] < b[1] and b[0] < a[1]


def _normalize_available_docs(available_docs: list[dict[str, Any]] | None) -> list[dict[str, Any]]:
    normalized: list[dict[str, Any]] = []
    for idx, doc in enumerate(available_docs or [], start=1):
        if not isinstance(doc, dict):
            continue
        doc_id = str(doc.get("doc_id") if doc.get("doc_id") is not None else (doc.get("id") or "")).strip()
        file_name = str(
            doc.get("file_name") or doc.get("original_name") or doc.get("name") or f"招标文件{idx}"
        ).strip()
        page_count = doc.get("page_count")
        try:
            page_count_int = int(page_count) if page_count is not None else None
        except (TypeError, ValueError):
            page_count_int = None
        normalized.append({
            "doc_id": doc_id,
            "file_name": file_name,
            "stem": Path(file_name).stem,
            "page_count": page_count_int,
        })
    return normalized


def _matched_ngram_coverage(query: str, target: str) -> tuple[int, int]:
    """返回 (被 target 中长度>=2连续子串覆盖的字符数, 匹配的 2-gram 数量)。"""
    n = len(query)
    if n < 2 or len(target) < 2:
        return 0, 0
    covered = [False] * n
    bigram_hits = 0
    for i in range(n - 1):
        if query[i : i + 2] in target:
            covered[i] = True
            covered[i + 1] = True
            bigram_hits += 1
    return sum(covered), bigram_hits


def _score_doc_alias_candidate(q_norm: str, target_norm: str) -> float:
    """计算自然语言文件指代词与候选文档归一化名称的相似度得分（0~100）。"""
    if not q_norm or len(q_norm) < 2 or not target_norm or len(target_norm) < 2:
        return 0.0
    if q_norm == target_norm:
        return 100.0
    if q_norm in target_norm:
        return 65.0 + min(len(q_norm), 12) * 2.5 + (len(q_norm) / len(target_norm)) * 8.0
    if target_norm in q_norm:
        return 60.0 + min(len(target_norm), 12) * 2.5 + (len(target_norm) / len(q_norm)) * 8.0

    covered_chars, bigram_hits = _matched_ngram_coverage(q_norm, target_norm)
    if covered_chars < 2 or bigram_hits <= 0:
        return 0.0

    cov_ratio = covered_chars / len(q_norm)
    target_chars = set(target_norm)
    char_hits = sum(1 for ch in q_norm if ch in target_chars)
    char_ratio = char_hits / len(q_norm)

    if cov_ratio < 0.40 and not (bigram_hits >= 2 and char_ratio >= 0.60):
        return 0.0
    if bigram_hits == 1 and cov_ratio < 0.50 and char_ratio < 0.70:
        return 0.0

    return 25.0 + cov_ratio * 30.0 + char_ratio * 10.0 + min(covered_chars, 12) * 1.5


def _build_alias_variants(phrase: str) -> list[tuple[str, bool]]:
    """从清洗后的前置短语构造 `(候选别名, 是否仅允许连续子串匹配)` 列表。"""
    variants: list[tuple[str, bool]] = []
    seen: set[tuple[str, bool]] = set()

    def _add(text: str, contiguous_only: bool) -> None:
        cleaned = text.strip()
        norm = _normalize_match_key(cleaned)
        if len(norm) < 2 or norm in _GENERIC_ALIAS_STOPWORDS:
            return
        key = (norm, contiguous_only)
        if key not in seen:
            seen.add(key)
            variants.append((cleaned, contiguous_only))

    def _collect(seg: str) -> None:
        no_demo = _PREFIX_TRAILING_DEMO_FILE_RE.sub("", seg).strip()
        no_demo = _PREFIX_TRAILING_LOC_RE.sub("", no_demo).strip()
        if not no_demo:
            return
        core = _PREFIX_TRAILING_GENERIC_FILE_RE.sub("", no_demo).strip()
        core = _PREFIX_TRAILING_LOC_RE.sub("", core).strip()
        core_norm = _normalize_match_key(core)
        if core != no_demo and len(core_norm) >= 2 and core_norm not in _GENERIC_ALIAS_STOPWORDS:
            # 若原短语以泛指词（如“文件/文档”）结尾，仅当整体连续命中时计分，避免“文件”误加分给无关文件
            _add(no_demo, True)
            _add(core, False)
        else:
            _add(no_demo, False)

        # 兼容“技术需求附件”匹配“附件2_技术需求书.docx”等末尾带“附件”的简称
        if core.endswith("附件") and len(_normalize_match_key(core[:-2])) >= 2:
            _add(core[:-2], False)

    _collect(phrase)
    if "的" in phrase:
        after_de = phrase.rsplit("的", 1)[-1].strip()
        if after_de and after_de != phrase:
            _collect(after_de)
    return variants


def _clean_alias_segment(seg: str, seg_offset: int) -> tuple[str, tuple[int, int]]:
    """剥离前置礼貌词/动介词/限定词及后置方位连接词，返回 `(短语, 在原文中的精确 span)`。"""
    start = 0
    end = len(seg)

    # 剥离首尾空白与轻量标点
    while start < end and seg[start] in " \t、，,：:（(【[":
        start += 1
    while end > start and seg[end - 1] in " \t、，,：:":
        end -= 1

    # Stage 1: 剥离可叠加的前置礼貌/副词/连词
    while start < end:
        m = _PREFIX_LEADING_MODIFIER_RE.match(seg[start:end])
        if not m:
            break
        start += m.end()

    # Stage 2: 剥离单个动介词（最多一次，避免误删“补充技术规范书”中的“补充”）
    if start < end:
        m = _PREFIX_LEADING_PREP_RE.match(seg[start:end])
        if m:
            start += m.end()

    # Stage 3: 剥离前置限定词（如“上传的/其中/那个/某个”）
    while start < end:
        m = _PREFIX_LEADING_DETERMINER_RE.match(seg[start:end])
        if not m:
            break
        start += m.end()

    # 剥离尾部方位/连接助词（的/里/中/从）
    sub = seg[start:end]
    m_loc = _PREFIX_TRAILING_LOC_RE.search(sub)
    if m_loc:
        end = start + m_loc.start()

    while start < end and seg[start].isspace():
        start += 1
    while end > start and seg[end - 1].isspace():
        end -= 1

    return seg[start:end], (seg_offset + start, seg_offset + end)


def _match_doc_by_alias_phrase(
    phrase: str,
    docs: list[dict[str, Any]],
) -> tuple[dict[str, Any], str] | None:
    """按双向包含与分词重合度匹配自然语言文件简称；仅在得分明显领先其他文档时绑定。"""
    if not phrase or not docs:
        return None
    variants = _build_alias_variants(phrase)
    if not variants:
        return None

    scored: list[tuple[float, int, dict[str, Any], str]] = []
    for idx, d in enumerate(docs):
        stem_norm = _normalize_match_key(d["stem"])
        fn_norm = _normalize_match_key(d["file_name"])
        best_var_score = 0.0
        best_var_text = variants[0][0]
        for var_text, contiguous_only in variants:
            q_norm = _normalize_match_key(var_text)
            if contiguous_only:
                s = 0.0
                if q_norm in stem_norm:
                    s = _score_doc_alias_candidate(q_norm, stem_norm)
                elif q_norm in fn_norm:
                    s = _score_doc_alias_candidate(q_norm, fn_norm)
            else:
                s = max(
                    _score_doc_alias_candidate(q_norm, stem_norm),
                    _score_doc_alias_candidate(q_norm, fn_norm),
                )
            if s > best_var_score:
                best_var_score = s
                best_var_text = var_text
        scored.append((best_var_score, idx, d, best_var_text))

    scored.sort(key=lambda item: (item[0], -item[1]), reverse=True)
    best_score, _, best_doc, best_label = scored[0]
    second_score = scored[1][0] if len(scored) > 1 else 0.0

    if best_score < 40.0:
        return None
    if len(scored) > 1 and second_score > 0.0:
        if (best_score - second_score) < 8.0 or best_score < second_score * 1.15:
            return None
    return best_doc, best_label


def _match_doc_by_name(query_name: str, docs: list[dict[str, Any]]) -> dict[str, Any] | None:
    if not query_name or not docs:
        return None
    q_low = query_name.strip().lower()
    q_stem = Path(query_name.strip()).stem.lower()
    q_norm = _normalize_match_key(query_name)
    q_stem_norm = _normalize_match_key(q_stem)

    # 1. 精确文件名匹配
    for d in docs:
        if d["file_name"].lower() == q_low:
            return d
    # 2. 去扩展名主干精确匹配
    for d in docs:
        if d["stem"].lower() == q_low or (q_stem and d["stem"].lower() == q_stem):
            return d
    # 3. 归一化包含匹配（优先最长重合）
    best_doc: dict[str, Any] | None = None
    best_score = 0
    for d in docs:
        fn_norm = _normalize_match_key(d["file_name"])
        st_norm = _normalize_match_key(d["stem"])
        score = 0
        if q_norm and len(q_norm) >= 2 and (q_norm in fn_norm or fn_norm in q_norm):
            score = min(len(q_norm), len(fn_norm)) + 10
        elif q_stem_norm and len(q_stem_norm) >= 2 and (q_stem_norm in st_norm or st_norm in q_stem_norm):
            score = min(len(q_stem_norm), len(st_norm))
        if score > best_score:
            best_score = score
            best_doc = d
    if best_doc is not None:
        return best_doc
    # 4. 无显式扩展名时，尝试按分词重合度匹配简称（如《评分办法》-> 项目评标办法及评分标准_v2.docx）
    if not _FILE_EXT_HINT_RE.search(query_name):
        alias_hit = _match_doc_by_alias_phrase(query_name, docs)
        if alias_hit is not None:
            return alias_hit[0]
    return None


def _is_main_tender_name(file_name: str) -> bool:
    name = (file_name or "").lower()
    return ("招标" in name or "采购文件" in name or "主" in name) and "附件" not in name


def _match_doc_by_attachment_num(num: int, docs: list[dict[str, Any]]) -> dict[str, Any] | None:
    if num <= 0 or not docs:
        return None
    cn = _int_to_cn_simple(num)
    patterns = [f"附件{num}", f"附件{cn}"]
    # 1) 优先按文件名中显式含 "附件2" / "附件二" 匹配
    for d in docs:
        norm = _normalize_match_key(d["file_name"])
        for p in patterns:
            if p in norm:
                return d
    # 2) 多文件时按附件序号映射
    if len(docs) >= 2:
        # 若首文件明显是主标书且后续还有 >= num 份附件，则附件 num 对应 docs[num]
        if _is_main_tender_name(docs[0]["file_name"]) and len(docs) > num:
            return docs[num]
        # 否则按 1-based 上传序号（如 [招标文件.pdf, 技术需求.pdf] 中 "附件2" -> 第2份文件）
        if num <= len(docs):
            return docs[num - 1]
    return None


def _has_matching_attachment_section(num: int, sections: list[dict[str, Any]] | None) -> bool:
    if num <= 0 or not sections:
        return False
    cn = _int_to_cn_simple(num)
    pat = re.compile(rf"^附件\s*(?:{num}|{re.escape(cn)})(?:$|\s|[:：、.\-—])")
    return any(pat.match(str(s.get("title") or "").strip()) for s in sections if isinstance(s, dict))


def _extract_file_mentions(
    instruction: str,
    docs: list[dict[str, Any]],
    sections: list[dict[str, Any]] | None,
) -> list[dict[str, Any]]:
    mentions: list[dict[str, Any]] = []
    used_spans: list[tuple[int, int]] = []

    def _add_mention(span: tuple[int, int], requested: str, matched_doc: dict[str, Any] | None) -> None:
        if any(_spans_overlap(span, s) for s in used_spans):
            return
        used_spans.append(span)
        mentions.append({
            "span": span,
            "requested_file": requested,
            "doc_id": matched_doc["doc_id"] if matched_doc else "",
            "file_name": matched_doc["file_name"] if matched_doc else "",
            "file_matched": matched_doc is not None,
        })

    # 1) 书名号 / 引号包裹的文件名
    for m in _QUOTED_NAME_RE.finditer(instruction):
        inner = next((g for g in m.groups() if g is not None), "").strip()
        if not inner:
            continue
        matched = _match_doc_by_name(inner, docs)
        if (
            matched is None
            and not _FILE_EXT_HINT_RE.search(inner)
            and (_SECTION_RANGE_RE.match(inner) or _SINGLE_SECTION_RE.match(inner))
        ):
            continue
        tail = instruction[m.end() : m.end() + 24]
        looks_like_file = bool(
            matched is not None
            or _FILE_EXT_HINT_RE.search(inner)
            or _FILE_NOUN_HINT_RE.search(inner)
            or _PAGE_OR_SECTION_AHEAD_RE.match(tail)
        )
        if looks_like_file:
            _add_mention(m.span(), inner, matched)

    # 2) 指令中直接出现的已上传文件名或去扩展名主干（按长度降序，防短名抢占）
    direct_candidates: list[tuple[str, dict[str, Any]]] = []
    for d in docs:
        if len(d["file_name"]) >= 2:
            direct_candidates.append((d["file_name"], d))
        if len(d["stem"]) >= 2 and d["stem"] != d["file_name"]:
            direct_candidates.append((d["stem"], d))
    direct_candidates.sort(key=lambda item: len(item[0]), reverse=True)

    instr_low = instruction.lower()
    for token, d in direct_candidates:
        tok_low = token.lower()
        start = 0
        while True:
            pos = instr_low.find(tok_low, start)
            if pos == -1:
                break
            span = (pos, pos + len(token))
            _add_mention(span, instruction[pos : pos + len(token)], d)
            start = pos + len(token)

    # 3) 主招标文件 / 主标书
    for m in _MAIN_DOC_REF_RE.finditer(instruction):
        if any(_spans_overlap(m.span(), s) for s in used_spans):
            continue
        matched = None
        if docs:
            matched = next((d for d in docs if _is_main_tender_name(d["file_name"])), docs[0])
        _add_mention(m.span(), m.group(0), matched)

    # 4) 序号文件指代（第一个文件 / 第2份招标文件）
    for m in _ORDINAL_FILE_RE.finditer(instruction):
        if any(_spans_overlap(m.span(), s) for s in used_spans):
            continue
        idx = _parse_cn_or_int(m.group(1))
        if idx is None:
            continue
        matched = docs[idx - 1] if 1 <= idx <= len(docs) else None
        _add_mention(m.span(), m.group(0), matched)

    # 5) 附件N 指代
    for m in _ATTACH_REF_RE.finditer(instruction):
        if any(_spans_overlap(m.span(), s) for s in used_spans):
            continue
        num = _parse_cn_or_int(m.group(1))
        if num is None:
            continue
        tail = instruction[m.end() : m.end() + 28]
        followed_by_page = bool(_PAGE_AHEAD_RE.match(tail))
        matched = _match_doc_by_attachment_num(num, docs)
        if matched is not None:
            # 若仅有单文件且章节目录里有对应附件节点且未跟页码，则交给章节解析
            if len(docs) <= 1 and not followed_by_page and _has_matching_attachment_section(num, sections):
                continue
            _add_mention(m.span(), m.group(0), matched)
        elif followed_by_page or (docs and not _has_matching_attachment_section(num, sections)):
            _add_mention(m.span(), m.group(0), None)

    # 6) 无书名号的自然语言文件简称/关键词指代（紧邻页码范围/章节范围前的前置短语）
    if docs:
        page_mentions = _extract_page_mentions(instruction)
        sec_occupied = list(used_spans) + [pm["span"] for pm in page_mentions]
        section_mentions = _extract_section_mentions(instruction, sec_occupied, sections)
        range_spans = sorted(
            [pm["span"] for pm in page_mentions] + [sm["span"] for sm in section_mentions],
            key=lambda item: item[0],
        )

        prev_r_end = 0
        for r_start, r_end in range_spans:
            already_bound = any(
                prev_r_end <= fm["span"][1] <= r_start
                and not _CLAUSE_BREAK_RE.search(instruction[fm["span"][1] : r_start])
                for fm in mentions
            )
            if not already_bound:
                left_bound = max(prev_r_end, r_start - 56)
                for _sp_start, sp_end in used_spans:
                    if sp_end <= r_start and sp_end > left_bound:
                        left_bound = sp_end
                raw_prefix = instruction[left_bound:r_start]
                major_parts = list(re.finditer(r"[^。；;\n！!？?]+", raw_prefix))
                if major_parts:
                    last_major = major_parts[-1]
                    major_text = last_major.group(0)
                    major_offset = left_bound + last_major.start()
                    soft_parts = list(re.finditer(r"[^，,：:]+", major_text))
                    candidate_slices: list[tuple[str, int]] = []
                    if soft_parts:
                        last_soft = soft_parts[-1]
                        candidate_slices.append((last_soft.group(0), major_offset + last_soft.start()))
                        if len(soft_parts) >= 2:
                            prev_soft = soft_parts[-2]
                            candidate_slices.append((prev_soft.group(0), major_offset + prev_soft.start()))
                    for seg_text, seg_off in candidate_slices:
                        cleaned_phrase, alias_span = _clean_alias_segment(seg_text, seg_off)
                        if not cleaned_phrase:
                            continue
                        hit = _match_doc_by_alias_phrase(cleaned_phrase, docs)
                        if hit is not None:
                            matched_doc, display_alias = hit
                            _add_mention(alias_span, display_alias, matched_doc)
                        break
            prev_r_end = r_end

    mentions.sort(key=lambda item: item["span"][0])
    return mentions


def _extract_page_mentions(instruction: str) -> list[dict[str, Any]]:
    mentions: list[dict[str, Any]] = []
    used_spans: list[tuple[int, int]] = []

    for pat in _PAGE_RANGE_PATTERNS:
        for m in pat.finditer(instruction):
            if any(_spans_overlap(m.span(), s) for s in used_spans):
                continue
            p1 = _parse_cn_or_int(m.group(1))
            p2 = _parse_cn_or_int(m.group(2))
            if p1 is None or p2 is None or p1 > 5000 or p2 > 5000:
                continue
            if p1 > p2:
                p1, p2 = p2, p1
            used_spans.append(m.span())
            mentions.append({
                "kind": "page_range",
                "span": m.span(),
                "page_start": p1,
                "page_end": p2,
                "raw_match": m.group(0),
            })

    for pat in _SINGLE_PAGE_PATTERNS:
        for m in pat.finditer(instruction):
            if any(_spans_overlap(m.span(), s) for s in used_spans):
                continue
            p = _parse_cn_or_int(m.group(1))
            if p is None or p > 5000:
                continue
            used_spans.append(m.span())
            mentions.append({
                "kind": "page_range",
                "span": m.span(),
                "page_start": p,
                "page_end": p,
                "raw_match": m.group(0),
            })

    mentions.sort(key=lambda item: item["span"][0])
    return mentions


def _clean_section_title_hint(raw_hint: str) -> str:
    s = (raw_hint or "").strip()
    if not s:
        return ""
    s = re.split(r"[」』》”\"]", s, maxsplit=1)[0].strip()
    s = _SECTION_TITLE_TRAILING_STOP_RE.sub("", s).strip()
    s = s.strip("「『《“\"")
    s = s.rstrip("的之与和及、，,。；;：:」』》”\"")
    return s


def _extract_section_mentions(
    instruction: str,
    occupied_spans: list[tuple[int, int]],
    sections: list[dict[str, Any]] | None,
) -> list[dict[str, Any]]:
    mentions: list[dict[str, Any]] = []
    used = list(occupied_spans)

    # 1) 章节范围（第三章到第五章 / 第1节-第3节）
    for m in _SECTION_RANGE_RE.finditer(instruction):
        if any(_spans_overlap(m.span(), s) for s in used):
            continue
        n1 = _parse_cn_or_int(m.group(1))
        u1 = m.group(2)
        n2 = _parse_cn_or_int(m.group(3))
        u2 = m.group(4)
        if n1 is None or n2 is None:
            continue
        used.append(m.span())
        mentions.append({
            "kind": "section",
            "span": m.span(),
            "sec_start_num": n1,
            "sec_start_unit": u1,
            "sec_end_num": n2,
            "sec_end_unit": u2,
            "title_hint": "",
            "section_start": f"第{m.group(1)}{u1}",
            "section_end": f"第{m.group(3)}{u2}",
            "raw_match": m.group(0),
        })

    # 2) 单章节（第四章 采购需求 / 第三章），不吞并后续文件/页码/并列章节 span
    for m in _SINGLE_SECTION_RE.finditer(instruction):
        if any(_spans_overlap(m.span(), s) for s in used):
            continue
        n = _parse_cn_or_int(m.group(1))
        unit = m.group(2)
        if n is None:
            continue
        tail = instruction[m.end() : m.end() + 28]
        hint_m = _SECTION_INLINE_HINT_RE.match(tail)
        title_hint = _clean_section_title_hint(hint_m.group(1)) if hint_m else ""
        used.append(m.span())
        sec_label = f"第{m.group(1)}{unit}" + (f" {title_hint}" if title_hint else "")
        mentions.append({
            "kind": "section",
            "span": m.span(),
            "sec_start_num": n,
            "sec_start_unit": unit,
            "sec_end_num": None,
            "sec_end_unit": "",
            "title_hint": title_hint,
            "section_start": sec_label,
            "section_end": "",
            "raw_match": sec_label,
        })

    # 3) 未被文件引用占用的附件章节引用（如单文件内的 "附件2"）
    if sections:
        for m in _ATTACH_REF_RE.finditer(instruction):
            if any(_spans_overlap(m.span(), s) for s in used):
                continue
            num = _parse_cn_or_int(m.group(1))
            if num is None or not _has_matching_attachment_section(num, sections):
                continue
            used.append(m.span())
            mentions.append({
                "kind": "section",
                "span": m.span(),
                "sec_start_num": num,
                "sec_start_unit": "附件",
                "sec_end_num": None,
                "sec_end_unit": "",
                "title_hint": "",
                "section_start": m.group(0),
                "section_end": "",
                "raw_match": m.group(0),
            })

    mentions.sort(key=lambda item: item["span"][0])
    return mentions


def _section_matches_num_unit(title: str, num: int, unit: str) -> bool:
    t = (title or "").strip()
    cn = _int_to_cn_simple(num)
    if unit == "附件":
        return bool(re.match(rf"^附件\s*(?:{num}|{re.escape(cn)})(?:$|\s|[:：、.\-—])", t))
    unit_group = "[章篇部分编册卷]" if unit in ("章", "篇", "部分", "编", "册", "卷") else re.escape(unit)
    # 精确匹配同单位优先，也兼容"部分"与"章"互称
    exact_re = re.compile(rf"^第\s*(?:{num}|{re.escape(cn)})\s*{re.escape(unit)}(?:$|\s|[:：、.\-—]|[^\d])")
    if exact_re.match(t):
        return True
    if unit in ("章", "部分", "篇"):
        loose_re = re.compile(rf"^第\s*(?:{num}|{re.escape(cn)})\s*{unit_group}(?:$|\s|[:：、.\-—]|[^\d])")
        return bool(loose_re.match(t))
    return False


def _resolve_section_mention(
    mention: dict[str, Any],
    sections: list[dict[str, Any]] | None,
    *,
    doc_id: str,
    file_name: str,
) -> dict[str, Any]:
    if not sections:
        return {}

    candidates = [s for s in sections if isinstance(s, dict)]
    if doc_id:
        filtered = [s for s in candidates if str(s.get("doc_id") or "") == doc_id]
        if filtered:
            candidates = filtered
    elif file_name:
        filtered = [s for s in candidates if str(s.get("file_name") or "") == file_name]
        if filtered:
            candidates = filtered

    start_num = mention["sec_start_num"]
    start_unit = mention["sec_start_unit"]
    end_num = mention.get("sec_end_num")
    end_unit = mention.get("sec_end_unit") or start_unit
    title_hint = mention.get("title_hint") or ""
    hint_norm = _normalize_match_key(title_hint)

    start_matches = [
        (idx, s)
        for idx, s in enumerate(candidates)
        if _section_matches_num_unit(str(s.get("title") or ""), start_num, start_unit)
    ]
    if not start_matches:
        # 若按序号未命中但用户带了标题关键词（如 "第四章 采购需求"），尝试按标题模糊匹配
        if hint_norm and len(hint_norm) >= 2:
            start_matches = [
                (idx, s)
                for idx, s in enumerate(candidates)
                if hint_norm in _normalize_match_key(str(s.get("title") or ""))
            ]
    if not start_matches:
        return {}

    chosen_idx, start_sec = start_matches[0]
    if hint_norm:
        for idx, s in start_matches:
            if hint_norm in _normalize_match_key(str(s.get("title") or "")):
                chosen_idx, start_sec = idx, s
                break

    if end_num is not None:
        end_sec = None
        end_idx = chosen_idx
        start_doc_key = (str(start_sec.get("doc_id") or ""), str(start_sec.get("file_name") or ""))
        for idx in range(chosen_idx, len(candidates)):
            cand = candidates[idx]
            cand_doc_key = (str(cand.get("doc_id") or ""), str(cand.get("file_name") or ""))
            if cand_doc_key != start_doc_key:
                continue
            if _section_matches_num_unit(str(cand.get("title") or ""), end_num, end_unit):
                end_sec = cand
                end_idx = idx
                break
        if end_sec is None:
            end_sec = start_sec
            end_idx = chosen_idx
        span_secs = [
            candidates[k]
            for k in range(chosen_idx, end_idx + 1)
            if (str(candidates[k].get("doc_id") or ""), str(candidates[k].get("file_name") or ""))
            == (str(start_sec.get("doc_id") or ""), str(start_sec.get("file_name") or ""))
            and int(candidates[k].get("level") or 2) <= max(int(start_sec.get("level") or 1), int(end_sec.get("level") or 1))
        ]
        return {
            "doc_id": str(start_sec.get("doc_id") or doc_id),
            "file_name": str(start_sec.get("file_name") or file_name),
            "page_start": start_sec.get("page_start"),
            "page_end": end_sec.get("page_end") if end_sec.get("page_end") is not None else end_sec.get("page_start"),
            "line_start": start_sec.get("line_start"),
            "line_end": end_sec.get("line_end"),
            "section_titles": [str(s.get("title") or "") for s in span_secs if s.get("title")],
        }

    return {
        "doc_id": str(start_sec.get("doc_id") or doc_id),
        "file_name": str(start_sec.get("file_name") or file_name),
        "page_start": start_sec.get("page_start"),
        "page_end": start_sec.get("page_end") if start_sec.get("page_end") is not None else start_sec.get("page_start"),
        "line_start": start_sec.get("line_start"),
        "line_end": start_sec.get("line_end"),
        "section_titles": [str(start_sec.get("title") or "")] if start_sec.get("title") else [],
    }


def parse_user_scope_directives(
    instruction: str,
    available_docs: list[dict[str, Any]] | None = None,
    sections: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """从自然语言指令中识别文件、页码范围、章节引用及大纲标题提取意图。"""
    text = (instruction or "").strip()
    if not text:
        return []

    docs = _normalize_available_docs(available_docs)
    use_headings = _detect_outline_heading_intent(text)

    file_mentions = _extract_file_mentions(text, docs, sections)
    page_mentions = _extract_page_mentions(text)
    occupied_spans = [m["span"] for m in file_mentions] + [m["span"] for m in page_mentions]
    section_mentions = _extract_section_mentions(text, occupied_spans, sections)

    range_mentions = sorted(page_mentions + section_mentions, key=lambda item: item["span"][0])
    paired_file_indices: set[int] = set()
    directives: list[dict[str, Any]] = []

    for r_idx, rm in enumerate(range_mentions):
        r_start, r_end = rm["span"]
        bound_file_idx: int | None = None

        # 优先绑定最近的、中间无子句分隔符的前置文件引用
        for f_idx in range(len(file_mentions) - 1, -1, -1):
            f_start, f_end = file_mentions[f_idx]["span"]
            if f_end <= r_start:
                between = text[f_end:r_start]
                if not _CLAUSE_BREAK_RE.search(between):
                    bound_file_idx = f_idx
                break

        # 兼容后置括号标注，如 "第30-45页（《招标文件.pdf》）"
        if bound_file_idx is None:
            next_r_start = range_mentions[r_idx + 1]["span"][0] if r_idx + 1 < len(range_mentions) else len(text)
            for f_idx, fm in enumerate(file_mentions):
                f_start, f_end = fm["span"]
                if r_end <= f_start and f_end <= next_r_start:
                    between = text[r_end:f_start]
                    if len(between) <= 6 and not _CLAUSE_BREAK_RE.search(between):
                        bound_file_idx = f_idx
                    break

        doc_id = ""
        file_name = ""
        requested_file = ""
        file_matched = True
        if bound_file_idx is not None:
            paired_file_indices.add(bound_file_idx)
            fm = file_mentions[bound_file_idx]
            doc_id = fm["doc_id"]
            file_name = fm["file_name"]
            requested_file = fm["requested_file"]
            file_matched = fm["file_matched"]

        if rm["kind"] == "page_range":
            directives.append({
                "scope_type": "page_range",
                "doc_id": doc_id,
                "file_name": file_name,
                "requested_file": requested_file,
                "file_matched": file_matched,
                "page_start": rm["page_start"],
                "page_end": rm["page_end"],
                "section_start": "",
                "section_end": "",
                "section_titles": [],
                "line_start": None,
                "line_end": None,
                "use_headings_as_outline": use_headings,
                "raw_match": rm["raw_match"],
            })
        else:
            resolved = _resolve_section_mention(rm, sections, doc_id=doc_id, file_name=file_name) if file_matched else {}
            directives.append({
                "scope_type": "section",
                "doc_id": resolved.get("doc_id", doc_id),
                "file_name": resolved.get("file_name", file_name),
                "requested_file": requested_file,
                "file_matched": file_matched,
                "page_start": resolved.get("page_start"),
                "page_end": resolved.get("page_end"),
                "section_start": rm["section_start"],
                "section_end": rm["section_end"],
                "section_titles": resolved.get("section_titles", []),
                "line_start": resolved.get("line_start"),
                "line_end": resolved.get("line_end"),
                "use_headings_as_outline": use_headings,
                "raw_match": rm["raw_match"],
            })

    # 未绑定页码/章节的纯文件指定指令
    for f_idx, fm in enumerate(file_mentions):
        if f_idx in paired_file_indices:
            continue
        directives.append({
            "scope_type": "file",
            "doc_id": fm["doc_id"],
            "file_name": fm["file_name"],
            "requested_file": fm["requested_file"],
            "file_matched": fm["file_matched"],
            "page_start": None,
            "page_end": None,
            "section_start": "",
            "section_end": "",
            "section_titles": [],
            "line_start": None,
            "line_end": None,
            "use_headings_as_outline": use_headings,
            "raw_match": fm["requested_file"],
        })

    return directives


def _build_available_docs_hint(docs: list[dict[str, Any]]) -> str:
    if not docs:
        return "当前项目暂无已解析文档。"
    parts: list[str] = []
    for d in docs:
        pc = int(d.get("page_count") or 0)
        page_desc = f"共 {pc} 页" if pc > 0 else "未标注页码"
        parts.append(f"《{d['file_name']}》（{page_desc}）")
    return "当前可用文件：" + "、".join(parts)


def _find_parsed_doc(
    docs: list[dict[str, Any]],
    *,
    doc_id: str,
    file_name: str,
    page_start: int | None = None,
    page_end: int | None = None,
) -> dict[str, Any] | None:
    if not docs:
        return None
    if doc_id:
        for d in docs:
            if d["doc_id"] == doc_id:
                return d
    if file_name:
        for d in docs:
            if d["file_name"] == file_name:
                return d
        matched = _match_doc_by_name(file_name, _normalize_available_docs(docs))
        if matched is not None:
            for d in docs:
                if d["file_name"] == matched["file_name"] and d["doc_id"] == matched["doc_id"]:
                    return d
    if len(docs) == 1:
        return docs[0]
    if page_start is not None:
        p_end = page_end if page_end is not None else page_start
        for d in docs:
            pages = d.get("pages") or {}
            if any(p in pages for p in range(page_start, p_end + 1)):
                return d
    return docs[0]


_FALLBACK_SCOPED_HEADING_RE = re.compile(
    r"^(?:(\d+[\.．、])\s*(\S.{1,50})|[（(](\d+)[)）]\s*(\S.{1,50}))$"
)


def _extract_headings_from_scoped_raw(raw_anchored_chunks: list[str], default_file_name: str) -> list[dict[str, Any]]:
    if not raw_anchored_chunks:
        return []
    combined_raw = "\n\n".join(raw_anchored_chunks)
    detected = SectionDetector().detect(combined_raw, default_file_name=default_file_name)
    if detected:
        return [
            {
                "title": s["title"],
                "level": s["level"],
                "file_name": s["file_name"] or default_file_name,
                "page": s["page_start"],
            }
            for s in detected
        ]

    # 若目标范围仅含简短数字序号条目（如 1. xxx / （1）xxx），做一次轻量局部标题兜底
    fallback: list[dict[str, Any]] = []
    cur_file = default_file_name
    cur_page: int | None = None
    for line in combined_raw.splitlines():
        s = line.strip()
        if not s:
            continue
        dm = DOC_ANCHOR_RE.match(s)
        if dm:
            cur_file = dm.group(2).strip() or default_file_name
            cur_page = None
            continue
        pm = PAGE_ANCHOR_RE.match(s)
        if pm:
            cur_page = int(pm.group(1))
            continue
        if "|" in s or s.endswith(("。", "；", ";", "！", "!", "？", "?")):
            continue
        fm = _FALLBACK_SCOPED_HEADING_RE.match(s)
        if fm and len(s) <= 55:
            lvl = 2 if fm.group(1) else 3
            fallback.append({
                "title": s,
                "level": lvl,
                "file_name": cur_file,
                "page": cur_page,
            })
    return fallback


def _truncate_scoped_text(text: str, max_chars: int) -> str:
    if max_chars <= 0 or len(text) <= max_chars:
        return text
    suffix = "\n...(已截断，超出最大字符限制)"
    limit = max(0, max_chars - len(suffix))
    cut = text.rfind("\n", 0, limit)
    if cut < int(limit * 0.6):
        cut = limit
    return text[:cut].rstrip() + suffix


def _ensure_parsed_doc_pages(
    doc: dict[str, Any],
    *,
    page_count_hint: int | None = None,
) -> dict[int, str]:
    """若文档尚未含 `[[P:n]]` 锚点，按统一确定性估算分页补齐虚拟页映射（与目录及预览保持一致）。"""
    pages = doc.get("pages")
    if isinstance(pages, dict) and pages:
        return pages
    raw_text = str(doc.get("raw_text") or "")
    if not raw_text.strip():
        return {}
    from core.doc_engine.parsers.legacy_doc import ensure_virtual_page_anchors

    virtual_text, est_count, used_virtual = ensure_virtual_page_anchors(
        raw_text,
        page_count_hint=page_count_hint,
    )
    if not virtual_text or est_count <= 0:
        return {}
    pages_lines: dict[int, list[str]] = {}
    current_page: int | None = None
    for ln in virtual_text.splitlines():
        pm = PAGE_ANCHOR_RE.match(ln.strip())
        if pm:
            current_page = int(pm.group(1))
            pages_lines.setdefault(current_page, [])
        elif current_page is not None:
            pages_lines[current_page].append(ln)
    built_pages = {pno: "\n".join(lines).strip() for pno, lines in sorted(pages_lines.items())}
    if built_pages:
        doc["pages"] = built_pages
        doc["page_count"] = max(built_pages.keys())
        if used_virtual:
            doc["page_estimated"] = True
    return built_pages


def extract_scoped_context(
    corpus_text: str,
    instruction: str,
    *,
    available_docs: list[dict[str, Any]] | None = None,
    sections: list[dict[str, Any]] | None = None,
    max_chars: int = 32000,
) -> dict[str, Any]:
    """一站式解析用户指定文件/页码/章节指令，返回精准原文、标题结构与失配提示。"""
    use_headings = _detect_outline_heading_intent(instruction)
    docs = parse_multi_doc_corpus(corpus_text)

    hint_by_id: dict[str, int] = {}
    hint_by_name: dict[str, int] = {}
    # 合并 available_docs 与语料内解析出的实际文档页数
    effective_docs_meta: list[dict[str, Any]] = []
    if available_docs:
        norm_avail = _normalize_available_docs(available_docs)
        for ad in norm_avail:
            if ad["page_count"] and ad["page_count"] > 0:
                if ad["doc_id"]:
                    hint_by_id[ad["doc_id"]] = ad["page_count"]
                if ad["file_name"]:
                    hint_by_name[ad["file_name"]] = ad["page_count"]
            matched_parsed = _find_parsed_doc(docs, doc_id=ad["doc_id"], file_name=ad["file_name"])
            effective_docs_meta.append({
                "doc_id": ad["doc_id"] or (matched_parsed["doc_id"] if matched_parsed else ""),
                "file_name": ad["file_name"],
                "page_count": (
                    matched_parsed["page_count"]
                    if (matched_parsed is not None and matched_parsed["page_count"] > 0)
                    else (ad["page_count"] or 0)
                ),
            })
    else:
        effective_docs_meta = [
            {
                "doc_id": d["doc_id"],
                "file_name": d["file_name"],
                "page_count": d["page_count"],
            }
            for d in docs
        ]

    def _hint_for_doc(doc_item: dict[str, Any]) -> int | None:
        did = str(doc_item.get("doc_id") or "")
        fname = str(doc_item.get("file_name") or "")
        return hint_by_id.get(did) or hint_by_name.get(fname)

    effective_sections = sections
    if effective_sections is None and corpus_text and re.search(rf"第\s*{_NUM_TOKEN_PAT}\s*{_SEC_UNIT_PAT}|附件\s*{_NUM_TOKEN_PAT}", instruction or ""):
        effective_sections = SectionDetector().detect(corpus_text)

    directives = parse_user_scope_directives(
        instruction,
        available_docs=effective_docs_meta,
        sections=effective_sections,
    )

    if not directives:
        return {
            "has_scope": False,
            "use_headings_as_outline": use_headings,
            "directives": [],
            "matched": False,
            "summary_label": "",
            "scoped_text": "",
            "extracted_headings": [],
            "unmatched_hint": "",
        }

    corpus_lines = corpus_text.splitlines() if corpus_text else []
    rendered_chunks: list[str] = []
    raw_anchored_chunks: list[str] = []
    labels: list[str] = []
    unmatched_reasons: list[str] = []

    for d in directives:
        if d.get("requested_file") and not d.get("file_matched", True):
            unmatched_reasons.append(f"未找到文件「{d['requested_file']}」")
            continue

        scope_type = d["scope_type"]
        if scope_type == "page_range":
            p_start = int(d["page_start"])
            p_end = int(d["page_end"])
            # 若指令未指明文件名且存在无原生页码锚点的存量文档，先补齐估算页映射以便跨文档命中
            if not d["doc_id"] and not d["file_name"]:
                for cand_doc in docs:
                    if not cand_doc.get("pages") and cand_doc.get("clean_text"):
                        _ensure_parsed_doc_pages(cand_doc, page_count_hint=_hint_for_doc(cand_doc))
            target = _find_parsed_doc(
                docs,
                doc_id=d["doc_id"],
                file_name=d["file_name"],
                page_start=p_start,
                page_end=p_end,
            )
            if target is None:
                unmatched_reasons.append("当前语料为空，无法定位页码范围")
                continue

            pages = target["pages"]
            if not pages and target.get("clean_text"):
                pages = _ensure_parsed_doc_pages(target, page_count_hint=_hint_for_doc(target))
            found_pages = [p for p in range(p_start, p_end + 1) if p in pages]
            if not found_pages:
                range_desc = f"第 {p_start} 页" if p_start == p_end else f"第 {p_start}–{p_end} 页"
                if target["page_count"] > 0:
                    unmatched_reasons.append(
                        f"《{target['file_name']}》共 {target['page_count']} 页，不包含{range_desc}"
                    )
                else:
                    unmatched_reasons.append(f"《{target['file_name']}》未包含页码锚点，无法按{range_desc}定位")
                continue

            if found_pages[-1] < p_end or found_pages[0] > p_start:
                unmatched_reasons.append(
                    f"《{target['file_name']}》共 {target['page_count']} 页，已截取可用范围第 {found_pages[0]}–{found_pages[-1]} 页"
                )

            raw_parts = [f"[[DOC:{target['doc_id']}|{target['file_name']}]]"]
            for pno in found_pages:
                p_body = pages[pno]
                raw_parts.append(f"[[P:{pno}]]\n{p_body}" if p_body else f"[[P:{pno}]]")
            raw_chunk = "\n".join(raw_parts)
            raw_anchored_chunks.append(raw_chunk)
            rendered_chunks.append(render_page_annotated_text(raw_chunk, include_doc_header=True))

            est_tag = "（估算页码）" if target.get("page_estimated") else ""
            if found_pages[0] == found_pages[-1]:
                labels.append(f"《{target['file_name']}》第 {found_pages[0]} 页{est_tag}")
            else:
                labels.append(f"《{target['file_name']}》第 {found_pages[0]}–{found_pages[-1]} 页{est_tag}")

        elif scope_type == "section":
            line_start = d.get("line_start")
            line_end = d.get("line_end")
            p_start = d.get("page_start")
            p_end = d.get("page_end")
            sec_desc = (
                f"{d['section_start']}至{d['section_end']}" if d.get("section_end") else d["section_start"]
            )

            if line_start is not None and line_end is not None and corpus_lines:
                ls = max(1, int(line_start))
                le = min(len(corpus_lines), int(line_end))
                slice_lines = corpus_lines[ls - 1 : le]
                file_name = d["file_name"] or (docs[0]["file_name"] if docs else "招标文件")
                doc_id = d["doc_id"]
                raw_parts = [f"[[DOC:{doc_id}|{file_name}]]"]
                first_non_empty = next((ln.strip() for ln in slice_lines if ln.strip()), "")
                if p_start is not None and not PAGE_ANCHOR_RE.match(first_non_empty):
                    raw_parts.append(f"[[P:{int(p_start)}]]")
                raw_parts.extend(
                    ln for ln in slice_lines if not DOC_ANCHOR_RE.match(ln.strip())
                )
                raw_chunk = "\n".join(raw_parts)
                raw_anchored_chunks.append(raw_chunk)
                rendered_chunks.append(render_page_annotated_text(raw_chunk, include_doc_header=True))
                page_suffix = ""
                if p_start is not None:
                    pe = p_end if p_end is not None else p_start
                    page_suffix = f"（第 {p_start} 页）" if p_start == pe else f"（第 {p_start}–{pe} 页）"
                labels.append(f"《{file_name}》{sec_desc}{page_suffix}")
            elif p_start is not None:
                target = _find_parsed_doc(
                    docs,
                    doc_id=d["doc_id"],
                    file_name=d["file_name"],
                    page_start=int(p_start),
                    page_end=int(p_end) if p_end is not None else int(p_start),
                )
                if target is None:
                    unmatched_reasons.append(f"未找到章节「{sec_desc}」对应的文档内容")
                    continue
                pe = int(p_end) if p_end is not None else int(p_start)
                found_pages = [p for p in range(int(p_start), pe + 1) if p in target["pages"]]
                if not found_pages:
                    unmatched_reasons.append(f"未在《{target['file_name']}》中找到章节「{sec_desc}」对应页码")
                    continue
                raw_parts = [f"[[DOC:{target['doc_id']}|{target['file_name']}]]"]
                for pno in found_pages:
                    p_body = target["pages"][pno]
                    raw_parts.append(f"[[P:{pno}]]\n{p_body}" if p_body else f"[[P:{pno}]]")
                raw_chunk = "\n".join(raw_parts)
                raw_anchored_chunks.append(raw_chunk)
                rendered_chunks.append(render_page_annotated_text(raw_chunk, include_doc_header=True))
                page_suffix = (
                    f"（第 {found_pages[0]} 页）"
                    if found_pages[0] == found_pages[-1]
                    else f"（第 {found_pages[0]}–{found_pages[-1]} 页）"
                )
                labels.append(f"《{target['file_name']}》{sec_desc}{page_suffix}")
            else:
                unmatched_reasons.append(f"未在文档目录中找到章节「{sec_desc}」")

        elif scope_type == "file":
            target = _find_parsed_doc(docs, doc_id=d["doc_id"], file_name=d["file_name"])
            if target is None:
                unmatched_reasons.append(f"未找到文件「{d.get('requested_file') or d['file_name']}」")
                continue
            raw_chunk = f"[[DOC:{target['doc_id']}|{target['file_name']}]]\n{target['raw_text']}"
            raw_anchored_chunks.append(raw_chunk)
            rendered_chunks.append(render_page_annotated_text(raw_chunk, include_doc_header=True))
            pc = target["page_count"]
            labels.append(f"《{target['file_name']}》全文" + (f"（共 {pc} 页）" if pc > 0 else ""))

    matched = bool(rendered_chunks)
    scoped_text = _truncate_scoped_text("\n\n".join(rendered_chunks), max_chars) if matched else ""
    default_fn = docs[0]["file_name"] if docs else "招标文件"
    extracted_headings = _extract_headings_from_scoped_raw(raw_anchored_chunks, default_fn) if matched else []
    summary_label = "；".join(labels)
    unmatched_hint = (
        "；".join(unmatched_reasons) + "。" + _build_available_docs_hint(docs)
        if unmatched_reasons
        else ""
    )

    return {
        "has_scope": True,
        "use_headings_as_outline": use_headings,
        "directives": directives,
        "matched": matched,
        "summary_label": summary_label,
        "scoped_text": scoped_text,
        "extracted_headings": extracted_headings,
        "unmatched_hint": unmatched_hint,
    }
