"""标书分册独立导出规划模块：聚合招标分册/版式要求、智能推荐样式模板，并提供多轮 AI 分册编排与微调。"""
from __future__ import annotations

import asyncio
from datetime import datetime
import logging
import re
from typing import Any, Callable

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm.attributes import flag_modified

from core.llm_gateway.json_repair import JsonRepairEngine

logger = logging.getLogger(__name__)

VOLUME_PLAN_CONFIG_KEY = "volume_plan"

_MAX_USER_INSTRUCTION_CHARS = 1500
_MAX_TARGET_VOLUMES = 20

_CHAPTER_TYPE_LABELS: dict[str, str] = {
    "cover": "封面",
    "index": "索引表",
    "form": "制式表单/承诺",
    "deviation": "响应偏离表",
    "business": "商务/资格",
    "tech": "技术/实施方案",
    "service": "售后/运维服务",
    "pricing": "报价/价格",
}

_BUILTIN_STYLE_TEMPLATES: list[dict[str, str]] = [
    {
        "name": "通用标准标书",
        "description": "仿宋小四正文+黑体标题+五号表格，通用企业商务与技术标规范",
    },
    {
        "name": "政府采购标书",
        "description": "GB/T 9704党政机关公文版心+黑楷仿宋分级+五号页码表格，政采与公文规范",
    },
    {
        "name": "部队采购标书",
        "description": "部队采购三部分制式（资格/商务技术/价格）标准版式，安全公文字体+紧凑表格",
    },
    {
        "name": "工程建设标书",
        "description": "宋体紧凑正文(23磅)+黑体标题+2.8cm装订余量与宽表版心，施工组织与工程建设规范",
    },
    {
        "name": "技术标暗标",
        "description": "全篇黑体+宋体+固定28磅+无页码+自动脱敏去封面去页眉，盲评防废标专用",
    },
    {
        "name": "信息化现代标书",
        "description": "微软雅黑+Arial无衬线现代商务视觉+11pt正文22磅行距+10pt紧凑表，软件/算力/电子标屏幕评标规范",
    },
]

_VOLUME_BINDING_KEYWORDS_RE = re.compile(
    r"分册|独立成册|分别装订|单独装订|分开装订|分别编制|分开编制|单独封装|分别封装|"
    r"分包封装|信封|第一部分|第二部分|第三部分|两册|三册|四册|多册|"
    r"资格文件|资格标|商务标|技术标|价格文件|报价文件|商务技术文件|商务资格文件|"
    r"暗标|明标|正本|副本|装订"
)

_EXPLICIT_SPLIT_SIGNAL_RE = re.compile(
    r"分册|独立成册|分别装订|单独装订|分开装订|分别编制|分开编制|单独封装|分别封装|"
    r"第一信封|第二信封|双信封|两册|三册|四册|多册|"
    r"资格文件|资格审查文件|资格标|商务技术文件|商务标|技术标|价格文件|报价文件|暗标"
)

_EXPLICIT_FORMAT_NOTE_RE = re.compile(
    r"字体|字号|行距|页边距|装订线|A4|页码|页眉|页脚|黑体|宋体|仿宋|楷体|微软雅黑|"
    r"小四|五号|三号|固定值|双面打印|暗标|盲评|胶装|不得出现.{0,8}(?:名称|标识|标志)"
)

_DARK_BID_NEGATED_RE = re.compile(
    r"(?:不采用|非|无|不实行|取消|不设)\s*暗标|(?:非|不采用|不实行)\s*盲评"
)
_DARK_BID_POSITIVE_RE = re.compile(
    r"暗标|盲评|匿名评审|隐去投标人|不得出现投标人名称|不得出现.{0,6}(?:单位名称|公司名称|企业标识)"
)
_MILITARY_SIGNAL_RE = re.compile(
    r"军队采购|部队采购|武警|解放军|战区|军委|联勤保障|军事|军工|某部|部队|军队供应商"
)
_ENGINEERING_SIGNAL_RE = re.compile(
    r"施工组织设计|施工总承包|建设工程|工程量清单|房建|市政工程|土建|机电安装|EPC|"
    r"工程施工|装饰装修工程|装修工程|水利工程|公路工程|桥梁工程|监理|建筑工程|改扩建工程|维修改造工程"
)
_IT_MODERN_SIGNAL_RE = re.compile(
    r"软件开发|信息系统|平台建设|系统集成|智慧.{0,6}(?:平台|系统|城市|园区|校园)|大数据|云计算|"
    r"算力|人工智能|数据中台|数字化|信创|网络安全|弱电智能化|信息化|政务云|SaaS|运维服务平台|应用系统"
)
_GOV_PROCUREMENT_SIGNAL_RE = re.compile(
    r"政府采购|党政机关|财政局|政府采购网|政务服务|管委会|委员会|公安局|教育局|卫健委|"
    r"医保局|税务局|法院|检察院|街道办|人民政府|事业单位|公立医院|中心医院|大学|学院|中学|小学"
)

_NORM_TITLE_PREFIX_RE = re.compile(
    r"^(?:第[一二三四五六七八九十百\d]+[章节部分篇册]\s*|[（(]?[一二三四五六七八九十\d]+[）).、．\s]+)"
)
_NORM_TITLE_STRIP_RE = re.compile(r"[\s:：\-—_、，,。.（）()【】\[\]《》]+")


def _normalize_title_key(title: str) -> str:
    raw = str(title or "").strip()
    if not raw:
        return ""
    stripped = _NORM_TITLE_PREFIX_RE.sub("", raw).strip()
    compact = _NORM_TITLE_STRIP_RE.sub("", stripped or raw).lower()
    return compact


def _stringify_field_value(value: Any, max_len: int = 600) -> str:
    """将招标解读维度中的字符串/字典/列表值规范化为可读文本。"""
    if value is None:
        return ""
    if isinstance(value, str):
        text = re.sub(r"\s+", " ", value).strip()
    elif isinstance(value, dict):
        for key in ("value", "text", "content", "requirement", "description", "summary"):
            if value.get(key):
                return _stringify_field_value(value.get(key), max_len=max_len)
        parts = [
            f"{k}: {_stringify_field_value(v, max_len=200)}"
            for k, v in value.items()
            if v not in (None, "", [], {}) and not str(k).startswith("_")
        ]
        text = "；".join(p for p in parts if p)
    elif isinstance(value, (list, tuple)):
        parts = [_stringify_field_value(item, max_len=240) for item in value]
        text = "；".join(p for p in parts if p)
    else:
        text = str(value).strip()
    if len(text) > max_len:
        return text[: max_len - 1].rstrip() + "…"
    return text


