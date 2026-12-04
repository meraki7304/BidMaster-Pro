from __future__ import annotations

import asyncio
import json
import re
from typing import Any

from core.skill_engine.base import Skill, SkillContext, SkillResult
from services.check.skills._passage_matcher import (
    _parse_explicit_score_value,
    extract_scoring_item_score,
)
from services.interpret.skills.key_points_skill import build_topic_context, verify_items_sources


def coerce_score(value: Any) -> float:
    """把分值安全转换为数字；兼容 "10"、"10分"、"10.5 分" 等字符串。"""
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return float(value)
    if isinstance(value, str):
        m = re.search(r"\d+(?:\.\d+)?", value)
        if m:
            return float(m.group())
    return 0.0


def _coerce_bool(value: Any, default: bool = False) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    if isinstance(value, str):
        low = value.strip().lower()
        if low in ("true", "1", "yes", "y", "是"):
            return True
        if low in ("false", "0", "no", "n", "否"):
            return False
    return default


def build_matrix_from_key_points(key_points: Any) -> dict:
    """优先从 key_points['scoring_points'] 构建高质量评分矩阵（含佐证抓手与建议章节）。"""
    if not isinstance(key_points, dict):
        return {}
    scoring_points = key_points.get("scoring_points")
    if not isinstance(scoring_points, list) or not scoring_points:
        return {}

    rows: list[dict[str, Any]] = []
    for sp in scoring_points:
        if not isinstance(sp, dict):
            continue
        item_name = str(sp.get("item") or sp.get("name") or "").strip()
        criteria = str(sp.get("full_score_criteria") or sp.get("criteria") or sp.get("description") or "").strip()
        if not item_name and not criteria:
            continue
        if not item_name:
            item_name = criteria[:40]
        score = extract_scoring_item_score(sp)
        explicit_max = _parse_explicit_score_value(sp.get("max_score"))
        max_score = explicit_max if explicit_max > 0 else score
        row_obj: dict[str, Any] = {
            "seq": len(rows) + 1,
            "clause_no": str(sp.get("clause_no") or "").strip(),
            "category": str(sp.get("category") or "未分类").strip() or "未分类",
            "item": item_name,
            "score": score,
            "max_score": max_score,
            "criteria": criteria,
            "response_section": str(sp.get("suggested_section") or sp.get("response_section") or "").strip(),
            "evidence_or_focus": str(sp.get("evidence_or_focus") or "").strip(),
            "status": "pending",
        }
        if isinstance(sp.get("score_tiers"), list):
            row_obj["score_tiers"] = list(sp["score_tiers"])
        if sp.get("price_formula") is not None:
            row_obj["price_formula"] = str(sp.get("price_formula") or "")
        if "is_subjective" in sp:
            row_obj["is_subjective"] = _coerce_bool(sp["is_subjective"])
        if isinstance(sp.get("source"), dict):
            row_obj["source"] = dict(sp["source"])
        rows.append(row_obj)

    if not rows:
        return {}

    total_score = round(sum(r["score"] for r in rows), 2)
    category_scores: dict[str, float] = {}
    for r in rows:
        cat = r["category"] or "未分类"
        category_scores[cat] = round(category_scores.get(cat, 0.0) + r["score"], 2)

    return {
        "rows": rows,
        "total_score": total_score,
        "category_scores": category_scores,
        "row_count": len(rows),
        "source": "key_points",
    }


