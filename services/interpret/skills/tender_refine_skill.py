"""招标解读按用户建议定向补充/增量修正技能。"""
from __future__ import annotations

import asyncio
import copy
import json
import logging
from typing import Any, Sequence

from core.doc_engine.tender_locator import format_multi_doc_tender_text
from core.skill_engine.base import Skill, SkillContext, SkillResult
from services.interpret.persistence import has_valid_key_points
from services.interpret.skills.key_points_skill import (
    KEY_POINT_CATEGORIES,
    _norm_compare_text,
    _normalize_severity,
    build_risk_flags_from_key_points,
    compute_key_points_summary,
    detect_declared_total_score,
    merge_key_points,
    normalize_key_points,
    verify_items_sources,
    verify_quotes,
)
from services.interpret.skills.scoring_matrix_skill import (
    build_matrix_from_dimensions,
    build_matrix_from_key_points,
    coerce_score,
)
from services.interpret.skills.tender_interpret_skill import (
    DIMENSIONS,
    _normalize_dimension,
)
from services.interpret.skills.tender_qa_skill import (
    _normalize_documents_input,
    retrieve_relevant_passages,
)

logger = logging.getLogger(__name__)

_DIMENSIONS_BY_ID: dict[str, dict[str, Any]] = {d["id"]: d for d in DIMENSIONS}
_DIMENSION_NAME_TO_ID: dict[str, str] = {d["name"]: d["id"] for d in DIMENSIONS}
_EXTRA_DIMENSION_ALIASES: dict[str, str] = {
    "评分": "scoring",
    "评分表": "scoring",
    "评分标准": "scoring",
    "评分矩阵": "scoring",
    "scoring_matrix": "scoring",
    "加分项": "scoring",
    "资格": "qualification",
    "资质": "qualification",
    "废标": "disqualification",
    "红线": "disqualification",
    "实质性": "disqualification",
    "技术": "technical",
    "技术参数": "technical",
    "商务": "commercial",
    "业绩": "commercial",
    "合同": "contract",
    "付款": "contract",
    "质保": "contract",
    "质保期": "contract",
    "风险": "risk",
    "risk_flags": "risk",
    "控标": "risk",
    "排他": "risk",
    "保证金": "deposit",
    "开标": "opening",
    "递交": "opening",
    "封装": "opening",
    "评标": "evaluation",
    "时间": "timeline",
    "联系人": "contacts",
    "甲方": "buyer_info",
    "采购人": "buyer_info",
    "项目概况": "project_info",
    "预算": "project_info",
    "竞争": "competition",
}

_FEEDBACK_TO_DIM_TRIGGERS: tuple[tuple[tuple[str, ...], tuple[str, ...]], ...] = (
    (("评分", "加分", "扣分", "分值", "权重", "打分", "评标办法"), ("scoring", "commercial")),
    (("业绩", "案例", "财务", "信誉", "商务分"), ("commercial", "scoring")),
    (("资格", "资质", "联合体", "营业执照", "社保", "项目经理", "人员"), ("qualification", "disqualification")),
    (("废标", "红线", "无效标", "否决", "实质性", "★"), ("disqualification", "qualification", "technical")),
    (("技术", "参数", "性能", "规格", "▲", "检测报告", "标准"), ("technical",)),
    (("付款", "质保", "保修", "违约", "工期", "交货", "验收", "合同", "商务条款"), ("contract", "commercial")),
    (("风险", "排他", "倾向", "质疑", "澄清", "控标", "矛盾"), ("risk",)),
    (("保证金", "保函"), ("deposit",)),
    (("开标", "密封", "递交", "正本", "副本", "签字", "盖章", "电子标"), ("opening",)),
    (("时间", "截止", "日期", "节点", "答疑"), ("timeline",)),
    (("联系人", "电话", "代理机构"), ("contacts", "buyer_info")),
    (("预算", "限价", "编号", "标段", "包号", "项目信息"), ("project_info",)),
)