def list_available_style_templates() -> list[dict[str, str]]:
    """列出当前可用的全部样式模板（含内置 6 款与用户自定义模板）。"""
    from core.settings import get_bundle_root, get_settings
    from services.format.skills.docx_format_skill import (
        BUILTIN_TEMPLATE_NAMES,
        LEGACY_TEMPLATE_ALIASES,
    )

    result = [dict(item) for item in _BUILTIN_STYLE_TEMPLATES]
    seen = {item["name"] for item in result}
    skip = set(BUILTIN_TEMPLATE_NAMES) | set(LEGACY_TEMPLATE_ALIASES.keys())

    dirs = [get_bundle_root() / "templates", get_settings().get_uploads_dir() / "templates"]
    for tpl_dir in dirs:
        if not tpl_dir.is_dir():
            continue
        for tpl_file in sorted(tpl_dir.glob("*.yaml")):
            name = tpl_file.stem
            if name in seen or name in skip:
                continue
            seen.add(name)
            result.append({"name": name, "description": "用户自定义排版样式模板"})
    return result


def _extract_outline_top_nodes(outline_tree: Any) -> list[dict[str, Any]]:
    if isinstance(outline_tree, dict):
        for key in ("chapters", "sections", "nodes", "items"):
            val = outline_tree.get(key)
            if isinstance(val, list):
                return [n for n in val if isinstance(n, dict)]
    elif isinstance(outline_tree, list):
        return [n for n in outline_tree if isinstance(n, dict)]
    return []


def extract_outline_chapter_meta(
    outline_tree: Any,
    chapters: list[Any],
) -> tuple[list[dict[str, Any]], bool]:
    """将数据库顶层 Chapter 与 Outline.tree 对齐，提取 chapter_type / is_volume / 子节标题等元数据。"""
    top_nodes = _extract_outline_top_nodes(outline_tree)
    by_id: dict[str, dict[str, Any]] = {}
    by_exact_title: dict[str, dict[str, Any]] = {}
    by_norm_title: dict[str, dict[str, Any]] = {}

    for node in top_nodes:
        nid = str(node.get("id") or "").strip()
        if nid and nid not in by_id:
            by_id[nid] = node
        ntitle = str(node.get("title") or "").strip()
        if ntitle and ntitle not in by_exact_title:
            by_exact_title[ntitle] = node
        norm = _normalize_title_key(ntitle)
        if norm and norm not in by_norm_title:
            by_norm_title[norm] = node

    meta_list: list[dict[str, Any]] = []
    explicit_volume_count = 0

    for idx, ch in enumerate(chapters):
        cid = str(getattr(ch, "id", "") or "").strip()
        title = str(getattr(ch, "title", "") or "").strip()
        word_count = int(getattr(ch, "word_count", 0) or 0)
        status = str(getattr(ch, "status", "") or "").strip()

        matched: dict[str, Any] | None = None
        if cid and cid in by_id:
            matched = by_id[cid]
        elif title and title in by_exact_title:
            matched = by_exact_title[title]
        else:
            norm = _normalize_title_key(title)
            if norm and norm in by_norm_title:
                matched = by_norm_title[norm]
            elif len(top_nodes) == len(chapters):
                cand = top_nodes[idx]
                cand_norm = _normalize_title_key(str(cand.get("title") or ""))
                if not norm or not cand_norm or norm in cand_norm or cand_norm in norm:
                    matched = cand

        is_volume = bool(matched.get("is_volume")) if matched else False
        format_locked = bool(matched.get("format_locked")) if matched else False
        chapter_type = str(matched.get("chapter_type") or "").strip().lower() if matched else ""
        description = _stringify_field_value(matched.get("description"), max_len=140) if matched else ""

        children_titles: list[str] = []
        raw_children = matched.get("children") if matched else None
        if isinstance(raw_children, list):
            for child in raw_children[:10]:
                if isinstance(child, dict):
                    ct = str(child.get("title") or "").strip()
                    if ct:
                        children_titles.append(ct)

        if is_volume:
            explicit_volume_count += 1

        meta_list.append(
            {
                "id": cid,
                "title": title,
                "word_count": word_count,
                "status": status,
                "chapter_type": chapter_type,
                "is_volume": is_volume,
                "format_locked": format_locked,
                "children_titles": children_titles,
                "description": description,
            }
        )

    outline_has_explicit_volumes = len(chapters) >= 2 and (
        explicit_volume_count >= 2 or (explicit_volume_count > 0 and explicit_volume_count == len(chapters))
    )
    return meta_list, outline_has_explicit_volumes


def extract_tender_volume_requirements(
    dimensions: Any,
    *,
    outline_volume_titles: list[str] | None = None,
) -> dict[str, Any]:
    """从 Analysis.dimensions 中汇总与分册、装订、封装直接相关的招标文件要求。"""
    dims = dimensions if isinstance(dimensions, dict) else {}

    raw_spec = dims.get("_format_spec")
    spec = raw_spec if isinstance(raw_spec, dict) else {}
    has_strict_format = bool(spec.get("has_strict_format"))

    detected_volumes: list[str] = []
    seen_vol: set[str] = set()
    for raw_v in (spec.get("volumes") or []):
        v = str(raw_v or "").strip()
        if v and v not in seen_vol:
            seen_vol.add(v)
            detected_volumes.append(v)

    required_chapters: list[str] = []
    seen_req_ch: set[str] = set()
    for raw_c in (spec.get("required_chapters") or []):
        c = str(raw_c or "").strip()
        if c and c not in seen_req_ch:
            seen_req_ch.add(c)
            required_chapters.append(c)
            if len(required_chapters) >= 20:
                break

    raw_opening = dims.get("opening")
    opening = raw_opening if isinstance(raw_opening, dict) else {}
    copies_and_sealing = _stringify_field_value(opening.get("copies_and_sealing"), max_len=400)
    sealing_requirements = _stringify_field_value(opening.get("sealing_requirements"), max_len=300)

    raw_kp = dims.get("_key_points")
    kp = raw_kp if isinstance(raw_kp, dict) else {}
    raw_sf = kp.get("submission_format")
    submission_notes: list[dict[str, str]] = []
    if isinstance(raw_sf, list):
        fallback_notes: list[dict[str, str]] = []
        for item in raw_sf:
            if not isinstance(item, dict):
                continue
            topic = _stringify_field_value(item.get("topic"), max_len=60)
            clause_no = _stringify_field_value(item.get("clause_no"), max_len=60)
            requirement = _stringify_field_value(item.get("requirement"), max_len=360)
            if not requirement:
                continue
            note = {
                "clause_no": clause_no,
                "topic": topic or "分册与装订要求",
                "requirement": requirement,
            }
            probe = f"{topic} {requirement}"
            if _VOLUME_BINDING_KEYWORDS_RE.search(probe):
                submission_notes.append(note)
            elif "装订" in topic or "分册" in topic or "密封" in topic or "格式" in topic:
                fallback_notes.append(note)
        if not submission_notes and fallback_notes:
            submission_notes = fallback_notes[:4]
        else:
            submission_notes = submission_notes[:6]

    binding_texts = [copies_and_sealing, sealing_requirements] + [
        n["requirement"] for n in submission_notes
    ]
    has_binding_split_signal = any(
        bool(txt and _EXPLICIT_SPLIT_SIGNAL_RE.search(txt)) for txt in binding_texts
    )
    outline_vols = [str(t).strip() for t in (outline_volume_titles or []) if str(t).strip()]
    has_explicit_requirements = (
        len(detected_volumes) >= 2
        or len(outline_vols) >= 2
        or has_binding_split_signal
    )

    summary_parts: list[str] = []
    if len(detected_volumes) >= 2:
        joined = "、".join(detected_volumes[:6])
        more = f"等 {len(detected_volumes)} 册" if len(detected_volumes) > 6 else f"（共 {len(detected_volumes)} 册）"
        summary_parts.append(f"招标文件格式组成明确划分分册：{joined}{more}")
    elif len(outline_vols) >= 2:
        joined = "、".join(outline_vols[:6])
        summary_parts.append(f"当前目录顶层已锁定分册结构：{joined}（共 {len(outline_vols)} 册）")

    if copies_and_sealing:
        snippet = copies_and_sealing if len(copies_and_sealing) <= 120 else copies_and_sealing[:119] + "…"
        summary_parts.append(f"份数与分册装订：{snippet}")
    elif submission_notes:
        first_req = submission_notes[0]["requirement"]
        snippet = first_req if len(first_req) <= 120 else first_req[:119] + "…"
        summary_parts.append(f"{submission_notes[0]['topic']}：{snippet}")

    summary = "；".join(summary_parts)

    return {
        "has_explicit_requirements": has_explicit_requirements,
        "has_strict_format": has_strict_format,
        "detected_volumes": detected_volumes,
        "required_chapters": required_chapters,
        "copies_and_sealing": copies_and_sealing,
        "sealing_requirements": sealing_requirements,
        "submission_notes": submission_notes,
        "summary": summary,
    }


