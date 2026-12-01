"""全链路用量日志异步批量落库器（UsageLogWriter）。

- `submit(event)` 同步、线程安全、O(1) 入队；
- 后台协程每 2s 或缓冲达到 100 条时以独立短事务批量 INSERT 到 `usage_logs`；
- 瞬时写库失败（例如 SQLite WAL 写锁冲突）时放回队列头部下次重试；单条坏数据自动隔离丢弃记 warning，绝不向业务抛错；
- `flush_now()` 供管理端查询前即时刷盘与单元测试确定性落库。
"""

from __future__ import annotations

import asyncio
import logging
import threading
from collections import deque
from datetime import datetime
from typing import Any

from sqlalchemy.exc import (
    DataError,
    IntegrityError,
    InterfaceError,
    OperationalError,
    ProgrammingError,
    StatementError,
)

from core.usage_context import register_usage_sink, unregister_usage_sink
from services.database import async_session, is_db_ready
from services.models import UsageLog

logger = logging.getLogger(__name__)

_MAX_UNKNOWN_ROW_RETRIES = 3


def _is_transient_db_error(exc: Exception) -> bool:
    if isinstance(exc, (OperationalError, InterfaceError, TimeoutError, ConnectionError, OSError)):
        return True
    msg = str(exc).lower()
    return any(k in msg for k in ("locked", "busy", "timeout", "connection", "pool", "closed"))


def _is_permanent_bad_row_error(exc: Exception) -> bool:
    return isinstance(exc, (DataError, IntegrityError, StatementError, ProgrammingError, ValueError, TypeError))


def _to_int(value: Any, default: int = 0) -> int:
    try:
        return int(value) if value is not None else default
    except (TypeError, ValueError):
        return default


def _normalize_event(event: dict[str, Any]) -> dict[str, Any]:
    created_at = event.get("created_at")
    if not isinstance(created_at, datetime):
        created_at = datetime.now()

    user_id = str(event.get("user_id") or "").strip()[:36] or None
    project_id = str(event.get("project_id") or "").strip()[:36] or None
    prompt_tokens = max(0, _to_int(event.get("prompt_tokens"), 0))
    completion_tokens = max(0, _to_int(event.get("completion_tokens"), 0))
    total_tokens = max(0, _to_int(event.get("total_tokens"), prompt_tokens + completion_tokens))
    if total_tokens == 0 and (prompt_tokens > 0 or completion_tokens > 0):
        total_tokens = prompt_tokens + completion_tokens

    return {
        "created_at": created_at,
        "user_id": user_id,
        "user_name": str(event.get("user_name") or "")[:100],
        "project_id": project_id,
        "project_name": str(event.get("project_name") or "")[:200],
        "scene": (str(event.get("scene") or "other").strip() or "other")[:40],
        "action": str(event.get("action") or "")[:80],
        "source": (str(event.get("source") or "api").strip() or "api")[:16],
        "task_id": str(event.get("task_id") or "")[:36],
        "capability": (str(event.get("capability") or "llm").strip() or "llm")[:16],
        "provider_id": str(event.get("provider_id") or "")[:64],
        "provider_name": str(event.get("provider_name") or "")[:120],
        "model": str(event.get("model") or "")[:200],
        "protocol": str(event.get("protocol") or "")[:40],
        "prompt_tokens": prompt_tokens,
        "completion_tokens": completion_tokens,
        "total_tokens": total_tokens,
        "input_texts": max(0, _to_int(event.get("input_texts"), 0)),
        "images_count": max(0, _to_int(event.get("images_count"), 0)),
        "image_size": str(event.get("image_size") or "")[:32],
        "latency_ms": max(0, _to_int(event.get("latency_ms"), 0)),
        "is_stream": bool(event.get("is_stream", False)),
        "estimated": bool(event.get("estimated", False)),
    }


