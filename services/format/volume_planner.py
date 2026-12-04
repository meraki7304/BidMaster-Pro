"""标书分册独立导出规划模块：聚合招标分册要求、大纲结构与模板提示，并提供 AI 智能分册编排。"""
from __future__ import annotations

import logging
import re
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from core.llm_gateway.json_repair import JsonRepairEngine

logger = logging.getLogger(__name__)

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
                # 章节数与大纲顶层数一致时，可检查同位节点是否匹配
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

    # 1. _format_spec（《投标文件组成/格式》抽取结果）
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

    # 2. opening 维度中的分册装订与密封要求
    raw_opening = dims.get("opening")
    opening = raw_opening if isinstance(raw_opening, dict) else {}
    copies_and_sealing = _stringify_field_value(opening.get("copies_and_sealing"), max_len=400)
    sealing_requirements = _stringify_field_value(opening.get("sealing_requirements"), max_len=300)

    # 3. _key_points.submission_format 中的分册装订/封装条目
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

    # 判断是否存在明确的分册/装订依据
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

    # 组装简洁直观的一句话摘要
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


def build_template_volume_hint(template_name: str | None) -> dict[str, Any]:
    """根据所选导出样式模板生成分册参考提示（样式模板不强制分册，仅作合规与习惯提示）。"""
    from services.format.skills.bid_docx_export_skill import normalize_export_template
    from services.format.skills.docx_format_skill import DocxFormatSkill

    effective_template = normalize_export_template(template_name)
    tpl_cfg = DocxFormatSkill._load_template_config(effective_template)
    is_dark_bid = bool(tpl_cfg.get("strip_metadata", False)) or effective_template == "技术标暗标"

    if is_dark_bid:
        return {
            "template": effective_template,
            "is_dark_bid": True,
            "recommended_mode": "two_volumes",
            "hint": (
                "当前选用「技术标暗标」样式模板：建议将技术方案类章节独立成册（导出时自动无封面并拦截企业身份信息）；"
                "资格、商务与报价类明标章节建议另册或改用常规模板导出。"
            ),
        }

    if effective_template == "部队采购标书":
        return {
            "template": effective_template,
            "is_dark_bid": False,
            "recommended_mode": "three_volumes",
            "hint": (
                "当前选用「部队采购标书」样式模板：军队采购通常分为「资格文件」「商务技术文件」「价格文件」三册独立编排，"
                "具体分册名称与归属仍以招标文件原文为准。"
            ),
        }

    return {
        "template": effective_template,
        "is_dark_bid": False,
        "recommended_mode": None,
        "hint": "",
    }


def compute_recommended_plan(
    *,
    chapters_count: int,
    outline_has_explicit_volumes: bool,
    tender_requirements: dict[str, Any],
    template_hint: dict[str, Any],
) -> dict[str, Any]:
    """计算推荐的分册来源优先级，向前端说明当前最合理的分册方式。"""
    if chapters_count == 0:
        return {
            "source": "empty",
            "recommended_mode": "per_chapter",
            "reason": "当前项目暂无顶层章节。",
        }

    if outline_has_explicit_volumes:
        return {
            "source": "outline_volumes",
            "recommended_mode": "per_chapter",
            "reason": f"当前目录顶层已按招标格式/结构模板划分为 {chapters_count} 个独立分册，推荐直接「按顶层每章成册」。",
        }

    detected_vols = tender_requirements.get("detected_volumes") or []
    if len(detected_vols) >= 2:
        return {
            "source": "tender_format_spec",
            "recommended_mode": None,
            "reason": (
                f"招标文件明确列出了 {len(detected_vols)} 个分册（{' / '.join(detected_vols[:5])}），"
                "建议点击「AI 智能分册」按招标要求自动编排各章归属。"
            ),
        }

    if tender_requirements.get("has_explicit_requirements"):
        return {
            "source": "tender_binding_requirement",
            "recommended_mode": None,
            "reason": "招标文件在装订/封装要求中提到了分册规则，建议点击「AI 智能分册」结合条款编排。",
        }

    tpl_mode = template_hint.get("recommended_mode")
    if tpl_mode:
        return {
            "source": "template_hint",
            "recommended_mode": tpl_mode,
            "reason": str(template_hint.get("hint") or ""),
        }

    return {
        "source": "preset",
        "recommended_mode": None,
        "reason": "招标解读中暂未检出明确分册要求，可直接使用快捷预设、手动调整，或在下方告诉 AI 分成几册及怎么分。",
    }


async def collect_volume_plan_context(
    project_id: str,
    db: AsyncSession,
    *,
    template: str | None = None,
) -> dict[str, Any]:
    """聚合项目分册编排上下文：招标分册要求 + 大纲章节元数据 + 样式模板提示 + 推荐策略。"""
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

    tender_requirements = extract_tender_volume_requirements(
        analysis.dimensions if has_analysis else None,
        outline_volume_titles=outline_volume_titles if outline_has_explicit_volumes else None,
    )
    template_hint = build_template_volume_hint(raw_template or None)
    recommended_plan = compute_recommended_plan(
        chapters_count=len(chapters),
        outline_has_explicit_volumes=outline_has_explicit_volumes,
        tender_requirements=tender_requirements,
        template_hint=template_hint,
    )

    return {
        "project_id": str(project.id),
        "project_name": str(project.name or ""),
        "has_analysis": has_analysis,
        "outline_has_explicit_volumes": outline_has_explicit_volumes,
        "tender_requirements": tender_requirements,
        "template_hint": template_hint,
        "recommended_plan": recommended_plan,
        "chapters": chapter_meta,
    }


