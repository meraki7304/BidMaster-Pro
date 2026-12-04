from __future__ import annotations

import re
from typing import Any

from core.doc_engine.parsers.pdf_parser import DOC_ANCHOR_RE, PAGE_ANCHOR_RE

# 保留公开常量名以兼容可能的外部引用
SECTION_PATTERNS = [
    re.compile(r"^#{1,6}\s+\S"),
    re.compile(r"^第[一二三四五六七八九十百千万零〇\d]+(?:部分|[章篇编册卷])"),
    re.compile(r"^第[一二三四五六七八九十百千万零〇\d]+节"),
    re.compile(r"^[一二三四五六七八九十百]+[、．.]\s*\S"),
    re.compile(r"^[（(][一二三四五六七八九十百]+[)）]\s*\S"),
    re.compile(r"^\d+(?:[\.．]\d+)+(?:[\.．、])?\s*\S"),
    re.compile(r"^(?:附[件表录]|格式)\s*(?:[一二三四五六七八九十百千]+|\d+(?:[\.\-]\d+)*|[A-Z])"),
]

_MD_HEADING_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*#*\s*$")
_TOC_DOT_LINE_RE = re.compile(
    r"(?:\.{3,}|…{2,}|·{3,}|。{3,}|_{4,}|─{3,}|-{4,})\s*\d*\s*$|\t+\s*\d{1,4}\s*$"
)
_CHAPTER_L1_RE = re.compile(
    r"^第[一二三四五六七八九十百千万零〇\d]+(?:部分|[章篇编册卷])(?:$|\s+.*|[:：、.\-—].*|[^\s，。；！？]{1,40}$)"
)
_CHAPTER_L2_RE = re.compile(
    r"^第[一二三四五六七八九十百千万零〇\d]+节(?:$|\s+.*|[:：、.\-—].*|[^\s，。；！？]{1,40}$)"
)
_CHAPTER_PROSE_FOLLOW_RE = re.compile(
    r"^第[一二三四五六七八九十百千万零〇\d]+(?:部分|[章篇编册卷节])"
    r"(?:中|里|的|所|规定|明确|要求|提出|指出|所述|提到|已经|已对|应|须|需|为|是|有|将|按|见|详见)"
)
_CN_TOP_ENUM_RE = re.compile(r"^[一二三四五六七八九十百]+[、．.]\s*(\S.*)$")
_CN_PAREN_ENUM_RE = re.compile(r"^[（(][一二三四五六七八九十百]+[)）]\s*(\S.*)$")
_MULTI_NUM_RE = re.compile(r"^(\d+(?:[\.．]\d+)+)(?:[\.．、])?(?:\s+(.+)|([^\d\.．、\s].+))$")
_ATTACH_HEADING_RE = re.compile(
    r"^(?:附[件表录]|格式)\s*(?:[一二三四五六七八九十百千]+|\d+(?:[\.\-]\d+)*|[A-Z])"
    r"(?:$|\s+.*|[:：、.\-—].*)"
)
_ATTACH_PROSE_FOLLOW_RE = re.compile(
    r"^(?:附[件表录]|格式)\s*(?:[一二三四五六七八九十百千]+|\d+(?:[\.\-]\d+)*|[A-Z])"
    r"(?:须|需|应|应当|必须|详见|参见|见|请|由|按|为|不|可|已经|已|中|的)"
)
_UNIT_AFTER_NUM_RE = re.compile(
    r"^(?:%|‰|万元|亿元|元(?:人民币)?|人民币|美元|USD|RMB|MB|GB|TB|KB|"
    r"GHz|MHz|kHz|Hz|mm|cm|km|kg|mg|℃|°C|Mbps|Gbps|年|月|日|天|小时|分钟|秒|倍|人次)"
    r"(?:$|[\s，。；,.;（(）)])",
    re.IGNORECASE,
)
_HAS_TITLE_WORD_RE = re.compile(r"[\u4e00-\u9fff]|[A-Za-z]{2,}")
_SENTENCE_END_CHARS = ("。", "；", ";", "！", "!", "？", "?", "，", ",")


def _is_table_line(line: str) -> bool:
    s = line.strip()
    if not s or "|" not in s:
        return False
    return s.startswith("|") or s.endswith("|") or s.count("|") >= 2


