from __future__ import annotations

import json
import logging
import math
import os
import re
import shutil
import tempfile
import zipfile
from pathlib import Path
from typing import Any

from core.skill_engine.base import Skill, SkillContext, SkillResult

logger = logging.getLogger(__name__)

RE_HAS_CHINESE = re.compile(r'[\u4e00-\u9fff]')
RE_MD_IMAGE = re.compile(r'!\[([^\]]*)\]\([^)]+\)')
RE_MD_LINK = re.compile(r'\[([^\]]+)\]\([^)]+\)')
RE_MD_HTML_TAG = re.compile(r'<[^>]+>')
RE_MD_INLINE_CODE = re.compile(r'`([^`]+)`')
RE_MD_BOLD_ASTERISK = re.compile(r'\*\*(.*?)\*\*')
RE_MD_BOLD_UNDERSCORE = re.compile(r'__(.*?)__')
RE_MD_HEADER = re.compile(r'^\s*#+\s+(.*)')
RE_MD_BLOCKQUOTE = re.compile(r'^\s*>\s?(.*)')
RE_MD_HORIZONTAL_RULE = re.compile(r'^\s*[-*_]{3,}\s*$')
RE_MD_ORDERED_LIST = re.compile(r'^(\s*)(\d+)\.(\s+.*)')
RE_MD_UNORDERED_LIST_BLOCK = re.compile(r'^\s*[*+-]\s+')
RE_MD_UNORDERED_LIST = re.compile(r'^\s*[*+-]\s')
RE_MD_BULLET_WITH_CONTENT = re.compile(r'^(\s*[*+-]\s)(.*)')
RE_MD_EMPHASIS_ASTERISK = re.compile(r'(?<!\\)\*([^\s*][^*]*?)(?<!\\)\*')
RE_CURRENCY_PREFIX = re.compile(r'^[¥￥$]')
RE_CURRENCY_SUFFIX = re.compile(r'(元|万元|亿元)$')
RE_NUMERIC_TABLE_TEXT = re.compile(r'^[-+]?(?:\d+(?:\.\d+)?|\.\d+)%?$')
CHINESE_NUM_PATTERN = r'[一二三四五六七八九十百千万零]+'
RE_HEADING_H1 = re.compile(r'^' + CHINESE_NUM_PATTERN + r'\s*、')
RE_HEADING_H2 = re.compile(r'^[（\(]' + CHINESE_NUM_PATTERN + r'[）\)]')
RE_HEADING_H3 = re.compile(r'^\d+\s*[\.．]')
RE_HEADING_H4 = re.compile(r'^[（\(]\d+[）\)]')
RE_ATTACHMENT = re.compile(
    r'^(?:(?:'
    + CHINESE_NUM_PATTERN
    + r'\s*、|[（\(]'
    + CHINESE_NUM_PATTERN
    + r'[）\)]|\d+(?:\.\d+)*\s*[\.．、])\s*)?'
    r'(?:附件|格式|附表)\s*(?:\d+(?:[-—\.]\d+)?|'
    + CHINESE_NUM_PATTERN
    + r')(?:(?:\s*[:：、.．\-—]\s*|\s+|(?=[《（(]))\S.*)?$'
    + r'|^(?:附件|格式|附表)\s*(?:\d+|'
    + CHINESE_NUM_PATTERN
    + r')?\s*[:：]?$'
)
# 生成端写入的插图占位段（[插图位置：…] / 【插图】），排版时保持居中灰字原样
RE_FIGURE_PLACEHOLDER = re.compile(r'^[\[【]插图[^\]】]*[\]】]$')
# 生成端写入的项目符号段（"• xxx"），排版时保留悬挂缩进、不按正文首行缩进
RE_BULLET_LINE = re.compile(r'^[•·▪]\s+\S')
# 图/表题注（"图3-1 系统架构"、"表2 设备清单"），短行居中小字号，
# 与插图占位区分：占位保留生成端灰字，题注按模板题注字体落格
RE_FIG_CAPTION = re.compile(r'^图\s*[\d一二三四五六七八九十]+(?:[\-—.．][\d]+)*\s*\S')
RE_TBL_CAPTION = re.compile(r'^表\s*[\d一二三四五六七八九十]+(?:[\-—.．][\d]+)*\s*\S')
RE_DECIMAL_H2 = re.compile(r'^(\d+)\s*[\.．]\s*(\d+)\s*[^\d\.．]')
RE_DECIMAL_H3 = re.compile(r'^(\d+)\s*[\.．]\s*(\d+)\s*[\.．]\s*(\d+)\s*[^\d\.．]')
RE_DECIMAL_H4 = re.compile(r'^(\d+)\s*[\.．]\s*(\d+)\s*[\.．]\s*(\d+)\s*[\.．]\s*(\d+)\s*[^\d\.．]')
RE_DECIMAL_H5 = re.compile(r'^(\d+)\s*[\.．]\s*(\d+)\s*[\.．]\s*(\d+)\s*[\.．]\s*(\d+)\s*[\.．]\s*(\d+)\s*[^\d\.．]')
RE_DECIMAL_H6 = re.compile(r'^(\d+)\s*[\.．]\s*(\d+)\s*[\.．]\s*(\d+)\s*[\.．]\s*(\d+)\s*[\.．]\s*(\d+)\s*[\.．]\s*(\d+)\s*[^\d\.．]')
RE_DECIMAL_H7 = re.compile(r'^(\d+)\s*[\.．]\s*(\d+)\s*[\.．]\s*(\d+)\s*[\.．]\s*(\d+)\s*[\.．]\s*(\d+)\s*[\.．]\s*(\d+)\s*[\.．]\s*(\d+)\s*[^\d\.．]')
RE_DECIMAL_H8 = re.compile(r'^(\d+)\s*[\.．]\s*(\d+)\s*[\.．]\s*(\d+)\s*[\.．]\s*(\d+)\s*[\.．]\s*(\d+)\s*[\.．]\s*(\d+)\s*[\.．]\s*(\d+)\s*[\.．]\s*(\d+)\s*[^\d\.．]')
RE_DECIMAL_HEADING_LIST = [RE_DECIMAL_H8, RE_DECIMAL_H7, RE_DECIMAL_H6, RE_DECIMAL_H5, RE_DECIMAL_H4, RE_DECIMAL_H3, RE_DECIMAL_H2]

STYLE_HIK_H4 = "15"
STYLE_HIK_H5 = "16"
STYLE_HIK_BODY = "11"
STYLE_HIK_INDENT = "25"
DEFAULT_INDENT_H4 = 360
DEFAULT_INDENT_H5 = 480

DEFAULT_FORMAT_CONFIG = {
    'page_number_align': '居中',
    'strip_metadata': False,
    'footer_distance': 1.5,
    'line_spacing': 25,
    'line_spacing_mode': '固定值(磅)',
    'first_line_indent_chars': 2,
    'header_text': '',
    'left_indent_cm': 0.0,
    'right_indent_cm': 0.0,
    'margin_top': 2.6,
    'margin_bottom': 2.2,
    'margin_left': 2.5,
    'margin_right': 2.5,
    # 默认字体只用中文 Windows 自带的字体（宋体/黑体/仿宋/楷体）。
    'title_font': '宋体',
    'subtitle_font': '楷体',
    'h1_font': '黑体',
    'h2_font': '黑体',
    'h3_font': '黑体',
    'h4_font': '楷体',
    'h5_font': '楷体',
    'h6_font': '宋体',
    'h7_font': '宋体',
    'h8_font': '宋体',
    'body_font': '仿宋',
    'page_number_font': '宋体',
    'table_caption_font': '黑体',
    'figure_caption_font': '黑体',
    'attachment_font': '黑体',
    'table_font': '仿宋',
    'table_header_font': '黑体',
    'english_font': 'Times New Roman',
    'title_size': 22,
    'subtitle_size': 16,
    'h1_size': 16,
    'h2_size': 15,
    'h3_size': 14,
    'h4_size': 12,
    'h5_size': 12,
    'h6_size': 10.5,
    'h7_size': 10.5,
    'h8_size': 10.5,
    'body_size': 12,
    'page_number_size': 10.5,
    'table_caption_size': 10.5,
    'figure_caption_size': 10.5,
    'attachment_size': 15,
    'table_size': 10.5,
    'title_line_spacing': 33,
    'subtitle_line_spacing': 28,
    'h1_bold': True,
    'h2_bold': True,
    'h3_bold': True,
    'h4_bold': True,
    'h5_bold': True,
    'h6_bold': True,
    'h7_bold': False,
    'h8_bold': False,
    'h1_space_before': 10,
    'h1_space_after': 8,
    'h2_space_before': 6,
    'h2_space_after': 6,
    'h3_space_before': 6,
    'h3_space_after': 4,
    'h4_space_before': 3,
    'h4_space_after': 2,
    'h5_space_before': 2,
    'h5_space_after': 1,
    'set_outline': True,
    'force_a4': True,
    'use_custom_english_font': True,
    'enable_table_formatting': True,
    'table_auto_col_width': True,
    'table_width_percent': 100,
    'table_header_bold': True,
    'table_smart_align': True,
    'table_unified_borders': True,
    'table_border_size_pt': 0.5,
    'table_row_height_cm': 0.65,
    'table_line_spacing': 19,
    'heading_number_format': 'decimal',
    'enable_attachment_formatting': True,
    'normalize_punctuation': True,
    'bold_before_colon': False,
    'indent_h4': DEFAULT_INDENT_H4,
    'indent_h5': DEFAULT_INDENT_H5,
}


DEFAULT_TEMPLATE_NAME = "通用标准标书"
BUILTIN_TEMPLATE_NAMES = ("通用标准标书", "政府采购标书", "工程建设标书", "技术标暗标", "信息化现代标书")
LEGACY_TEMPLATE_ALIASES = {
    "default": "通用标准标书",
    "government": "政府采购标书",
    "engineering": "工程建设标书",
    "blind": "技术标暗标",
    "modern": "信息化现代标书",
}
_CANONICAL_TO_LEGACY_ALIAS = {v: k for k, v in LEGACY_TEMPLATE_ALIASES.items()}


def normalize_template_name(name: str | None) -> str:
    raw = (name or "").strip()
    if not raw:
        return DEFAULT_TEMPLATE_NAME
    return LEGACY_TEMPLATE_ALIASES.get(raw, raw)


STYLE_OVERRIDE_NUMERIC_BOUNDS: dict[str, tuple[float, float, str]] = {
    "body_size_pt": (5.0, 72.0, "正文字号(磅)"),
    "first_line_indent_chars": (0.0, 8.0, "首行缩进(字符)"),
    "margin_top_cm": (0.5, 6.0, "上页边距(cm)"),
    "margin_bottom_cm": (0.5, 6.0, "下页边距(cm)"),
    "margin_left_cm": (0.5, 6.0, "左页边距(cm)"),
    "margin_right_cm": (0.5, 6.0, "右页边距(cm)"),
}
LINE_SPACING_MULTIPLE_BOUNDS: tuple[float, float] = (0.8, 5.0)
LINE_SPACING_PT_BOUNDS: tuple[float, float] = (8.0, 100.0)
LINE_SPACING_MODE_ALIASES: dict[str, str] = {
    "多倍行距": "多倍行距",
    "multiple": "多倍行距",
    "固定值(磅)": "固定值(磅)",
    "固定值": "固定值(磅)",
    "exact": "固定值(磅)",
    "exactly": "固定值(磅)",
    "最小值": "最小值",
    "at_least": "最小值",
}
SUPPORTED_STYLE_OVERRIDE_KEYS: frozenset[str] = frozenset(
    {
        "body_font",
        "heading_font",
        "body_size_pt",
        "line_spacing",
        "line_spacing_mode",
        "first_line_indent_chars",
        "margin_top_cm",
        "margin_bottom_cm",
        "margin_left_cm",
        "margin_right_cm",
        "header_text",
    }
)
_RE_UNSAFE_FONT_CHARS = re.compile(r'[\x00-\x1f<>\"\'&/\\]')
_RE_CONTROL_CHARS = re.compile(r'[\x00-\x1f\x7f]')


def _parse_bounded_number(raw_val: Any, min_val: float, max_val: float, label: str) -> float:
    if isinstance(raw_val, bool):
        raise ValueError(f"{label}必须为合法数值")
    try:
        num = float(raw_val)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"{label}必须为合法数值") from exc
    if math.isnan(num) or math.isinf(num):
        raise ValueError(f"{label}必须为有限数值")
    if num < min_val or num > max_val:
        raise ValueError(f"{label}超出允许范围（{min_val:g} ~ {max_val:g}）")
    return round(num, 2)


