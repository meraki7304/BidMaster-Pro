"""HTML 公告正文清洗与表格结构还原。

将详情页 DOM 转换为干净可读的纯文本/Markdown 表格：
- 剔除导航栏、面包屑、页脚版权、上下篇链接与下载按钮文案；
- 将多列数据表格（支持 colspan / rowspan 与嵌套表）还原为对齐的 Markdown 表格，
  便于前端直观展示及下游【招标解读】Agent 准确识别采购清单与评分项。
"""
from __future__ import annotations

import html
import re
from html.parser import HTMLParser

_NAV_LINE = re.compile(r"^\s*上[一1]篇|^\s*下[一1]篇")
_CHROME_LINE = re.compile(
    r"^(首页\s*[>＞/].*|当前位置\s*[：:].*|招标采购\s*[>＞].*|导航菜单|登录|注册|全文检索|智能客服|"
    r"公告文件|变更公告文件|下载公告文件|下载变更公告文件|获取招标文件|获取资格预审文件|"
    r"电子商务平台\(ECP\)|E-Commercial Platform.*|版本[：:].*|"
    r"联系我们\s*[|｜].*|.*版权所有.*|.*Copyright\s*[@©].*)$",
    re.IGNORECASE,
)
_SKIP_TAGS = {"script", "style", "noscript", "svg", "head"}

# 标题等单行字段里的源站内联标签（如搜索高亮 <em style='color:#FF2626'>），只匹配形如标签的片段，避免误删「金额<100万」这类文本
_INLINE_TAG_RE = re.compile(r"</?[A-Za-z][^<>]*>")
# 源站详情页工具栏：整行只由「收藏 / 打印 / 转载 / 分享 / 字小 / 字大+」等按钮文字组成
_PAGE_TOOLBAR_LINE = re.compile(r"^(?:(?:收藏|打印|转载|分享|字小|字大|字号)[+＋\-－]?\s*)+$")
# 工具栏后紧跟的页签标题，单独出现时可能是正文小标题，因此只在紧随工具栏时剔除
_TOOLBAR_TAB_TITLES = {"基本信息"}
# 源站登录引导、报名入口等整行杂项
_PAGE_CHROME_LINE = re.compile(
    r"^(我要报名|查看项目详细信息|招标文件下载|登录\s*/\s*注册|"
    r"免登录浏览次数已用完.*|点击加入供采通.*)$"
)
# 源站插入的「推荐合作供应商」广告块：从标题行起，到报名/下载入口行为止整块剔除
_AD_BLOCK_START = re.compile(r"^本项目采购产品推荐合作供应商")
_AD_BLOCK_END = {"招标文件下载", "我要报名"}
_AD_BLOCK_MAX_LINES = 80
# 源站对游客脱敏的字段值，如「项目名称：******[查看]」
_MASKED_VALUE = re.compile(r"\s*\*{2,}\s*\[查看\]")
_FIELD_LABEL_ONLY = re.compile(r"^[^：:]{1,20}[：:]$")
_BREAK_TAGS = {"p", "div", "li", "h1", "h2", "h3", "h4", "h5", "h6", "section", "article", "tr", "br"}
_SPAN_LIMIT = 10


def _clamp_span(value: str | None) -> int:
    try:
        num = int(value or 1)
    except (TypeError, ValueError):
        return 1
    return max(1, min(num, _SPAN_LIMIT))


class _Cell:
    def __init__(self, colspan: str | None, rowspan: str | None) -> None:
        self.parts: list[str | _Table] = []
        self.colspan = _clamp_span(colspan)
        self.rowspan = _clamp_span(rowspan)


class _Table:
    def __init__(self) -> None:
        self.rows: list[list[_Cell]] = []
        self.current: list[_Cell] | None = None
        self.cell: _Cell | None = None
        self.notes: list[str] = []


