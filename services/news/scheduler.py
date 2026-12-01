"""单机免 Redis 内置招投标定时监控调度器与多平台群机器人 Webhook 推送。"""
from __future__ import annotations

import asyncio
import logging
import os
from datetime import datetime, timedelta
from typing import Any

import httpx
from sqlalchemy import select

from core.skill_engine.base import SkillContext
from core.usage_context import usage_scope
from services.database import async_session, is_db_ready
from services.models import MonitoringTask, User
from services.news.skills.notification_skill import send_in_app_notification

logger = logging.getLogger(__name__)


def format_notice_summary(task_name: str, items: list[dict[str, Any]], saved_count: int) -> str:
    """格式化新入库标讯的中文摘要（用于站内通知与群机器人推送）。"""
    header = f"【BidMaster Pro 标讯监控】任务「{task_name}」发现 {saved_count} 条新标讯："
    lines = [header]
    for idx, item in enumerate(items[:5], start=1):
        title = str(item.get("title") or "未命名公告").strip()
        budget = str(item.get("budget") or "").strip()
        area = str(item.get("area") or "").strip()
        end_time = str(item.get("tender_end_time") or "").strip()
        url = str(item.get("url") or "").strip()

        parts = [f"{idx}. {title}"]
        meta_bits: list[str] = []
        if area:
            meta_bits.append(area)
        if budget:
            meta_bits.append(f"预算:{budget}")
        if end_time:
            meta_bits.append(f"截止:{end_time}")
        if meta_bits:
            parts.append(f"（{' | '.join(meta_bits)}）")
        if url and not url.startswith("https://manual.local/"):
            parts.append(f" {url}")
        lines.append("".join(parts))

    if saved_count > 5:
        lines.append(f"...等共 {saved_count} 条，请打开软件「标讯搜索库」查看全部。")
    return "\n".join(lines)