def normalize_focus_dimensions(
    focus_dimensions: Sequence[str] | None,
    feedback: str = "",
) -> list[str]:
    """将用户勾选或传入的 focus_dimensions 规范化为标准维度 ID 列表，为空时按建议内容自动推断。"""
    resolved: list[str] = []
    seen: set[str] = set()

    def _add(dim_id: str) -> None:
        if dim_id in _DIMENSIONS_BY_ID and dim_id not in seen:
            seen.add(dim_id)
            resolved.append(dim_id)

    for raw in focus_dimensions or []:
        tok = str(raw or "").strip()
        if not tok:
            continue
        low = tok.lower()
        if low in _DIMENSIONS_BY_ID:
            _add(low)
            continue
        if tok in _DIMENSION_NAME_TO_ID:
            _add(_DIMENSION_NAME_TO_ID[tok])
            continue
        if tok in _EXTRA_DIMENSION_ALIASES:
            _add(_EXTRA_DIMENSION_ALIASES[tok])
            continue
        if low in _EXTRA_DIMENSION_ALIASES:
            _add(_EXTRA_DIMENSION_ALIASES[low])
            continue
        for alias, target_id in _EXTRA_DIMENSION_ALIASES.items():
            if alias in tok:
                _add(target_id)

    if not resolved and feedback:
        for triggers, dim_ids in _FEEDBACK_TO_DIM_TRIGGERS:
            if any(tr in feedback for tr in triggers):
                for did in dim_ids:
                    _add(did)

    return resolved


def _is_empty_val(val: Any) -> bool:
    return val is None or val == "" or val == [] or val == {}


def _merge_refined_dimensions(
    baseline_dims: dict[str, Any],
    patch_dims: dict[str, Any],
) -> tuple[dict[str, Any], list[str]]:
    """增量合并维度修正：仅更新 patch_dims 涉及的非空维度/字段，完整保留所有未提及维度。"""
    merged: dict[str, Any] = {
        k: copy.deepcopy(v)
        for k, v in (baseline_dims or {}).items()
        if not str(k).startswith("_") and isinstance(v, dict) and "error" not in v
    }
    updated_ids: list[str] = []

    if not isinstance(patch_dims, dict):
        return merged, updated_ids

    for raw_dim_id, raw_val in patch_dims.items():
        if str(raw_dim_id).startswith("_") or not isinstance(raw_val, dict) or "error" in raw_val:
            continue
        dim_id = str(raw_dim_id).strip()
        if dim_id not in _DIMENSIONS_BY_ID:
            mapped = _DIMENSION_NAME_TO_ID.get(dim_id) or _EXTRA_DIMENSION_ALIASES.get(dim_id)
            if mapped:
                dim_id = mapped
            elif dim_id.lower() in _DIMENSIONS_BY_ID:
                dim_id = dim_id.lower()

        norm_patch = _normalize_dimension(dim_id, raw_val)
        if not isinstance(norm_patch, dict) or "error" in norm_patch:
            continue

        non_empty_patch = {k: v for k, v in norm_patch.items() if not _is_empty_val(v)}
        if not non_empty_patch:
            continue

        base_entry = copy.deepcopy(merged.get(dim_id)) if isinstance(merged.get(dim_id), dict) else {}
        changed = False
        for field_k, field_v in non_empty_patch.items():
            if base_entry.get(field_k) != field_v:
                base_entry[field_k] = field_v
                changed = True

        merged[dim_id] = base_entry
        if changed and dim_id not in updated_ids:
            updated_ids.append(dim_id)

    return merged, updated_ids


