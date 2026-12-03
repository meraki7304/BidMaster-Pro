from __future__ import annotations

import re

from core.doc_engine.parsers.base import ParsedDocument
from core.doc_engine.parsers.legacy_doc import format_paged_blocks

_EXPLICIT_PAGE_BREAK_RE = re.compile(r"\x0c|\\page(?![a-zA-Z0-9_])")


def _split_text_into_blocks(text: str) -> list[str]:
    """按显式分页符（\\x0c / \\page）与段落/表格边界切分纯文本块。"""
    if not text or not text.strip():
        return []

    raw_pages = _EXPLICIT_PAGE_BREAK_RE.split(text)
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

        # 无显式分页符时，按行/表格块收集以便长文本按行边界估算分页，同时不拆散连续 Markdown 表格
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
                while j < n and (lines[j].strip().startswith("|") or lines[j].strip().count("|") >= 2):
                    tbl_lines.append(lines[j])
                    j += 1
                blocks.append("\n".join(tbl_lines))
                i = j
            else:
                blocks.append(line)
                i += 1

    return blocks


class TxtParser:
    def parse(self, file_path: str) -> ParsedDocument:
        encodings = ["utf-8-sig", "utf-8", "gbk", "gb18030", "latin-1"]
        text = None
        used_encoding = "utf-8"

        for encoding in encodings:
            try:
                with open(file_path, "r", encoding=encoding) as f:
                    text = f.read()
                used_encoding = encoding
                break
            except (UnicodeDecodeError, UnicodeError):
                continue

        if text is None:
            try:
                import chardet
                with open(file_path, "rb") as f:
                    raw = f.read()
                detected = chardet.detect(raw)
                encoding = detected.get("encoding", "utf-8")
                text = raw.decode(encoding, errors="replace")
                used_encoding = encoding
            except Exception:
                text = ""

        blocks = _split_text_into_blocks(text or "")
        paged_text, page_count, page_estimated = format_paged_blocks(
            blocks,
            estimate_threshold=1200,
            target_page_chars=1050,
        )

        return ParsedDocument(
            text=paged_text,
            tables=[],
            images=[],
            metadata={
                "encoding": used_encoding,
                "page_count": page_count,
                "page_estimated": page_estimated,
                "has_page_anchors": page_count > 0,
                "parser": "txt",
            },
        )
