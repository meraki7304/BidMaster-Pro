from __future__ import annotations

import asyncio
import logging
from typing import Any

from core.skill_engine.base import Skill, SkillContext, SkillResult
from services.news.catalog import SOURCES, get_source, resolve_source_by_url_or_id
from services.news.crawler_engine import TenderCrawlerEngine

logger = logging.getLogger(__name__)


def summarize_all_sources_failure(data: dict[str, Any] | None) -> str | None:
    """判定采集结果是否属于全源失败：至少配置 1 个采集源、total_crawled == 0 且所有尝试源均报错/超时/熔断/被拦截。

    若存在任意正常连通返回 200 空结果（或命中去重）的采集源，返回 None 视为正常成功。
    """
    if not isinstance(data, dict):
        return None

    raw_sources = data.get("sources_used")
    if not isinstance(raw_sources, list):
        return None
    unique_sources = list(dict.fromkeys(str(s).strip() for s in raw_sources if str(s).strip()))
    if not unique_sources:
        return None

    total_crawled = int(data.get("total_crawled") or 0)
    if total_crawled > 0:
        return None
    if int(data.get("duplicates_skipped") or 0) > 0:
        return None

    raw_errors = [e for e in (data.get("errors") or []) if e]
    raw_blocked = [b for b in (data.get("blocked_sites") or []) if b]
    if not raw_errors and not raw_blocked:
        return None

    sources_set = set(unique_sources)
    alias_to_target: dict[str, str] = {}
    for target in unique_sources:
        alias_to_target[target] = target
        spec = get_source(target) or resolve_source_by_url_or_id(target)
        if spec is not None:
            for alias in (spec.id, spec.name, spec.home_url, spec.origin):
                cleaned = str(alias or "").strip()
                if cleaned and cleaned not in alias_to_target:
                    alias_to_target[cleaned] = target

    failed_targets: set[str] = set()
    reason_parts: list[str] = []

    def _consume_entry(entry: Any, *, reason_key: str, default_reason: str) -> None:
        if isinstance(entry, dict):
            sid = str(entry.get("source_id") or "").strip()
            site = str(entry.get("site") or "").strip()
            home_url = str(entry.get("home_url") or "").strip()
            reason = str(
                entry.get(reason_key)
                or entry.get("error")
                or entry.get("reason")
                or default_reason
            ).strip()

            matched_target: str | None = None
            if sid and sid != "custom" and sid in sources_set:
                matched_target = sid
            elif site and site in sources_set:
                matched_target = site
            elif home_url and home_url in sources_set:
                matched_target = home_url
            elif sid and sid != "custom" and sid in alias_to_target:
                matched_target = alias_to_target[sid]
            elif site and site in alias_to_target:
                matched_target = alias_to_target[site]
            elif home_url and home_url in alias_to_target:
                matched_target = alias_to_target[home_url]
            elif sid == "custom" and "custom" in sources_set:
                matched_target = "custom"
            elif len(unique_sources) == 1:
                matched_target = unique_sources[0]

            if matched_target is not None:
                failed_targets.add(matched_target)

            label = site or sid or home_url or matched_target or "未知站点"
            if reason:
                reason_parts.append(f"{label}（{reason[:80]}）")
            else:
                reason_parts.append(label)
        else:
            text = str(entry).strip()
            if text in sources_set:
                failed_targets.add(text)
            elif len(unique_sources) == 1:
                failed_targets.add(unique_sources[0])
            if text:
                reason_parts.append(text[:80])

    for err in raw_errors:
        _consume_entry(err, reason_key="error", default_reason="请求异常")
    for blk in raw_blocked:
        _consume_entry(blk, reason_key="reason", default_reason="触发访问拦截")

    if not sources_set.issubset(failed_targets):
        return None

    deduped_reasons = list(dict.fromkeys(reason_parts))
    preview = "；".join(deduped_reasons[:3])
    suffix = f" 等 {len(deduped_reasons)} 项异常" if len(deduped_reasons) > 3 else ""
    summary = f"全部 {len(unique_sources)} 个采集源均失败"
    if preview:
        summary = f"{summary}：{preview}{suffix}"
    return summary[:500]


class NewsCrawlerSkill(Skill):
    name = "news_crawler"
    description = "六张网多源招投标公告深网采集与结构化提取"
    category = "news"
    version = "2.1.0"
    triggers = ["爬虫", "采集", "抓取", "监控", "招投标", "标讯"]

    async def execute(self, ctx: SkillContext) -> SkillResult:
        keywords = str(ctx.parameters.get("keywords") or "")
        exclude_keywords = str(ctx.parameters.get("exclude_keywords") or "")
        must_contain = str(ctx.parameters.get("must_contain_keywords") or "")
        sites: list[str] = list(ctx.parameters.get("sites") or [])
        biz_nets: list[str] = list(ctx.parameters.get("biz_nets") or [])
        channels: list[str] = list(ctx.parameters.get("channels") or [])
        lookback_hours = int(ctx.parameters.get("lookback_hours") or 72)
        max_pages = int(ctx.parameters.get("max_pages") or 2)
        max_items_per_source = int(ctx.parameters.get("max_items_per_source") or 25)
        pace = str(ctx.parameters.get("pace") or "fast")
        existing_fps = set(ctx.parameters.get("existing_fingerprints") or [])
        raw_strict = ctx.parameters.get("strict_filter")
        strict_filter = True if raw_strict is None else bool(raw_strict)
        concurrency = max(1, int(ctx.parameters.get("concurrency") or 4))
        progress_callback = ctx.parameters.get("progress_callback")

        engine = TenderCrawlerEngine(pace=pace)
        data = await engine.crawl(
            source_ids=sites,
            biz_nets=biz_nets,
            channel_codes=channels or None,
            keywords=keywords,
            exclude_keywords=exclude_keywords,
            must_contain_keywords=must_contain,
            lookback_hours=lookback_hours,
            max_pages=max_pages,
            max_items_per_source=max_items_per_source,
            existing_fingerprints=existing_fps,
            strict_filter=strict_filter,
            concurrency=concurrency,
            progress_callback=progress_callback,
        )
        all_failed_error = summarize_all_sources_failure(data)
        if all_failed_error is not None:
            return SkillResult(success=False, error=all_failed_error, data=data)
        return SkillResult(success=True, data=data)

    def _get_default_sites(self) -> list[str]:
        return [s.id for s in SOURCES]


