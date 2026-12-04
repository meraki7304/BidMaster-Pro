from __future__ import annotations

import math
import re
from typing import Any

# 标书常见停用词（用于从评分项/要求条文中提取高区分度核心词）
_STOP_WORDS: set[str] = {
    "的", "了", "和", "与", "及", "或", "等", "为", "在", "对", "应", "须", "需", "由", "按",
    "以", "中", "有", "无", "不", "不得", "必须", "应当", "需要", "要求", "提供", "满足",
    "符合", "具备", "具有", "相关", "具体", "内容", "情况", "说明", "标准", "评分", "细则",
    "项目", "招标", "投标", "文件", "招标文件", "投标文件", "投标人", "采购人", "甲方", "乙方",
    "部分", "方案", "措施", "能力", "水平", "以上", "以下", "不少于", "不低于", "不超过",
    "进行", "确保", "保证", "包括", "包含", "以及", "其中", "其他", "其它", "根据", "按照",
    "响应", "实质性", "条款", "规定", "如下", "详见", "附件", "表格", "材料", "证明",
}

_STAR_MARKERS = ("★", "▲", "☆", "△", "※")
_STAR_MARKER_RE = re.compile(r"[★▲☆△※]")

# 章节/子标题识别模式
_HEADING_RE = re.compile(
    r"^(?:"
    r"#{1,6}\s+\S+"
    r"|第[一二三四五六七八九十百千万\d]+[章节篇部分卷条]\s*.*"
    r"|[一二三四五六七八九十]+[、.．]\s*\S+"
    r"|（[一二三四五六七八九十]+）\s*\S+"
    r"|\([一二三四五六七八九十]+\)\s*\S+"
    r"|\d+(?:\.\d+){0,2}[、.．\s]\s*[^\d\s].*"
    r")$"
)

# 金额解析正则：优先匹配带"限价/预算"锚点的金额，其次匹配带货币/数量级单位的金额
_ANCHORED_BUDGET_RE = re.compile(
    r"(?:最高限价|最高投标限价|招标控制价|控制价|预算金额|采购预算|项目预算|预算)"
    r"[^0-9]{0,16}?([\d,，]+(?:\.\d+)?)\s*(亿元|亿|万元|万|千元|千|元)?"
)
_UNIT_BUDGET_RE = re.compile(
    r"(?:人民币|RMB|￥|¥)?\s*([\d,，]+(?:\.\d+)?)\s*(亿元|亿|万元|万|千元|千|元)"
)
_PLAIN_NUMBER_RE = re.compile(r"([\d,，]+(?:\.\d+)?)")

_UNIT_MULTIPLIERS: dict[str, float] = {
    "亿元": 100_000_000.0,
    "亿": 100_000_000.0,
    "万元": 10_000.0,
    "万": 10_000.0,
    "千元": 1_000.0,
    "千": 1_000.0,
    "元": 1.0,
    "": 1.0,
}

# 英文/编号/指标词提取（如 ISO9001, CMMI5, CMA, GB/T22239, 99.99%, 5000并发）
_CODE_TOKEN_RE = re.compile(r"[A-Za-z][A-Za-z0-9_/\-.]{1,20}|\d+(?:\.\d+)?(?:%|ms|Gbps|Mbps|TB|GB|核|路|台|套|年|天|小时|万元|元|万元以上)")
_CJK_SEQ_RE = re.compile(r"[\u4e00-\u9fff]{2,}")


def parse_budget_yuan(budget_str: Any) -> float | None:
    """将预算/最高限价描述解析为人民币“元”数值。

    支持：
    - "480万元" / "最高限价：480万元" -> 4800000.0
    - "0.5亿元" -> 50000000.0
    - "4800000元" / "4,800,000.00元" -> 4800000.0
    - 数字型 4800000 -> 4800000.0
    """
    if budget_str is None or isinstance(budget_str, bool):
        return None
    if isinstance(budget_str, (int, float)):
        val = float(budget_str)
        return round(val, 2) if val >= 0 else None

    text = str(budget_str).strip()
    if not text:
        return None

    # 1) 优先匹配带"最高限价/控制价/预算"语义锚点的金额
    m = _ANCHORED_BUDGET_RE.search(text)
    if m and (m.group(2) or not _UNIT_BUDGET_RE.search(text)):
        num_str = m.group(1).replace(",", "").replace("，", "")
        unit = m.group(2) or ""
        try:
            val = float(num_str) * _UNIT_MULTIPLIERS.get(unit, 1.0)
            return round(val, 2)
        except ValueError:
            pass

    # 2) 匹配任意带货币/数量级单位的金额（避免误取“第1包”中的1）
    m_unit = _UNIT_BUDGET_RE.search(text)
    if m_unit:
        num_str = m_unit.group(1).replace(",", "").replace("，", "")
        unit = m_unit.group(2) or ""
        try:
            val = float(num_str) * _UNIT_MULTIPLIERS.get(unit, 1.0)
            return round(val, 2)
        except ValueError:
            pass

    # 3) 兜底：纯数字（兼容千分位逗号）
    m_plain = _PLAIN_NUMBER_RE.search(text)
    if m_plain:
        num_str = m_plain.group(1).replace(",", "").replace("，", "")
        try:
            val = float(num_str)
            return round(val, 2)
        except ValueError:
            pass

    return None


def coerce_score(value: Any) -> float:
    """将分值安全转为 float，兼容 '10分'、'12.5 分' 等字符串。"""
    if isinstance(value, bool) or value is None:
        return 0.0
    if isinstance(value, (int, float)):
        val = float(value)
        return val if math.isfinite(val) else 0.0
    if isinstance(value, str):
        m = re.search(r"\d+(?:\.\d+)?", value)
        if m:
            try:
                return float(m.group())
            except ValueError:
                return 0.0
    return 0.0


_EXPLICIT_SCORE_FIELDS: tuple[str, ...] = (
    "score",
    "max_score",
    "full_score",
    "standard_score",
    "item_score",
    "sub_score",
    "points",
    "分值",
    "满分",
    "标准分",
    "配分",
    "赋分",
    "得分",
    "分数",
    "weight",
    "权重",
)
_WEIGHT_SCORE_FIELDS: frozenset[str] = frozenset({"weight", "权重"})

# 排除“分钟/分贝/分包/分册/分米”等非分值计量或结构词
_NON_SCORE_FEN_FOLLOW = (
    r"(?!钟|贝|包|册|部|期|批|米|升|克|秒|寸|毫|厘|别|布|析|解|离|割|享|担|工|歧|水|野|店|厂|院|校|局|站|所|队|支|社|馆|行|号|辨)"
)

_PURE_SCORE_VAL_RE = re.compile(
    r"^\s*(\d+(?:\.\d+)?)\s*(?:分|pts?|points?)?\s*$",
    re.IGNORECASE,
)
_SIMPLE_SCORE_RANGE_RE = re.compile(
    r"^\s*(?:得|计|赋)?\s*(\d+(?:\.\d+)?)\s*[-~～至—]+\s*(\d+(?:\.\d+)?)\s*(?:分|pts?|points?)?\s*$",
    re.IGNORECASE,
)
_TITLE_TRAILING_PAREN_SCORE_RE = re.compile(
    rf"[（(\[【]\s*(?:(?:本项|满分|分值|最高|标准分|配分|赋分|总计)\s*[：:为]?\s*)?(\d+(?:\.\d+)?)\s*分{_NON_SCORE_FEN_FOLLOW}\s*[）)\]】]\s*[。.;；]?\s*$"
)
_EXPLICIT_MAX_SCORE_ANCHOR_RE = re.compile(
    rf"(?:本项(?:满分|标准分|配分|赋分|分值|最高(?:(?:可)?得)?)?|满分(?:为)?|最高(?:分(?:为)?|(?:可)?得|不超过|为)?|最多(?:(?:可)?得)?|上限(?:为)?|分值(?:为)?|总计(?:最高)?|标准分(?:为)?|配分(?:为)?|赋分(?:为)?|基准分(?:为)?|基础分(?:为)?|封顶(?:为)?|限得|累计(?:最高)?不超过|合计(?:最高)?不超过|共计(?:最高)?)\s*[：:为]?\s*(\d+(?:\.\d+)?)\s*分{_NON_SCORE_FEN_FOLLOW}"
)
_SUFFIX_CAP_SCORE_RE = re.compile(
    rf"(\d+(?:\.\d+)?)\s*分{_NON_SCORE_FEN_FOLLOW}\s*封顶"
)
_EXPLICIT_COLON_SCORE_ANCHOR_RE = re.compile(
    r"(?:本项(?:满分|标准分|配分|赋分|分值)|满分|标准分|配分|赋分|分值)\s*[：:]\s*(?:\d+(?:\.\d+)?\s*[-~～至—]+\s*)?(\d+(?:\.\d+)?)(?!\d|\.\d|\s*[%％])"
)
_ZERO_RANGE_SCORE_RE = re.compile(
    rf"(?:^|[：:，,；;\s（(\[【]|得|计|赋)\s*0(?:\.0+)?\s*[-~～至—]+\s*(\d+(?:\.\d+)?)\s*分{_NON_SCORE_FEN_FOLLOW}"
)
_LEADING_SCORE_DECL_RE = re.compile(
    rf"^\s*(\d+(?:\.\d+)?)\s*分{_NON_SCORE_FEN_FOLLOW}\s*[，,。；;：:]"
)
_LEADING_BASE_SCORE_RE = re.compile(
    rf"(?:得|计|赋|为)\s*(\d+(?:\.\d+)?)(?:\s*[-~～至—]+\s*(\d+(?:\.\d+)?))?\s*分{_NON_SCORE_FEN_FOLLOW}"
)
_FIRST_PER_OR_DEDUCT_RE = re.compile(r"[每扣]")
_MULTI_TIER_SCORE_RE = re.compile(
    rf"(?:优|良|中|差|一般|好|较差|第一档|第二档|第三档|第四档|一档|二档|三档|四档)[^0-9\n]{{0,12}}?(?:得|计|赋|[（(\[【])?\s*(?:\d+(?:\.\d+)?\s*[-~～至—]+\s*)?(\d+(?:\.\d+)?)\s*分{_NON_SCORE_FEN_FOLLOW}"
)
_GENERIC_AWARD_SCORE_RE = re.compile(
    rf"(?:得|计|赋)\s*(\d+(?:\.\d+)?)(?:\s*[-~～至—]+\s*(\d+(?:\.\d+)?))?\s*分{_NON_SCORE_FEN_FOLLOW}"
)
_GENERIC_RANGE_SCORE_RE = re.compile(
    rf"(\d+(?:\.\d+)?)\s*[-~～至—]+\s*(\d+(?:\.\d+)?)\s*分{_NON_SCORE_FEN_FOLLOW}"
)
_ANY_FEN_SCORE_RE = re.compile(rf"(\d+(?:\.\d+)?)\s*分{_NON_SCORE_FEN_FOLLOW}")
_LOW_TIER_PREFIX_RE = re.compile(
    r"(?:差|较差|一般|不满足|不符合|第三档|第四档|三档|四档|末档|最低档)[^0-9\n]{0,8}$"
)
_INCREMENTAL_DEDUCT_CHARS: tuple[str, ...] = ("每", "扣", "加")