def build_matrix_from_dimensions(dimensions: Any) -> dict:
    """从招标解读的 scoring 维度推导评分矩阵（无需再次调用 LLM）。

    招标解读 (TenderInterpretSkill) 只产出 dimensions，不直接产出评分矩阵；
    该函数把 dimensions["scoring"]["scoring_items"] 转换为与 ScoringMatrixSkill
    相同结构的矩阵：{"rows": [...], "total_score", "category_scores", "row_count"}。
    """
    if not isinstance(dimensions, dict):
        return {}
    scoring_dim = dimensions.get("scoring")
    if not isinstance(scoring_dim, dict):
        return {}

    items = scoring_dim.get("scoring_items")
    if not isinstance(items, list):
        # 兼容历史脏数据键名
        for alt in ("evaluation细则", "评分细则"):
            if isinstance(scoring_dim.get(alt), list):
                items = scoring_dim[alt]
                break
    if not isinstance(items, list):
        return {}

    rows = []
    for item in items:
        if isinstance(item, dict):
            name = item.get("name") or item.get("item") or item.get("description") or ""
            if not str(name).strip():
                continue
            score = extract_scoring_item_score(item)
            explicit_max = _parse_explicit_score_value(item.get("max_score"))
            max_score = explicit_max if explicit_max > 0 else score
            rows.append({
                "seq": len(rows) + 1,
                "category": item.get("category", ""),
                "item": str(name).strip(),
                "score": score,
                "max_score": max_score,
                "criteria": item.get("description") or item.get("criteria") or "",
                "response_section": item.get("response_section") or item.get("suggested_section") or "",
                "evidence_or_focus": item.get("evidence_or_focus") or "",
                "status": "pending",
            })
        elif isinstance(item, str) and item.strip():
            raw_text = item.strip()
            score = extract_scoring_item_score({"name": raw_text, "description": raw_text})
            rows.append({
                "seq": len(rows) + 1,
                "category": "",
                "item": raw_text,
                "score": score,
                "max_score": score,
                "criteria": "",
                "response_section": "",
                "evidence_or_focus": "",
                "status": "pending",
            })

    if not rows:
        return {}

    total_score = round(sum(r["score"] for r in rows), 2)
    category_scores: dict[str, float] = {}
    for r in rows:
        cat = r["category"] or "未分类"
        category_scores[cat] = round(category_scores.get(cat, 0.0) + r["score"], 2)

    return {
        "rows": rows,
        "total_score": total_score,
        "category_scores": category_scores,
        "row_count": len(rows),
        "source": "dimensions",
    }


_SCORING_KEYWORDS = [
    "评分", "评标", "分值", "分数", "得分", "满分", "加分", "扣分", "权重",
    "综合评分", "评分标准", "评分细则", "价格分", "技术分", "商务分", "服务分",
    "基准价", "评审因素", "评审标准", "档次",
]
_SCORING_HEADINGS = [
    "评标办法", "评分标准", "评分细则", "评审标准", "评审办法", "评分表", "打分表",
]


