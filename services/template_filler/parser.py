"""Word (.docx) 模板无损槽位解析器。

支持识别：
1. 内嵌表格键值表单（table_kv）：单组/多组键值（2/4/6列）、纵向合并分组标签、横向合并值格，
   严格以底层 `cell._tc` 元素对象去重，绝不把合并单元格误判为右侧空白值格。
2. 内嵌表格多行清单/响应表（table_row）：表头下方待填响应列（如招标需求项 -> 我方响应/参数值/偏离/备注）
   及空白多行清单（如同类项目业绩表、主要人员表、资质证书表、股东名册表）。
3. 段落与单元格内联占位（paragraph_blank / inline_placeholder）：
   连续下划线 `______`、日期下划线 `____年__月__日`、`{{...}}`、`【...】`、以及 `项目名称：   ` 尾部空白。
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from docx import Document
from docx.oxml.ns import qn
from docx.table import Table, _Cell
from docx.text.paragraph import Paragraph

from services.company_vault import PLACEHOLDER_SPECS
from services.template_filler.models import TemplateSlot

# ── 常量与正则 ────────────────────────────────────────────────────────

_PLACEHOLDER_KEY_TO_LABEL: dict[str, str] = {}
for _spec in PLACEHOLDER_SPECS:
    _PLACEHOLDER_KEY_TO_LABEL[_spec["key"]] = str(_spec["label"])
    for _alias in _spec.get("aliases") or []:
        _akey = _alias.strip("{}").strip()
        if _akey:
            _PLACEHOLDER_KEY_TO_LABEL[_akey] = str(_spec["label"])

# 纯空白/纯下划线/纯括号占位判定
_ONLY_BLANK_OR_LINE_RE = re.compile(
    r"^[\s\u3000\xa0_＿\-—–…\.·。、,，()（）\[\]【】/\\|]*$"
)
_WHOLE_MUSTACHE_RE = re.compile(r"^\{\{\s*([^{}\n]{1,80}?)\s*\}\}$")
_WHOLE_BRACKET_PLACEHOLDER_RE = re.compile(
    r"^[【\[\(（<《]\s*([^】\]\)）>》\n]{0,40}?)\s*[】\]\)）>》]$"
)
_WHOLE_PROMPT_TEXT_RE = re.compile(
    r"^(?:请填写|待填写|待补充|待补|此处填写|填写处|请填入|请在此填写|必填|选填|填写内容|填报内容)"
    r"[\s:：\-—]*[^\n]{0,30}$"
)

# 括号内属于注释而非占位符的前缀
_BRACKET_NOTE_PREFIXES: tuple[str, ...] = (
    "注",
    "备注",
    "说明",
    "提示",
    "重要提示",
    "附件",
    "格式",
    "第",
    "表",
    "例",
    "示例",
)
# 括号内视为可填充占位的关键词
_BRACKET_FILL_KEYWORDS: tuple[str, ...] = (
    "请填",
    "填写",
    "填入",
    "待补",
    "待填",
    "此处",
    "供应商",
    "投标人",
    "响应人",
    "企业名称",
    "公司名称",
    "单位名称",
    "项目名称",
    "项目编号",
    "法定代表人",
    "授权代表",
    "委托代理人",
    "身份证",
    "信用代码",
    "地址",
    "电话",
    "手机",
    "邮箱",
    "开户",
    "账号",
    "日期",
    "时间",
    "金额",
    "报价",
    "姓名",
    "职务",
    "盖章",
    "签字",
    "参数",
    "响应",
    "备注",
    "内容",
)

# 内联占位符模式
_INLINE_MUSTACHE_RE = re.compile(r"\{\{\s*([^{}\n]{1,80}?)\s*\}\}")
_INLINE_DATE_BLANK_RE = re.compile(
    r"(?:_{2,}|＿{2,})\s*年\s*(?:_{1,}|＿{1,})\s*月\s*(?:_{1,}|＿{1,})\s*日"
)
_INLINE_UNDERLINE_RE = re.compile(r"(?<![A-Za-z0-9])(?:_{3,}|＿{2,})(?![A-Za-z0-9])")
_INLINE_SHORT_COLON_UNDERLINE_RE = re.compile(
    r"[：:]\s*(_{2,}|＿{2,})(?![A-Za-z0-9])"
)
_INLINE_BRACKET_RE = re.compile(r"【\s*([^】\n]{0,40}?)\s*】")

# 段落末尾冒号留空（如 "项目名称：   "）
_TRAILING_COLON_BLANK_RE = re.compile(r"^([^\n：:]{2,28}?)\s*[：:][\s\u3000\xa0]*$")
_NON_FILL_INTRO_SUFFIXES: tuple[str, ...] = (
    "如下",
    "如下表",
    "如下所示",
    "说明",
    "注意事项",
    "注意",
    "提示",
    "包括",
    "包含",
    "条件",
    "要求",
    "清单",
    "目录",
    "附件",
    "备注",
    "承诺如下",
    "声明如下",
    "内容如下",
    "明细如下",
    "细则",
    "标准",
    "原则",
    "范围",
    "方式",
    "流程",
)

# 表格列表/响应表表头关键词
_INDEX_COL_HEADERS: frozenset[str] = frozenset({
    "序号",
    "编号",
    "项号",
    "号",
    "no",
    "no.",
    "id",
})
_RESPONSE_TABLE_HEADER_KEYWORDS: tuple[str, ...] = (
    "招标要求",
    "采购需求",
    "需求项",
    "需求内容",
    "技术要求",
    "技术指标",
    "指标名称",
    "参数名称",
    "参数要求",
    "功能要求",
    "检查项",
    "评审项",
    "评审因素",
    "评分项",
    "条款",
    "我方响应",
    "投标响应",
    "响应情况",
    "响应内容",
    "响应参数",
    "实际参数",
    "参数值",
    "实测值",
    "偏离情况",
    "偏离说明",
    "偏离",
    "是否满足",
    "是否响应",
    "应答",
    "备注",
    "证明材料",
    "响应说明",
    "应答说明",
)
_LIST_TABLE_HEADER_KEYWORDS: tuple[str, ...] = (
    "序号",
    "项目名称",
    "合同名称",
    "客户名称",
    "业主单位",
    "采购单位",
    "合同金额",
    "签约金额",
    "签订时间",
    "签订日期",
    "实施时间",
    "竣工时间",
    "验收时间",
    "姓名",
    "性别",
    "年龄",
    "学历",
    "专业",
    "职称",
    "职务",
    "岗位",
    "工作年限",
    "拟任职务",
    "证书名称",
    "资质名称",
    "证书编号",
    "资质等级",
    "发证机关",
    "发证日期",
    "有效期",
    "股东名称",
    "股东姓名",
    "股东类型",
    "持股比例",
    "出资比例",
    "认缴出资",
    "证件号码",
    "设备名称",
    "货物名称",
    "产品名称",
    "品牌",
    "型号",
    "规格",
    "数量",
    "单位",
    "单价",
    "合价",
    "总价",
    "报价",
)
_GENERIC_KV_2COL_HEADERS: tuple[tuple[str, str], ...] = (
    ("项目", "内容"),
    ("栏目", "内容"),
    ("字段", "内容"),
    ("名称", "内容"),
    ("基本项", "填报内容"),
    ("基本项", "内容"),
    ("项目", "填报内容"),
    ("事项", "内容"),
    ("指标", "值"),
)

# 单张表格全空行最大展开上限，防止畸形空表产生数百无意义槽位
MAX_EMPTY_LIST_ROWS = 30


# ── 内部网格数据结构 ──────────────────────────────────────────────────

@dataclass
class _CellInfo:
    tc_id: int
    cell: _Cell
    origin_row: int
    origin_col: int
    end_row: int
    end_col: int
    text: str
    paragraphs_text: list[str] = field(default_factory=list)

    @property
    def row_span(self) -> int:
        return self.end_row - self.origin_row + 1

    @property
    def col_span(self) -> int:
        return self.end_col - self.origin_col + 1


@dataclass
class _TableGrid:
    table_index: int
    n_rows: int
    n_cols: int
    cells_by_tc: dict[Any, _CellInfo]
    row_unique_cells: list[list[_CellInfo]]
    grid_matrix: list[list[_CellInfo]]


# ── 文本清洗与判定辅助函数 ────────────────────────────────────────────

def _normalize_whitespace(text: str) -> str:
    return re.sub(r"[\s\u3000\xa0]+", " ", (text or "")).strip()


def _clean_label_text(raw: str) -> str:
    """将原始标签格/前缀文本清洗为简洁清晰的语义标签。"""
    text = _normalize_whitespace(raw)
    text = text.strip("：:·•*※★☆")
    # 去掉末尾纯空白括号如 "投标人（   ）"
    text = re.sub(r"[（(]\s*[）)]$", "", text).strip()
    return text


def _is_index_header(text: str) -> bool:
    norm = _clean_label_text(text).lower().replace(" ", "")
    return norm in _INDEX_COL_HEADERS


def _is_bracket_placeholder_content(inner: str, *, preceded_by_colon: bool = False) -> bool:
    cleaned = _normalize_whitespace(inner)
    if not cleaned:
        return True
    if any(cleaned.startswith(prefix) for prefix in _BRACKET_NOTE_PREFIXES):
        # 例如 "【注：加盖公章】"、"【附件1】" 不是填空位
        if len(cleaned) > 2 or cleaned in ("注", "表", "例"):
            return False
    if preceded_by_colon and len(cleaned) <= 24:
        return True
    return any(kw in cleaned for kw in _BRACKET_FILL_KEYWORDS)


def _is_blank_or_placeholder_cell(text: str) -> tuple[bool, str]:
    """判断整个表格单元格是否属于待填空白格或整格占位提示。

    返回 `(is_target_blank, normalized_current_value)`。
    """
    raw = (text or "").strip()
    if not raw:
        return True, ""

    # 仅由空白、下划线、破折号、空括号等组成
    if _ONLY_BLANK_OR_LINE_RE.match(raw):
        return True, raw

    # 整格就是一个 {{...}} 占位符
    if _WHOLE_MUSTACHE_RE.match(raw):
        return True, raw

    # 整格是 "请填写..." / "待补..." 等提示语
    compact = _normalize_whitespace(raw)
    if _WHOLE_PROMPT_TEXT_RE.match(compact):
        return True, compact

    # 整格是 "【请填写...】" / "（必填）" 等括号占位
    m_br = _WHOLE_BRACKET_PLACEHOLDER_RE.match(compact)
    if m_br:
        inner = m_br.group(1)
        if _is_bracket_placeholder_content(inner, preceded_by_colon=False):
            return True, compact

    return False, raw


def _is_valid_kv_label(text: str) -> bool:
    """判断单元格文本是否适合作为键值表单的标签格。"""
    is_blank, _ = _is_blank_or_placeholder_cell(text)
    if is_blank:
        return False
    cleaned = _clean_label_text(text)
    if not cleaned:
        return False
    # 纯数字或纯序号不是字段标签
    if re.fullmatch(r"\d+(?:\.\d+)*", cleaned):
        return False
    # 超过 45 字的长说明段一般不是键值表单的标签
    if len(cleaned) > 45:
        return False
    # 含有完整句子标点且较长时排除
    if len(cleaned) > 25 and ("。" in cleaned or "；" in cleaned):
        return False
    return True


def _extract_cell_text(cell: _Cell) -> tuple[str, list[str]]:
    para_texts = [p.text or "" for p in cell.paragraphs]
    joined = "\n".join(para_texts).strip()
    return joined, para_texts


def _build_table_grid(table: Table, table_index: int) -> _TableGrid:
    """安全构建表格逻辑网格，严格以底层 `cell._tc` 元素对象识别横向/纵向合并单元格。"""
    cells_by_tc: dict[Any, _CellInfo] = {}
    row_unique_cells: list[list[_CellInfo]] = []
    grid_matrix: list[list[_CellInfo]] = []
    max_cols = 0

    for r_idx, row in enumerate(table.rows):
        row_cells = row.cells
        max_cols = max(max_cols, len(row_cells))
        row_matrix: list[_CellInfo] = []
        row_uniques: list[_CellInfo] = []
        seen_in_row: set[Any] = set()

        for c_idx, cell in enumerate(row_cells):
            tc_elem = cell._tc
            info = cells_by_tc.get(tc_elem)
            if info is None:
                text, para_texts = _extract_cell_text(cell)
                info = _CellInfo(
                    tc_id=len(cells_by_tc),
                    cell=cell,
                    origin_row=r_idx,
                    origin_col=c_idx,
                    end_row=r_idx,
                    end_col=c_idx,
                    text=text,
                    paragraphs_text=para_texts,
                )
                cells_by_tc[tc_elem] = info
            else:
                if r_idx > info.end_row:
                    info.end_row = r_idx
                if c_idx > info.end_col:
                    info.end_col = c_idx

            row_matrix.append(info)
            if tc_elem not in seen_in_row:
                seen_in_row.add(tc_elem)
                row_uniques.append(info)

        grid_matrix.append(row_matrix)
        row_unique_cells.append(row_uniques)

    return _TableGrid(
        table_index=table_index,
        n_rows=len(table.rows),
        n_cols=max_cols,
        cells_by_tc=cells_by_tc,
        row_unique_cells=row_unique_cells,
        grid_matrix=grid_matrix,
    )


def _text_has_inline_placeholder(text: str) -> bool:
    """快速判断单元格文本是否包含显式内联填空占位（下划线 / Mustache / 待填方括号）。"""
    if not text:
        return False
    if _INLINE_MUSTACHE_RE.search(text) or _INLINE_DATE_BLANK_RE.search(text):
        return True
    if _INLINE_UNDERLINE_RE.search(text) or _INLINE_SHORT_COLON_UNDERLINE_RE.search(text):
        return True
    for m in _INLINE_BRACKET_RE.finditer(text):
        before = text[: m.start()].rstrip()
        if _is_bracket_placeholder_content(
            m.group(1),
            preceded_by_colon=(before.endswith("：") or before.endswith(":")),
        ):
            return True
    return False


def _is_full_row_banner(row_uniques: list[_CellInfo]) -> bool:
    """整行合并为单个物理单元格（或只有1列）的非空纯标题/分组行（不含内联待填占位）。"""
    if len(row_uniques) != 1:
        return False
    raw = row_uniques[0].text
    is_blank, _ = _is_blank_or_placeholder_cell(raw)
    if is_blank:
        return False
    # 含内联填空位的整行合并格（如签字盖章栏 "法定代表人：____ 日期：____年__月__日"）不是标题横幅
    if _text_has_inline_placeholder(raw):
        return False
    return True


def _is_generic_2col_kv_header(col0: str, col1: str) -> bool:
    c0 = _clean_label_text(col0)
    c1 = _clean_label_text(col1)
    for h0, h1 in _GENERIC_KV_2COL_HEADERS:
        if c0 == h0 and c1 == h1:
            return True
    return False


def _header_keyword_score(texts: list[str]) -> tuple[int, int]:
    """返回 `(response_hits, list_hits)` 以识别响应表/多行清单表表头。"""
    resp_hits = 0
    list_hits = 0
    for raw in texts:
        cleaned = _clean_label_text(raw)
        if not cleaned:
            continue
        if any(kw in cleaned for kw in _RESPONSE_TABLE_HEADER_KEYWORDS):
            resp_hits += 1
        if any(kw in cleaned for kw in _LIST_TABLE_HEADER_KEYWORDS):
            list_hits += 1
    return resp_hits, list_hits


def _is_table_row_segment(
    grid: _TableGrid,
    start_row: int,
    end_row: int,
) -> tuple[bool, int, dict[int, str]]:
    """判断表格子区段 `[start_row, end_row)` 是否为 `table_row`（带列头的清单/响应表）。

    Returns:
        `(is_row_table, data_start_row, col_headers_by_col_idx)`
    """
    if end_row - start_row < 2:
        return False, start_row, {}

    first_uniques = grid.row_unique_cells[start_row]
    if len(first_uniques) < 2:
        return False, start_row, {}

    # 第一行作为列头行必须几乎全部非空（若有空白待填格则通常是 table_kv）
    non_blank_headers: list[str] = []
    blank_in_first = 0
    for cell_info in first_uniques:
        is_blank, _ = _is_blank_or_placeholder_cell(cell_info.text)
        if is_blank:
            blank_in_first += 1
        else:
            non_blank_headers.append(_clean_label_text(cell_info.text))

    if blank_in_first > 0 or len(non_blank_headers) < 2:
        return False, start_row, {}

    # 任何表头文字过长（>32字）通常不是列头
    if any(len(h) > 32 for h in non_blank_headers):
        return False, start_row, {}

    # 检查是否是两行复合表头（第1行存在横向合并且第2行在对应列有非空短子表头）
    header_rows_count = 1
    if (
        end_row - start_row >= 3
        and any(c.col_span > 1 for c in first_uniques)
        and len(grid.row_unique_cells[start_row + 1]) >= len(first_uniques)
    ):
        second_row_cells = grid.grid_matrix[start_row + 1]
        second_all_short_non_blank = True
        has_sub_header = False
        for c_idx, c_info in enumerate(second_row_cells):
            if c_info.origin_row == start_row:
                continue  # 纵向合并延续自第一行
            is_b, _ = _is_blank_or_placeholder_cell(c_info.text)
            if is_b or len(_clean_label_text(c_info.text)) > 24:
                second_all_short_non_blank = False
                break
            has_sub_header = True
        if second_all_short_non_blank and has_sub_header:
            header_rows_count = 2

    data_start = start_row + header_rows_count
    if data_start >= end_row:
        return False, start_row, {}

    # 构建列号 -> 列名映射
    col_headers: dict[int, str] = {}
    if header_rows_count == 1:
        for c_idx, c_info in enumerate(grid.grid_matrix[start_row]):
            col_headers[c_idx] = _clean_label_text(c_info.text)
    else:
        for c_idx in range(len(grid.grid_matrix[start_row])):
            top_text = _clean_label_text(grid.grid_matrix[start_row][c_idx].text)
            sub_info = (
                grid.grid_matrix[start_row + 1][c_idx]
                if c_idx < len(grid.grid_matrix[start_row + 1])
                else None
            )
            if sub_info is not None and sub_info.origin_row == start_row + 1:
                sub_text = _clean_label_text(sub_info.text)
                col_headers[c_idx] = f"{top_text} - {sub_text}" if (top_text and sub_text and top_text != sub_text) else (sub_text or top_text)
            else:
                col_headers[c_idx] = top_text

    # 针对 2 列表格的细粒度区分：
    # - [项目 | 内容] 下方是企业信息项 -> 属于 table_kv 键值表单（跳过该通用框头）
    # - [招标要求 | 我方响应] / [指标名称 | 参数值] -> 属于 table_row 响应表
    if len(first_uniques) == 2:
        h0, h1 = non_blank_headers[0], non_blank_headers[1]
        if _is_generic_2col_kv_header(h0, h1):
            return False, start_row, {}
        resp_hits, list_hits = _header_keyword_score(non_blank_headers)
        if resp_hits >= 1 or list_hits >= 2:
            return True, data_start, col_headers
        # 若下方行全空（空白双列清单），也视作 table_row
        data_rows_all_blank = True
        for r_idx in range(data_start, end_row):
            if any(not _is_blank_or_placeholder_cell(c.text)[0] for c in grid.row_unique_cells[r_idx]):
                data_rows_all_blank = False
                break
        if data_rows_all_blank:
            return True, data_start, col_headers
        return False, start_row, {}

    # 反校验：若数据行呈现多列键值交替形态（如 4/6 列 [标签1 | 空 | 标签2 | 空]），归回 table_kv
    if grid.n_cols >= 4:
        kv_like_rows = 0
        checked_rows = 0
        for r_idx in range(data_start, end_row):
            uniques = grid.row_unique_cells[r_idx]
            if len(uniques) >= 4 and len(uniques) % 2 == 0:
                checked_rows += 1
                is_alt = all(
                    (not _is_blank_or_placeholder_cell(uniques[k].text)[0])
                    and _is_blank_or_placeholder_cell(uniques[k + 1].text)[0]
                    for k in range(0, len(uniques), 2)
                )
                if is_alt:
                    kv_like_rows += 1
        if checked_rows > 0 and kv_like_rows == checked_rows:
            return False, start_row, {}

    # 3 列及以上的表格：
    # 判断是否命中响应表/清单表头特征，或首列为序号，或数据行有明显空白待填列
    header_texts_all = list(dict.fromkeys(h for h in col_headers.values() if h))
    resp_hits, list_hits = _header_keyword_score(header_texts_all)
    first_col_is_index = _is_index_header(col_headers.get(0, ""))

    if first_col_is_index or resp_hits >= 1 or list_hits >= 2:
        return True, data_start, col_headers

    # 如果首行全部非空（>=3列）且下方至少有1行包含2个以上空白格，也归为 table_row
    for r_idx in range(data_start, end_row):
        blanks = sum(1 for c in grid.row_unique_cells[r_idx] if _is_blank_or_placeholder_cell(c.text)[0])
        if blanks >= 2:
            return True, data_start, col_headers

    return False, start_row, {}


# ── 内联占位符解析 ────────────────────────────────────────────────────

def _infer_inline_label_from_context(
    full_text: str,
    span_start: int,
    span_end: int,
    pattern_kind: str,
    raw_inner: str,
) -> str:
    """结合占位符内部文本及左侧最近前缀推导语义标签。"""
    before = full_text[:span_start]
    after = full_text[span_end:]

    # 1. Mustache 已知占位符键优先
    if pattern_kind == "mustache":
        key = raw_inner.strip()
        if key in _PLACEHOLDER_KEY_TO_LABEL:
            return _PLACEHOLDER_KEY_TO_LABEL[key]
        if key:
            return _clean_label_text(key)

    # 2. 日期连写下划线
    if pattern_kind == "date_blank":
        # 提取前面最近的标签（如 "投标日期："、"签订日期："）
        m_pre = re.search(r"([^\n，,。；;、（）()]{1,20}?)\s*[：:]\s*$", before)
        if m_pre:
            return _clean_label_text(m_pre.group(1))
        return "日期"

    # 3. 方括号里明确写了字段名（如 【请填写供应商名称】 -> 供应商名称）
    if pattern_kind == "bracket":
        inner = _clean_label_text(raw_inner)
        stripped = re.sub(r"^(?:请填写|请填入|待补充|待补|待填|填写|填入|此处填写)[：:\s]*", "", inner).strip()
        if stripped and stripped not in ("内容", "信息"):
            return stripped

    # 4. 看紧邻左侧是否有 `标签：`
    m_colon = re.search(r"([^\n，,。；;、\t]{1,26}?)\s*[：:]\s*$", before)
    if m_colon:
        candidate = _clean_label_text(m_colon.group(1))
        # 若前缀包含多个空格分隔的独立短语，取最后一段
        if "  " in candidate:
            candidate = candidate.split("  ")[-1].strip()
        if candidate:
            return candidate

    # 5. 句中下划线语义推断（如 "兹委托____同志为我单位合法代理人"、"信用代码为____"）
    before_tail = _normalize_whitespace(before)[-28:]
    after_head = _normalize_whitespace(after)[:16]
    m_phrase = re.search(
        r"([一-龥A-Za-z0-9（）()]{2,18})(?:为|是|系|名称|号|码|地址|电话|日期)?$",
        before_tail,
    )
    # 针对常见公文句式给出清晰标签
    combined_local = f"{before_tail}____{after_head}"
    if "委托" in before_tail and ("同志" in after_head or "代理人" in after_head or "代表" in after_head):
        return "委托代理人姓名"
    if "法定代表人" in before_tail and "身份证" in combined_local:
        return "法定代表人身份证号"
    if ("代理人" in before_tail or "授权代表" in before_tail) and "身份证" in combined_local:
        return "授权代表身份证号"
    if "统一社会信用代码" in before_tail:
        return "统一社会信用代码"
    if "身份证" in before_tail:
        return "身份证号"
    if ("我单位" in before_tail or "我公司" in before_tail) and "名称" in before_tail:
        return "供应商全称"
    if "金额" in before_tail or "总价" in before_tail or "元" in after_head[:4]:
        return _clean_label_text(m_phrase.group(1)) if m_phrase else "金额"

    if m_phrase:
        cleaned = _clean_label_text(m_phrase.group(1))
        cleaned = re.sub(r"^(?:我公司|我单位|本单位|本公司|兹|现|特|为|的|由|向|在|于)", "", cleaned).strip()
        if len(cleaned) >= 2:
            return cleaned

    return "待填项"


def _extract_inline_slots_from_text(
    text: str,
    *,
    location: str,
    base_anchor: dict[str, Any],
    section_type: str,
    context_prefix: str = "",
) -> list[dict[str, Any]]:
    """从单个段落文本中抽取全部内联待填占位（按出现位置排序，无重叠）。"""
    if not text or not text.strip():
        return []

    raw_matches: list[tuple[int, int, str, str, str]] = []
    # 元组：(start, end, pattern_kind, raw_token, raw_inner)

    # 1. Mustache {{...}}
    for m in _INLINE_MUSTACHE_RE.finditer(text):
        raw_matches.append((m.start(), m.end(), "mustache", m.group(0), m.group(1)))

    # 2. 日期连写 ____年__月__日
    for m in _INLINE_DATE_BLANK_RE.finditer(text):
        raw_matches.append((m.start(), m.end(), "date_blank", m.group(0), ""))

    # 3. 通用连续下划线（>=3 或冒号后 >=2）
    for m in _INLINE_UNDERLINE_RE.finditer(text):
        raw_matches.append((m.start(), m.end(), "underline", m.group(0), ""))
    for m in _INLINE_SHORT_COLON_UNDERLINE_RE.finditer(text):
        raw_matches.append((m.start(1), m.end(1), "underline", m.group(1), ""))

    # 4. 方括号待填占位 【...】
    for m in _INLINE_BRACKET_RE.finditer(text):
        before_char = text[: m.start()].rstrip()
        preceded_by_colon = before_char.endswith("：") or before_char.endswith(":")
        if _is_bracket_placeholder_content(m.group(1), preceded_by_colon=preceded_by_colon):
            raw_matches.append((m.start(), m.end(), "bracket", m.group(0), m.group(1)))

    # 按起始位置排序并去除重叠区间（优先保留更早/更长的匹配，如 date_blank 覆盖单个 underline）
    raw_matches.sort(key=lambda item: (item[0], -(item[1] - item[0])))
    filtered: list[tuple[int, int, str, str, str]] = []
    last_end = -1
    for item in raw_matches:
        s, e, _, _, _ = item
        if s < last_end:
            continue
        filtered.append(item)
        last_end = e

    # 5. 若无上述任何显式内联占位，检查是否是 "项目名称：   " 型行尾留空
    if not filtered:
        m_trail = _TRAILING_COLON_BLANK_RE.match(text.strip())
        if m_trail:
            label_cand = _clean_label_text(m_trail.group(1))
            # 过滤纯章节引言/提示语
            if (
                2 <= len(label_cand) <= 24
                and not any(label_cand.endswith(suf) for suf in _NON_FILL_INTRO_SUFFIXES)
                and not re.match(r"^(?:第[一二三四五六七八九十\d]+[章节条款部分]|[一二三四五六七八九十]+、|\d+[.、])", label_cand)
            ):
                # 计算冒号在原文中的结束位置
                colon_pos = max(text.rfind("："), text.rfind(":"))
                if colon_pos >= 0:
                    filtered.append(
                        (
                            colon_pos + 1,
                            len(text),
                            "label_trailing_blank",
                            text[colon_pos + 1 :],
                            label_cand,
                        )
                    )

    if not filtered:
        return []

    results: list[dict[str, Any]] = []
    snippet_context = _normalize_whitespace(text)[:160]
    for match_idx, (s, e, pat_kind, raw_token, raw_inner) in enumerate(filtered):
        if pat_kind == "label_trailing_blank":
            label = raw_inner
        else:
            label = _infer_inline_label_from_context(text, s, e, pat_kind, raw_inner)
        if context_prefix and context_prefix not in label:
            full_label = f"{context_prefix} - {label}" if section_type == "inline_placeholder" else label
        else:
            full_label = label

        anchor = {
            **base_anchor,
            "pattern_kind": pat_kind,
            "match_index": match_idx,
            "span_start": s,
            "span_end": e,
            "raw_token": raw_token,
        }
        ctx_parts: list[str] = []
        if context_prefix:
            ctx_parts.append(f"所在位置: {context_prefix}")
        ctx_parts.append(f"原段落: {snippet_context}")

        results.append({
            "location": location,
            "section_type": "inline_placeholder"
            if pat_kind in ("mustache", "bracket") or base_anchor.get("kind") == "table_cell_inline"
            else section_type,
            "label": full_label,
            "current_value": raw_token.strip(),
            "context_hint": " | ".join(ctx_parts),
            "anchor": anchor,
        })
    return results


# ── 表格子区段解析（table_kv 与 table_row） ────────────────────────────

def _split_table_segments(grid: _TableGrid) -> list[tuple[str, int, int]]:
    """按整行合并标题行把复杂表格切分为若干 `(banner_title, start_row, end_row)` 子区段。"""
    segments: list[tuple[str, int, int]] = []
    current_title = ""
    seg_start: int | None = None

    for r_idx in range(grid.n_rows):
        uniques = grid.row_unique_cells[r_idx]
        if _is_full_row_banner(uniques):
            # 判断是否是纵向 KV（下一行也是单一空白物理格）
            is_vertical_kv_label = False
            if r_idx + 1 < grid.n_rows:
                next_uniques = grid.row_unique_cells[r_idx + 1]
                if (
                    len(next_uniques) == 1
                    and next_uniques[0].tc_id != uniques[0].tc_id
                    and _is_blank_or_placeholder_cell(next_uniques[0].text)[0]
                ):
                    is_vertical_kv_label = True
            if is_vertical_kv_label:
                if seg_start is None:
                    seg_start = r_idx
                continue

            if seg_start is not None and seg_start < r_idx:
                segments.append((current_title, seg_start, r_idx))
                seg_start = None
            current_title = _clean_label_text(uniques[0].text)
        else:
            if seg_start is None:
                seg_start = r_idx

    if seg_start is not None and seg_start < grid.n_rows:
        segments.append((current_title, seg_start, grid.n_rows))

    return segments


def _parse_table_row_segment(
    grid: _TableGrid,
    *,
    table_no: int,
    table_title: str,
    banner_title: str,
    data_start: int,
    end_row: int,
    col_headers: dict[int, str],
    consumed_tc_ids: set[int],
) -> list[dict[str, Any]]:
    """解析多行清单/响应表子区段。"""
    raw_slots: list[dict[str, Any]] = []
    effective_title = banner_title or table_title
    header_summary = ", ".join(dict.fromkeys(h for h in col_headers.values() if h))

    empty_row_counter = 0
    for data_idx, r_idx in enumerate(range(data_start, end_row), start=1):
        row_uniques = grid.row_unique_cells[r_idx]
        if not row_uniques:
            continue

        # 收集当前行已有（非空）的列信息，用来作为同行上下文提示和响应项主名称
        filled_cols_in_row: list[tuple[str, str]] = []
        business_filled_cols: list[tuple[str, str]] = []
        row_subject = ""
        row_has_any_non_index_value = False

        for cell_info in row_uniques:
            col_name = col_headers.get(cell_info.origin_col, f"第{cell_info.origin_col + 1}列")
            is_blank, _ = _is_blank_or_placeholder_cell(cell_info.text)
            if not is_blank:
                cleaned_val = _normalize_whitespace(cell_info.text)
                filled_cols_in_row.append((col_name, cleaned_val))
                if not _is_index_header(col_name):
                    row_has_any_non_index_value = True
                    business_filled_cols.append((col_name, cleaned_val))
                    if not row_subject:
                        row_subject = cleaned_val[:36]

        if not row_has_any_non_index_value:
            empty_row_counter += 1
            if empty_row_counter > MAX_EMPTY_LIST_ROWS:
                continue

        peer_summary = "; ".join(f"{k}={v[:60]}" for k, v in business_filled_cols)
        table_header_list = list(dict.fromkeys(h for h in col_headers.values() if h))

        for cell_info in row_uniques:
            # 跳过已被前序行绑定的纵向合并单元格
            if cell_info.tc_id in consumed_tc_ids:
                continue
            col_name = col_headers.get(cell_info.origin_col, f"第{cell_info.origin_col + 1}列")
            is_blank, cur_val = _is_blank_or_placeholder_cell(cell_info.text)

            if is_blank:
                # 跳过纯序号列（避免生成无意义的 "第1行 · 序号" 待填项）
                if _is_index_header(col_name):
                    continue
                consumed_tc_ids.add(cell_info.tc_id)

                if row_subject:
                    label = f"{row_subject} - {col_name}"
                elif effective_title:
                    label = f"{effective_title} 第{data_idx}行 · {col_name}"
                else:
                    label = f"表格{table_no} 第{data_idx}行 · {col_name}"

                ctx_parts = []
                if effective_title:
                    ctx_parts.append(f"表格: {effective_title}")
                ctx_parts.append(f"列: {col_name}")
                ctx_parts.append(f"数据行序号: {data_idx}")
                if peer_summary:
                    ctx_parts.append(f"同行信息: {peer_summary}")
                if header_summary:
                    ctx_parts.append(f"表头列: {header_summary}")

                raw_slots.append({
                    "location": f"表格{table_no} · 第{cell_info.origin_row + 1}行第{cell_info.origin_col + 1}列",
                    "section_type": "table_row",
                    "label": label,
                    "current_value": cur_val,
                    "context_hint": " | ".join(ctx_parts),
                    "anchor": {
                        "kind": "table_cell",
                        "table_index": grid.table_index,
                        "row_index": cell_info.origin_row,
                        "col_index": cell_info.origin_col,
                        "row_data_index": data_idx,
                        "col_header": col_name,
                        "table_title": effective_title,
                        "table_headers": table_header_list,
                        "has_row_subject": bool(row_subject),
                    },
                })
            else:
                # 非空单元格内若仍有显式内联占位（如 "____" / "{{...}}" / "【请填写】"）
                if cell_info.origin_row == r_idx:
                    consumed_tc_ids.add(cell_info.tc_id)
                    for p_idx, p_text in enumerate(cell_info.paragraphs_text):
                        raw_slots.extend(
                            _extract_inline_slots_from_text(
                                p_text,
                                location=f"表格{table_no} · 第{cell_info.origin_row + 1}行第{cell_info.origin_col + 1}列",
                                base_anchor={
                                    "kind": "table_cell_inline",
                                    "table_index": grid.table_index,
                                    "row_index": cell_info.origin_row,
                                    "col_index": cell_info.origin_col,
                                    "paragraph_index": p_idx,
                                },
                                section_type="inline_placeholder",
                                context_prefix=f"{row_subject or effective_title or col_name}".strip(),
                            )
                        )

    return raw_slots


def _parse_table_kv_segment(
    grid: _TableGrid,
    *,
    table_no: int,
    table_title: str,
    banner_title: str,
    start_row: int,
    end_row: int,
    consumed_tc_ids: set[int],
) -> list[dict[str, Any]]:
    """解析键值表单子区段（支持一行多组键值、纵向合并分组列、横向合并值格、纵向大框）。"""
    raw_slots: list[dict[str, Any]] = []
    effective_title = banner_title or table_title

    r_idx = start_row
    while r_idx < end_row:
        row_uniques = grid.row_unique_cells[r_idx]
        if not row_uniques:
            r_idx += 1
            continue

        # 若首行是通用 2 列键值框头（如 [项目 | 内容]），跳过该框头行
        if (
            r_idx == start_row
            and len(row_uniques) == 2
            and _is_generic_2col_kv_header(row_uniques[0].text, row_uniques[1].text)
        ):
            r_idx += 1
            continue

        # 特殊模式：纵向 KV（单物理格标签行 + 下一行单物理空白格）
        if (
            len(row_uniques) == 1
            and r_idx + 1 < end_row
            and len(grid.row_unique_cells[r_idx + 1]) == 1
        ):
            top_cell = row_uniques[0]
            bot_cell = grid.row_unique_cells[r_idx + 1][0]
            top_is_blank, _ = _is_blank_or_placeholder_cell(top_cell.text)
            bot_is_blank, bot_cur_val = _is_blank_or_placeholder_cell(bot_cell.text)
            if (
                not top_is_blank
                and bot_is_blank
                and bot_cell.tc_id != top_cell.tc_id
                and bot_cell.tc_id not in consumed_tc_ids
                and _is_valid_kv_label(top_cell.text)
            ):
                consumed_tc_ids.add(bot_cell.tc_id)
                label = _clean_label_text(top_cell.text)
                ctx_parts = [f"表格: {effective_title}"] if effective_title else []
                ctx_parts.append(f"键值标签: {label}")
                raw_slots.append({
                    "location": f"表格{table_no} · 第{bot_cell.origin_row + 1}行第{bot_cell.origin_col + 1}列",
                    "section_type": "table_kv",
                    "label": label,
                    "current_value": bot_cur_val,
                    "context_hint": " | ".join(ctx_parts),
                    "anchor": {
                        "kind": "table_cell",
                        "table_index": grid.table_index,
                        "row_index": bot_cell.origin_row,
                        "col_index": bot_cell.origin_col,
                        "table_title": effective_title,
                    },
                })
                r_idx += 2
                continue

        # 检查最左侧是否存在纵向合并分组标签列（例如 "法定代表人" 跨 3 行，右侧为 姓名 | 空 / 身份证号 | 空）
        group_prefix = ""
        start_cell_idx = 0
        if (
            len(row_uniques) >= 3
            and row_uniques[0].row_span > 1
            and _is_valid_kv_label(row_uniques[0].text)
            and _is_valid_kv_label(row_uniques[1].text)
        ):
            group_prefix = _clean_label_text(row_uniques[0].text)
            start_cell_idx = 1

        # 逐格扫描配对 [标签格 | 空白待填格]
        i = start_cell_idx
        while i < len(row_uniques):
            cur = row_uniques[i]
            nxt = row_uniques[i + 1] if i + 1 < len(row_uniques) else None

            cur_is_blank, _ = _is_blank_or_placeholder_cell(cur.text)
            if (
                not cur_is_blank
                and _is_valid_kv_label(cur.text)
                and nxt is not None
                and nxt.tc_id != cur.tc_id
                and nxt.tc_id not in consumed_tc_ids
            ):
                nxt_is_blank, nxt_cur_val = _is_blank_or_placeholder_cell(nxt.text)
                if nxt_is_blank:
                    consumed_tc_ids.add(nxt.tc_id)
                    raw_label = _clean_label_text(cur.text)
                    label = (
                        f"{group_prefix} - {raw_label}"
                        if (group_prefix and group_prefix not in raw_label)
                        else raw_label
                    )
                    ctx_parts: list[str] = []
                    if effective_title:
                        ctx_parts.append(f"表格: {effective_title}")
                    if group_prefix:
                        ctx_parts.append(f"分组: {group_prefix}")
                    ctx_parts.append(f"标签: {raw_label}")

                    raw_slots.append({
                        "location": f"表格{table_no} · 第{nxt.origin_row + 1}行第{nxt.origin_col + 1}列",
                        "section_type": "table_kv",
                        "label": label,
                        "current_value": nxt_cur_val,
                        "context_hint": " | ".join(ctx_parts),
                        "anchor": {
                            "kind": "table_cell",
                            "table_index": grid.table_index,
                            "row_index": nxt.origin_row,
                            "col_index": nxt.origin_col,
                            "table_title": effective_title,
                        },
                    })
                    i += 2
                    continue

            # 未与右侧配对成功时，检查该物理单元格自身是否含内联占位（只在其起始行扫一次）
            if not cur_is_blank and cur.origin_row == r_idx and cur.tc_id not in consumed_tc_ids:
                inline_hits: list[dict[str, Any]] = []
                for p_idx, p_text in enumerate(cur.paragraphs_text):
                    inline_hits.extend(
                        _extract_inline_slots_from_text(
                            p_text,
                            location=f"表格{table_no} · 第{cur.origin_row + 1}行第{cur.origin_col + 1}列",
                            base_anchor={
                                "kind": "table_cell_inline",
                                "table_index": grid.table_index,
                                "row_index": cur.origin_row,
                                "col_index": cur.origin_col,
                                "paragraph_index": p_idx,
                            },
                            section_type="inline_placeholder",
                            context_prefix=group_prefix,
                        )
                    )
                if inline_hits:
                    consumed_tc_ids.add(cur.tc_id)
                    raw_slots.extend(inline_hits)

            i += 1

        r_idx += 1

    return raw_slots


def _parse_single_table(
    table: Table,
    table_index: int,
    table_title: str,
) -> list[dict[str, Any]]:
    grid = _build_table_grid(table, table_index)
    if grid.n_rows == 0 or grid.n_cols == 0:
        return []

    table_no = table_index + 1
    consumed_tc_ids: set[int] = set()
    slots: list[dict[str, Any]] = []

    segments = _split_table_segments(grid)
    for banner_title, seg_start, seg_end in segments:
        is_row_tbl, data_start, col_headers = _is_table_row_segment(grid, seg_start, seg_end)
        if is_row_tbl:
            slots.extend(
                _parse_table_row_segment(
                    grid,
                    table_no=table_no,
                    table_title=table_title,
                    banner_title=banner_title,
                    data_start=data_start,
                    end_row=seg_end,
                    col_headers=col_headers,
                    consumed_tc_ids=consumed_tc_ids,
                )
            )
        else:
            slots.extend(
                _parse_table_kv_segment(
                    grid,
                    table_no=table_no,
                    table_title=table_title,
                    banner_title=banner_title,
                    start_row=seg_start,
                    end_row=seg_end,
                    consumed_tc_ids=consumed_tc_ids,
                )
            )

    return slots


# ── 文档总解析入口 ────────────────────────────────────────────────────

def _iter_body_items(doc: Document) -> list[tuple[str, int, Paragraph | Table]]:
    """按 XML 真实阅读顺序遍历正文段落和表格，保证 field_id 顺序与文档完全一致。"""
    p_map = {p._element: (idx, p) for idx, p in enumerate(doc.paragraphs)}
    t_map = {t._element: (idx, t) for idx, t in enumerate(doc.tables)}
    ordered: list[tuple[str, int, Paragraph | Table]] = []

    body = doc.element.body
    p_tag = qn("w:p")
    tbl_tag = qn("w:tbl")
    for child in body:
        if child.tag == p_tag and child in p_map:
            idx, para = p_map[child]
            ordered.append(("p", idx, para))
        elif child.tag == tbl_tag and child in t_map:
            idx, tbl = t_map[child]
            ordered.append(("tbl", idx, tbl))
    return ordered


def parse_docx_template(docx_path: str | Path) -> list[TemplateSlot]:
    """解析 .docx Word 模板，提取全部可填充槽位并分配稳定有序的 field_id。"""
    doc = Document(str(docx_path))
    raw_slots: list[dict[str, Any]] = []

    # 1. 页眉（忽略链接到上一节的重复页眉）
    for sec_idx, section in enumerate(doc.sections):
        header = section.header
        if header is not None and not header.is_linked_to_previous:
            for p_idx, para in enumerate(header.paragraphs):
                raw_slots.extend(
                    _extract_inline_slots_from_text(
                        para.text or "",
                        location=f"页眉第{p_idx + 1}段",
                        base_anchor={
                            "kind": "paragraph",
                            "container": "header",
                            "section_index": sec_idx,
                            "paragraph_index": p_idx,
                        },
                        section_type="paragraph_blank",
                    )
                )

    # 2. 正文段落与内嵌表格（严格按阅读顺序）
    recent_heading = ""
    for kind, idx, obj in _iter_body_items(doc):
        if kind == "p":
            para = obj  # type: ignore[assignment]
            p_text = para.text or ""
            cleaned_p = _normalize_whitespace(p_text)
            para_hits = _extract_inline_slots_from_text(
                p_text,
                location=f"正文第{idx + 1}段",
                base_anchor={
                    "kind": "paragraph",
                    "container": "body",
                    "section_index": None,
                    "paragraph_index": idx,
                },
                section_type="paragraph_blank",
                context_prefix=recent_heading if len(recent_heading) <= 30 else "",
            )
            raw_slots.extend(para_hits)

            # 更新最近表格前导标题（非空、不含占位且不太长）
            if cleaned_p and not para_hits and len(cleaned_p) <= 60:
                recent_heading = _clean_label_text(cleaned_p)
        else:
            table = obj  # type: ignore[assignment]
            raw_slots.extend(_parse_single_table(table, idx, recent_heading))
            recent_heading = ""

    # 3. 页脚
    for sec_idx, section in enumerate(doc.sections):
        footer = section.footer
        if footer is not None and not footer.is_linked_to_previous:
            for p_idx, para in enumerate(footer.paragraphs):
                raw_slots.extend(
                    _extract_inline_slots_from_text(
                        para.text or "",
                        location=f"页脚第{p_idx + 1}段",
                        base_anchor={
                            "kind": "paragraph",
                            "container": "footer",
                            "section_index": sec_idx,
                            "paragraph_index": p_idx,
                        },
                        section_type="paragraph_blank",
                    )
                )

    # 分配稳定有序的 field_id（f_001, f_002, ...）
    slots: list[TemplateSlot] = []
    for seq, item in enumerate(raw_slots, start=1):
        slots.append(
            TemplateSlot(
                field_id=f"f_{seq:03d}",
                location=item["location"],
                section_type=item["section_type"],
                label=item["label"],
                current_value=item["current_value"],
                context_hint=item["context_hint"],
                anchor=item["anchor"],
            )
        )
    return slots
