"""风险评分 Skill（C3.3：5 大业务风控维度 + 动态权重归一化 + 一票否决）。"""

from __future__ import annotations

from typing import Any

from core.skill_engine.base import Skill, SkillContext, SkillResult
from services.check.persistence import derive_risk_level, max_risk_level, normalize_check_type
from services.models import CheckType

# 5 大业务风控维度配置（权重和 = 1.00）
RISK_DIMENSIONS: dict[str, dict[str, Any]] = {
    "disqualification": {
        "weight": 0.35,
        "label": "废标红线与资格合规",
        "description": "废标条款、★强制参数、资质证书与合规性响应风险（含一票否决项）",
        "source_types": (
            CheckType.DISQUALIFICATION.value,
            CheckType.MANDATORY.value,
            CheckType.QUALIFICATION.value,
            CheckType.COMPLIANCE.value,
        ),
    },
    "pricing": {
        "weight": 0.20,
        "label": "报价与算术合规",
        "description": "超最高限价、大小写金额不符、算术汇总与人天分摊风险",
        "source_types": (
            CheckType.PRICING.value,
            CheckType.PRICING_LOGIC.value,
        ),
    },
    "consistency": {
        "weight": 0.15,
        "label": "一致性与围串标查重",
        "description": "跨章节数据矛盾、图文交叉核验与雷同查重风险",
        "source_types": (
            CheckType.CONSISTENCY.value,
            CheckType.DUPLICATE.value,
            CheckType.CROSS_CHECK.value,
        ),
    },
    "formality": {
        "weight": 0.20,
        "label": "形式要件与递交合规",
        "description": "签字盖章、有效期、保证金、文件完整性、电子递交、联合体及检测报告风险",
        "source_types": (
            CheckType.SIGNATURE.value,
            CheckType.VALIDITY.value,
            CheckType.DEPOSIT.value,
            CheckType.DOC_INTEGRITY.value,
            CheckType.EBID_SUBMIT.value,
            CheckType.JOINT_BID.value,
            CheckType.SAMPLE_REPORT.value,
        ),
    },
    "quality": {
        "weight": 0.10,
        "label": "标书质量与契合度",
        "description": "错别字/标点/实体质量与招标评分标准契合度风险",
        "source_types": (
            CheckType.AI_TEXT.value,
            CheckType.FIT_SCORE.value,
        ),
    },
}

# 向后兼容：保留模块级权重/描述常量
DIMENSION_WEIGHTS: dict[str, float] = {
    dim_id: cfg["weight"] for dim_id, cfg in RISK_DIMENSIONS.items()
}
DIMENSION_DESCRIPTIONS: dict[str, str] = {
    dim_id: f"{cfg['label']}: {cfg['description']}"
    for dim_id, cfg in RISK_DIMENSIONS.items()
}

# 一票否决触发类型（任意一项为 high/critical 立即触发否决）
VETO_CHECK_TYPES: dict[str, str] = {
    CheckType.DISQUALIFICATION.value: "废标条款核查",
    CheckType.MANDATORY.value: "★强制性参数核查",
}

# 旧版 6 键兼容映射 -> 5 维
_LEGACY_KEY_TO_DIMENSION: dict[str, str] = {
    "field_overlap": "consistency",
    "price": "pricing",
    "metadata": "formality",
    "structure": "formality",
    "text": "quality",
    "rare_sequences": "quality",
}

# 单份报告风险等级 -> 风险分值（0-100，越高越危险）
_LEVEL_TO_SCORE: dict[str, float] = {
    "critical": 85.0,
    "high": 85.0,
    "medium": 50.0,
    "low": 15.0,
}

# 不参与 5 维输入的聚合报告类型
_EXCLUDED_META_TYPES: set[str] = {
    CheckType.RISK_SCORE.value,
    CheckType.SELFCHECK.value,
    CheckType.FORMAT.value,
}


