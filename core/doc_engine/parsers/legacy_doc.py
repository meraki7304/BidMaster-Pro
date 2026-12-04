from __future__ import annotations

import email
from email import policy
import logging
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET
from pathlib import Path

from core.doc_engine.parsers.base import ParsedDocument

logger = logging.getLogger(__name__)

_ZIP_MAGIC = b"PK\x03\x04"
_OLE2_MAGIC = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"
_RTF_MAGIC = b"{\\rtf"

_HEADING_STYLE_RE = re.compile(r"^(?:heading|标题)\s*(\d+)$", re.IGNORECASE)
_CN_HEADING_STYLE_MAP = {
    "一级标题": 1,
    "二级标题": 2,
    "三级标题": 3,
    "四级标题": 4,
    "五级标题": 5,
    "六级标题": 6,
}
_CN_CHAPTER_L1_RE = re.compile(
    r"^第[一二三四五六七八九十百千万零〇\d]+(?:部分|[章篇编册卷])(?:$|\s|[:：、.]|[^\s，。；！？]{1,30}$)"
)
_CN_CHAPTER_L2_RE = re.compile(
    r"^第[一二三四五六七八九十百千\d]+节(?:$|\s|[:：、.]|[^\s，。；！？]{1,30}$)"
)
_CN_CHAPTER_PROSE_FOLLOW_RE = re.compile(
    r"^第[一二三四五六七八九十百千万零〇\d]+(?:部分|[章篇编册卷节])(?:中|里|的|所|规定|明确|要求|提出|指出|所述|提到|已经|已对|应|须|需)"
)
_PAGE_BREAK_STYLE_BEFORE_RE = re.compile(
    r"(?:page-break-before|break-before)\s*:\s*(?:always|page)", re.IGNORECASE
)
_PAGE_BREAK_STYLE_AFTER_RE = re.compile(
    r"(?:page-break-after|break-after)\s*:\s*(?:always|page)", re.IGNORECASE
)
_META_CHARSET_RE = re.compile(rb"charset\s*=\s*['\"]?([a-zA-Z0-9._-]+)", re.IGNORECASE)


def clean_cell_text(raw: str) -> str:
    """清洗表格单元格文本：折叠换行为空格，转义管道符以保证 Markdown 表格结构完整。"""
    text = re.sub(r"\s+", " ", (raw or "").replace("\r", " ").replace("\n", " ")).strip()
    return text.replace("|", "｜")


def table_rows_to_markdown(rows: list[list[str]]) -> str:
    """将二维单元格数组渲染为标准 Markdown 管道表（| col1 | col2 |）。"""
    non_empty_rows = [r for r in rows if any(c.strip() for c in r)]
    if not non_empty_rows:
        return ""

    ncols = max(len(r) for r in non_empty_rows)
    if ncols == 0:
        return ""

    padded = [r + [""] * (ncols - len(r)) for r in non_empty_rows]
    md_lines = [
        "| " + " | ".join(padded[0]) + " |",
        "| " + " | ".join(["---"] * ncols) + " |",
    ]
    for r in padded[1:]:
        md_lines.append("| " + " | ".join(r) + " |")
    return "\n".join(md_lines)


def heading_prefix_for_style(style_name: str) -> str:
    """将 Word Heading / 标题 样式映射为 Markdown 标题前缀。"""
    s = (style_name or "").strip()
    if not s:
        return ""
    if s.lower() == "title" or s == "标题":
        return "# "
    if s in _CN_HEADING_STYLE_MAP:
        return "#" * _CN_HEADING_STYLE_MAP[s] + " "
    m = _HEADING_STYLE_RE.match(s)
    if m:
        level = max(1, min(6, int(m.group(1))))
        return "#" * level + " "
    return ""


def infer_chinese_heading_prefix(text: str) -> str:
    """对无 Word 标题样式的独立中文章节标题行补全 Markdown 标题前缀。"""
    s = (text or "").strip()
    if not s or s.startswith("#") or len(s) > 65:
        return ""
    if s.endswith(("。", "；", ";", "，", ",", "！", "!", "？", "?")):
        return ""
    if "。" in s:
        return ""
    if _CN_CHAPTER_PROSE_FOLLOW_RE.match(s):
        return ""
    if _CN_CHAPTER_L1_RE.match(s):
        return "# "
    if _CN_CHAPTER_L2_RE.match(s):
        return "## "
    return ""


def _split_lines_preserving_ff(text: str) -> list[str]:
    """按 CR/LF 拆行，严格保留 \\x0c 分页符（Python str.splitlines 会把 \\x0c 当换行吞掉）。"""
    normalized = (text or "").replace("\r\n", "\n").replace("\r", "\n")
    normalized = normalized.replace("\x0c", "\n\x0c\n")
    return normalized.split("\n")


def _split_long_plain_block(block: str, target_page_chars: int) -> list[str]:
    """将无换行超长单段按句末标点切分为多页估算块，Markdown 表格块不拆分。"""
    if not block or block.lstrip().startswith("|") or len(block) <= target_page_chars:
        return [block] if block else []
    chunks: list[str] = []
    start = 0
    n = len(block)
    min_cut = max(200, int(target_page_chars * 0.6))
    while start < n:
        if n - start <= int(target_page_chars * 1.15):
            chunks.append(block[start:].strip())
            break
        upper = min(n, start + int(target_page_chars * 1.15))
        cut = -1
        for pos in range(upper - 1, start + min_cut - 1, -1):
            if block[pos] in "。！？.!?\n；;":
                cut = pos + 1
                break
        if cut <= start:
            cut = min(n, start + target_page_chars)
        part = block[start:cut].strip()
        if part:
            chunks.append(part)
        start = cut
    return [c for c in chunks if c]


def format_paged_blocks(
    blocks: list[str],
    *,
    page_break_token: str = "\x0c",
    estimate_threshold: int = 1200,
    target_page_chars: int = 1000,
) -> tuple[str, int, bool]:
    """将段落/表格块序列按显式分页符或估算字数生成带 `[[P:n]]` 锚点的文本。

    返回: `(formatted_text, page_count, page_estimated)`
    """
    pages: list[list[str]] = [[]]
    for item in blocks:
        if item == page_break_token:
            pages.append([])
        else:
            cleaned = item.strip("\r\n") if isinstance(item, str) else ""
            if cleaned.strip():
                pages[-1].append(cleaned)

    while len(pages) > 1 and not pages[-1]:
        pages.pop()

    if not any(pages):
        return "", 0, False

    if len(pages) > 1:
        rendered_pages: list[str] = []
        for idx, pg in enumerate(pages, start=1):
            if pg:
                rendered_pages.append(f"[[P:{idx}]]\n" + "\n".join(pg))
            else:
                rendered_pages.append(f"[[P:{idx}]]")
        return "\n\n".join(rendered_pages), len(pages), False

    single_blocks = pages[0]
    total_chars = sum(len(b) for b in single_blocks)
    if total_chars > estimate_threshold:
        est_pages: list[list[str]] = [[]]
        cur_chars = 0
        soft_min = int(target_page_chars * 0.6)
        soft_max = int(target_page_chars * 1.15)
        for blk in single_blocks:
            if est_pages[-1] and (
                cur_chars >= target_page_chars
                or (cur_chars >= soft_min and cur_chars + len(blk) > soft_max)
            ):
                est_pages.append([])
                cur_chars = 0
            est_pages[-1].append(blk)
            cur_chars += len(blk)

        if len(est_pages) == 1 and len(single_blocks) == 1:
            split_parts = _split_long_plain_block(single_blocks[0], target_page_chars)
            if len(split_parts) > 1:
                est_pages = [[p] for p in split_parts]

        rendered_est = [
            f"[[P:{idx}]]\n" + "\n".join(pg)
            for idx, pg in enumerate(est_pages, start=1)
        ]
        return "\n\n".join(rendered_est), len(est_pages), len(est_pages) > 1

    return "[[P:1]]\n" + "\n".join(single_blocks), 1, False


_VIRTUAL_PAGE_ANCHOR_LINE_RE = re.compile(r"^\[\[P:(\d+)\]\]\s*$")
_VIRTUAL_DOC_ANCHOR_LINE_RE = re.compile(r"^\[\[DOC:[^|\]]*\|[^\]]+\]\]\s*$")
_VIRTUAL_EXPLICIT_BREAK_RE = re.compile(r"\x0c|\\page(?![a-zA-Z0-9_])")