# 管道表格分值匹配辅助正则
_TABLE_SEP_CELL_RE = re.compile(r"^[:\-\s=]+$")
_TABLE_PURE_INT_RE = re.compile(r"^\s*\d+\s*$")
_TABLE_SCORE_CELL_RE = re.compile(r"^\s*(\d+(?:\.\d+)?)\s*分?\s*$")
_TABLE_PAGE_BRIDGE_RE = re.compile(
    r"^(?:\[\[(?:P|DOC):[^\]]+\]\]|\[(?:文件：|第\s*\d+)[^\]]*\])$"
)
_SCORING_COL_PRIMARY_HEADER_RE = re.compile(r"分值|标准分|满分|配分|赋分|分数|得分|分项分")
_SCORING_COL_WEIGHT_HEADER_RE = re.compile(r"权重")
_SCORING_NAME_COL_HEADER_RE = re.compile(
    r"评分项|评审项|评审因素|评分因素|评审项目|评分项目|评审内容|评分内容|考核内容|评审指标|评分指标|子项|细项|指标"
)
_NON_SCORING_HEADER_RE = re.compile(
    r"数量|单价|合价|总价|型号|规格|品牌|偏离|响应情况|页码|联系方式|地址|投标人名称|交货期"
)
_TABLE_SUMMARY_ROW_RE = re.compile(r"^(?:总分|总计|合计|小计|汇总|满分|总合计)$|(?:小计|合计|总计)$")
_BROAD_CATEGORY_CELL_RE = re.compile(
    r"^(?:技术|商务|价格|报价|服务|资信|业绩|综合|主观|客观)(?:部分|评审|评分|分|项|类|指标)?$"
)
_TABLE_NAME_PREFIX_RE = re.compile(
    r"^(?:(?:第[一二三四五六七八九十百零\d]+[章节部分款条项])|"
    r"(?:[一二三四五六七八九十百零]+[、.．])|"
    r"(?:[（(][一二三四五六七八九十百零\d]+[）)])|"
    r"(?:\d+(?:\.\d+)*[、.．)\s]))+"
)
_TABLE_NAME_PUNCT_RE = re.compile(r"[\s:：、.．,，;；\-—()（）【】\[\]《》/·•*`_<>]+")
_MD_BR_RE = re.compile(r"<br\s*/?>", re.IGNORECASE)


def _norm_table_item_name(text: str) -> str:
    """将评分项或表格单元格名称归一化为紧凑核心串，便于跨格式比对。"""
    s = _MD_BR_RE.sub(" ", str(text or "")).strip()
    if not s:
        return ""
    s = _TITLE_TRAILING_PAREN_SCORE_RE.sub("", s).strip()
    s = _TABLE_NAME_PREFIX_RE.sub("", s).strip() or s
    return _TABLE_NAME_PUNCT_RE.sub("", s).lower()


def _extract_table_core_bigrams(norm_text: str) -> set[str]:
    if len(norm_text) < 2:
        return set()
    return {norm_text[i : i + 2] for i in range(len(norm_text) - 1)}


def _score_table_name_match(query_name: str, cell_text: str) -> float:
    """对评分项名称与表格单元格文本做确定性相似度打分（0 表示不命中）。"""
    q_norm = _norm_table_item_name(query_name)
    c_norm = _norm_table_item_name(cell_text)
    if not q_norm or not c_norm:
        return 0.0
    if _TABLE_SUMMARY_ROW_RE.search(c_norm):
        return 0.0

    # 1) 归一化完全一致
    if q_norm == c_norm and len(q_norm) >= 2:
        return 100.0

    # 2) 核心子串包含（过滤过短停用词与宽泛大类标题误匹配）
    if q_norm in c_norm or c_norm in q_norm:
        shorter = q_norm if len(q_norm) <= len(c_norm) else c_norm
        longer = c_norm if len(q_norm) <= len(c_norm) else q_norm
        ratio = len(shorter) / max(len(longer), 1)
        if len(shorter) >= 2 and shorter not in _STOP_WORDS:
            if c_norm == shorter and _BROAD_CATEGORY_CELL_RE.fullmatch(c_norm) and ratio < 0.7:
                return 0.0
            if len(shorter) == 2 and ratio >= 0.5:
                return 70.0 + 25.0 * ratio
            if len(shorter) >= 3 and (ratio >= 0.35 or len(shorter) >= 4):
                return 70.0 + 25.0 * ratio

    # 3) 双字词组 Dice 重合（容忍前缀/修饰词差异，如“拟派项目团队配置” vs “项目团队配置”）
    if len(q_norm) >= 4 and len(c_norm) >= 4:
        if _BROAD_CATEGORY_CELL_RE.fullmatch(c_norm):
            return 0.0
        q_bg = _extract_table_core_bigrams(q_norm)
        c_bg = _extract_table_core_bigrams(c_norm)
        overlap = len(q_bg & c_bg)
        if overlap >= 2:
            dice = (2.0 * overlap) / max(len(q_bg) + len(c_bg), 1)
            if dice >= 0.62:
                return 50.0 + 19.0 * dice

    return 0.0


def _split_pipe_cells(line: str) -> list[str]:
    s = line.strip()
    if "|" not in s:
        return []
    inner = s
    if inner.startswith("|"):
        inner = inner[1:]
    if inner.endswith("|"):
        inner = inner[:-1]
    return [c.strip() for c in inner.split("|")]


def _is_separator_row(cells: list[str]) -> bool:
    if not cells:
        return True
    non_empty = [c for c in cells if c]
    if not non_empty:
        return True
    return all(bool(_TABLE_SEP_CELL_RE.fullmatch(c)) for c in non_empty)


def _parse_table_score_cell(
    cell: str,
    *,
    allow_range: bool = True,
    allow_text_anchor: bool = False,
) -> float:
    """解析表格分值单元格，严格忽略纯百分比（如 30%）并约束在 (0, 100]。"""
    s = _MD_BR_RE.sub(" ", str(cell or "")).replace("**", "").strip()
    if not s:
        return 0.0
    if ("%" in s or "％" in s) and "分" not in s:
        return 0.0
    m_pure = _TABLE_SCORE_CELL_RE.match(s)
    if m_pure:
        val = float(m_pure.group(1))
        return round(val, 2) if 0 < val <= 100 else 0.0
    if allow_range:
        m_rng = _SIMPLE_SCORE_RANGE_RE.match(s)
        if m_rng:
            hi = max(float(m_rng.group(1)), float(m_rng.group(2)))
            return round(hi, 2) if 0 < hi <= 100 else 0.0
    if allow_text_anchor and "分" in s:
        val = _extract_score_from_texts([s], [s])
        return round(val, 2) if 0 < val <= 100 else 0.0
    return 0.0


def _extract_score_from_pipe_quote(
    quote: str,
    item_name: str,
    seq: Any = None,
    clause_no: str = "",
) -> float:
    """从 source.quote 管道表格行中提取当前评分项对应的纯数字分值列。"""
    if not quote or "|" not in quote:
        return 0.0
    clean_item = str(item_name or "").strip()
    if not clean_item:
        return 0.0

    pipe_lines = [ln.strip() for ln in quote.splitlines() if ln.strip().count("|") >= 2]
    if not pipe_lines:
        return 0.0

    # 若 quote 含表头+数据行（>= 2 行），优先复用确定性表格匹配器
    if len(pipe_lines) >= 2:
        table_hit = recover_scores_from_tender_text(
            [{"idx": 1, "item_name": clean_item, "score": 0}],
            quote,
        )
        if 1 in table_hit and 0 < table_hit[1] <= 100:
            return round(table_hit[1], 2)

    seq_tokens: set[str] = set()
    for raw_seq in (seq, clause_no):
        s_tok = str(raw_seq or "").strip()
        if s_tok:
            seq_tokens.add(s_tok)

    for ln in pipe_lines:
        cells = _split_pipe_cells(ln)
        if len(cells) < 3 or _is_separator_row(cells):
            continue

        best_title_col: int | None = None
        best_title_score = 0.0
        for c_idx, cell in enumerate(cells):
            sc = _score_table_name_match(clean_item, cell)
            if sc > best_title_score:
                best_title_score = sc
                best_title_col = c_idx

        if best_title_col is None:
            continue

        # 优先紧邻标题列右侧，其次右侧其他列，最后左侧非序号列
        cand_cols: list[int] = []
        if best_title_col + 1 < len(cells):
            cand_cols.append(best_title_col + 1)
        cand_cols.extend(range(best_title_col + 2, len(cells)))
        cand_cols.extend(range(0, best_title_col))

        for c_idx in cand_cols:
            raw_cell = _MD_BR_RE.sub(" ", cells[c_idx]).replace("**", "").strip()
            if not raw_cell:
                continue
            # 排除第 0 列纯整数序号（尤其是当标题在右侧或数值等于 seq/clause_no 时）
            if c_idx == 0 and _TABLE_PURE_INT_RE.match(raw_cell):
                continue
            if c_idx < best_title_col and raw_cell in seq_tokens and _TABLE_PURE_INT_RE.match(raw_cell):
                continue
            val = _parse_table_score_cell(raw_cell, allow_range=False, allow_text_anchor=False)
            if 0 < val <= 100:
                return val

    return 0.0


