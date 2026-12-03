from __future__ import annotations

import asyncio
import html
import logging
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

from core.skill_engine.base import Skill, SkillContext, SkillResult

logger = logging.getLogger(__name__)

WORD_HEADING_LEVELS = {
    "Heading 1": 1,
    "Heading 2": 2,
    "Heading 3": 3,
    "Heading 4": 4,
    "Heading 5": 5,
    "Heading 6": 6,
    "Heading 7": 7,
    "Heading 8": 8,
    "标题 1": 1,
    "标题 2": 2,
    "标题 3": 3,
    "标题 4": 4,
    "标题 5": 5,
    "标题 6": 6,
    "标题 7": 7,
    "标题 8": 8,
}

_PT_PER_CM = 72.0 / 2.54

_RE_FIG_CAPTION = re.compile(r"^图\s*[\d一二三四五六七八九十]+(?:[\-—.．][\d]+)*\s*\S")
_RE_TBL_CAPTION = re.compile(r"^表\s*[\d一二三四五六七八九十]+(?:[\-—.．][\d]+)*\s*\S")
_RE_PLACEHOLDER = re.compile(r"^[\[【].*插图.*[\]】]$")
_RE_NUMERIC_CELL = re.compile(r"^(?:[¥￥$]?\s*[-+]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*(?:%|元|万元|亿元)?)$")


def _to_upper_roman(num: int) -> str:
    """将正整数转换为大写罗马数字（用于目录节页码）。"""
    n = max(1, int(num))
    pairs = (
        (1000, "M"), (900, "CM"), (500, "D"), (400, "CD"),
        (100, "C"), (90, "XC"), (50, "L"), (40, "XL"),
        (10, "X"), (9, "IX"), (5, "V"), (4, "IV"), (1, "I"),
    )
    parts: list[str] = []
    for val, sym in pairs:
        while n >= val:
            parts.append(sym)
            n -= val
    return "".join(parts)


def _extract_section_meta(doc: Any) -> list[dict[str, Any]]:
    """读取 Word 文档各节的页码格式、起始页与页眉文本。"""
    from docx.oxml.ns import qn

    metas: list[dict[str, Any]] = []
    for sec in doc.sections:
        pg_el = sec._sectPr.find(qn("w:pgNumType"))
        fmt = pg_el.get(qn("w:fmt")) if pg_el is not None else None
        start_raw = pg_el.get(qn("w:start")) if pg_el is not None else None
        try:
            start = int(start_raw) if start_raw is not None else None
        except ValueError:
            start = None
        hdr_text = ""
        try:
            if not sec.header.is_linked_to_previous:
                hdr_text = " ".join(p.text.strip() for p in sec.header.paragraphs if p.text.strip())
        except Exception:
            pass
        metas.append({
            "fmt": fmt,
            "start": start,
            "header_text": hdr_text,
        })
    return metas


def _normalize_toc_hierarchy(raw_toc: list[list[Any]]) -> list[list[Any]]:
    """规范化 PyMuPDF set_toc 书签层级：首项必须为 1 级，后续相邻层级跨度不超过 +1。"""
    if not raw_toc:
        return []
    normalized: list[list[Any]] = []
    prev_lvl = 0
    for item in raw_toc:
        lvl = max(1, int(item[0]))
        title = str(item[1] or "").strip()
        page_no = max(1, int(item[2]))
        if not title:
            continue
        if not normalized:
            lvl = 1
        elif lvl > prev_lvl + 1:
            lvl = prev_lvl + 1
        normalized.append([lvl, title, page_no])
        prev_lvl = lvl
    return normalized