def has_page_anchors(text: str | None) -> bool:
    """判断解析文本中是否已包含至少一个规范的 `[[P:n]]` 页码锚点行。"""
    if not text or "[[P:" not in text:
        return False
    return any(_VIRTUAL_PAGE_ANCHOR_LINE_RE.match(ln.strip()) for ln in text.splitlines())


def _split_plain_text_into_paged_blocks(text: str) -> list[str]:
    """按显式分页符与段落/Markdown表格边界切分无页码文本块（与 TxtParser 口径一致）。"""
    if not text or not text.strip():
        return []
    raw_pages = _VIRTUAL_EXPLICIT_BREAK_RE.split(text)
    has_explicit_break = len(raw_pages) > 1
    blocks: list[str] = []

    for page_idx, raw_page in enumerate(raw_pages):
        if page_idx > 0:
            blocks.append("\x0c")
        if has_explicit_break:
            cleaned_page = raw_page.strip("\r\n")
            if cleaned_page.strip():
                blocks.append(cleaned_page)
            continue

        lines = raw_page.splitlines()
        i = 0
        n = len(lines)
        while i < n:
            line = lines[i]
            stripped = line.strip()
            if not stripped:
                i += 1
                continue
            if stripped.startswith("|") or stripped.count("|") >= 2:
                tbl_lines = [line]
                j = i + 1
                while j < n and (
                    lines[j].strip().startswith("|") or lines[j].strip().count("|") >= 2
                ):
                    tbl_lines.append(lines[j])
                    j += 1
                blocks.append("\n".join(tbl_lines))
                i = j
            else:
                blocks.append(line)
                i += 1
    return blocks


