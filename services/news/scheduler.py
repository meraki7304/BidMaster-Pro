"""单机免 Redis 内置招投标定时监控调度器与多平台群机器人 Webhook 推送。"""
from __future__ import annotations

import asyncio
import logging
import os
from datetime import datetime, timedelta
from typing import Any, Callable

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


DEFAULT_BASE_BACKOFF_MINUTES = 5
DEFAULT_MAX_BACKOFF_MINUTES = 360
MAX_LAST_ERROR_LENGTH = 500


def _summarize_error(error: Any, default: str = "抓取失败") -> str:
    raw = str(error or "").strip()
    if not raw:
        return default
    return raw[:MAX_LAST_ERROR_LENGTH]


def calculate_retry_backoff(
    consecutive_failures: int,
    *,
    base_backoff_minutes: int = DEFAULT_BASE_BACKOFF_MINUTES,
    max_backoff_minutes: int = DEFAULT_MAX_BACKOFF_MINUTES,
) -> timedelta:
    """计算带封顶上限的指数退避时长：base * 2^(failures - 1)，封顶于 max_backoff_minutes。"""
    base = max(1, int(base_backoff_minutes))
    cap = max(base, int(max_backoff_minutes))
    failures = max(1, int(consecutive_failures))
    exponent = min(failures - 1, 30)
    delay_minutes = min(cap, base * (1 << exponent))
    return timedelta(minutes=delay_minutes)


def is_task_due(task: MonitoringTask, now: datetime) -> bool:
    """判断监控任务在给定时刻 now 是否到期应执行。

    - 若处于失败退避态（next_retry_at 非空）：仅在 now >= next_retry_at 时允许重试；
    - 若处于正常态（next_retry_at 为空）：首次未运行或距上次成功已满 interval_minutes 时执行。
    """
    if task.next_retry_at is not None:
        return now >= task.next_retry_at
    interval_min = max(1, int(task.interval_minutes or 60))
    if task.last_run_at is None:
        return True
    return (now - task.last_run_at) >= timedelta(minutes=interval_min)


def record_task_success(task: MonitoringTask, now: datetime) -> None:
    """记录任务抓取成功：更新尝试/成功时间并清零失败退避状态。"""
    task.last_attempt_at = now
    task.last_run_at = now
    task.consecutive_failures = 0
    task.next_retry_at = None
    task.last_error = ""


def record_task_failure(
    task: MonitoringTask,
    now: datetime,
    error: Any,
    *,
    base_backoff_minutes: int = DEFAULT_BASE_BACKOFF_MINUTES,
    max_backoff_minutes: int = DEFAULT_MAX_BACKOFF_MINUTES,
) -> timedelta:
    """记录任务抓取失败：递增连续失败计数并写入带上限的指数退避下次重试时间。"""
    failures = int(task.consecutive_failures or 0) + 1
    backoff = calculate_retry_backoff(
        failures,
        base_backoff_minutes=base_backoff_minutes,
        max_backoff_minutes=max_backoff_minutes,
    )
    task.last_attempt_at = now
    task.consecutive_failures = failures
    task.next_retry_at = now + backoff
    task.last_error = _summarize_error(error)
    return backoff


def reset_task_backoff(task: MonitoringTask) -> None:
    """清理过期的失败退避状态（重新启用或更新采集配置时调用）。"""
    task.consecutive_failures = 0
    task.next_retry_at = None
    task.last_error = ""