def _normalize_matrix_row(row: dict[str, Any], seq: int) -> dict[str, Any] | None:
    item_name = str(row.get("item") or row.get("name") or "").strip()
    criteria = str(
        row.get("criteria") or row.get("full_score_criteria") or row.get("description") or ""
    ).strip()
    if not item_name and not criteria:
        return None
    if not item_name:
        item_name = criteria[:40]
    score_val = round(coerce_score(row.get("score", row.get("max_score", 0))), 2)
    max_score_val = round(coerce_score(row.get("max_score", score_val)), 2) or score_val
    entry: dict[str, Any] = {
        "seq": seq,
        "clause_no": str(row.get("clause_no") or row.get("clause_number") or "").strip(),
        "category": str(row.get("category") or "未分类").strip() or "未分类",
        "item": item_name,
        "score": score_val,
        "max_score": max_score_val,
        "criteria": criteria,
        "response_section": str(
            row.get("response_section") or row.get("suggested_section") or ""
        ).strip(),
        "evidence_or_focus": str(
            row.get("evidence_or_focus") or row.get("evidence") or ""
        ).strip(),
        "status": str(row.get("status") or "pending").strip() or "pending",
    }
    if isinstance(row.get("score_tiers"), list):
        entry["score_tiers"] = list(row["score_tiers"])
    if row.get("price_formula") is not None:
        entry["price_formula"] = str(row.get("price_formula") or "")
    if "is_subjective" in row:
        entry["is_subjective"] = bool(row["is_subjective"])
    if isinstance(row.get("source"), dict):
        entry["source"] = dict(row["source"])
    return entry


def _finalize_scoring_matrix(rows: list[dict[str, Any]], source: str = "refined") -> dict[str, Any]:
    reindexed: list[dict[str, Any]] = []
    for idx, row in enumerate(rows, 1):
        copied = dict(row)
        copied["seq"] = idx
        reindexed.append(copied)
    total_score = round(sum(float(r.get("score") or 0.0) for r in reindexed), 2)
    category_scores: dict[str, float] = {}
    for r in reindexed:
        cat = str(r.get("category") or "未分类").strip() or "未分类"
        category_scores[cat] = round(category_scores.get(cat, 0.0) + float(r.get("score") or 0.0), 2)
    return {
        "rows": reindexed,
        "total_score": total_score,
        "category_scores": category_scores,
        "row_count": len(reindexed),
        "source": source,
    }


def _merge_scoring_matrix(
    baseline_matrix: dict[str, Any] | None,
    patch_rows: Sequence[dict[str, Any]],
    *,
    mode: str = "merge",
) -> dict[str, Any]:
    norm_patch: list[dict[str, Any]] = []
    for idx, raw in enumerate(patch_rows, 1):
        if isinstance(raw, dict):
            row = _normalize_matrix_row(raw, idx)
            if row:
                norm_patch.append(row)

    if not norm_patch:
        return copy.deepcopy(baseline_matrix) if isinstance(baseline_matrix, dict) else {}

    if mode == "replace":
        return _finalize_scoring_matrix(norm_patch, source="refined")

    base_rows = (
        [dict(r) for r in baseline_matrix.get("rows", []) if isinstance(r, dict)]
        if isinstance(baseline_matrix, dict)
        else []
    )
    if not base_rows:
        return _finalize_scoring_matrix(norm_patch, source="refined")

    # 按规范化评分项名匹配：同名项原地更新，新增项追加在末尾
    key_to_idx: dict[str, int] = {}
    for idx, row in enumerate(base_rows):
        key = _norm_compare_text(str(row.get("item") or ""))
        if key:
            key_to_idx[key] = idx

    for new_row in norm_patch:
        key = _norm_compare_text(str(new_row.get("item") or ""))
        matched_idx = key_to_idx.get(key) if key else None
        if matched_idx is None and key and len(key) >= 4:
            for existing_key, existing_idx in key_to_idx.items():
                if len(existing_key) >= 4 and (key in existing_key or existing_key in key):
                    matched_idx = existing_idx
                    break
        if matched_idx is not None:
            merged_row = dict(base_rows[matched_idx])
            for k, v in new_row.items():
                if k == "seq":
                    continue
                if not _is_empty_val(v) or k in ("score", "max_score"):
                    if k in ("score", "max_score") and v == 0 and merged_row.get(k):
                        continue
                    merged_row[k] = v
            base_rows[matched_idx] = merged_row
        else:
            key_to_idx[key] = len(base_rows)
            base_rows.append(new_row)

    return _finalize_scoring_matrix(base_rows, source="refined")