def validate_and_normalize_style_overrides(raw: Any) -> dict[str, Any]:
    """校验并规范化版式微调覆盖参数（style_overrides），返回确定性 dict。"""
    if raw is None or raw == "":
        return {}
    if isinstance(raw, str):
        text = raw.strip()
        if not text:
            return {}
        try:
            parsed = json.loads(text)
        except json.JSONDecodeError as exc:
            raise ValueError(f"style_overrides 不是合法的 JSON 格式: {exc.msg}") from exc
    elif isinstance(raw, dict):
        parsed = raw
    else:
        raise ValueError("style_overrides 必须为 JSON 对象")

    if not isinstance(parsed, dict):
        raise ValueError("style_overrides 必须为 JSON 对象")

    unknown_keys = [str(k) for k in parsed.keys() if str(k) not in SUPPORTED_STYLE_OVERRIDE_KEYS]
    if unknown_keys:
        raise ValueError(f"不支持的版式微调参数: {', '.join(sorted(unknown_keys))}")

    normalized: dict[str, Any] = {}

    for font_key, label in (("body_font", "正文字体"), ("heading_font", "标题字体")):
        if font_key not in parsed or parsed[font_key] is None:
            continue
        val = str(parsed[font_key]).strip()
        if not val:
            continue
        if len(val) > 64 or _RE_UNSAFE_FONT_CHARS.search(val):
            raise ValueError(f"{label}包含非法字符或长度超过 64 字符")
        normalized[font_key] = val

    for num_key, (min_v, max_v, label) in STYLE_OVERRIDE_NUMERIC_BOUNDS.items():
        if num_key not in parsed or parsed[num_key] is None or parsed[num_key] == "":
            continue
        normalized[num_key] = _parse_bounded_number(parsed[num_key], min_v, max_v, label)

    explicit_mode: str | None = None
    if "line_spacing_mode" in parsed and parsed["line_spacing_mode"] is not None:
        raw_mode = str(parsed["line_spacing_mode"]).strip()
        if raw_mode:
            mapped_mode = LINE_SPACING_MODE_ALIASES.get(raw_mode) or LINE_SPACING_MODE_ALIASES.get(raw_mode.lower())
            if not mapped_mode:
                raise ValueError("行距模式仅支持 多倍行距 / 固定值(磅) / 最小值")
            explicit_mode = mapped_mode
            normalized["line_spacing_mode"] = mapped_mode

    if "line_spacing" in parsed and parsed["line_spacing"] is not None and parsed["line_spacing"] != "":
        raw_ls = parsed["line_spacing"]
        if isinstance(raw_ls, bool):
            raise ValueError("行距必须为合法数值")
        try:
            ls_val = float(raw_ls)
        except (TypeError, ValueError) as exc:
            raise ValueError("行距必须为合法数值") from exc
        if math.isnan(ls_val) or math.isinf(ls_val):
            raise ValueError("行距必须为有限数值")

        if explicit_mode == "多倍行距":
            lo, hi = LINE_SPACING_MULTIPLE_BOUNDS
            if ls_val < lo or ls_val > hi:
                raise ValueError(f"多倍行距超出允许范围（{lo:g} ~ {hi:g} 倍）")
        elif explicit_mode in ("固定值(磅)", "最小值"):
            lo, hi = LINE_SPACING_PT_BOUNDS
            if ls_val < lo or ls_val > hi:
                raise ValueError(f"磅值行距超出允许范围（{lo:g} ~ {hi:g} 磅）")
        else:
            mult_lo, mult_hi = LINE_SPACING_MULTIPLE_BOUNDS
            pt_lo, pt_hi = LINE_SPACING_PT_BOUNDS
            if not ((mult_lo <= ls_val <= mult_hi) or (10.0 <= ls_val <= pt_hi)):
                raise ValueError(
                    f"行距超出允许范围：倍数行距需在 {mult_lo:g}~{mult_hi:g} 倍，固定磅值需在 10~{pt_hi:g} 磅"
                )
        normalized["line_spacing"] = round(ls_val, 2)

    if "header_text" in parsed and parsed["header_text"] is not None:
        raw_hdr = str(parsed["header_text"]).strip()
        if raw_hdr:
            if _RE_CONTROL_CHARS.search(raw_hdr):
                raise ValueError("自定义页眉不能包含换行或控制字符")
            if len(raw_hdr) > 120:
                raise ValueError("自定义页眉长度不能超过 120 字符")
            normalized["header_text"] = raw_hdr

    return {k: normalized[k] for k in sorted(normalized.keys())}


def apply_style_overrides_to_config(
    config: dict[str, Any],
    style_overrides: dict[str, Any] | str | None,
) -> dict[str, Any]:
    """将已校验的局部微调参数叠加到模板配置上，不修改传入 dict。"""
    normalized = validate_and_normalize_style_overrides(style_overrides)
    merged = dict(config)
    merged["_style_overrides"] = normalized
    if not normalized:
        return merged

    if "body_font" in normalized:
        merged["body_font"] = normalized["body_font"]
    if "heading_font" in normalized:
        heading_font = normalized["heading_font"]
        for lvl in range(1, 9):
            merged[f"h{lvl}_font"] = heading_font
    if "body_size_pt" in normalized:
        merged["body_size"] = normalized["body_size_pt"]
    if "line_spacing" in normalized:
        ls = normalized["line_spacing"]
        merged["line_spacing"] = ls
        if "line_spacing_mode" in normalized:
            merged["line_spacing_mode"] = normalized["line_spacing_mode"]
        elif ls <= LINE_SPACING_MULTIPLE_BOUNDS[1]:
            merged["line_spacing_mode"] = "多倍行距"
        else:
            merged["line_spacing_mode"] = "固定值(磅)"
    elif "line_spacing_mode" in normalized:
        merged["line_spacing_mode"] = normalized["line_spacing_mode"]
    if "first_line_indent_chars" in normalized:
        merged["first_line_indent_chars"] = normalized["first_line_indent_chars"]
    if "margin_top_cm" in normalized:
        merged["margin_top"] = normalized["margin_top_cm"]
    if "margin_bottom_cm" in normalized:
        merged["margin_bottom"] = normalized["margin_bottom_cm"]
    if "margin_left_cm" in normalized:
        merged["margin_left"] = normalized["margin_left_cm"]
    if "margin_right_cm" in normalized:
        merged["margin_right"] = normalized["margin_right_cm"]
    if "header_text" in normalized:
        merged["header_text"] = normalized["header_text"]
    return merged