def recover_scores_from_tender_text(
    items: list[dict[str, Any]],
    tender_text: str,
) -> dict[int, float]:
    """确定性扫描招标原文中的 Markdown 管道评分表，为缺失分值的评分项恢复真实分值。

    返回 dict[key, score]：当条目含整数 `idx` 键时以 `idx` 为键，否则以条目列表 0-based 下标为键。
    """
    if not items or not tender_text or "|" not in tender_text:
        return {}

    pending: list[tuple[int, str, str, str]] = []
    for pos, item in enumerate(items):
        if not isinstance(item, dict):
            continue
        if coerce_score(item.get("score")) > 0:
            continue
        item_name = str(item.get("item_name") or item.get("item") or item.get("name") or "").strip()
        if not item_name:
            continue
        raw_idx = item.get("idx")
        key = raw_idx if (isinstance(raw_idx, int) and not isinstance(raw_idx, bool)) else pos
        criteria = str(
            item.get("criteria") or item.get("full_score_criteria") or item.get("description") or ""
        ).strip()
        category = str(item.get("category") or "").strip()
        pending.append((key, item_name, criteria, category))

    if not pending:
        return {}

    lines = tender_text.splitlines()
    n = len(lines)

    # 1) 扫描连续管道表格块（自动跨越分页标记 [[P:n]] / [文件：... | 第n页] 与单空行）
    table_blocks: list[list[list[str]]] = []
    cur_block: list[list[str]] = []

    def _flush_block() -> None:
        nonlocal cur_block
        if cur_block:
            table_blocks.append(cur_block)
            cur_block = []

    i = 0
    while i < n:
        st = lines[i].strip()
        if st.count("|") >= 2:
            cells = _split_pipe_cells(st)
            if len(cells) >= 3:
                cur_block.append(cells)
            else:
                _flush_block()
            i += 1
            continue

        # 跨分页标记或单空行时，若下一行仍为管道表格行且列数相容则桥接延续
        if cur_block and (not st or _TABLE_PAGE_BRIDGE_RE.match(st)):
            j = i + 1
            while j < n and (not lines[j].strip() or _TABLE_PAGE_BRIDGE_RE.match(lines[j].strip())):
                j += 1
            if j < n and lines[j].strip().count("|") >= 2:
                next_cells = _split_pipe_cells(lines[j].strip())
                if len(next_cells) >= 3 and abs(len(next_cells) - len(cur_block[-1])) <= 1:
                    i = j
                    continue
        _flush_block()
        i += 1
    _flush_block()

    if not table_blocks:
        return {}

    # 2) 解析各表格块为结构化候选行
    # 每条记录: (has_header, name_candidates, score_val, row_text)
    parsed_rows: list[tuple[bool, list[str], float, str]] = []
    # 供跨页断表复用的上一次评分表头映射: (col_count, sc_col, name_cols)
    last_scoring_header: tuple[int, int, list[int]] | None = None

    for block in table_blocks:
        # 查找前 3 个非分隔行中的表头
        header_idx: int | None = None
        sc_col: int | None = None
        name_cols: list[int] = []
        is_explicit_non_scoring = False

        non_sep_positions = [idx for idx, row in enumerate(block) if not _is_separator_row(row)]
        if not non_sep_positions:
            continue

        for probe_pos in non_sep_positions[:3]:
            row = block[probe_pos]
            primary_sc = [
                c_idx for c_idx, cell in enumerate(row)
                if _SCORING_COL_PRIMARY_HEADER_RE.search(cell)
            ]
            weight_sc = [
                c_idx for c_idx, cell in enumerate(row)
                if _SCORING_COL_WEIGHT_HEADER_RE.search(cell)
            ]
            cand_names = [
                c_idx for c_idx, cell in enumerate(row)
                if _SCORING_NAME_COL_HEADER_RE.search(cell)
            ]
            if primary_sc or weight_sc:
                header_idx = probe_pos
                sc_col = primary_sc[0] if primary_sc else weight_sc[0]
                name_cols = [c for c in cand_names if c != sc_col]
                break

        if header_idx is None:
            # 检查是否为显式非评分表（带 Markdown 分隔行且表头属于设备/报价/偏离/通讯等非评分表）
            first_idx = non_sep_positions[0]
            has_sep_after_first = (first_idx + 1 < len(block) and _is_separator_row(block[first_idx + 1]))
            if has_sep_after_first:
                header_joined = " ".join(block[first_idx])
                if _NON_SCORING_HEADER_RE.search(header_joined) or not any(
                    _parse_table_score_cell(c, allow_range=False) > 0 for c in block[first_idx]
                ):
                    is_explicit_non_scoring = True

        if is_explicit_non_scoring:
            last_scoring_header = None
            continue

        if header_idx is not None and sc_col is not None:
            data_rows = [
                r for r_idx, r in enumerate(block)
                if r_idx > header_idx and not _is_separator_row(r)
            ]
            # 若选中的权重列全是百分比（无有效正分值），跳过此列
            col_scores = [
                _parse_table_score_cell(r[sc_col], allow_range=True, allow_text_anchor=True)
                for r in data_rows
                if sc_col < len(r)
            ]
            if not any(v > 0 for v in col_scores):
                continue

            last_scoring_header = (len(block[header_idx]), sc_col, list(name_cols))
            for r in data_rows:
                if sc_col >= len(r):
                    continue
                val = _parse_table_score_cell(r[sc_col], allow_range=True, allow_text_anchor=True)
                if not (0 < val <= 100):
                    continue
                # 优先取表头识别出的名称列；若为空则回退同行非分值/非纯序号文本列
                cands: list[str] = []
                for nc in name_cols:
                    if nc < len(r) and r[nc].strip():
                        cands.append(r[nc].strip())
                if not cands:
                    for c_idx, cell in enumerate(r):
                        st_cell = cell.strip()
                        if not st_cell or c_idx == sc_col:
                            continue
                        if c_idx == 0 and _TABLE_PURE_INT_RE.match(st_cell):
                            continue
                        if _TABLE_SCORE_CELL_RE.match(st_cell):
                            continue
                        cands.append(st_cell)
                if cands:
                    parsed_rows.append((True, cands, val, " ".join(r)))
            continue

        # 无表头表格块：若列数与前一个评分表一致则沿用其列映射，否则按标题列右侧纯分值列解析
        data_rows = [r for r in block if not _is_separator_row(r)]
        if last_scoring_header is not None:
            hdr_cols, prev_sc_col, prev_name_cols = last_scoring_header
            if data_rows and len(data_rows[0]) == hdr_cols:
                for r in data_rows:
                    if prev_sc_col >= len(r):
                        continue
                    val = _parse_table_score_cell(r[prev_sc_col], allow_range=True, allow_text_anchor=True)
                    if not (0 < val <= 100):
                        continue
                    cands = [r[nc].strip() for nc in prev_name_cols if nc < len(r) and r[nc].strip()]
                    if not cands:
                        cands = [
                            cell.strip()
                            for c_idx, cell in enumerate(r)
                            if cell.strip()
                            and c_idx != prev_sc_col
                            and not (c_idx == 0 and _TABLE_PURE_INT_RE.match(cell.strip()))
                            and not _TABLE_SCORE_CELL_RE.match(cell.strip())
                        ]
                    if cands:
                        parsed_rows.append((True, cands, val, " ".join(r)))
                continue

        # 纯无表头块回退：逐行检查每个文本单元格与其紧邻右侧的纯分值列
        for r in data_rows:
            for c_idx in range(len(r) - 1):
                cell_text = r[c_idx].strip()
                if not cell_text or _TABLE_PURE_INT_RE.match(cell_text) or _TABLE_SCORE_CELL_RE.match(cell_text):
                    continue
                right_val = _parse_table_score_cell(r[c_idx + 1], allow_range=False, allow_text_anchor=False)
                if 0 < right_val <= 100:
                    parsed_rows.append((False, [cell_text], right_val, " ".join(r)))

    if not parsed_rows:
        return {}

    # 3) 对每个待补分条目选择最高置信度匹配行
    recovered: dict[int, float] = {}
    for key, item_name, criteria, category in pending:
        best_priority = 0.0
        best_val = 0.0
        crit_norm = _norm_table_item_name(criteria)[:24] if criteria else ""

        for has_header, name_cands, score_val, row_text in parsed_rows:
            row_best = 0.0
            for cand in name_cands:
                m_sc = _score_table_name_match(item_name, cand)
                if m_sc > row_best:
                    row_best = m_sc
            if row_best <= 0.0:
                continue

            priority = row_best + (10.0 if has_header else 0.0)
            if category and category != "未分类" and category in row_text:
                priority += 2.0
            if crit_norm and len(crit_norm) >= 4:
                row_norm = _norm_table_item_name(row_text)
                if crit_norm[:8] in row_norm:
                    priority += 3.0

            if priority > best_priority:
                best_priority = priority
                best_val = score_val

        if best_priority > 0.0 and 0 < best_val <= 100:
            recovered[key] = round(best_val, 2)

    return recovered


def _extract_max_generic_score(text: str) -> float:
    """从不含“每”字的非累加评判细则中提取所有“得X分 / X-Y分”的最大正分值（0 < val <= 100）。"""
    best = 0.0
    for m in _GENERIC_AWARD_SCORE_RE.finditer(text):
        v1 = float(m.group(1))
        v2 = float(m.group(2)) if m.group(2) else v1
        val = max(v1, v2)
        if 0 < val <= 100 and val > best:
            best = val
    for m in _GENERIC_RANGE_SCORE_RE.finditer(text):
        val = max(float(m.group(1)), float(m.group(2)))
        if 0 < val <= 100 and val > best:
            best = val
    return round(best, 2) if best > 0 else 0.0


def _extract_explicit_anchor_from_group(texts: list[str]) -> float:
    best_anchor = 0.0
    for text in texts:
        for regex in (_EXPLICIT_MAX_SCORE_ANCHOR_RE, _SUFFIX_CAP_SCORE_RE, _EXPLICIT_COLON_SCORE_ANCHOR_RE):
            for m in regex.finditer(text):
                val = float(m.group(1))
                if val > best_anchor:
                    best_anchor = val
    return round(best_anchor, 2) if best_anchor > 0 else 0.0


