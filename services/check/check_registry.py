"""检查 Skill 统一注册映射与参数拼装（供 check router 与 FullCheckSkill 共用，避免反向依赖）。"""

from __future__ import annotations

import importlib
from typing import Any

from services.models import CheckType

FULL_CHECK_TYPES: list[str] = [
    "compliance", "disqualification", "qualification", "pricing",
    "fitScore", "deposit", "signature", "validity",
    "consistency", "duplicate", "mandatoryReq", "docIntegrity",
    "aiTextCheck", "crossCheck", "pricingLogic",
]

CHECK_SKILL_MAP: dict[str, tuple[str, str]] = {
    "compliance": ("services.check.skills.compliance_check_skill", "ComplianceCheckSkill"),
    "disqualification": ("services.check.skills.disqualification_check_skill", "DisqualificationCheckSkill"),
    "qualification": ("services.check.skills.qualification_check_skill", "QualificationCheckSkill"),
    "pricing": ("services.check.skills.pricing_check_skill", "PricingCheckSkill"),
    "fitScore": ("services.check.skills.fit_score_skill", "FitScoreSkill"),
    "deposit": ("services.check.skills.deposit_check_skill", "DepositCheckSkill"),
    "signature": ("services.check.skills.signature_check_skill", "SignatureCheckSkill"),
    "validity": ("services.check.skills.validity_check_skill", "ValidityCheckSkill"),
    "consistency": ("services.check.skills.consistency_check_skill", "ConsistencyCheckSkill"),
    "duplicate": ("services.check.skills.duplicate_check_skill", "DuplicateCheckSkill"),
    "mandatoryReq": ("services.check.skills.mandatory_req_check_skill", "MandatoryReqCheckSkill"),
    "docIntegrity": ("services.check.skills.doc_integrity_check_skill", "DocIntegrityCheckSkill"),
    "aiTextCheck": ("services.check.skills.ai_text_check_skill", "AITextCheckSkill"),
    "riskScore": ("services.check.skills.risk_score_skill", "RiskScoreSkill"),
    "crossCheck": ("services.check.skills.cross_check_skill", "CrossCheckSkill"),
    "sampleReport": ("services.check.skills.sample_report_check_skill", "SampleReportCheckSkill"),
    "jointBid": ("services.check.skills.joint_bid_check_skill", "JointBidCheckSkill"),
    "ebidSubmit": ("services.check.skills.ebid_submit_check_skill", "EbidSubmitCheckSkill"),
    "pricingLogic": ("services.check.skills.pricing_logic_check_skill", "PricingLogicCheckSkill"),
}

# CheckType.value -> CHECK_SKILL_MAP 路由键
CHECK_TYPE_TO_ROUTE_KEY: dict[str, str] = {
    CheckType.COMPLIANCE.value: "compliance",
    CheckType.DISQUALIFICATION.value: "disqualification",
    CheckType.QUALIFICATION.value: "qualification",
    CheckType.PRICING.value: "pricing",
    CheckType.FIT_SCORE.value: "fitScore",
    CheckType.DEPOSIT.value: "deposit",
    CheckType.SIGNATURE.value: "signature",
    CheckType.VALIDITY.value: "validity",
    CheckType.CONSISTENCY.value: "consistency",
    CheckType.DUPLICATE.value: "duplicate",
    CheckType.MANDATORY.value: "mandatoryReq",
    CheckType.DOC_INTEGRITY.value: "docIntegrity",
    CheckType.AI_TEXT.value: "aiTextCheck",
    CheckType.CROSS_CHECK.value: "crossCheck",
    CheckType.SAMPLE_REPORT.value: "sampleReport",
    CheckType.JOINT_BID.value: "jointBid",
    CheckType.EBID_SUBMIT.value: "ebidSubmit",
    CheckType.PRICING_LOGIC.value: "pricingLogic",
}

UPLOAD_CHECK_TYPE_MAP: dict[str, CheckType] = {
    "compliance": CheckType.COMPLIANCE,
    "disqualification": CheckType.DISQUALIFICATION,
    "qualification": CheckType.QUALIFICATION,
    "pricing": CheckType.PRICING,
    "fitScore": CheckType.FIT_SCORE,
    "deposit": CheckType.DEPOSIT,
    "signature": CheckType.SIGNATURE,
    "validity": CheckType.VALIDITY,
    "consistency": CheckType.CONSISTENCY,
    "duplicate": CheckType.DUPLICATE,
    "mandatoryReq": CheckType.MANDATORY,
    "docIntegrity": CheckType.DOC_INTEGRITY,
    "aiTextCheck": CheckType.AI_TEXT,
    "riskScore": CheckType.RISK_SCORE,
    "crossCheck": CheckType.CROSS_CHECK,
    "sampleReport": CheckType.SAMPLE_REPORT,
    "jointBid": CheckType.JOINT_BID,
    "ebidSubmit": CheckType.EBID_SUBMIT,
    "pricingLogic": CheckType.PRICING_LOGIC,
    "selfcheck": CheckType.SELFCHECK,
}

# 保持下划线别名兼容
_CHECK_SKILL_MAP = CHECK_SKILL_MAP
_CHECK_TYPE_TO_ROUTE_KEY = CHECK_TYPE_TO_ROUTE_KEY
_UPLOAD_CHECK_TYPE_MAP = UPLOAD_CHECK_TYPE_MAP


def instantiate_check_skill(check_key: str):
    """按路由键实例化对应的检查 Skill。"""
    skill_info = CHECK_SKILL_MAP.get(check_key)
    if not skill_info:
        return None
    module_path, class_name = skill_info
    module = importlib.import_module(module_path)
    skill_class = getattr(module, class_name)
    return skill_class()


def build_skill_params(
    check_type: str,
    tender_text: str,
    bid_text: str,
    analysis_ctx: dict[str, Any],
    *,
    enable_whitelist: bool = True,
    reference_texts: list[str] | None = None,
) -> dict[str, Any]:
    """按检查类型统一拼装 Skill 参数，自动注入已提炼的招标要点与正确单位的限价/截止日。"""
    if check_type == "duplicate":
        return {
            "bid_text": bid_text,
            "tender_text": tender_text,
            "reference_texts": list(reference_texts or []),
            "enable_whitelist": enable_whitelist,
        }
    if check_type == "aiTextCheck":
        return {"bid_text": bid_text}
    if check_type == "consistency":
        return {
            "tender_text": tender_text,
            "bid_text": bid_text,
            "analysis_context": analysis_ctx,
        }

    params: dict[str, Any] = {
        "tender_text": tender_text,
        "bid_text": bid_text,
        "analysis_context": analysis_ctx,
    }
    if check_type == "disqualification":
        params["disqualification_clauses"] = analysis_ctx.get("disqualification_clauses", [])
    elif check_type == "qualification":
        params["bid_deadline"] = analysis_ctx.get("bid_deadline", "")
    elif check_type == "pricing":
        params["max_price"] = analysis_ctx.get("max_price_yuan")
        params["budget_display"] = analysis_ctx.get("budget_display", "")
    return params


_build_skill_params = build_skill_params