def _finalize_risk_flags(
    risks: list[dict[str, Any]],
    recommendations: list[str] | None = None,
    *,
    source: str = "refined",
) -> dict[str, Any]:
    by_severity = {"critical": 0, "high": 0, "medium": 0, "low": 0}
    cleaned: list[dict[str, Any]] = []
    recs: list[str] = list(recommendations or [])

    for idx, r in enumerate(risks, 1):
        if not isinstance(r, dict):
            continue
        title = str(r.get("title") or r.get("category") or f"风险项 {idx}").strip()
        content = str(r.get("content") or r.get("clause_content") or "").strip()
        if not title and not content:
            continue
        sev = _normalize_severity(r.get("severity"))
        by_severity[sev] = by_severity.get(sev, 0) + 1
        suggestion = str(r.get("suggestion") or r.get("action_suggestion") or "").strip()
        risk_entry: dict[str, Any] = {
            "id": str(r.get("id") or f"RF-{idx:03d}"),
            "category": str(r.get("category") or "compliance").strip() or "compliance",
            "title": title,
            "content": content,
            "location": str(r.get("location") or r.get("clause_no") or "").strip(),
            "severity": sev,
            "analysis": str(r.get("analysis") or "").strip(),
            "legal_basis": str(r.get("legal_basis") or "").strip(),
            "suggestion": suggestion,
            "negotiation_points": str(r.get("negotiation_points") or suggestion).strip(),
        }
        if isinstance(r.get("source"), dict):
            risk_entry["source"] = dict(r["source"])
        cleaned.append(risk_entry)
        if suggestion and suggestion not in recs:
            recs.append(suggestion)

    if not cleaned:
        return {}

    overall = (
        "critical"
        if by_severity["critical"] > 0
        else "high"
        if by_severity["high"] > 0
        else "medium"
        if by_severity["medium"] > 0
        else "low"
    )
    return {
        "total_risks": len(cleaned),
        "by_severity": by_severity,
        "risks": cleaned,
        "overall_risk_level": overall,
        "has_critical_risks": (by_severity["critical"] + by_severity["high"]) > 0,
        "actionable_recommendations": recs[:10],
        "source": source,
    }


def _merge_risk_flags(
    baseline_risks: dict[str, Any] | None,
    patch_risk_flags: dict[str, Any] | None,
    *,
    mode: str = "merge",
) -> dict[str, Any]:
    if not isinstance(patch_risk_flags, dict) or not isinstance(patch_risk_flags.get("risks"), list):
        return copy.deepcopy(baseline_risks) if isinstance(baseline_risks, dict) else {}
    patch_list = [r for r in patch_risk_flags["risks"] if isinstance(r, dict)]
    if not patch_list:
        return copy.deepcopy(baseline_risks) if isinstance(baseline_risks, dict) else {}

    patch_recs = (
        [str(x).strip() for x in patch_risk_flags.get("actionable_recommendations", []) if str(x).strip()]
        if isinstance(patch_risk_flags.get("actionable_recommendations"), list)
        else []
    )
    if mode == "replace":
        return _finalize_risk_flags(patch_list, patch_recs, source="refined")

    base_list = (
        [dict(r) for r in baseline_risks.get("risks", []) if isinstance(r, dict)]
        if isinstance(baseline_risks, dict)
        else []
    )
    base_recs = (
        [str(x).strip() for x in baseline_risks.get("actionable_recommendations", []) if str(x).strip()]
        if isinstance(baseline_risks, dict) and isinstance(baseline_risks.get("actionable_recommendations"), list)
        else []
    )

    seen_fps: dict[str, int] = {}
    for idx, r in enumerate(base_list):
        fp = _norm_compare_text(f"{r.get('title', '')}{r.get('content', '')}")
        if fp:
            seen_fps[fp] = idx

    for nr in patch_list:
        fp = _norm_compare_text(f"{nr.get('title', '')}{nr.get('content', '')}")
        if fp and fp in seen_fps:
            base_list[seen_fps[fp]] = {**base_list[seen_fps[fp]], **nr}
        else:
            if fp:
                seen_fps[fp] = len(base_list)
            base_list.append(nr)

    merged_recs = list(dict.fromkeys(patch_recs + base_recs))
    return _finalize_risk_flags(base_list, merged_recs, source="refined")