def _extract_score_from_texts(
    title_texts: list[str],
    criteria_texts: list[str],
    quote_texts: list[str] | None = None,
    *,
    item_name: str = "",
    seq: Any = None,
    clause_no: str = "",
) -> float:
    """从标题、评判细则与原文引用中按严格优先级提取本项满分，杜绝误提年限/人数/单次加扣分。"""
    q_texts = list(quote_texts or [])

    # 1) 标题末尾括号分值（如 "总体架构设计（10分）" -> 10.0）
    for text in title_texts:
        m = _TITLE_TRAILING_PAREN_SCORE_RE.search(text)
        if m:
            val = float(m.group(1))
            if val > 0:
                return round(val, 2)

    # 2) 标题/细则中的明确满分/标准分/配分/封顶/冒号分值锚点（优先于普通“得X分”）
    for group in (title_texts, criteria_texts):
        best_anchor = _extract_explicit_anchor_from_group(group)
        if best_anchor > 0:
            return best_anchor

    # 3) source.quote 管道表格行直接提取纯数字分值列（优先于原文引用中的泛文本）
    effective_item = item_name or (title_texts[0] if title_texts else "")
    for qt in q_texts:
        if "|" in qt:
            pipe_val = _extract_score_from_pipe_quote(
                qt,
                effective_item,
                seq=seq,
                clause_no=clause_no,
            )
            if pipe_val > 0:
                return pipe_val

    # 4) 原文引用中的明确满分/上限锚点
    if q_texts:
        best_q_anchor = _extract_explicit_anchor_from_group(q_texts)
        if best_q_anchor > 0:
            return best_q_anchor

    # 5) 评判细则 / 原文引用末尾括号分值（如 "每缺一项扣1分，扣完为止（5分）" -> 5.0）
    #    防止将多档位末尾低档如 "优（10分）；差（1分）" 误判为满分
    for text in criteria_texts + [t for t in q_texts if t not in criteria_texts]:
        m = _TITLE_TRAILING_PAREN_SCORE_RE.search(text)
        if m:
            val = float(m.group(1))
            if 0 < val <= 100:
                prefix = text[max(0, m.start() - 10) : m.start()]
                all_fen = [float(x.group(1)) for x in _ANY_FEN_SCORE_RE.finditer(text) if float(x.group(1)) <= 100]
                if not any(w in text for w in ("每", "扣")) and (
                    _LOW_TIER_PREFIX_RE.search(prefix) or (all_fen and max(all_fen) > val)
                ):
                    continue
                return round(val, 2)

    all_texts: list[str] = []
    for t in title_texts + criteria_texts + q_texts:
        if t and t not in all_texts:
            all_texts.append(t)

    # 6) 零起点分值区间上限（如 "（0-8分）" / "得0～5分" -> 8.0 / 5.0），避开多档位末尾低档（如 "一般得0-2分"）
    best_zero_range = 0.0
    for text in all_texts:
        tier_matches = list(_MULTI_TIER_SCORE_RE.finditer(text))
        generic_max = _extract_max_generic_score(text) if "每" not in text else 0.0
        for m in _ZERO_RANGE_SCORE_RE.finditer(text):
            val = float(m.group(1))
            if val <= 0:
                continue
            prefix = text[max(0, m.start() - 10) : m.start()]
            if len(tier_matches) >= 2 and _LOW_TIER_PREFIX_RE.search(prefix):
                continue
            if generic_max > val:
                continue
            if val > best_zero_range:
                best_zero_range = val
    if best_zero_range > 0:
        return round(best_zero_range, 2)

    # 7) 描述句首分值声明（如 "5分，方案科学合理..." -> 5.0）
    for text in criteria_texts + title_texts + q_texts:
        m = _LEADING_SCORE_DECL_RE.match(text)
        if m:
            val = float(m.group(1))
            if val > 0:
                return round(val, 2)

    # 8) 前导满分+扣分模式（如 "完全满足要求得10分，每有一项负偏离扣2分" -> 10.0）
    for text in criteria_texts + title_texts + q_texts:
        m_cut = _FIRST_PER_OR_DEDUCT_RE.search(text)
        if not m_cut or m_cut.start() == 0:
            continue
        prefix = text[: m_cut.start()]
        suffix = text[m_cut.start() :]
        # 若为无上限累加加分（含“加”而不含“扣/减”），前导值仅为底分而非满分
        if "扣" not in text and "减" not in text and "加" in suffix:
            continue
        lead_vals: list[float] = []
        for m in _LEADING_BASE_SCORE_RE.finditer(prefix):
            v1 = float(m.group(1))
            v2 = float(m.group(2)) if m.group(2) else v1
            val = max(v1, v2)
            if 0 < val <= 100:
                lead_vals.append(val)
        if lead_vals:
            return round(max(lead_vals), 2)

    # 9) 多档位并列取最高档（当未命中上述规则且不含“每/扣/加”等累加扣减词时）
    for text in all_texts:
        if any(w in text for w in _INCREMENTAL_DEDUCT_CHARS):
            continue
        tier_vals = [
            float(m.group(1))
            for m in _MULTI_TIER_SCORE_RE.finditer(text)
            if 0 < float(m.group(1)) <= 100
        ]
        if len(tier_vals) >= 2:
            return round(max(tier_vals), 2)

    # 10) 通用非累加“得X分 / X-Y分”提取（文本不含“每”字，严格要求带“分”字且 0 < val <= 100）
    for text in all_texts:
        if "每" in text:
            continue
        val = _extract_max_generic_score(text)
        if val > 0:
            return val

    return 0.0


def _parse_explicit_score_value(value: Any, *, is_weight_field: bool = False) -> float:
    """解析单个显式分值字段，仅返回正分值；weight/权重 为纯百分比且不含“分”时跳过。"""
    if isinstance(value, bool) or value is None:
        return 0.0
    if isinstance(value, (int, float)):
        val = float(value)
        return round(val, 2) if (math.isfinite(val) and val > 0) else 0.0
    if not isinstance(value, str):
        return 0.0
    s = value.strip()
    if not s:
        return 0.0

    has_pct = ("%" in s) or ("％" in s)
    has_fen = "分" in s
    if is_weight_field and has_pct and not has_fen:
        return 0.0

    m_pure = _PURE_SCORE_VAL_RE.match(s)
    if m_pure:
        val = float(m_pure.group(1))
        return round(val, 2) if val > 0 else 0.0

    m_range = _SIMPLE_SCORE_RANGE_RE.match(s)
    if m_range:
        hi = max(float(m_range.group(1)), float(m_range.group(2)))
        return round(hi, 2) if hi > 0 else 0.0

    anchored = _extract_score_from_texts([s], [s])
    if anchored > 0:
        return anchored

    if has_fen:
        if not any(w in s for w in _INCREMENTAL_DEDUCT_CHARS):
            m_fen = _ANY_FEN_SCORE_RE.search(s)
            if m_fen:
                val = float(m_fen.group(1))
                if val > 0:
                    return round(val, 2)
        return 0.0

    if not has_pct:
        val = coerce_score(s)
        if math.isfinite(val) and val > 0:
            return round(val, 2)
    return 0.0


def extract_scoring_item_score(raw: dict[str, Any] | str | None) -> float:
    """多源智能分值提取：按 显式分值字段 -> score_tiers 分档 -> 标题/细则/原文引用文本与表格行 顺序提取正满分。

    若 score 字段为 0 / 0.0 / None / ""，绝不提前短路返回 0.0，继续回退检查后续字段与文本。
    """
    if isinstance(raw, str):
        s = raw.strip()
        return _extract_score_from_texts([s], [s]) if s else 0.0
    if not isinstance(raw, dict):
        return 0.0

    # (a) 显式分值字段依次检查
    for field in _EXPLICIT_SCORE_FIELDS:
        if field not in raw:
            continue
        val = _parse_explicit_score_value(
            raw.get(field),
            is_weight_field=(field in _WEIGHT_SCORE_FIELDS),
        )
        if val > 0:
            return round(val, 2)

    # (b) score_tiers 分档数组取最高正分值
    tiers = raw.get("score_tiers")
    if isinstance(tiers, list) and tiers:
        best_tier = 0.0
        for tier in tiers:
            if not isinstance(tier, dict):
                continue
            rng = tier.get("range")
            if isinstance(rng, (list, tuple)):
                for elem in rng:
                    v = _parse_explicit_score_value(elem)
                    if v > best_tier:
                        best_tier = v
            elif rng is not None:
                v = _parse_explicit_score_value(rng)
                if v > best_tier:
                    best_tier = v
            for tier_key in ("max_score", "score"):
                if tier_key in tier:
                    v = _parse_explicit_score_value(tier.get(tier_key))
                    if v > best_tier:
                        best_tier = v
        if best_tier > 0:
            return round(best_tier, 2)

    # (c) 从标题、评判标准与原文引用（含 source.quote 管道表格行）精准提取本项满分
    title_texts: list[str] = []
    for key in ("item", "name"):
        v = raw.get(key)
        if isinstance(v, str):
            s = v.strip()
            if s and s not in title_texts:
                title_texts.append(s)

    criteria_texts: list[str] = []
    for key in ("criteria", "full_score_criteria", "description"):
        v = raw.get(key)
        if isinstance(v, str):
            s = v.strip()
            if s and s not in criteria_texts:
                criteria_texts.append(s)

    quote_texts: list[str] = []
    raw_sq = raw.get("source_quote")
    if isinstance(raw_sq, str) and raw_sq.strip():
        quote_texts.append(raw_sq.strip())
    raw_src = raw.get("source")
    if isinstance(raw_src, dict):
        src_q = raw_src.get("quote")
        if isinstance(src_q, str):
            sq = src_q.strip()
            if sq and sq not in quote_texts:
                quote_texts.append(sq)

    if title_texts or criteria_texts or quote_texts:
        val = _extract_score_from_texts(
            title_texts,
            criteria_texts,
            quote_texts,
            item_name=title_texts[0] if title_texts else "",
            seq=raw.get("seq"),
            clause_no=str(raw.get("clause_no") or "").strip(),
        )
        if val > 0:
            return round(val, 2)

    return 0.0


def _coerce_bool(value: Any, default: bool = False) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    if isinstance(value, str):
        low = value.strip().lower()
        if low in ("true", "1", "yes", "y", "是"):
            return True
        if low in ("false", "0", "no", "n", "否"):
            return False
    return default