def ensure_virtual_page_anchors(
    text: str | None,
    *,
    page_count_hint: int | None = None,
) -> tuple[str, int, bool]:
    """为缺少 `[[P:n]]` 锚点的存量/纯文本内容提供确定性估算分页，确保目录、预览与范围引用页码一致。

    返回值: `(anchored_text, page_count, used_virtual_pagination)`
    - 若输入已包含规范 `[[P:n]]` 锚点，原样返回 `(text, max_page, False)`；
    - 若输入不含 `[[P:n]]`，按统一算法切分估算页码并返回 `(paged_text, page_count, True)`。
    """
    raw = str(text or "")
    if not raw.strip():
        return "", 0, False

    raw_lines = raw.splitlines()
    max_existing_page = 0
    for ln in raw_lines:
        m = _VIRTUAL_PAGE_ANCHOR_LINE_RE.match(ln.strip())
        if m:
            pno = int(m.group(1))
            if pno > max_existing_page:
                max_existing_page = pno
    if max_existing_page > 0:
        return raw, max_existing_page, False

    doc_header = ""
    body_lines: list[str] = []
    for ln in raw_lines:
        st = ln.strip()
        if _VIRTUAL_DOC_ANCHOR_LINE_RE.match(st):
            if not doc_header:
                doc_header = st
            continue
        body_lines.append(ln)

    body_text = "\n".join(body_lines)
    blocks = _split_plain_text_into_paged_blocks(body_text)
    if not blocks:
        return raw, 0, False

    target_page_chars = 1050
    estimate_threshold = 1200
    if isinstance(page_count_hint, int) and page_count_hint > 1:
        total_chars = sum(len(b) for b in blocks if b != "\x0c")
        if total_chars > 0:
            target_page_chars = max(220, min(1800, total_chars // page_count_hint))
            estimate_threshold = min(1200, target_page_chars)

    paged_text, page_count, _ = format_paged_blocks(
        blocks,
        estimate_threshold=estimate_threshold,
        target_page_chars=target_page_chars,
    )
    if not paged_text:
        return raw, 0, False
    if doc_header:
        paged_text = f"{doc_header}\n{paged_text}"
    return paged_text, page_count, True


def detect_word_file_kind(file_path: str) -> str:
    """基于文件头魔数嗅探真实文档类型，不盲信扩展名。

    返回值：
    - "ooxml": 标准 .docx (ZIP 容器)
    - "ole2": 老式 Word 97-2003 二进制 .doc 或 OLE2 .wps
    - "rtf": RTF 伪装 .doc
    - "mhtml": MHTML/Word 网页存档伪装 .doc
    - "wordml": Word 2003 XML (WordprocessingML) 伪装 .doc
    - "html": HTML 网页导出伪装 .doc（政采网常见）
    - "unknown": 其他格式（如私有二进制 .wps 或纯文本）
    """
    with open(file_path, "rb") as f:
        head = f.read(4096)

    if not head:
        return "unknown"
    if head.startswith(_ZIP_MAGIC):
        return "ooxml"
    if head.startswith(_OLE2_MAGIC):
        return "ole2"

    stripped = head.lstrip(b"\xef\xbb\xbf \t\r\n")
    lower = stripped.lower()

    if lower.startswith(_RTF_MAGIC):
        return "rtf"

    if (
        (b"mime-version:" in lower[:512] and (b"multipart/" in lower[:1024] or b"content-type:" in lower[:1024]))
        or (b"from:" in lower[:128] and b"content-location:" in lower[:1024])
    ):
        return "mhtml"

    if lower.startswith(b"<?xml") or b"<w:worddocument" in lower:
        if (
            b"schemas.microsoft.com/office/word" in lower
            or b"word.document" in lower
            or b"<w:worddocument" in lower
        ):
            return "wordml"

    if (
        lower.startswith((b"<!doctype html", b"<html", b"<head", b"<meta", b"<body", b"<table", b"<div", b"<p", b"<!--"))
        and any(tag in lower for tag in (b"<html", b"<body", b"<table", b"<div", b"<p>", b"<p ", b"<br", b"<meta"))
    ):
        return "html"

    return "unknown"


# ============================================================================
# 外部高保真转 .docx（LibreOffice / Windows Word & WPS COM）
# ============================================================================


def find_soffice_executable() -> str | None:
    """跨平台定位 LibreOffice soffice 可执行文件。"""
    candidates: list[str] = []
    for env_key in ("SOFFICE_PATH", "LIBREOFFICE_PATH"):
        val = (os.environ.get(env_key) or "").strip()
        if val:
            candidates.append(val)

    candidates.extend([
        "soffice",
        "libreoffice",
        "/Applications/LibreOffice.app/Contents/MacOS/soffice",
        "/opt/homebrew/bin/soffice",
        "/usr/local/bin/soffice",
        "/usr/bin/soffice",
        "/usr/bin/libreoffice",
        "/usr/local/bin/libreoffice",
        r"C:\Program Files\LibreOffice\program\soffice.exe",
        r"C:\Program Files (x86)\LibreOffice\program\soffice.exe",
    ])

    for candidate in candidates:
        found = shutil.which(candidate)
        if found:
            return found
        if os.path.isfile(candidate):
            return candidate
    return None


def _is_valid_zip_file(path: Path) -> bool:
    try:
        if not path.is_file() or path.stat().st_size == 0:
            return False
        with open(path, "rb") as f:
            return f.read(4) == _ZIP_MAGIC
    except OSError:
        return False


def _try_libreoffice_to_docx(file_path: str, out_dir: str, timeout: int = 90) -> tuple[str | None, str]:
    soffice_cmd = find_soffice_executable()
    if not soffice_cmd:
        return None, "未找到 LibreOffice(soffice)"

    src_path = Path(file_path).resolve()
    out_path = Path(out_dir).resolve()
    out_path.mkdir(parents=True, exist_ok=True)

    try:
        with tempfile.TemporaryDirectory(prefix="lo_doc_profile_") as lo_profile:
            profile_uri = Path(lo_profile).resolve().as_uri()
            cmd = [
                soffice_cmd,
                f"-env:UserInstallation={profile_uri}",
                "--headless",
                "--norestore",
                "--convert-to",
                "docx",
                "--outdir",
                str(out_path),
                str(src_path),
            ]
            proc = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                timeout=timeout,
            )
    except subprocess.TimeoutExpired:
        return None, f"LibreOffice 转换超时({timeout}s)"
    except Exception as e:
        return None, f"LibreOffice 调用异常: {e}"

    if proc.returncode != 0:
        err_msg = (proc.stderr or proc.stdout or "").strip()[:300]
        return None, f"LibreOffice 返回退出码 {proc.returncode}: {err_msg}"

    expected = out_path / f"{src_path.stem}.docx"
    if _is_valid_zip_file(expected):
        return str(expected), ""

    for cand in sorted(out_path.glob("*.docx")):
        if _is_valid_zip_file(cand):
            return str(cand), ""

    return None, "LibreOffice 转换后未生成有效的 .docx 文件"


def _try_windows_com_to_docx(file_path: str, out_dir: str) -> tuple[str | None, str]:
    if sys.platform != "win32":
        return None, "非 Windows 平台"

    try:
        import pythoncom  # type: ignore
        import win32com.client  # type: ignore
    except ImportError:
        return None, "pywin32 未安装"

    src_path = Path(file_path).resolve()
    out_path = Path(out_dir).resolve()
    out_path.mkdir(parents=True, exist_ok=True)
    target_docx = out_path / f"{src_path.stem}.docx"

    errors: list[str] = []
    pythoncom.CoInitialize()
    try:
        for prog_id in ("Word.Application", "Kwps.Application", "WPS.Application"):
            app = None
            doc = None
            try:
                app = win32com.client.DispatchEx(prog_id)
                app.Visible = False
                try:
                    app.DisplayAlerts = 0
                except Exception:
                    pass
                doc = app.Documents.Open(
                    str(src_path),
                    ConfirmConversions=False,
                    ReadOnly=True,
                    AddToRecentFiles=False,
                )
                # 16 = wdFormatDocumentDefault (.docx)
                try:
                    doc.SaveAs2(str(target_docx), FileFormat=16)
                except Exception:
                    doc.SaveAs(str(target_docx), FileFormat=16)

                if _is_valid_zip_file(target_docx):
                    return str(target_docx), f"com:{prog_id}"
                errors.append(f"{prog_id} 未生成有效 .docx")
            except Exception as e:
                errors.append(f"{prog_id}: {e}")
            finally:
                if doc is not None:
                    try:
                        doc.Close(False)
                    except Exception:
                        pass
                if app is not None:
                    try:
                        app.Quit()
                    except Exception:
                        pass
    finally:
        pythoncom.CoUninitialize()

    return None, "; ".join(errors) or "Word/WPS COM 不可用"


def convert_to_docx(file_path: str, out_dir: str) -> tuple[str | None, str, list[str]]:
    """尝试将老格式 Word(.doc/.wps/.rtf 等) 转为标准 .docx。

    返回: (converted_docx_path | None, method_name, attempted_errors)
    """
    errors: list[str] = []

    docx_path, err = _try_libreoffice_to_docx(file_path, out_dir)
    if docx_path:
        return docx_path, "libreoffice", errors
    if err:
        errors.append(err)

    if sys.platform == "win32":
        docx_path, info = _try_windows_com_to_docx(file_path, out_dir)
        if docx_path:
            return docx_path, info, errors
        if info:
            errors.append(info)

    return None, "", errors


# ============================================================================
# HTML / MHTML / WordML / macOS textutil 解析（保留标题与表格结构）
# ============================================================================


def _decode_bytes(raw: bytes, declared_charset: str | None = None) -> str:
    tried: list[str] = []
    candidates: list[str] = []
    if declared_charset:
        candidates.append(declared_charset.strip())

    meta_m = _META_CHARSET_RE.search(raw[:4096])
    if meta_m:
        try:
            candidates.append(meta_m.group(1).decode("ascii", errors="ignore"))
        except Exception:
            pass

    candidates.extend(["utf-8-sig", "utf-8", "gb18030", "gbk"])

    for enc in candidates:
        key = enc.lower()
        if not key or key in tried:
            continue
        tried.append(key)
        try:
            return raw.decode(enc)
        except (UnicodeDecodeError, LookupError):
            continue

    try:
        import chardet

        detected = chardet.detect(raw[:65536]).get("encoding")
        if detected:
            return raw.decode(detected, errors="replace")
    except Exception:
        pass

    return raw.decode("utf-8", errors="replace")


def parse_html_content(html_text: str, *, parser_label: str = "html-doc") -> ParsedDocument:
    """将 HTML 伪装 .doc 或 textutil 生成的 HTML 解析为带标题与 Markdown 表格的 ParsedDocument。"""
    from bs4 import BeautifulSoup, Tag

    soup = BeautifulSoup(html_text, "html.parser")
    for junk in soup.find_all(["script", "style", "noscript", "head", "template"]):
        junk.decompose()

    root = soup.body or soup
    text_parts: list[str] = []
    tables: list[dict] = []
    para_count = 0
    table_idx = 0

    block_tags = {
        "h1", "h2", "h3", "h4", "h5", "h6",
        "p", "li", "pre", "blockquote", "table",
        "div", "section", "article", "header", "footer", "main",
    }

    def _extract_html_table(tbl_tag: Tag) -> list[list[str]]:
        rows: list[list[str]] = []
        for tr in tbl_tag.find_all("tr"):
            # 跳过嵌套子表里的 tr，避免重复提取
            if tr.find_parent("table") is not tbl_tag:
                continue
            cells: list[str] = []
            for cell in tr.find_all(["th", "td"], recursive=False):
                cell_text = clean_cell_text(cell.get_text(" ", strip=True))
                colspan_raw = cell.get("colspan")
                try:
                    colspan = max(1, min(20, int(colspan_raw))) if colspan_raw else 1
                except (TypeError, ValueError):
                    colspan = 1
                cells.append(cell_text)
                for _ in range(colspan - 1):
                    cells.append("")
            if any(cells):
                rows.append(cells)
        return rows

    def _walk(node: Tag) -> None:
        nonlocal para_count, table_idx
        for child in node.children:
            if not isinstance(child, Tag):
                raw_txt = re.sub(r"\s+", " ", str(child)).strip()
                if raw_txt:
                    para_count += 1
                    text_parts.append(raw_txt)
                continue

            name = (child.name or "").lower()
            style_attr = str(child.get("style") or "")
            if style_attr and _PAGE_BREAK_STYLE_BEFORE_RE.search(style_attr):
                if any(p != "\x0c" for p in text_parts):
                    text_parts.append("\x0c")
            if name == "br":
                if style_attr and (
                    _PAGE_BREAK_STYLE_BEFORE_RE.search(style_attr)
                    or _PAGE_BREAK_STYLE_AFTER_RE.search(style_attr)
                ):
                    if any(p != "\x0c" for p in text_parts) and text_parts[-1] != "\x0c":
                        text_parts.append("\x0c")
                continue
            if name == "table":
                rows = _extract_html_table(child)
                if rows:
                    tables.append({
                        "index": table_idx,
                        "headers": rows[0],
                        "rows": rows[1:] if len(rows) > 1 else [],
                    })
                    table_idx += 1
                    md = table_rows_to_markdown(rows)
                    if md:
                        text_parts.append(md)
                if style_attr and _PAGE_BREAK_STYLE_AFTER_RE.search(style_attr):
                    text_parts.append("\x0c")
                continue

            if name in ("h1", "h2", "h3", "h4", "h5", "h6"):
                txt = re.sub(r"\s+", " ", child.get_text(" ", strip=True)).strip()
                if txt:
                    para_count += 1
                    level = int(name[1])
                    if txt.startswith("#"):
                        text_parts.append(txt)
                    else:
                        text_parts.append(f"{'#' * level} {txt}")
                if style_attr and _PAGE_BREAK_STYLE_AFTER_RE.search(style_attr):
                    text_parts.append("\x0c")
                continue

            if name in ("p", "li", "pre", "blockquote"):
                # 若内部意外嵌套了 table，改用递归
                if child.find("table") is not None:
                    _walk(child)
                    continue
                txt = re.sub(r"\s+", " ", child.get_text(" ", strip=True)).strip()
                if txt:
                    para_count += 1
                    text_parts.append(txt)
                if style_attr and _PAGE_BREAK_STYLE_AFTER_RE.search(style_attr):
                    text_parts.append("\x0c")
                continue

            # 容器元素：如果内部还有块级子元素，继续递归；否则作为单段提取
            has_block_child = any(
                isinstance(desc, Tag) and (desc.name or "").lower() in block_tags
                for desc in child.descendants
            )
            if has_block_child:
                _walk(child)
            else:
                txt = re.sub(r"\s+", " ", child.get_text(" ", strip=True)).strip()
                if txt:
                    para_count += 1
                    text_parts.append(txt)
            if style_attr and _PAGE_BREAK_STYLE_AFTER_RE.search(style_attr):
                text_parts.append("\x0c")

    _walk(root)
    paged_text, page_count, page_estimated = format_paged_blocks(text_parts)

    return ParsedDocument(
        text=paged_text,
        tables=tables,
        images=[],
        metadata={
            "paragraph_count": para_count,
            "table_count": len(tables),
            "page_count": page_count,
            "page_estimated": page_estimated,
            "has_page_anchors": page_count > 0,
            "parser": parser_label,
        },
    )


def parse_html_file(file_path: str, *, parser_label: str = "html-doc") -> ParsedDocument:
    raw = Path(file_path).read_bytes()
    html_text = _decode_bytes(raw)
    return parse_html_content(html_text, parser_label=parser_label)


def parse_mhtml_file(file_path: str) -> ParsedDocument:
    """解析 MHTML (Word 单文件网页伪装 .doc) 并提取主 HTML 正文与表格。"""
    raw = Path(file_path).read_bytes()
    msg = email.message_from_bytes(raw, policy=policy.default)

    html_chunks: list[str] = []
    plain_chunks: list[str] = []

    if msg.is_multipart():
        for part in msg.walk():
            ctype = (part.get_content_type() or "").lower()
            if ctype not in ("text/html", "text/plain"):
                continue
            payload = part.get_payload(decode=True)
            if not payload:
                continue
            charset = part.get_content_charset()
            decoded = _decode_bytes(payload, declared_charset=charset)
            if ctype == "text/html":
                html_chunks.append(decoded)
            else:
                plain_chunks.append(decoded)
    else:
        payload = msg.get_payload(decode=True)
        if payload:
            html_chunks.append(_decode_bytes(payload, declared_charset=msg.get_content_charset()))

    if html_chunks:
        # 优先选择最长的 HTML part（通常是主文档而非页眉页脚小片段）
        main_html = max(html_chunks, key=len)
        return parse_html_content(main_html, parser_label="mhtml-doc")

    if plain_chunks:
        raw_lines = [
            "\x0c" if ln == "\x0c" else ln.strip()
            for c in plain_chunks
            for ln in _split_lines_preserving_ff(c)
            if ln == "\x0c" or ln.strip()
        ]
        paged_text, page_count, page_estimated = format_paged_blocks(raw_lines)
        return ParsedDocument(
            text=paged_text,
            tables=[],
            images=[],
            metadata={
                "paragraph_count": sum(1 for ln in raw_lines if ln != "\x0c"),
                "table_count": 0,
                "page_count": page_count,
                "page_estimated": page_estimated,
                "has_page_anchors": page_count > 0,
                "parser": "mhtml-doc",
            },
        )

    return parse_html_content(_decode_bytes(raw), parser_label="mhtml-doc")


def parse_wordml_file(file_path: str) -> ParsedDocument:
    """解析 Word 2003 XML (WordprocessingML) 伪装的 .doc 文档。"""
    raw = Path(file_path).read_bytes()
    xml_text = _decode_bytes(raw)
    root = ET.fromstring(xml_text)

    def _local(tag: str) -> str:
        return tag.rsplit("}", 1)[-1] if "}" in tag else tag

    body = None
    for elem in root.iter():
        if _local(elem.tag) == "body":
            body = elem
            break
    if body is None:
        body = root

    text_parts: list[str] = []
    tables: list[dict] = []
    para_count = 0
    table_idx = 0

    def _extract_p_meta(p_elem: ET.Element) -> tuple[str, str, int | None, bool, bool]:
        style = ""
        outline_lvl: int | None = None
        page_break_before = False
        has_page_break = False
        texts: list[str] = []
        for el in p_elem.iter():
            lname = _local(el.tag)
            if lname == "pStyle":
                for k, v in el.attrib.items():
                    if _local(k) == "val":
                        style = v or ""
                        break
            elif lname == "outlineLvl":
                for k, v in el.attrib.items():
                    if _local(k) == "val":
                        try:
                            lvl_val = int(v)
                            if 0 <= lvl_val <= 5:
                                outline_lvl = lvl_val + 1
                        except (TypeError, ValueError):
                            pass
                        break
            elif lname == "pageBreakBefore":
                val = next((v for k, v in el.attrib.items() if _local(k) == "val"), "1")
                if str(val).lower() not in ("0", "false", "off"):
                    page_break_before = True
            elif lname == "lastRenderedPageBreak":
                if not texts:
                    page_break_before = True
                else:
                    has_page_break = True
            elif lname == "t" and el.text:
                texts.append(el.text)
            elif lname == "tab":
                texts.append("\t")
            elif lname == "br":
                br_type = next((v for k, v in el.attrib.items() if _local(k) == "type"), "")
                if str(br_type).lower() == "page":
                    if not texts:
                        page_break_before = True
                    else:
                        has_page_break = True
                else:
                    texts.append("\n")
        return "".join(texts).strip(), style, outline_lvl, page_break_before, has_page_break

    def _extract_tbl(tbl_elem: ET.Element) -> list[list[str]]:
        rows: list[list[str]] = []
        for child in tbl_elem:
            if _local(child.tag) != "tr":
                continue
            row_cells: list[str] = []
            for tc in child:
                if _local(tc.tag) != "tc":
                    continue
                cell_parts: list[str] = []
                for p in tc.iter():
                    if _local(p.tag) == "p":
                        t, _, _, _, _ = _extract_p_meta(p)
                        if t:
                            cell_parts.append(t)
                row_cells.append(clean_cell_text(" ".join(cell_parts)))
            if any(row_cells):
                rows.append(row_cells)
        return rows

    def _walk_body(container: ET.Element) -> None:
        nonlocal para_count, table_idx
        for child in container:
            lname = _local(child.tag)
            if lname == "p":
                para_count += 1
                txt, style, outline_lvl, br_before, br_after = _extract_p_meta(child)
                if br_before and any(p != "\x0c" for p in text_parts):
                    text_parts.append("\x0c")
                if txt:
                    prefix = heading_prefix_for_style(style)
                    if not prefix and outline_lvl is not None:
                        prefix = "#" * outline_lvl + " "
                    if not prefix:
                        prefix = infer_chinese_heading_prefix(txt)
                    if prefix and not txt.startswith("#"):
                        text_parts.append(f"{prefix}{txt}")
                    else:
                        text_parts.append(txt)
                if br_after:
                    text_parts.append("\x0c")
            elif lname == "tbl":
                rows = _extract_tbl(child)
                if rows:
                    tables.append({
                        "index": table_idx,
                        "headers": rows[0],
                        "rows": rows[1:] if len(rows) > 1 else [],
                    })
                    table_idx += 1
                    md = table_rows_to_markdown(rows)
                    if md:
                        text_parts.append(md)
            elif lname in ("sect", "sub-section", "sdt", "sdtContent"):
                _walk_body(child)

    _walk_body(body)
    paged_text, page_count, page_estimated = format_paged_blocks(text_parts)

    return ParsedDocument(
        text=paged_text,
        tables=tables,
        images=[],
        metadata={
            "paragraph_count": para_count,
            "table_count": len(tables),
            "page_count": page_count,
            "page_estimated": page_estimated,
            "has_page_anchors": page_count > 0,
            "parser": "wordml-doc",
        },
    )


def _try_macos_textutil_parse(file_path: str, timeout: int = 60) -> tuple[ParsedDocument | None, str]:
    """macOS 系统自带 textutil 兜底：转为 HTML 后解析，完整保留表格结构。"""
    if sys.platform != "darwin":
        return None, "非 macOS 平台"
    textutil = shutil.which("textutil") or ("/usr/bin/textutil" if os.path.isfile("/usr/bin/textutil") else None)
    if not textutil:
        return None, "未找到 textutil"

    try:
        with tempfile.TemporaryDirectory(prefix="tu_doc_") as tmp_dir:
            html_out = Path(tmp_dir) / "converted.html"
            proc = subprocess.run(
                [textutil, "-convert", "html", "-output", str(html_out), str(Path(file_path).resolve())],
                capture_output=True,
                text=True,
                timeout=timeout,
            )
            if proc.returncode != 0 or not html_out.is_file():
                err = (proc.stderr or proc.stdout or "").strip()[:200]
                return None, f"textutil 转换失败({proc.returncode}): {err}"
            parsed = parse_html_file(str(html_out), parser_label="textutil-html")
            if parsed.text.strip():
                return parsed, ""
            return None, "textutil 转换后文本为空"
    except subprocess.TimeoutExpired:
        return None, f"textutil 转换超时({timeout}s)"
    except Exception as e:
        return None, f"textutil 异常: {e}"


def _try_antiword_parse(file_path: str, timeout: int = 60) -> tuple[ParsedDocument | None, str]:
    antiword = shutil.which("antiword")
    if not antiword:
        return None, "未找到 antiword"
    try:
        proc = subprocess.run(
            [antiword, "-m", "UTF-8.txt", "-w", "0", str(Path(file_path).resolve())],
            capture_output=True,
            timeout=timeout,
        )
        if proc.returncode != 0:
            err = proc.stderr.decode("utf-8", errors="ignore").strip()[:200]
            return None, f"antiword 失败({proc.returncode}): {err}"
        text = proc.stdout.decode("utf-8", errors="replace").strip()
        if not text:
            return None, "antiword 输出为空"
        raw_blocks: list[str] = []
        for raw_ln in _split_lines_preserving_ff(text):
            if raw_ln == "\x0c":
                raw_blocks.append("\x0c")
            elif raw_ln.strip():
                raw_blocks.append(raw_ln.strip())
        paged_text, page_count, page_estimated = format_paged_blocks(raw_blocks)
        return (
            ParsedDocument(
                text=paged_text,
                tables=[],
                images=[],
                metadata={
                    "paragraph_count": sum(1 for b in raw_blocks if b != "\x0c"),
                    "table_count": 0,
                    "page_count": page_count,
                    "page_estimated": page_estimated,
                    "has_page_anchors": page_count > 0,
                    "parser": "antiword",
                },
            ),
            "",
        )
    except Exception as e:
        return None, f"antiword 异常: {e}"


# ============================================================================
# 纯 Python OLE2 (MS-CFB) + Word 97-2003 (MS-DOC FIB/PieceTable) 解析器
# ============================================================================

_FREESECT = 0xFFFFFFFF
_ENDOFCHAIN = 0xFFFFFFFE
_MAXREGSECT = 0xFFFFFFFA


class _Ole2Reader:
    """轻量纯 Python OLE2 Compound File Binary Format (MS-CFB) 读取器。"""

    def __init__(self, data: bytes) -> None:
        if len(data) < 512 or data[:8] != _OLE2_MAGIC:
            raise ValueError("不是有效的 OLE2 复合文档")
        self.data = data
        self.major_version = struct.unpack_from("<H", data, 26)[0]
        sector_shift = struct.unpack_from("<H", data, 30)[0]
        mini_sector_shift = struct.unpack_from("<H", data, 32)[0]
        if sector_shift not in (9, 12):
            sector_shift = 12 if self.major_version == 4 else 9
        if mini_sector_shift not in (6,):
            mini_sector_shift = 6

        self.sector_size = 1 << sector_shift
        self.mini_sector_size = 1 << mini_sector_shift
        self.first_dir_sector = struct.unpack_from("<I", data, 48)[0]
        self.mini_stream_cutoff = struct.unpack_from("<I", data, 56)[0] or 4096
        self.first_minifat_sector = struct.unpack_from("<I", data, 60)[0]
        self.num_minifat_sectors = struct.unpack_from("<I", data, 64)[0]
        self.first_difat_sector = struct.unpack_from("<I", data, 68)[0]
        self.num_difat_sectors = struct.unpack_from("<I", data, 72)[0]

        self.fat = self._load_fat()
        self.entries = self._load_directories()
        self.root_entry = self.entries[0] if self.entries else None
        self.minifat = self._load_minifat()
        self.mini_stream = self._load_mini_stream()

    def _read_sector(self, sid: int) -> bytes:
        offset = (sid + 1) * self.sector_size
        if offset < 0 or offset >= len(self.data):
            return b""
        return self.data[offset : offset + self.sector_size]

    def _read_chain(self, start_sid: int, fat_table: list[int], is_mini: bool = False) -> bytes:
        if start_sid > _MAXREGSECT:
            return b""
        chunks: list[bytes] = []
        visited: set[int] = set()
        sid = start_sid
        max_steps = len(fat_table) + 1
        steps = 0
        while sid <= _MAXREGSECT and sid not in visited and steps < max_steps:
            visited.add(sid)
            steps += 1
            if is_mini:
                off = sid * self.mini_sector_size
                if off >= len(self.mini_stream):
                    break
                chunks.append(self.mini_stream[off : off + self.mini_sector_size])
            else:
                sec = self._read_sector(sid)
                if not sec:
                    break
                chunks.append(sec)
            if sid >= len(fat_table):
                break
            sid = fat_table[sid]
        return b"".join(chunks)

    def _load_fat(self) -> list[int]:
        fat_sectors = [sid for sid in struct.unpack_from("<109I", self.data, 76) if sid <= _MAXREGSECT]
        difat_sid = self.first_difat_sector
        visited: set[int] = set()
        entries_per_difat = (self.sector_size // 4) - 1
        while (
            difat_sid <= _MAXREGSECT
            and difat_sid not in visited
            and len(visited) < max(self.num_difat_sectors, 1024)
        ):
            visited.add(difat_sid)
            sec = self._read_sector(difat_sid)
            if len(sec) < self.sector_size:
                break
            vals = struct.unpack_from(f"<{self.sector_size // 4}I", sec, 0)
            for sid in vals[:entries_per_difat]:
                if sid <= _MAXREGSECT:
                    fat_sectors.append(sid)
            difat_sid = vals[-1]

        fat: list[int] = []
        per_sector = self.sector_size // 4
        for fsid in fat_sectors:
            sec = self._read_sector(fsid)
            if len(sec) < self.sector_size:
                sec = sec.ljust(self.sector_size, b"\xff")
            fat.extend(struct.unpack_from(f"<{per_sector}I", sec, 0))
        return fat

    def _load_directories(self) -> list[dict]:
        raw = self._read_chain(self.first_dir_sector, self.fat, is_mini=False)
        entries: list[dict] = []
        for off in range(0, len(raw) - 127, 128):
            chunk = raw[off : off + 128]
            name_len = struct.unpack_from("<H", chunk, 64)[0]
            obj_type = chunk[66]
            if obj_type == 0 or name_len < 2 or name_len > 64:
                entries.append({"name": "", "type": 0, "start": _ENDOFCHAIN, "size": 0})
                continue
            name = chunk[: max(0, name_len - 2)].decode("utf-16-le", errors="ignore")
            start_sid = struct.unpack_from("<I", chunk, 116)[0]
            if self.major_version >= 4:
                size = struct.unpack_from("<Q", chunk, 120)[0]
            else:
                size = struct.unpack_from("<I", chunk, 120)[0]
            entries.append({"name": name, "type": obj_type, "start": start_sid, "size": size})
        return entries

    def _load_minifat(self) -> list[int]:
        if self.first_minifat_sector > _MAXREGSECT or self.num_minifat_sectors == 0:
            return []
        raw = self._read_chain(self.first_minifat_sector, self.fat, is_mini=False)
        count = len(raw) // 4
        return list(struct.unpack_from(f"<{count}I", raw, 0)) if count else []

    def _load_mini_stream(self) -> bytes:
        if not self.root_entry or self.root_entry["type"] != 5:
            return b""
        raw = self._read_chain(self.root_entry["start"], self.fat, is_mini=False)
        return raw[: self.root_entry["size"]]

    def read_stream(self, stream_name: str) -> bytes | None:
        target = stream_name.lower()
        for entry in self.entries:
            if entry["type"] == 2 and entry["name"].lower() == target:
                size = entry["size"]
                if size == 0:
                    return b""
                if size < self.mini_stream_cutoff and self.mini_stream and self.minifat:
                    raw = self._read_chain(entry["start"], self.minifat, is_mini=True)
                else:
                    raw = self._read_chain(entry["start"], self.fat, is_mini=False)
                return raw[:size]
        return None


def is_encrypted_ole2_doc(file_path: str) -> bool:
    """快速检测 OLE2 Word .doc 是否启用了密码加密（FibBase.fEncrypted）。"""
    try:
        data = Path(file_path).read_bytes()
        ole = _Ole2Reader(data)
        word_doc = ole.read_stream("WordDocument")
        if not word_doc or len(word_doc) < 12:
            return False
        w_ident = struct.unpack_from("<H", word_doc, 0)[0]
        if w_ident != 0xA5EC:
            return False
        flags = struct.unpack_from("<H", word_doc, 10)[0]
        return bool(flags & 0x0100)
    except Exception:
        return False


def _strip_word_fields(raw: str) -> str:
    """剥离 Word 域代码指令（\\x13 指令 \\x14 显示文本 \\x15），保留嵌套域中的可见文本。"""
    out: list[str] = []
    # 栈元素表示当前域层级是否处于显示区（已遇到 \x14）
    field_stack: list[bool] = []
    for ch in raw:
        if ch == "\x13":
            field_stack.append(False)
        elif ch == "\x14":
            if field_stack:
                field_stack[-1] = True
        elif ch == "\x15":
            if field_stack:
                field_stack.pop()
        else:
            if not field_stack or all(field_stack):
                out.append(ch)
    return "".join(out)


def _format_msdoc_raw_text(raw_text: str) -> tuple[list[str], list[dict]]:
    """将 Word Piece Table 提取的原始字符流清洗为段落与 Markdown 表格。"""
    cleaned = _strip_word_fields(raw_text)
    cleaned = cleaned.replace("\x1e", "-").replace("\x1f", "").replace("\xa0", " ")
    # 移除对象/批注/脚注锚点及 NUL
    cleaned = re.sub(r"[\x00\x01\x02\x03\x04\x05\x06\x08\x0e-\x12\x16-\x1d]", "", cleaned)

    text_parts: list[str] = []
    tables: list[dict] = []
    current_table_rows: list[list[str]] = []
    current_row_cells: list[str] = []
    expected_cols: int = 0
    table_idx = 0

    def _flush_row() -> None:
        nonlocal current_row_cells, expected_cols
        if current_row_cells:
            if any(c.strip() for c in current_row_cells):
                if expected_cols == 0:
                    expected_cols = len(current_row_cells)
                current_table_rows.append(current_row_cells)
            current_row_cells = []

    def _flush_table() -> None:
        nonlocal table_idx, current_table_rows, expected_cols
        _flush_row()
        if current_table_rows:
            tables.append({
                "index": table_idx,
                "headers": current_table_rows[0],
                "rows": current_table_rows[1:] if len(current_table_rows) > 1 else [],
            })
            table_idx += 1
            md = table_rows_to_markdown(current_table_rows)
            if md:
                text_parts.append(md)
            current_table_rows = []
            expected_cols = 0

    # 保留分页符 \x0c 作为独立分页边界，不再抹成普通换行
    normalized = cleaned.replace("\r\n", "\r").replace("\n", "\r")

    # 逐字符解析：普通段落以 \r 结尾，表格单元格以 \x07 结尾，行尾多一个 \x07（TTP），分页符以 \x0c 标记
    buf: list[str] = []
    i = 0
    n = len(normalized)
    while i < n:
        ch = normalized[i]
        if ch == "\x0c":
            para = re.sub(r"\s+", " ", "".join(buf).replace("\x0b", " ")).strip()
            buf.clear()
            _flush_table()
            if para:
                text_parts.append(para)
            text_parts.append("\x0c")
            i += 1
            continue
        if ch == "\x07":
            cell_text = clean_cell_text("".join(buf).replace("\x0b", " "))
            buf.clear()

            if expected_cols > 0:
                if len(current_row_cells) >= expected_cols and not cell_text:
                    # 已凑齐该行预期列数，紧随的空 \x07 即为行结束标记 (TTP)
                    _flush_row()
                else:
                    current_row_cells.append(cell_text)
                    # 凑齐预期列数后若紧跟行尾标记 \x07，立刻消费并结束本行
                    if (
                        len(current_row_cells) == expected_cols
                        and i + 1 < n
                        and normalized[i + 1] == "\x07"
                    ):
                        _flush_row()
                        i += 1
            else:
                # 尚未确定表头列数（表格首行）：空 \x07（且已有单元格）或紧跟第二个 \x07 结束首行
                if not cell_text and current_row_cells:
                    _flush_row()
                else:
                    current_row_cells.append(cell_text)
                    if i + 1 < n and normalized[i + 1] == "\x07":
                        _flush_row()
                        i += 1
        elif ch == "\r":
            if current_row_cells:
                # 处于表格行中：仅当后续还存在 \x07 时视为单元格内换行，否则说明表格已结束
                if "\x07" in normalized[i + 1 :]:
                    buf.append(" ")
                else:
                    para = re.sub(r"\s+", " ", "".join(buf).replace("\x0b", " ")).strip()
                    buf.clear()
                    _flush_table()
                    if para:
                        text_parts.append(para)
            else:
                para = re.sub(r"\s+", " ", "".join(buf).replace("\x0b", " ")).strip()
                buf.clear()
                if para:
                    _flush_table()
                    text_parts.append(para)
        else:
            buf.append(ch)
        i += 1

    tail = re.sub(r"\s+", " ", "".join(buf).replace("\x0b", " ")).strip()
    if current_row_cells or current_table_rows:
        _flush_table()
        if tail:
            text_parts.append(tail)
    elif tail:
        text_parts.append(tail)

    return text_parts, tables


def parse_ole2_doc_pure_python(file_path: str) -> ParsedDocument:
    """纯 Python 解析标准 Word 97-2003 二进制 .doc（MS-CFB + MS-DOC FIB/PieceTable）。"""
    data = Path(file_path).read_bytes()
    ole = _Ole2Reader(data)
    word_doc = ole.read_stream("WordDocument")
    if not word_doc or len(word_doc) < 68:
        raise ValueError("OLE2 文档缺少有效的 WordDocument 流（可能为老版 WPS 或非 Word 文件）")

    w_ident = struct.unpack_from("<H", word_doc, 0)[0]
    if w_ident != 0xA5EC:
        raise ValueError(f"非 Word 97-2003 文档标识 (wIdent=0x{w_ident:04X})")

    flags = struct.unpack_from("<H", word_doc, 10)[0]
    if flags & 0x0100:
        raise ValueError("该 .doc 文档已加密或受密码保护，请先在 Word 中解除密码后再上传")

    table_stream_name = "1Table" if (flags & 0x0200) else "0Table"
    table_stream = ole.read_stream(table_stream_name)
    if not table_stream:
        raise ValueError(f"缺少 {table_stream_name} 流，文档结构不完整")

    # 按 MS-DOC 规范顺序步进 FIB: FibBase(32) -> csw + FibRgW -> cslw + FibRgLw -> cbRgFcLcb + FibRgFcLcb
    pos = 32
    csw = struct.unpack_from("<H", word_doc, pos)[0]
    pos += 2 + csw * 2
    if pos + 2 > len(word_doc):
        raise ValueError("FIB FibRgW 结构截断")

    cslw = struct.unpack_from("<H", word_doc, pos)[0]
    fib_rg_lw_start = pos + 2
    pos = fib_rg_lw_start + cslw * 4
    if pos + 2 > len(word_doc) or cslw < 4:
        raise ValueError("FIB FibRgLw 结构截断")

    ccp_text = struct.unpack_from("<I", word_doc, fib_rg_lw_start + 3 * 4)[0]
    ccp_ftn = struct.unpack_from("<I", word_doc, fib_rg_lw_start + 4 * 4)[0] if cslw > 4 else 0
    ccp_hdd = struct.unpack_from("<I", word_doc, fib_rg_lw_start + 5 * 4)[0] if cslw > 5 else 0
    ccp_atn = struct.unpack_from("<I", word_doc, fib_rg_lw_start + 7 * 4)[0] if cslw > 7 else 0
    ccp_edn = struct.unpack_from("<I", word_doc, fib_rg_lw_start + 8 * 4)[0] if cslw > 8 else 0
    ccp_txbx = struct.unpack_from("<I", word_doc, fib_rg_lw_start + 9 * 4)[0] if cslw > 9 else 0

    cb_rg_fc_lcb = struct.unpack_from("<H", word_doc, pos)[0]
    fib_rg_fc_lcb_start = pos + 2
    # FibRgFcLcb97 第 33 对 (0-based) 为 (fcClx, lcbClx)
    clx_entry_off = fib_rg_fc_lcb_start + 33 * 8
    if cb_rg_fc_lcb <= 33 or clx_entry_off + 8 > len(word_doc):
        raise ValueError("FIB 中未找到有效的 Clx 偏移信息")

    fc_clx, lcb_clx = struct.unpack_from("<II", word_doc, clx_entry_off)
    if lcb_clx == 0 or fc_clx + lcb_clx > len(table_stream):
        raise ValueError("Clx 表越界或为空")

    clx = table_stream[fc_clx : fc_clx + lcb_clx]

    # 跳过 Prc (0x01)，定位 Pcdt (0x02)
    cpos = 0
    plc_pcd = b""
    while cpos < len(clx):
        clxt = clx[cpos]
        cpos += 1
        if clxt == 0x01:
            if cpos + 2 > len(clx):
                break
            cb_grpprl = struct.unpack_from("<H", clx, cpos)[0]
            cpos += 2 + cb_grpprl
        elif clxt == 0x02:
            if cpos + 4 > len(clx):
                break
            lcb_plc = struct.unpack_from("<I", clx, cpos)[0]
            cpos += 4
            plc_pcd = clx[cpos : cpos + lcb_plc]
            break
        else:
            break

    if len(plc_pcd) < 16:
        raise ValueError("Clx 中缺少有效的 Piece Table (PlcPcd)")

    piece_count = (len(plc_pcd) - 4) // 12
    if piece_count <= 0:
        raise ValueError("Piece Table 中无文本片段")

    cps = struct.unpack_from(f"<{piece_count + 1}I", plc_pcd, 0)
    pcd_base = (piece_count + 1) * 4

    pieces: list[str] = []
    for i in range(piece_count):
        char_len = cps[i + 1] - cps[i]
        if char_len <= 0:
            continue
        pcd_off = pcd_base + i * 8
        if pcd_off + 8 > len(plc_pcd):
            break
        fc_raw = struct.unpack_from("<I", plc_pcd, pcd_off + 2)[0]
        is_compressed = bool(fc_raw & 0x40000000)
        raw_offset = fc_raw & 0x3FFFFFFF
        if is_compressed:
            byte_off = raw_offset // 2
            chunk = word_doc[byte_off : byte_off + char_len]
            pieces.append(chunk.decode("cp1252", errors="replace"))
        else:
            byte_off = raw_offset
            chunk = word_doc[byte_off : byte_off + char_len * 2]
            pieces.append(chunk.decode("utf-16-le", errors="replace"))

    full_stream_text = "".join(pieces)
    main_raw = full_stream_text[:ccp_text] if ccp_text > 0 else full_stream_text

    # 若正文包含文本框，补充文本框文字（跳过脚注/页眉/批注/尾注）
    txbx_raw = ""
    if ccp_txbx > 0 and ccp_text > 0:
        txbx_start = ccp_text + ccp_ftn + ccp_hdd + ccp_atn + ccp_edn
        if txbx_start < len(full_stream_text):
            txbx_raw = full_stream_text[txbx_start : txbx_start + ccp_txbx]

    text_parts, tables = _format_msdoc_raw_text(main_raw)
    if txbx_raw:
        tb_parts, tb_tables = _format_msdoc_raw_text(txbx_raw)
        if tb_parts:
            text_parts.extend(tb_parts)
        for tbl in tb_tables:
            tbl["index"] = len(tables)
            tables.append(tbl)

    paged_text, page_count, page_estimated = format_paged_blocks(text_parts)

    return ParsedDocument(
        text=paged_text,
        tables=tables,
        images=[],
        metadata={
            "paragraph_count": sum(1 for p in text_parts if p != "\x0c"),
            "table_count": len(tables),
            "page_count": page_count,
            "page_estimated": page_estimated,
            "has_page_anchors": page_count > 0,
            "parser": "ole2-msdoc",
        },
    )


# ============================================================================
# 纯 Python RTF 文本提取器（兜底处理 RTF 伪装 .doc）
# ============================================================================

_RTF_SKIP_DESTINATIONS = {
    "fonttbl", "colortbl", "stylesheet", "info", "pict", "object",
    "header", "footer", "headerl", "headerr", "headerf",
    "footerl", "footerr", "footerf", "fldinst", "listtable",
    "listoverridetable", "revtbl", "rsidtbl", "generator",
    "themedata", "colorschememapping", "latentstyles", "datastore",
    "xmlnstbl", "mmathPr", "datafield", "bkmkstart", "bkmkend",
}

_RTF_CP_MAP = {
    936: "gb18030",
    950: "big5",
    932: "cp932",
    949: "cp949",
    1252: "cp1252",
    65001: "utf-8",
}


def parse_rtf_pure_python(file_path: str) -> ParsedDocument:
    """纯 Python 解析 RTF 伪装 .doc 文档，支持中文 ANSI 代码页与 Unicode 转义。"""
    raw = Path(file_path).read_bytes().decode("latin-1", errors="ignore")

    cpg_match = re.search(r"\\ansicpg(\d+)", raw[:2048])
    cpg = int(cpg_match.group(1)) if cpg_match else 936
    ansi_encoding = _RTF_CP_MAP.get(cpg, f"cp{cpg}" if cpg else "gb18030")

    out: list[str] = []
    hex_buf = bytearray()
    # stack: (uc_skip_count, ignorable_group)
    stack: list[tuple[int, bool]] = []
    uc = 1
    ignorable = False

    def _flush_hex() -> None:
        if not hex_buf:
            return
        try:
            out.append(hex_buf.decode(ansi_encoding, errors="replace"))
        except LookupError:
            out.append(hex_buf.decode("gb18030", errors="replace"))
        hex_buf.clear()

    i = 0
    n = len(raw)
    while i < n:
        ch = raw[i]
        if ch == "{":
            _flush_hex()
            stack.append((uc, ignorable))
            i += 1
        elif ch == "}":
            _flush_hex()
            if stack:
                uc, ignorable = stack.pop()
            i += 1
        elif ch == "\\":
            i += 1
            if i >= n:
                break
            nxt = raw[i]
            if nxt in ("\\", "{", "}"):
                _flush_hex()
                if not ignorable:
                    out.append(nxt)
                i += 1
            elif nxt == "*":
                _flush_hex()
                ignorable = True
                i += 1
            elif nxt == "'":
                if i + 2 < n:
                    hex_str = raw[i + 1 : i + 3]
                    if not ignorable:
                        try:
                            hex_buf.append(int(hex_str, 16))
                        except ValueError:
                            pass
                    i += 3
                else:
                    i += 1
            elif nxt in ("\r", "\n"):
                _flush_hex()
                if not ignorable:
                    out.append("\n")
                i += 1
            elif nxt == "~":
                _flush_hex()
                if not ignorable:
                    out.append(" ")
                i += 1
            elif nxt in ("-", "_"):
                _flush_hex()
                if not ignorable and nxt == "_":
                    out.append("-")
                i += 1
            elif nxt.isalpha():
                _flush_hex()
                start = i
                while i < n and raw[i].isalpha():
                    i += 1
                word = raw[start:i]
                sign = 1
                if i < n and raw[i] == "-":
                    sign = -1
                    i += 1
                num_start = i
                while i < n and raw[i].isdigit():
                    i += 1
                param = sign * int(raw[num_start:i]) if i > num_start else None
                if i < n and raw[i] == " ":
                    i += 1

                if word in _RTF_SKIP_DESTINATIONS:
                    ignorable = True
                elif word == "uc" and param is not None:
                    uc = max(0, param)
                elif not ignorable:
                    if word == "u" and param is not None:
                        codepoint = param if param >= 0 else param + 65536
                        try:
                            out.append(chr(codepoint))
                        except ValueError:
                            pass
                        # 跳过紧随的 uc 个回退字符（可能是 \'xx 或单字符）
                        skipped = 0
                        while skipped < uc and i < n:
                            if raw[i] == "\\" and i + 3 < n and raw[i + 1] == "'":
                                i += 4
                            elif raw[i] in ("{", "}"):
                                break
                            else:
                                i += 1
                            skipped += 1
                    elif word == "page":
                        out.append("\n\x0c\n")
                    elif word in ("par", "line", "row"):
                        out.append("\n")
                    elif word in ("tab", "cell"):
                        out.append("\t")
                    elif word == "emdash":
                        out.append("—")
                    elif word == "endash":
                        out.append("–")
                    elif word in ("lquote", "rquote"):
                        out.append("'")
                    elif word in ("ldblquote", "rdblquote"):
                        out.append('"')
            else:
                _flush_hex()
                i += 1
        elif ch in ("\r", "\n"):
            i += 1
        else:
            _flush_hex()
            if not ignorable:
                out.append(ch)
            i += 1

    _flush_hex()
    raw_lines = _split_lines_preserving_ff("".join(out))
    blocks: list[str] = []
    for ln in raw_lines:
        if ln == "\x0c":
            blocks.append("\x0c")
            continue
        cleaned_ln = re.sub(r"[ \t]+", " ", ln).strip()
        if cleaned_ln:
            blocks.append(cleaned_ln)

    paged_text, page_count, page_estimated = format_paged_blocks(blocks)

    return ParsedDocument(
        text=paged_text,
        tables=[],
        images=[],
        metadata={
            "paragraph_count": sum(1 for b in blocks if b != "\x0c"),
            "table_count": 0,
            "page_count": page_count,
            "page_estimated": page_estimated,
            "has_page_anchors": page_count > 0,
            "parser": "rtf-pure-python",
        },
    )


def _looks_like_plain_text(raw: bytes) -> bool:
    if not raw or b"\x00" in raw[:4096]:
        return False
    sample = raw[:4096]
    # 控制字符占比极低才视作纯文本，避免把二进制文件当乱码吞下
    ctrl = sum(1 for b in sample if b < 32 and b not in (9, 10, 13))
    return ctrl / len(sample) < 0.02


def parse_legacy_word_document(
    file_path: str,
    parse_docx_fn,
) -> ParsedDocument:
    """统一解析非 OOXML 的 Word 文档（.doc/.wps/伪装 .doc）。

    策略：
    1. HTML / MHTML / WordML 伪装 .doc -> 直接结构化提取（极速且保留表格），为空时再走转换器；
    2. OLE2 二进制 .doc -> 先检测加密；优先 LibreOffice/Word COM 转 .docx 后复用 `parse_docx_fn`；
       无转换器时依次回退 macOS textutil(HTML) -> 纯 Python MS-DOC PieceTable -> antiword；
    3. RTF 伪装 .doc -> 优先 LibreOffice/Word COM -> macOS textutil(HTML) -> 纯 Python RTF；
    4. 未知二进制（如老版 WPS 私有格式）-> 优先 LibreOffice/Word COM；若是纯文本改后缀则安全解码。
    """
    kind = detect_word_file_kind(file_path)
    errors: list[str] = []

    if kind == "ooxml":
        return parse_docx_fn(file_path)

    # 1) HTML / MHTML / WordML：先零依赖直接解析（速度快且保留标题/表格）
    if kind in ("html", "mhtml", "wordml"):
        try:
            if kind == "html":
                parsed = parse_html_file(file_path)
            elif kind == "mhtml":
                parsed = parse_mhtml_file(file_path)
            else:
                parsed = parse_wordml_file(file_path)
            if parsed.text.strip():
                parsed.metadata["detected_format"] = kind
                return parsed
            errors.append(f"{kind} 直接解析未提取到正文")
        except Exception as e:
            errors.append(f"{kind} 直接解析失败: {e}")

    # 2) OLE2 提前检测加密，给出明确可操作提示
    if kind == "ole2" and is_encrypted_ole2_doc(file_path):
        raise ValueError("该 .doc 文档已加密或受密码保护，请先在 Word 中解除密码后再上传")

    # 3) 高保真路径：LibreOffice / Windows Word(WPS) COM 转标准 .docx 后复用 DocxParser
    with tempfile.TemporaryDirectory(prefix="doc_conv_") as conv_dir:
        converted_docx, conv_method, conv_errors = convert_to_docx(file_path, conv_dir)
        errors.extend(conv_errors)
        if converted_docx:
            try:
                parsed = parse_docx_fn(converted_docx)
                parsed.metadata["parser"] = f"python-docx({conv_method})"
                parsed.metadata["converted_from"] = Path(file_path).suffix.lower() or kind
                parsed.metadata["detected_format"] = kind
                return parsed
            except Exception as e:
                errors.append(f"转换后的 .docx 解析失败: {e}")

    # 4) macOS 系统自带 textutil 兜底（转 HTML 保留表格结构）
    if kind in ("ole2", "rtf", "html", "wordml"):
        tu_doc, tu_err = _try_macos_textutil_parse(file_path)
        if tu_doc is not None and tu_doc.text.strip():
            tu_doc.metadata["detected_format"] = kind
            return tu_doc
        if tu_err:
            errors.append(tu_err)

    # 5) 零外部依赖纯 Python 兜底
    if kind == "ole2":
        try:
            parsed = parse_ole2_doc_pure_python(file_path)
            if parsed.text.strip():
                parsed.metadata["detected_format"] = kind
                return parsed
            errors.append("纯 Python MS-DOC 解析未提取到正文")
        except Exception as e:
            if "加密" in str(e):
                raise
            errors.append(f"纯 Python MS-DOC 解析失败: {e}")

        aw_doc, aw_err = _try_antiword_parse(file_path)
        if aw_doc is not None and aw_doc.text.strip():
            aw_doc.metadata["detected_format"] = kind
            return aw_doc
        if aw_err:
            errors.append(aw_err)

    elif kind == "rtf":
        try:
            parsed = parse_rtf_pure_python(file_path)
            if parsed.text.strip():
                parsed.metadata["detected_format"] = kind
                return parsed
            errors.append("纯 Python RTF 解析未提取到正文")
        except Exception as e:
            errors.append(f"纯 Python RTF 解析失败: {e}")

    elif kind == "unknown":
        raw = Path(file_path).read_bytes()
        if _looks_like_plain_text(raw):
            text = _decode_bytes(raw).strip()
            if text:
                with_ff = re.sub(r"\\page(?![a-zA-Z0-9_])", "\x0c", text)
                raw_blocks = [
                    "\x0c" if ln == "\x0c" else ln
                    for ln in _split_lines_preserving_ff(with_ff)
                    if ln == "\x0c" or ln.strip()
                ]
                paged_text, page_count, page_estimated = format_paged_blocks(raw_blocks)
                return ParsedDocument(
                    text=paged_text,
                    tables=[],
                    images=[],
                    metadata={
                        "paragraph_count": sum(1 for b in raw_blocks if b != "\x0c"),
                        "table_count": 0,
                        "page_count": page_count,
                        "page_estimated": page_estimated,
                        "has_page_anchors": page_count > 0,
                        "parser": "plain-text-fallback",
                        "detected_format": "plain_text",
                    },
                )

    ext = Path(file_path).suffix.lower()
    summary = "；".join(e for e in errors if e)[:360]
    if ext == ".wps":
        raise ValueError(
            f"无法解析老版 WPS 文档（{summary or '当前环境缺少 LibreOffice/WPS 转换工具'}），"
            "建议安装 LibreOffice 或在 WPS 中另存为 .docx 后重新上传"
        )
    raise ValueError(
        f"无法解析该 Word 文档（检测格式: {kind}；{summary or '文件可能已损坏或受保护'}），"
        "建议安装 LibreOffice 或在 Word 中另存为 .docx 后重新上传"
    )