class _HtmlBlockParser(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.skip_depth = 0
        self.out: list[str | _Table] = []
        self.tables: list[_Table] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        tag_lower = tag.lower()
        if tag_lower in _SKIP_TAGS:
            self.skip_depth += 1
            return
        if self.skip_depth:
            return
        if tag_lower == "table":
            table = _Table()
            if self.tables and self.tables[-1].cell is not None:
                self.tables[-1].cell.parts.append(table)
            else:
                self.out.append(table)
            self.tables.append(table)
            return
        if tag_lower == "tr" and self.tables:
            row: list[_Cell] = []
            self.tables[-1].rows.append(row)
            self.tables[-1].current = row
            self.tables[-1].cell = None
            return
        if tag_lower in ("td", "th") and self.tables:
            attr_map = dict(attrs)
            cell = _Cell(attr_map.get("colspan"), attr_map.get("rowspan"))
            table = self.tables[-1]
            if table.current is None:
                table.current = []
                table.rows.append(table.current)
            table.current.append(cell)
            table.cell = cell
            return
        if tag_lower in _BREAK_TAGS or tag_lower in ("td", "th"):
            self._append("\n")

    def handle_endtag(self, tag: str) -> None:
        tag_lower = tag.lower()
        if tag_lower in _SKIP_TAGS and self.skip_depth:
            self.skip_depth -= 1
            return
        if self.skip_depth:
            return
        if tag_lower == "table" and self.tables:
            self.tables.pop()
            return
        if tag_lower in ("td", "th") and self.tables:
            self.tables[-1].cell = None
            return
        if tag_lower in _BREAK_TAGS or tag_lower in ("td", "th"):
            self._append("\n")

    def handle_data(self, data: str) -> None:
        if not self.skip_depth and data:
            self._append(data)

    def _append(self, text: str) -> None:
        if self.tables:
            table = self.tables[-1]
            if table.cell is not None:
                table.cell.parts.append(text)
            else:
                table.notes.append(text)
            return
        self.out.append(text)


def present_text(text: str | None) -> str:
    """规范化多行文本：合并多余空白与连续空行，剔除站点通用导航噪音。"""
    lines: list[str] = []
    for raw in (text or "").replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        line = " ".join(raw.split())
        if not line:
            if lines and lines[-1] != "":
                lines.append("")
            continue
        if _NAV_LINE.match(line) or _CHROME_LINE.search(line):
            continue
        lines.append(line)
    while lines and lines[-1] == "":
        lines.pop()
    return "\n".join(lines)


def clean_inline_text(text: str | None) -> str:
    """清洗标题等单行字段：反转义 HTML 实体、去掉源站高亮等内联标签并合并空白。"""
    raw = html.unescape(text or "")
    raw = _INLINE_TAG_RE.sub("", raw)
    return " ".join(raw.split())


_MASK_ONLY = re.compile(r"^[\s*＊]*$")


def clean_masked_field(text: str | None) -> str:
    """清洗采购人、代理机构等单行字段：去掉源站脱敏占位（如「******[查看]」）；只剩星号时视为未披露。"""
    value = _MASKED_VALUE.sub("", clean_inline_text(text)).strip()
    return "" if _MASK_ONLY.match(value) else value


def strip_page_noise(text: str | None) -> str:
    """剔除公告正文里混入的源站页面杂项与「******[查看]」脱敏占位。

    只删除整行杂项和脱敏占位，其余行原样保留；没有命中任何杂项时返回原文。
    """
    if not text:
        return ""
    source_lines = text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    kept: list[str] = []
    removed = False
    after_toolbar = False
    idx = 0
    while idx < len(source_lines):
        line = source_lines[idx]
        idx += 1
        stripped = line.strip()
        if not stripped:
            kept.append("")
            continue
        if _AD_BLOCK_START.match(stripped):
            removed = True
            # 在有限行数内找到块尾才整块跳过，找不到时只删除标题行，避免误删正文
            for probe in range(idx, min(len(source_lines), idx + _AD_BLOCK_MAX_LINES)):
                if source_lines[probe].strip() in _AD_BLOCK_END:
                    idx = probe
                    break
            continue
        if _PAGE_TOOLBAR_LINE.match(stripped):
            removed = after_toolbar = True
            continue
        if after_toolbar and stripped in _TOOLBAR_TAB_TITLES:
            removed = True
            after_toolbar = False
            continue
        after_toolbar = False
        if _PAGE_CHROME_LINE.match(stripped):
            removed = True
            continue
        if "[查看]" in stripped:
            unmasked = _MASKED_VALUE.sub("", line)
            if unmasked != line:
                removed = True
                unmasked = unmasked.rstrip()
                if not unmasked.strip() or _FIELD_LABEL_ONLY.match(unmasked.strip()):
                    continue
                line = unmasked
        kept.append(line)
    if not removed:
        return text

    # 删除杂项后合并连续空行
    lines: list[str] = []
    for line in kept:
        if not line.strip() and (not lines or not lines[-1].strip()):
            continue
        lines.append(line)
    while lines and not lines[-1].strip():
        lines.pop()
    return "\n".join(lines)


def html_to_text(html: str | None) -> str:
    """将 HTML 片段转为清洗后正文（保留有效数据表格为 Markdown 格式）。"""
    raw = html or ""
    if "<" not in raw:
        return present_text(raw)
    parser = _HtmlBlockParser()
    try:
        parser.feed(raw)
        parser.close()
        return _render_parts(parser.out)
    except Exception:
        return present_text(re.sub(r"<[^>]+>", "\n", raw))


def _render_parts(parts: list[str | _Table]) -> str:
    chunks: list[str] = []
    buf: list[str] = []

    def flush() -> None:
        text = present_text("".join(buf))
        buf.clear()
        if text:
            chunks.append(text)

    for part in parts:
        if isinstance(part, _Table):
            flush()
            rendered = _render_table(part)
            if rendered:
                chunks.append(rendered)
        else:
            buf.append(part)
    flush()
    return "\n\n".join(chunks)


def _cell_raw(cell: _Cell) -> tuple[str, list[_Table]]:
    bits: list[str] = []
    nested: list[_Table] = []
    for part in cell.parts:
        if isinstance(part, _Table):
            nested.append(part)
        else:
            bits.append(part)
    return "".join(bits), nested


def _clean_cell(raw: str) -> str:
    text = " ".join((raw or "").split()).replace("|", "\\|")
    if not text or _NAV_LINE.match(text) or _CHROME_LINE.search(text):
        return ""
    return text


def _is_single_column(table: _Table) -> bool:
    widths = [sum(cell.colspan for cell in row) for row in table.rows if row]
    return not widths or max(widths) <= 1


def _read_loose_table(table: _Table) -> str:
    parts: list[str] = []
    for row in table.rows:
        for cell in row:
            raw, nested = _cell_raw(cell)
            text = present_text(raw)
            if text:
                parts.append(text)
            for inner in nested:
                rendered = _render_table(inner)
                if rendered:
                    parts.append(rendered)
    return "\n\n".join(parts)


def _build_grid(table: _Table) -> tuple[list[list[str]], list[_Table]]:
    occupied: set[tuple[int, int]] = set()
    placed: dict[tuple[int, int], str] = {}
    nested: list[_Table] = []
    max_c = 0
    max_r = 0

    for r, row in enumerate(table.rows):
        c = 0
        for cell in row:
            while (r, c) in occupied:
                c += 1
            raw, inner = _cell_raw(cell)
            nested.extend(inner)
            text = _clean_cell(raw)
            for dr in range(cell.rowspan):
                for dc in range(cell.colspan):
                    occupied.add((r + dr, c + dc))
                    placed[(r + dr, c + dc)] = text if (dr == 0 and dc == 0) else ""
            max_c = max(max_c, c + cell.colspan)
            max_r = max(max_r, r + cell.rowspan)
            c += cell.colspan
        max_r = max(max_r, r + 1)

    grid: list[list[str]] = []
    for r in range(max_r):
        line = [placed.get((r, c), "") for c in range(max_c)]
        if any(item.strip() for item in line):
            grid.append(line)
    return grid, nested


def _render_markdown_grid(grid: list[list[str]]) -> str:
    width = max(len(row) for row in grid)

    def fmt_row(row: list[str]) -> str:
        padded = list(row) + [""] * (width - len(row))
        return "| " + " | ".join(padded) + " |"

    rows = [fmt_row(row) for row in grid]
    sep = "| " + " | ".join("---" for _ in range(width)) + " |"
    return "\n".join([rows[0], sep, *rows[1:]])


def _render_table(table: _Table) -> str:
    note = present_text("".join(table.notes))
    if _is_single_column(table):
        body = _read_loose_table(table)
        return "\n\n".join(p for p in (note, body) if p)

    grid, nested = _build_grid(table)
    is_sparse = all(sum(1 for cell in row if cell.strip()) <= 1 for row in grid)
    if not grid or is_sparse:
        body = _read_loose_table(table)
        return "\n\n".join(p for p in (note, body) if p)

    blocks: list[str] = []
    if note:
        blocks.append(note)
    blocks.append(_render_markdown_grid(grid))
    for inner in nested:
        rendered = _render_table(inner)
        if rendered:
            blocks.append(rendered)
    return "\n\n".join(blocks)