class ScoringMatrixSkill(Skill):
    name = "scoring_matrix"
    description = "构建评分矩阵"
    category = "interpret"
    version = "2.0.0"
    triggers = ["评分矩阵", "评分标准"]

    async def execute(self, ctx: SkillContext) -> SkillResult:
        scoring_data = ctx.parameters.get("scoring_data") or {}
        tender_text = ctx.parameters.get("tender_text") or ""
        key_points = ctx.parameters.get("key_points")

        kp_scoring = (
            key_points.get("scoring_points", [])
            if isinstance(key_points, dict) and isinstance(key_points.get("scoring_points"), list)
            else []
        )

        if not scoring_data and not tender_text.strip() and not kp_scoring:
            return SkillResult(success=False, error="评分数据为空")

        user_sections: list[str] = []
        if tender_text.strip():
            relevant_scoring_text = build_topic_context(
                text=tender_text,
                keywords=_SCORING_KEYWORDS,
                heading_keywords=_SCORING_HEADINGS,
                budget=36000,
                include_starred=False,
                include_redlines=False,
                include_head_chars=1500,
                table_boost=True,
            )
            user_sections.append(f"【招标文件评分相关原文片段】\n{relevant_scoring_text}")

        if scoring_data:
            user_sections.append(
                f"【已有15维度评分摘要】\n{json.dumps(scoring_data, ensure_ascii=False)}"
            )

        if kp_scoring:
            user_sections.append(
                f"【已有重点提炼评分细则】\n{json.dumps(kp_scoring, ensure_ascii=False)}"
            )

        messages = [
            {
                "role": "system",
                "content": """你是招标文件评分矩阵构建专家。
请结合招标文件评分原文与已有摘要，将全部评分细则逐项拆解为结构化评分矩阵（每个具体子评分项一行，绝不合并遗漏，确保分值精确对齐总分）。
返回 JSON 对象 {"rows": [...]}（或 JSON 数组），每项必须包含：
- seq: 序号（整数，从1开始）
- clause_no: 条款号或评分表序号（如 "第五章 2.1"）
- category: 类别（技术/商务/价格/服务）
- item: 评分项名称
- score: 分值（纯数字，如 10.0）
- max_score: 满分值（纯数字，默认等于 score）
- criteria: 拿满分的具体档位与评判细则（保留精确分数档位与扣分规则）
- score_tiers: 分档数组，每项 {"level": "档位名", "range": [最低分, 最高分], "condition": "档位条件"}
- price_formula: 价格分计算公式（仅价格类填写，其余填 ""）
- is_subjective: 是否为主观评审项（true/false）
- evidence_or_focus: 得分抓手或需提供的佐证材料（如证书/合同/检测报告/方案重点）
- response_section: 建议应答章节（如 "3.1 总体技术方案"）
- source_quote: 原文关键句摘录
- status: 状态（固定 "pending"）""",
            },
            {
                "role": "user",
                "content": "\n\n".join(user_sections),
            },
        ]

        result = await ctx.llm.collect_json(messages=messages, temperature=0.1)
        if isinstance(result, list):
            raw_rows = result
        elif isinstance(result, dict):
            raw_rows = result.get("rows", result.get("items", result.get("scoring_points", [])))
            if not isinstance(raw_rows, list):
                raw_rows = []
        else:
            raw_rows = []

        matrix_rows: list[dict[str, Any]] = []
        for row in raw_rows:
            if not isinstance(row, dict):
                continue
            item_name = str(row.get("item") or row.get("name") or "").strip()
            criteria = str(row.get("criteria") or row.get("full_score_criteria") or row.get("description") or "").strip()
            if not item_name and not criteria:
                continue
            score_val = extract_scoring_item_score(row)
            explicit_max = _parse_explicit_score_value(row.get("max_score"))
            max_score_val = explicit_max if explicit_max > 0 else score_val
            row_entry: dict[str, Any] = {
                "seq": len(matrix_rows) + 1,
                "clause_no": str(row.get("clause_no") or row.get("clause_number") or "").strip(),
                "category": str(row.get("category") or "未分类").strip() or "未分类",
                "item": item_name or criteria[:40],
                "score": score_val,
                "max_score": max_score_val,
                "criteria": criteria,
                "score_tiers": row.get("score_tiers") if isinstance(row.get("score_tiers"), list) else [],
                "price_formula": str(row.get("price_formula") or "").strip(),
                "is_subjective": _coerce_bool(row.get("is_subjective"), default=False),
                "evidence_or_focus": str(row.get("evidence_or_focus") or row.get("evidence") or "").strip(),
                "response_section": str(row.get("response_section") or row.get("suggested_section") or "").strip(),
                "status": str(row.get("status") or "pending").strip() or "pending",
            }
            if isinstance(row.get("source"), dict):
                row_entry["source"] = dict(row["source"])
            elif row.get("source_quote"):
                row_entry["source"] = {
                    "doc_id": "",
                    "file_name": "",
                    "quote": str(row.get("source_quote") or "").strip(),
                    "line_start": None,
                    "line_end": None,
                    "line_range": None,
                    "page": None,
                    "heading": "",
                    "verified": None,
                }
            matrix_rows.append(row_entry)

        if matrix_rows and tender_text.strip():
            matrix_rows = await asyncio.to_thread(verify_items_sources, matrix_rows, tender_text)

        total_score = round(sum(row["score"] for row in matrix_rows), 2)
        category_scores: dict[str, float] = {}
        for row in matrix_rows:
            cat = row.get("category") or "未分类"
            category_scores[cat] = round(category_scores.get(cat, 0.0) + row["score"], 2)

        return SkillResult(
            success=True,
            data={
                "rows": matrix_rows,
                "total_score": total_score,
                "category_scores": category_scores,
                "row_count": len(matrix_rows),
                "source": "llm",
            },
        )