def _is_heading_line(line: str) -> bool:
    s = line.strip()
    if not s or len(s) > 80:
        return False
    if "|" in s and s.count("|") >= 2:
        return False
    return bool(_HEADING_RE.match(s))


def _is_table_line(line: str) -> bool:
    s = line.strip()
    if not s:
        return False
    return s.count("|") >= 2 or s.count("\t") >= 2


def extract_starred_lines(
    text: str,
    context_lines: int = 2,
) -> list[dict[str, Any]]:
    """确定性扫描全书所有含 ★/▲/☆/△/※ 标记的参数/要求行，附带所在章节与上下文。"""
    if not text:
        return []

    lines = text.splitlines()
    hits: list[dict[str, Any]] = []
    current_section = ""

    for idx, raw_line in enumerate(lines):
        stripped = raw_line.strip()
        if not stripped:
            continue
        if _is_heading_line(stripped):
            current_section = stripped[:60]

        m = _STAR_MARKER_RE.search(stripped)
        if not m:
            continue

        marker = m.group(0)
        start = max(0, idx - context_lines)
        end = min(len(lines), idx + context_lines + 1)
        ctx_snippet = "\n".join(ln.strip() for ln in lines[start:end] if ln.strip())

        hits.append({
            "line_no": idx + 1,
            "marker": marker,
            "level": "star" if marker in ("★", "☆") else ("triangle" if marker in ("▲", "△") else "important"),
            "section": current_section,
            "line": stripped,
            "context": ctx_snippet,
        })

    return hits


def _split_into_blocks(
    lines: list[str],
    max_block_chars: int = 1200,
    max_table_chars: int = 2200,
) -> list[dict[str, Any]]:
    """按章节标题、表格连续块和自然段落将全文切分为带语义元信息的文本块。"""
    blocks: list[dict[str, Any]] = []
    n = len(lines)
    i = 0
    current_heading = ""

    while i < n:
        # 跳过前导空行
        if not lines[i].strip():
            i += 1
            continue

        # 1) 表格连续块保护：连续的含 | / \t 表格行聚拢成一个完整块（不超过 max_table_chars）
        if _is_table_line(lines[i]):
            start = i
            chars = 0
            header_line = lines[i]
            while i < n and (_is_table_line(lines[i]) or (not lines[i].strip() and i + 1 < n and _is_table_line(lines[i + 1]))):
                line_len = len(lines[i]) + 1
                if chars > 0 and chars + line_len > max_table_chars:
                    break
                chars += line_len
                i += 1
            block_text = "\n".join(lines[start:i])
            blocks.append({
                "index": len(blocks),
                "start": start,
                "end": i,
                "text": block_text,
                "heading": current_heading,
                "is_heading_start": False,
                "is_table": True,
                "has_star": bool(_STAR_MARKER_RE.search(block_text)),
                "table_header": header_line.strip()[:120],
            })
            continue

        # 2) 普通章节/段落块：遇到新的章节标题或表格开始时切分
        start = i
        chars = 0
        is_heading_start = False
        block_heading = current_heading

        if _is_heading_line(lines[i]):
            current_heading = lines[i].strip()[:80]
            block_heading = current_heading
            is_heading_start = True

        while i < n:
            line = lines[i]
            if i > start and _is_heading_line(line):
                break
            if i > start and _is_table_line(line):
                break
            line_len = len(line) + 1
            if chars > 0 and chars + line_len > max_block_chars:
                break
            chars += line_len
            i += 1

        block_text = "\n".join(lines[start:i]).strip("\n")
        if block_text.strip():
            blocks.append({
                "index": len(blocks),
                "start": start,
                "end": i,
                "text": block_text,
                "heading": block_heading,
                "is_heading_start": is_heading_start,
                "is_table": False,
                "has_star": bool(_STAR_MARKER_RE.search(block_text)),
            })

    return blocks


def _score_block(block: dict[str, Any], keywords: list[str]) -> float:
    """对单个文本块打分：去重关键词命中 + 章节标题加权 + 表格块保护 + ★/▲ 加分。"""
    if not keywords:
        return 0.0

    text = block["text"]
    text_lower = text.lower()
    heading_lower = (block.get("heading") or "").lower()

    distinct_hits = 0
    freq_bonus = 0.0
    heading_bonus = 0.0

    for kw in keywords:
        if not kw:
            continue
        kl = kw.lower()
        if kl in text_lower:
            distinct_hits += 1
            # 同一词多次出现只给封顶微加成，避免高频词垄断
            cnt = text_lower.count(kl)
            freq_bonus += min(cnt - 1, 4) * 0.6
        if heading_lower and kl in heading_lower:
            heading_bonus += 5.0

    if distinct_hits == 0 and heading_bonus == 0.0:
        return 0.0

    score = distinct_hits * 4.0 + freq_bonus + heading_bonus
    if block.get("is_table") and distinct_hits > 0:
        score += 4.5
    if block.get("is_heading_start") and distinct_hits > 0:
        score += 2.0
    if block.get("has_star"):
        score += 3.5
    return score


def _trim_block_for_budget(text: str, max_chars: int, preserve_starred: bool = False) -> str:
    """在单块超出剩余预算时，尽可能保留关键行（尤其是 ★/▲ 行）并控制长度。"""
    if max_chars <= 0:
        return ""
    if len(text) <= max_chars:
        return text

    if preserve_starred and _STAR_MARKER_RE.search(text):
        lines = text.splitlines()
        starred_idx = [i for i, ln in enumerate(lines) if _STAR_MARKER_RE.search(ln)]
        keep: set[int] = set()
        for idx in starred_idx:
            for j in range(max(0, idx - 1), min(len(lines), idx + 2)):
                keep.add(j)
        selected_lines = [lines[i] for i in sorted(keep)]
        joined = "\n".join(selected_lines)
        if len(joined) <= max_chars:
            return joined
        return joined[:max_chars]

    return text[:max_chars]


def _assemble_selected_blocks(
    blocks: list[dict[str, Any]],
    selected_indices: set[int],
    budget: int,
    extra_snippets: list[tuple[int, str]] | None = None,
) -> str:
    """按原文顺序合并选中块与附加片段，并严格保证总长 <= budget。"""
    ordered_items: list[tuple[int, int, str]] = []
    for idx in sorted(selected_indices):
        blk = blocks[idx]
        ordered_items.append((blk["start"], blk["end"], blk["text"]))

    if extra_snippets:
        for line_start, snippet in extra_snippets:
            ordered_items.append((line_start, line_start + 1, snippet))

    ordered_items.sort(key=lambda x: x[0])

    sep = "\n……\n"
    parts: list[str] = []
    prev_end = -1
    used = 0

    for start, end, text in ordered_items:
        if not text:
            continue
        joiner = "\n" if (prev_end >= 0 and start <= prev_end + 1) else (sep if parts else "")
        needed = len(joiner) + len(text)
        if used + needed > budget:
            remain = budget - used - len(joiner)
            if remain >= 80:
                trimmed = text[:remain]
                if joiner:
                    parts.append(joiner)
                parts.append(trimmed)
                used += len(joiner) + len(trimmed)
            break
        if joiner:
            parts.append(joiner)
        parts.append(text)
        used += needed
        prev_end = max(prev_end, end)

    return "".join(parts)


def select_relevant_passages(
    text: str,
    keywords: list[str],
    budget: int = 20000,
    include_starred: bool = False,
) -> str:
    """全书智能段落召回：按章节/段落/表格块打分，保留头部概况 + 高分块（可选强制保留全部 ★/▲ 行）。

    - 原文长度 <= budget 时直接返回全文，零损信息；
    - 严格按预算打包后再按原文顺序合并，杜绝“末尾被 [:budget] 裁掉”的问题。
    """
    if not text:
        return ""
    budget = max(500, int(budget))
    if len(text) <= budget:
        return text

    lines = text.splitlines()
    blocks = _split_into_blocks(lines)
    if not blocks:
        return text[:budget]

    # 清洗关键词并去重
    clean_kws: list[str] = []
    seen_kw: set[str] = set()
    for kw in keywords or []:
        s = str(kw).strip()
        if s and s.lower() not in seen_kw:
            seen_kw.add(s.lower())
            clean_kws.append(s)

    selected: set[int] = set()
    sep_cost = 5  # len("\n……\n")
    used = 0

    # 1) 保留头部概况（约 2500 字，受 budget 比例上限约束）
    head_limit = min(2500, max(600, int(budget * 0.22)))
    for blk in blocks:
        blk_len = len(blk["text"]) + (sep_cost if selected else 0)
        if used + blk_len <= head_limit:
            selected.add(blk["index"])
            used += blk_len
        else:
            if not selected:
                # 单个首块过长时截取头部作为概况
                blk["text"] = blk["text"][:head_limit]
                selected.add(blk["index"])
                used += len(blk["text"])
            break

    # 2) include_starred=True：强制优先保留全书所有含 ★/▲/☆/△/※ 的块（或紧凑行上下文）
    extra_snippets: list[tuple[int, str]] = []
    if include_starred:
        star_blocks = [b for b in blocks if b["has_star"] and b["index"] not in selected]
        total_star_chars = sum(len(b["text"]) + sep_cost for b in star_blocks)
        remain_for_star = budget - used

        if total_star_chars <= remain_for_star:
            for b in star_blocks:
                selected.add(b["index"])
                used += len(b["text"]) + sep_cost
        else:
            # 若整块合并超预算，逐行提取 ±1 行紧凑星标窗口，确保全书每一处 ★/▲ 都被召回
            starred_hits = extract_starred_lines(text, context_lines=1)
            merged_windows: list[list[int]] = []
            for hit in starred_hits:
                ln0 = hit["line_no"] - 1
                ws, we = max(0, ln0 - 1), min(len(lines), ln0 + 2)
                if merged_windows and ws <= merged_windows[-1][1]:
                    merged_windows[-1][1] = max(merged_windows[-1][1], we)
                else:
                    merged_windows.append([ws, we])
            for ws, we in merged_windows:
                # 避免与头部已选块重复
                if any(blocks[idx]["start"] <= ws and we <= blocks[idx]["end"] for idx in selected):
                    continue
                snippet = "\n".join(lines[ws:we]).strip()
                if not snippet:
                    continue
                if used + len(snippet) + sep_cost <= budget:
                    extra_snippets.append((ws, snippet))
                    used += len(snippet) + sep_cost
                else:
                    # 仅保留核心星标行本身
                    star_only = "\n".join(ln for ln in lines[ws:we] if _STAR_MARKER_RE.search(ln))
                    if star_only and used + len(star_only) + sep_cost <= budget:
                        extra_snippets.append((ws, star_only))
                        used += len(star_only) + sep_cost

    # 3) 对剩余块按关键词+标题+表格打分，高分优先纳入
    scored: list[tuple[float, int]] = []
    for blk in blocks:
        if blk["index"] in selected:
            continue
        sc = _score_block(blk, clean_kws)
        if sc > 0:
            scored.append((sc, blk["index"]))

    scored.sort(key=lambda x: (-x[0], x[1]))

    for _sc, idx in scored:
        blk = blocks[idx]
        cost = len(blk["text"]) + sep_cost
        if used + cost <= budget:
            selected.add(idx)
            used += cost
        elif budget - used >= 350 and len(blk["text"]) > budget - used:
            # 剩余预算还够塞进该高分块的有效前段
            blk["text"] = _trim_block_for_budget(blk["text"], budget - used - sep_cost, preserve_starred=include_starred)
            selected.add(idx)
            used += len(blk["text"]) + sep_cost
            break

    # 4) 兜底：若关键词几乎未命中，补充尾部块（防止落款/附表/末尾评分标准被完全遗漏）
    if len(scored) == 0 and used < budget - 400:
        for blk in reversed(blocks):
            if blk["index"] in selected:
                continue
            cost = len(blk["text"]) + sep_cost
            if used + cost <= budget:
                selected.add(blk["index"])
                used += cost
            if used >= budget - 300:
                break

    return _assemble_selected_blocks(blocks, selected, budget, extra_snippets=extra_snippets)