def _unwrap_report_entry(raw_val: Any) -> tuple[dict[str, Any] | None, str | None]:
    """解包多种调用方格式：原始报告 dict / load_latest_reports 条目 / full-check 条目。"""
    if not isinstance(raw_val, dict) or not raw_val:
        return None, None

    # full-check 包装: {"success": bool, "data": {...}, "error": ...}
    if "success" in raw_val and "data" in raw_val:
        if not raw_val.get("success"):
            return None, None
        inner = raw_val.get("data")
        if not isinstance(inner, dict) or not inner:
            return None, None
        return inner, inner.get("risk_level")

    # load_latest_reports 包装: {"id": ..., "results": {...}, "risk_level": ..., "created_at": ...}
    if "results" in raw_val and isinstance(raw_val.get("results"), dict):
        inner = raw_val["results"]
        explicit_level = raw_val.get("risk_level") or inner.get("risk_level")
        if not inner and not explicit_level:
            return None, None
        return inner, explicit_level

    return raw_val, raw_val.get("risk_level") or raw_val.get("overall_risk")


def _score_legacy_payload(legacy_key: str, data: dict[str, Any]) -> float:
    """兼容旧版 6 键数据结构（field_overlap/price/metadata/structure/text/rare_sequences）。"""
    if legacy_key == "field_overlap":
        checks = data.get("checks", [])
        if checks:
            failed = sum(1 for c in checks if isinstance(c, dict) and c.get("status") == "fail")
            return min(100.0, round(failed / max(len(checks), 1) * 100.0, 2))
        return float(data.get("score", 50.0))
    if legacy_key == "price":
        checks = data.get("checks", [])
        if checks:
            failed = sum(1 for c in checks if isinstance(c, dict) and c.get("status") == "fail")
            warning = sum(1 for c in checks if isinstance(c, dict) and c.get("status") == "warning")
            return min(100.0, round((failed * 2 + warning) / max(len(checks), 1) * 50.0, 2))
        return float(data.get("score", 50.0))
    if legacy_key == "metadata":
        anomalies = data.get("anomalies", [])
        return min(100.0, float(len(anomalies) * 25)) if anomalies else float(data.get("score", 20.0))
    if legacy_key == "structure":
        missing = data.get("missing_sections", [])
        return min(100.0, float(len(missing) * 15)) if missing else float(data.get("score", 10.0))
    if legacy_key == "text":
        issues = data.get("issues", [])
        if issues:
            high = sum(1 for i in issues if isinstance(i, dict) and i.get("severity") == "high")
            medium = sum(1 for i in issues if isinstance(i, dict) and i.get("severity") == "medium")
            return min(100.0, float(high * 20 + medium * 8 + (len(issues) - high - medium) * 3))
        return float(data.get("score", 10.0))
    if legacy_key == "rare_sequences":
        seqs = data.get("rare_sequences", [])
        return min(100.0, float(len(seqs) * 30)) if seqs else float(data.get("score", 5.0))
    return 50.0


def _score_standard_report(
    check_type: CheckType,
    data: dict[str, Any],
    explicit_level: str | None = None,
) -> tuple[float, str]:
    """将单份检查报告折算为风险分（high/critical=85, medium=50, low=15）及风险等级。

    取 explicit_level 与 derive_risk_level(data) 中更严重的一个，避免旧代码默认 risk_level='low' 掩盖真实失败项。
    """
    derived = derive_risk_level(data, check_type)
    level = max_risk_level(explicit_level, derived)

    # 针对 fit_score 无显式高/中风险信号时按契合度得分补充判断
    if (
        check_type == CheckType.FIT_SCORE
        and not explicit_level
        and not data.get("risk_level")
        and level == "low"
    ):
        fit_val = data.get("total_score", data.get("fit_score", data.get("overall_score")))
        if isinstance(fit_val, (int, float)):
            if fit_val < 60:
                level = "high"
            elif fit_val < 75:
                level = "medium"

    return _LEVEL_TO_SCORE.get(level, 15.0), level


