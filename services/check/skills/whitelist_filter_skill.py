"""三层白名单过滤 Skill：法定套话正则 → 模板签名与招标原文引用比对 → 可选 LLM 复核。"""

from __future__ import annotations

import difflib
import logging
import re
from typing import Any

from core.skill_engine.base import Skill, SkillContext, SkillResult

logger = logging.getLogger(__name__)

COMMON_PHRASES: set[str] = {
    "根据招标文件要求",
    "按照招标文件规定",
    "符合招标文件",
    "满足招标文件",
    "严格按照",
    "遵照执行",
    "认真贯彻落实",
    "我方承诺",
    "本公司承诺",
    "我公司将",
    "我们将",
    "确保",
    "保证",
    "严格遵守",
    "严格执行",
    "规范操作",
    "科学管理",
    "优质服务",
    "高效完成",
    "安全第一",
    "质量为本",
    "客户至上",
    "诚信经营",
    "完全响应招标文件",
    "中华人民共和国政府采购法",
    "中华人民共和国招标投标法",
    "法定代表人身份证明",
    "法定代表人授权委托书",
}

TEMPLATE_SIGNATURES: set[str] = {
    "XX公司",
    "XX项目",
    "XX市",
    "XX省",
    "XX区",
    "XXX",
    "【此处填写",
    "【请填写",
    "【待填写",
    "【替换",
    "[此处填写",
    "[请填写",
    "[待填写",
    "[替换",
    "投标函格式",
    "开标一览表",
    "法定代表人授权书",
    "资格审查资料",
    "无重大违法记录声明",
    "中小企业声明函",
}

# 法定格式套话正则模式（投标函、授权书、诚信声明、法规引述等高频必写固定段落）
_STATUTORY_BOILERPLATE_RE = re.compile(
    r"(?:"
    r"致[：:]?\s*(?:采购人|招标人|招标代理机构)"
    r"|我方已仔细研究了.{0,40}招标文件"
    r"|兹授权.{0,30}为我方(?:合法)?委托代理人"
    r"|参加政府采购活动前三年内.{0,30}没有重大违法记录"
    r"|本声明函内容真实有效"
    r"|依据《?中华人民共和国(?:政府采购法|招标投标法|民法典)》?"
    r")"
)

_WHITESPACE_PUNCT_RE = re.compile(r"[\s，。；：、“”‘’（）()【】\[\]《》<>·\-—_,.;:!?！？|]+")


def _normalize_for_quote_match(text: str) -> str:
    return _WHITESPACE_PUNCT_RE.sub("", text or "").lower()


def _extract_match_text(match: dict[str, Any]) -> str:
    for key in ("content_preview", "text", "content", "preview", "original"):
        val = match.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
    return ""


def _char_ngrams(norm_text: str, n: int = 4) -> set[str]:
    if len(norm_text) < n:
        return {norm_text} if norm_text else set()
    return {norm_text[i : i + n] for i in range(len(norm_text) - n + 1)}