def extract_query_keywords(query_items: list[str], max_keywords: int = 80) -> list[str]:
    """从招标要求点/评分项列表提取高区分度核心词（含专业编号、数值指标与中文实词）。"""
    if not query_items:
        return []

    tokens: list[str] = []
    seen: set[str] = set()

    def _add(tok: str) -> None:
        t = tok.strip()
        if len(t) < 2 or len(t) > 24:
            return
        tl = t.lower()
        if tl in seen or t in _STOP_WORDS:
            return
        seen.add(tl)
        tokens.append(t)

    try:
        import jieba  # type: ignore
    except Exception:
        jieba = None

    for item in query_items:
        text = str(item or "").strip()
        if not text:
            continue

        # 1) 优先提取标准编号、证书代号、量化指标（如 ISO9001, CMMI5, 99.99%, 5000并发）
        for m in _CODE_TOKEN_RE.findall(text):
            _add(m)

        # 2) 中文分词
        if jieba is not None:
            for w in jieba.cut(text):
                w = w.strip()
                if len(w) >= 2 and not w.isdigit():
                    _add(w)
        else:
            for seg in _CJK_SEQ_RE.findall(text):
                if len(seg) <= 6:
                    _add(seg)
                else:
                    for j in range(0, len(seg) - 1, 2):
                        _add(seg[j : j + 4])

        if len(tokens) >= max_keywords:
            break

    return tokens[:max_keywords]


def match_bid_passages_for_items(
    bid_text: str,
    query_items: list[str],
    budget: int = 20000,
) -> str:
    """根据招标具体要求点/评分项列表，在整本投标文件中逐项召回对应响应段落。

    采用“头部投标概况 + 逐项轮询召回最优响应块 + 全局高分块填充”三阶段策略，
    确保即使投标书超过 10 万字，位于文末的偏离表、报价表、资质/业绩证明与售后承诺也能被准确召回。
    """
    if not bid_text:
        return ""
    budget = max(500, int(budget))
    if len(bid_text) <= budget:
        return bid_text

    lines = bid_text.splitlines()
    blocks = _split_into_blocks(lines, max_block_chars=1200, max_table_chars=2400)
    if not blocks:
        return bid_text[:budget]

    selected: set[int] = set()
    sep_cost = 5
    used = 0

    # Stage 0: 保留投标文件头部概况（约 2000 字：投标函、目录、总价承诺）
    head_limit = min(2000, max(500, int(budget * 0.16)))
    for blk in blocks:
        cost = len(blk["text"]) + (sep_cost if selected else 0)
        if used + cost <= head_limit:
            selected.add(blk["index"])
            used += cost
        else:
            if not selected:
                blk["text"] = blk["text"][:head_limit]
                selected.add(blk["index"])
                used += len(blk["text"])
            break

    # Stage 1: 逐项轮询，为每条招标要求/评分项召回整本投标书中最相关的响应块
    clean_items = [str(it).strip() for it in (query_items or []) if str(it or "").strip()]
    item_candidates: list[list[tuple[float, int]]] = []
    for item in clean_items[:40]:
        kws = extract_query_keywords([item], max_keywords=12)
        if not kws:
            continue
        cands: list[tuple[float, int]] = []
        for blk in blocks:
            sc = _score_block(blk, kws)
            if sc > 0:
                cands.append((sc, blk["index"]))
        cands.sort(key=lambda x: (-x[0], x[1]))
        if cands:
            item_candidates.append(cands[:3])

    # 轮询两轮：第1轮保证每一项至少拿到 Top-1 响应块，第2轮补充 Top-2 佐证块
    for round_idx in range(2):
        for cands in item_candidates:
            if round_idx >= len(cands):
                continue
            _sc, idx = cands[round_idx]
            if idx in selected:
                continue
            cost = len(blocks[idx]["text"]) + sep_cost
            if used + cost <= budget:
                selected.add(idx)
                used += cost

    # Stage 2: 全局关键词 + 投标关键锚点填充剩余预算
    pooled_kws = extract_query_keywords(clean_items, max_keywords=60)
    anchor_kws = [
        "投标函", "投标总价", "偏离表", "点对点", "技术参数", "响应",
        "资格证明", "资质证书", "业绩", "项目经理", "社保", "保证金",
        "投标有效期", "质保期", "售后服务", "承诺函", "签字", "盖章",
    ]
    all_kws = list(dict.fromkeys(pooled_kws + anchor_kws))

    remaining_scored: list[tuple[float, int]] = []
    for blk in blocks:
        if blk["index"] in selected:
            continue
        sc = _score_block(blk, all_kws)
        if sc > 0:
            remaining_scored.append((sc, blk["index"]))
    remaining_scored.sort(key=lambda x: (-x[0], x[1]))

    for _sc, idx in remaining_scored:
        cost = len(blocks[idx]["text"]) + sep_cost
        if used + cost <= budget:
            selected.add(idx)
            used += cost
        if used >= budget - 200:
            break

    # 若仍有大量富余且完全未命中关键词，补录尾部段落（常见为偏离表/承诺书/报价表）
    if not item_candidates and not remaining_scored and used < budget - 400:
        for blk in reversed(blocks):
            if blk["index"] in selected:
                continue
            cost = len(blk["text"]) + sep_cost
            if used + cost <= budget:
                selected.add(blk["index"])
                used += cost
            if used >= budget - 300:
                break

    return _assemble_selected_blocks(blocks, selected, budget)


def build_matrix_from_scoring_points(scoring_points: list[dict[str, Any]]) -> dict[str, Any]:
    """将 _key_points['scoring_points'] 转为标准评分矩阵结构（供 score-coverage / cross_check 复用）。"""
    if not isinstance(scoring_points, list) or not scoring_points:
        return {}

    rows: list[dict[str, Any]] = []
    for idx, sp in enumerate(scoring_points, start=1):
        if not isinstance(sp, dict):
            continue
        item_name = str(sp.get("item") or sp.get("name") or "").strip()
        if not item_name:
            continue
        score = extract_scoring_item_score(sp)
        explicit_max = _parse_explicit_score_value(sp.get("max_score"))
        max_score = explicit_max if explicit_max > 0 else score
        row_obj: dict[str, Any] = {
            "seq": idx,
            "id": str(sp.get("id") or f"SP-{idx:03d}"),
            "clause_no": str(sp.get("clause_no") or ""),
            "category": str(sp.get("category") or "未分类"),
            "item": item_name,
            "score": score,
            "max_score": max_score,
            "criteria": str(sp.get("full_score_criteria") or sp.get("criteria") or sp.get("description") or ""),
            "evidence_or_focus": str(sp.get("evidence_or_focus") or ""),
            "response_section": str(sp.get("suggested_section") or sp.get("response_section") or ""),
            "suggested_section": str(sp.get("suggested_section") or sp.get("response_section") or ""),
            "status": "pending",
        }
        if isinstance(sp.get("score_tiers"), list):
            row_obj["score_tiers"] = list(sp["score_tiers"])
        if sp.get("price_formula") is not None:
            row_obj["price_formula"] = str(sp.get("price_formula") or "")
        if "is_subjective" in sp:
            row_obj["is_subjective"] = _coerce_bool(sp["is_subjective"])
        if isinstance(sp.get("source"), dict):
            row_obj["source"] = dict(sp["source"])
        if isinstance(sp.get("source_quote"), str) and sp["source_quote"].strip():
            row_obj["source_quote"] = sp["source_quote"].strip()
        rows.append(row_obj)

    if not rows:
        return {}

    total_score = round(sum(r["score"] for r in rows), 2)
    category_scores: dict[str, float] = {}
    for r in rows:
        cat = r["category"] or "未分类"
        category_scores[cat] = round(category_scores.get(cat, 0.0) + r["score"], 2)

    return {
        "rows": rows,
        "total_score": total_score,
        "category_scores": category_scores,
        "row_count": len(rows),
        "source": "key_points",
    }


def _first_non_empty(d: dict[str, Any], *keys: str) -> Any:
    if not isinstance(d, dict):
        return None
    for k in keys:
        val = d.get(k)
        if val is not None and val != "" and val != [] and val != {}:
            return val
    return None


