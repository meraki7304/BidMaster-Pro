from __future__ import annotations

import re

from core.skill_engine.base import Skill, SkillContext, SkillResult
from services.check.skills._passage_matcher import (
    coerce_score,
    extract_starred_lines,
    select_relevant_passages,
)

_EXTRACT_KEYWORDS = [
    "★", "▲", "☆", "△", "※", "实质性", "强制性", "废标", "无效", "否决",
    "资格", "资质", "业绩", "注册资金", "项目经理", "社保",
    "最高限价", "预算", "控制价", "保证金", "投标有效期", "工期", "交货期", "质保期", "付款",
    "评分", "权重", "技术分", "商务分", "价格分",
]


def _dedupe_by_text(items: list[dict], text_key: str) -> list[dict]:
    out: list[dict] = []
    seen: set[str] = set()
    for item in items:
        if not isinstance(item, dict):
            continue
        txt = str(item.get(text_key) or "").strip()
        if not txt:
            continue
        norm = re.sub(r"\s+", "", txt)[:55]
        if norm in seen:
            continue
        seen.add(norm)
        out.append(item)
    return out


def _derive_scoring_weights(llm_weights: dict | None, analysis_ctx: dict) -> dict:
    """结合 LLM 结果、_key_points['scoring_points'] 与 15 维度 scoring 汇总评分权重。"""
    weights: dict[str, float] = {}
    if isinstance(llm_weights, dict):
        for k in ("commercial", "technical", "price"):
            val = coerce_score(llm_weights.get(k))
            if val > 0:
                weights[k] = round(val, 2)

    if len(weights) < 2 and isinstance(analysis_ctx, dict):
        sps = analysis_ctx.get("scoring_points") or []
        if sps:
            cat_sums = {"commercial": 0.0, "technical": 0.0, "price": 0.0}
            for sp in sps:
                cat = str(sp.get("category") or "")
                sc = coerce_score(sp.get("score", 0))
                if any(w in cat for w in ("价格", "报价")):
                    cat_sums["price"] += sc
                elif any(w in cat for w in ("商务", "资信", "业绩", "资质")):
                    cat_sums["commercial"] += sc
                else:
                    cat_sums["technical"] += sc
            for k, v in cat_sums.items():
                if v > 0 and k not in weights:
                    weights[k] = round(v, 2)

    if not weights and isinstance(analysis_ctx, dict):
        scoring_dim = (analysis_ctx.get("clean_dims") or {}).get("scoring")
        if isinstance(scoring_dim, dict):
            for src_k, dst_k in (
                ("business_weight", "commercial"),
                ("technical_weight", "technical"),
                ("price_weight", "price"),
            ):
                v = coerce_score(scoring_dim.get(src_k))
                if v > 0:
                    weights[dst_k] = round(v, 2)

    return {
        "commercial": weights.get("commercial", 0),
        "technical": weights.get("technical", 0),
        "price": weights.get("price", 0),
    }


