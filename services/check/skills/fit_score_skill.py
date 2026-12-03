from __future__ import annotations

from core.skill_engine.base import Skill, SkillContext, SkillResult
from services.check.evaluation import EVAL_EVALUATED, make_unevaluated_result
from services.check.skills._passage_matcher import (
    coerce_score,
    match_bid_passages_for_items,
    select_relevant_passages,
)

_FIT_KEYWORDS = [
    "项目概况", "采购需求", "建设目标", "技术要求", "技术方案", "评分标准",
    "服务要求", "实施方案", "售后", "质保", "废标", "★", "▲",
]


def _build_fit_digest(analysis_ctx: dict) -> tuple[str, list[str]]:
    if not isinstance(analysis_ctx, dict) or not analysis_ctx.get("has_analysis"):
        return "", []

    parts: list[str] = []
    queries: list[str] = []

    pinfo = analysis_ctx.get("project_info") or {}
    info_bits = [
        f"项目名称：{pinfo['project_name']}" if pinfo.get("project_name") else "",
        f"预算/限价：{analysis_ctx.get('budget_display')}" if analysis_ctx.get("budget_display") else "",
        f"采购人：{pinfo['procurement_unit']}" if pinfo.get("procurement_unit") else "",
        f"项目概况：{pinfo['project_overview']}" if pinfo.get("project_overview") else "",
    ]
    info_text = "；".join(b for b in info_bits if b)
    if info_text:
        parts.append(f"【项目核心概况】{info_text}")
        queries.append(info_text)

    sps = analysis_ctx.get("scoring_points") or []
    if sps:
        sp_lines = [
            f"- [{sp.get('category', '')}] {sp.get('item', '')}({sp.get('score', 0)}分)：{sp.get('full_score_criteria', '')[:80]}"
            for sp in sps[:20]
        ]
        parts.append("【核心评分项】\n" + "\n".join(sp_lines))
        queries.extend(str(sp.get("item") or "") for sp in sps[:20] if sp.get("item"))

    mts = analysis_ctx.get("mandatory_technical") or []
    if mts:
        mt_lines = [
            f"- {mt.get('marker', '')} {mt.get('requirement', '')[:100]}"
            for mt in mts[:15]
        ]
        parts.append("【核心技术参数要求】\n" + "\n".join(mt_lines))
        queries.extend(str(mt.get("requirement") or "") for mt in mts[:15] if mt.get("requirement"))

    dqs = analysis_ctx.get("disqualification_clauses") or []
    if dqs:
        dq_lines = [f"- {d.get('content', '')[:100]}" for d in dqs[:10]]
        parts.append("【废标红线摘要】\n" + "\n".join(dq_lines))
        queries.extend(str(d.get("content") or "") for d in dqs[:10] if d.get("content"))

    return "\n\n".join(parts)[:6500], queries