def _compact_baseline_for_prompt(
    dimensions: dict[str, Any],
    key_points: dict[str, Any] | None,
    scoring_matrix: dict[str, Any] | None,
    risk_flags: dict[str, Any] | None,
    focus_dims: list[str],
) -> str:
    """将当前已有解读结果序列化为清晰基线（重点维度完整展示，其余维度精简展示防超上下文）。"""
    focus_set = set(focus_dims)
    dims_view: dict[str, Any] = {}
    for dim_id, val in (dimensions or {}).items():
        if str(dim_id).startswith("_") or not isinstance(val, dict):
            continue
        if not focus_set or dim_id in focus_set:
            dims_view[dim_id] = val
        else:
            # 未聚焦维度提供精简预览，提示模型保持原样
            dims_view[dim_id] = {k: (str(v)[:120] if isinstance(v, str) else v) for k, v in list(val.items())[:5]}

    payload: dict[str, Any] = {"dimensions": dims_view}
    if isinstance(key_points, dict) and has_valid_key_points(key_points):
        kp_view: dict[str, Any] = {}
        for cat in KEY_POINT_CATEGORIES:
            items = key_points.get(cat)
            if isinstance(items, list) and items:
                kp_view[cat] = items[:80]
        payload["key_points"] = kp_view
    if isinstance(scoring_matrix, dict) and isinstance(scoring_matrix.get("rows"), list) and scoring_matrix["rows"]:
        payload["scoring_matrix"] = {
            "total_score": scoring_matrix.get("total_score", 0),
            "rows": scoring_matrix["rows"][:100],
        }
    if isinstance(risk_flags, dict) and isinstance(risk_flags.get("risks"), list) and risk_flags["risks"]:
        payload["risk_flags"] = {"risks": risk_flags["risks"][:60]}

    raw = json.dumps(payload, ensure_ascii=False)
    if len(raw) > 32000:
        return raw[:32000] + "...(已截断)"
    return raw


