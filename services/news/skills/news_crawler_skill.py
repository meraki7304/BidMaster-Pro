from __future__ import annotations

import logging
from typing import Any

from core.skill_engine.base import Skill, SkillContext, SkillResult
from services.news.catalog import SOURCES
from services.news.crawler_engine import TenderCrawlerEngine

logger = logging.getLogger(__name__)


class NewsCrawlerSkill(Skill):
    name = "news_crawler"
    description = "六张网多源招投标公告深网采集与结构化提取"
    category = "news"
    version = "2.0.0"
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
        )
        return SkillResult(success=True, data=data)

    def _get_default_sites(self) -> list[str]:
        return [s.id for s in SOURCES]


class AISemanticFilterSkill(Skill):
    name = "ai_semantic_filter"
    description = "AI语义过滤(判断标讯与企业画像相关性)"
    category = "news"
    version = "1.1.0"
    triggers = ["语义过滤", "相关性", "AI过滤"]

    async def execute(self, ctx: SkillContext) -> SkillResult:
        items: list[dict[str, Any]] = ctx.parameters.get("items", [])
        company_profile = ctx.parameters.get("company_profile", "")
        threshold = float(ctx.parameters.get("threshold", 0.6))

        if not items:
            return SkillResult(success=True, data={"filtered": [], "total": 0, "relevant": 0})

        if not company_profile:
            return SkillResult(success=True, data={"filtered": items, "total": len(items), "relevant": len(items)})

        relevant_items: list[dict[str, Any]] = []
        batch_size = 5

        for i in range(0, len(items), batch_size):
            batch = items[i : i + batch_size]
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

            try:
                result = await ctx.llm.collect_json(messages=messages, temperature=0.1)
                if result and "results" in result:
                    for r in result["results"]:
                        idx = int(r.get("index", 0)) - 1
                        if 0 <= idx < len(batch):
                            score = float(r.get("score", 0))
                            batch[idx]["relevance_score"] = score
                            meta = dict(batch[idx].get("extra_meta") or {})
                            meta["relevance_reason"] = r.get("reason", "")
                            batch[idx]["extra_meta"] = meta
                            batch[idx]["relevance_reason"] = r.get("reason", "")
                            if score >= threshold:
                                relevant_items.append(batch[idx])
            except Exception as e:
                logger.warning("AI语义过滤失败: %s", e)
                relevant_items.extend(batch)

        return SkillResult(
            success=True,
            data={
                "filtered": relevant_items,
                "total": len(items),
                "relevant": len(relevant_items),
                "threshold": threshold,
            },
        )


class NotificationSkill(Skill):
    name = "notification"
    description = "多通道通知推送"
    category = "news"
    version = "1.0.0"
    triggers = ["通知", "推送", "提醒"]

    async def execute(self, ctx: SkillContext) -> SkillResult:
        title = ctx.parameters.get("title", "招标资讯通知")
        content = ctx.parameters.get("content", "")
        channels = ctx.parameters.get("channels", ["desktop"])
        webhook_url = ctx.parameters.get("webhook_url", "")
        email_to = ctx.parameters.get("email_to", "")

        results: dict[str, Any] = {}

        if "desktop" in channels:
            results["desktop"] = {"status": "sent", "title": title}

        if "webhook" in channels and webhook_url:
            try:
                import httpx

                async with httpx.AsyncClient(timeout=10) as client:
                    resp = await client.post(
                        webhook_url,
                        json={
                            "title": title,
                            "content": content,
                            "type": "bid_news",
                        },
                    )
                    results["webhook"] = {
                        "status": "sent" if resp.status_code == 200 else "failed",
                        "code": resp.status_code,
                    }
            except Exception as e:
                results["webhook"] = {"status": "failed", "error": str(e)}

        if "email" in channels and email_to:
            results["email"] = {"status": "configured", "to": email_to}

        return SkillResult(
            success=True,
            data={
                "notification_results": results,
                "channels_used": list(results.keys()),
            },
        )