def _merge_with_analysis_and_starred(
    result: dict,
    analysis_ctx: dict,
    starred_hits: list[dict],
) -> dict:
    """将全书确定性 ★/▲ 扫描结果及 Analysis._key_points 融合增强到提取结果中（去重且向后兼容）。"""
    mandatory_params = list(result.get("mandatory_params") or []) if isinstance(result.get("mandatory_params"), list) else []
    dq_clauses = list(result.get("disqualification_clauses") or []) if isinstance(result.get("disqualification_clauses"), list) else []
    hard_quals = list(result.get("hard_qualifications") or []) if isinstance(result.get("hard_qualifications"), list) else []
    commercial_redlines = list(result.get("commercial_redlines") or []) if isinstance(result.get("commercial_redlines"), list) else []

    # 1) 融合 _key_points
    if isinstance(analysis_ctx, dict) and analysis_ctx.get("has_analysis"):
        for mt in analysis_ctx.get("mandatory_technical") or []:
            if not isinstance(mt, dict):
                continue
            req = str(mt.get("requirement") or "").strip()
            if not req:
                continue
            mandatory_params.append({
                "id": str(mt.get("id") or ""),
                "content": req,
                "marker": str(mt.get("marker") or ("★" if "★" in req else "▲" if "▲" in req else "")),
                "category": str(mt.get("module") or "技术"),
                "clause_no": str(mt.get("clause_no") or ""),
                "evidence_required": str(mt.get("evidence_required") or ""),
            })

        for dq in analysis_ctx.get("disqualification_clauses") or []:
            if not isinstance(dq, dict):
                continue
            content = str(dq.get("content") or "").strip()
            if not content:
                continue
            dq_clauses.append({
                "id": str(dq.get("id") or ""),
                "content": content,
                "severity": str(dq.get("severity") or "critical"),
                "clause_no": str(dq.get("clause_no") or ""),
                "consequence": str(dq.get("consequence") or "废标/无效标"),
            })

        for qr in analysis_ctx.get("qualification_redlines") or []:
            if not isinstance(qr, dict):
                continue
            req = str(qr.get("requirement") or "").strip()
            if not req:
                continue
            hard_quals.append({
                "id": str(qr.get("id") or ""),
                "content": req,
                "type": str(qr.get("category") or "资质"),
                "clause_no": str(qr.get("clause_no") or ""),
                "evidence_required": str(qr.get("evidence_required") or ""),
            })

        for cc in analysis_ctx.get("commercial_contract") or []:
            if not isinstance(cc, dict):
                continue
            topic = str(cc.get("topic") or "").strip()
            value = str(cc.get("value") or "").strip()
            detail = str(cc.get("detail") or "").strip()
            if not (topic or value or detail):
                continue
            commercial_redlines.append({
                "id": str(cc.get("id") or ""),
                "topic": topic or "商务条款",
                "value": value,
                "detail": detail or value,
                "content": f"{value} {detail}".strip() if value and detail and value not in detail else (detail or value),
                "clause_no": str(cc.get("clause_no") or ""),
                "is_redline": bool(cc.get("is_redline", False)),
            })

    # 2) 全书确定性 ★/▲ 兜底，确保不遗漏任何一个带星/三角参数
    existing_norms = [
        re.sub(r"\s+", "", str(m.get("content") or ""))
        for m in mandatory_params
        if isinstance(m, dict)
    ]
    for hit in starred_hits:
        line_text = hit["line"]
        norm = re.sub(r"\s+", "", line_text)
        if any(e and (e[:30] in norm or norm[:30] in e) for e in existing_norms):
            continue
        mandatory_params.append({
            "id": "",
            "content": line_text,
            "marker": hit["marker"],
            "category": "技术",
            "clause_no": hit.get("section") or f"第{hit['line_no']}行",
            "evidence_required": "",
        })
        existing_norms.append(norm)

    # 3) 去重并补全顺序编号与标准字段
    mandatory_params = _dedupe_by_text(mandatory_params, "content")
    for idx, m in enumerate(mandatory_params, start=1):
        m["id"] = str(m.get("id") or f"MP-{idx:03d}")
        m.setdefault("marker", "★" if "★" in str(m.get("content", "")) else ("▲" if "▲" in str(m.get("content", "")) else ""))
        m.setdefault("category", "技术")
        m.setdefault("clause_no", "")
        m.setdefault("evidence_required", "")

    dq_clauses = _dedupe_by_text(dq_clauses, "content")
    for idx, d in enumerate(dq_clauses, start=1):
        d["id"] = str(d.get("id") or f"DQ-{idx:03d}")
        d.setdefault("severity", "critical")
        d.setdefault("clause_no", "")
        d.setdefault("consequence", "废标/无效标")

    hard_quals = _dedupe_by_text(hard_quals, "content")
    for idx, h in enumerate(hard_quals, start=1):
        h["id"] = str(h.get("id") or f"HQ-{idx:03d}")
        h.setdefault("type", "资质")
        h.setdefault("clause_no", "")
        h.setdefault("evidence_required", "")

    commercial_redlines = _dedupe_by_text(commercial_redlines, "content")
    for idx, c in enumerate(commercial_redlines, start=1):
        c["id"] = str(c.get("id") or f"CR-{idx:03d}")
        c.setdefault("topic", "商务条款")
        c.setdefault("value", "")
        c.setdefault("detail", c.get("content", ""))
        c.setdefault("clause_no", "")
        c.setdefault("is_redline", True)

    return {
        "mandatory_params": mandatory_params,
        "disqualification_clauses": dq_clauses,
        "hard_qualifications": hard_quals,
        "commercial_redlines": commercial_redlines,
        "scoring_weights": _derive_scoring_weights(result.get("scoring_weights"), analysis_ctx),
    }