def _has_affirmative_dark_bid(text: str) -> bool:
    """判断文本是否包含肯定语境的暗标/盲评要求（排除“非暗标/不采用暗标”等否定表述）。"""
    if not text:
        return False
    cleaned = _DARK_BID_NEGATED_RE.sub("", text)
    return bool(_DARK_BID_POSITIVE_RE.search(cleaned))


def recommend_export_template_from_analysis(
    dimensions: Any,
    *,
    project_name: str = "",
    tender_requirements: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """根据招标解读结果与项目信息智能推荐最合适的导出样式模板，并提取原文版式约束提示。"""
    dims = dimensions if isinstance(dimensions, dict) else {}
    t_req = tender_requirements if isinstance(tender_requirements, dict) else extract_tender_volume_requirements(dims)

    project_info = dims.get("project_info") if isinstance(dims.get("project_info"), dict) else {}
    buyer_info = dims.get("buyer_info") if isinstance(dims.get("buyer_info"), dict) else {}
    opening = dims.get("opening") if isinstance(dims.get("opening"), dict) else {}
    evaluation = dims.get("evaluation") if isinstance(dims.get("evaluation"), dict) else {}
    disqualification = dims.get("disqualification") if isinstance(dims.get("disqualification"), dict) else {}
    technical = dims.get("technical") if isinstance(dims.get("technical"), dict) else {}

    # 收集显式排版/装订/暗标条款提示
    explicit_format_notes: list[str] = []
    seen_notes: set[str] = set()

    def _collect_note(raw_val: Any) -> None:
        text = _stringify_field_value(raw_val, max_len=180)
        if not text or text in seen_notes:
            return
        if _EXPLICIT_FORMAT_NOTE_RE.search(text):
            seen_notes.add(text)
            explicit_format_notes.append(text)

    _collect_note(t_req.get("copies_and_sealing"))
    _collect_note(t_req.get("sealing_requirements"))
    for note in t_req.get("submission_notes") or []:
        _collect_note(note.get("requirement"))
    _collect_note(disqualification.get("substantive_requirements"))
    if isinstance(disqualification.get("disqualification_clauses"), list):
        for cl in disqualification.get("disqualification_clauses")[:12]:
            _collect_note(cl)
    explicit_format_notes = explicit_format_notes[:4]

    # 分域聚合待检测文本
    dark_probe = " ".join(
        filter(
            None,
            [
                _stringify_field_value(opening, max_len=600),
                _stringify_field_value(evaluation, max_len=600),
                _stringify_field_value(disqualification, max_len=800),
                " ".join(n.get("requirement", "") for n in (t_req.get("submission_notes") or [])),
            ],
        )
    )
    identity_probe = " ".join(
        filter(
            None,
            [
                project_name,
                _stringify_field_value(project_info, max_len=800),
                _stringify_field_value(buyer_info, max_len=400),
                " ".join(t_req.get("detected_volumes") or []),
                " ".join(t_req.get("required_chapters") or []),
                t_req.get("copies_and_sealing") or "",
            ],
        )
    )
    tech_probe = " ".join(
        filter(
            None,
            [
                project_name,
                _stringify_field_value(project_info.get("project_name"), max_len=200),
                _stringify_field_value(project_info.get("project_overview"), max_len=400),
                _stringify_field_value(technical.get("procurement_items"), max_len=600),
                _stringify_field_value(technical.get("deliverables"), max_len=400),
                _stringify_field_value(technical.get("technical_standards"), max_len=300),
            ],
        )
    )

    has_analysis_data = bool(dims)
    source = "tender_analysis" if has_analysis_data else ("project_name" if project_name.strip() else "default")

    # 1. 暗标 / 盲评（最高防废标优先级）
    is_dark_bid_required = _has_affirmative_dark_bid(dark_probe) or _has_affirmative_dark_bid(project_name)
    if is_dark_bid_required:
        return {
            "recommended_template": "技术标暗标",
            "reason": "招标文件包含暗标/盲评要求，建议技术标选用「技术标暗标」以自动隐藏封面、页眉与企业身份信息（明标商务/资格册可单独选用常规或政采模板）。",
            "source": source,
            "confidence": "high",
            "matched_signals": ["暗标/盲评防废标"],
            "explicit_format_notes": explicit_format_notes,
            "is_dark_bid_required": True,
        }

    # 2. 部队 / 军队采购
    detected_vol_str = " ".join(t_req.get("detected_volumes") or [])
    has_military_three = (
        "资格文件" in detected_vol_str
        and "商务技术文件" in detected_vol_str
        and "价格文件" in detected_vol_str
    )
    if _MILITARY_SIGNAL_RE.search(identity_probe) or (
        has_military_three and ("保密" in identity_probe or "廉洁" in identity_probe)
    ):
        signals = ["部队/军队采购"]
        if has_military_three:
            signals.append("三部分分册制式")
        return {
            "recommended_template": "部队采购标书",
            "reason": "招标文件体现部队/军队采购特征，建议选用「部队采购标书」（安全公文字体、2.8cm 装订余量，适配资格/商务技术/价格分册）。",
            "source": source,
            "confidence": "high",
            "matched_signals": signals,
            "explicit_format_notes": explicit_format_notes,
            "is_dark_bid_required": False,
        }

    # 3. 工程建设 / 施工
    if _ENGINEERING_SIGNAL_RE.search(f"{identity_probe} {tech_probe}"):
        return {
            "recommended_template": "工程建设标书",
            "reason": "项目属于工程建设/施工类采购，建议选用「工程建设标书」（2.8cm 装订余量、宽表版心与紧凑正文，适配工程量/进度/设备清单）。",
            "source": source,
            "confidence": "high" if has_analysis_data else "medium",
            "matched_signals": ["工程建设/施工类"],
            "explicit_format_notes": explicit_format_notes,
            "is_dark_bid_required": False,
        }

    # 4. 信息化软件 / 算力电子标 vs 政府采购
    has_it = bool(_IT_MODERN_SIGNAL_RE.search(f"{identity_probe} {tech_probe}"))
    has_gov = bool(_GOV_PROCUREMENT_SIGNAL_RE.search(identity_probe))
    is_electronic_bid = "电子标" in dark_probe or "电子投标" in dark_probe or "网上开标" in dark_probe

    if has_it and not has_gov:
        signals = ["信息化/软件系统"]
        if is_electronic_bid:
            signals.append("电子标屏读")
        return {
            "recommended_template": "信息化现代标书",
            "reason": "项目属于软件开发/信息系统/数字化类采购，建议选用「信息化现代标书」（无衬线现代版式，适配屏幕评标与架构/SLA 紧凑表格）。",
            "source": source,
            "confidence": "high" if has_analysis_data else "medium",
            "matched_signals": signals,
            "explicit_format_notes": explicit_format_notes,
            "is_dark_bid_required": False,
        }

    if has_it and has_gov:
        if is_electronic_bid:
            return {
                "recommended_template": "信息化现代标书",
                "reason": "项目为政府信息化电子标，建议选用「信息化现代标书」提升屏幕评标与技术架构表可读性（若采购人要求党政公文版心可选「政府采购标书」）。",
                "source": source,
                "confidence": "medium",
                "matched_signals": ["政府信息化", "电子标屏读"],
                "explicit_format_notes": explicit_format_notes,
                "is_dark_bid_required": False,
            }
        return {
            "recommended_template": "政府采购标书",
            "reason": "采购主体属于政府机关/事业单位且为信息化采购，建议优先选用「政府采购标书」符合公文规范（如为纯线上屏幕评标也可切换「信息化现代标书」）。",
            "source": source,
            "confidence": "medium",
            "matched_signals": ["政府采购", "信息化项目"],
            "explicit_format_notes": explicit_format_notes,
            "is_dark_bid_required": False,
        }

    if has_gov:
        return {
            "recommended_template": "政府采购标书",
            "reason": "采购主体或招标文件体现政府采购/事业单位规范特征，建议选用「政府采购标书」（GB/T 9704 公文版心与黑楷仿宋分级）。",
            "source": source,
            "confidence": "high" if has_analysis_data else "medium",
            "matched_signals": ["政府采购/公文规范"],
            "explicit_format_notes": explicit_format_notes,
            "is_dark_bid_required": False,
        }

    return {
        "recommended_template": "通用标准标书",
        "reason": "招标文件未检出暗标、部队或特定行业版式限制，建议选用「通用标准标书」（仿宋小四正文+黑体标题，通用稳妥）。",
        "source": "default",
        "confidence": "low",
        "matched_signals": ["通用商务与技术标"],
        "explicit_format_notes": explicit_format_notes,
        "is_dark_bid_required": False,
    }


def build_template_volume_hint(template_name: str | None) -> dict[str, Any]:
    """根据当前已选样式模板生成合规提示（如暗标去封面提醒）。"""
    from services.format.skills.bid_docx_export_skill import normalize_export_template
    from services.format.skills.docx_format_skill import DocxFormatSkill

    effective_template = normalize_export_template(template_name)
    tpl_cfg = DocxFormatSkill._load_template_config(effective_template)
    is_dark_bid = bool(tpl_cfg.get("strip_metadata", False)) or effective_template == "技术标暗标"

    if is_dark_bid:
        return {
            "template": effective_template,
            "is_dark_bid": True,
            "hint": (
                "当前样式模板为「技术标暗标」：导出时自动无封面、无页眉并拦截企业身份词，"
                "建议让 AI 将技术方案类章节单独拆册；明标商务/资格/报价册请改用常规模板导出。"
            ),
        }

    if effective_template == "部队采购标书":
        return {
            "template": effective_template,
            "is_dark_bid": False,
            "hint": (
                "当前样式模板为「部队采购标书」：军队采购常见「资格文件 / 商务技术文件 / 价格文件」三部分独立成册，"
                "具体分册数量与名称以招标文件原文为准。"
            ),
        }

    return {
        "template": effective_template,
        "is_dark_bid": False,
        "hint": "",
    }


def load_saved_volume_plan(
    project: Any,
    valid_chapter_ids: set[str],
) -> dict[str, Any] | None:
    """从 Project.config['volume_plan'] 读取已保存的分册方案，并按当前有效章节过滤去重。"""
    cfg = project.config if isinstance(getattr(project, "config", None), dict) else {}
    raw = cfg.get(VOLUME_PLAN_CONFIG_KEY)
    if not isinstance(raw, dict):
        return None

    raw_groups = raw.get("volume_groups")
    if not isinstance(raw_groups, list) or len(raw_groups) == 0:
        return None

    seen_ids: set[str] = set()
    cleaned_groups: list[dict[str, Any]] = []
    for raw_g in raw_groups:
        if not isinstance(raw_g, dict):
            continue
        raw_title = str(raw_g.get("title") or "").strip()
        raw_reason = _stringify_field_value(raw_g.get("reason"), max_len=160)
        raw_ids = raw_g.get("chapter_ids")
        if not isinstance(raw_ids, list):
            raw_ids = []
        filtered_ids: list[str] = []
        for raw_cid in raw_ids:
            cid = str(raw_cid or "").strip()
            if not cid or cid not in valid_chapter_ids or cid in seen_ids:
                continue
            seen_ids.add(cid)
            filtered_ids.append(cid)
        if not filtered_ids:
            continue
        vol_idx = len(cleaned_groups) + 1
        entry: dict[str, Any] = {
            "title": raw_title or f"第{vol_idx}分册",
            "chapter_ids": filtered_ids,
        }
        if raw_reason:
            entry["reason"] = raw_reason
        cleaned_groups.append(entry)

    if not cleaned_groups:
        return None

    origin = str(raw.get("origin") or "custom").strip().lower()
    if origin not in ("ai", "custom"):
        origin = "custom"

    tpl_rec = raw.get("template_recommendation")
    cleaned_tpl_rec = dict(tpl_rec) if isinstance(tpl_rec, dict) and tpl_rec.get("recommended_template") else None

    return {
        "origin": origin,
        "volume_groups": cleaned_groups,
        "basis_summary": _stringify_field_value(raw.get("basis_summary"), max_len=200),
        "is_refinement": bool(raw.get("is_refinement", False)),
        "applied_tender_requirements": bool(raw.get("applied_tender_requirements", False)),
        "applied_user_instruction": bool(raw.get("applied_user_instruction", False)),
        "warnings": [str(w) for w in (raw.get("warnings") or []) if str(w).strip()][:10],
        "template_recommendation": cleaned_tpl_rec,
        "updated_at": str(raw.get("updated_at") or ""),
    }


async def save_volume_plan_to_project(
    db: AsyncSession,
    project_id: str,
    *,
    volume_groups: list[dict[str, Any]] | list[Any],
    origin: str = "custom",
    basis_summary: str = "",
    is_refinement: bool = False,
    applied_tender_requirements: bool = False,
    applied_user_instruction: bool = False,
    warnings: list[str] | None = None,
    template_recommendation: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    """将项目的分册编排方案持久化保存到 Project.config['volume_plan']（空列表表示清空方案）。"""
    from services.models import Chapter, Project

    pid = str(project_id or "").strip()
    if not pid:
        raise ValueError("缺少 project_id")

    proj_res = await db.execute(select(Project).where(Project.id == pid))
    project = proj_res.scalar_one_or_none()
    if not project:
        raise LookupError("项目不存在")

    ch_res = await db.execute(select(Chapter.id).where(Chapter.project_id == pid))
    valid_ids = {str(cid) for cid in ch_res.scalars().all()}

    cfg = dict(project.config or {}) if isinstance(project.config, dict) else {}

    seen_ids: set[str] = set()
    cleaned_groups: list[dict[str, Any]] = []
    for raw_g in (volume_groups or []):
        if isinstance(raw_g, dict):
            raw_title = str(raw_g.get("title") or "").strip()
            raw_reason = _stringify_field_value(raw_g.get("reason"), max_len=160)
            raw_ids = raw_g.get("chapter_ids") or []
        else:
            raw_title = str(getattr(raw_g, "title", "") or "").strip()
            raw_reason = _stringify_field_value(getattr(raw_g, "reason", ""), max_len=160)
            raw_ids = getattr(raw_g, "chapter_ids", None) or []

        filtered_ids: list[str] = []
        for raw_cid in raw_ids:
            cid = str(raw_cid or "").strip()
            if not cid or cid not in valid_ids or cid in seen_ids:
                continue
            seen_ids.add(cid)
            filtered_ids.append(cid)
        if not filtered_ids:
            continue
        vol_idx = len(cleaned_groups) + 1
        entry: dict[str, Any] = {
            "title": raw_title or f"第{vol_idx}分册",
            "chapter_ids": filtered_ids,
        }
        if raw_reason:
            entry["reason"] = raw_reason
        cleaned_groups.append(entry)

    if not cleaned_groups:
        cfg.pop(VOLUME_PLAN_CONFIG_KEY, None)
        project.config = cfg
        flag_modified(project, "config")
        await db.commit()
        return None

    clean_origin = origin if origin in ("ai", "custom") else "custom"
    cleaned_tpl_rec = (
        dict(template_recommendation)
        if isinstance(template_recommendation, dict) and template_recommendation.get("recommended_template")
        else None
    )
    saved_obj: dict[str, Any] = {
        "origin": clean_origin,
        "volume_groups": cleaned_groups,
        "basis_summary": _stringify_field_value(basis_summary, max_len=200),
        "is_refinement": bool(is_refinement),
        "applied_tender_requirements": bool(applied_tender_requirements),
        "applied_user_instruction": bool(applied_user_instruction),
        "warnings": [str(w) for w in (warnings or []) if str(w).strip()][:10],
        "template_recommendation": cleaned_tpl_rec,
        "updated_at": datetime.now().isoformat(timespec="seconds"),
    }
    cfg[VOLUME_PLAN_CONFIG_KEY] = saved_obj
    project.config = cfg
    flag_modified(project, "config")
    await db.commit()
    return saved_obj


async def collect_volume_plan_context(
    project_id: str,
    db: AsyncSession,
    *,
    template: str | None = None,
) -> dict[str, Any]:
    """聚合项目分册与样式模板上下文：招标分册/版式要求、推荐样式模板、大纲章节元数据与可用模板列表。"""
    from services.models import Analysis, Chapter, Outline, Project

    pid = str(project_id or "").strip()
    if not pid:
        raise ValueError("缺少 project_id")

    proj_res = await db.execute(select(Project).where(Project.id == pid))
    project = proj_res.scalar_one_or_none()
    if not project:
        raise LookupError("项目不存在")

    raw_template = (template or "").strip()
    if not raw_template and isinstance(project.config, dict) and project.config.get("export_template"):
        raw_template = str(project.config.get("export_template") or "").strip()

    ch_res = await db.execute(
        select(Chapter)
        .where(Chapter.project_id == pid)
        .order_by(Chapter.sort_order)
    )
    chapters = list(ch_res.scalars().all())

    ol_res = await db.execute(select(Outline).where(Outline.project_id == pid))
    outline = ol_res.scalar_one_or_none()
    outline_tree = outline.tree if outline is not None else None

    chapter_meta, outline_has_explicit_volumes = extract_outline_chapter_meta(outline_tree, chapters)
    outline_volume_titles = [
        item["title"] for item in chapter_meta if item.get("is_volume") and item.get("title")
    ]

    an_res = await db.execute(select(Analysis).where(Analysis.project_id == pid))
    analysis = an_res.scalar_one_or_none()
    has_analysis = analysis is not None and isinstance(analysis.dimensions, dict) and bool(analysis.dimensions)
    dimensions = analysis.dimensions if has_analysis else None

    tender_requirements = extract_tender_volume_requirements(
        dimensions,
        outline_volume_titles=outline_volume_titles if outline_has_explicit_volumes else None,
    )
    template_hint = build_template_volume_hint(raw_template or None)
    template_recommendation = recommend_export_template_from_analysis(
        dimensions,
        project_name=str(project.name or ""),
        tender_requirements=tender_requirements,
    )
    available_templates = list_available_style_templates()
    valid_chapter_ids = {str(ch.id) for ch in chapters}
    saved_volume_plan = load_saved_volume_plan(project, valid_chapter_ids)

    return {
        "project_id": str(project.id),
        "project_name": str(project.name or ""),
        "has_analysis": has_analysis,
        "outline_has_explicit_volumes": outline_has_explicit_volumes,
        "tender_requirements": tender_requirements,
        "template_hint": template_hint,
        "template_recommendation": template_recommendation,
        "available_templates": available_templates,
        "saved_volume_plan": saved_volume_plan,
        "chapters": chapter_meta,
    }


def _normalize_current_groups_for_prompt(
    current_volume_groups: Any,
    chapters_meta: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """将前端传入的当前已有分册方案规范化为基于章节 1-based 编号的描述结构，供多轮增量微调使用。"""
    if not isinstance(current_volume_groups, (list, tuple)) or len(current_volume_groups) == 0:
        return []
    id_to_idx = {item["id"]: idx for idx, item in enumerate(chapters_meta, start=1) if item.get("id")}
    id_to_title = {item["id"]: item["title"] for item in chapters_meta if item.get("id")}

    normalized: list[dict[str, Any]] = []
    for raw_g in current_volume_groups:
        if isinstance(raw_g, dict):
            raw_title = str(raw_g.get("title") or "").strip()
            raw_ids = raw_g.get("chapter_ids") or []
        else:
            raw_title = str(getattr(raw_g, "title", "") or "").strip()
            raw_ids = getattr(raw_g, "chapter_ids", None) or []
        if not isinstance(raw_ids, (list, tuple)):
            continue
        entries: list[tuple[int, str]] = []
        for raw_cid in raw_ids:
            cid = str(raw_cid or "").strip()
            if cid in id_to_idx:
                entries.append((id_to_idx[cid], id_to_title.get(cid, cid)))
        if entries:
            normalized.append(
                {
                    "title": raw_title or f"第{len(normalized) + 1}分册",
                    "chapters": entries,
                }
            )
    return normalized


def _build_ai_volume_plan_messages(
    context: dict[str, Any],
    *,
    user_instruction: str = "",
    target_volume_count: int | None = None,
    current_groups_prompt: list[dict[str, Any]] | None = None,
) -> list[dict[str, str]]:
    """构造 AI 智能分册（全新编排 / 多轮增量微调）+ 样式模板智能推荐的 system + user prompt。"""
    chapters_meta: list[dict[str, Any]] = context.get("chapters") or []
    tender_req: dict[str, Any] = context.get("tender_requirements") or {}
    tpl_hint: dict[str, Any] = context.get("template_hint") or {}
    tpl_rec: dict[str, Any] = context.get("template_recommendation") or {}
    available_templates: list[dict[str, str]] = context.get("available_templates") or list_available_style_templates()
    is_dark_bid = bool(tpl_hint.get("is_dark_bid")) or bool(tpl_rec.get("is_dark_bid_required"))
    is_refinement = bool(current_groups_prompt)

    mode_rules = (
        "【多轮增量微调模式（重要）】\n"
        "- 当前用户已有上一轮分册方案，本次是在现有方案基础上按用户的新意见做局部调整！\n"
        "- 请精准落实用户的调整指令（例如移动特定章节、合并或拆分指定分册、修改分册名称、增减册数），\n"
        "- 对用户未要求改动的其他分册与章节归属请尽量保持原样稳定，严禁无故推倒重排！\n\n"
        if is_refinement
        else ""
    )

    system_prompt = (
        "你是资深招投标文件编排、装订与版式合规专家。请根据用户指令、招标文件分册/装订/版式要求以及当前投标书顶层章节目录，"
        "制定一份严谨、可直接用于分册独立导出的分册编排方案，并同步推荐最匹配的导出样式模板。\n\n"
        f"{mode_rules}"
        "【硬性决策优先级与规则】\n"
        "1. 用户的明确分册要求（包括指定的分册数量、分册名称、拆分/合并/微调规则或排除某章的要求）优先级最高；\n"
        "2. 其次严格遵循招标文件的分册与装订要求（如《投标文件组成》规定的分册名称、双信封/三部分装订要求、暗标单独成册等）；\n"
        "3. 若用户与招标文件均未给出明确分册规则，则结合各章节的 chapter_type、二级子节内容与招投标行业惯例给出最合理的分册方案；\n"
        "4. 每个章节由 1 开始的整数编号标识，chapter_indices 必须仅填写下方章节清单中存在的整数编号，严禁编造编号，且同一章节绝对不能出现在多个分册中；\n"
        "5. 除非用户明确说明排除或暂不导出某些章节，否则必须将全部章节不重不漏地分配到各分册中；\n"
        "6. 每个分册至少包含 1 个章节，严禁输出空分册；分册名称应简洁规范（可直接用作 Word 封面分册标题与导出文件名）；\n"
        "7. 若招标要求暗标或当前模板为「技术标暗标」，暗标技术分册标题绝对不得包含任何供应商/企业名称；\n"
        "8. recommended_template 必须严格从下方【可选样式模板清单】中精确选择一个最符合本标书性质与招标要求的模板名称，并给出简明理由。\n\n"
        "【输出格式】\n"
        "必须严格输出单个合法 JSON 对象，不要输出任何额外说明或 Markdown 以外的文字：\n"
        "{\n"
        '  "basis_summary": "一句话总结本次分册依据或本次微调改动（45字以内）",\n'
        '  "recommended_template": "从可选样式模板清单中精确选择的模板名称",\n'
        '  "recommended_template_reason": "简短说明为什么推荐该样式模板（50字以内）",\n'
        '  "volumes": [\n'
        "    {\n"
        '      "title": "分册名称",\n'
        '      "chapter_indices": [1, 2],\n'
        '      "reason": "简短说明这些章节归入本册的理由（35字以内）"\n'
        "    }\n"
        "  ]\n"
        "}"
    )

    lines: list[str] = [
        f"项目名称：{context.get('project_name') or '未命名项目'}",
        f"当前已选样式模板：{tpl_hint.get('template') or '通用标准标书'}"
        + ("（存在暗标要求：暗标分册标题禁止含投标人名称）" if is_dark_bid else ""),
    ]

    lines.append("")
    lines.append("【可选样式模板清单】")
    for tpl in available_templates:
        lines.append(f"- {tpl['name']}：{tpl['description']}")

    if is_refinement and current_groups_prompt:
        lines.append("")
        lines.append(f"【当前已有分册方案（共 {len(current_groups_prompt)} 册，请在此基础上微调）】")
        for g_idx, g in enumerate(current_groups_prompt, start=1):
            ch_desc = "、".join(f"[{c_idx}]{c_title}" for c_idx, c_title in g["chapters"])
            lines.append(f"- 第{g_idx}册《{g['title']}》：{ch_desc}")

    lines.append("")
    lines.append("【用户分册/微调要求】")
    if target_volume_count is not None:
        lines.append(f"- 用户指定目标分册数：{target_volume_count} 册")
    if user_instruction:
        lines.append(f"- 用户具体要求：{user_instruction}")
    if target_volume_count is None and not user_instruction:
        if is_refinement:
            lines.append("- （用户未输入新指令，请结合招标文件要求核对并优化当前分册方案）")
        else:
            lines.append("- （用户未填写额外指令，请优先依据下方招标文件分册要求与大纲结构自动规划）")

    lines.append("")
    lines.append("【招标文件分册、装订与版式要求】")
    detected_vols = tender_req.get("detected_volumes") or []
    if detected_vols:
        lines.append("- 招标格式提取分册：" + " / ".join(detected_vols))
    if tender_req.get("copies_and_sealing"):
        lines.append(f"- 份数与分册装订：{tender_req['copies_and_sealing']}")
    if tender_req.get("sealing_requirements"):
        lines.append(f"- 密封封装要求：{tender_req['sealing_requirements']}")
    sub_notes = tender_req.get("submission_notes") or []
    for note in sub_notes[:4]:
        clause = f"[{note['clause_no']}] " if note.get("clause_no") else ""
        lines.append(f"- {clause}{note.get('topic') or '条款'}：{note.get('requirement')}")
    for fmt_note in (tpl_rec.get("explicit_format_notes") or [])[:3]:
        lines.append(f"- 版式线索：{fmt_note}")
    if not detected_vols and not tender_req.get("copies_and_sealing") and not sub_notes:
        lines.append("- （招标解读中暂未提取到明确分册要求）")

    lines.append("")
    lines.append(f"【当前项目顶层章节清单（共 {len(chapters_meta)} 章）】")
    for idx, ch in enumerate(chapters_meta, start=1):
        ctype = ch.get("chapter_type") or ""
        ctype_label = _CHAPTER_TYPE_LABELS.get(ctype, ctype) if ctype else "未标注"
        tags: list[str] = [f"类型:{ctype_label}"]
        if ch.get("is_volume"):
            tags.append("大纲已标记独立分册")
        if ch.get("format_locked"):
            tags.append("招标格式锁定")
        children = ch.get("children_titles") or []
        sub_str = f" | 子节：{'、'.join(children[:6])}" if children else ""
        desc_str = f" | 概述：{ch['description']}" if ch.get("description") else ""
        lines.append(f"{idx}. {ch['title']}（{'，'.join(tags)}）{sub_str}{desc_str}")

    return [
        {"role": "system", "content": system_prompt},
        {"role": "user", "content": "\n".join(lines)},
    ]


def _resolve_chapter_ref(
    ref: Any,
    *,
    index_to_id: dict[int, str],
    valid_ids: set[str],
    title_to_id: dict[str, str],
) -> str | None:
    """将 LLM 返回的章节引用（1-based 整数、数字字符串、真实 chapter_id 或标题）解析为合法 chapter_id。"""
    if isinstance(ref, bool) or ref is None:
        return None
    if isinstance(ref, int):
        return index_to_id.get(ref)
    raw = str(ref).strip()
    if not raw:
        return None
    if raw in valid_ids:
        return raw
    m = re.match(r"^[Cc#第]?\s*(\d+)\s*[章]?$", raw)
    if m:
        return index_to_id.get(int(m.group(1)))
    norm = _normalize_title_key(raw)
    if norm and norm in title_to_id:
        return title_to_id[norm]
    return None


async def parse_and_validate_ai_volume_plan(
    raw_text: str,
    chapters_meta: list[dict[str, Any]],
    *,
    target_volume_count: int | None = None,
    available_template_names: set[str] | None = None,
) -> dict[str, Any]:
    """解析并严格校验 AI 返回的分册 JSON 与样式模板建议，防止幻觉 ID、重复分配与空分册。"""
    parsed = await JsonRepairEngine().repair_and_validate(raw_text)
    if isinstance(parsed, list):
        parsed = {"volumes": parsed}
    if not isinstance(parsed, dict):
        raise ValueError("AI 返回格式异常：顶层必须为 JSON 对象")

    raw_groups = parsed.get("volumes")
    if not isinstance(raw_groups, list):
        raw_groups = parsed.get("volume_groups")
    if not isinstance(raw_groups, list):
        raw_groups = parsed.get("groups")
    if not isinstance(raw_groups, list) or len(raw_groups) == 0:
        raise ValueError("AI 未返回任何有效分册分组，请重试或补充更具体的分册要求")

    index_to_id = {idx: item["id"] for idx, item in enumerate(chapters_meta, start=1) if item.get("id")}
    id_to_title = {item["id"]: item["title"] for item in chapters_meta if item.get("id")}
    valid_ids = set(index_to_id.values())
    title_to_id = {
        _normalize_title_key(item["title"]): item["id"]
        for item in chapters_meta
        if item.get("id") and _normalize_title_key(item["title"])
    }

    seen_ids: set[str] = set()
    warnings: list[str] = []
    duplicate_titles: list[str] = []
    resolved_groups: list[dict[str, Any]] = []

    for raw_g in raw_groups:
        if not isinstance(raw_g, dict):
            continue
        raw_title = str(raw_g.get("title") or raw_g.get("name") or "").strip()
        raw_reason = _stringify_field_value(raw_g.get("reason") or raw_g.get("rationale"), max_len=120)

        raw_refs: list[Any] = []
        for field_name in ("chapter_indices", "chapter_ids", "chapters", "indices"):
            val = raw_g.get(field_name)
            if isinstance(val, list) and val:
                raw_refs = val
                break

        group_chapter_ids: list[str] = []
        for ref in raw_refs:
            cid = _resolve_chapter_ref(
                ref,
                index_to_id=index_to_id,
                valid_ids=valid_ids,
                title_to_id=title_to_id,
            )
            if not cid:
                continue
            if cid in seen_ids:
                dup_label = id_to_title.get(cid, cid)
                if dup_label not in duplicate_titles:
                    duplicate_titles.append(dup_label)
                continue
            seen_ids.add(cid)
            group_chapter_ids.append(cid)

        if not group_chapter_ids:
            continue

        vol_idx = len(resolved_groups) + 1
        resolved_groups.append(
            {
                "title": raw_title or f"第{vol_idx}分册",
                "chapter_ids": group_chapter_ids,
                "reason": raw_reason,
            }
        )

    if not resolved_groups:
        raise ValueError("AI 返回的分册方案未能匹配到当前项目的有效章节，请重试或手动调整")

    if duplicate_titles:
        warnings.append(f"已自动去重重复分配的章节：{'、'.join(duplicate_titles[:5])}")

    unassigned_ids = [item["id"] for item in chapters_meta if item.get("id") and item["id"] not in seen_ids]
    if unassigned_ids:
        unassigned_names = [id_to_title.get(cid, cid) for cid in unassigned_ids]
        preview = "、".join(unassigned_names[:5]) + (" 等" if len(unassigned_names) > 5 else "")
        warnings.append(
            f"有 {len(unassigned_ids)} 个章节未被放入分册（{preview}），可在下方未分配列表中按需归入或保持不导出。"
        )

    if target_volume_count is not None and len(resolved_groups) != target_volume_count:
        warnings.append(
            f"您指定分为 {target_volume_count} 册，结合当前 {len(chapters_meta)} 个顶层章节后实际生成了 {len(resolved_groups)} 个非空分册，您可继续让 AI 微调或手动调整。"
        )

    basis_summary = _stringify_field_value(parsed.get("basis_summary") or parsed.get("summary"), max_len=160)

    # 校验 AI 推荐样式模板（必须在可选模板集合中才采纳）
    raw_rec_tpl = str(parsed.get("recommended_template") or "").strip()
    raw_rec_reason = _stringify_field_value(parsed.get("recommended_template_reason"), max_len=160)
    valid_tpl_set = available_template_names or {t["name"] for t in _BUILTIN_STYLE_TEMPLATES}
    ai_recommended_template = raw_rec_tpl if raw_rec_tpl in valid_tpl_set else ""

    return {
        "basis_summary": basis_summary,
        "volume_groups": resolved_groups,
        "unassigned_chapter_ids": unassigned_ids,
        "warnings": warnings,
        "recommended_template": ai_recommended_template,
        "recommended_template_reason": raw_rec_reason if ai_recommended_template else "",
    }


async def plan_volumes_with_ai(
    project_id: str,
    db: AsyncSession,
    *,
    llm: Any,
    user_instruction: str = "",
    target_volume_count: int | None = None,
    template: str | None = None,
    current_volume_groups: list[dict[str, Any]] | list[Any] | None = None,
    progress_cb: Callable[[float, str], None] | None = None,
    cancel_check: Callable[[], bool] | None = None,
    auto_save: bool = True,
) -> dict[str, Any]:
    """调用大模型结合招标分册要求、用户自定义要求与已有方案生成或增量微调分册编排，自动保存并输出样式模板建议。"""
    def _report(progress: float, msg: str) -> None:
        if progress_cb is not None:
            try:
                progress_cb(progress, msg)
            except Exception:
                pass

    def _ensure_not_cancelled() -> None:
        if cancel_check is not None and cancel_check():
            raise asyncio.CancelledError("AI 智能分册任务已取消")

    _ensure_not_cancelled()
    _report(0.12, "正在读取招标分册与版式要求、大纲章节结构...")
    context = await collect_volume_plan_context(project_id, db, template=template)
    chapters_meta: list[dict[str, Any]] = context.get("chapters") or []
    if not chapters_meta:
        raise ValueError("当前项目暂无顶层章节，请先生成目录后再执行 AI 智能分册")

    clean_instruction = str(user_instruction or "").strip()
    if len(clean_instruction) > _MAX_USER_INSTRUCTION_CHARS:
        clean_instruction = clean_instruction[:_MAX_USER_INSTRUCTION_CHARS]

    clean_target_count: int | None = None
    if target_volume_count is not None:
        try:
            clean_target_count = int(target_volume_count)
        except (TypeError, ValueError) as exc:
            raise ValueError("目标分册数量必须为整数") from exc
        if clean_target_count < 1 or clean_target_count > _MAX_TARGET_VOLUMES:
            raise ValueError(f"目标分册数量必须在 1 到 {_MAX_TARGET_VOLUMES} 之间")
        if clean_target_count > len(chapters_meta):
            raise ValueError(
                f"当前项目只有 {len(chapters_meta)} 个顶层章节，无法拆分为 {clean_target_count} 个非空分册"
            )

    if llm is None:
        raise ValueError("当前未配置可用 AI 模型，无法执行 AI 智能分册")

    current_groups_prompt = _normalize_current_groups_for_prompt(current_volume_groups, chapters_meta)
    is_refinement = len(current_groups_prompt) > 0

    messages = _build_ai_volume_plan_messages(
        context,
        user_instruction=clean_instruction,
        target_volume_count=clean_target_count,
        current_groups_prompt=current_groups_prompt,
    )

    _ensure_not_cancelled()
    _report(
        0.30,
        "正在调用 AI 按您的要求局部微调分册方案..."
        if is_refinement
        else "正在调用 AI 结合招标要求编排分册并复核样式模板...",
    )

    # 等待 LLM 返回期间平滑推进阶段进度，避免长时间停留在固定百分比
    hb_stop = asyncio.Event()

    async def _heartbeat() -> None:
        stages = [
            (0.42, "AI 正在解析各章及子节归属与分册边界..."),
            (0.55, "AI 正在对照招标装订要求校验分册名称与顺序..."),
            (0.68, "AI 正在核验样式模板匹配度并整理分册理由..."),
            (0.76, "AI 正在输出最终分册编排结构..."),
        ]
        for prog, msg in stages:
            try:
                await asyncio.wait_for(hb_stop.wait(), timeout=2.0)
                return
            except asyncio.TimeoutError:
                if cancel_check is not None and cancel_check():
                    return
                _report(prog, msg)

    hb_task = asyncio.create_task(_heartbeat()) if progress_cb is not None else None
    try:
        raw_response = await llm.chat(
            messages=messages,
            temperature=0.1,
            max_tokens=2048,
        )
    finally:
        hb_stop.set()
        if hb_task is not None:
            hb_task.cancel()
            try:
                await hb_task
            except asyncio.CancelledError:
                pass

    _ensure_not_cancelled()
    if not isinstance(raw_response, str) or not raw_response.strip():
        raise ValueError("AI 未返回有效的分册规划结果，请稍后重试")

    _report(0.84, "正在校验章节归属、去重并保存分册方案...")
    available_tpl_names = {
        str(t.get("name") or "").strip()
        for t in (context.get("available_templates") or [])
        if str(t.get("name") or "").strip()
    }
    plan = await parse_and_validate_ai_volume_plan(
        raw_response,
        chapters_meta,
        target_volume_count=clean_target_count,
        available_template_names=available_tpl_names,
    )

    tender_req = context.get("tender_requirements") or {}
    applied_user = bool(clean_instruction or clean_target_count is not None)
    applied_tender = bool(tender_req.get("has_explicit_requirements"))

    basis_summary = plan["basis_summary"]
    if not basis_summary:
        if is_refinement:
            basis_summary = "已按您的微调要求更新当前分册方案"
        elif applied_user and applied_tender:
            basis_summary = "已综合您的自定义分册要求与招标文件分册条款完成编排"
        elif applied_user:
            basis_summary = "已按您指定的分册要求结合章节结构完成编排"
        elif applied_tender:
            basis_summary = "已依据招标文件分册与装订要求完成编排"
        else:
            basis_summary = "已结合各章节内容结构与招投标惯例完成智能编排"

    base_tpl_rec = dict(context.get("template_recommendation") or {})
    if plan["recommended_template"]:
        template_recommendation = {
            **base_tpl_rec,
            "recommended_template": plan["recommended_template"],
            "reason": plan["recommended_template_reason"] or base_tpl_rec.get("reason") or "",
            "source": "ai",
            "confidence": "high",
        }
    else:
        template_recommendation = base_tpl_rec

    updated_at = ""
    if auto_save:
        saved = await save_volume_plan_to_project(
            db,
            context["project_id"],
            volume_groups=plan["volume_groups"],
            origin="ai",
            basis_summary=basis_summary,
            is_refinement=is_refinement,
            applied_tender_requirements=applied_tender,
            applied_user_instruction=applied_user,
            warnings=plan["warnings"],
            template_recommendation=template_recommendation,
        )
        updated_at = str((saved or {}).get("updated_at") or "")

    _report(1.0, "分册方案已生成并自动保存")

    return {
        "project_id": context["project_id"],
        "source": "ai",
        "is_refinement": is_refinement,
        "basis_summary": basis_summary,
        "applied_tender_requirements": applied_tender,
        "applied_user_instruction": applied_user,
        "volume_groups": plan["volume_groups"],
        "unassigned_chapter_ids": plan["unassigned_chapter_ids"],
        "warnings": plan["warnings"],
        "tender_requirements": tender_req,
        "template_hint": context.get("template_hint"),
        "template_recommendation": template_recommendation,
        "saved": bool(auto_save),
        "updated_at": updated_at,
    }