class TenderRefineSkill(Skill):
    name = "tender_refine"
    description = "按用户修改意见定向补充/修正招标解读结果（保留未提及维度）"
    category = "interpret"
    version = "1.0.0"
    triggers = ["定向重解", "按建议补充解读", "修正解读"]

    async def execute(self, ctx: SkillContext) -> SkillResult:
        feedback = str(ctx.parameters.get("feedback") or ctx.parameters.get("instruction") or "").strip()
        if not feedback:
            return SkillResult(success=False, error="请提供修改建议或补充解读要求")

        documents = ctx.parameters.get("documents")
        document_text = str(ctx.parameters.get("document_text") or "")
        docs = _normalize_documents_input(documents, document_text)
        if not docs:
            return SkillResult(success=False, error="请先解析招标文件")
        combined_text = format_multi_doc_tender_text([
            {
                "doc_id": d.get("doc_id") or "",
                "file_name": d["doc_name"],
                "text": d["content"],
            }
            for d in docs
        ])

        baseline_dims = ctx.parameters.get("baseline_dimensions") or {}
        baseline_kp = ctx.parameters.get("baseline_key_points")
        baseline_matrix = ctx.parameters.get("baseline_scoring_matrix")
        baseline_risks = ctx.parameters.get("baseline_risk_flags")
        sections = ctx.parameters.get("sections")
        raw_focus = ctx.parameters.get("focus_dimensions") or []
        cancel_event = ctx.parameters.get("cancel_event")

        if cancel_event is not None and cancel_event.is_set():
            raise asyncio.CancelledError("任务已取消")

        focus_dims = normalize_focus_dimensions(raw_focus, feedback)

        # 构造联合检索词（用户建议 + 聚焦维度中文名）
        focus_names = [_DIMENSIONS_BY_ID[d]["name"] for d in focus_dims if d in _DIMENSIONS_BY_ID]
        retrieval_query = f"{feedback} {' '.join(focus_names)}".strip()
        passages = await asyncio.to_thread(
            retrieve_relevant_passages,
            docs,
            retrieval_query,
            sections=sections,
            budget=32000,
            max_chunks=16,
        )

        if cancel_event is not None and cancel_event.is_set():
            raise asyncio.CancelledError("任务已取消")

        passage_text = "\n\n---\n\n".join(
            f"【原文片段 {idx} | {p['section_or_doc']}】\n{p['text']}"
            for idx, p in enumerate(passages, 1)
        )
        baseline_json = _compact_baseline_for_prompt(
            baseline_dims,
            baseline_kp,
            baseline_matrix,
            baseline_risks,
            focus_dims,
        )

        schema_guide_dims = focus_dims if focus_dims else ["scoring", "qualification", "disqualification", "contract", "technical", "commercial", "risk"]
        schema_lines = [
            f'- "{did}" ({_DIMENSIONS_BY_ID[did]["name"]}): '
            + ", ".join(f"{fk}({fv})" for fk, fv in _DIMENSIONS_BY_ID[did]["schema"].items())
            for did in schema_guide_dims
            if did in _DIMENSIONS_BY_ID
        ]

        system_prompt = (
            "你是资深招投标解读专家，正在根据用户的定向修改建议，对已有招标解读结果执行**增量修正与补充**。\n"
            "必须严格遵守以下规则：\n"
            "1. **仅修改或补充用户意见直接涉及的维度、重点条款、评分项或风险项**，严禁删改或清空用户未提及的已有正确维度。\n"
            "2. 所有补充和修正内容必须严格来源于下方【招标文件相关原文片段】，保留精确数字、分值、条款号与证明材料名称，严禁编造。\n"
            "3. updated_dimensions 中只放本次需要补充或修正的维度（键名为英文 snake_case 维度 ID，字段名必须遵循对应 Schema）。\n"
            "4. 若用户意见涉及重点条款（★/▲参数、资格红线、评分得分点、商务合同、递交要求、风险澄清），在 key_points_patch 中输出对应分类的补充/修正条目数组。\n"
            "5. 若用户意见涉及评分细则或加分项，在 scoring_matrix_rows 中输出补充或修正后的评分矩阵行（每行含 clause_no, category, item, score, criteria, evidence_or_focus, response_section）。\n"
            "6. 若用户意见涉及风险/排他条款，在 risk_flags.risks 中输出补充或修正后的风险条目。\n"
            "7. 必须输出严格 JSON 对象，结构如下：\n"
            "{\n"
            '  "summary": "简明概括本次按建议补充/修正了哪些内容（1-2句话）",\n'
            '  "updated_dimensions": {\n'
            '    "<dimension_id>": { "<field>": "修正或补充后的值" }\n'
            "  },\n"
            '  "key_points_mode": "merge",\n'
            '  "key_points_patch": {\n'
            '    "mandatory_technical": [],\n'
            '    "qualification_redlines": [],\n'
            '    "scoring_points": [],\n'
            '    "commercial_contract": [],\n'
            '    "submission_format": [],\n'
            '    "risk_clarification": []\n'
            "  },\n"
            '  "scoring_matrix_mode": "merge",\n'
            '  "scoring_matrix_rows": [],\n'
            '  "risk_flags_mode": "merge",\n'
            '  "risk_flags": null\n'
            "}\n\n"
            "相关维度 Schema 参考：\n"
            + "\n".join(schema_lines)
        )

        focus_label = (
            "、".join(f"{_DIMENSIONS_BY_ID[d]['name']}({d})" for d in focus_dims if d in _DIMENSIONS_BY_ID)
            if focus_dims
            else "自动按建议内容识别"
        )
        user_prompt = (
            f"【用户修改建议】\n{feedback}\n\n"
            f"【关注维度】\n{focus_label}\n\n"
            f"【当前已有解读基线】\n{baseline_json}\n\n"
            f"【招标文件相关原文片段】\n{passage_text}\n\n"
            "请依据招标文件原文按用户建议完成定向增量修正，输出严格 JSON。"
        )

        raw_res = await ctx.llm.collect_json(
            messages=[
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt},
            ],
            temperature=0.0,
        )

        if cancel_event is not None and cancel_event.is_set():
            raise asyncio.CancelledError("任务已取消")

        if not isinstance(raw_res, dict):
            return SkillResult(success=False, error="模型未返回有效的定向修正 JSON 结构")

        # 1) 维度增量合并（完整保留用户未提及维度）
        raw_dim_patch = raw_res.get("updated_dimensions")
        if not isinstance(raw_dim_patch, dict):
            raw_dim_patch = raw_res.get("dimensions") if isinstance(raw_res.get("dimensions"), dict) else {}
        merged_dims, updated_dim_ids = _merge_refined_dimensions(baseline_dims, raw_dim_patch)

        changed_sections: list[str] = []
        if updated_dim_ids:
            changed_sections.append("dimensions")

        # 2) 重点提炼增量合并 / 指定类替换
        raw_kp_patch = raw_res.get("key_points_patch")
        if not isinstance(raw_kp_patch, dict):
            raw_kp_patch = raw_res.get("key_points") if isinstance(raw_res.get("key_points"), dict) else None
        kp_mode = str(raw_res.get("key_points_mode") or "merge").strip().lower()

        merged_kp: dict[str, Any] | None = (
            copy.deepcopy(baseline_kp)
            if isinstance(baseline_kp, dict) and has_valid_key_points(baseline_kp)
            else None
        )
        kp_updated_categories: list[str] = []

        if isinstance(raw_kp_patch, dict) and has_valid_key_points(raw_kp_patch):
            norm_patch_kp = normalize_key_points(raw_kp_patch)
            kp_updated_categories = [
                cat for cat in KEY_POINT_CATEGORIES if norm_patch_kp.get(cat)
            ]
            if kp_mode == "replace_categories" and merged_kp is not None:
                replaced_kp = copy.deepcopy(merged_kp)
                for cat in kp_updated_categories:
                    replaced_kp[cat] = norm_patch_kp[cat]
                declared_score = detect_declared_total_score(combined_text)
                replaced_kp["summary"] = compute_key_points_summary(
                    replaced_kp, declared_total_score=declared_score
                )
                merged_kp = replaced_kp
            else:
                merged_kp = merge_key_points(merged_kp, norm_patch_kp)

            if merged_kp and combined_text:
                merged_kp = await asyncio.to_thread(verify_quotes, merged_kp, combined_text)
                declared_score = detect_declared_total_score(combined_text)
                merged_kp["summary"] = compute_key_points_summary(
                    merged_kp, declared_total_score=declared_score
                )
            if kp_updated_categories:
                changed_sections.append("key_points")

        # 3) 评分矩阵增量修正
        sm_mode = str(raw_res.get("scoring_matrix_mode") or "merge").strip().lower()
        raw_sm_rows = raw_res.get("scoring_matrix_rows")
        if not isinstance(raw_sm_rows, list):
            raw_sm_obj = raw_res.get("scoring_matrix")
            if isinstance(raw_sm_obj, dict) and isinstance(raw_sm_obj.get("rows"), list):
                raw_sm_rows = raw_sm_obj["rows"]
            else:
                raw_sm_rows = []

        merged_matrix: dict[str, Any] = (
            copy.deepcopy(baseline_matrix) if isinstance(baseline_matrix, dict) else {}
        )
        if raw_sm_rows:
            merged_matrix = _merge_scoring_matrix(baseline_matrix, raw_sm_rows, mode=sm_mode)
            changed_sections.append("scoring_matrix")
        elif "scoring_points" in kp_updated_categories and merged_kp:
            derived_from_kp = build_matrix_from_key_points(merged_kp)
            if derived_from_kp and derived_from_kp.get("rows"):
                merged_matrix = _merge_scoring_matrix(
                    baseline_matrix,
                    derived_from_kp["rows"],
                    mode="replace" if kp_mode == "replace_categories" else "merge",
                )
                changed_sections.append("scoring_matrix")
        elif "scoring" in updated_dim_ids:
            derived_from_dim = build_matrix_from_dimensions({"scoring": merged_dims.get("scoring", {})})
            if derived_from_dim and derived_from_dim.get("rows"):
                merged_matrix = _merge_scoring_matrix(baseline_matrix, derived_from_dim["rows"], mode="merge")
                changed_sections.append("scoring_matrix")

        # 4) 风险预警增量修正
        rf_mode = str(raw_res.get("risk_flags_mode") or "merge").strip().lower()
        raw_rf = raw_res.get("risk_flags")
        merged_risks: dict[str, Any] = (
            copy.deepcopy(baseline_risks) if isinstance(baseline_risks, dict) else {}
        )
        if isinstance(raw_rf, dict) and isinstance(raw_rf.get("risks"), list) and raw_rf["risks"]:
            merged_risks = _merge_risk_flags(baseline_risks, raw_rf, mode=rf_mode)
            changed_sections.append("risk_flags")
        elif "risk_clarification" in kp_updated_categories and merged_kp:
            derived_rf = build_risk_flags_from_key_points(merged_kp)
            if derived_rf and derived_rf.get("risks"):
                merged_risks = _merge_risk_flags(baseline_risks, derived_rf, mode="merge")
                changed_sections.append("risk_flags")

        if combined_text:
            if "scoring_matrix" in changed_sections and isinstance(merged_matrix.get("rows"), list) and merged_matrix["rows"]:
                merged_matrix["rows"] = await asyncio.to_thread(verify_items_sources, merged_matrix["rows"], combined_text)
            if "risk_flags" in changed_sections and isinstance(merged_risks.get("risks"), list) and merged_risks["risks"]:
                merged_risks["risks"] = await asyncio.to_thread(verify_items_sources, merged_risks["risks"], combined_text)

        refine_summary = str(raw_res.get("summary") or "").strip()
        if not refine_summary:
            if updated_dim_ids:
                dim_labels = "、".join(_DIMENSIONS_BY_ID.get(d, {}).get("name", d) for d in updated_dim_ids)
                refine_summary = f"已按建议定向更新 {dim_labels} 等解读内容"
            elif changed_sections:
                refine_summary = "已按建议定向补充并更新对应解读内容"
            else:
                refine_summary = "已完成定向复核，原有解读已覆盖建议要点"

        return SkillResult(
            success=True,
            data={
                "summary": refine_summary,
                "updated_dimensions": updated_dim_ids,
                "focus_dimensions": focus_dims,
                "changed_sections": changed_sections,
                "dimensions": merged_dims,
                "key_points": merged_kp,
                "scoring_matrix": merged_matrix,
                "risk_flags": merged_risks,
            },
        )