def _build_ai_volume_plan_messages(
    context: dict[str, Any],
    *,
    user_instruction: str = "",
    target_volume_count: int | None = None,
) -> list[dict[str, str]]:
    """构造 AI 智能分册规划的 system + user prompt。"""
    chapters_meta: list[dict[str, Any]] = context.get("chapters") or []
    tender_req: dict[str, Any] = context.get("tender_requirements") or {}
    tpl_hint: dict[str, Any] = context.get("template_hint") or {}
    is_dark_bid = bool(tpl_hint.get("is_dark_bid"))

    system_prompt = (
        "你是资深招投标文件编排与装订专家。请根据用户指令、招标文件分册/装订要求、样式模板特征以及当前投标书顶层章节目录，"
        "制定一份严谨、可直接用于分册独立导出的分册编排方案。\n\n"
        "【硬性决策优先级与规则】\n"
        "1. 用户的明确分册要求（包括指定的分册数量、分册名称、拆分/合并规则或排除某章的要求）优先级最高；\n"
        "2. 其次严格遵循招标文件的分册与装订要求（如《投标文件组成》规定的分册名称、双信封/三部分装订要求、暗标单独成册等）；\n"
        "3. 若用户与招标文件均未给出明确分册规则，则结合各章节的 chapter_type、二级子节内容与招投标行业惯例给出最合理的分册方案；\n"
        "4. 每个章节由 1 开始的整数编号标识，chapter_indices 必须仅填写下方章节清单中存在的整数编号，严禁编造编号，且同一章节绝对不能出现在多个分册中；\n"
        "5. 除非用户明确说明排除或暂不导出某些章节，否则必须将全部章节不重不漏地分配到各分册中；\n"
        "6. 每个分册至少包含 1 个章节，严禁输出空分册；分册名称应简洁规范（可直接用作 Word 封面分册标题与导出文件名）；\n"
        "7. 如当前导出模板为「技术标暗标」，分册标题绝对不得包含任何供应商/企业名称。\n\n"
        "【输出格式】\n"
        "必须严格输出单个合法 JSON 对象，不要输出任何额外说明或 Markdown 以外的文字：\n"
        "{\n"
        '  "basis_summary": "一句话总结本次分册依据（40字以内）",\n'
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
        f"当前导出样式模板：{tpl_hint.get('template') or '通用标准标书'}"
        + ("（暗标模板：分册标题禁止含投标人名称）" if is_dark_bid else ""),
    ]
    if tpl_hint.get("hint"):
        lines.append(f"模板提示：{tpl_hint['hint']}")

    lines.append("")
    lines.append("【用户分册要求】")
    if target_volume_count is not None:
        lines.append(f"- 用户指定目标分册数：{target_volume_count} 册")
    if user_instruction:
        lines.append(f"- 用户具体说明：{user_instruction}")
    if target_volume_count is None and not user_instruction:
        lines.append("- （用户未填写额外指令，请优先依据下方招标文件分册要求与大纲结构自动规划）")

    lines.append("")
    lines.append("【招标文件分册与装订要求】")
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
) -> dict[str, Any]:
    """解析并严格校验 AI 返回的分册 JSON，防止幻觉 ID、重复分配与空分册。"""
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
            f"您指定分为 {target_volume_count} 册，结合当前 {len(chapters_meta)} 个顶层章节后实际生成了 {len(resolved_groups)} 个非空分册，您可在下方继续微调。"
        )

    basis_summary = _stringify_field_value(parsed.get("basis_summary") or parsed.get("summary"), max_len=160)

    return {
        "basis_summary": basis_summary,
        "volume_groups": resolved_groups,
        "unassigned_chapter_ids": unassigned_ids,
        "warnings": warnings,
    }


async def plan_volumes_with_ai(
    project_id: str,
    db: AsyncSession,
    *,
    llm: Any,
    user_instruction: str = "",
    target_volume_count: int | None = None,
    template: str | None = None,
) -> dict[str, Any]:
    """调用大模型结合招标分册要求、用户自定义要求与大纲结构生成分册编排方案。"""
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

    messages = _build_ai_volume_plan_messages(
        context,
        user_instruction=clean_instruction,
        target_volume_count=clean_target_count,
    )

    raw_response = await llm.chat(
        messages=messages,
        temperature=0.1,
        max_tokens=2048,
    )
    if not isinstance(raw_response, str) or not raw_response.strip():
        raise ValueError("AI 未返回有效的分册规划结果，请稍后重试")

    plan = await parse_and_validate_ai_volume_plan(
        raw_response,
        chapters_meta,
        target_volume_count=clean_target_count,
    )

    tender_req = context.get("tender_requirements") or {}
    applied_user = bool(clean_instruction or clean_target_count is not None)
    applied_tender = bool(tender_req.get("has_explicit_requirements"))

    basis_summary = plan["basis_summary"]
    if not basis_summary:
        if applied_user and applied_tender:
            basis_summary = "已综合您的自定义分册要求与招标文件分册条款完成编排"
        elif applied_user:
            basis_summary = "已按您指定的分册要求结合章节结构完成编排"
        elif applied_tender:
            basis_summary = "已依据招标文件分册与装订要求完成编排"
        else:
            basis_summary = "已结合各章节内容结构与招投标惯例完成智能编排"

    return {
        "project_id": context["project_id"],
        "source": "ai",
        "basis_summary": basis_summary,
        "applied_tender_requirements": applied_tender,
        "applied_user_instruction": applied_user,
        "volume_groups": plan["volume_groups"],
        "unassigned_chapter_ids": plan["unassigned_chapter_ids"],
        "warnings": plan["warnings"],
        "tender_requirements": tender_req,
        "template_hint": context.get("template_hint"),
    }