def _normalize_dq_clauses(
    key_points: dict[str, Any] | None,
    clean_dims: dict[str, Any],
) -> list[dict[str, Any]]:
    """统一合并 _key_points['qualification_redlines'](is_disqualification=True) 与 clean_dims['disqualification']。"""
    merged: list[dict[str, Any]] = []
    seen_texts: set[str] = set()

    def _add_clause(
        content: str,
        clause_id: str = "",
        clause_no: str = "",
        category: str = "废标红线",
        evidence_required: str = "",
        consequence: str = "废标/无效标",
        severity: str = "critical",
        source: dict[str, Any] | None = None,
    ) -> None:
        text = str(content or "").strip()
        if not text:
            return
        norm_key = re.sub(r"\s+", "", text)[:60]
        if norm_key in seen_texts:
            return
        seen_texts.add(norm_key)
        entry: dict[str, Any] = {
            "id": clause_id or f"DQ-{len(merged) + 1:03d}",
            "clause_no": str(clause_no or "").strip(),
            "category": str(category or "废标红线").strip(),
            "content": text,
            "evidence_required": str(evidence_required or "").strip(),
            "consequence": str(consequence or "").strip(),
            "severity": severity if severity in ("critical", "warning") else "critical",
        }
        if isinstance(source, dict):
            entry["source"] = dict(source)
        merged.append(entry)

    # 1) 优先从 _key_points['qualification_redlines'] 提取废标红线
    if isinstance(key_points, dict):
        redlines = key_points.get("qualification_redlines")
        if isinstance(redlines, list):
            for item in redlines:
                if not isinstance(item, dict):
                    continue
                is_dq = item.get("is_disqualification")
                cat = str(item.get("category") or "")
                conseq = str(item.get("consequence") or "")
                req = str(item.get("requirement") or item.get("content") or "")
                if is_dq is True or (
                    is_dq is None and any(w in (cat + conseq + req) for w in ("废标", "无效", "否决", "淘汰"))
                ):
                    _add_clause(
                        content=req,
                        clause_id=str(item.get("id") or ""),
                        clause_no=str(item.get("clause_no") or ""),
                        category=cat or "废标红线",
                        evidence_required=str(item.get("evidence_required") or ""),
                        consequence=conseq or "废标/无效标",
                        severity="critical",
                        source=item.get("source") if isinstance(item.get("source"), dict) else None,
                    )

    # 2) 兼容 15 维度 clean_dims['disqualification']（中英文键名、字符串列表、对象列表）
    dq_dim = clean_dims.get("disqualification")
    if isinstance(dq_dim, dict) and not dq_dim.get("error"):
        raw_sources = [
            dq_dim.get("disqualification_clauses"),
            dq_dim.get("clauses"),
            dq_dim.get("废标条款"),
            dq_dim.get("non_compliance_will_be_disqualified"),
            dq_dim.get("substantive_requirements"),
            dq_dim.get("mandatory_conditions"),
        ]
        for raw in raw_sources:
            if not raw:
                continue
            if isinstance(raw, str):
                for line in raw.splitlines():
                    line = line.strip(" -•·\t")
                    if len(line) >= 4:
                        _add_clause(content=line)
            elif isinstance(raw, list):
                for entry in raw:
                    if isinstance(entry, str):
                        _add_clause(content=entry)
                    elif isinstance(entry, dict):
                        content = _first_non_empty(
                            entry, "description", "content", "requirement", "clause", "条款内容", "描述"
                        )
                        if content:
                            _add_clause(
                                content=str(content),
                                clause_id=str(entry.get("id") or ""),
                                clause_no=str(
                                    _first_non_empty(entry, "clause_number", "clause_no", "条款号") or ""
                                ),
                                category=str(entry.get("category") or "废标红线"),
                                severity=str(entry.get("severity") or "critical"),
                            )

    return merged


def _normalize_mandatory_technical(
    key_points: dict[str, Any] | None,
    clean_dims: dict[str, Any],
) -> list[dict[str, Any]]:
    """统一提取技术/服务强制与重要参数（优先 _key_points['mandatory_technical']，兼容旧 dimensions['technical']）。"""
    items: list[dict[str, Any]] = []
    seen: set[str] = set()

    def _add(entry: dict[str, Any]) -> None:
        req = str(entry.get("requirement") or "").strip()
        if not req:
            return
        k = re.sub(r"\s+", "", req)[:60]
        if k in seen:
            return
        seen.add(k)
        items.append(entry)

    if isinstance(key_points, dict) and isinstance(key_points.get("mandatory_technical"), list):
        for idx, mt in enumerate(key_points["mandatory_technical"], start=1):
            if not isinstance(mt, dict):
                continue
            req = str(mt.get("requirement") or mt.get("content") or "").strip()
            if not req:
                continue
            marker = str(mt.get("marker") or "").strip()
            level = str(mt.get("level") or ("star" if "★" in (marker + req) else "triangle" if "▲" in (marker + req) else "normal"))
            mt_entry: dict[str, Any] = {
                "id": str(mt.get("id") or f"TP-{idx:03d}"),
                "clause_no": str(mt.get("clause_no") or ""),
                "module": str(mt.get("module") or ""),
                "requirement": req,
                "level": level,
                "marker": marker or ("★" if level == "star" else "▲" if level == "triangle" else ""),
                "scope": str(mt.get("scope") or "technical"),
                "evidence_required": str(mt.get("evidence_required") or ""),
                "source_quote": str(mt.get("source_quote") or ""),
            }
            if isinstance(mt.get("source"), dict):
                mt_entry["source"] = dict(mt["source"])
            _add(mt_entry)

    tech_dim = clean_dims.get("technical")
    if isinstance(tech_dim, dict) and not tech_dim.get("error"):
        raw_params = _first_non_empty(tech_dim, "mandatory_params", "强制性参数", "technical_parameters", "技术参数")
        if isinstance(raw_params, list):
            for entry in raw_params:
                if isinstance(entry, str) and entry.strip():
                    s = entry.strip()
                    marker = "★" if "★" in s else ("▲" if "▲" in s else "")
                    _add({
                        "id": f"TP-{len(items) + 1:03d}",
                        "clause_no": "",
                        "module": "",
                        "requirement": s,
                        "level": "star" if marker == "★" else ("triangle" if marker == "▲" else "normal"),
                        "marker": marker,
                        "evidence_required": "",
                        "source_quote": s,
                    })
                elif isinstance(entry, dict):
                    req = str(_first_non_empty(entry, "requirement", "content", "description", "name") or "").strip()
                    if req:
                        marker = str(entry.get("marker") or ("★" if "★" in req else "▲" if "▲" in req else ""))
                        _add({
                            "id": str(entry.get("id") or f"TP-{len(items) + 1:03d}"),
                            "clause_no": str(entry.get("clause_no") or entry.get("clause_number") or ""),
                            "module": str(entry.get("module") or ""),
                            "requirement": req,
                            "level": "star" if marker == "★" else ("triangle" if marker == "▲" else "normal"),
                            "marker": marker,
                            "evidence_required": str(entry.get("evidence_required") or ""),
                            "source_quote": str(entry.get("source_quote") or ""),
                        })
        elif isinstance(raw_params, str):
            for ln in raw_params.splitlines():
                s = ln.strip(" -•·\t")
                if len(s) >= 4:
                    marker = "★" if "★" in s else ("▲" if "▲" in s else "")
                    _add({
                        "id": f"TP-{len(items) + 1:03d}",
                        "clause_no": "",
                        "module": "",
                        "requirement": s,
                        "level": "star" if marker == "★" else ("triangle" if marker == "▲" else "normal"),
                        "marker": marker,
                        "evidence_required": "",
                        "source_quote": s,
                    })

    return items


def _normalize_scoring_points(
    key_points: dict[str, Any] | None,
    scoring_matrix: Any,
    clean_dims: dict[str, Any],
) -> list[dict[str, Any]]:
    """统一提取评分细则项，优先级：_key_points['scoring_points'] -> scoring_matrix['rows'] -> clean_dims['scoring']。"""
    if isinstance(key_points, dict) and isinstance(key_points.get("scoring_points"), list) and key_points["scoring_points"]:
        out: list[dict[str, Any]] = []
        for idx, sp in enumerate(key_points["scoring_points"], start=1):
            if not isinstance(sp, dict):
                continue
            item = str(sp.get("item") or sp.get("name") or "").strip()
            if not item:
                continue
            score_v = extract_scoring_item_score(sp)
            explicit_max = _parse_explicit_score_value(sp.get("max_score"))
            max_score_v = explicit_max if explicit_max > 0 else score_v
            sp_entry: dict[str, Any] = {
                "id": str(sp.get("id") or f"SP-{idx:03d}"),
                "clause_no": str(sp.get("clause_no") or ""),
                "category": str(sp.get("category") or "未分类"),
                "item": item,
                "score": score_v,
                "max_score": max_score_v,
                "full_score_criteria": str(sp.get("full_score_criteria") or sp.get("criteria") or sp.get("description") or ""),
                "evidence_or_focus": str(sp.get("evidence_or_focus") or ""),
                "suggested_section": str(sp.get("suggested_section") or sp.get("response_section") or ""),
            }
            if isinstance(sp.get("score_tiers"), list):
                sp_entry["score_tiers"] = list(sp["score_tiers"])
            if sp.get("price_formula") is not None:
                sp_entry["price_formula"] = str(sp.get("price_formula") or "")
            if "is_subjective" in sp:
                sp_entry["is_subjective"] = _coerce_bool(sp["is_subjective"])
            if isinstance(sp.get("source"), dict):
                sp_entry["source"] = dict(sp["source"])
            if isinstance(sp.get("source_quote"), str) and sp["source_quote"].strip():
                sp_entry["source_quote"] = sp["source_quote"].strip()
            out.append(sp_entry)
        if out:
            return out

    if isinstance(scoring_matrix, dict):
        rows = scoring_matrix.get("rows") or scoring_matrix.get("items")
        if isinstance(rows, list) and rows:
            out = []
            for idx, r in enumerate(rows, start=1):
                if not isinstance(r, dict):
                    continue
                item = str(r.get("item") or r.get("name") or "").strip()
                if not item:
                    continue
                score_v = extract_scoring_item_score(r)
                explicit_max = _parse_explicit_score_value(r.get("max_score"))
                max_score_v = explicit_max if explicit_max > 0 else score_v
                row_entry: dict[str, Any] = {
                    "id": str(r.get("id") or f"SP-{idx:03d}"),
                    "clause_no": str(r.get("clause_no") or ""),
                    "category": str(r.get("category") or "未分类"),
                    "item": item,
                    "score": score_v,
                    "max_score": max_score_v,
                    "full_score_criteria": str(r.get("criteria") or r.get("full_score_criteria") or r.get("description") or ""),
                    "evidence_or_focus": str(r.get("evidence_or_focus") or ""),
                    "suggested_section": str(r.get("suggested_section") or r.get("response_section") or ""),
                }
                if isinstance(r.get("score_tiers"), list):
                    row_entry["score_tiers"] = list(r["score_tiers"])
                if r.get("price_formula") is not None:
                    row_entry["price_formula"] = str(r.get("price_formula") or "")
                if "is_subjective" in r:
                    row_entry["is_subjective"] = _coerce_bool(r["is_subjective"])
                if isinstance(r.get("source"), dict):
                    row_entry["source"] = dict(r["source"])
                if isinstance(r.get("source_quote"), str) and r["source_quote"].strip():
                    row_entry["source_quote"] = r["source_quote"].strip()
                out.append(row_entry)
            if out:
                return out

    scoring_dim = clean_dims.get("scoring")
    if isinstance(scoring_dim, dict) and not scoring_dim.get("error"):
        raw_items = _first_non_empty(scoring_dim, "scoring_items", "评分细则", "evaluation细则")
        if isinstance(raw_items, list):
            out = []
            for idx, r in enumerate(raw_items, start=1):
                if isinstance(r, dict):
                    item = str(_first_non_empty(r, "name", "item", "description") or "").strip()
                    if not item:
                        continue
                    score_v = extract_scoring_item_score(r)
                    explicit_max = _parse_explicit_score_value(r.get("max_score"))
                    max_score_v = explicit_max if explicit_max > 0 else score_v
                    dim_entry: dict[str, Any] = {
                        "id": f"SP-{idx:03d}",
                        "clause_no": str(r.get("clause_no") or ""),
                        "category": str(r.get("category") or "未分类"),
                        "item": item,
                        "score": score_v,
                        "max_score": max_score_v,
                        "full_score_criteria": str(r.get("description") or r.get("criteria") or ""),
                        "evidence_or_focus": str(r.get("evidence_or_focus") or ""),
                        "suggested_section": str(r.get("suggested_section") or r.get("response_section") or ""),
                    }
                    if isinstance(r.get("source"), dict):
                        dim_entry["source"] = dict(r["source"])
                    if isinstance(r.get("source_quote"), str) and r["source_quote"].strip():
                        dim_entry["source_quote"] = r["source_quote"].strip()
                    out.append(dim_entry)
                elif isinstance(r, str) and r.strip():
                    raw_text = r.strip()
                    score_v = extract_scoring_item_score({"name": raw_text, "description": raw_text})
                    out.append({
                        "id": f"SP-{idx:03d}",
                        "clause_no": "",
                        "category": "未分类",
                        "item": raw_text,
                        "score": score_v,
                        "max_score": score_v,
                        "full_score_criteria": "",
                        "evidence_or_focus": "",
                        "suggested_section": "",
                    })
            return out

    return []