class AISemanticFilterSkill(Skill):
    name = "ai_semantic_filter"
    description = "AI语义过滤(判断标讯与企业画像相关性)"
    category = "news"
    version = "1.2.0"
    triggers = ["语义过滤", "相关性", "AI过滤"]

    async def execute(self, ctx: SkillContext) -> SkillResult:
        items: list[dict[str, Any]] = ctx.parameters.get("items", [])
        company_profile = ctx.parameters.get("company_profile", "")
        threshold = float(ctx.parameters.get("threshold", 0.6))

        if not items:
            return SkillResult(success=True, data={"filtered": [], "total": 0, "relevant": 0, "threshold": threshold})

        if not company_profile:
            return SkillResult(
                success=True,
                data={"filtered": items, "total": len(items), "relevant": len(items), "threshold": threshold},
            )

        if ctx.llm is None:
            return SkillResult(success=False, error="AI 模型调用失败，请检查模型配置：未配置可用 LLM 客户端")

        batch_size = 10
        batches = [items[i : i + batch_size] for i in range(0, len(items), batch_size)]
        sem = asyncio.Semaphore(2)

        async def _score_batch(batch: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], str | None]:
            batch_text = ""
            for idx, item in enumerate(batch):
                title = item.get("title", "")
                purchaser = item.get("purchaser") or "未知"
                budget = item.get("budget") or "未披露"
                area = item.get("area") or "全国"
                content = (item.get("content") or "")[:350]
                batch_text += (
                    f"\n---标讯{idx + 1}---\n"
                    f"标题: {title}\n采购人: {purchaser} | 地区: {area} | 预算: {budget}\n"
                    f"摘要: {content}\n"
                )

            messages = [
                {
                    "role": "system",
                    "content": (
                        f"你是招投标商机匹配专家。根据企业画像判断每条标讯是否值得该企业跟进投标。\n\n"
                        f"企业画像: {company_profile}\n\n"
                        "对每条标讯返回JSON:\n"
                        '{\n  "results": [\n'
                        '    {"index": 1, "relevant": true, "score": 0.85, "reason": "判断理由"}\n'
                        "  ]\n}\n\n"
                        f"相关性阈值: {threshold}，score >= {threshold} 为相关。"
                    ),
                },
                {"role": "user", "content": batch_text},
            ]

            async with sem:
                try:
                    result = await ctx.llm.collect_json(messages=messages, temperature=0.1)
                    if not isinstance(result, dict) or not isinstance(result.get("results"), list):
                        raise ValueError("模型未返回有效的 results JSON 结构")
                    batch_relevant: list[dict[str, Any]] = []
                    for r in result["results"]:
                        if not isinstance(r, dict):
                            continue
                        idx = int(r.get("index", 0)) - 1
                        if 0 <= idx < len(batch):
                            score = float(r.get("score", 0) or 0)
                            reason = str(r.get("reason", "") or "")
                            batch[idx]["relevance_score"] = score
                            meta = dict(batch[idx].get("extra_meta") or {})
                            meta["relevance_reason"] = reason
                            batch[idx]["extra_meta"] = meta
                            batch[idx]["relevance_reason"] = reason
                            if score >= threshold:
                                batch_relevant.append(batch[idx])
                    return batch_relevant, None
                except Exception as exc:
                    logger.warning("AI语义过滤批次失败: %s", exc)
                    return [], str(exc) or exc.__class__.__name__

        batch_outcomes = await asyncio.gather(*(_score_batch(b) for b in batches))

        relevant_items: list[dict[str, Any]] = []
        failed_batches = 0
        last_err = ""
        for batch_relevant, err in batch_outcomes:
            if err is not None:
                failed_batches += 1
                last_err = err
            else:
                relevant_items.extend(batch_relevant)

        if failed_batches == len(batches):
            return SkillResult(
                success=False,
                error=f"AI 模型调用失败，请检查模型配置：{last_err}",
            )

        warnings: list[str] = []
        if failed_batches > 0:
            detail = f"（{last_err[:120]}）" if last_err else ""
            warnings.append(
                f"共 {len(batches)} 个 AI 评分批次中有 {failed_batches} 个批次调用失败{detail}，部分标讯未完成打分，结果可能不完整"
            )

        return SkillResult(
            success=True,
            data={
                "filtered": relevant_items,
                "total": len(items),
                "relevant": len(relevant_items),
                "threshold": threshold,
                "failed_batches": failed_batches,
                "total_batches": len(batches),
                "warnings": warnings,
            },
            warnings=warnings,
        )


# NotificationSkill 已独立迁移至 notification_skill.py，此处保留重导出以兼容既有导入路径
from services.news.skills.notification_skill import NotificationSkill  # noqa: E402, F401