def _is_tender_quote(
    match_text: str,
    norm_tender: str,
    tender_ngrams: set[str],
    threshold: float = 0.65,
) -> tuple[bool, float]:
    """判断查重片段是否直接引自招标文件原文（条款复述/参数表照抄）。"""
    norm_m = _normalize_for_quote_match(match_text)
    if len(norm_m) < 10 or not norm_tender:
        return False, 0.0

    # 1) 精确子串命中（如直接复制招标技术要求、评分项或格式文本）
    if norm_m in norm_tender:
        return True, 1.0

    # 2) 4-gram 覆盖率快速判定（避免 O(N*M) 慢扫描）
    m_grams = _char_ngrams(norm_m, 4)
    if not m_grams:
        return False, 0.0
    overlap_ratio = len(m_grams & tender_ngrams) / len(m_grams)
    if overlap_ratio >= threshold:
        return True, round(overlap_ratio, 4)

    # 3) 对中等命中做局部滑动窗口精校
    if overlap_ratio >= 0.45 and len(norm_tender) <= 200000:
        win_len = len(norm_m)
        step = max(16, win_len // 3)
        best = 0.0
        for pos in range(0, max(1, len(norm_tender) - win_len + 1), step):
            seg = norm_tender[pos : pos + win_len]
            ratio = difflib.SequenceMatcher(None, norm_m, seg).ratio()
            if ratio > best:
                best = ratio
                if best >= threshold:
                    return True, round(best, 4)
    return False, round(overlap_ratio, 4)


class WhitelistFilterSkill(Skill):
    name = "whitelist_filter"
    description = "三层白名单过滤(法定套话正则→模板签名与招标原文引用比对→LLM)"
    category = "check"
    version = "2.0.0"
    triggers = ["白名单", "过滤", "误报过滤"]

    async def execute(self, ctx: SkillContext) -> SkillResult:
        duplicate_results = ctx.parameters.get("duplicate_results", {})
        whitelist_phrases = ctx.parameters.get("whitelist_phrases", list(COMMON_PHRASES))
        template_signatures = ctx.parameters.get("template_signatures", list(TEMPLATE_SIGNATURES))
        tender_text = str(ctx.parameters.get("tender_text") or "")
        use_layer2 = bool(ctx.parameters.get("use_vector_filter", True))
        use_llm = bool(ctx.parameters.get("use_llm_filter", False))

        if not isinstance(duplicate_results, dict) or not duplicate_results:
            return SkillResult(
                success=True,
                data={
                    "original_count": 0,
                    "filtered_count": 0,
                    "removed_count": 0,
                    "layer1_regex_removed": 0,
                    "layer2_vector_removed": 0,
                    "layer3_llm_removed": 0,
                    "removed": [],
                    "final_matches": [],
                    "filtered_internal_sections": [],
                    "filtered_external_sections": [],
                    "filtered_duplicate_results": {},
                },
            )

        # 同时提取 DuplicateCheckSkill 真实结构（internal_duplicate / external_similarity）及旧 matches
        tagged_matches: list[tuple[str, dict[str, Any]]] = []

        legacy_matches = duplicate_results.get("matches")
        if isinstance(legacy_matches, list):
            for item in legacy_matches:
                if isinstance(item, dict):
                    tagged_matches.append(("matches", dict(item)))

        internal_dup = duplicate_results.get("internal_duplicate")
        if isinstance(internal_dup, dict) and isinstance(internal_dup.get("sections"), list):
            for item in internal_dup["sections"]:
                if isinstance(item, dict):
                    tagged_matches.append(("internal", dict(item)))

        external_sim = duplicate_results.get("external_similarity")
        if isinstance(external_sim, dict) and isinstance(external_sim.get("similar_sections"), list):
            for item in external_sim["similar_sections"]:
                if isinstance(item, dict):
                    tagged_matches.append(("external", dict(item)))

        if not tagged_matches:
            return SkillResult(
                success=True,
                data={
                    "original_count": 0,
                    "filtered_count": 0,
                    "removed_count": 0,
                    "layer1_regex_removed": 0,
                    "layer2_vector_removed": 0,
                    "layer3_llm_removed": 0,
                    "removed": [],
                    "final_matches": [],
                    "filtered_internal_sections": [],
                    "filtered_external_sections": [],
                    "filtered_duplicate_results": dict(duplicate_results),
                },
            )

        # 用索引跟踪，避免 dict 相等比较误删不同位置条目
        indexed_items = [(idx, src, item) for idx, (src, item) in enumerate(tagged_matches)]
        removed_indices: set[int] = set()
        layer1_removed: list[dict[str, Any]] = []
        layer2_removed: list[dict[str, Any]] = []
        layer3_removed: list[dict[str, Any]] = []

        # Layer 1: 法定格式套话 & 白名单短语正则过滤
        for idx, src, item in indexed_items:
            reason = self._match_regex_whitelist(item, whitelist_phrases)
            if reason:
                item["filter_reason"] = reason
                item["_source"] = src
                layer1_removed.append(item)
                removed_indices.add(idx)

        # Layer 2: 模板签名（TEMPLATE_SIGNATURES）+ 招标原文引用比对过滤
        if use_layer2:
            norm_tender = _normalize_for_quote_match(tender_text)
            tender_ngrams = _char_ngrams(norm_tender, 4) if norm_tender else set()
            for idx, src, item in indexed_items:
                if idx in removed_indices:
                    continue
                reason = self._match_template_or_tender_quote(
                    item, template_signatures, norm_tender, tender_ngrams
                )
                if reason:
                    item["filter_reason"] = reason
                    item["_source"] = src
                    layer2_removed.append(item)
                    removed_indices.add(idx)

        # Layer 3: 可选 LLM 语义误报复核
        remaining_for_llm = [
            (idx, src, item) for idx, src, item in indexed_items if idx not in removed_indices
        ]
        if use_llm and remaining_for_llm and ctx.llm is not None:
            llm_flagged = await self._llm_filter(
                [item for _, _, item in remaining_for_llm], ctx
            )
            flagged_ids = {id(m) for m in llm_flagged}
            for idx, src, item in remaining_for_llm:
                if id(item) in flagged_ids:
                    item["_source"] = src
                    layer3_removed.append(item)
                    removed_indices.add(idx)

        all_removed = layer1_removed + layer2_removed + layer3_removed
        remaining_tagged = [
            (src, item) for idx, src, item in indexed_items if idx not in removed_indices
        ]

        final_legacy = [item for src, item in remaining_tagged if src == "matches"]
        final_internal = [item for src, item in remaining_tagged if src == "internal"]
        final_external = [item for src, item in remaining_tagged if src == "external"]
        final_all = [item for _, item in remaining_tagged]

        # 按真实 DuplicateCheckSkill 输出结构重建过滤后的查重结果
        rebuilt = dict(duplicate_results)
        if isinstance(internal_dup, dict):
            new_internal_max = max(
                (float(s.get("similarity", 0.0)) for s in final_internal),
                default=0.0,
            )
            rebuilt["internal_duplicate"] = {
                **internal_dup,
                "found": len(final_internal) > 0,
                "sections": final_internal,
                "max_similarity": round(new_internal_max, 4),
            }
        if isinstance(external_sim, dict):
            new_external_max = max(
                (float(s.get("similarity", 0.0)) for s in final_external),
                default=0.0,
            )
            rebuilt["external_similarity"] = {
                **external_sim,
                "similar_sections": final_external,
                "max_similarity": round(new_external_max, 4),
            }
        if isinstance(legacy_matches, list):
            rebuilt["matches"] = final_legacy

        # 若包含查重风险字段，依据过滤后的真实最高相似度重新计算风险等级
        if isinstance(internal_dup, dict) or isinstance(external_sim, dict):
            max_sim = max(
                float((rebuilt.get("internal_duplicate") or {}).get("max_similarity", 0.0)),
                float((rebuilt.get("external_similarity") or {}).get("max_similarity", 0.0)),
            )
            if max_sim >= 0.7:
                new_risk = "high"
            elif max_sim >= 0.4:
                new_risk = "medium"
            else:
                new_risk = "low"
            rebuilt["overall_risk"] = new_risk
            rebuilt["risk_level"] = new_risk
            rebuilt["duplicate_score"] = min(100, round(max_sim * 100))
            rebuilt["has_critical_issues"] = new_risk == "high"

        return SkillResult(
            success=True,
            data={
                "original_count": len(indexed_items),
                "filtered_count": len(final_all),
                "removed_count": len(all_removed),
                "layer1_regex_removed": len(layer1_removed),
                "layer2_vector_removed": len(layer2_removed),
                "layer3_llm_removed": len(layer3_removed),
                "removed": all_removed[:50],
                "final_matches": final_all,
                "filtered_internal_sections": final_internal,
                "filtered_external_sections": final_external,
                "filtered_duplicate_results": rebuilt,
            },
        )

    def _match_regex_whitelist(
        self, match: dict[str, Any], whitelist: list[str]
    ) -> str | None:
        text = _extract_match_text(match)
        if not text:
            return None
        if _STATUTORY_BOILERPLATE_RE.search(text):
            return "法定格式套话/法规引述白名单"
        for phrase in whitelist:
            if phrase and phrase in text:
                return f"白名单短语匹配: {phrase}"
        return None

    def _match_template_or_tender_quote(
        self,
        match: dict[str, Any],
        template_signatures: list[str],
        norm_tender: str,
        tender_ngrams: set[str],
    ) -> str | None:
        text = _extract_match_text(match)
        if text:
            for sig in template_signatures:
                if sig and sig in text:
                    return f"标准格式模板签名匹配: {sig}"
            is_quote, overlap = _is_tender_quote(text, norm_tender, tender_ngrams)
            if is_quote:
                return f"招标文件原文引用比对命中(重合度={overlap:.0%})"
        return None

    # 兼容直接单元测试旧辅助方法的调用
    def _regex_filter(self, matches: list[dict], whitelist: list[str]) -> list[dict]:
        removed = []
        for match in matches:
            if not isinstance(match, dict):
                continue
            reason = self._match_regex_whitelist(match, whitelist)
            if reason:
                match["filter_reason"] = reason
                removed.append(match)
        return removed

    def _vector_filter(
        self,
        matches: list[dict],
        tender_text: str = "",
        template_signatures: list[str] | None = None,
    ) -> list[dict]:
        """基于 TEMPLATE_SIGNATURES + 招标原文引用比对的真实二级过滤。"""
        sigs = list(template_signatures) if template_signatures is not None else list(TEMPLATE_SIGNATURES)
        norm_tender = _normalize_for_quote_match(tender_text)
        tender_ngrams = _char_ngrams(norm_tender, 4) if norm_tender else set()
        removed = []
        for match in matches:
            if not isinstance(match, dict):
                continue
            reason = self._match_template_or_tender_quote(
                match, sigs, norm_tender, tender_ngrams
            )
            if reason:
                match["filter_reason"] = reason
                removed.append(match)
        return removed

    async def _llm_filter(self, matches: list[dict], ctx: SkillContext) -> list[dict]:
        if not matches:
            return []

        texts = []
        for i, m in enumerate(matches[:10]):
            text = _extract_match_text(m)[:200]
            texts.append(f"{i+1}. {text}")

        messages = [
            {
                "role": "system",
                "content": """你是标书查重误报判断专家。判断以下匹配是否为误报（即不应该被标记为重复的内容）。

常见误报类型：
1. 行业标准用语和规范表述
2. 法律法规引用
3. 通用技术参数和指标
4. 招标文件原文引用
5. 常见承诺和保证用语

返回JSON: {"results": [{"index": 1, "is_false_positive": true/false, "reason": "理由"}]}""",
            },
            {
                "role": "user",
                "content": "\n".join(texts),
            },
        ]

        try:
            result = await ctx.llm.collect_json(messages=messages, temperature=0.1)
            removed = []
            if result and "results" in result:
                for r in result["results"]:
                    idx = int(r.get("index", 0)) - 1
                    if 0 <= idx < len(matches) and r.get("is_false_positive", False):
                        matches[idx]["filter_reason"] = f"LLM判定误报: {r.get('reason', '')}"
                        removed.append(matches[idx])
            return removed
        except Exception as e:
            logger.warning("LLM过滤失败: %s", e)
            return []