def _normalize_title_key(title: str) -> str:
    s = re.sub(r"^#{1,6}\s+", "", (title or "").strip())
    s = re.sub(r"[\s:：、.\-—_()（）《》【】\[\]]+", "", s)
    return s.lower()


def _match_heading_line(line: str, *, has_l1_in_doc: bool) -> tuple[str, int] | None:
    """判断单行是否为有效章节标题，返回 (clean_title, level) 或 None。"""
    s = (line or "").strip()
    if not s or _is_table_line(s):
        return None
    if _TOC_DOT_LINE_RE.search(s):
        return None

    # 1) Markdown 标题行（通常由 DOCX Heading / outlineLvl 或 Markdown 原文产生）
    md_m = _MD_HEADING_RE.match(s)
    if md_m:
        hashes, raw_title = md_m.group(1), md_m.group(2).strip()
        if not raw_title or len(raw_title) > 120 or _TOC_DOT_LINE_RE.search(raw_title):
            return None
        level = max(1, min(6, len(hashes)))
        return raw_title[:120], level

    # 非 Markdown 原生行：过滤明显正文长句与句末标点
    if len(s) > 85:
        return None
    if s.endswith(_SENTENCE_END_CHARS) or "。" in s:
        return None

    # 2) 第一级：第X章 / 篇 / 部分 / 编 / 册 / 卷
    if _CHAPTER_L1_RE.match(s) and not _CHAPTER_PROSE_FOLLOW_RE.match(s):
        return s[:120], 1

    # 3) 第二级：第X节
    if _CHAPTER_L2_RE.match(s) and not _CHAPTER_PROSE_FOLLOW_RE.match(s):
        return s[:120], 2

    # 4) 附件 / 格式 / 附表 / 附录标题行
    if _ATTACH_HEADING_RE.match(s) and not _ATTACH_PROSE_FOLLOW_RE.match(s):
        if len(s) <= 70:
            return s[:120], (2 if has_l1_in_doc else 1)

    # 5) 多级数字编号：1.1 (level=2), 1.1.1 (level=3), 1.1.1.1+ (level=4)
    num_m = _MULTI_NUM_RE.match(s)
    if num_m:
        num_prefix = num_m.group(1)
        rest = (num_m.group(2) or num_m.group(3) or "").strip()
        parts = [p for p in re.split(r"[\.．]", num_prefix) if p]
        if len(parts) >= 2 and rest:
            try:
                first_num = int(parts[0])
            except ValueError:
                first_num = 0
            if 1 <= first_num <= 99 and not _UNIT_AFTER_NUM_RE.match(rest) and _HAS_TITLE_WORD_RE.search(rest):
                if len(s) <= 75 and not rest.endswith(("：", ":")):
                    level = min(len(parts), 4)
                    return s[:120], level

    # 6) 中文序号标题：一、 / （一）
    cn_m = _CN_TOP_ENUM_RE.match(s) or _CN_PAREN_ENUM_RE.match(s)
    if cn_m:
        rest = cn_m.group(1).strip()
        if rest and len(s) <= 65 and not rest.endswith(("：", ":")):
            # 过滤包含明显长复句逗号的普通条目（短小并列标题允许 1 个顿号）
            if rest.count("，") == 0 and rest.count(",") == 0:
                return s[:120], 2

    return None