class MandatoryReqExtractSkill(Skill):
    name = "mandatory_req_extract"
    description = "实质性要求自动提取"
    category = "generate"
    version = "2.0.0"
    triggers = ["实质性要求", "强制性参数", "废标红线"]

    async def execute(self, ctx: SkillContext) -> SkillResult:
        document_text = ctx.parameters.get("document_text", "")
        analysis_ctx = ctx.parameters.get("analysis_context") or {}
        if not document_text:
            return SkillResult(success=False, error="文档内容为空")

        starred_hits = extract_starred_lines(document_text, context_lines=1)
        focused_text = select_relevant_passages(
            document_text,
            keywords=_EXTRACT_KEYWORDS,
            budget=24000,
            include_starred=True,
        )

        starred_hint = ""
        if starred_hits:
            hint_lines = [
                f"- ({h['section'] or '第' + str(h['line_no']) + '行'}) {h['line']}"
                for h in starred_hits[:45]
            ]
            starred_hint = f"\n\n【全书确定性扫描出的 ★/▲ 条款参考（共{len(starred_hits)}条）】\n" + "\n".join(hint_lines)

        messages = [
            {
                "role": "system",
                "content": """你是招投标实质性要求提取专家。请从招标文件全书召回内容中完整提取所有实质性要求、强制性条款与商务红线。
必须覆盖：
1. 所有 ★/▲ 标记的强制性及重要技术/服务参数（含条款号与佐证材料要求）
2. 废标红线条款（不满足即废标、无效标或否决投标的条件）
3. 硬性资质与资格门槛要求（资质等级、业绩、注册金、人员社保等）
4. 商务与合同硬红线（预算/最高限价、保证金、投标有效期、工期/交货期、质保期、付款方式）
5. 评分细则权重（商务分/技术分/价格分）

返回JSON:
{
  "mandatory_params": [
    {"id": "MP-001", "content": "具体参数描述", "marker": "★/▲", "category": "技术/商务/资质", "clause_no": "条款号", "evidence_required": "所需证明材料"}
  ],
  "disqualification_clauses": [
    {"id": "DQ-001", "content": "废标条款描述", "severity": "critical/warning", "clause_no": "条款号", "consequence": "不满足后果"}
  ],
  "hard_qualifications": [
    {"id": "HQ-001", "content": "资质要求描述", "type": "等级/注册资金/业绩/人员", "clause_no": "条款号", "evidence_required": "所需证明材料"}
  ],
  "commercial_redlines": [
    {"id": "CR-001", "topic": "最高限价/保证金/工期/质保期/付款方式", "value": "核心指标值", "content": "具体硬性规则说明", "clause_no": "条款号", "is_redline": true}
  ],
  "scoring_weights": {
    "commercial": 30,
    "technical": 50,
    "price": 20
  }
}""",
            },
            {
                "role": "user",
                "content": f"招标文件（全书智能召回，含全部★/▲上下文）：\n{focused_text}{starred_hint}",
            },
        ]

        raw_result = await ctx.llm.collect_json(messages=messages, temperature=0.1)
        llm_data = raw_result if isinstance(raw_result, dict) else {}
        merged = _merge_with_analysis_and_starred(llm_data, analysis_ctx, starred_hits)

        mandatory_count = len(merged["mandatory_params"])
        disqualification_count = len(merged["disqualification_clauses"])
        commercial_count = len(merged["commercial_redlines"])

        warnings = [
            f"提取到{mandatory_count}项强制/重要参数",
            f"提取到{disqualification_count}条废标红线",
        ]
        if commercial_count:
            warnings.append(f"提取到{commercial_count}条商务与合同红线")

        return SkillResult(
            success=True,
            data=merged,
            warnings=warnings,
        )