def extract_analysis_context(analysis: Any) -> dict[str, Any]:
    """安全解析 Analysis 行，分离 clean_dims 与 _key_points，统一兼容中英文键名与金额单位转换。

    同时兼容三种模式：
    (A) Analysis 已含 dimensions["_key_points"]
    (B) 旧项目只有 15 维度 dimensions / scoring_matrix
    (C) analysis 为 None（上传检查模式）
    """
    if analysis is None:
        return {
            "has_analysis": False,
            "has_key_points": False,
            "clean_dims": {},
            "key_points": None,
            "project_info": {},
            "budget_display": "",
            "max_price_yuan": None,
            "bid_deadline": "",
            "disqualification_clauses": [],
            "mandatory_technical": [],
            "qualification_redlines": [],
            "scoring_points": [],
            "scoring_matrix": {},
            "commercial_contract": [],
            "submission_format": [],
            "risk_clarification": [],
            "sections": [],
            "document_structure": {},
            "format_spec": {},
        }

    if isinstance(analysis, dict):
        raw_dims = analysis.get("dimensions")
        raw_matrix = analysis.get("scoring_matrix")
        raw_risk = analysis.get("risk_flags")
        raw_sections = analysis.get("sections")
    else:
        raw_dims = getattr(analysis, "dimensions", None)
        raw_matrix = getattr(analysis, "scoring_matrix", None)
        raw_risk = getattr(analysis, "risk_flags", None)
        raw_sections = getattr(analysis, "sections", None)

    raw_dims = raw_dims if isinstance(raw_dims, dict) else {}
    raw_kp = raw_dims.get("_key_points")
    key_points = raw_kp if isinstance(raw_kp, dict) else None
    clean_dims = {k: v for k, v in raw_dims.items() if not str(k).startswith("_")}
    sections = [s for s in raw_sections if isinstance(s, dict)] if isinstance(raw_sections, list) else []
    raw_doc_struct = raw_dims.get("_document_structure")
    document_structure = raw_doc_struct if isinstance(raw_doc_struct, dict) else {}
    raw_fmt_spec = raw_dims.get("_format_spec")
    format_spec = raw_fmt_spec if isinstance(raw_fmt_spec, dict) else {}

    # 1) 项目概况
    proj_dim = clean_dims.get("project_info")
    proj_dim = proj_dim if isinstance(proj_dim, dict) and not proj_dim.get("error") else {}
    project_info = {
        "project_name": str(_first_non_empty(proj_dim, "project_name", "项目名称") or ""),
        "project_code": str(_first_non_empty(proj_dim, "project_code", "项目编号", "招标编号") or ""),
        "lot_no": str(_first_non_empty(proj_dim, "lot_no", "标段", "标段号", "包号", "分包号") or ""),
        "procurement_method": str(_first_non_empty(proj_dim, "procurement_method", "采购方式") or ""),
        "procurement_unit": str(_first_non_empty(proj_dim, "procurement_unit", "采购人", "招标人") or ""),
        "project_overview": str(_first_non_empty(proj_dim, "project_overview", "项目概况") or ""),
    }

    # 2) 预算与最高限价（优先 _key_points.commercial_contract 中的最高限价/预算，其次 project_info）
    budget_display = ""
    commercial_contract: list[dict[str, Any]] = []
    if key_points and isinstance(key_points.get("commercial_contract"), list):
        commercial_contract = [c for c in key_points["commercial_contract"] if isinstance(c, dict)]
        for cc in commercial_contract:
            topic = str(cc.get("topic") or "")
            val = str(cc.get("value") or cc.get("detail") or "").strip()
            if val and any(w in topic for w in ("最高限价", "控制价", "限价")):
                budget_display = val
                break
        if not budget_display:
            for cc in commercial_contract:
                topic = str(cc.get("topic") or "")
                val = str(cc.get("value") or cc.get("detail") or "").strip()
                if val and "预算" in topic:
                    budget_display = val
                    break

    if not budget_display:
        raw_budget = _first_non_empty(
            proj_dim, "max_price", "最高限价", "控制价", "budget_amount", "预算金额", "采购预算"
        )
        if raw_budget is not None:
            budget_display = str(raw_budget).strip()

    max_price_yuan = parse_budget_yuan(budget_display)
    project_info["budget_amount"] = budget_display

    # 3) 投标截止时间（兼容英文归一化键、中文键、opening 维度及 submission_format）
    timeline = clean_dims.get("timeline")
    timeline = timeline if isinstance(timeline, dict) and not timeline.get("error") else {}
    opening = clean_dims.get("opening")
    opening = opening if isinstance(opening, dict) and not opening.get("error") else {}

    bid_deadline = str(
        _first_non_empty(
            timeline,
            "bid_deadline",
            "submission_deadline",
            "投标截止日",
            "投标截止日期",
            "投标截止时间",
            "投标截止",
        )
        or _first_non_empty(
            opening,
            "submission_deadline",
            "投标截止时间",
            "opening_time",
            "开标时间",
        )
        or ""
    ).strip()

    submission_format: list[dict[str, Any]] = []
    if key_points and isinstance(key_points.get("submission_format"), list):
        submission_format = [sf for sf in key_points["submission_format"] if isinstance(sf, dict)]
        if not bid_deadline:
            for sf in submission_format:
                topic = str(sf.get("topic") or "")
                if any(w in topic for w in ("投标截止", "开标", "递交")):
                    cand = str(sf.get("deadline_or_location") or sf.get("requirement") or "").strip()
                    if cand:
                        bid_deadline = cand
                        break

    # 4) 废标条款、强制技术参数、资格红线、评分项、风险项
    disqualification_clauses = _normalize_dq_clauses(key_points, clean_dims)
    mandatory_technical = _normalize_mandatory_technical(key_points, clean_dims)
    qualification_redlines = (
        [q for q in key_points.get("qualification_redlines", []) if isinstance(q, dict)]
        if key_points and isinstance(key_points.get("qualification_redlines"), list)
        else []
    )
    scoring_matrix = raw_matrix if isinstance(raw_matrix, dict) else {}
    scoring_points = _normalize_scoring_points(key_points, scoring_matrix, clean_dims)
    if not scoring_matrix and scoring_points:
        scoring_matrix = build_matrix_from_scoring_points(scoring_points)

    risk_clarification: list[dict[str, Any]] = []
    if key_points and isinstance(key_points.get("risk_clarification"), list):
        risk_clarification = [r for r in key_points["risk_clarification"] if isinstance(r, dict)]
    elif isinstance(raw_risk, dict) and isinstance(raw_risk.get("risks"), list):
        risk_clarification = [r for r in raw_risk["risks"] if isinstance(r, dict)]

    has_analysis = bool(clean_dims or key_points or scoring_matrix)
    return {
        "has_analysis": has_analysis,
        "has_key_points": bool(key_points),
        "clean_dims": clean_dims,
        "key_points": key_points,
        "project_info": project_info,
        "budget_display": budget_display,
        "max_price_yuan": max_price_yuan,
        "bid_deadline": bid_deadline,
        "disqualification_clauses": disqualification_clauses,
        "mandatory_technical": mandatory_technical,
        "qualification_redlines": qualification_redlines,
        "scoring_points": scoring_points,
        "scoring_matrix": scoring_matrix,
        "commercial_contract": commercial_contract,
        "submission_format": submission_format,
        "risk_clarification": risk_clarification,
        "sections": sections,
        "document_structure": document_structure,
        "format_spec": format_spec,
    }
