from __future__ import annotations

import json
import re
from typing import Any

from core.skill_engine.base import Skill, SkillContext, SkillResult


def coerce_score(value: Any) -> float:
    """把分值安全转换为数字；兼容 "10"、"10分"、"10.5 分" 等字符串。"""
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return float(value)
    if isinstance(value, str):
        m = re.search(r"\d+(?:\.\d+)?", value)
        if m:
            return float(m.group())
    return 0.0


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
            rows.append({
                "category": item.get("category", ""),
                "item": str(name).strip(),
                "score": coerce_score(item.get("score", item.get("max_score", 0))),
                "criteria": item.get("description") or item.get("criteria") or "",
            })
        elif isinstance(item, str) and item.strip():
            rows.append({"category": "", "item": item.strip(), "score": 0.0, "criteria": ""})

    if not rows:
        return {}

    total_score = sum(r["score"] for r in rows)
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


class ScoringMatrixSkill(Skill):
    name = "scoring_matrix"
    description = "构建评分矩阵"
    category = "interpret"
    version = "1.0.0"
    triggers = ["评分矩阵", "评分标准"]

    async def execute(self, ctx: SkillContext) -> SkillResult:
        scoring_data = ctx.parameters.get("scoring_data", {})
        if not scoring_data:
            return SkillResult(success=False, error="评分数据为空")

        messages = [
            {
                "role": "system",
                "content": """你是招标文件评分矩阵构建专家。
将评分标准转换为结构化矩阵，每个评分项一行。
返回JSON数组，每项包含：
- seq: 序号
- category: 类别(商务/技术/价格)
- item: 评分项名称
- score: 分值
- criteria: 评分标准描述
- response_section: 建议应答章节(如"3.1技术方案")
- status: 状态(pending)""",
            },
            {
                "role": "user",
                "content": f"评分标准数据：\n{json.dumps(scoring_data, ensure_ascii=False)}",
            },
        ]

        result = await ctx.llm.collect_json(messages=messages, temperature=0.1)
        if isinstance(result, list):
            matrix_rows = result
        elif isinstance(result, dict):
            matrix_rows = result.get("rows", result.get("items", []))
            if not isinstance(matrix_rows, list):
                matrix_rows = []
        else:
            matrix_rows = []

        for row in matrix_rows:
            if isinstance(row, dict):
                row["score"] = coerce_score(row.get("score", row.get("weight", 0)))

        total_score = sum(row.get("score", 0) for row in matrix_rows)
        category_scores = {}
        for row in matrix_rows:
            cat = row.get("category", "未分类")
            category_scores[cat] = category_scores.get(cat, 0) + row.get("score", 0)

        return SkillResult(
            success=True,
            data={
                "rows": matrix_rows,
                "total_score": total_score,
                "category_scores": category_scores,
                "row_count": len(matrix_rows),
            },
        )