class NewsMonitorScheduler:
    """进程内轻量异步定时监控调度器（无需 Redis / Celery 即可自动巡检）。"""

    def __init__(
        self,
        poll_interval_seconds: float = 45.0,
        clock: Callable[[], datetime] | None = None,
        *,
        base_backoff_minutes: int = DEFAULT_BASE_BACKOFF_MINUTES,
        max_backoff_minutes: int = DEFAULT_MAX_BACKOFF_MINUTES,
    ) -> None:
        self.poll_interval_seconds = max(5.0, float(poll_interval_seconds))
        self._clock: Callable[[], datetime] = clock or datetime.now
        self.base_backoff_minutes = max(1, int(base_backoff_minutes))
        self.max_backoff_minutes = max(self.base_backoff_minutes, int(max_backoff_minutes))
        self._running: bool = False
        self._task: asyncio.Task[None] | None = None
        self._lock = asyncio.Lock()
        self._last_tick_at: datetime | None = None
        self._active_tasks_count: int = 0

    def _now(self) -> datetime:
        return self._clock()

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

    async def _persist_failure_in_clean_session(
        self,
        session_factory: Any,
        task_id: str,
        attempt_at: datetime,
        error: Any,
    ) -> dict[str, Any]:
        """在独立干净事务中持久化失败退避状态，防止异常回滚导致退避状态丢失。"""
        async with session_factory() as err_db:
            task = (
                await err_db.execute(
                    select(MonitoringTask).where(MonitoringTask.id == task_id)
                )
            ).scalar_one_or_none()
            if task is None:
                return {}
            backoff = record_task_failure(
                task,
                attempt_at,
                error,
                base_backoff_minutes=self.base_backoff_minutes,
                max_backoff_minutes=self.max_backoff_minutes,
            )
            await err_db.commit()
            return {
                "consecutive_failures": int(task.consecutive_failures or 0),
                "last_attempt_at": task.last_attempt_at.isoformat() if task.last_attempt_at else None,
                "next_retry_at": task.next_retry_at.isoformat() if task.next_retry_at else None,
                "backoff_minutes": int(backoff.total_seconds() // 60),
                "last_error": task.last_error or "",
            }

    async def run_due_tasks_once(self) -> list[dict[str, Any]]:
        """执行一次到期巡检：抓取到期任务、去重入库、写入站内通知并推送 Webhook。"""
        async with self._lock:
            tick_now = self._now()
            self._last_tick_at = tick_now
            if not is_db_ready():
                return []

            from services.llm_factory import get_llm_gateway
            from services.news.skills.news_crawler_skill import (
                NewsCrawlerSkill,
                summarize_all_sources_failure,
            )
            from services.routers.news import _get_global_fingerprints, _save_crawl_results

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

                due_meta: list[tuple[str, str, str]] = []
                due_user_ids: set[str] = set()
                for task in enabled_tasks:
                    if is_task_due(task, tick_now):
                        tid = str(task.id)
                        uid = str(task.user_id or "")
                        due_meta.append((tid, str(task.name or ""), uid))
                        if uid:
                            due_user_ids.add(uid)

                if not due_meta:
                    return []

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

            for task_id, fallback_name, fallback_uid in due_meta:
                task_name = fallback_name
                task_uid = fallback_uid
                is_skill_failure = False
                failed_error: str | None = None
                outcome_now: datetime | None = None
                completed_entry: dict[str, Any] | None = None
                webhook_job: tuple[str, str, str, int, list[dict[str, Any]]] | None = None

                try:
                    async with session_factory() as task_db:
                        try:
                            task = (
                                await task_db.execute(
                                    select(MonitoringTask).where(MonitoringTask.id == task_id)
                                )
                            ).scalar_one_or_none()
                            if task is None or not task.enabled:
                                continue
                            if not is_task_due(task, self._now()):
                                continue

                            task_name = str(task.name or "")
                            task_uid = str(task.user_id or "")

                            with usage_scope(
                                user_id=task_uid,
                                user_name=user_name_map.get(task_uid, ""),
                                scene="news_monitor",
                                source="scheduler",
                                action=task_name[:80],
                                task_id=task_id,
                            ):
                                existing_fps = await _get_global_fingerprints(task_db)
                                ctx = SkillContext(
                                    project_id="",
                                    db=task_db,
                                    llm=gateway,
                                    parameters={
                                        "task_id": task_id,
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
                                outcome_now = self._now()

                                if not skill_result.success:
                                    await task_db.rollback()
                                    is_skill_failure = True
                                    failed_error = skill_result.error
                                else:
                                    data = skill_result.data or {}
                                    all_failed_err = summarize_all_sources_failure(data)
                                    if all_failed_err is not None:
                                        await task_db.rollback()
                                        is_skill_failure = True
                                        failed_error = all_failed_err
                                    else:
                                        items = data.get("results", [])
                                        saved_count = await _save_crawl_results(task_db, task_id, items)
                                        record_task_success(task, outcome_now)

                                        notified = False
                                        if saved_count > 0:
                                            notif_title = f"监控任务「{task_name}」发现 {saved_count} 条新标讯"
                                            summary_text = format_notice_summary(task_name, items, saved_count)
                                            await send_in_app_notification(
                                                task_db,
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
                                                webhook_job = (
                                                    webhook_target,
                                                    notif_title,
                                                    summary_text,
                                                    saved_count,
                                                    items,
                                                )

                                        await task_db.commit()
                                        completed_entry = {
                                            "task_id": task_id,
                                            "name": task_name,
                                            "status": "completed",
                                            "crawled_count": int(data.get("total_crawled", len(items))),
                                            "saved_count": saved_count,
                                            "notified": notified,
                                            "webhook_sent": False,
                                            "last_attempt_at": outcome_now.isoformat(),
                                            "last_run_at": outcome_now.isoformat(),
                                            "consecutive_failures": 0,
                                            "next_retry_at": None,
                                        }
                        except Exception:
                            await task_db.rollback()
                            raise
                except Exception as exc:
                    attempt_at = self._now()
                    err_msg = _summarize_error(exc, default=exc.__class__.__name__)
                    failure_meta: dict[str, Any] = {}
                    try:
                        failure_meta = await self._persist_failure_in_clean_session(
                            session_factory,
                            task_id,
                            attempt_at,
                            err_msg,
                        )
                    except Exception as persist_exc:
                        logger.exception(
                            "定时监控任务 %s (%s) 持久化失败退避状态异常: %s",
                            task_id,
                            task_name,
                            persist_exc,
                        )
                    logger.warning(
                        "定时监控任务 %s (%s) 执行异常（连续失败 %s 次，下次重试 %s）: %s",
                        task_id,
                        task_name,
                        failure_meta.get("consecutive_failures"),
                        failure_meta.get("next_retry_at"),
                        exc,
                    )
                    executed.append({
                        "task_id": task_id,
                        "name": task_name,
                        "status": "error",
                        "saved_count": 0,
                        "error": str(exc)[:200],
                        "consecutive_failures": failure_meta.get("consecutive_failures"),
                        "last_attempt_at": failure_meta.get("last_attempt_at"),
                        "next_retry_at": failure_meta.get("next_retry_at"),
                    })
                    continue

                if is_skill_failure:
                    err_msg = _summarize_error(failed_error, default="抓取任务返回失败")
                    failure_meta = {}
                    try:
                        failure_meta = await self._persist_failure_in_clean_session(
                            session_factory,
                            task_id,
                            outcome_now or self._now(),
                            err_msg,
                        )
                    except Exception as persist_exc:
                        logger.exception(
                            "定时监控任务 %s (%s) 持久化失败退避状态异常: %s",
                            task_id,
                            task_name,
                            persist_exc,
                        )
                    logger.warning(
                        "定时监控任务 %s (%s) 抓取失败（连续失败 %s 次，下次重试 %s）: %s",
                        task_id,
                        task_name,
                        failure_meta.get("consecutive_failures"),
                        failure_meta.get("next_retry_at"),
                        err_msg[:200],
                    )
                    executed.append({
                        "task_id": task_id,
                        "name": task_name,
                        "status": "failed",
                        "saved_count": 0,
                        "error": failed_error,
                        "consecutive_failures": failure_meta.get("consecutive_failures"),
                        "last_attempt_at": failure_meta.get("last_attempt_at"),
                        "next_retry_at": failure_meta.get("next_retry_at"),
                    })
                    continue

                if completed_entry is not None:
                    if webhook_job is not None:
                        w_target, w_title, w_summary, w_saved, w_items = webhook_job
                        completed_entry["webhook_sent"] = await push_webhook_notification(
                            w_target,
                            w_title,
                            w_summary,
                            saved_count=w_saved,
                            items=w_items,
                        )
                    executed.append(completed_entry)

            return executed


_scheduler: NewsMonitorScheduler | None = None


def get_news_scheduler() -> NewsMonitorScheduler:
    global _scheduler
    if _scheduler is None:
        _scheduler = NewsMonitorScheduler(poll_interval_seconds=45.0)
    return _scheduler