class UsageLogWriter:
    def __init__(
        self,
        *,
        flush_interval_seconds: float = 2.0,
        batch_size: int = 100,
        max_buffer_size: int = 10_000,
    ) -> None:
        self._flush_interval = max(0.1, float(flush_interval_seconds))
        self._batch_size = max(1, int(batch_size))
        self._max_buffer = max(100, int(max_buffer_size))

        self._lock = threading.Lock()
        self._queue: deque[dict[str, Any]] = deque()
        self._dropped_count = 0

        self._loop: asyncio.AbstractEventLoop | None = None
        self._task: asyncio.Task | None = None
        self._stop_event: asyncio.Event | None = None
        self._wake_event: asyncio.Event | None = None
        self._flush_lock: asyncio.Lock | None = None
        self._flush_lock_loop: asyncio.AbstractEventLoop | None = None

    def _get_flush_lock(self) -> asyncio.Lock:
        loop = asyncio.get_running_loop()
        if self._flush_lock is None or self._flush_lock_loop is not loop:
            self._flush_lock = asyncio.Lock()
            self._flush_lock_loop = loop
        return self._flush_lock

    @property
    def pending_count(self) -> int:
        with self._lock:
            return len(self._queue)

    def submit(self, event: dict[str, Any]) -> None:
        """同步、线程安全、O(1) 提交一条用量事件进入落库缓冲队列。"""
        if not isinstance(event, dict):
            return
        normalized = _normalize_event(event)

        should_wake = False
        with self._lock:
            if len(self._queue) >= self._max_buffer:
                self._queue.popleft()
                self._dropped_count += 1
                if self._dropped_count == 1 or self._dropped_count % 100 == 0:
                    logger.warning(
                        "UsageLogWriter 缓冲已满(%d)，已丢弃最旧记录累计 %d 条",
                        self._max_buffer,
                        self._dropped_count,
                    )
            self._queue.append(normalized)
            should_wake = len(self._queue) >= self._batch_size

        if should_wake and self._loop is not None and self._wake_event is not None:
            try:
                if not self._loop.is_closed():
                    self._loop.call_soon_threadsafe(self._wake_event.set)
            except Exception:
                pass

    async def start(self) -> None:
        """注册 usage sink 并启动后台批量刷盘协程。"""
        register_usage_sink(self.submit)
        loop = asyncio.get_running_loop()
        if self._task is not None and not self._task.done() and self._loop is loop:
            return
        self._loop = loop
        self._stop_event = asyncio.Event()
        self._wake_event = asyncio.Event()
        self._task = asyncio.create_task(self._run_loop(), name="usage-log-writer")

    async def stop(self) -> None:
        """先注销 sink，再停止后台协程并把残留队列全部刷盘。"""
        unregister_usage_sink(self.submit)
        if self._stop_event is not None:
            self._stop_event.set()
        if self._wake_event is not None:
            self._wake_event.set()

        task = self._task
        self._task = None
        if task is not None and not task.done():
            try:
                await asyncio.wait_for(task, timeout=5.0)
            except asyncio.TimeoutError:
                task.cancel()
                try:
                    await task
                except asyncio.CancelledError:
                    pass
            except Exception as exc:
                logger.warning("停止 UsageLogWriter 后台任务异常: %s", exc)

        await self.flush_now()
        self._loop = None
        self._stop_event = None
        self._wake_event = None

    async def _run_loop(self) -> None:
        stop_event = self._stop_event
        wake_event = self._wake_event
        while stop_event is not None and not stop_event.is_set():
            try:
                if wake_event is not None:
                    await asyncio.wait_for(wake_event.wait(), timeout=self._flush_interval)
                    wake_event.clear()
                else:
                    await asyncio.sleep(self._flush_interval)
            except asyncio.TimeoutError:
                pass
            except asyncio.CancelledError:
                break

            try:
                await self.flush_now()
            except asyncio.CancelledError:
                break
            except Exception as exc:
                logger.warning("UsageLogWriter 周期刷盘异常（已忽略）: %s", exc)

    def _requeue_front(self, batch: list[dict[str, Any]]) -> None:
        if not batch:
            return
        with self._lock:
            space = self._max_buffer - len(self._queue)
            if space <= 0:
                dropped = len(batch)
                self._dropped_count += dropped
                logger.warning(
                    "UsageLogWriter 缓冲已满(%d)，重试放回时丢弃最旧 %d 条记录（保留最新事件）",
                    self._max_buffer,
                    dropped,
                )
                return
            if len(batch) > space:
                dropped = len(batch) - space
                self._dropped_count += dropped
                logger.warning(
                    "UsageLogWriter 缓冲容量不足(%d)，重试放回时丢弃最旧 %d 条记录",
                    self._max_buffer,
                    dropped,
                )
                to_keep = batch[-space:]
            else:
                to_keep = batch
            for item in reversed(to_keep):
                self._queue.appendleft(item)

    @staticmethod
    def _strip_internal_meta(item: dict[str, Any]) -> dict[str, Any]:
        return {k: v for k, v in item.items() if not str(k).startswith("_")}

    async def _flush_chunk_individually(
        self,
        chunk: list[dict[str, Any]],
    ) -> tuple[int, list[dict[str, Any]]]:
        """整批 INSERT 失败后的逐条隔离回退：

        - 有效行照常落库；
        - 单条数据/类型/约束异常或重复未知异常超限的坏行直接丢弃并记 warning，防止毒丸阻塞整批；
        - 若遇到瞬时 DB/写锁故障，保留当前及后续未尝试行放回队列等待下轮重试。
        """
        written = 0
        for idx, item in enumerate(chunk):
            clean_item = self._strip_internal_meta(item)
            try:
                row = UsageLog(**clean_item)
                session_factory = async_session()
                async with session_factory() as session:
                    session.add(row)
                    await session.commit()
                written += 1
            except Exception as row_exc:
                if _is_transient_db_error(row_exc):
                    logger.warning(
                        "UsageLogWriter 逐条回退遇到瞬时库异常，放回剩余 %d 条待重试: %s",
                        len(chunk) - idx,
                        row_exc,
                    )
                    return written, chunk[idx:]

                retries = int(item.get("_retry_count") or 0) + 1
                if _is_permanent_bad_row_error(row_exc) or retries >= _MAX_UNKNOWN_ROW_RETRIES:
                    logger.warning(
                        "UsageLogWriter 隔离并丢弃单条坏数据(model=%s user=%s err=%s)",
                        clean_item.get("model"),
                        clean_item.get("user_id"),
                        row_exc,
                    )
                    continue

                item_copy = dict(item)
                item_copy["_retry_count"] = retries
                logger.warning(
                    "UsageLogWriter 单条写库异常（第 %d/%d 次），放回重试: %s",
                    retries,
                    _MAX_UNKNOWN_ROW_RETRIES,
                    row_exc,
                )
                return written, [item_copy, *chunk[idx + 1 :]]
        return written, []

    async def flush_now(self) -> int:
        """将当前缓冲区内的所有事件批量写入 usage_logs；整批失败时自动区分瞬时故障重试或逐条隔离坏数据。"""
        lock = self._get_flush_lock()
        async with lock:
            if not is_db_ready():
                return 0

            with self._lock:
                if not self._queue:
                    return 0
                drained = list(self._queue)
                self._queue.clear()

            written = 0
            chunk_size = max(self._batch_size, 200)
            for idx in range(0, len(drained), chunk_size):
                chunk = drained[idx : idx + chunk_size]
                try:
                    rows = [UsageLog(**self._strip_internal_meta(item)) for item in chunk]
                    session_factory = async_session()
                    async with session_factory() as session:
                        session.add_all(rows)
                        await session.commit()
                    written += len(rows)
                except Exception as exc:
                    if _is_transient_db_error(exc):
                        logger.warning(
                            "UsageLogWriter 批量落库失败，放回队列待重试(count=%d): %s",
                            len(drained) - idx,
                            exc,
                        )
                        self._requeue_front(drained[idx:])
                        break

                    logger.warning(
                        "UsageLogWriter 批量落库遇到非瞬时异常(count=%d)，回退逐条隔离写入: %s",
                        len(chunk),
                        exc,
                    )
                    item_written, retry_leftover = await self._flush_chunk_individually(chunk)
                    written += item_written
                    if retry_leftover:
                        self._requeue_front(retry_leftover + drained[idx + chunk_size :])
                        break
            return written

    def clear_buffer(self) -> None:
        """清空内存缓冲区（仅用于单测隔离）。"""
        with self._lock:
            self._queue.clear()
            self._dropped_count = 0


_writer_instance: UsageLogWriter | None = None
_writer_lock = threading.Lock()


def get_usage_log_writer() -> UsageLogWriter:
    global _writer_instance
    if _writer_instance is None:
        with _writer_lock:
            if _writer_instance is None:
                _writer_instance = UsageLogWriter()
    return _writer_instance
