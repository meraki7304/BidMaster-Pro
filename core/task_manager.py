"""异步任务管理器。

解决 LLM 长耗时任务（大纲生成、内容生成等）前端超时问题。
模式：POST 立即返回 task_id → 前端轮询 GET /task/{task_id} 获取结果。
"""

from __future__ import annotations

import asyncio
import logging
import time
import uuid
from dataclasses import dataclass, field
from enum import Enum
from typing import Any, Callable, Coroutine

logger = logging.getLogger(__name__)


class TaskStatus(str, Enum):
    PENDING = "pending"
    RUNNING = "running"
    COMPLETED = "completed"
    FAILED = "failed"
    CANCELLED = "cancelled"


@dataclass
class AsyncTask:
    task_id: str
    task_type: str
    status: TaskStatus = TaskStatus.PENDING
    progress: float = 0.0
    progress_message: str = ""
    result: Any = None
    error: str | None = None
    created_at: float = field(default_factory=time.monotonic)
    started_at: float | None = None
    completed_at: float | None = None
    cancel_event: asyncio.Event = field(default_factory=asyncio.Event, repr=False)

    def to_dict(self) -> dict:
        elapsed = 0.0
        if self.started_at:
            end = self.completed_at or time.monotonic()
            elapsed = end - self.started_at
        return {
            "task_id": self.task_id,
            "task_type": self.task_type,
            "status": self.status.value,
            "progress": self.progress,
            "progress_message": self.progress_message,
            "result": self.result,
            "error": self.error,
            "elapsed_seconds": round(elapsed, 1),
        }


class TaskManager:
    """全局异步任务管理器（单例）"""

    _instance: TaskManager | None = None

    def __init__(self):
        self._tasks: dict[str, AsyncTask] = {}
        self._cleanup_interval = 300  # 5分钟清理一次
        self._max_task_age = 3600     # 1小时后清理
        self._default_timeout = 1800  # 单任务默认 30 分钟上限，防孤儿任务
        # 后台协程的强引用：asyncio 只持弱引用，不保存会被 GC 中途取消
        self._background_tasks: set[asyncio.Task] = set()
        self._cleanup_runner: asyncio.Task | None = None

    @classmethod
    def instance(cls) -> TaskManager:
        if cls._instance is None:
            cls._instance = cls()
        return cls._instance

    def create_task(self, task_type: str) -> AsyncTask:
        task = AsyncTask(task_id=str(uuid.uuid4()), task_type=task_type)
        self._tasks[task.task_id] = task
        self._ensure_cleanup_runner()
        logger.info(f"[TaskManager] 创建任务 task_id={task.task_id}, type={task_type}")
        return task

    def get_task(self, task_id: str) -> AsyncTask | None:
        return self._tasks.get(task_id)

    def cancel_task(self, task_id: str) -> bool:
        """请求取消任务。协作者通过 task.cancel_event 感知并提前退出。"""
        task = self._tasks.get(task_id)
        if not task or task.status not in (TaskStatus.PENDING, TaskStatus.RUNNING):
            return False
        task.cancel_event.set()
        task.status = TaskStatus.CANCELLED
        task.completed_at = time.monotonic()
        task.progress_message = "任务已取消"
        logger.info(f"[TaskManager] 任务取消 task_id={task_id}")
        return True

    async def submit(
        self,
        task_type: str,
        coro_fn: Callable[..., Coroutine],
        *args,
        pass_task: bool = False,
        timeout: float | None = None,
        **kwargs,
    ) -> AsyncTask:
        """提交异步任务并立即返回 task_id。

        Args:
            task_type: 任务类型（如 outline_gen, content_gen）
            coro_fn: 异步函数
            pass_task: 为 True 时以 coro_fn(task, *args, **kwargs) 调用，
                允许执行函数回写 task.progress / progress_message
            timeout: 任务超时秒数（默认 30 分钟），超时置为 FAILED
            *args, **kwargs: 传给 coro_fn 的参数
        """
        task = self.create_task(task_type)
        effective_timeout = timeout or self._default_timeout

        async def _run():
            task.status = TaskStatus.RUNNING
            task.started_at = time.monotonic()
            try:
                coro = coro_fn(task, *args, **kwargs) if pass_task else coro_fn(*args, **kwargs)
                result = await asyncio.wait_for(coro, timeout=effective_timeout)
                if task.status == TaskStatus.CANCELLED:
                    return
                task.result = result
                task.status = TaskStatus.COMPLETED
                task.progress = 1.0
                task.completed_at = time.monotonic()
                elapsed = task.completed_at - task.started_at
                logger.info(f"[TaskManager] 任务完成 task_id={task.task_id}, "
                            f"耗时={elapsed:.1f}s")
            except asyncio.TimeoutError:
                task.error = f"任务超时（超过 {int(effective_timeout)} 秒）"
                task.status = TaskStatus.FAILED
                task.completed_at = time.monotonic()
                logger.error(f"[TaskManager] 任务超时 task_id={task.task_id}")
            except asyncio.CancelledError:
                if task.status != TaskStatus.CANCELLED:
                    task.status = TaskStatus.CANCELLED
                    task.completed_at = time.monotonic()
            except Exception as e:
                if task.status == TaskStatus.CANCELLED:
                    return
                task.error = str(e)
                task.status = TaskStatus.FAILED
                task.completed_at = time.monotonic()
                logger.error(f"[TaskManager] 任务失败 task_id={task.task_id}, "
                             f"error={e}")

        bg = asyncio.create_task(_run())
        self._background_tasks.add(bg)
        bg.add_done_callback(self._background_tasks.discard)
        return task

    def _ensure_cleanup_runner(self):
        """启动周期清理协程（只启动一次）。"""
        if self._cleanup_runner is not None and not self._cleanup_runner.done():
            return

        async def _cleanup_loop():
            while True:
                await asyncio.sleep(self._cleanup_interval)
                try:
                    self.cleanup_old_tasks()
                except Exception:
                    logger.exception("[TaskManager] 周期清理失败")

        self._cleanup_runner = asyncio.create_task(_cleanup_loop())

    def cleanup_old_tasks(self):
        """清理过期任务（终态且超过保留期）"""
        now = time.monotonic()
        expired = [
            tid for tid, t in self._tasks.items()
            if now - t.created_at > self._max_task_age
        ]
        for tid in expired:
            task = self._tasks.get(tid)
            if task and task.status in (TaskStatus.PENDING, TaskStatus.RUNNING):
                continue  # 运行中的任务交给超时机制处理，不静默删除
            del self._tasks[tid]
        if expired:
            logger.info(f"[TaskManager] 清理了 {len(expired)} 个过期任务")