class FitScoreSkill(Skill):
    name = "fit_score"
    description = "贴合度评分"
    category = "check"
    version = "2.0.0"
    triggers = ["贴合度", "针对性", "模板检测"]

    GENERIC_PHRASES = [
        "我司具有丰富的行业经验",
        "本公司拥有专业的技术团队",
        "我们具备完善的售后服务体系",
        "公司秉承客户至上的理念",
        "具有多年的项目实施经验",
        "拥有一流的技术实力",
        "我们将竭诚为您服务",
    ]

    async def execute(self, ctx: SkillContext) -> SkillResult:
        tender_text = ctx.parameters.get("tender_text", "")
        bid_text = ctx.parameters.get("bid_text", "")
        analysis_ctx = ctx.parameters.get("analysis_context") or {}

        if not tender_text or not bid_text:
            return SkillResult(success=False, error="招标文件和投标文件内容不能为空")

        # 全文扫描通用套话，绝不只看前 4000 字
        detected_generic = [phrase for phrase in self.GENERIC_PHRASES if phrase in bid_text]
        generic_count = len(detected_generic)

        digest, query_items = _build_fit_digest(analysis_ctx)
        tender_budget = 9000 if digest else 15000
        tender_excerpt = select_relevant_passages(
            tender_text,
            keywords=_FIT_KEYWORDS,
            budget=tender_budget,
            include_starred=True,
        )

        if not query_items:
            query_items = list(_FIT_KEYWORDS)
        bid_excerpt = match_bid_passages_for_items(
            bid_text,
            query_items=query_items,
            budget=16000,
        )

        user_parts = []
        if digest:
            user_parts.append(f"【招标核心解读摘要】\n{digest}")
        user_parts.append(f"【招标文件关键原文（全书智能召回）】\n{tender_excerpt}")
        user_parts.append(f"【投标文件对应内容（全书智能召回）】\n{bid_excerpt}")

        messages = [
            {
                "role": "system",
                "content": f"""你是投标文件贴合度与针对性评审专家。请综合评估投标文件与招标文件的贴合度。

评分维度：
1. 内容贴合度(40%): 是否逐点响应招标文件具体指标与需求，有无跑题或照搬其他项目内容
2. 技术方案针对性(30%): 技术方案、架构与实施计划是否针对本项目场景量身定制
3. 评分项覆盖率(20%): 招标评分细则中的高分项是否都有充分、具象的应答内容
4. 废标条款响应率(10%): 废标红线与 ★/▲ 实质性要求是否全部明确回应

全书确定性命中通用套话({generic_count}/{len(self.GENERIC_PHRASES)}): {detected_generic}

返回JSON:
{{
  "fit_score": 0-100,
  "risk_level": "high/medium/low",
  "has_critical_issues": false,
  "dimensions": {{
    "content_fit": {{"score": 0-100, "detail": "结合具体条款与投标内容的针对性说明"}},
    "technical_targeting": {{"score": 0-100, "detail": "技术方案定制化程度说明"}},
    "scoring_coverage": {{"score": 0-100, "detail": "评分细则覆盖情况说明"}},
    "disqualification_response": {{"score": 0-100, "detail": "废标红线及★▲条款响应情况说明"}}
  }},
  "generic_phrases_found": ["发现的通用套话或模板痕迹列表"],
  "suggestions": ["具体可落地的针对性优化建议"]
}}""",
            },
            {"role": "user", "content": "\n\n".join(user_parts)},
        ]

        raw_result = await ctx.llm.collect_json(messages=messages, temperature=0.1)
        if not isinstance(raw_result, dict) or not raw_result:
            reason = "贴合度评分：模型返回空结果或非预期 JSON 结构，未完成有效评估"
            uneval = make_unevaluated_result(reason)
            uneval["fit_score"] = None
            uneval["generic_phrases_found"] = list(detected_generic)
            uneval["generic_phrase_count"] = len(detected_generic)
            return SkillResult(success=True, data=uneval, warnings=[reason])
        result = dict(raw_result)

        # 合并确定性套话与模型识别套话
        llm_phrases = result.get("generic_phrases_found")
        merged_phrases = list(detected_generic)
        if isinstance(llm_phrases, list):
            for p in llm_phrases:
                s = str(p or "").strip()
                if s and s not in merged_phrases:
                    merged_phrases.append(s)
        result["generic_phrases_found"] = merged_phrases
        result["generic_phrase_count"] = len(merged_phrases)

        raw_score_val = result.get("fit_score")
        has_explicit_score = (
            raw_score_val is not None
            and not isinstance(raw_score_val, bool)
            and str(raw_score_val).strip() != ""
        )
        dims = result.get("dimensions") if isinstance(result.get("dimensions"), dict) else {}
        weights = {
            "content_fit": 0.4,
            "technical_targeting": 0.3,
            "scoring_coverage": 0.2,
            "disqualification_response": 0.1,
        }
        valid_dim_keys = [
            k for k in weights
            if isinstance(dims.get(k), dict)
            and dims[k].get("score") is not None
            and not isinstance(dims[k].get("score"), bool)
        ]

        if not has_explicit_score and not valid_dim_keys:
            reason = "贴合度评分：模型输出缺少 fit_score 与分维度评分字段，未完成有效评估"
            uneval = make_unevaluated_result(reason, base=result)
            uneval["fit_score"] = None
            return SkillResult(success=True, data=uneval, warnings=[reason])

        fit_score = coerce_score(raw_score_val) if has_explicit_score else 0.0
        if (not has_explicit_score or fit_score == 0) and valid_dim_keys:
            w_sum = sum(weights[k] for k in valid_dim_keys)
            weighted = sum(
                coerce_score(dims[k].get("score", 0)) * (weights[k] / w_sum)
                for k in valid_dim_keys
            )
            if weighted > 0 or not has_explicit_score:
                fit_score = round(weighted, 1)
        result["fit_score"] = round(min(100.0, max(0.0, fit_score)), 1)

        if result["fit_score"] < 60:
            result["risk_level"] = "high"
            result["has_critical_issues"] = True
        elif result["fit_score"] < 80:
            result["risk_level"] = "medium"
            result["has_critical_issues"] = False
        else:
            result["risk_level"] = "low"
            result["has_critical_issues"] = False

        evidence_count = max(len(valid_dim_keys), 1)
        result["evaluation_status"] = EVAL_EVALUATED
        result["can_release"] = not result["has_critical_issues"]
        result["gate_passed"] = not result["has_critical_issues"]
        result["evidence_count"] = evidence_count
        result["coverage"] = {
            "evaluation_status": EVAL_EVALUATED,
            "evidence_count": evidence_count,
            "evaluated": True,
            "complete": True,
        }

        warnings = [f"投标文件贴合度偏低({result['fit_score']}分)，存在较大失分或模板痕迹风险"] if result["has_critical_issues"] else []
        return SkillResult(success=True, data=result, warnings=warnings)