class RiskScoreSkill(Skill):
    name = "risk_score"
    description = "风险评分(C-08): 5大业务风控维度动态加权评分与一票否决"
    category = "check"
    version = "2.0.0"
    triggers = ["风险评分", "风险打分", "综合风险"]

    async def execute(self, ctx: SkillContext) -> SkillResult:
        raw_results = ctx.parameters.get("check_results")
        if not isinstance(raw_results, dict) or not raw_results:
            return SkillResult(success=False, error="检查结果数据为空，无法进行风险评分")

        # 1. 归一化全部标准检查结果 + 兼容旧 6 键
        normalized_reports: dict[str, tuple[CheckType, dict[str, Any], str | None]] = {}
        legacy_entries: list[tuple[str, str, dict[str, Any]]] = []

        for raw_key, raw_val in raw_results.items():
            if not isinstance(raw_key, str):
                continue
            payload, explicit_level = _unwrap_report_entry(raw_val)
            if payload is None:
                continue

            if raw_key in _LEGACY_KEY_TO_DIMENSION:
                legacy_entries.append((raw_key, _LEGACY_KEY_TO_DIMENSION[raw_key], payload))
                continue

            try:
                ct = normalize_check_type(raw_key)
            except ValueError:
                continue

            if ct.value in _EXCLUDED_META_TYPES:
                continue
            normalized_reports[ct.value] = (ct, payload, explicit_level)

        # 2. 按 5 大业务维度聚合并记录一票否决原因
        veto = False
        veto_reasons: list[str] = []
        assessed_scores_by_dim: dict[str, list[tuple[str, float, str]]] = {
            dim_id: [] for dim_id in RISK_DIMENSIONS
        }

        for type_val, (ct, payload, explicit_level) in normalized_reports.items():
            score, level = _score_standard_report(ct, payload, explicit_level)
            for dim_id, cfg in RISK_DIMENSIONS.items():
                if type_val in cfg["source_types"]:
                    assessed_scores_by_dim[dim_id].append((type_val, score, level))
                    break

            # 检查一票否决条件（disqualification / mandatory 为 high 或 critical）
            if type_val in VETO_CHECK_TYPES:
                raw_lvl = str(explicit_level or payload.get("risk_level") or level).strip().lower()
                if (
                    raw_lvl in ("high", "critical")
                    or level == "high"
                    or bool(payload.get("has_critical_issues"))
                    or bool(payload.get("disqualification_risk"))
                ):
                    veto = True
                    label = VETO_CHECK_TYPES[type_val]
                    veto_reasons.append(f"【{label}】存在高风险/废标项，触发一票否决")

        # 合并旧 6 键兜底数据（仅在该维度或对应源类型需要补充时并入）
        for legacy_key, target_dim, payload in legacy_entries:
            l_score = _score_legacy_payload(legacy_key, payload)
            l_level = self._determine_risk_level(l_score)
            assessed_scores_by_dim[target_dim].append((legacy_key, l_score, l_level))

        assessed_dims = [
            dim_id for dim_id, items in assessed_scores_by_dim.items() if items
        ]
        if not assessed_dims:
            return SkillResult(
                success=False,
                error="未找到可识别的有效检查报告，请至少先完成一项专项检查",
            )

        # 3. 已评估维度权重动态归一化 + 取各维度最差项
        assessed_weight_sum = sum(RISK_DIMENSIONS[d]["weight"] for d in assessed_dims)
        dimension_output: dict[str, dict[str, Any]] = {}
        weighted_total = 0.0

        for dim_id, cfg in RISK_DIMENSIONS.items():
            items = assessed_scores_by_dim[dim_id]
            base_weight = cfg["weight"]
            if items:
                worst_type, worst_score, worst_level = max(items, key=lambda x: x[1])
                eff_weight = round(base_weight / assessed_weight_sum, 4)
                weighted_score = round(worst_score * eff_weight, 2)
                weighted_total += worst_score * (base_weight / assessed_weight_sum)
                source_types = [t for t, _, _ in items]
                detail = self._dimension_detail(dim_id, worst_score, worst_type, source_types)
                dimension_output[dim_id] = {
                    "score": round(worst_score, 2),
                    "weight": base_weight,
                    "effective_weight": eff_weight,
                    "weighted_score": weighted_score,
                    "status": "assessed",
                    "source_types": source_types,
                    "worst_source": worst_type,
                    "risk_level": worst_level,
                    "label": cfg["label"],
                    "description": DIMENSION_DESCRIPTIONS[dim_id],
                    "detail": detail,
                }
            else:
                dimension_output[dim_id] = {
                    "score": None,
                    "weight": base_weight,
                    "effective_weight": 0.0,
                    "weighted_score": 0.0,
                    "status": "not_assessed",
                    "source_types": [],
                    "worst_source": None,
                    "risk_level": "not_assessed",
                    "label": cfg["label"],
                    "description": DIMENSION_DESCRIPTIONS[dim_id],
                    "detail": f"未评估：尚未执行{cfg['label']}相关检查",
                }

        composite_score = round(weighted_total, 2)
        if veto:
            composite_score = max(composite_score, 80.0)
            risk_level = "high"
        else:
            risk_level = self._determine_risk_level(composite_score)

        # 4. 汇总覆盖度与摘要
        all_source_types: list[str] = [
            st for cfg in RISK_DIMENSIONS.values() for st in cfg["source_types"]
        ]
        present_types = set(normalized_reports.keys())
        missing_types = [st for st in all_source_types if st not in present_types]
        missing_dimensions = [
            dim_id for dim_id in RISK_DIMENSIONS if dim_id not in assessed_dims
        ]

        assessed_output = {
            k: v for k, v in dimension_output.items() if v["status"] == "assessed"
        }
        highest_dim = max(assessed_output, key=lambda k: assessed_output[k]["score"])
        lowest_dim = min(assessed_output, key=lambda k: assessed_output[k]["score"])
        critical_dimensions = [
            k for k, v in assessed_output.items() if v["score"] >= 70
        ]

        recommendations = self._generate_recommendations(
            dimension_output, risk_level, veto, veto_reasons, missing_dimensions
        )

        return SkillResult(
            success=True,
            data={
                "composite_score": composite_score,
                "risk_level": risk_level,
                "veto": veto,
                "veto_reasons": veto_reasons,
                "has_critical_issues": veto or risk_level == "high",
                "dimensions": dimension_output,
                "coverage": {
                    "assessed": len(assessed_dims),
                    "total": len(RISK_DIMENSIONS),
                    "assessed_dimensions": assessed_dims,
                    "missing_dimensions": missing_dimensions,
                    "missing_types": missing_types,
                },
                "summary": {
                    "highest_risk": highest_dim,
                    "lowest_risk": lowest_dim,
                    "critical_dimensions": critical_dimensions,
                },
                "recommendations": recommendations,
            },
        )

    def _dimension_detail(
        self,
        dim_id: str,
        score: float,
        worst_source: str,
        source_types: list[str],
    ) -> str:
        label = RISK_DIMENSIONS[dim_id]["label"]
        if score >= 70:
            return f"高风险：{label}存在严重问题（最差来源：{worst_source}，已覆盖 {len(source_types)} 项）"
        if score >= 40:
            return f"中风险：{label}存在部分待核实或警告项（来源：{', '.join(source_types)}）"
        return f"低风险：{label}检查基本正常（已覆盖 {len(source_types)} 项）"

    def _determine_risk_level(self, composite_score: float) -> str:
        if composite_score >= 70:
            return "high"
        if composite_score >= 40:
            return "medium"
        return "low"

    def _generate_recommendations(
        self,
        dimension_scores: dict[str, dict[str, Any]],
        risk_level: str,
        veto: bool,
        veto_reasons: list[str],
        missing_dimensions: list[str],
    ) -> list[str]:
        recommendations: list[str] = []
        if veto:
            recommendations.append("触发废标一票否决项，严禁直接提交，必须逐条修复红线缺陷")
            recommendations.extend(veto_reasons)
        elif risk_level == "high":
            recommendations.append("综合风险较高，建议全面复核投标文件后再行提交")
        elif risk_level == "medium":
            recommendations.append("存在中等风险，建议针对中高风险维度逐项整改")

        for dim_id, info in dimension_scores.items():
            if info["status"] == "assessed" and info["score"] >= 70:
                recommendations.append(
                    f"【{info['label']}】风险分 {info['score']}，需重点排查 {info['worst_source']}"
                )

        if missing_dimensions:
            missing_labels = [RISK_DIMENSIONS[d]["label"] for d in missing_dimensions]
            recommendations.append(
                f"尚有 {len(missing_dimensions)} 个风控维度未评估（{'、'.join(missing_labels)}），建议执行全面检查补全覆盖度"
            )

        if not recommendations:
            recommendations.append("整体风险较低，建议完成线下签章与密封核验后提交")
        return recommendations
