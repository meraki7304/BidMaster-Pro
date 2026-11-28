"""HTML 公告正文清洗与表格结构还原。

将详情页 DOM 转换为干净可读的纯文本/Markdown 表格：
- 剔除导航栏、面包屑、页脚版权、上下篇链接与下载按钮文案；
- 将多列数据表格（支持 colspan / rowspan 与嵌套表）还原为对齐的 Markdown 表格，
  便于前端直观展示及下游【招标解读】Agent 准确识别采购清单与评分项。
"""
from __future__ import annotations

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