class PdfExportSkill(Skill):
    name = "pdf_export"
    description = "Word转PDF高保真导出，保留中文字体/表格/配图/页码/书签目录"
    category = "output"
    version = "2.0.0"
    triggers = ["PDF导出", "转PDF", "Word转PDF", "导出PDF"]

    async def execute(self, ctx: SkillContext) -> SkillResult:
        from services.format.skills.docx_format_skill import DocxFormatSkill, normalize_template_name

        input_path = str(ctx.parameters.get("input_path", "") or "").strip()
        output_dir = str(ctx.parameters.get("output_dir", "") or "").strip()
        template = normalize_template_name(ctx.parameters.get("template"))
        prefer_engine = str(ctx.parameters.get("prefer_engine", "") or "").strip().lower()
        tpl_cfg = DocxFormatSkill._load_template_config(template) if template and template != "none" else {}
        is_dark_bid = (
            bool(ctx.parameters.get("is_dark_bid", False))
            or bool(tpl_cfg.get("strip_metadata", False))
            or template == "技术标暗标"
        )
        strip_metadata = is_dark_bid
        raw_probes = ctx.parameters.get("dark_bid_probes")
        dark_bid_probes = list(raw_probes) if isinstance(raw_probes, (list, tuple)) else []
        export_version = str(ctx.parameters.get("export_version", "") or "").strip()

        if not input_path:
            return SkillResult(success=False, error="未提供输入文件路径(input_path)")

        if not Path(input_path).exists():
            return SkillResult(success=False, error=f"输入文件不存在: {input_path}")

        if not input_path.lower().endswith(".docx"):
            return SkillResult(success=False, error="输入文件必须是.docx格式")

        docx_bookmarks = await asyncio.to_thread(self._extract_bookmarks, input_path)

        conversion_result = await self._convert_to_pdf(
            input_path=input_path,
            output_dir=output_dir,
            template=template,
            prefer_engine=prefer_engine,
            docx_bookmarks=docx_bookmarks,
        )
        if not conversion_result["success"]:
            return SkillResult(
                success=False,
                error=conversion_result["error"],
                warnings=conversion_result.get("warnings", []),
            )

        output_path = conversion_result["output_path"]
        method_used = conversion_result["method"]

        page_count, pdf_bookmarks = await asyncio.to_thread(
            self._inspect_or_backfill_pdf,
            output_path,
            docx_bookmarks,
            strip_metadata=strip_metadata,
        )

        # 暗标模式下对最终生成的 PDF 文件本身执行逐页正文与元数据防泄密门禁扫描
        if is_dark_bid and dark_bid_probes:
            from services.company_vault import (
                format_dark_bid_leak_error,
                scan_pdf_file_for_dark_bid_leaks,
            )

            pdf_leaks = await asyncio.to_thread(
                scan_pdf_file_for_dark_bid_leaks,
                output_path,
                dark_bid_probes,
                artifact_name=Path(output_path).name,
            )
            if pdf_leaks:
                try:
                    Path(output_path).unlink(missing_ok=True)
                except Exception:
                    pass
                err_msg = format_dark_bid_leak_error(pdf_leaks, export_version=export_version)
                return SkillResult(
                    success=False,
                    error=err_msg,
                    data={
                        "blocked": True,
                        "code": "DARK_BID_IDENTITY_LEAK",
                        "block_reason": "dark_bid_identity_leak",
                        "export_version": export_version,
                        "leaks": pdf_leaks,
                        "dark_bid_leaks": pdf_leaks,
                    },
                )

        bookmark_info = pdf_bookmarks or self._build_bookmark_info(docx_bookmarks)

        return SkillResult(
            success=True,
            data={
                "output_path": output_path,
                "page_count": page_count,
                "bookmarks": bookmark_info,
                "bookmark_count": len(bookmark_info),
                "method": method_used,
            },
            warnings=conversion_result.get("warnings", []),
        )

    def _extract_bookmarks(self, input_path: str) -> list[dict[str, Any]]:
        from docx import Document
        from docx.oxml.ns import qn

        bookmarks: list[dict[str, Any]] = []
        try:
            doc = Document(input_path)
            for para in doc.paragraphs:
                text = para.text.strip()
                if not text:
                    continue
                style_name = para.style.name if para.style else ""
                level = WORD_HEADING_LEVELS.get(style_name, 0)
                if level == 0:
                    pPr = para._p.find(qn("w:pPr"))
                    if pPr is not None:
                        outline_el = pPr.find(qn("w:outlineLvl"))
                        if outline_el is not None:
                            try:
                                val = int(outline_el.get(qn("w:val"), "9"))
                                if 0 <= val <= 7:
                                    level = val + 1
                            except ValueError:
                                pass
                if level > 0:
                    bookmarks.append({"title": text, "level": level})
        except Exception as e:
            logger.warning("提取书签信息失败: %s", e)

        return bookmarks

    async def _convert_to_pdf(
        self,
        input_path: str,
        output_dir: str,
        template: str,
        prefer_engine: str,
        docx_bookmarks: list[dict[str, Any]],
    ) -> dict[str, Any]:
        warnings: list[str] = []

        engines = ["libreoffice", "word_com", "pymupdf"]
        if prefer_engine in engines:
            engines = [prefer_engine] + [e for e in engines if e != prefer_engine]

        for engine in engines:
            if engine == "libreoffice":
                result = await asyncio.to_thread(self._try_libreoffice, input_path, output_dir)
                if result["success"]:
                    result["warnings"] = warnings
                    return result
                warnings.append(f"LibreOffice未启用: {result.get('error', '不可用')}")

            elif engine == "word_com":
                if sys.platform != "win32":
                    continue
                result = await self._try_word_com(input_path, output_dir)
                if result["success"]:
                    result["warnings"] = warnings
                    return result
                warnings.append(f"Word COM转换跳过: {result.get('error', '不可用')}")

            elif engine == "pymupdf":
                result = await asyncio.to_thread(
                    self._try_pymupdf_story, input_path, output_dir, template, docx_bookmarks
                )
                if result["success"]:
                    # PyMuPDF Story 成功完成高保真排版导出时，前置探测提示仅记入日志，不向用户抛告警噪音
                    for w in warnings:
                        logger.debug("[PDF导出] %s", w)
                    result["warnings"] = []
                    return result
                warnings.append(f"PyMuPDF转换失败: {result.get('error', '未知错误')}")

        detail_str = "；".join(warnings) if warnings else "无可用PDF转换引擎"
        return {
            "success": False,
            "error": f"所有PDF转换策略均失败({detail_str})",
            "warnings": warnings,
        }

    @staticmethod
    def _run_soffice_convert(soffice_cmd: str, src_docx: str, out_dir: str) -> tuple[bool, str]:
        with tempfile.TemporaryDirectory(prefix="lo_profile_") as lo_profile:
            profile_uri = Path(lo_profile).resolve().as_uri()
            cmd = [
                soffice_cmd,
                f"-env:UserInstallation={profile_uri}",
                "--headless",
                "--convert-to",
                "pdf:writer_pdf_Export",
                "--outdir",
                out_dir,
                src_docx,
            ]
            proc = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                timeout=120,
            )
        if proc.returncode != 0:
            return False, f"LibreOffice返回非零退出码: {proc.returncode}, stderr: {proc.stderr[:300]}"
        out_pdf = os.path.join(out_dir, Path(src_docx).stem + ".pdf")
        if not Path(out_pdf).exists():
            return False, "LibreOffice转换后未找到PDF文件"
        return True, out_pdf

    def _try_libreoffice(self, input_path: str, output_dir: str) -> dict[str, Any]:
        soffice_paths = [
            "soffice",
            "libreoffice",
            "/Applications/LibreOffice.app/Contents/MacOS/soffice",
            "/usr/bin/libreoffice",
            "/usr/bin/soffice",
            r"C:\Program Files\LibreOffice\program\soffice.exe",
            r"C:\Program Files (x86)\LibreOffice\program\soffice.exe",
        ]

        soffice_cmd = None
        for candidate in soffice_paths:
            found = shutil.which(candidate)
            if found:
                soffice_cmd = found
                break
            if os.path.isfile(candidate):
                soffice_cmd = candidate
                break

        if not soffice_cmd:
            return {"success": False, "error": "未找到LibreOffice(soffice)"}

        work_dir = output_dir or str(Path(input_path).parent)
        Path(work_dir).mkdir(parents=True, exist_ok=True)

        try:
            ok, res_or_err = self._run_soffice_convert(soffice_cmd, input_path, work_dir)
            if not ok:
                return {"success": False, "error": res_or_err}
            pdf_path = res_or_err

            # LibreOffice --headless 不会重算 Word TOC 页码域：从第一遍渲染出的真实 PDF 书签提取精确页码回填二遍渲染
            try:
                import pymupdf
                from docx import Document
                from services.format.skills.bid_docx_export_skill import (
                    find_toc_paragraph_span,
                    has_toc_block,
                    populate_docx_toc,
                    update_docx_toc_page_numbers,
                )

                wdoc = Document(input_path)
                if has_toc_block(wdoc):
                    span = find_toc_paragraph_span(wdoc)
                    # 若上传的是历史旧版单段无点线目录，先升级为规范多级点线目录
                    if span is not None and span[0] == span[1]:
                        populate_docx_toc(wdoc, max_level=3)

                    pdoc = pymupdf.open(pdf_path)
                    try:
                        toc_items = [it for it in pdoc.get_toc() if 1 <= int(it[0]) <= 3]
                    finally:
                        pdoc.close()

                    if toc_items:
                        sec_meta = _extract_section_meta(wdoc)
                        is_multi_sec = len(sec_meta) > 1
                        if is_multi_sec:
                            first_body_phys = int(toc_items[0][2])
                            body_start_num = int(sec_meta[-1].get("start") or 1)
                            exact_pages = [
                                max(1, int(it[2]) - first_body_phys + body_start_num)
                                for it in toc_items
                            ]
                        else:
                            exact_pages = [max(1, int(it[2])) for it in toc_items]

                        if update_docx_toc_page_numbers(wdoc, exact_pages):
                            with tempfile.TemporaryDirectory(prefix="lo_toc_sync_") as sync_dir:
                                synced_docx = os.path.join(sync_dir, Path(input_path).name)
                                wdoc.save(synced_docx)
                                ok2, pdf2 = self._run_soffice_convert(soffice_cmd, synced_docx, sync_dir)
                                if ok2 and Path(pdf2).exists():
                                    shutil.move(pdf2, pdf_path)
            except Exception as sync_err:
                logger.debug("LibreOffice 目录精确页码同步跳过: %s", sync_err)

            return {
                "success": True,
                "output_path": pdf_path,
                "method": "libreoffice",
            }
        except subprocess.TimeoutExpired:
            return {"success": False, "error": "LibreOffice转换超时(120s)"}
        except Exception as e:
            return {"success": False, "error": f"LibreOffice异常: {e}"}

    async def _try_word_com(self, input_path: str, output_dir: str) -> dict[str, Any]:
        try:
            import pythoncom  # noqa: F401
            import win32com.client  # noqa: F401
        except ImportError:
            return {"success": False, "error": "pywin32未安装"}

        work_dir = output_dir or str(Path(input_path).parent)
        Path(work_dir).mkdir(parents=True, exist_ok=True)
        pdf_path = os.path.join(work_dir, Path(input_path).stem + ".pdf")

        def _run_com() -> dict[str, Any]:
            import pythoncom
            import win32com.client

            pythoncom.CoInitialize()
            word = None
            doc = None
            try:
                word = win32com.client.DispatchEx("Word.Application")
                word.Visible = False
                word.DisplayAlerts = 0
                abs_in = str(Path(input_path).resolve())
                abs_out = str(Path(pdf_path).resolve())
                doc = word.Documents.Open(
                    abs_in,
                    ConfirmConversions=False,
                    ReadOnly=True,
                    AddToRecentFiles=False,
                )
                try:
                    for toc in doc.TablesOfContents:
                        toc.Update()
                except Exception:
                    pass
                # 17 = wdExportFormatPDF, CreateBookmarks=1 = wdExportCreateHeadingBookmarks
                doc.ExportAsFixedFormat(
                    OutputFileName=abs_out,
                    ExportFormat=17,
                    OpenAfterExport=False,
                    OptimizeFor=0,
                    Range=0,
                    From=1,
                    To=1,
                    Item=0,
                    IncludeDocProps=True,
                    KeepIRM=True,
                    CreateBookmarks=1,
                    DocStructureTags=True,
                    BitmapMissingFonts=True,
                    UseISO19005_1=False,
                )
                if not Path(abs_out).exists():
                    return {"success": False, "error": "Word未写出PDF文件"}
                return {"success": True, "output_path": abs_out, "method": "word_com"}
            except Exception as exc:
                return {"success": False, "error": str(exc)}
            finally:
                if doc is not None:
                    try:
                        doc.Close(0)
                    except Exception:
                        pass
                if word is not None:
                    try:
                        word.Quit()
                    except Exception:
                        pass
                pythoncom.CoUninitialize()

        try:
            return await asyncio.wait_for(asyncio.to_thread(_run_com), timeout=35.0)
        except asyncio.TimeoutError:
            return {"success": False, "error": "Word COM转换超时"}
        except Exception as e:
            return {"success": False, "error": str(e)}

    def _try_pymupdf_story(
        self,
        input_path: str,
        output_dir: str,
        template: str,
        docx_bookmarks: list[dict[str, Any]],
    ) -> dict[str, Any]:
        """基于 PyMuPDF Story + Archive 的跨平台高保真标书 PDF 渲染引擎。"""
        try:
            import pymupdf
            from docx import Document
        except ImportError as e:
            return {"success": False, "error": f"缺少依赖库: {e}"}

        from services.format.skills.docx_format_skill import DEFAULT_FORMAT_CONFIG, DocxFormatSkill

        cfg = dict(DEFAULT_FORMAT_CONFIG)
        if template and template != "none":
            cfg.update(DocxFormatSkill._load_template_config(template))

        try:
            doc = Document(input_path)
        except Exception as e:
            return {"success": False, "error": f"读取DOCX失败: {e}"}

        work_dir = output_dir or str(Path(input_path).parent)
        Path(work_dir).mkdir(parents=True, exist_ok=True)
        pdf_path = os.path.join(work_dir, Path(input_path).stem + ".pdf")

        # 读取页面边距：优先采用 .docx 节设置（已由排版引擎写入），否则回退模板配置
        margin_top_pt = float(cfg.get("margin_top", 2.6)) * _PT_PER_CM
        margin_bottom_pt = float(cfg.get("margin_bottom", 2.2)) * _PT_PER_CM
        margin_left_pt = float(cfg.get("margin_left", 2.5)) * _PT_PER_CM
        margin_right_pt = float(cfg.get("margin_right", 2.5)) * _PT_PER_CM
        footer_dist_pt = float(cfg.get("footer_distance", 1.5)) * _PT_PER_CM

        if doc.sections:
            sec = doc.sections[0]
            if sec.top_margin:
                margin_top_pt = float(sec.top_margin.pt)
            if sec.bottom_margin:
                margin_bottom_pt = float(sec.bottom_margin.pt)
            if sec.left_margin:
                margin_left_pt = float(sec.left_margin.pt)
            if sec.right_margin:
                margin_right_pt = float(sec.right_margin.pt)
            if sec.footer_distance:
                footer_dist_pt = float(sec.footer_distance.pt)

        mediabox = pymupdf.paper_rect("a4")
        content_rect = pymupdf.Rect(
            margin_left_pt,
            margin_top_pt,
            mediabox.width - margin_right_pt,
            mediabox.height - margin_bottom_pt,
        )

        font_dirs, font_files = self._discover_system_fonts()
        section_meta = _extract_section_meta(doc)
        is_multi_section = len(section_meta) > 1

        with tempfile.TemporaryDirectory(prefix="bid_pdf_assets_") as asset_dir:
            chunks, chunk_sections, headings_meta = self._build_story_chunks(
                doc=doc,
                cfg=cfg,
                asset_dir=asset_dir,
                max_img_w_pt=content_rect.width * 0.88,
                max_img_h_pt=content_rect.height * 0.52,
            )
            if not chunks:
                chunks = ["<p class='body'> </p>"]
                chunk_sections = [0]

            archive = self._create_archive(pymupdf, font_dirs + [asset_dir])
            css = self._build_story_css(cfg, font_files)

            # 第 1 遍预排版：精确计算每个标题所在物理页码与各节起始页，用于填充目录页点线页码
            prelim_toc_html = self._render_toc_html(headings_meta, {})
            heading_pages, section_start_pages, _ = self._measure_heading_pages(
                pymupdf=pymupdf,
                chunks=chunks,
                chunk_sections=chunk_sections,
                toc_html=prelim_toc_html,
                css=css,
                archive=archive,
                content_rect=content_rect,
            )

            # 多节正式标书：目录显示的正文页码需扣除封面与目录节页码偏移
            body_sec_idx = len(section_meta) - 1 if is_multi_section else 0
            if is_multi_section:
                for si in range(1, len(section_meta)):
                    if section_meta[si].get("fmt") == "decimal":
                        body_sec_idx = si
                        break
            body_start_page = section_start_pages.get(body_sec_idx, 1) if is_multi_section else 1
            body_start_num = (section_meta[body_sec_idx].get("start") or 1) if is_multi_section else 1

            # 第 2 遍正式输出：写入真实目录页码并生成 PDF 页面流
            final_toc_html = self._render_toc_html(
                headings_meta,
                heading_pages,
                body_start_page=body_start_page,
                body_start_num=body_start_num,
            )
            raw_pdf_path = os.path.join(asset_dir, "raw_story.pdf")
            final_heading_pages, final_section_starts, page_sections, toc_line_anchors = self._write_story_pdf(
                pymupdf=pymupdf,
                raw_pdf_path=raw_pdf_path,
                chunks=chunks,
                chunk_sections=chunk_sections,
                toc_html=final_toc_html,
                css=css,
                archive=archive,
                mediabox=mediabox,
                content_rect=content_rect,
            )

            # 后处理：绘制目录点状引导线与点击跳转链接、加盖页脚页码并写入 PDF 大纲书签
            try:
                pdf_doc = pymupdf.open(raw_pdf_path)
                self._draw_toc_leaders_and_links(
                    pymupdf=pymupdf,
                    pdf_doc=pdf_doc,
                    headings_meta=headings_meta,
                    toc_line_anchors=toc_line_anchors,
                    heading_pages=final_heading_pages or heading_pages,
                )
                self._stamp_page_numbers(
                    pymupdf=pymupdf,
                    pdf_doc=pdf_doc,
                    cfg=cfg,
                    font_files=font_files,
                    mediabox=mediabox,
                    margin_left_pt=margin_left_pt,
                    margin_right_pt=margin_right_pt,
                    footer_dist_pt=footer_dist_pt,
                    section_meta=section_meta if is_multi_section else None,
                    section_start_pages=final_section_starts if is_multi_section else None,
                    page_sections=page_sections if is_multi_section else None,
                    body_sec_idx=body_sec_idx,
                )

                raw_toc: list[list[Any]] = []
                for bm_id, lvl, title in headings_meta:
                    pno = final_heading_pages.get(bm_id) or heading_pages.get(bm_id) or 1
                    pno = min(max(1, pno), max(1, pdf_doc.page_count))
                    raw_toc.append([lvl, title, pno])

                if not raw_toc and docx_bookmarks:
                    for bm in docx_bookmarks:
                        raw_toc.append([bm["level"], bm["title"], 1])

                norm_toc = _normalize_toc_hierarchy(raw_toc)
                if norm_toc:
                    pdf_doc.set_toc(norm_toc)

                if cfg.get("strip_metadata", False):
                    pdf_doc.set_metadata({})

                pdf_doc.save(pdf_path, garbage=3, deflate=True)
                pdf_doc.close()
            except Exception as e:
                return {"success": False, "error": f"PDF页码与书签写入失败: {e}"}

        return {
            "success": True,
            "output_path": pdf_path,
            "method": "pymupdf_story",
        }

    @staticmethod
    def _discover_system_fonts() -> tuple[list[str], dict[str, tuple[str, str]]]:
        """探测系统可用中英文字体目录与字体文件名。返回 (font_dirs, family_to_(filename, fullpath))。"""
        base_dirs = [
            r"C:\Windows\Fonts",
            "/usr/share/fonts",
            "/usr/local/share/fonts",
            os.path.expanduser("~/.fonts"),
            os.path.expanduser("~/Library/Fonts"),
            "/System/Library/Fonts",
        ]
        all_dirs: list[str] = []
        file_index: dict[str, str] = {}

        for d in base_dirs:
            if not os.path.isdir(d):
                continue
            for root, _subdirs, files in os.walk(d):
                if files:
                    all_dirs.append(root)
                    for fn in files:
                        lower = fn.lower()
                        if lower.endswith((".ttf", ".ttc", ".otf")) and lower not in file_index:
                            file_index[lower] = os.path.join(root, fn)

        def _pick(candidates: list[str]) -> tuple[str, str] | None:
            for cand in candidates:
                full = file_index.get(cand.lower())
                if full:
                    return os.path.basename(full), full
            return None

        song = _pick([
            "simsun.ttc", "simsun.ttf", "notoserifcjk-regular.ttc",
            "notosanscjk-regular.ttc", "wqy-zenhei.ttc", "stsong.ttf",
        ])
        hei = _pick([
            "simhei.ttf", "msyh.ttc", "notosanscjk-bold.ttc",
            "notosanscjk-regular.ttc", "wqy-zenhei.ttc", "wqy-microhei.ttc",
        ]) or song
        yahei = _pick([
            "msyh.ttc", "msyh.ttf", "deng.ttf",
            "notosanscjk-regular.ttc", "wqy-microhei.ttc",
        ]) or hei
        yahei_bd = _pick([
            "msyhbd.ttc", "msyhbd.ttf", "dengb.ttf",
            "notosanscjk-bold.ttc",
        ]) or yahei
        fang = _pick(["simfang.ttf", "stfangso.ttf"]) or song
        kai = _pick(["simkai.ttf", "stkaiti.ttf"]) or song
        xiaobiaosong = _pick(["fzxbsjw.ttf", "stzhongs.ttf"]) or song
        times = _pick(["times.ttf", "liberationserif-regular.ttf", "dejavuserif.ttf"])
        times_bd = _pick(["timesbd.ttf", "liberationserif-bold.ttf", "dejavuserif-bold.ttf"]) or times
        arial = _pick(["arial.ttf", "liberationsans-regular.ttf", "dejavusans.ttf"]) or times
        arial_bd = _pick(["arialbd.ttf", "liberationsans-bold.ttf", "dejavusans-bold.ttf"]) or arial

        resolved: dict[str, tuple[str, str]] = {}
        if song:
            resolved["Songti"] = song
        if hei:
            resolved["Heiti"] = hei
        if yahei:
            resolved["Yahei"] = yahei
        if yahei_bd:
            resolved["YaheiBold"] = yahei_bd
        if fang:
            resolved["Fangsong"] = fang
        if kai:
            resolved["Kaiti"] = kai
        if xiaobiaosong:
            resolved["Xiaobiaosong"] = xiaobiaosong
        if times:
            resolved["TimesNewRoman"] = times
        if times_bd:
            resolved["TimesNewRomanBold"] = times_bd
        if arial:
            resolved["Arial"] = arial
        if arial_bd:
            resolved["ArialBold"] = arial_bd

        return all_dirs, resolved

    @staticmethod
    def _create_archive(pymupdf: Any, dirs: list[str]) -> Any:
        valid_dirs = [d for d in dirs if d and os.path.isdir(d)]
        arch = pymupdf.Archive()
        added = 0
        for d in valid_dirs:
            try:
                arch.add(d)
                added += 1
            except Exception:
                pass
        if added == 0 and valid_dirs:
            return pymupdf.Archive(valid_dirs[0])
        return arch

    @staticmethod
    def _map_css_font(
        cn_name: str,
        use_en_font: bool,
        has_en_font: bool,
        en_family: str = "TimesNewRoman",
    ) -> str:
        name = (cn_name or "").strip()
        en_tail = f", {en_family}" if (use_en_font and has_en_font and en_family) else ""
        if any(k in name for k in ("小标宋", "中宋")):
            return f"Xiaobiaosong, Songti{en_tail}, serif"
        if any(k in name for k in ("雅黑", "等线")):
            return f"Yahei, Heiti, Songti{en_tail}, sans-serif"
        if "黑体" in name or "黑" in name:
            return f"Heiti, Songti{en_tail}, sans-serif"
        if "仿宋" in name:
            return f"Fangsong, Songti{en_tail}, serif"
        if "楷" in name:
            return f"Kaiti, Songti{en_tail}, serif"
        if name == "Arial":
            return "Arial, Yahei, Songti, sans-serif"
        if name in ("Times New Roman", "Calibri", "Cambria"):
            return f"{en_family or 'TimesNewRoman'}, Songti, serif"
        return f"Songti{en_tail}, serif"

    def _build_story_css(
        self,
        cfg: dict[str, Any],
        font_files: dict[str, tuple[str, str]],
    ) -> str:
        bold_alias_map = {
            "TimesNewRomanBold": "TimesNewRoman",
            "YaheiBold": "Yahei",
            "ArialBold": "Arial",
        }

        use_en = bool(cfg.get("use_custom_english_font", True))
        cfg_en = str(cfg.get("english_font", "Times New Roman") or "").strip()
        if "arial" in cfg_en.lower() and "Arial" in font_files:
            en_family = "Arial"
            has_en_font = True
        elif "TimesNewRoman" in font_files:
            en_family = "TimesNewRoman"
            has_en_font = True
        elif "Arial" in font_files:
            en_family = "Arial"
            has_en_font = True
        else:
            en_family = ""
            has_en_font = False

        body_ff = self._map_css_font(str(cfg.get("body_font", "仿宋")), use_en, has_en_font, en_family)
        title_ff = self._map_css_font(str(cfg.get("title_font", "宋体")), use_en, has_en_font, en_family)
        sub_ff = self._map_css_font(str(cfg.get("subtitle_font", "楷体")), use_en, has_en_font, en_family)
        tbl_ff = self._map_css_font(str(cfg.get("table_font", "仿宋")), use_en, has_en_font, en_family)
        tbl_hdr_ff = self._map_css_font(str(cfg.get("table_header_font", "仿宋")), use_en, has_en_font, en_family)
        fig_cap_ff = self._map_css_font(str(cfg.get("figure_caption_font", "宋体")), use_en, has_en_font, en_family)
        tbl_cap_ff = self._map_css_font(str(cfg.get("table_caption_font", "宋体")), use_en, has_en_font, en_family)

        body_size = float(cfg.get("body_size", 12))
        line_spacing = float(cfg.get("line_spacing", 28))
        line_mode = str(cfg.get("line_spacing_mode", "固定值(磅)"))
        if line_mode == "多倍行距":
            mult = line_spacing if 0.8 <= line_spacing <= 5.0 else max(line_spacing / max(body_size, 1.0), 1.5)
            body_lh = f"{mult:.2f}"
        else:
            body_lh = f"{max(line_spacing, body_size * 1.3):.1f}pt"

        left_ind_cm = float(cfg.get("left_indent_cm", 0.0) or 0.0)
        right_ind_cm = float(cfg.get("right_indent_cm", 0.0) or 0.0)
        tbl_size = float(cfg.get("table_size", 12))
        tbl_lh = float(cfg.get("table_line_spacing", 20))
        tbl_width = float(cfg.get("table_width_percent", 100))
        tbl_bdr = float(cfg.get("table_border_size_pt", 0.5) or 0.5)
        tbl_hdr_bold = "bold" if cfg.get("table_header_bold", True) else "normal"

        heading_css: list[str] = []
        for lvl in range(1, 9):
            h_ff = self._map_css_font(str(cfg.get(f"h{lvl}_font", "黑体")), use_en, has_en_font, en_family)
            h_sz = float(cfg.get(f"h{lvl}_size", 12))
            h_bold = "bold" if cfg.get(f"h{lvl}_bold", True) else "normal"
            h_sb = float(cfg.get(f"h{min(lvl, 5)}_space_before", 6))
            h_sa = float(cfg.get(f"h{min(lvl, 5)}_space_after", 6))
            extra_left = ""
            if lvl == 4 and cfg.get("indent_h4"):
                extra_left = f"margin-left: {float(cfg['indent_h4']) / 20.0:.1f}pt;"
            elif lvl == 5 and cfg.get("indent_h5"):
                extra_left = f"margin-left: {float(cfg['indent_h5']) / 20.0:.1f}pt;"
            heading_css.append(
                f"h{lvl}, .h{lvl} {{ font-family: {h_ff}; font-size: {h_sz}pt; font-weight: {h_bold}; "
                f"line-height: {max(h_sz * 1.5, 20.0):.1f}pt; margin-top: {h_sb}pt; margin-bottom: {h_sa}pt; "
                f"color: #000000; page-break-after: avoid; {extra_left} }}"
            )

        style_rules = [
            f"body {{ font-family: {body_ff}; font-size: {body_size}pt; color: #000000; margin: 0; padding: 0; }}",
            f".doc-title {{ font-family: {title_ff}; font-size: {float(cfg.get('title_size', 22))}pt; "
            f"font-weight: bold; text-align: center; line-height: {float(cfg.get('title_line_spacing', 33))}pt; "
            f"margin-top: 10pt; margin-bottom: 20pt; color: #000000; }}",
            f".doc-subtitle {{ font-family: {sub_ff}; font-size: {float(cfg.get('subtitle_size', 16))}pt; "
            f"text-align: center; line-height: {float(cfg.get('subtitle_line_spacing', 26))}pt; "
            f"margin-top: 4pt; margin-bottom: 14pt; color: #000000; }}",
            ".cover-badge-table { width: 100%; border-collapse: collapse; margin-top: 0; margin-bottom: 36pt; }",
            ".cover-badge-spacer { width: 84%; border: none; padding: 0; }",
            f".cover-badge {{ width: 16%; text-align: center; font-family: {self._map_css_font('黑体', use_en, has_en_font, en_family)}; "
            "font-size: 15pt; font-weight: bold; border: 1.2pt solid #000000; padding: 3pt 6pt; }",
            f".cover-main-title {{ font-family: {self._map_css_font('黑体', use_en, has_en_font, en_family)}; font-size: 34pt; "
            "font-weight: bold; text-align: center; letter-spacing: 6pt; margin-top: 20pt; margin-bottom: 48pt; color: #000000; }",
            f".cover-meta {{ font-family: {self._map_css_font('宋体', use_en, has_en_font, en_family)}; font-size: 14pt; "
            "line-height: 28pt; margin-left: 48pt; margin-bottom: 10pt; color: #000000; }",
            f".cover-date {{ font-family: {self._map_css_font('宋体', use_en, has_en_font, en_family)}; font-size: 14pt; "
            "text-align: center; margin-top: 42pt; color: #000000; }",
            f".toc-heading {{ font-family: {self._map_css_font(str(cfg.get('h1_font', '黑体')), use_en, has_en_font, en_family)}; "
            f"font-size: 16pt; font-weight: bold; text-align: center; margin-top: 12pt; margin-bottom: 12pt; }}",
            ".toc-table { width: 100%; border-collapse: collapse; margin-top: 4pt; margin-bottom: 12pt; }",
            f".toc-cell-title {{ font-family: {body_ff}; font-size: 11pt; "
            "line-height: 20pt; padding: 1.5pt 4pt 1.5pt 0; border: none; text-align: left; vertical-align: bottom; }",
            f".toc-lvl-1 {{ font-family: {self._map_css_font(str(cfg.get('h1_font', '黑体')), use_en, has_en_font, en_family)}; "
            f"font-size: 12pt; font-weight: {'bold' if cfg.get('h1_bold', True) else 'normal'}; line-height: 22pt; padding-top: 3pt; }}",
            ".toc-lvl-2 { font-size: 11pt; padding-left: 18pt; }",
            ".toc-lvl-3 { font-size: 10.5pt; padding-left: 36pt; }",
            f".toc-cell-page {{ font-family: {body_ff}; font-size: 10.5pt; "
            "line-height: 20pt; padding: 1.5pt 0 1.5pt 4pt; border: none; text-align: right; width: 42pt; vertical-align: bottom; }",
            *heading_css,
            f"p.body {{ font-family: {body_ff}; font-size: {body_size}pt; line-height: {body_lh}; "
            f"text-indent: 2em; text-align: justify; margin-top: 0; margin-bottom: 2pt; "
            f"margin-left: {left_ind_cm * _PT_PER_CM:.1f}pt; margin-right: {right_ind_cm * _PT_PER_CM:.1f}pt; }}",
            f"p.no-indent {{ font-family: {body_ff}; font-size: {body_size}pt; line-height: {body_lh}; "
            "text-indent: 0; margin-top: 0; margin-bottom: 2pt; }",
            f"p.bullet {{ font-family: {body_ff}; font-size: {body_size}pt; line-height: {body_lh}; "
            "margin-left: 24pt; text-indent: -12pt; margin-top: 0; margin-bottom: 2pt; }",
            f"p.caption-fig {{ font-family: {fig_cap_ff}; font-size: {float(cfg.get('figure_caption_size', 10.5))}pt; "
            "text-align: center; text-indent: 0; margin-top: 4pt; margin-bottom: 8pt; }",
            f"p.caption-tbl {{ font-family: {tbl_cap_ff}; font-size: {float(cfg.get('table_caption_size', 10.5))}pt; "
            "text-align: center; text-indent: 0; margin-top: 8pt; margin-bottom: 4pt; page-break-after: avoid; }",
            'p.img-placeholder { font-family: "Kaiti", "Songti", serif; font-size: 11pt; color: #64748b; '
            "text-align: center; text-indent: 0; margin-top: 6pt; margin-bottom: 6pt; }",
            ".img-wrap { text-align: center; margin-top: 8pt; margin-bottom: 4pt; }",
            f"table.bid-table {{ width: {tbl_width:.0f}%; border-collapse: collapse; margin-top: 6pt; margin-bottom: 8pt; }}",
            f"table.bid-table th {{ font-family: {tbl_hdr_ff}; font-size: {tbl_size}pt; font-weight: {tbl_hdr_bold}; "
            f"line-height: {max(tbl_lh, tbl_size * 1.35):.1f}pt; border: {tbl_bdr}pt solid #000000; "
            "padding: 4pt 5pt; text-align: center; vertical-align: middle; }",
            f"table.bid-table td {{ font-family: {tbl_ff}; font-size: {tbl_size}pt; "
            f"line-height: {max(tbl_lh, tbl_size * 1.35):.1f}pt; border: {tbl_bdr}pt solid #000000; "
            "padding: 4pt 5pt; vertical-align: middle; }",
            "table.bid-table-mid th, table.bid-table-mid td { padding: 3pt 4pt; }",
            "table.bid-table-wide th, table.bid-table-wide td { padding: 2.5pt 2.5pt; }",
            "td.align-center { text-align: center; }",
            "td.align-right { text-align: right; }",
            "td.align-left { text-align: left; }",
        ]
        joined_rules = "\n".join(style_rules)
        face_rules: list[str] = []
        for family, (fname, _full) in font_files.items():
            css_family = bold_alias_map.get(family, family)
            if css_family not in joined_rules:
                continue
            if family in bold_alias_map:
                face_rules.append(
                    f"@font-face {{ font-family: {css_family}; src: url({fname}); font-weight: bold; }}"
                )
            else:
                face_rules.append(
                    f"@font-face {{ font-family: {css_family}; src: url({fname}); }}"
                )
        return "\n".join([*face_rules, joined_rules])

    def _build_story_chunks(
        self,
        doc: Any,
        cfg: dict[str, Any],
        asset_dir: str,
        max_img_w_pt: float,
        max_img_h_pt: float,
    ) -> tuple[list[str], list[int], list[tuple[str, int, str]]]:
        """按 XML 真实顺序遍历段落与表格，提取图片并按分页符/分节符切分为 HTML 块。"""
        from docx.enum.text import WD_ALIGN_PARAGRAPH
        from docx.oxml.ns import qn
        from docx.table import Table
        from docx.text.paragraph import Paragraph
        from services.format.skills.bid_docx_export_skill import find_toc_paragraph_span

        chunks: list[str] = []
        chunk_sections: list[int] = []
        cur_items: list[str] = []
        headings_meta: list[tuple[str, int, str]] = []
        img_counter = 0
        bm_counter = 0
        current_section_idx = 0

        toc_span = find_toc_paragraph_span(doc)
        toc_start_el = None
        toc_skip_els: set[Any] = set()
        if toc_span is not None:
            all_paras = doc.paragraphs
            toc_start_el = all_paras[toc_span[0]]._p
            for tidx in range(toc_span[0] + 1, toc_span[1] + 1):
                toc_skip_els.add(all_paras[tidx]._p)

        def _flush_chunk(sec_idx: int | None = None):
            nonlocal cur_items
            if cur_items:
                chunks.append("\n".join(cur_items))
                chunk_sections.append(current_section_idx if sec_idx is None else sec_idx)
                cur_items = []

        for child in doc.element.body:
            tag = child.tag
            if tag.endswith("}p"):
                para = Paragraph(child, doc)
                p_el = para._p
                pPr = p_el.find(qn("w:pPr"))
                has_sect_break = pPr is not None and pPr.find(qn("w:sectPr")) is not None

                # 检测段前分页或显式分页符
                has_pb_before = bool(para.paragraph_format.page_break_before)
                if not has_pb_before and pPr is not None:
                    pb_el = pPr.find(qn("w:pageBreakBefore"))
                    if pb_el is not None and pb_el.get(qn("w:val"), "true") not in ("false", "0"):
                        has_pb_before = True

                has_inline_pb = any(
                    br.get(qn("w:type")) == "page"
                    for br in p_el.findall(".//" + qn("w:br"))
                )

                if has_pb_before and cur_items:
                    _flush_chunk()

                if p_el in toc_skip_els:
                    if has_sect_break:
                        _flush_chunk()
                        current_section_idx += 1
                    elif has_inline_pb:
                        _flush_chunk()
                    continue

                # 检测 Word TOC 目录域首段
                instr_texts = [el.text or "" for el in p_el.findall(".//" + qn("w:instrText"))]
                fld_simples = [el.get(qn("w:instr"), "") for el in p_el.findall(".//" + qn("w:fldSimple"))]
                if p_el is toc_start_el or any("TOC" in t.upper() for t in instr_texts + fld_simples):
                    cur_items.append("<!--TOC_PLACEHOLDER-->")
                    if has_sect_break:
                        _flush_chunk()
                        current_section_idx += 1
                    elif has_inline_pb:
                        _flush_chunk()
                    continue

                # 提取段落内嵌图片（a:blip）
                blips = p_el.findall(".//" + qn("a:blip"))
                for blip in blips:
                    r_embed = blip.get(qn("r:embed"))
                    if not r_embed or r_embed not in doc.part.related_parts:
                        continue
                    part = doc.part.related_parts[r_embed]
                    img_counter += 1
                    img_tag = self._save_embedded_image(
                        blob=part.blob,
                        content_type=getattr(part, "content_type", "image/png"),
                        asset_dir=asset_dir,
                        idx=img_counter,
                        max_w_pt=max_img_w_pt,
                        max_h_pt=max_img_h_pt,
                    )
                    if img_tag:
                        cur_items.append(img_tag)

                raw_text = para.text.strip()
                if not raw_text:
                    if has_sect_break:
                        _flush_chunk()
                        current_section_idx += 1
                    elif has_inline_pb and cur_items:
                        _flush_chunk()
                    continue

                style_name = para.style.name if para.style else ""

                if style_name == "BidCover":
                    compact = re.sub(r"\s+", "", raw_text)
                    if compact in ("正本", "副本") or (para.alignment == WD_ALIGN_PARAGRAPH.RIGHT and len(compact) <= 8):
                        cur_items.append(
                            '<table class="cover-badge-table"><tr>'
                            '<td class="cover-badge-spacer">&nbsp;</td>'
                            f'<td class="cover-badge">{html.escape(raw_text.strip())}</td>'
                            "</tr></table>"
                        )
                    elif compact == "投标文件":
                        cur_items.append(f'<div class="cover-main-title">{html.escape(raw_text)}</div>')
                    elif para.alignment == WD_ALIGN_PARAGRAPH.CENTER and ("年" in raw_text and "月" in raw_text):
                        cur_items.append(f'<div class="cover-date">{html.escape(raw_text)}</div>')
                    else:
                        cur_items.append(f'<div class="cover-meta">{self._runs_to_html(para)}</div>')
                elif style_name in ("Title", "标题"):
                    cur_items.append(f'<div class="doc-title">{html.escape(raw_text)}</div>')
                elif style_name in ("Subtitle", "副标题"):
                    cur_items.append(f'<div class="doc-subtitle">{html.escape(raw_text)}</div>')
                elif raw_text in ("目  录", "目 录", "目录") and current_section_idx <= 1:
                    cur_items.append(f'<div class="toc-heading">{html.escape(raw_text)}</div>')
                else:
                    lvl = WORD_HEADING_LEVELS.get(style_name, 0)
                    if lvl == 0 and pPr is not None:
                        outline_el = pPr.find(qn("w:outlineLvl"))
                        if outline_el is not None:
                            try:
                                val = int(outline_el.get(qn("w:val"), "9"))
                                if 0 <= val <= 7:
                                    lvl = val + 1
                            except ValueError:
                                pass

                    if lvl > 0:
                        bm_counter += 1
                        bm_id = f"bm_{bm_counter}"
                        h_lvl = min(lvl, 8)
                        tag_name = f"h{min(h_lvl, 6)}"
                        headings_meta.append((bm_id, h_lvl, raw_text))
                        cur_items.append(
                            f'<{tag_name} id="{bm_id}" class="h{h_lvl}">{html.escape(raw_text)}</{tag_name}>'
                        )
                    elif _RE_PLACEHOLDER.match(raw_text):
                        cur_items.append(f'<p class="img-placeholder">{html.escape(raw_text)}</p>')
                    elif _RE_FIG_CAPTION.match(raw_text) and len(raw_text) <= 80:
                        cur_items.append(f'<p class="caption-fig">{html.escape(raw_text)}</p>')
                    elif _RE_TBL_CAPTION.match(raw_text) and len(raw_text) <= 80:
                        cur_items.append(f'<p class="caption-tbl">{html.escape(raw_text)}</p>')
                    elif raw_text.startswith(("• ", "· ", "▪ ")):
                        cur_items.append(f'<p class="bullet">{self._runs_to_html(para)}</p>')
                    else:
                        first_ind = para.paragraph_format.first_line_indent
                        p_cls = "no-indent" if (first_ind is not None and first_ind.pt == 0) else "body"
                        cur_items.append(f'<p class="{p_cls}">{self._runs_to_html(para)}</p>')

                if has_sect_break:
                    _flush_chunk()
                    current_section_idx += 1
                elif has_inline_pb and cur_items:
                    _flush_chunk()

            elif tag.endswith("}sdt"):
                instr_texts = [el.text or "" for el in child.findall(".//" + qn("w:instrText"))]
                fld_simples = [el.get(qn("w:instr"), "") for el in child.findall(".//" + qn("w:fldSimple"))]
                if any("TOC" in t.upper() for t in instr_texts + fld_simples):
                    cur_items.append("<!--TOC_PLACEHOLDER-->")

            elif tag.endswith("}tbl"):
                tbl = Table(child, doc)
                tbl_html = self._table_to_html(tbl, cfg)
                if tbl_html:
                    cur_items.append(tbl_html)

        _flush_chunk()
        return chunks, chunk_sections, headings_meta

    @staticmethod
    def _norm_pdf_text(val: str) -> str:
        if not val:
            return ""
        return (
            val.replace("\u2010", "-")
            .replace("\u2011", "-")
            .replace("\u2012", "-")
            .replace("\u2212", "-")
            .replace("\u200b", "")
            .replace("\ufeff", "")
        )

    @classmethod
    def _runs_to_html(cls, para: Any) -> str:
        parts: list[str] = []
        if not para.runs:
            return html.escape(cls._norm_pdf_text(para.text.strip()))
        for run in para.runs:
            t = cls._norm_pdf_text(run.text or "")
            if not t:
                continue
            esc = html.escape(t)
            if run.bold:
                parts.append(f"<strong>{esc}</strong>")
            elif run.italic:
                parts.append(f"<em>{esc}</em>")
            else:
                parts.append(esc)
        return "".join(parts).strip() or html.escape(cls._norm_pdf_text(para.text.strip()))

    @staticmethod
    def _save_embedded_image(
        blob: bytes,
        content_type: str,
        asset_dir: str,
        idx: int,
        max_w_pt: float,
        max_h_pt: float,
    ) -> str:
        ext_map = {
            "image/png": "png",
            "image/jpeg": "jpg",
            "image/jpg": "jpg",
            "image/gif": "gif",
            "image/bmp": "bmp",
            "image/webp": "webp",
        }
        ext = ext_map.get((content_type or "").lower(), "png")
        fname = f"doc_img_{idx}.{ext}"
        fpath = os.path.join(asset_dir, fname)
        try:
            from io import BytesIO
            from PIL import Image

            with Image.open(BytesIO(blob)) as im:
                if im.mode not in ("RGB", "RGBA"):
                    im = im.convert("RGB")
                px_w, px_h = im.size
                fname = f"doc_img_{idx}.png"
                fpath = os.path.join(asset_dir, fname)
                im.save(fpath, format="PNG")

            if px_w > 0 and px_h > 0:
                target_w = max_w_pt * 0.85
                target_h = target_w * (px_h / px_w)
                if target_h > max_h_pt:
                    scale = max_h_pt / target_h
                    target_h = max_h_pt
                    target_w = target_w * scale
                return (
                    f'<div class="img-wrap">'
                    f'<img src="{fname}" width="{int(target_w)}" height="{int(target_h)}" />'
                    f"</div>"
                )
        except Exception:
            try:
                with open(fpath, "wb") as f:
                    f.write(blob)
                return f'<div class="img-wrap"><img src="{fname}" width="{int(max_w_pt * 0.8)}" /></div>'
            except Exception as e:
                logger.warning("保存PDF内嵌图片失败: %s", e)
        return ""

    @classmethod
    def _table_to_html(cls, tbl: Any, cfg: dict[str, Any]) -> str:
        if not tbl.rows:
            return ""
        smart_align = bool(cfg.get("table_smart_align", True))
        raw_rows: list[list[str]] = []
        for row in tbl.rows:
            raw_rows.append([cls._norm_pdf_text(cell.text.strip()) for cell in row.cells])
        if not raw_rows:
            return ""

        col_count = max(len(r) for r in raw_rows)
        if col_count == 0:
            return ""

        # 与 Word 保底水位分配法一致：识别中英文字符宽度与不可断行 token（如 2023、SP-001），杜绝窄列单字竖排
        page_w_cm = 21.0
        content_w_cm = max(
            10.0,
            page_w_cm - float(cfg.get("margin_left", 2.5)) - float(cfg.get("margin_right", 2.5)),
        )
        font_pt = float(cfg.get("table_size", 10.5) or 10.5)
        char_cm = font_pt * 0.0353
        pad_cm = 0.22 if col_count >= 7 else (0.30 if col_count >= 5 else 0.38)
        token_re = re.compile(r"[A-Za-z0-9._/%+-]{2,}")

        col_max_u = [1.5] * col_count
        col_hdr_u = [0.0] * col_count
        col_tok_u = [0.0] * col_count
        for ri, r in enumerate(raw_rows[:40]):
            for ci in range(min(len(r), col_count)):
                val = r[ci]
                if not val:
                    continue
                lu = max(
                    sum(1.0 if ord(ch) > 127 else 0.56 for ch in ln.strip())
                    for ln in val.splitlines()
                    if ln.strip()
                )
                col_max_u[ci] = max(col_max_u[ci], lu)
                if ri == 0:
                    col_hdr_u[ci] = max(col_hdr_u[ci], lu)
                for m_tok in token_re.finditer(val):
                    tok = m_tok.group(0)
                    if len(tok) <= 10:
                        col_tok_u[ci] = max(col_tok_u[ci], len(tok) * 0.60)

        floors: list[float] = []
        weights: list[float] = []
        for ci in range(col_count):
            hdr_u, max_u, tok_u = col_hdr_u[ci], col_max_u[ci], col_tok_u[ci]
            if max_u <= 2.4 and hdr_u <= 2.4:
                min_c = 2.15
            elif hdr_u <= 3.2 and max_u <= 4.5:
                min_c = max(hdr_u + 0.2, 2.8)
            elif col_count >= 7:
                min_c = min(max(hdr_u * 0.65, 3.1), 4.2)
            else:
                min_c = min(max(hdr_u, 3.2), 5.2)
            min_c = max(min_c, tok_u + 0.25)
            floors.append(max(1.05, min_c * char_cm + pad_cm))

            eff_u = max(max_u, hdr_u * 1.15, min_c)
            if eff_u > 8.0:
                eff_u = 8.0 + (min(eff_u, 65.0) - 8.0) ** 0.62
            weights.append(eff_u)

        floor_sum = sum(floors)
        if floor_sum >= content_w_cm * 0.92:
            widths = [content_w_cm * f / max(floor_sum, 0.01) for f in floors]
        else:
            w_sum = max(sum(weights), 0.01)
            ideal = [content_w_cm * w / w_sum for w in weights]
            widths = list(floors)
            rem = content_w_cm - floor_sum
            surplus = [max(0.0, ideal[i] - floors[i]) for i in range(col_count)]
            s_sum = sum(surplus)
            for i in range(col_count):
                widths[i] += rem * ((surplus[i] / s_sum) if s_sum > 1e-6 else (weights[i] / w_sum))

        tot = sum(widths) or 1.0
        col_pcts = [(w / tot) * 100.0 for w in widths]

        tbl_cls = "bid-table bid-table-wide" if col_count >= 7 else ("bid-table bid-table-mid" if col_count >= 5 else "bid-table")
        lines = [f'<table class="{tbl_cls}">']
        for ri, row in enumerate(raw_rows):
            lines.append("<tr>")
            for ci in range(col_count):
                val = row[ci] if ci < len(row) else ""
                esc = html.escape(val).replace("\n", "<br/>") if val else "&nbsp;"
                w_attr = f' style="width: {col_pcts[ci]:.1f}%;"' if ri == 0 else ""
                if ri == 0:
                    lines.append(f"<th{w_attr}>{esc}</th>")
                else:
                    cls_td = "align-left"
                    if smart_align and val:
                        if _RE_NUMERIC_CELL.match(val):
                            cls_td = "align-right"
                        elif len(val) <= 4 and val.isdigit():
                            cls_td = "align-center"
                    lines.append(f'<td class="{cls_td}">{esc}</td>')
            lines.append("</tr>")
        lines.append("</table>")
        return "\n".join(lines)

    @staticmethod
    def _render_toc_html(
        headings_meta: list[tuple[str, int, str]],
        heading_pages: dict[str, int],
        *,
        body_start_page: int = 1,
        body_start_num: int = 1,
    ) -> str:
        toc_entries = [(bm_id, lvl, title) for bm_id, lvl, title in headings_meta if lvl <= 3]
        if not toc_entries:
            return ""
        rows = ['<table class="toc-table">']
        for idx, (bm_id, lvl, title) in enumerate(toc_entries):
            lvl_cls = f"toc-lvl-{min(max(lvl, 1), 3)}"
            weight = "font-weight: bold;" if lvl == 1 else ""
            raw_pno = heading_pages.get(bm_id)
            if raw_pno:
                disp_pno = max(1, int(raw_pno) - body_start_page + body_start_num)
                pno_str = str(disp_pno)
            else:
                pno_str = "1"
            rows.append(
                f"<tr>"
                f'<td class="toc-cell-title {lvl_cls}">'
                f'<span id="tocl_{idx}">{html.escape(title)}</span>'
                f"</td>"
                f'<td class="toc-cell-page" style="{weight}">'
                f'<span id="tocp_{idx}">{pno_str}</span>'
                f"</td>"
                f"</tr>"
            )
        rows.append("</table>")
        return "\n".join(rows)

    @staticmethod
    def _measure_heading_pages(
        pymupdf: Any,
        chunks: list[str],
        toc_html: str,
        css: str,
        archive: Any,
        content_rect: Any,
        chunk_sections: list[int] | None = None,
    ) -> tuple[dict[str, int], dict[int, int], list[int]]:
        heading_pages: dict[str, int] = {}
        section_start_pages: dict[int, int] = {}
        page_sections: list[int] = []
        page_no = 0
        for idx, chunk in enumerate(chunks):
            sec_idx = chunk_sections[idx] if chunk_sections and idx < len(chunk_sections) else 0
            full_html = f"<html><body>{chunk.replace('<!--TOC_PLACEHOLDER-->', toc_html)}</body></html>"
            story = pymupdf.Story(html=full_html, user_css=css, archive=archive)
            more = 1
            chunk_start_page = page_no + 1
            section_start_pages.setdefault(sec_idx, chunk_start_page)
            guard = 0
            while more and guard < 1000:
                guard += 1
                page_no += 1
                page_sections.append(sec_idx)
                more, _ = story.place(content_rect)
                current_p = page_no
                try:
                    story.element_positions(
                        lambda el: (
                            heading_pages.setdefault(el.id, current_p)
                            if getattr(el, "id", None)
                            else None
                        )
                    )
                except Exception:
                    pass
                # 必须调用 story.draw(None) 推进 MuPDF Story 分页游标，否则多页章节会死循环停留在第 1 页
                story.draw(None)
            # 兜底：若 element_positions 未捕获块内锚点，用块起始页填充
            for m in re.finditer(r'id="(bm_\d+)"', chunk):
                heading_pages.setdefault(m.group(1), chunk_start_page)
        return heading_pages, section_start_pages, page_sections

    @staticmethod
    def _write_story_pdf(
        pymupdf: Any,
        raw_pdf_path: str,
        chunks: list[str],
        toc_html: str,
        css: str,
        archive: Any,
        mediabox: Any,
        content_rect: Any,
        chunk_sections: list[int] | None = None,
    ) -> tuple[dict[str, int], dict[int, int], list[int], dict[int, dict[str, Any]]]:
        writer = pymupdf.DocumentWriter(raw_pdf_path)
        heading_pages: dict[str, int] = {}
        section_start_pages: dict[int, int] = {}
        page_sections: list[int] = []
        toc_anchors: dict[int, dict[str, Any]] = {}
        page_no = 0

        def _capture_el(el: Any, p: int) -> None:
            eid = getattr(el, "id", None)
            if not eid:
                return
            if eid.startswith("bm_"):
                heading_pages.setdefault(eid, p)
                return
            rect = getattr(el, "rect", None)
            if not rect or len(rect) < 4 or float(rect[2]) <= float(rect[0]):
                return
            if eid.startswith("tocl_"):
                t_idx = int(eid[5:])
                slot = toc_anchors.setdefault(t_idx, {})
                slot["page"] = p
                # 取标题最后一个非空字符片段，即使长标题折行也能精准对齐末行末尾
                slot["title_rect"] = rect
                slot.setdefault("first_title_rect", rect)
            elif eid.startswith("tocp_"):
                t_idx = int(eid[5:])
                slot = toc_anchors.setdefault(t_idx, {})
                slot["page"] = p
                slot.setdefault("pno_rect", rect)
                slot["last_pno_rect"] = rect

        try:
            for idx, chunk in enumerate(chunks):
                sec_idx = chunk_sections[idx] if chunk_sections and idx < len(chunk_sections) else 0
                full_html = f"<html><body>{chunk.replace('<!--TOC_PLACEHOLDER-->', toc_html)}</body></html>"
                story = pymupdf.Story(html=full_html, user_css=css, archive=archive)
                more = 1
                chunk_start_page = page_no + 1
                section_start_pages.setdefault(sec_idx, chunk_start_page)
                guard = 0
                while more and guard < 1000:
                    guard += 1
                    page_no += 1
                    page_sections.append(sec_idx)
                    dev = writer.begin_page(mediabox)
                    more, _ = story.place(content_rect)
                    current_p = page_no
                    try:
                        story.element_positions(lambda el: _capture_el(el, current_p))
                    except Exception:
                        pass
                    story.draw(dev)
                    writer.end_page()
                for m in re.finditer(r'id="(bm_\d+)"', chunk):
                    heading_pages.setdefault(m.group(1), chunk_start_page)
        finally:
            writer.close()
        return heading_pages, section_start_pages, page_sections, toc_anchors

    @staticmethod
    def _draw_toc_leaders_and_links(
        pymupdf: Any,
        pdf_doc: Any,
        headings_meta: list[tuple[str, int, str]],
        toc_line_anchors: dict[int, dict[str, Any]],
        heading_pages: dict[str, int],
    ) -> None:
        """在目录页标题末尾与右对齐页码之间绘制精准矢量点状引导线，并注入点击跳转链接。"""
        toc_entries = [(bm_id, lvl, title) for bm_id, lvl, title in headings_meta if lvl <= 3]
        if not toc_entries or not toc_line_anchors:
            return

        by_page: dict[int, list[tuple[int, dict[str, Any]]]] = {}
        for idx, slot in toc_line_anchors.items():
            pg = slot.get("page")
            if pg and 1 <= int(pg) <= pdf_doc.page_count:
                by_page.setdefault(int(pg), []).append((idx, slot))

        for pg_1based, items in by_page.items():
            page = pdf_doc[pg_1based - 1]
            page.wrap_contents()
            shape = page.new_shape()
            drew_any = False
            for idx, slot in items:
                t_rect = slot.get("title_rect")
                p_rect = slot.get("pno_rect")
                if not t_rect or not p_rect:
                    continue
                x_start = float(t_rect[2]) + 5.0
                x_end = float(p_rect[0]) - 5.0
                y_line = float(p_rect[3]) - 2.6
                if x_end - x_start >= 8.0 and abs(float(t_rect[3]) - float(p_rect[3])) <= 9.0:
                    shape.draw_line(pymupdf.Point(x_start, y_line), pymupdf.Point(x_end, y_line))
                    drew_any = True

                if idx < len(toc_entries):
                    bm_id = toc_entries[idx][0]
                    target_pg = heading_pages.get(bm_id)
                    if target_pg and 1 <= int(target_pg) <= pdf_doc.page_count:
                        first_t = slot.get("first_title_rect") or t_rect
                        last_p = slot.get("last_pno_rect") or p_rect
                        hit_rect = pymupdf.Rect(
                            float(first_t[0]),
                            min(float(first_t[1]), float(p_rect[1])),
                            float(last_p[2]),
                            max(float(t_rect[3]), float(last_p[3])),
                        )
                        try:
                            page.insert_link({
                                "kind": pymupdf.LINK_GOTO,
                                "from": hit_rect,
                                "page": int(target_pg) - 1,
                            })
                        except Exception:
                            pass

            if drew_any:
                shape.finish(color=(0.25, 0.25, 0.25), width=0.8, dashes="[1.1 2.9] 0")
                shape.commit()

    @staticmethod
    def _stamp_page_numbers(
        pymupdf: Any,
        pdf_doc: Any,
        cfg: dict[str, Any],
        font_files: dict[str, tuple[str, str]],
        mediabox: Any,
        margin_left_pt: float,
        margin_right_pt: float,
        footer_dist_pt: float,
        *,
        section_meta: list[dict[str, Any]] | None = None,
        section_start_pages: dict[int, int] | None = None,
        page_sections: list[int] | None = None,
        body_sec_idx: int = 0,
    ) -> None:
        pnum_font_cfg = str(cfg.get("page_number_font", "宋体"))
        pnum_size = float(cfg.get("page_number_size", 12))
        pnum_align = str(cfg.get("page_number_align", "居中") or "").strip()
        strip_metadata = bool(cfg.get("strip_metadata", False))

        font_key = "Songti"
        if any(k in pnum_font_cfg for k in ("雅黑", "等线")):
            font_key = "Yahei"
        elif "黑" in pnum_font_cfg:
            font_key = "Heiti"
        elif "仿宋" in pnum_font_cfg:
            font_key = "Fangsong"
        elif "楷" in pnum_font_cfg:
            font_key = "Kaiti"
        elif "arial" in pnum_font_cfg.lower():
            font_key = "Arial"

        font_entry = font_files.get(font_key) or font_files.get("Songti") or next(iter(font_files.values()), None)
        font_obj = pymupdf.Font(fontfile=font_entry[1]) if font_entry else pymupdf.Font("helv")

        y_pos = mediabox.height - max(footer_dist_pt, 24.0)

        # 单节文档：无页码跳过，纯数字居中盖纯阿拉伯数字，其余保持“— 1 —”
        if not section_meta or len(section_meta) <= 1:
            if pnum_align == "无页码":
                return
            for idx, page in enumerate(pdf_doc):
                # 隔离 DocumentWriter 遗留的顶向下 CTM 矩阵，确保页码正立盖在页面底部页脚区
                page.wrap_contents()
                if pnum_align == "纯数字居中":
                    label = f"{idx + 1}"
                else:
                    label = f"— {idx + 1} —" if font_entry else f"- {idx + 1} -"
                text_w = font_obj.text_length(label, fontsize=pnum_size)
                if pnum_align == "左对齐":
                    x_pos = margin_left_pt
                elif pnum_align == "右对齐":
                    x_pos = max(margin_left_pt, mediabox.width - margin_right_pt - text_w)
                else:
                    x_pos = (mediabox.width - text_w) / 2.0

                tw = pymupdf.TextWriter(page.rect)
                tw.append((x_pos, y_pos), label, font=font_obj, fontsize=pnum_size)
                tw.write_text(page, color=(0, 0, 0))
            return

        # 多节正式标书：第 0 节封面不盖页码；目录节盖罗马数字；正文节按页码模式盖印并按脱敏开关决定是否绘制页眉
        sec_starts = section_start_pages or {}
        p_secs = page_sections or []
        body_total = sum(1 for s in p_secs if s == body_sec_idx) or 1
        header_y = max(32.0, min(48.0, float(cfg.get("margin_top", 2.6)) * _PT_PER_CM * 0.55))

        for idx, page in enumerate(pdf_doc):
            phys_page = idx + 1
            sec_idx = p_secs[idx] if idx < len(p_secs) else (len(section_meta) - 1)
            if sec_idx == 0:
                continue

            sec_info = section_meta[sec_idx] if sec_idx < len(section_meta) else {}
            sec_start_phys = sec_starts.get(sec_idx, phys_page)
            start_num = sec_info.get("start") or 1
            rel_page = max(1, phys_page - sec_start_phys + start_num)

            draw_pnum = pnum_align != "无页码"
            hdr_text = "" if strip_metadata else str(sec_info.get("header_text") or "").strip()
            if not draw_pnum and not hdr_text:
                continue

            page.wrap_contents()
            tw = pymupdf.TextWriter(page.rect)

            if draw_pnum:
                if pnum_align == "纯数字居中":
                    label = f"{rel_page}"
                elif sec_info.get("fmt") == "upperRoman":
                    roman = _to_upper_roman(rel_page)
                    label = f"— {roman} —" if font_entry else f"- {roman} -"
                else:
                    label = f"第 {rel_page} 页 共 {max(body_total, rel_page)} 页"

                text_w = font_obj.text_length(label, fontsize=pnum_size)
                if pnum_align == "左对齐":
                    x_pos = margin_left_pt
                elif pnum_align == "右对齐":
                    x_pos = max(margin_left_pt, mediabox.width - margin_right_pt - text_w)
                else:
                    x_pos = (mediabox.width - text_w) / 2.0
                tw.append((x_pos, y_pos), label, font=font_obj, fontsize=pnum_size)

            if hdr_text:
                hdr_size = 9.0
                hdr_w = font_obj.text_length(hdr_text, fontsize=hdr_size)
                hdr_x = (mediabox.width - hdr_w) / 2.0
                tw.append((hdr_x, header_y), hdr_text, font=font_obj, fontsize=hdr_size)
                shape = page.new_shape()
                shape.draw_line(
                    pymupdf.Point(margin_left_pt, header_y + 4.0),
                    pymupdf.Point(mediabox.width - margin_right_pt, header_y + 4.0),
                )
                shape.finish(color=(0.5, 0.5, 0.5), width=0.5)
                shape.commit()

            tw.write_text(page, color=(0, 0, 0))

    def _inspect_or_backfill_pdf(
        self,
        pdf_path: str,
        docx_bookmarks: list[dict[str, Any]],
        *,
        strip_metadata: bool = False,
    ) -> tuple[int, list[dict[str, Any]]]:
        """读取生成后的 PDF 页数与真实书签；若外部转换器未写入书签则自动补齐，暗标模式下同步清空元数据。"""
        try:
            import pymupdf

            doc = pymupdf.open(pdf_path)
            page_count = doc.page_count
            toc = doc.get_toc()
            needs_resave = False
            final_toc = toc

            if not toc and docx_bookmarks and page_count > 0:
                fallback_raw = [[bm["level"], bm["title"], 1] for bm in docx_bookmarks]
                norm_toc = _normalize_toc_hierarchy(fallback_raw)
                if norm_toc:
                    doc.set_toc(norm_toc)
                    final_toc = norm_toc
                    needs_resave = True

            if strip_metadata:
                meta = doc.metadata or {}
                if any(meta.get(k) for k in ("author", "title", "subject", "keywords", "creator", "producer")):
                    doc.set_metadata({})
                    needs_resave = True
                try:
                    if doc.get_xml_metadata():
                        doc.del_xml_metadata()
                        needs_resave = True
                except Exception:
                    pass

            if needs_resave:
                tmp_out = pdf_path + ".bm_tmp"
                doc.save(tmp_out, garbage=2, deflate=True)
                doc.close()
                os.replace(tmp_out, pdf_path)
            else:
                doc.close()

            return page_count, [
                {"level": item[0], "title": item[1], "page": item[2]}
                for item in final_toc
            ]
        except Exception as e:
            logger.debug("PDF书签检查跳过: %s", e)
            return self._count_pdf_pages_fallback(pdf_path), []

    @staticmethod
    def _count_pdf_pages_fallback(pdf_path: str) -> int:
        try:
            with open(pdf_path, "rb") as f:
                content = f.read()
            matches = re.findall(rb"/Type\s*/Page[^s]", content)
            return max(len(matches), 1)
        except Exception:
            return 0

    @staticmethod
    def _build_bookmark_info(bookmarks: list[dict[str, Any]]) -> list[dict[str, Any]]:
        return [{"title": bm["title"], "level": bm["level"]} for bm in bookmarks]