def build_webhook_payload(
    webhook_url: str,
    title: str,
    summary_text: str,
    *,
    saved_count: int = 0,
    items: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """根据群机器人地址自动适配飞书 / 钉钉 / 企业微信及通用 JSON Webhook 协议。"""
    lower_url = (webhook_url or "").strip().lower()
    if "open.feishu.cn" in lower_url or "open.larksuite.com" in lower_url:
        return {
            "msg_type": "text",
            "content": {"text": summary_text},
        }
    if "oapi.dingtalk.com" in lower_url or "qyapi.weixin.qq.com" in lower_url:
        return {
            "msgtype": "text",
            "text": {"content": summary_text},
        }
    return {
        "title": title,
        "content": summary_text,
        "saved_count": saved_count,
        "type": "bid_news",
        "items": [
            {
                "title": str(it.get("title") or ""),
                "budget": it.get("budget"),
                "area": it.get("area"),
                "source": it.get("source"),
                "tender_end_time": it.get("tender_end_time"),
                "url": str(it.get("url") or ""),
            }
            for it in (items or [])[:10]
        ],
    }


async def push_webhook_notification(
    webhook_url: str,
    title: str,
    summary_text: str,
    *,
    saved_count: int = 0,
    items: list[dict[str, Any]] | None = None,
    timeout: float = 10.0,
) -> bool:
    """异步推送标讯摘要至配置的 Webhook，异常仅记录警告不阻断主流程。"""
    target = (webhook_url or "").strip()
    if not target.startswith(("http://", "https://")):
        return False

    payload = build_webhook_payload(
        target,
        title,
        summary_text,
        saved_count=saved_count,
        items=items,
    )
    try:
        async with httpx.AsyncClient(timeout=timeout, follow_redirects=True) as client:
            resp = await client.post(target, json=payload)
            if 200 <= resp.status_code < 300:
                return True
            logger.warning("标讯 Webhook 推送返回状态码 %s: %s", resp.status_code, resp.text[:200])
            return False
    except Exception as exc:
        logger.warning("标讯 Webhook 推送失败 (%s): %s", target[:80], exc)
        return False


class NewsMonitorScheduler:
    """进程内轻量异步定时监控调度器（无需 Redis / Celery 即可自动巡检）。"""

    def __init__(self, poll_interval_seconds: float = 45.0) -> None:
        self.poll_interval_seconds = max(5.0, float(poll_interval_seconds))
        self._running: bool = False
        self._task: asyncio.Task[None] | None = None
        self._lock = asyncio.Lock()
        self._last_tick_at: datetime | None = None
        self._active_tasks_count: int = 0

    def start(self) -> None:
        if self._running and self._task is not None and not self._task.done():
            return
        self._running = True
        self._task = asyncio.create_task(self._loop(), name="news-monitor-scheduler")
        logger.info("内置招投标定时监控调度器已启动（巡检周期 %.0fs）", self.poll_interval_seconds)

    async def stop(self) -> None:
        self._running = False
        task = self._task
        self._task = None
        if task is not None and not task.done():
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass
            except Exception as exc:
                logger.debug("停止监控调度器时忽略异常: %s", exc)
        logger.info("内置招投标定时监控调度器已停止")

    def status(self) -> dict[str, Any]:
        is_running = bool(self._running and self._task is not None and not self._task.done())
        return {
            "running": is_running,
            "last_tick_at": self._last_tick_at.isoformat() if self._last_tick_at else None,
            "active_tasks_count": int(self._active_tasks_count),
        }

    async def _loop(self) -> None:
        while self._running:
            try:
                await self.run_due_tasks_once()
            except asyncio.CancelledError:
                break
            except Exception as exc:
                logger.warning("标讯定时监控巡检异常: %s", exc)
            try:
                await asyncio.sleep(self.poll_interval_seconds)
            except asyncio.CancelledError:
                break

    async def run_due_tasks_once(self) -> list[dict[str, Any]]:
        """执行一次到期巡检：抓取到期任务、去重入库、写入站内通知并推送 Webhook。"""
        async with self._lock:
            self._last_tick_at = datetime.now()
            if not is_db_ready():
                return []

            from services.llm_factory import get_llm_gateway
            from services.news.skills.news_crawler_skill import NewsCrawlerSkill
            from services.routers.news import _get_user_fingerprints, _save_crawl_results

            session_factory = async_session()
            executed: list[dict[str, Any]] = []

            async with session_factory() as db:
                res = await db.execute(
                    select(MonitoringTask).where(MonitoringTask.enabled == True)
                )
                enabled_tasks = res.scalars().all()
                self._active_tasks_count = len(enabled_tasks)
                if not enabled_tasks:
                    return []

                now = datetime.now()
                due_tasks: list[MonitoringTask] = []
                for task in enabled_tasks:
                    interval_min = max(1, int(task.interval_minutes or 60))
                    if task.last_run_at is None or (now - task.last_run_at) >= timedelta(minutes=interval_min):
                        due_tasks.append(task)

                if not due_tasks:
                    return []

                due_user_ids = {str(t.user_id) for t in due_tasks if t.user_id}
                user_name_map: dict[str, str] = {}
                if due_user_ids:
                    u_rows = (
                        await db.execute(
                            select(User.id, User.name).where(User.id.in_(due_user_ids))
                        )
                    ).all()
                    user_name_map = {str(uid): str(uname or "") for uid, uname in u_rows}

                gateway = get_llm_gateway()
                skill = NewsCrawlerSkill()

                for task in due_tasks:
                    task_uid = str(task.user_id or "")
                    with usage_scope(
                        user_id=task_uid,
                        user_name=user_name_map.get(task_uid, ""),
                        scene="news_monitor",
                        source="scheduler",
                        action=str(task.name or "")[:80],
                        task_id=str(task.id),
                    ):
                        try:
                            existing_fps = await _get_user_fingerprints(db, task_uid)
                            ctx = SkillContext(
                                project_id="",
                                db=db,
                                llm=gateway,
                                parameters={
                                    "task_id": str(task.id),
                                    "keywords": task.keywords or "",
                                    "exclude_keywords": task.exclude_keywords or "",
                                    "must_contain_keywords": task.must_contain_keywords or "",
                                    "sites": task.sites or [],
                                    "biz_nets": task.biz_nets or [],
                                    "lookback_hours": task.lookback_hours or 72,
                                    "max_pages": task.max_pages or 2,
                                    "strict_filter": True,
                                    "existing_fingerprints": existing_fps,
                                },
                            )
                            skill_result = await skill.safe_execute(ctx)
                            if not skill_result.success:
                                executed.append({
                                    "task_id": str(task.id),
                                    "name": task.name,
                                    "status": "failed",
                                    "saved_count": 0,
                                    "error": skill_result.error,
                                })
                                continue

                            data = skill_result.data or {}
                            items = data.get("results", [])
                            saved_count = await _save_crawl_results(db, str(task.id), items)
                            task.last_run_at = datetime.now()

                            notified = False
                            webhook_sent = False
                            if saved_count > 0:
                                notif_title = f"监控任务「{task.name}」发现 {saved_count} 条新标讯"
                                summary_text = format_notice_summary(task.name, items, saved_count)
                                await send_in_app_notification(
                                    db,
                                    task_uid,
                                    title=notif_title,
                                    content=summary_text,
                                )
                                notified = True

                                webhook_target = (
                                    (getattr(task, "webhook_url", None) or "").strip()
                                    or (os.getenv("BIDMASTER_WEBHOOK_URL") or "").strip()
                                )
                                if webhook_target:
                                    webhook_sent = await push_webhook_notification(
                                        webhook_target,
                                        notif_title,
                                        summary_text,
                                        saved_count=saved_count,
                                        items=items,
                                    )

                            await db.commit()
                            executed.append({
                                "task_id": str(task.id),
                                "name": task.name,
                                "status": "completed",
                                "crawled_count": int(data.get("total_crawled", len(items))),
                                "saved_count": saved_count,
                                "notified": notified,
                                "webhook_sent": webhook_sent,
                            })
                        except Exception as exc:
                            await db.rollback()
                            logger.warning("定时监控任务 %s (%s) 执行异常: %s", task.id, task.name, exc)
                            executed.append({
                                "task_id": str(task.id),
                                "name": task.name,
                                "status": "error",
                                "saved_count": 0,
                                "error": str(exc)[:200],
                            })

            return executed


_scheduler: NewsMonitorScheduler | None = None


def get_news_scheduler() -> NewsMonitorScheduler:
    global _scheduler
    if _scheduler is None:
        _scheduler = NewsMonitorScheduler(poll_interval_seconds=45.0)
    return _scheduler