class SectionDetector:
    def __init__(self, llm_gateway: Any | None = None):
        self.llm = llm_gateway

    def detect(
        self,
        text: str,
        use_ai_fallback: bool = False,
        toc: list[dict[str, Any]] | None = None,
        *,
        default_doc_id: str = "",
        default_file_name: str = "",
    ) -> list[dict[str, Any]]:
        sections = self._regex_detect(
            text,
            toc=toc,
            default_doc_id=default_doc_id,
            default_file_name=default_file_name,
        )
        if not sections and use_ai_fallback and self.llm:
            ai_sections = self._ai_detect_sync(text)
            sections = self._normalize_ai_sections(
                ai_sections,
                text,
                default_doc_id=default_doc_id,
                default_file_name=default_file_name,
            )
        return sections

    async def detect_async(
        self,
        text: str,
        use_ai_fallback: bool = True,
        toc: list[dict[str, Any]] | None = None,
        *,
        default_doc_id: str = "",
        default_file_name: str = "",
    ) -> list[dict[str, Any]]:
        sections = self._regex_detect(
            text,
            toc=toc,
            default_doc_id=default_doc_id,
            default_file_name=default_file_name,
        )
        if not sections and use_ai_fallback and self.llm:
            ai_sections = await self._ai_detect(text)
            sections = self._normalize_ai_sections(
                ai_sections,
                text,
                default_doc_id=default_doc_id,
                default_file_name=default_file_name,
            )
        return sections

    def _regex_detect(
        self,
        text: str,
        *,
        toc: list[dict[str, Any]] | None = None,
        default_doc_id: str = "",
        default_file_name: str = "",
    ) -> list[dict[str, Any]]:
        if not text:
            return []

        lines = text.splitlines()
        line_pages: dict[int, int | None] = {}
        line_is_anchor: set[int] = set()
        doc_infos: dict[int, dict[str, Any]] = {}

        doc_seq = 0
        current_doc_id = default_doc_id
        current_file_name = default_file_name
        current_page: int | None = None
        has_l1_in_doc = False

        def _ensure_doc(seq: int, doc_id: str, file_name: str, line_no: int) -> dict[str, Any]:
            info = doc_infos.get(seq)
            if info is None:
                info = {
                    "doc_seq": seq,
                    "doc_id": doc_id,
                    "file_name": file_name,
                    "line_start": line_no,
                    "line_end": line_no,
                    "max_page": None,
                    "page_first_line": {},  # page_no -> first 1-based line_no
                    "page_lines": {},       # page_no -> list of 1-based line_nos
                }
                doc_infos[seq] = info
            return info

        raw_nodes: list[dict[str, Any]] = []

        for line_no, raw_line in enumerate(lines, start=1):
            stripped = raw_line.strip()

            doc_m = DOC_ANCHOR_RE.match(stripped)
            if doc_m:
                if doc_seq in doc_infos or line_no > 1:
                    doc_seq += 1
                current_doc_id = doc_m.group(1).strip()
                current_file_name = doc_m.group(2).strip()
                current_page = None
                has_l1_in_doc = False
                line_is_anchor.add(line_no)
                line_pages[line_no] = None
                _ensure_doc(doc_seq, current_doc_id, current_file_name, line_no)
                continue

            info = _ensure_doc(doc_seq, current_doc_id, current_file_name, line_no)
            info["line_end"] = line_no

            page_m = PAGE_ANCHOR_RE.match(stripped)
            if page_m:
                current_page = int(page_m.group(1))
                line_is_anchor.add(line_no)
                line_pages[line_no] = current_page
                if info["max_page"] is None or current_page > info["max_page"]:
                    info["max_page"] = current_page
                info["page_first_line"].setdefault(current_page, line_no)
                info["page_lines"].setdefault(current_page, []).append(line_no)
                continue

            line_pages[line_no] = current_page
            if current_page is not None:
                info["page_lines"].setdefault(current_page, []).append(line_no)

            matched = _match_heading_line(stripped, has_l1_in_doc=has_l1_in_doc)
            if matched is not None:
                title, level = matched
                if level == 1:
                    has_l1_in_doc = True
                raw_nodes.append({
                    "_doc_seq": doc_seq,
                    "_order": len(raw_nodes),
                    "title": title,
                    "level": level,
                    "doc_id": current_doc_id,
                    "file_name": current_file_name,
                    "page_start": current_page,
                    "page_end": None,
                    "line_start": line_no,
                    "line_end": line_no,
                })

        if toc:
            raw_nodes = self._merge_pdf_toc(raw_nodes, toc, doc_infos, lines, line_pages)

        return self._finalize_sections(raw_nodes, doc_infos, lines, line_pages, line_is_anchor)

    def _merge_pdf_toc(
        self,
        nodes: list[dict[str, Any]],
        toc: list[dict[str, Any]],
        doc_infos: dict[int, dict[str, Any]],
        lines: list[str],
        line_pages: dict[int, int | None] | None = None,
    ) -> list[dict[str, Any]]:
        if not toc or not doc_infos:
            return nodes

        merged = list(nodes)
        default_seq = min(doc_infos.keys())

        def _pick_doc_seq(entry: dict[str, Any]) -> int:
            e_id = str(entry.get("doc_id") or "").strip()
            e_name = str(entry.get("file_name") or "").strip()
            if e_id:
                for seq, info in doc_infos.items():
                    if info["doc_id"] == e_id:
                        return seq
            if e_name:
                for seq, info in doc_infos.items():
                    if info["file_name"] == e_name:
                        return seq
            return default_seq

        def _locate_line_for_toc(doc_info: dict[str, Any], title: str, page_no: int | None) -> int:
            norm_title = _normalize_title_key(title)
            if page_no is not None and page_no in doc_info["page_lines"]:
                pg_lines = doc_info["page_lines"][page_no]
                for ln in pg_lines:
                    ln_norm = _normalize_title_key(lines[ln - 1])
                    if ln_norm and norm_title and (norm_title in ln_norm or ln_norm in norm_title):
                        return ln
                return doc_info["page_first_line"].get(page_no, doc_info["line_start"])
            # 无页码锚点时尝试全文首行匹配标题
            if norm_title:
                for ln in range(doc_info["line_start"], doc_info["line_end"] + 1):
                    ln_norm = _normalize_title_key(lines[ln - 1])
                    if ln_norm and (norm_title == ln_norm or norm_title in ln_norm):
                        return ln
            return doc_info["line_start"]

        for idx, entry in enumerate(toc):
            if not isinstance(entry, dict):
                continue
            title = str(entry.get("title") or "").strip()[:120]
            if not title:
                continue
            try:
                level = max(1, min(6, int(entry.get("level") or 1)))
            except (TypeError, ValueError):
                level = 1
            raw_page = entry.get("page")
            page_no: int | None = None
            if raw_page is not None:
                try:
                    p_int = int(raw_page)
                    if p_int > 0:
                        page_no = p_int
                except (TypeError, ValueError):
                    pass

            target_seq = _pick_doc_seq(entry)
            doc_info = doc_infos[target_seq]
            norm_toc = _normalize_title_key(title)

            # 查找是否已存在同一文档的同标题节点
            existing = None
            for node in merged:
                if node["_doc_seq"] != target_seq:
                    continue
                norm_node = _normalize_title_key(node["title"])
                if not norm_node or not norm_toc:
                    continue
                same_title = norm_node == norm_toc or (
                    len(norm_toc) >= 4 and (norm_toc in norm_node or norm_node in norm_toc)
                )
                if same_title:
                    # 若二者均有页码且相差超过 1 页，视为不同章节（如同名重复小节）
                    if page_no is not None and node["page_start"] is not None:
                        if abs(node["page_start"] - page_no) <= 1:
                            existing = node
                            break
                    else:
                        existing = node
                        break

            if existing is not None:
                if existing["page_start"] is None and page_no is not None:
                    existing["page_start"] = page_no
                continue

            line_start = _locate_line_for_toc(doc_info, title, page_no)
            inferred_page = page_no
            if inferred_page is None and line_pages:
                inferred_page = line_pages.get(line_start)
            merged.append({
                "_doc_seq": target_seq,
                "_order": len(merged) + idx + 1,
                "title": title,
                "level": level,
                "doc_id": doc_info["doc_id"],
                "file_name": doc_info["file_name"],
                "page_start": inferred_page,
                "page_end": None,
                "line_start": line_start,
                "line_end": line_start,
            })

        merged.sort(key=lambda item: (item["_doc_seq"], item["line_start"], item["_order"]))
        return merged

    def _finalize_sections(
        self,
        nodes: list[dict[str, Any]],
        doc_infos: dict[int, dict[str, Any]],
        lines: list[str],
        line_pages: dict[int, int | None],
        line_is_anchor: set[int],
    ) -> list[dict[str, Any]]:
        if not nodes:
            return []

        result: list[dict[str, Any]] = []
        total = len(nodes)

        for i, node in enumerate(nodes):
            doc_seq = node["_doc_seq"]
            doc_info = doc_infos.get(doc_seq, {})
            level = int(node["level"])
            ls = int(node["line_start"])
            ps = node["page_start"]

            # 寻找同文档内下一个同级或更高级节点
            next_peer = None
            for j in range(i + 1, total):
                cand = nodes[j]
                if cand["_doc_seq"] != doc_seq:
                    break
                if int(cand["level"]) <= level:
                    next_peer = cand
                    break

            if next_peer is not None:
                raw_end = max(ls, int(next_peer["line_start"]) - 1)
                # 回退紧贴在下一节点前方的空行与属于下一节点的 [[P:n]] 锚点行
                trimmed_end = raw_end
                while trimmed_end > ls:
                    ln_txt = lines[trimmed_end - 1].strip() if 1 <= trimmed_end <= len(lines) else ""
                    if not ln_txt or trimmed_end in line_is_anchor:
                        # 若该锚点行是下一节点所处页的起始锚点，则归属下一节点
                        if trimmed_end in line_is_anchor:
                            p_val = line_pages.get(trimmed_end)
                            if next_peer["page_start"] is None or p_val == next_peer["page_start"]:
                                trimmed_end -= 1
                                continue
                            break
                        trimmed_end -= 1
                        continue
                    break
                line_end = max(ls, trimmed_end)
            else:
                line_end = max(ls, int(doc_info.get("line_end") or ls))

            if ps is not None:
                max_seen_page = ps
                found_anchor_page = False
                for ln in range(ls, line_end + 1):
                    p_val = line_pages.get(ln)
                    if p_val is not None:
                        found_anchor_page = True
                        if p_val > max_seen_page:
                            max_seen_page = p_val
                if not found_anchor_page and next_peer is not None and next_peer.get("page_start") is not None:
                    next_ps = int(next_peer["page_start"])
                    if next_ps > ps:
                        max_seen_page = max(ps, next_ps - 1)
                if next_peer is None and doc_info.get("max_page") is not None:
                    max_seen_page = max(max_seen_page, int(doc_info["max_page"]))
                page_end: int | None = max_seen_page
            else:
                page_end = None

            result.append({
                "id": f"sec_{i + 1}",
                "title": str(node["title"])[:120],
                "level": level,
                "doc_id": str(node.get("doc_id") or ""),
                "file_name": str(node.get("file_name") or ""),
                "page_start": ps,
                "page_end": page_end,
                "line_start": ls,
                "line_end": line_end,
            })

        return result

    def _normalize_ai_sections(
        self,
        ai_sections: list[dict[str, Any]],
        text: str,
        *,
        default_doc_id: str = "",
        default_file_name: str = "",
    ) -> list[dict[str, Any]]:
        if not ai_sections:
            return []
        lines = text.splitlines()
        total_lines = max(1, len(lines))

        # 扫描行级文档与页码上下文，为 AI 兜底章节反查真实起止行与起止页码
        line_pages: dict[int, int | None] = {}
        line_doc_ids: dict[int, str] = {}
        line_file_names: dict[int, str] = {}
        line_is_anchor: set[int] = set()
        cur_doc_id = default_doc_id
        cur_file_name = default_file_name
        cur_page: int | None = None
        max_page_by_doc: dict[tuple[str, str], int] = {}

        for ln_no, raw_ln in enumerate(lines, start=1):
            st = raw_ln.strip()
            dm = DOC_ANCHOR_RE.match(st)
            if dm:
                cur_doc_id = dm.group(1).strip()
                cur_file_name = dm.group(2).strip()
                cur_page = None
                line_is_anchor.add(ln_no)
            else:
                pm = PAGE_ANCHOR_RE.match(st)
                if pm:
                    cur_page = int(pm.group(1))
                    key = (cur_doc_id, cur_file_name)
                    if cur_page > max_page_by_doc.get(key, 0):
                        max_page_by_doc[key] = cur_page
                    line_is_anchor.add(ln_no)
            line_pages[ln_no] = cur_page
            line_doc_ids[ln_no] = cur_doc_id
            line_file_names[ln_no] = cur_file_name

        norm_lines = [_normalize_title_key(ln) for ln in lines]
        search_from = 0

        normalized: list[dict[str, Any]] = []
        for idx, item in enumerate(ai_sections, start=1):
            if not isinstance(item, dict):
                continue
            title = str(item.get("title") or "").strip()[:120]
            if not title:
                continue
            try:
                level = max(1, min(6, int(item.get("level") or 1)))
            except (TypeError, ValueError):
                level = 1

            matched_line: int | None = None
            raw_ls = item.get("line_start")
            if raw_ls is not None:
                try:
                    ls_int = int(raw_ls)
                    if 1 <= ls_int <= total_lines:
                        matched_line = ls_int
                except (TypeError, ValueError):
                    pass

            if matched_line is None:
                t_key = _normalize_title_key(title)
                if t_key:
                    for i in range(search_from, len(norm_lines)):
                        ln_key = norm_lines[i]
                        if ln_key and (t_key == ln_key or (len(t_key) >= 3 and t_key in ln_key)):
                            matched_line = i + 1
                            search_from = i + 1
                            break
                    if matched_line is None:
                        for i in range(0, min(search_from, len(norm_lines))):
                            ln_key = norm_lines[i]
                            if ln_key and (t_key == ln_key or (len(t_key) >= 3 and t_key in ln_key)):
                                matched_line = i + 1
                                break

            ls = matched_line if matched_line is not None else 1
            inferred_doc_id = str(item.get("doc_id") or line_doc_ids.get(ls) or default_doc_id)
            inferred_file_name = str(item.get("file_name") or line_file_names.get(ls) or default_file_name)
            ps = item.get("page_start")
            if ps is None and matched_line is not None:
                ps = line_pages.get(matched_line)
            if ps is None and line_pages:
                ps = line_pages.get(1)

            normalized.append({
                "id": str(item.get("id") or f"sec_{idx}"),
                "title": title,
                "level": level,
                "doc_id": inferred_doc_id,
                "file_name": inferred_file_name,
                "page_start": ps,
                "page_end": item.get("page_end"),
                "line_start": ls,
                "line_end": int(item.get("line_end") or total_lines),
            })

        # 回填缺失的 line_end / page_end
        for idx, sec in enumerate(normalized):
            if sec["page_end"] is not None:
                continue
            ps = sec["page_start"]
            if ps is None:
                continue
            lvl = sec["level"]
            sec_doc_key = (sec["doc_id"], sec["file_name"])
            next_peer = None
            for j in range(idx + 1, len(normalized)):
                cand = normalized[j]
                if (cand["doc_id"], cand["file_name"]) != sec_doc_key:
                    break
                if cand["level"] <= lvl:
                    next_peer = cand
                    break
            if next_peer is not None:
                raw_end = max(sec["line_start"], next_peer["line_start"] - 1)
                trimmed_end = raw_end
                while trimmed_end > sec["line_start"]:
                    ln_txt = lines[trimmed_end - 1].strip() if 1 <= trimmed_end <= len(lines) else ""
                    if not ln_txt or trimmed_end in line_is_anchor:
                        if trimmed_end in line_is_anchor:
                            p_val = line_pages.get(trimmed_end)
                            if next_peer["page_start"] is None or p_val == next_peer["page_start"]:
                                trimmed_end -= 1
                                continue
                            break
                        trimmed_end -= 1
                        continue
                    break
                le = max(sec["line_start"], trimmed_end)
                sec["line_end"] = le
            else:
                le = total_lines
                sec["line_end"] = le
            max_p = int(ps)
            for ln in range(sec["line_start"], min(le, total_lines) + 1):
                p_val = line_pages.get(ln)
                if p_val is not None and p_val > max_p:
                    max_p = p_val
            if next_peer is None and sec_doc_key in max_page_by_doc:
                max_p = max(max_p, max_page_by_doc[sec_doc_key])
            sec["page_end"] = max_p

        return normalized

    async def _ai_detect(self, text: str) -> list[dict]:
        if not self.llm:
            return []
        messages = [
            {
                "role": "system",
                "content": '分析以下招标文件文本，提取所有章节标题。返回JSON数组: [{"id":"章节编号","title":"标题","level":1}]',
            },
            {"role": "user", "content": text[:8000]},
        ]
        result = await self.llm.collect_json(messages=messages)
        if isinstance(result, list):
            return result
        return result.get("sections", []) if isinstance(result, dict) else []

    def _ai_detect_sync(self, text: str) -> list[dict]:
        import asyncio
        try:
            loop = asyncio.get_event_loop()
            if loop.is_running():
                return []
            return loop.run_until_complete(self._ai_detect(text))
        except Exception:
            return []

    def _estimate_level(self, section_id: str) -> int:
        s = (section_id or "").strip()
        if re.match(r"^#{1,6}\s", s):
            return min(len(s.split()[0]), 6)
        if re.match(r"^第[一二三四五六七八九十百千万零〇\d]+(?:部分|[章篇编册卷])", s):
            return 1
        if re.match(r"^第[一二三四五六七八九十百千万零〇\d]+节", s):
            return 2
        if re.match(r"^\d+(?:[\.．]\d+)+", s):
            parts = [p for p in re.split(r"[\.．]", s.rstrip(".．")) if p]
            return min(len(parts), 4)
        return 2