class DocxFormatSkill(Skill):
    name = "docx_format"
    description = "智能排版(集成Word-Formatter-Pro引擎)"
    category = "output"
    version = "2.1.0"
    triggers = ["排版", "格式化", "格式调整", "美化", "格式检查"]

    @classmethod
    def _load_template_config(cls, template_name: str) -> dict:
        """读取 templates/{name}.yaml（优先用户自定义目录，再回退打包/源码只读 templates/）。"""
        if not template_name or template_name == "none":
            return {}
        canonical_name = normalize_template_name(template_name)
        if canonical_name == "none":
            return {}
        from core.settings import get_bundle_root, get_settings

        uploads_tpl_dir = get_settings().get_uploads_dir() / "templates"
        bundle_tpl_dir = get_bundle_root() / "templates"
        candidates = [
            uploads_tpl_dir / f"{canonical_name}.yaml",
            bundle_tpl_dir / f"{canonical_name}.yaml",
        ]
        legacy_alias = _CANONICAL_TO_LEGACY_ALIAS.get(canonical_name)
        if legacy_alias:
            # 兼容历史版本在用户可写目录或旧打包目录遗留的英文名覆盖文件
            candidates.insert(1, uploads_tpl_dir / f"{legacy_alias}.yaml")
            candidates.append(bundle_tpl_dir / f"{legacy_alias}.yaml")

        path = next((p for p in candidates if p.exists()), None)
        if path is None:
            return {}
        try:
            import yaml

            return yaml.safe_load(path.read_text(encoding="utf-8")) or {}
        except Exception as e:
            logger.warning(f"模板加载失败 template={canonical_name}: {e}")
            return {}

    @classmethod
    def detect_document_template(cls, doc_or_path: Any) -> str | None:
        """识别系统导出文档绑定的排版模板（优先读取 core_properties 标记，兼容暗标与历史成稿版心特征反推）。"""
        from docx import Document
        from docx.oxml.ns import qn

        try:
            doc = Document(str(doc_or_path)) if isinstance(doc_or_path, (str, Path)) else doc_or_path
        except Exception:
            return None

        try:
            cat = str(getattr(doc.core_properties, "category", "") or "").strip()
            if cat.startswith("bidmaster-template:"):
                tpl = normalize_template_name(cat.split(":", 1)[1].strip())
                if tpl and tpl != "none":
                    return tpl
        except Exception:
            pass

        if cls._detect_export_heading_shift(doc) != 1 or not doc.sections:
            return None

        try:
            sec = doc.sections[-1]
            top_cm = round(float(sec.top_margin.cm), 1)
            bot_cm = round(float(sec.bottom_margin.cm), 1)
            left_cm = round(float(sec.left_margin.cm), 1)
            right_cm = round(float(sec.right_margin.cm), 1)

            if abs(top_cm - 3.7) <= 0.12 and abs(left_cm - 2.8) <= 0.12:
                return "政府采购标书"
            if abs(left_cm - 2.8) <= 0.12 and abs(right_cm - 2.2) <= 0.12:
                return "工程建设标书"

            ftr_has_page = any(
                "PAGE" in (el.text or "")
                for s in doc.sections
                for el in s.footer._element.findall(".//" + qn("w:instrText"))
            )
            if not ftr_has_page and abs(top_cm - 2.5) <= 0.12 and abs(bot_cm - 2.5) <= 0.12:
                return "技术标暗标"

            for p in doc.paragraphs[:40]:
                sname = p.style.name if p.style is not None else ""
                if sname in ("Normal", "正文") and p.runs and (p.text or "").strip():
                    rpr = p.runs[0]._element.rPr
                    if rpr is not None:
                        rf = rpr.find(qn("w:rFonts"))
                        if rf is not None and rf.get(qn("w:eastAsia")) == "微软雅黑":
                            return "信息化现代标书"
                    break

            if abs(top_cm - 2.6) <= 0.12 and abs(bot_cm - 2.2) <= 0.12:
                return "通用标准标书"
        except Exception:
            pass
        return None

    async def execute(self, ctx: SkillContext) -> SkillResult:
        file_path = ctx.parameters.get("file_path", "")
        raw_tpl = ctx.parameters.get("template")
        template_name = normalize_template_name(raw_tpl)
        mode = ctx.parameters.get("mode", "format")
        custom_config = ctx.parameters.get("config", {}) or {}
        auto_detect_tpl = bool(ctx.parameters.get("auto_detect_template", False))
        raw_overrides = ctx.parameters.get("style_overrides")
        explicit_output_path = str(ctx.parameters.get("output_path") or "").strip()

        if not file_path or not Path(file_path).exists():
            return SkillResult(success=False, error=f"文件不存在: {file_path}")

        try:
            normalized_overrides = validate_and_normalize_style_overrides(raw_overrides)
        except ValueError as exc:
            return SkillResult(success=False, error=str(exc))

        if auto_detect_tpl and mode in ("check", "diff"):
            detected = self.detect_document_template(file_path)
            if detected and (not raw_tpl or template_name == DEFAULT_TEMPLATE_NAME):
                template_name = detected

        base_config = {
            **DEFAULT_FORMAT_CONFIG,
            **self._load_template_config(template_name),
            **custom_config,
            "_template_name": template_name,
        }
        config = apply_style_overrides_to_config(base_config, normalized_overrides)
        if explicit_output_path:
            config["_output_path"] = explicit_output_path

        if mode == "check":
            return await self._check_format(file_path, config)
        elif mode == "diff":
            return await self._diff_format(file_path, config)
        elif mode == "beautify":
            return await self._beautify_xml(file_path, config)
        else:
            return await self._format_document(file_path, config)

    async def _check_format(self, file_path: str, config: dict) -> SkillResult:
        from docx import Document
        from services.format.skills.bid_docx_export_skill import find_toc_paragraph_span

        try:
            doc = Document(file_path)
        except Exception as e:
            return SkillResult(success=False, error=f"文件打开失败: {e}")

        detected_template = self.detect_document_template(doc)
        active_template = str(config.get("_template_name") or DEFAULT_TEMPLATE_NAME)

        # 系统导出的文档（Title 样式大标题）在排版时把正文编号标题整体降了一级
        # （heading_level_shift=1），检查期望必须用同一 shift，否则对导出产物
        # 必然误报（"一、xxx"排版按 h2 落格、检查却按 h1 期望）
        heading_shift = (
            int(config["heading_level_shift"])
            if "heading_level_shift" in config
            else self._detect_export_heading_shift(doc)
        )

        has_chinese_headings = self._doc_has_chinese_headings(doc)
        config = {**config, "_has_chinese_headings": has_chinese_headings}

        toc_span = find_toc_paragraph_span(doc)
        toc_indices = set(range(toc_span[0], toc_span[1] + 1)) if toc_span is not None else set()

        issues: list[dict[str, Any]] = []
        total_paragraphs = 0
        checked_paragraphs = 0

        for idx, para in enumerate(doc.paragraphs):
            if idx in toc_indices or self._is_toc_field_para(para):
                continue
            text = para.text.strip()
            if not text:
                continue
            total_paragraphs += 1

            # 与排版同一套判定（样式优先+编号正则），检查结果才和实际排版一致
            expected_label = self._detect_para_label(para, text, heading_shift, config)
            if expected_label in ("toc", "cover"):
                continue
            expected_rules = self._get_rules_for_label(expected_label, config)

            for run in para.runs:
                run_txt = run.text or ""
                if not run_txt.strip():
                    continue
                checked_paragraphs += 1
                if "font_name" in expected_rules:
                    actual_font = run.font.name or ""
                    east_asia_font = ""
                    try:
                        from docx.oxml.ns import qn
                        rPr = run._element.rPr
                        if rPr is not None:
                            rFonts = rPr.find(qn('w:rFonts'))
                            if rFonts is not None:
                                east_asia_font = rFonts.get(qn('w:eastAsia'), '')
                    except Exception:
                        pass
                    expected = expected_rules["font_name"]
                    if actual_font != expected and east_asia_font != expected:
                        prefer_cjk = bool(RE_HAS_CHINESE.search(expected) or RE_HAS_CHINESE.search(run_txt))
                        reported_actual = (
                            (east_asia_font or actual_font)
                            if prefer_cjk
                            else (actual_font or east_asia_font)
                        )
                        issues.append({
                            "type": "font_mismatch",
                            "expected": expected,
                            "actual": reported_actual,
                            "text_preview": text[:30],
                            "label": expected_label,
                        })

                if "font_size" in expected_rules:
                    actual_size = run.font.size
                    if actual_size and actual_size.pt != expected_rules["font_size"]:
                        issues.append({
                            "type": "size_mismatch",
                            "expected": expected_rules["font_size"],
                            "actual": actual_size.pt,
                            "text_preview": text[:30],
                            "label": expected_label,
                        })

                if "bold" in expected_rules:
                    if run.font.bold != expected_rules["bold"]:
                        issues.append({
                            "type": "bold_mismatch",
                            "expected": expected_rules["bold"],
                            "actual": run.font.bold,
                            "text_preview": text[:30],
                            "label": expected_label,
                        })

            if expected_label == "正文" and "first_line_indent" in expected_rules:
                expected_chars = float(expected_rules["first_line_indent"] or 0)
                pf = para.paragraph_format
                actual_pt = pf.first_line_indent.pt if pf.first_line_indent is not None else 0.0
                if expected_chars > 0:
                    if actual_pt <= 0.1:
                        issues.append({
                            "type": "indent_missing",
                            "expected": f"首行缩进{expected_chars:g}字符",
                            "actual": "无缩进",
                            "text_preview": text[:30],
                            "label": expected_label,
                        })
                else:
                    if actual_pt > 0.5:
                        issues.append({
                            "type": "indent_missing",
                            "expected": "无首行缩进(0字符)",
                            "actual": f"{actual_pt:.1f}pt",
                            "text_preview": text[:30],
                            "label": expected_label,
                        })

        custom_header_text = str(config.get("header_text") or "").strip()
        is_multi_section = len(doc.sections) > 1
        for sec_idx, section in enumerate(doc.sections):
            if abs(section.top_margin.cm - config["margin_top"]) > 0.1:
                issues.append({
                    "type": "margin_mismatch",
                    "expected": f'{config["margin_top"]}cm',
                    "actual": f'{section.top_margin.cm:.1f}cm',
                    "detail": "上边距",
                })
            if abs(section.bottom_margin.cm - config["margin_bottom"]) > 0.1:
                issues.append({
                    "type": "margin_mismatch",
                    "expected": f'{config["margin_bottom"]}cm',
                    "actual": f'{section.bottom_margin.cm:.1f}cm',
                    "detail": "下边距",
                })
            if abs(section.left_margin.cm - config["margin_left"]) > 0.1:
                issues.append({
                    "type": "margin_mismatch",
                    "expected": f'{config["margin_left"]}cm',
                    "actual": f'{section.left_margin.cm:.1f}cm',
                    "detail": "左边距",
                })
            if abs(section.right_margin.cm - config["margin_right"]) > 0.1:
                issues.append({
                    "type": "margin_mismatch",
                    "expected": f'{config["margin_right"]}cm',
                    "actual": f'{section.right_margin.cm:.1f}cm',
                    "detail": "右边距",
                })
            if custom_header_text and not (is_multi_section and sec_idx == 0):
                actual_hdr = " ".join(
                    p.text.strip() for p in section.header.paragraphs if p.text.strip()
                ).strip()
                if actual_hdr != custom_header_text:
                    issues.append({
                        "type": "header_mismatch",
                        "expected": custom_header_text,
                        "actual": actual_hdr or "无页眉",
                        "detail": "页眉文案",
                    })

        font_issues = [i for i in issues if i["type"] == "font_mismatch"]
        size_issues = [i for i in issues if i["type"] == "size_mismatch"]
        indent_issues = [i for i in issues if i["type"] == "indent_missing"]
        margin_issues = [i for i in issues if i["type"] == "margin_mismatch"]

        return SkillResult(
            success=True,
            data={
                "total_paragraphs": total_paragraphs,
                "checked_runs": checked_paragraphs,
                "total_issues": len(issues),
                "font_issues": len(font_issues),
                "size_issues": len(size_issues),
                "indent_issues": len(indent_issues),
                "margin_issues": len(margin_issues),
                "issues": issues[:100],
                "compliance_rate": max(0, round((1 - len(issues) / max(checked_paragraphs, 1)) * 100, 1)),
                "active_template": active_template,
                "detected_template": detected_template,
                "applied_overrides": dict(config.get("_style_overrides") or {}),
            },
        )

    async def _diff_format(self, file_path: str, config: dict) -> SkillResult:
        check_result = await self._check_format(file_path, config)
        if not check_result.success:
            return check_result

        diff_items = []
        for issue in check_result.data.get("issues", []):
            diff_items.append({
                "location": issue.get("text_preview", issue.get("detail", "")),
                "property": issue.get("type", ""),
                "expected": issue.get("expected", ""),
                "actual": issue.get("actual", ""),
                "label": issue.get("label", ""),
            })

        return SkillResult(
            success=True,
            data={
                "diff_count": len(diff_items),
                "diffs": diff_items[:200],
                "auto_fixable": len([d for d in diff_items if d["property"] in ("font_mismatch", "size_mismatch", "bold_mismatch", "indent_missing", "margin_mismatch", "header_mismatch")]),
                "active_template": check_result.data.get("active_template"),
                "detected_template": check_result.data.get("detected_template"),
                "applied_overrides": dict(config.get("_style_overrides") or {}),
                "check_summary": {
                    "total_paragraphs": check_result.data["total_paragraphs"],
                    "total_issues": check_result.data["total_issues"],
                    "compliance_rate": check_result.data["compliance_rate"],
                },
            },
        )

    async def _format_document(self, file_path: str, config: dict) -> SkillResult:
        from docx import Document
        from docx.shared import Pt, Cm
        from docx.enum.text import WD_ALIGN_PARAGRAPH
        from docx.oxml.ns import qn
        from services.format.skills.bid_docx_export_skill import (
            find_toc_paragraph_span,
            has_toc_block,
            populate_docx_toc,
        )

        try:
            doc = Document(file_path)
        except Exception as e:
            return SkillResult(success=False, error=f"文件打开失败: {e}")

        stats = {"paragraphs": 0, "headings": 0, "body": 0, "tables": 0, "margins_fixed": 0}

        is_multi_section = len(doc.sections) > 1
        page_align_str = str(config.get("page_number_align", "居中") or "").strip()
        strip_metadata = bool(config.get("strip_metadata", False))
        custom_header_text = str(config.get("header_text") or "").strip()

        for sec_idx, section in enumerate(doc.sections):
            section.top_margin = Cm(config["margin_top"])
            section.bottom_margin = Cm(config["margin_bottom"])
            section.left_margin = Cm(config["margin_left"])
            section.right_margin = Cm(config["margin_right"])
            section.footer_distance = Cm(config["footer_distance"])
            if config.get("force_a4", False):
                section.page_width = Cm(21)
                section.page_height = Cm(29.7)
            stats["margins_fixed"] += 1

            # 暗标全量去痕：清空所有节的页眉（含首页/偶数页页眉）文本与底边框横线
            if strip_metadata:
                self._clear_header_footer(section.header, remove_borders=True)
                self._clear_header_footer(section.first_page_header, remove_borders=True)
                self._clear_header_footer(section.even_page_header, remove_borders=True)

            if custom_header_text and not (is_multi_section and sec_idx == 0):
                section.header_distance = Cm(float(config.get("header_distance", 1.5) or 1.5))
                section.header.is_linked_to_previous = False
                self._clear_header_footer(section.header, remove_borders=False)
                self._write_header_text(section.header, custom_header_text, config)

            # 无页码模式：彻底清空所有节的页脚文本与页码域
            if page_align_str == "无页码":
                self._clear_header_footer(section.footer, remove_borders=strip_metadata)
                self._clear_header_footer(section.first_page_footer, remove_borders=strip_metadata)
                self._clear_header_footer(section.even_page_footer, remove_borders=strip_metadata)
                continue

            # 多节正式标书：第 0 节封面不写页脚页码；其余节仅写入独立页脚（非 linked_to_previous）
            if is_multi_section and sec_idx == 0:
                continue

            if page_align_str in ("居中", "左对齐", "右对齐", "纯数字居中"):
                footer = section.footer
                if is_multi_section and footer.is_linked_to_previous:
                    continue
                if not footer.is_linked_to_previous:
                    self._clear_header_footer(footer, remove_borders=strip_metadata)
                p = footer.paragraphs[0] if footer.paragraphs else footer.add_paragraph()
                p.clear()
                if page_align_str == "纯数字居中":
                    p.alignment = WD_ALIGN_PARAGRAPH.CENTER
                    self._create_page_number(p, config, plain=True)
                else:
                    p.alignment = {
                        "居中": WD_ALIGN_PARAGRAPH.CENTER,
                        "左对齐": WD_ALIGN_PARAGRAPH.LEFT,
                        "右对齐": WD_ALIGN_PARAGRAPH.RIGHT,
                    }[page_align_str]
                    if is_multi_section:
                        pg_num_el = section._sectPr.find(qn("w:pgNumType"))
                        pg_fmt = pg_num_el.get(qn("w:fmt")) if pg_num_el is not None else "decimal"
                        if pg_fmt == "upperRoman":
                            self._create_page_number(p, config)
                        else:
                            self._create_page_number_with_total(p, config)
                    else:
                        self._create_page_number(p, config)

        if strip_metadata:
            self._strip_document_metadata(doc)
        else:
            tpl_tag = str(config.get("_template_name") or "").strip()
            if tpl_tag and tpl_tag != "none":
                try:
                    doc.core_properties.category = f"bidmaster-template:{tpl_tag}"
                except Exception:
                    pass

        # 显式指定的 heading_level_shift 优先；未指定时自动检测
        if "heading_level_shift" in config:
            heading_shift = int(config.get("heading_level_shift", 0) or 0)
        else:
            heading_shift = self._detect_export_heading_shift(doc)

        has_chinese_headings = self._doc_has_chinese_headings(doc)
        config = {**config, "_has_chinese_headings": has_chinese_headings}
        self._neutralize_heading_styles(doc)

        toc_span = find_toc_paragraph_span(doc)
        toc_indices = set(range(toc_span[0], toc_span[1] + 1)) if toc_span is not None else set()

        for idx, para in enumerate(doc.paragraphs):
            if idx in toc_indices or self._is_toc_field_para(para):
                continue
            text = para.text.strip()
            if not text:
                continue
            stats["paragraphs"] += 1

            label = self._detect_para_label(para, text, heading_shift, config)
            if label in ("toc", "cover"):
                continue
            rules = self._get_rules_for_label(label, config)

            self._apply_format_to_para(para, rules, config, label, doc=doc)

            if label not in ("正文", "caption", "list", "fig_caption", "tbl_caption"):
                stats["headings"] += 1
            else:
                stats["body"] += 1

        if config.get("enable_table_formatting", True):
            for table in doc.tables:
                stats["tables"] += 1
                self._format_table(table, config)

        # 全文各级标题与表格列宽定型后，刷新多级目录的字体、版心制表位点线、书签与逻辑页码
        if has_toc_block(doc):
            stats["toc_entries"] = populate_docx_toc(doc, config=config, max_level=3)

        output_path = str(config.get("_output_path") or (str(Path(file_path).with_suffix("")) + "_formatted.docx"))
        doc.save(output_path)

        return SkillResult(
            success=True,
            data={
                "output_path": output_path,
                "stats": stats,
                "active_template": str(config.get("_template_name") or DEFAULT_TEMPLATE_NAME),
                "applied_overrides": dict(config.get("_style_overrides") or {}),
            },
        )

    async def _beautify_xml(self, file_path: str, config: dict) -> SkillResult:
        tmp = tempfile.mkdtemp(prefix='bidfmt_')
        try:
            with zipfile.ZipFile(file_path, 'r') as zf:
                zf.extractall(tmp)

            doc_path = os.path.join(tmp, 'word', 'document.xml')
            num_path = os.path.join(tmp, 'word', 'numbering.xml')
            sty_path = os.path.join(tmp, 'word', 'styles.xml')

            sty_xml = ""
            if os.path.exists(sty_path):
                with open(sty_path, 'r', encoding='utf-8') as f:
                    sty_xml = f.read()

            report: dict[str, Any] = {}

            if os.path.exists(doc_path):
                with open(doc_path, 'r', encoding='utf-8') as f:
                    doc_xml = f.read()

                h4_sid, h5_sid, indent_sid = self._resolve_beautify_style_ids(sty_xml)
                doc_xml, h4_cnt, h5_cnt = self._step_apply_heading_styles(
                    doc_xml, h4_style_id=h4_sid, h5_style_id=h5_sid
                )
                doc_xml, dup_stripped = self._step_strip_duplicate_prefixes(
                    doc_xml, h4_style_id=h4_sid, h5_style_id=h5_sid
                )
                doc_xml, body_cnt = self._step_apply_body_indent(doc_xml, indent_style_id=indent_sid)

                with open(doc_path, 'w', encoding='utf-8') as f:
                    f.write(doc_xml)

                report["h4_applied"] = h4_cnt
                report["h5_applied"] = h5_cnt
                report["dup_stripped"] = dup_stripped
                report["body_indent"] = body_cnt

            if os.path.exists(num_path):
                with open(num_path, 'r', encoding='utf-8') as f:
                    num_xml = f.read()
                indent_h4 = config.get("indent_h4", DEFAULT_INDENT_H4)
                indent_h5 = config.get("indent_h5", DEFAULT_INDENT_H5)
                num_xml, num_changes = self._optimize_numbering(num_xml, indent_h4, indent_h5)
                with open(num_path, 'w', encoding='utf-8') as f:
                    f.write(num_xml)
                report["num_optimizations"] = len(num_changes)

            if sty_xml:
                sty_xml, sty_changes = self._optimize_styles(sty_xml)
                with open(sty_path, 'w', encoding='utf-8') as f:
                    f.write(sty_xml)
                report["style_optimizations"] = len(sty_changes)

            output_path = str(config.get("_output_path") or (str(Path(file_path).with_suffix("")) + "_beautified.docx"))
            with zipfile.ZipFile(output_path, 'w', zipfile.ZIP_DEFLATED) as zf:
                for root, dirs, files in os.walk(tmp):
                    for fname in files:
                        fpath = os.path.join(root, fname)
                        arcname = os.path.relpath(fpath, tmp)
                        zf.write(fpath, arcname)

            applied_overrides = dict(config.get("_style_overrides") or {})
            if applied_overrides:
                self._apply_style_overrides_to_docx(output_path, config, applied_overrides)

            return SkillResult(
                success=True,
                data={
                    "output_path": output_path,
                    "report": report,
                    "applied_overrides": applied_overrides,
                },
            )
        except Exception as e:
            return SkillResult(success=False, error=f"XML美化失败: {e}")
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    @staticmethod
    def _detect_export_heading_shift(doc) -> int:
        """检测文档是否为本系统导出产物（BidDocxExportSkill 用 Title 样式标记
        大标题、正文编号标题整体降一级）。是则检查/排版用 shift=1，
        普通上传文档（无 Title 样式）用 shift=0。"""
        try:
            for para in doc.paragraphs:
                style_name = para.style.name if para.style is not None else ""
                if style_name == "Title":
                    return 1
        except Exception:
            pass
        return 0

    @staticmethod
    def _is_toc_field_para(para) -> bool:
        """检测段落是否包含 Word TOC 自动目录域"""
        try:
            from docx.oxml.ns import qn

            for instr in para._p.findall(".//" + qn("w:instrText")):
                if instr.text and "TOC" in instr.text.upper():
                    return True
        except Exception:
            pass
        return False

    @classmethod
    def _doc_has_chinese_headings(cls, doc) -> bool:
        """判断文档正文中是否采用了中文序号（一、/（一））标题体系。
        用于区分：
        - 中文体系：一、(h1) → （一）(h2) → 1.(h3) → 1.1(h4)
        - 纯数字体系：1.(h1) → 1.1(h2) → 1.1.1(h3)，避免 1. 比 1.1 级别更低的倒置问题。
        """
        try:
            for para in doc.paragraphs:
                t = (para.text or "").strip()
                if not t or not cls._looks_like_heading(t):
                    continue
                if RE_HEADING_H1.match(t) or RE_HEADING_H2.match(t):
                    return True
        except Exception:
            pass
        return False

    @staticmethod
    def _neutralize_heading_styles(doc) -> None:
        """清除内置 Title / Heading 样式自带的主题蓝色、斜体与边框"""
        try:
            from docx.oxml.ns import qn

            for sname in ["Title", "Subtitle"] + [f"Heading {i}" for i in range(1, 9)]:
                if sname not in doc.styles:
                    continue
                style_el = doc.styles[sname].element
                pPr = style_el.find(qn("w:pPr"))
                if pPr is not None:
                    pBdr = pPr.find(qn("w:pBdr"))
                    if pBdr is not None:
                        pPr.remove(pBdr)
                rPr = style_el.find(qn("w:rPr"))
                if rPr is not None:
                    for tag in ("w:color", "w:spacing", "w:i", "w:iCs"):
                        el = rPr.find(qn(tag))
                        if el is not None:
                            rPr.remove(el)
        except Exception:
            pass

    def _detect_para_label(self, para, text: str, heading_shift: int = 0, config: dict | None = None) -> str:
        """判定段落级别：Word 段落样式（Title/Subtitle/Heading N）优先，编号正则兜底。"""
        style_name = ""
        try:
            style_name = para.style.name if para.style is not None else ""
        except Exception:
            style_name = ""

        if style_name == "BidCover":
            return "cover"
        if style_name in ("Title", "标题"):
            return "title"
        if style_name in ("Subtitle", "副标题"):
            return "subtitle"
        if style_name.upper().startswith("TOC") or re.sub(r"\s+", "", text) == "目录":
            return "toc_heading" if re.sub(r"\s+", "", text) == "目录" else "toc"
        m_style = re.match(r"^Heading (\d+)$", style_name or "") or re.match(
            r"^标题\s*(\d+)$", style_name or ""
        )
        if m_style:
            return f"h{min(int(m_style.group(1)), 8)}"

        if RE_FIGURE_PLACEHOLDER.match(text):
            return "caption"
        if RE_BULLET_LINE.match(text):
            return "list"
        if len(text) <= 60:
            if RE_FIG_CAPTION.match(text):
                return "fig_caption"
            if RE_TBL_CAPTION.match(text):
                return "tbl_caption"

        label = self._detect_heading_label(text, config)
        if heading_shift > 0 and label.startswith("h"):
            level = min(int(label[1:]) + heading_shift, 8)
            label = f"h{level}"
        return label

    @staticmethod
    def _looks_like_heading(text: str) -> bool:
        """编号开头的行只有同时"像标题"才按标题处理：含句末标点或过长的行是正文。"""
        if len(text) > 60:
            return False
        if '。' in text or '！' in text or '？' in text:
            return False
        if '：' in text or '；' in text:
            return False
        return True

    @staticmethod
    def _looks_like_attachment_heading(text: str) -> bool:
        """识别 附件1..N / 格式1..N / 附表1..N 短标题（允许含冒号，排除长句与句末标点）。"""
        s = (text or "").strip()
        if not s or len(s) > 60:
            return False
        if '。' in s or '！' in s or '？' in s or '；' in s:
            return False
        return bool(RE_ATTACHMENT.match(s))

    def _detect_heading_label(self, text: str, config: dict | None = None) -> str:
        cfg = config or DEFAULT_FORMAT_CONFIG
        heading_format = cfg.get('heading_number_format', 'decimal')
        if cfg.get('enable_attachment_formatting', True) and self._looks_like_attachment_heading(text):
            return "attachment"
        if heading_format == 'none':
            return "正文"

        if not self._looks_like_heading(text):
            return "正文"

        has_cn = bool(cfg.get("_has_chinese_headings", False))

        if heading_format in ('decimal', 'chinese'):
            if RE_HEADING_H1.match(text):
                return "h1"
            if RE_HEADING_H2.match(text):
                return "h2"
            for i, regex in enumerate(RE_DECIMAL_HEADING_LIST):
                if regex.match(text):
                    base_level = 8 - i  # 1.1 -> 2, 1.1.1 -> 3 ...
                    # 若同篇采用了中文标题体系(一、/（一）/1.)，1.1 应位于 1.(h3) 之下即 h4+
                    level = min(base_level + (2 if has_cn else 0), 8)
                    return f"h{level}"
            if RE_HEADING_H3.match(text):
                # 纯数字体系下 "1. xxx" 是一级数字标题(h1)，中文体系下是三级(h3)
                return "h3" if has_cn else "h1"
            if RE_HEADING_H4.match(text):
                return "h4" if has_cn else "h2"
        elif heading_format == 'decimal_paren':
            if re.match(r'^\d+\s*[）\)]', text):
                return "h1"
            if re.match(r'^\d+\s*[\.．]\s*\d+\s*[）\)]', text):
                return "h2"
            if re.match(r'^\d+\s*[\.．]\s*\d+\s*[\.．]\s*\d+\s*[）\)]', text):
                return "h3"
        elif heading_format == 'chinese_paren':
            if re.match(r'^[（\(]' + CHINESE_NUM_PATTERN + r'\s*[）\)]', text):
                return "h1"
        elif heading_format == 'mixed':
            if RE_HEADING_H1.match(text):
                return "h1"
            for i, regex in enumerate(RE_DECIMAL_HEADING_LIST):
                if regex.match(text):
                    level = 8 - i
                    return f"h{level}"
        elif heading_format == 'letter':
            if re.match(r'^[A-Z]\s*[\.．、]', text):
                return "h1"
            if re.match(r'^[a-z]\s*[\.．、]', text):
                return "h2"
            if re.match(r'^[A-Z]\s*[\.．]\s*\d+', text):
                return "h2"
            if re.match(r'^[A-Z]\s*[\.．]\s*\d+\s*[\.．]\s*\d+', text):
                return "h3"

        if RE_HEADING_H1.match(text):
            return "h1"
        if RE_HEADING_H2.match(text):
            return "h2"
        if RE_HEADING_H3.match(text):
            return "h3"
        if RE_HEADING_H4.match(text):
            return "h4"
        if cfg.get('enable_attachment_formatting', True) and RE_ATTACHMENT.match(text):
            return "attachment"
        return "正文"

    def _get_rules_for_label(self, label: str, config: dict) -> dict:
        if label == "title":
            return {
                "font_name": config.get("title_font", "宋体"),
                "font_size": config.get("title_size", 22),
                "bold": True,
                "alignment": "center",
                "first_line_indent": 0,
                "space_before": 0,
                "space_after": 16,
                "line_spacing": config.get("title_line_spacing", 33),
                "line_spacing_exact": True,
            }
        if label == "subtitle":
            return {
                "font_name": config.get("subtitle_font", "楷体"),
                "font_size": config.get("subtitle_size", 16),
                "bold": False,
                "alignment": "center",
                "first_line_indent": 0,
                "space_before": 0,
                "space_after": 12,
                "line_spacing": config.get("subtitle_line_spacing", 28),
                "line_spacing_exact": True,
            }
        if label == "toc_heading":
            return {
                "font_name": config.get("h1_font", "黑体"),
                "font_size": config.get("h1_size", 16),
                "bold": True,
                "alignment": "center",
                "first_line_indent": 0,
                "space_before": 12,
                "space_after": 12,
            }
        if label.startswith("h"):
            level = label[1:]
            spacing_mode = str(config.get("line_spacing_mode", "固定值(磅)"))
            if spacing_mode == "多倍行距":
                heading_line_spacing = float(config.get("line_spacing", 1.5))
            else:
                heading_line_spacing = max(
                    float(config.get("line_spacing", 24)),
                    round(float(config.get(f"h{level}_size", 12)) * 1.5, 1),
                )
            return {
                "font_name": config.get(f"h{level}_font", config.get("body_font", "宋体")),
                "font_size": config.get(f"h{level}_size", 12),
                "bold": config.get(f"h{level}_bold", True),
                "space_before": config.get(f"h{level}_space_before", 0),
                "space_after": config.get(f"h{level}_space_after", 0),
                "line_spacing": heading_line_spacing,
                "alignment": "left",
                "first_line_indent": 0,
            }
        if label == "attachment":
            return {
                "font_name": config.get("attachment_font", "黑体"),
                "font_size": config.get("attachment_size", 15),
                "bold": True,
                "alignment": "left",
                "first_line_indent": 0,
            }
        if label == "caption":
            return {
                "alignment": "center",
                "first_line_indent": 0,
            }
        if label == "fig_caption":
            return {
                "font_name": config.get("figure_caption_font", "黑体"),
                "font_size": config.get("figure_caption_size", 10.5),
                "alignment": "center",
                "first_line_indent": 0,
            }
        if label == "tbl_caption":
            return {
                "font_name": config.get("table_caption_font", "黑体"),
                "font_size": config.get("table_caption_size", 10.5),
                "alignment": "center",
                "first_line_indent": 0,
            }
        if label == "list":
            return {
                "font_name": config.get("body_font", "仿宋"),
                "font_size": config.get("body_size", 12),
                "alignment": "justify",
                "first_line_indent": 0,
                "line_spacing": config.get("line_spacing", 25),
            }
        return {
            "font_name": config.get("body_font", "仿宋"),
            "font_size": config.get("body_size", 12),
            "alignment": "justify",
            "first_line_indent": float(config.get("first_line_indent_chars", 2)),
            "line_spacing": config.get("line_spacing", 25),
        }

    @staticmethod
    def _normalize_cn_punctuation(text: str) -> str:
        """中文语境标点规范化：把邻近汉字的半角标点统一转为全角中文标点"""
        text = re.sub(r"(?<=[\u4e00-\u9fff]),\s*", "，", text)
        text = re.sub(r"(?<=[\u4e00-\u9fff]);\s*", "；", text)
        text = re.sub(r"(?<=[\u4e00-\u9fff]):\s*", "：", text)
        text = re.sub(r"(?<=[\u4e00-\u9fff])\?\s*", "？", text)
        text = re.sub(r"(?<=[\u4e00-\u9fff])!\s*", "！", text)
        text = re.sub(r"\((?=[^()]*[\u4e00-\u9fff])", "（", text)
        text = re.sub(r"(?<=[\u4e00-\u9fff])\)", "）", text)
        return text

    def _apply_format_to_para(self, para, rules: dict, config: dict, label: str = "正文", doc=None):
        from docx.enum.text import WD_ALIGN_PARAGRAPH, WD_LINE_SPACING
        from docx.oxml import OxmlElement
        from docx.oxml.ns import qn
        from docx.shared import Cm, Pt, RGBColor

        # 含嵌入图片的段落不重写文本样式，仅保持居中与同页不断开
        if para._p.findall(".//" + qn("w:drawing")):
            para.alignment = WD_ALIGN_PARAGRAPH.CENTER
            para.paragraph_format.first_line_indent = None
            para.paragraph_format.keep_with_next = True
            return

        if not para.runs:
            return

        # 标点规范化与冒号前加粗（仅针对正文/项目符号段）
        if label in ("正文", "list"):
            if config.get("normalize_punctuation", False):
                for run in para.runs:
                    if run.text:
                        run.text = self._normalize_cn_punctuation(run.text)
            if config.get("bold_before_colon", False) and not para._p.findall(".//" + qn("w:fldChar")):
                full_txt = para.text
                m_colon = re.match(r"^([^：:\n]{1,20}[：:])(.+)$", full_txt)
                if m_colon:
                    para.clear()
                    r_head = para.add_run(m_colon.group(1))
                    r_head.font.bold = True
                    r_tail = para.add_run(m_colon.group(2))
                    r_tail.font.bold = False

        # 将识别到的编号子标题同步赋予 Word 内置 Heading 样式（导航窗格/目录/PDF 书签全部可见）
        if doc is not None and label.startswith("h"):
            lvl = min(int(label[1:]), 8)
            style_candidate = f"Heading {lvl}"
            if style_candidate in doc.styles:
                try:
                    para.style = doc.styles[style_candidate]
                except Exception:
                    pass

        en_font = config.get("english_font", "Times New Roman") if config.get("use_custom_english_font", False) else rules.get("font_name", "宋体")

        for run in para.runs:
            if run.text:
                run.text = (
                    run.text.replace('\u2010', '-')
                    .replace('\u2011', '-')
                    .replace('\u2012', '-')
                    .replace('\u2212', '-')
                )
            if "font_name" in rules:
                run.font.name = en_font or rules["font_name"]
                rPr = run._element.get_or_add_rPr()
                rFonts = rPr.find(qn('w:rFonts'))
                if rFonts is None:
                    rFonts = OxmlElement('w:rFonts')
                    rPr.insert(0, rFonts)
                for theme_attr in ('w:eastAsiaTheme', 'w:asciiTheme', 'w:hAnsiTheme', 'w:cstheme', 'w:csTheme'):
                    rFonts.attrib.pop(qn(theme_attr), None)
                rFonts.set(qn('w:eastAsia'), rules["font_name"])
                rFonts.set(qn('w:ascii'), en_font or rules["font_name"])
                rFonts.set(qn('w:hAnsi'), en_font or rules["font_name"])
            if "font_size" in rules:
                run.font.size = Pt(rules["font_size"])
            if "bold" in rules:
                run.font.bold = rules["bold"]
            if label != "caption":
                run.font.color.rgb = RGBColor(0, 0, 0)

        if "alignment" in rules:
            align_map = {
                "center": WD_ALIGN_PARAGRAPH.CENTER,
                "left": WD_ALIGN_PARAGRAPH.LEFT,
                "justify": WD_ALIGN_PARAGRAPH.JUSTIFY,
                "right": WD_ALIGN_PARAGRAPH.RIGHT,
            }
            para.alignment = align_map.get(rules["alignment"], WD_ALIGN_PARAGRAPH.LEFT)

        if "first_line_indent" in rules:
            indent_chars = float(rules["first_line_indent"] or 0)
            if indent_chars <= 0:
                para.paragraph_format.first_line_indent = Pt(0) if label == "正文" else None
                pPr = para._p.get_or_add_pPr()
                ind = pPr.find(qn('w:ind'))
                if ind is None and label == "正文":
                    ind = OxmlElement('w:ind')
                    pPr.append(ind)
                if ind is not None:
                    ind.set(qn("w:firstLineChars"), "0")
                    if label == "正文":
                        ind.set(qn("w:firstLine"), "0")
                    else:
                        ind.attrib.pop(qn('w:firstLine'), None)
                    for attr in (qn('w:hanging'), qn('w:hangingChars')):
                        ind.attrib.pop(attr, None)
            elif "font_size" in rules:
                para.paragraph_format.first_line_indent = Pt(rules["font_size"] * indent_chars)
                pPr = para._p.get_or_add_pPr()
                ind = pPr.find(qn('w:ind'))
                if ind is not None:
                    ind.set(qn("w:firstLineChars"), str(int(round(indent_chars * 100))))

        if label == "正文":
            left_cm = float(config.get("left_indent_cm", 0) or 0)
            right_cm = float(config.get("right_indent_cm", 0) or 0)
            if left_cm > 0:
                para.paragraph_format.left_indent = Cm(left_cm)
            if right_cm > 0:
                para.paragraph_format.right_indent = Cm(right_cm)

        if "space_before" in rules:
            para.paragraph_format.space_before = Pt(rules["space_before"])
        if "space_after" in rules:
            para.paragraph_format.space_after = Pt(rules["space_after"])
        if "line_spacing" in rules:
            spacing_val = float(rules["line_spacing"])
            spacing_mode = "固定值(磅)" if rules.get("line_spacing_exact") else str(config.get("line_spacing_mode", "固定值(磅)"))
            if spacing_mode == "最小值":
                para.paragraph_format.line_spacing_rule = WD_LINE_SPACING.AT_LEAST
                para.paragraph_format.line_spacing = Pt(spacing_val)
            elif spacing_mode == "多倍行距":
                para.paragraph_format.line_spacing_rule = WD_LINE_SPACING.MULTIPLE
                para.paragraph_format.line_spacing = spacing_val if spacing_val <= 5.0 else round(spacing_val / 18.0, 2)
            else:
                para.paragraph_format.line_spacing_rule = WD_LINE_SPACING.EXACTLY
                para.paragraph_format.line_spacing = Pt(spacing_val)

        # 标题、表题注与插图占位强制"与下段同页 + 段中不分页"，杜绝页底孤行标题
        if label.startswith("h") or label in ("toc_heading", "attachment", "tbl_caption", "caption"):
            para.paragraph_format.keep_with_next = True
            para.paragraph_format.keep_together = True
        elif label in ("title", "subtitle", "fig_caption"):
            para.paragraph_format.keep_together = True

        if config.get("set_outline", False) and (label.startswith("h") or label == "attachment"):
            level = 2 if label == "attachment" else int(label[1:])
            pPr = para._p.get_or_add_pPr()
            outlineLvl = pPr.find(qn('w:outlineLvl'))
            if outlineLvl is None:
                outlineLvl = OxmlElement('w:outlineLvl')
                pPr.append(outlineLvl)
            outlineLvl.set(qn('w:val'), str(level - 1))

    @staticmethod
    def _clear_header_footer(hf, *, remove_borders: bool = False) -> None:
        """清空页眉/页脚全部段落文本、域、子元素、内嵌表格及可选底边框横线。"""
        if hf is None or hf.is_linked_to_previous:
            return
        from docx.oxml.ns import qn

        for tbl in list(hf.tables):
            parent = tbl._element.getparent()
            if parent is not None:
                parent.remove(tbl._element)

        for idx, para in enumerate(list(hf.paragraphs)):
            if idx > 0:
                parent = para._element.getparent()
                if parent is not None:
                    parent.remove(para._element)
                continue
            for child in list(para._p):
                if child.tag != qn("w:pPr"):
                    para._p.remove(child)
            if remove_borders:
                pPr = para._p.find(qn("w:pPr"))
                if pPr is not None:
                    pBdr = pPr.find(qn("w:pBdr"))
                    if pBdr is not None:
                        pPr.remove(pBdr)

    @staticmethod
    def _write_header_text(header, text: str, config: dict) -> None:
        """向节页眉写入自定义文案与标准底边框横线。"""
        from docx.enum.text import WD_ALIGN_PARAGRAPH
        from docx.oxml import OxmlElement
        from docx.oxml.ns import qn
        from docx.shared import Pt, RGBColor

        font_name = config.get("page_number_font", "宋体")
        en_font = (
            config.get("english_font", "Times New Roman")
            if config.get("use_custom_english_font", True)
            else font_name
        )
        p = header.paragraphs[0] if header.paragraphs else header.add_paragraph()
        p.clear()
        p.alignment = WD_ALIGN_PARAGRAPH.CENTER

        pPr = p._p.get_or_add_pPr()
        pBdr = pPr.find(qn("w:pBdr"))
        if pBdr is None:
            pBdr = OxmlElement("w:pBdr")
            pPr.append(pBdr)
        bottom = pBdr.find(qn("w:bottom"))
        if bottom is None:
            bottom = OxmlElement("w:bottom")
            pBdr.append(bottom)
        bottom.set(qn("w:val"), "single")
        bottom.set(qn("w:sz"), "4")
        bottom.set(qn("w:space"), "1")
        bottom.set(qn("w:color"), "888888")

        run = p.add_run(text)
        run.font.size = Pt(9.0)
        run.font.color.rgb = RGBColor(0, 0, 0)
        run.font.name = en_font or font_name
        rPr = run._element.get_or_add_rPr()
        rFonts = rPr.find(qn("w:rFonts"))
        if rFonts is None:
            rFonts = OxmlElement("w:rFonts")
            rPr.insert(0, rFonts)
        for theme_attr in ("w:eastAsiaTheme", "w:asciiTheme", "w:hAnsiTheme", "w:cstheme", "w:csTheme"):
            rFonts.attrib.pop(qn(theme_attr), None)
        rFonts.set(qn("w:eastAsia"), font_name)
        rFonts.set(qn("w:ascii"), en_font or font_name)
        rFonts.set(qn("w:hAnsi"), en_font or font_name)

    def _apply_style_overrides_to_docx(
        self,
        docx_path: str,
        config: dict[str, Any],
        overrides: dict[str, Any],
    ) -> None:
        """在 XML 美化后将显式指定的局部微调覆盖参数精确应用到产物文档。"""
        from docx import Document
        from docx.enum.text import WD_LINE_SPACING
        from docx.oxml import OxmlElement
        from docx.oxml.ns import qn
        from docx.shared import Cm, Pt

        doc = Document(docx_path)
        is_multi_section = len(doc.sections) > 1
        custom_header_text = str(overrides.get("header_text") or "").strip()

        for sec_idx, section in enumerate(doc.sections):
            if "margin_top_cm" in overrides:
                section.top_margin = Cm(float(overrides["margin_top_cm"]))
            if "margin_bottom_cm" in overrides:
                section.bottom_margin = Cm(float(overrides["margin_bottom_cm"]))
            if "margin_left_cm" in overrides:
                section.left_margin = Cm(float(overrides["margin_left_cm"]))
            if "margin_right_cm" in overrides:
                section.right_margin = Cm(float(overrides["margin_right_cm"]))
            if custom_header_text and not (is_multi_section and sec_idx == 0):
                section.header_distance = Cm(float(config.get("header_distance", 1.5) or 1.5))
                section.header.is_linked_to_previous = False
                self._clear_header_footer(section.header, remove_borders=False)
                self._write_header_text(section.header, custom_header_text, config)

        has_para_overrides = any(
            k in overrides
            for k in ("body_font", "heading_font", "body_size_pt", "line_spacing", "line_spacing_mode", "first_line_indent_chars")
        )
        if has_para_overrides:
            heading_shift = self._detect_export_heading_shift(doc)
            has_chinese_headings = self._doc_has_chinese_headings(doc)
            cfg_for_detect = {**config, "_has_chinese_headings": has_chinese_headings}
            en_font = config.get("english_font", "Times New Roman") if config.get("use_custom_english_font", True) else None

            def _set_run_font(run, cn_font: str) -> None:
                ascii_font = en_font or cn_font
                run.font.name = ascii_font
                rPr = run._element.get_or_add_rPr()
                rFonts = rPr.find(qn("w:rFonts"))
                if rFonts is None:
                    rFonts = OxmlElement("w:rFonts")
                    rPr.insert(0, rFonts)
                for theme_attr in ("w:eastAsiaTheme", "w:asciiTheme", "w:hAnsiTheme", "w:cstheme", "w:csTheme"):
                    rFonts.attrib.pop(qn(theme_attr), None)
                rFonts.set(qn("w:eastAsia"), cn_font)
                rFonts.set(qn("w:ascii"), ascii_font)
                rFonts.set(qn("w:hAnsi"), ascii_font)

            for para in doc.paragraphs:
                text = (para.text or "").strip()
                if not text or self._is_toc_field_para(para) or para._p.findall(".//" + qn("w:drawing")):
                    continue
                label = self._detect_para_label(para, text, heading_shift, cfg_for_detect)
                if label in ("toc", "cover"):
                    continue
                if label.startswith("h") and "heading_font" in overrides:
                    for run in para.runs:
                        _set_run_font(run, str(overrides["heading_font"]))
                if label in ("正文", "list"):
                    if "body_font" in overrides:
                        for run in para.runs:
                            _set_run_font(run, str(overrides["body_font"]))
                    if "body_size_pt" in overrides:
                        sz = Pt(float(overrides["body_size_pt"]))
                        for run in para.runs:
                            run.font.size = sz
                    if "line_spacing" in overrides:
                        spacing_val = float(config["line_spacing"])
                        spacing_mode = str(config.get("line_spacing_mode", "固定值(磅)"))
                        if spacing_mode == "最小值":
                            para.paragraph_format.line_spacing_rule = WD_LINE_SPACING.AT_LEAST
                            para.paragraph_format.line_spacing = Pt(spacing_val)
                        elif spacing_mode == "多倍行距":
                            para.paragraph_format.line_spacing_rule = WD_LINE_SPACING.MULTIPLE
                            para.paragraph_format.line_spacing = spacing_val
                        else:
                            para.paragraph_format.line_spacing_rule = WD_LINE_SPACING.EXACTLY
                            para.paragraph_format.line_spacing = Pt(spacing_val)
                    if label == "正文" and "first_line_indent_chars" in overrides:
                        indent_chars = float(overrides["first_line_indent_chars"])
                        body_pt = float(overrides.get("body_size_pt", config.get("body_size", 12)))
                        if indent_chars <= 0:
                            para.paragraph_format.first_line_indent = Pt(0)
                            pPr = para._p.get_or_add_pPr()
                            ind = pPr.find(qn("w:ind"))
                            if ind is None:
                                ind = OxmlElement("w:ind")
                                pPr.append(ind)
                            ind.set(qn("w:firstLineChars"), "0")
                            ind.set(qn("w:firstLine"), "0")
                        else:
                            para.paragraph_format.first_line_indent = Pt(body_pt * indent_chars)
                            pPr = para._p.get_or_add_pPr()
                            ind = pPr.find(qn("w:ind"))
                            if ind is not None:
                                ind.set(qn("w:firstLineChars"), str(int(round(indent_chars * 100))))

        doc.save(docx_path)

    @staticmethod
    def _strip_document_metadata(doc) -> None:
        """暗标全量去痕：清空 Word 核心作者元数据、扩展属性公司/管理者字段及 Header 样式底边框。"""
        from docx.oxml.ns import qn

        cp = doc.core_properties
        for attr in ("author", "last_modified_by", "comments", "subject", "keywords", "category", "title"):
            try:
                setattr(cp, attr, "")
            except Exception:
                pass

        for style_name in ("Header", "页眉"):
            try:
                if style_name in doc.styles:
                    pPr = doc.styles[style_name].element.find(qn("w:pPr"))
                    if pPr is not None:
                        pBdr = pPr.find(qn("w:pBdr"))
                        if pBdr is not None:
                            pPr.remove(pBdr)
            except Exception:
                pass

        try:
            from lxml import etree

            for part in doc.part.package.parts:
                if str(getattr(part, "partname", "")) == "/docProps/app.xml":
                    root = etree.fromstring(part.blob)
                    modified = False
                    for elem in root:
                        if etree.QName(elem).localname in ("Company", "Manager") and (elem.text or "").strip():
                            elem.text = ""
                            modified = True
                    if modified:
                        part._blob = etree.tostring(root, xml_declaration=True, encoding="UTF-8", standalone=True)
                    break
        except Exception as e:
            logger.debug(f"清理 Word 扩展属性(app.xml)失败(忽略): {e}")

    def _create_page_number(self, paragraph, config: dict, *, plain: bool = False):
        from docx.oxml import OxmlElement
        from docx.oxml.ns import qn
        from docx.shared import Pt, RGBColor

        font_name = config.get('page_number_font', '宋体')
        en_font = config.get('english_font', 'Times New Roman') if config.get('use_custom_english_font', True) else font_name
        font_size = config.get('page_number_size', 10.5)

        def _fmt_pn_run(r):
            r.font.size = Pt(font_size)
            r.font.color.rgb = RGBColor(0, 0, 0)
            r.font.name = en_font
            rPr = r._element.get_or_add_rPr()
            rFonts = rPr.get_or_add_rFonts()
            rFonts.set(qn('w:eastAsia'), font_name)
            rFonts.set(qn('w:ascii'), en_font)
            rFonts.set(qn('w:hAnsi'), en_font)

        if not plain:
            run_prefix = paragraph.add_run('— ')
            _fmt_pn_run(run_prefix)

        run_field = paragraph.add_run()
        _fmt_pn_run(run_field)

        fldChar1 = OxmlElement('w:fldChar')
        fldChar1.set(qn('w:fldCharType'), 'begin')
        instrText = OxmlElement('w:instrText')
        instrText.set(qn('xml:space'), 'preserve')
        instrText.text = ' PAGE '
        fldCharSep = OxmlElement('w:fldChar')
        fldCharSep.set(qn('w:fldCharType'), 'separate')
        fldChar2 = OxmlElement('w:fldChar')
        fldChar2.set(qn('w:fldCharType'), 'end')
        run_field._r.extend([fldChar1, instrText, fldCharSep, fldChar2])

        if not plain:
            run_suffix = paragraph.add_run(' —')
            _fmt_pn_run(run_suffix)

    def _create_page_number_with_total(self, paragraph, config: dict):
        """多节正式标书正文节页脚：第 PAGE 页 共 NUMPAGES 页（或按模板字体字号校准）。"""
        from docx.oxml import OxmlElement
        from docx.oxml.ns import qn
        from docx.shared import Pt, RGBColor

        font_name = config.get('page_number_font', '宋体')
        en_font = config.get('english_font', 'Times New Roman') if config.get('use_custom_english_font', True) else font_name
        font_size = config.get('page_number_size', 10.5)

        def _fmt_pn_run(r):
            r.font.size = Pt(font_size)
            r.font.color.rgb = RGBColor(0, 0, 0)
            r.font.name = en_font
            rPr = r._element.get_or_add_rPr()
            rFonts = rPr.get_or_add_rFonts()
            rFonts.set(qn('w:eastAsia'), font_name)
            rFonts.set(qn('w:ascii'), en_font)
            rFonts.set(qn('w:hAnsi'), en_font)

        def _add_fld(instr_name: str):
            rf = paragraph.add_run()
            _fmt_pn_run(rf)
            fc1 = OxmlElement('w:fldChar')
            fc1.set(qn('w:fldCharType'), 'begin')
            it = OxmlElement('w:instrText')
            it.set(qn('xml:space'), 'preserve')
            it.text = f' {instr_name} '
            fc2 = OxmlElement('w:fldChar')
            fc2.set(qn('w:fldCharType'), 'end')
            rf._r.extend([fc1, it, fc2])

        _fmt_pn_run(paragraph.add_run('第 '))
        _add_fld('PAGE')
        _fmt_pn_run(paragraph.add_run(' 页 共 '))
        _add_fld('NUMPAGES')
        _fmt_pn_run(paragraph.add_run(' 页'))

    def _format_table(self, table, config: dict):
        from docx.shared import Pt, Cm
        from docx.enum.text import WD_ALIGN_PARAGRAPH, WD_LINE_SPACING
        from docx.enum.table import WD_ROW_HEIGHT_RULE
        from docx.oxml.ns import qn
        from docx.oxml import OxmlElement

        table_font = config.get('table_font', '仿宋')
        table_header_font = config.get('table_header_font', '黑体')
        table_size = config.get('table_size', 10.5)
        table_line_spacing = config.get('table_line_spacing', 19)
        row_height_cm = config.get('table_row_height_cm', 0.65)
        border_size_pt = config.get('table_border_size_pt', 0.5)
        header_bold = config.get('table_header_bold', True)
        smart_align = config.get('table_smart_align', False)

        size = max(1, int(float(border_size_pt) * 8))
        tbl = table._tbl
        tbl_pr = tbl.tblPr
        if tbl_pr is None:
            tbl_pr = OxmlElement('w:tblPr')
            tbl.insert(0, tbl_pr)
        if config.get('table_unified_borders', True):
            borders = tbl_pr.find(qn('w:tblBorders'))
            if borders is None:
                borders = OxmlElement('w:tblBorders')
                tbl_pr.append(borders)
            else:
                for child in list(borders):
                    borders.remove(child)
            for edge in ('top', 'left', 'bottom', 'right', 'insideH', 'insideV'):
                elem = OxmlElement(f'w:{edge}')
                elem.set(qn('w:val'), 'single')
                elem.set(qn('w:sz'), str(size))
                elem.set(qn('w:space'), '0')
                elem.set(qn('w:color'), '000000')
                borders.append(elem)

        # 多列表格紧凑化单元格左右边距，避免 6~8 列表格因默认 0.38cm/列 边距挤压出单字竖排
        col_cnt = len(table.columns)
        horiz_dxa = 100 if col_cnt <= 4 else (70 if col_cnt <= 6 else 50)
        vert_dxa = 55 if col_cnt <= 4 else (45 if col_cnt <= 6 else 40)
        cell_mar = tbl_pr.find(qn('w:tblCellMar'))
        if cell_mar is None:
            cell_mar = OxmlElement('w:tblCellMar')
            tbl_pr.append(cell_mar)
        else:
            for child in list(cell_mar):
                cell_mar.remove(child)
        for edge, dxa in (('top', vert_dxa), ('bottom', vert_dxa), ('left', horiz_dxa), ('right', horiz_dxa)):
            m_el = OxmlElement(f'w:{edge}')
            m_el.set(qn('w:w'), str(dxa))
            m_el.set(qn('w:type'), 'dxa')
            cell_mar.append(m_el)

        if config.get('table_auto_col_width', True):
            self._auto_fit_columns(table, config, horiz_pad_dxa=horiz_dxa)

        en_font = config.get('english_font', 'Times New Roman') if config.get('use_custom_english_font', True) else None

        for row_idx, row in enumerate(table.rows):
            trPr = row._tr.get_or_add_trPr()
            if row_idx == 0 and trPr.find(qn('w:tblHeader')) is None:
                trPr.append(OxmlElement('w:tblHeader'))
            if trPr.find(qn('w:cantSplit')) is None:
                trPr.append(OxmlElement('w:cantSplit'))
            if row_height_cm > 0:
                row.height = Cm(row_height_cm)
                row.height_rule = WD_ROW_HEIGHT_RULE.AT_LEAST
            for cell in row.cells:
                for para in cell.paragraphs:
                    font_name = table_header_font if row_idx == 0 else table_font
                    ascii_font = en_font or font_name
                    if para.text.strip():
                        for run in para.runs:
                            if run.text:
                                run.text = (
                                    run.text.replace('\u2010', '-')
                                    .replace('\u2011', '-')
                                    .replace('\u2012', '-')
                                    .replace('\u2212', '-')
                                )
                            run.font.name = ascii_font
                            rPr = run._element.get_or_add_rPr()
                            rFonts = rPr.find(qn('w:rFonts'))
                            if rFonts is None:
                                rFonts = OxmlElement('w:rFonts')
                                rPr.insert(0, rFonts)
                            for theme_attr in ('w:eastAsiaTheme', 'w:asciiTheme', 'w:hAnsiTheme', 'w:cstheme', 'w:csTheme'):
                                rFonts.attrib.pop(qn(theme_attr), None)
                            rFonts.set(qn('w:eastAsia'), font_name)
                            rFonts.set(qn('w:ascii'), ascii_font)
                            rFonts.set(qn('w:hAnsi'), ascii_font)
                            run.font.size = Pt(table_size)
                            if row_idx == 0 and header_bold:
                                run.font.bold = True
                    para.paragraph_format.first_line_indent = Pt(0)
                    para.paragraph_format.space_before = Pt(0)
                    para.paragraph_format.space_after = Pt(0)
                    if table_line_spacing > 0:
                        para.paragraph_format.line_spacing_rule = WD_LINE_SPACING.EXACTLY
                        para.paragraph_format.line_spacing = Pt(table_line_spacing)
                    if smart_align:
                        if row_idx == 0:
                            para.alignment = WD_ALIGN_PARAGRAPH.CENTER
                        elif self._is_numeric_text(para.text.strip()):
                            para.alignment = WD_ALIGN_PARAGRAPH.RIGHT
                        else:
                            para.alignment = WD_ALIGN_PARAGRAPH.LEFT

    def _auto_fit_columns(self, table, config: dict, *, horiz_pad_dxa: int = 70):
        """按保底可读列宽 + 亚线性内容权重分配列宽，同步写入 tblGrid 与 tcW。

        解决痛点：
        1. 杜绝二次等比缩放把窄列压破最小宽度，彻底消除单字竖条（如“所/在/页/码”）与年份断字（202/3）；
        2. 识别不可拆分的年份/编号 token（如 2023、SP-001、GB/T）给予单行保底宽度；
        3. 同步写入 <w:tblGrid> 与每个单元格 <w:tcW w:type="dxa">，保证 Word、WPS 与 LibreOffice 渲染一致。
        """
        from docx.shared import Cm
        from docx.oxml.ns import qn
        from docx.oxml import OxmlElement

        try:
            col_count = len(table.columns)
            if col_count == 0:
                return
            page_w = 21.0 if config.get('force_a4', True) else 21.0
            content_w = max(
                10.0,
                page_w - float(config.get('margin_left', 2.5)) - float(config.get('margin_right', 2.5)),
            )
            content_w *= float(config.get('table_width_percent', 100) or 100) / 100.0

            font_pt = float(config.get('table_size', 10.5) or 10.5)
            char_cm = font_pt * 0.0353  # 1pt ≈ 0.03528cm，单个汉字宽度
            pad_cm = (horiz_pad_dxa * 2.0) / 566.93 + 0.06  # 左右单元格边距 + 边框余量

            col_max_units = [1.5] * col_count
            col_header_units = [0.0] * col_count
            col_token_units = [0.0] * col_count
            token_re = re.compile(r"[A-Za-z0-9._/%+-]{2,}")

            tbl = table._tbl
            for r_idx, tr in enumerate(tbl.findall(qn('w:tr'))):
                ci = 0
                for tc in tr.findall(qn('w:tc')):
                    if ci >= col_count:
                        break
                    tc_pr = tc.find(qn('w:tcPr'))
                    span = 1
                    if tc_pr is not None:
                        gs = tc_pr.find(qn('w:gridSpan'))
                        if gs is not None:
                            try:
                                span = max(1, int(gs.get(qn('w:val')) or 1))
                            except ValueError:
                                span = 1
                    if span == 1:
                        raw_txt = "".join(el.text or "" for el in tc.findall(".//" + qn('w:t'))).strip()
                        raw_txt = (
                            raw_txt.replace('\u2010', '-')
                            .replace('\u2011', '-')
                            .replace('\u2012', '-')
                            .replace('\u2212', '-')
                        )
                        if raw_txt:
                            # 多行单元格取最长行评估自然宽度
                            line_units = max(
                                sum(1.0 if ord(ch) > 127 else 0.56 for ch in ln.strip())
                                for ln in raw_txt.splitlines()
                                if ln.strip()
                            )
                            col_max_units[ci] = max(col_max_units[ci], line_units)
                            if r_idx == 0:
                                col_header_units[ci] = max(col_header_units[ci], line_units)
                            for m_tok in token_re.finditer(raw_txt):
                                tok = m_tok.group(0)
                                # 保护不超过 10 个 ASCII 字符的短编码/年份/数值不断行（如 2023, SP-001, 150.00）
                                if len(tok) <= 10:
                                    col_token_units[ci] = max(col_token_units[ci], len(tok) * 0.58)
                    ci += span

            # 1) 计算每列不可跌破的可读保底宽度 floor_w (cm)
            floors: list[float] = []
            weights: list[float] = []
            for ci in range(col_count):
                hdr_u = col_header_units[ci]
                max_u = col_max_units[ci]
                tok_u = col_token_units[ci]

                # 表头 <=2 字（如“序号”“数量”）至少容纳 2.1 字；3 字保底 3.1 字；4+ 字表头至少每行容纳 3.2~4.2 字绝不单字竖排
                if max_u <= 2.4 and hdr_u <= 2.4:
                    min_chars = 2.15
                elif hdr_u <= 3.2 and max_u <= 4.5:
                    min_chars = max(hdr_u + 0.2, 2.8)
                elif col_count >= 7:
                    min_chars = min(max(hdr_u * 0.65, 3.1), 4.2)
                else:
                    min_chars = min(max(hdr_u, 3.2), 5.2)

                min_chars = max(min_chars, tok_u + 0.25)
                floor_cm = max(1.05, min_chars * char_cm + pad_cm)
                floors.append(floor_cm)

                # 2) 亚线性阻尼权重：长文本列获得充足宽度但不过度挤压中等列
                eff_u = max(max_u, hdr_u * 1.15, min_chars)
                if eff_u > 8.0:
                    eff_u = 8.0 + (min(eff_u, 65.0) - 8.0) ** 0.62
                weights.append(eff_u)

            floor_sum = sum(floors)
            if floor_sum >= content_w * 0.92:
                # 极多列宽表：按保底比例分配全部版心宽度
                widths = [content_w * f / max(floor_sum, 0.01) for f in floors]
            else:
                # 保底水位分配法（Water-filling）：严格保证 widths[i] >= floors[i] 且总和 == content_w
                w_sum = max(sum(weights), 0.01)
                ideal = [content_w * w / w_sum for w in weights]
                widths = list(floors)
                remaining_w = content_w - floor_sum
                surplus = [max(0.0, ideal[i] - floors[i]) for i in range(col_count)]
                surplus_sum = sum(surplus)
                if surplus_sum > 1e-6:
                    for i in range(col_count):
                        widths[i] += remaining_w * (surplus[i] / surplus_sum)
                else:
                    for i in range(col_count):
                        widths[i] += remaining_w * (weights[i] / w_sum)

            total_twips = int(round(content_w * 566.93))
            col_twips = [max(360, int(round(w * 566.93))) for w in widths]
            diff_twips = total_twips - sum(col_twips)
            widest_idx = max(range(col_count), key=lambda i: col_twips[i])
            col_twips[widest_idx] = max(360, col_twips[widest_idx] + diff_twips)

            table.autofit = False
            tbl_pr = tbl.tblPr
            tbl_w = tbl_pr.find(qn('w:tblW'))
            if tbl_w is None:
                tbl_w = OxmlElement('w:tblW')
                tbl_pr.append(tbl_w)
            tbl_w.set(qn('w:w'), str(total_twips))
            tbl_w.set(qn('w:type'), 'dxa')
            layout = tbl_pr.find(qn('w:tblLayout'))
            if layout is None:
                layout = OxmlElement('w:tblLayout')
                tbl_pr.append(layout)
            layout.set(qn('w:type'), 'fixed')

            # 同步更新 <w:tblGrid>
            tbl_grid = tbl.find(qn('w:tblGrid'))
            if tbl_grid is None:
                tbl_grid = OxmlElement('w:tblGrid')
                insert_idx = list(tbl).index(tbl_pr) + 1 if tbl_pr in list(tbl) else 0
                tbl.insert(insert_idx, tbl_grid)
            else:
                for child in list(tbl_grid):
                    tbl_grid.remove(child)
            for tw in col_twips:
                gc = OxmlElement('w:gridCol')
                gc.set(qn('w:w'), str(tw))
                tbl_grid.append(gc)

            for ci, col in enumerate(table.columns):
                col.width = Cm(col_twips[ci] / 566.93)

            # 同步更新每个单元格 <w:tcW>（支持跨列合并单元格 gridSpan）
            for tr in tbl.findall(qn('w:tr')):
                ci = 0
                for tc in tr.findall(qn('w:tc')):
                    if ci >= col_count:
                        break
                    tc_pr = tc.get_or_add_tcPr()
                    gs = tc_pr.find(qn('w:gridSpan'))
                    span = 1
                    if gs is not None:
                        try:
                            span = max(1, int(gs.get(qn('w:val')) or 1))
                        except ValueError:
                            span = 1
                    cell_tw = sum(col_twips[ci : min(col_count, ci + span)])
                    tc_w = tc_pr.find(qn('w:tcW'))
                    if tc_w is None:
                        tc_w = OxmlElement('w:tcW')
                        tc_pr.insert(0, tc_w)
                    tc_w.set(qn('w:w'), str(cell_tw))
                    tc_w.set(qn('w:type'), 'dxa')
                    ci += span
        except Exception as e:
            logger.debug(f"表格列宽自适应失败(忽略): {e}")

    @staticmethod
    def _is_numeric_text(text: str) -> bool:
        text = text.strip().replace(',', '').replace('，', '').replace('％', '%')
        text = RE_CURRENCY_PREFIX.sub('', text)
        text = RE_CURRENCY_SUFFIX.sub('', text)
        return bool(RE_NUMERIC_TABLE_TEXT.match(text))

    @staticmethod
    def _resolve_beautify_style_ids(sty_xml: str) -> tuple[str | None, str | None, str | None]:
        """从 styles.xml 解析真实存在的 Heading 4/5 与正文缩进 styleId，杜绝向普通文档注入悬空 styleId。"""
        if not sty_xml:
            return None, None, None
        existing_ids = set(re.findall(r'<w:style\b[^>]*\bw:styleId="([^"]+)"', sty_xml))

        def _find_by_name(names: tuple[str, ...], legacy_id: str) -> str | None:
            for nm in names:
                pat = (
                    r'<w:style\b[^>]*\bw:type="paragraph"[^>]*\bw:styleId="([^"]+)"[^>]*>'
                    r'(?:(?!</w:style>).)*?<w:name\s+w:val="' + re.escape(nm) + r'"'
                )
                m = re.search(pat, sty_xml, re.DOTALL | re.IGNORECASE)
                if m:
                    return m.group(1)
            return legacy_id if legacy_id in existing_ids else None

        h4_sid = _find_by_name(("heading 4", "Heading 4", "标题 4"), STYLE_HIK_H4)
        h5_sid = _find_by_name(("heading 5", "Heading 5", "标题 5"), STYLE_HIK_H5)
        indent_sid = STYLE_HIK_INDENT if STYLE_HIK_INDENT in existing_ids else None
        return h4_sid, h5_sid, indent_sid

    def _step_apply_heading_styles(
        self,
        content: str,
        *,
        h4_style_id: str | None = STYLE_HIK_H4,
        h5_style_id: str | None = STYLE_HIK_H5,
    ) -> tuple[str, int, int]:
        if not h4_style_id and not h5_style_id:
            return content, 0, 0
        para_pattern = r'(<w:p[ >])(.*?)(</w:p>)'
        paras = list(re.finditer(para_pattern, content, re.DOTALL))
        counters = {'h4': 0, 'h5': 0}
        modifications = []

        for m in paras:
            p_body = m.group(2)
            if re.search(r'<w:pStyle', p_body):
                continue
            full_text = self._get_text_from_para(p_body)
            if not full_text:
                continue

            m5 = re.match(r'^(\d+)\.(\d+)\.(\d+)\.(\d+)\.(\d+)[ \t]*(.*)$', full_text)
            if h5_style_id and m5 and self._is_likely_heading(m5.group(6)):
                new_pPr = self._insert_pStyle(p_body, h5_style_id)
                if new_pPr != p_body:
                    counters['h5'] += 1
                    modifications.append((m.start(2), m.end(2), new_pPr))
                continue

            m4 = re.match(r'^(\d+)\.(\d+)\.(\d+)\.(\d+)([ \t]*)(.*)$', full_text)
            if h4_style_id and m4 and self._is_likely_heading(m4.group(6)):
                new_pPr = self._insert_pStyle(p_body, h4_style_id)
                if new_pPr != p_body:
                    counters['h4'] += 1
                    modifications.append((m.start(2), m.end(2), new_pPr))

        content_list = list(content)
        for start, end, repl in reversed(modifications):
            content_list[start:end] = list(repl)
        return ''.join(content_list), counters['h4'], counters['h5']

    def _step_strip_duplicate_prefixes(
        self,
        content: str,
        *,
        h4_style_id: str | None = STYLE_HIK_H4,
        h5_style_id: str | None = STYLE_HIK_H5,
    ) -> tuple[str, int]:
        # 仅在含多级自动编号（w:numPr）或专用定制样式（15/16）时剥离文本编号前缀，避免把无自动编号标题的序号删丢
        target_ids = [sid for sid in (h4_style_id, h5_style_id) if sid]
        if not target_ids:
            return content, 0
        id_alt = "|".join(re.escape(x) for x in target_ids)
        para_pattern = r'(<w:p[ >])(.*?)(</w:p>)'
        paras = list(re.finditer(para_pattern, content, re.DOTALL))
        stripped = 0
        modifications = []

        for m in paras:
            p_body = m.group(2)
            if not re.search(rf'w:val="({id_alt})"', p_body):
                continue
            if not (
                STYLE_HIK_H4 in target_ids
                or STYLE_HIK_H5 in target_ids
                or "<w:numPr" in p_body
            ):
                continue
            t_match = re.search(r'(<w:t[^>]*>)([^<]*)(</w:t>)', p_body)
            if not t_match:
                continue
            text_val = t_match.group(2).strip()
            if not text_val:
                continue
            new_text = re.sub(r'^\d+(\.\d+){3,}[ \t]*(?=.)', '', text_val, count=1)
            if new_text != text_val and new_text.strip():
                new_full = t_match.group(1) + new_text + t_match.group(3)
                modifications.append((m.start(2) + t_match.start(), m.start(2) + t_match.end(), new_full))
                stripped += 1

        content_list = list(content)
        for start, end, repl in reversed(modifications):
            content_list[start:end] = list(repl)
        return ''.join(content_list), stripped

    def _step_apply_body_indent(
        self,
        content: str,
        *,
        indent_style_id: str | None = None,
    ) -> tuple[str, int]:
        # 收集表格区域区间，跳过表格单元格内段落的首行缩进注入
        tc_spans = [(m.start(), m.end()) for m in re.finditer(r'<w:tbl\b.*?</w:tbl>', content, re.DOTALL)]

        def _in_table(pos: int) -> bool:
            return any(s <= pos < e for s, e in tc_spans)

        para_pattern = r'(<w:p[ >])(.*?)(</w:p>)'
        paras = list(re.finditer(para_pattern, content, re.DOTALL))
        body_count = 0
        modifications = []

        for m in paras:
            if _in_table(m.start()):
                continue
            p_body = m.group(2)
            if re.search(r'<w:pStyle|<w:drawing|<w:fldChar|<w:instrText', p_body):
                continue
            if re.search(r'<w:jc\s+w:val="(center|right)"', p_body):
                continue
            full_text = self._get_text_from_para(p_body)
            if not full_text or re.sub(r'\s+', '', full_text) == '目录':
                continue
            if re.match(r'^[\d\s.,;:\-+=\\/\\(){}\[\]\"\'<>]+$', full_text):
                continue
            if re.match(r'^\d+\.', full_text) or RE_HEADING_H1.match(full_text) or RE_HEADING_H2.match(full_text):
                continue
            if indent_style_id:
                new_pPr = self._insert_pStyle(p_body, indent_style_id)
            else:
                if re.search(r'<w:ind\b', p_body):
                    continue
                ind_tag = '<w:ind w:firstLine="480" w:firstLineChars="200"/>'
                if '<w:pPr>' in p_body:
                    new_pPr = p_body.replace('<w:pPr>', f'<w:pPr>{ind_tag}', 1)
                else:
                    new_pPr = f'<w:pPr>{ind_tag}</w:pPr>{p_body}'
            if new_pPr != p_body:
                body_count += 1
                modifications.append((m.start(2), m.end(2), new_pPr))

        content_list = list(content)
        for start, end, repl in reversed(modifications):
            content_list[start:end] = list(repl)
        return ''.join(content_list), body_count

    def _optimize_numbering(self, num_xml: str, indent_h4: int, indent_h5: int) -> tuple[str, list[str]]:
        changes = []

        def replace_ind(xml, abs_id, ilvl, new_left, label):
            pat = (rf'(<w:abstractNum w:abstractNumId="{abs_id}"[^>]*>.*?'
                   rf'<w:lvl w:ilvl="{ilvl}"[^>]*>.*?'
                   r'<w:ind w:left=")(\d+)(" w:hanging=")(\d+)("/>)')
            m = re.search(pat, xml, re.DOTALL)
            if m:
                old_l, old_h = int(m.group(2)), int(m.group(4))
                xml = re.sub(pat, rf'\g<1>{new_left}\g<3>{new_left}\g<5>', xml, count=1, flags=re.DOTALL)
                changes.append(f'{label}: left={old_l}→{new_left}, hanging={old_h}→{new_left}')
            return xml

        result = num_xml
        result = replace_ind(result, '1', '3', indent_h4, 'H4缩进(ilvl=3)')
        result = replace_ind(result, '1', '4', indent_h5, 'H5缩进(ilvl=4)')
        return result, changes

    def _optimize_styles(self, style_xml: str) -> tuple[str, list[str]]:
        changes = []
        result = style_xml

        old_s = r'<w:spacing w:before="120" w:after="120" w:line="360" w:lineRule="auto"/>'
        new_s = '<w:spacing w:before="60" w:after="40" w:line="280" w:lineRule="auto"/>'
        if re.search(old_s, result):
            result = re.sub(old_s, new_s, result)
            changes.append('hik标题4: 段前6pt→3pt, 段后6pt→2pt, 行距280')

        old_f = r'<w:rFonts w:ascii="黑体" w:hAnsi="宋体" w:eastAsia="黑体" w:cs="Times New Roman"/>'
        new_f = '<w:rFonts w:ascii="黑体" w:hAnsi="黑体" w:eastAsia="黑体" w:cs="黑体"/>'
        if re.search(old_f, result):
            result = re.sub(old_f, new_f, result)
            changes.append('hik标题4: 字体统一黑体')

        m5ppr = re.search(
            r'(<w:style w:type="paragraph"[^>]*w:styleId="16"[^>]*>.*?<w:pPr>)(.*?)(</w:pPr>)',
            result, re.DOTALL)
        if m5ppr:
            pc = m5ppr.group(2)
            if not re.search('<w:spacing', pc):
                npc = pc + '<w:spacing w:before="40" w:after="20" w:line="276" w:lineRule="auto"/>'
                result = result[:m5ppr.start(2)] + npc + result[m5ppr.end(2):]
                changes.append('hik标题5: 新增段前2pt/段后1pt/行距')

        old_h5f = r'<w:rFonts w:ascii="宋体" w:hAnsi="黑体" w:eastAsia="宋体" w:cs="宋体"/>'
        new_h5f = '<w:rFonts w:ascii="黑体" w:hAnsi="黑体" w:eastAsia="黑体" w:cs="黑体"/>'
        if re.search(old_h5f, result):
            result = re.sub(old_h5f, new_h5f, result)
            changes.append('hik标题5: 字体改为黑体')

        m5rpr = re.search(
            r'(<w:style w:type="paragraph"[^>]*w:styleId="16"[^>]*>.*?<w:rPr>)(.*?)(</w:rPr>)',
            result, re.DOTALL)
        if m5rpr and not re.search('<w:sz ', m5rpr.group(2)):
            nr = m5rpr.group(2) + '<w:sz w:val="21"/><w:szCs w:val="21"/>'
            result = result[:m5rpr.start(2)] + nr + result[m5rpr.end(2):]
            changes.append('hik标题5: 新增字号10.5pt')

        return result, changes

    @staticmethod
    def _get_text_from_para(para_body: str) -> str:
        texts = re.findall(r'<w:t[^>]*>([^<]*)</w:t>', para_body)
        return ''.join(texts).strip()

    @staticmethod
    def _is_likely_heading(body_text: str) -> bool:
        t = body_text.strip()
        if not t or len(t) > 60:
            return False
        if re.search(r'[。；！？]', t) and len(t) > 15:
            return False
        if re.match(r'^[a-zA-Z0-9\-\+,./\\()[\]]{2,}$', t) and len(t) < 20:
            return False
        return True

    @staticmethod
    def _insert_pStyle(p_body: str, style_id: str) -> str:
        if re.search(r'<w:pStyle\s', p_body):
            return p_body
        if '<w:pPr>' in p_body:
            return p_body.replace('<w:pPr>', f'<w:pPr><w:pStyle w:val="{style_id}"/>')
        return f'<w:pPr><w:pStyle w:val="{style_id}"/></w:pPr>{p_body}'
