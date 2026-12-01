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
    owner_id: str | None = None
    project_id: str | None = None
    seq: int = 0
    wall_created_at: float = field(default_factory=time.time)
    meta: dict[str, Any] = field(default_factory=dict)
    cancel_event: asyncio.Event = field(default_factory=asyncio.Event, repr=False)
    cancel_allowed: bool = field(default=True, repr=False)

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
            "cancel_allowed": self.cancel_allowed and self.status in (TaskStatus.PENDING, TaskStatus.RUNNING),
            "result": self.result,
            "error": self.error,
            "elapsed_seconds": round(elapsed, 1),
            "project_id": self.project_id,
            "meta": dict(self.meta) if self.meta else {},
            "created_at": round(self.wall_created_at, 3),
        }

    def to_summary_dict(self) -> dict:
        elapsed = 0.0
        if self.started_at:
            end = self.completed_at or time.monotonic()
            elapsed = end - self.started_at

        is_completed = self.status == TaskStatus.COMPLETED
        res = self.result if isinstance(self.result, dict) else None
        data_dict = (
            res.get("data")
            if (res is not None and isinstance(res.get("data"), dict))
            else None
        )
        if is_completed and res is not None and "success" in res:
            success = bool(res.get("success"))
        else:
            success = is_completed

        error_msg = self.error or None
        if not error_msg and not success and res is not None:
            top_err = str(res.get("error") or "").strip()
            nested_err = (
                str(data_dict.get("error") or "").strip()
                if data_dict is not None
                else ""
            )
            error_msg = top_err or nested_err or None

        warnings: list[str] = []
        for src in (res, data_dict):
            if src is None:
                continue
            raw_warnings = src.get("warnings")
            if isinstance(raw_warnings, list):
                for item in raw_warnings:
                    if item:
                        text = str(item)
                        if text not in warnings:
                            warnings.append(text)

        gate_blocked = bool(
            (res.get("gate_blocked") if res is not None else False)
            or (data_dict.get("gate_blocked") if data_dict is not None else False)
        )
        resume_stage = None
        for src in (res, data_dict):
            if src is None:
                continue
            cand = src.get("resume_stage") or src.get("blocked_stage")
            if cand:
                resume_stage = cand
                break

        stage_results = (
            data_dict.get("stage_results")
            if (data_dict is not None and isinstance(data_dict.get("stage_results"), dict))
            else None
        )
        if stage_results is not None:
            for stage_id, st in stage_results.items():
                if isinstance(st, dict) and st.get("gate_blocked") is True:
                    gate_blocked = True
                    if not resume_stage:
                        resume_stage = stage_id or st.get("stage")
                    break

        errors: list[Any] = []
        for src in (res, data_dict):
            if src is None:
                continue
            raw_errors = src.get("errors")
            if isinstance(raw_errors, list):
                for item in raw_errors:
                    if item not in errors:
                        errors.append(item)

        if not success and not error_msg and not gate_blocked and errors:
            for item in errors:
                if isinstance(item, dict):
                    candidate = (
                        item.get("error")
                        or item.get("message")
                        or item.get("detail")
                    )
                    text = str(candidate).strip() if candidate is not None else ""
                    if not text:
                        text = str(item).strip()
                elif item is not None:
                    text = str(item).strip()
                else:
                    text = ""
                if text:
                    error_msg = text
                    break

        report_id = (
            (res.get("report_id") if res is not None else None)
            or (data_dict.get("report_id") if data_dict is not None else None)
        )

        return {
            "task_id": self.task_id,
            "task_type": self.task_type,
            "status": self.status.value,
            "progress": self.progress,
            "progress_message": self.progress_message,
            "elapsed_seconds": round(elapsed, 1),
            "project_id": self.project_id,
            "meta": dict(self.meta) if self.meta else {},
            "created_at": round(self.wall_created_at, 3),
            "success": success,
            "error": error_msg,
            "warnings": warnings,
            "gate_blocked": gate_blocked,
            "resume_stage": resume_stage,
            "errors": errors,
            "report_id": report_id,
        }


class TaskManager:
    """全局异步任务管理器（单例）"""

    _instance: TaskManager | None = None

    def __init__(self):
        self._tasks: dict[str, AsyncTask] = {}
        self._seq_counter: int = 0
        self._cleanup_interval = 300  # 5分钟清理一次
        self._max_task_age = 3600     # 1小时后清理
        self._default_timeout = 1800  # 单任务默认 30 分钟上限，防孤儿任务
        # 后台协程的强引用：asyncio 只持弱引用，不保存会被 GC 中途取消
        self._background_tasks: set[asyncio.Task] = set()
        self._bg_tasks: dict[str, asyncio.Task] = {}
        self._cleanup_runner: asyncio.Task | None = None

    @classmethod
    def instance(cls) -> TaskManager:
        if cls._instance is None:
            cls._instance = cls()
        return cls._instance

    def create_task(
        self,
        task_type: str,
        *,
        owner_id: str | None = None,
        project_id: str | None = None,
        meta: dict[str, Any] | None = None,
    ) -> AsyncTask:
        self._seq_counter += 1
        task = AsyncTask(
            task_id=str(uuid.uuid4()),
            task_type=task_type,
            owner_id=str(owner_id) if owner_id is not None else None,
            project_id=str(project_id) if project_id is not None else None,
            seq=self._seq_counter,
            meta=dict(meta) if meta else {},
        )
        self._tasks[task.task_id] = task
        self._ensure_cleanup_runner()
        logger.info(f"[TaskManager] 创建任务 task_id={task.task_id}, type={task_type}")
        return task

    def get_task(self, task_id: str) -> AsyncTask | None:
        return self._tasks.get(task_id)

    def list_tasks(
        self,
        *,
        project_id: str | None = None,
        owner_id: str | None = None,
        include_shared: bool = False,
        task_types: set[str] | None = None,
        active_only: bool = False,
        include_cancelling: bool = False,
        terminal_only: bool = False,
        projectless_only: bool = False,
        max_age_seconds: float | None = None,
    ) -> list[AsyncTask]:
        now = time.monotonic()
        pid = str(project_id) if project_id else None
        oid = str(owner_id) if owner_id else None
        active_statuses = (TaskStatus.PENDING, TaskStatus.RUNNING)
        terminal_statuses = (TaskStatus.COMPLETED, TaskStatus.FAILED, TaskStatus.CANCELLED)

        matched: list[AsyncTask] = []
        for task in self._tasks.values():
            if pid is not None and task.project_id != pid:
                continue
            if projectless_only and task.project_id:
                continue
            if oid is not None and task.owner_id != oid:
                if not (include_shared and task.owner_id is None and task.project_id is None):
                    continue
            if task_types and task.task_type not in task_types:
                continue
            if active_only and task.status not in active_statuses:
                bg = self._bg_tasks.get(task.task_id)
                if not (include_cancelling and task.status == TaskStatus.CANCELLED and bg and not bg.done()):
                    continue
            if terminal_only and task.status not in terminal_statuses:
                continue
            if max_age_seconds is not None:
                ref_ts = task.completed_at or task.created_at
                if (now - ref_ts) > max_age_seconds:
                    continue
            matched.append(task)

        matched.sort(key=lambda t: t.seq, reverse=True)
        return matched

    def get_active_task(
        self,
        *,
        project_id: str | None = None,
        owner_id: str | None = None,
        task_types: set[str] | None = None,
        projectless_only: bool = False,
    ) -> AsyncTask | None:
        tasks = self.list_tasks(
            project_id=project_id,
            owner_id=owner_id,
            task_types=task_types,
            active_only=True,
            projectless_only=projectless_only,
        )
        return tasks[0] if tasks else None

    def get_latest_task(
        self,
        *,
        project_id: str | None = None,
        owner_id: str | None = None,
        task_types: set[str] | None = None,
        terminal_only: bool = False,
        projectless_only: bool = False,
        max_age_seconds: float = 1800,
    ) -> AsyncTask | None:
        tasks = self.list_tasks(
            project_id=project_id,
            owner_id=owner_id,
            task_types=task_types,
            terminal_only=terminal_only,
            projectless_only=projectless_only,
            max_age_seconds=max_age_seconds,
        )
        return tasks[0] if tasks else None

    def cancel_task(self, task_id: str) -> bool:
        """请求取消任务：置位 cancel_event 并真正取消后台 asyncio.Task，避免后台继续写库。"""
        task = self._tasks.get(task_id)
        if not task or not task.cancel_allowed or task.status not in (TaskStatus.PENDING, TaskStatus.RUNNING):
            return False
        task.cancel_event.set()
        task.status = TaskStatus.CANCELLED
        task.completed_at = time.monotonic()
        task.progress_message = "任务已取消"
        bg = self._bg_tasks.get(task_id)
        if bg is not None and not bg.done():
            bg.cancel()
        logger.info(f"[TaskManager] 任务取消 task_id={task_id}")
        return True

    def cancel_project_tasks(self, project_id: str) -> int:
        """取消指定项目下所有仍处于 PENDING/RUNNING 状态的异步任务，返回取消数量。"""
        pid = str(project_id or "").strip()
        if not pid:
            return 0
        cancelled = 0
        for tid, task in list(self._tasks.items()):
            if (
                task.project_id == pid
                and task.status in (TaskStatus.PENDING, TaskStatus.RUNNING)
            ):
                if self.cancel_task(tid):
                    cancelled += 1
        return cancelled

    async def submit(
        self,
        task_type: str,
        coro_fn: Callable[..., Coroutine],
        *args,
        pass_task: bool = False,
        timeout: float | None = None,
        owner_id: str | None = None,
        project_id: str | None = None,
        meta: dict[str, Any] | None = None,
        **kwargs,
    ) -> AsyncTask:
        """提交异步任务并立即返回 task_id。

        Args:
            task_type: 任务类型（如 outline_gen, content_gen）
            coro_fn: 异步函数
            pass_task: 为 True 时以 coro_fn(task, *args, **kwargs) 调用，
                允许执行函数回写 task.progress / progress_message
            timeout: 任务超时秒数（默认 30 分钟），超时置为 FAILED
            owner_id: 任务发起用户 ID（用于任务查询/取消鉴权隔离）
            project_id: 任务关联项目 ID（用于项目级归属校验）
            meta: 任务附加元信息（只记录在 AsyncTask.meta，不透传给 coro_fn）
            *args, **kwargs: 传给 coro_fn 的参数
        """
        task = self.create_task(
            task_type,
            owner_id=owner_id,
            project_id=project_id,
            meta=meta,
        )
        effective_timeout = timeout or self._default_timeout

        async def _run():
            from core.usage_context import bind_usage_context, current_usage_context

            cur_ctx = current_usage_context()
            bind_fields: dict[str, Any] = {
                "task_id": task.task_id,
                "action": task.task_type,
                "source": "task",
                "http_method": "",
            }
            if (cur_ctx is None or not cur_ctx.user_id) and task.owner_id:
                bind_fields["user_id"] = task.owner_id
            if (cur_ctx is None or not cur_ctx.project_id) and task.project_id:
                bind_fields["project_id"] = task.project_id
            bind_usage_context(**bind_fields)

            if task.cancel_event.is_set() or task.status == TaskStatus.CANCELLED:
                return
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
        self._bg_tasks[task.task_id] = bg

        def _on_done(done_task: asyncio.Task, tid: str = task.task_id) -> None:
            self._background_tasks.discard(done_task)
            if self._bg_tasks.get(tid) is done_task:
                self._bg_tasks.pop(tid, None)

        bg.add_done_callback(_on_done)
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
            if now - (t.completed_at or t.created_at) > self._max_task_age
        ]
        for tid in expired:
            task = self._tasks.get(tid)
            bg = self._bg_tasks.get(tid)
            if (task and task.status in (TaskStatus.PENDING, TaskStatus.RUNNING)) or (bg and not bg.done()):
                continue  # 不清理仍在执行或取消收尾的任务
            self._bg_tasks.pop(tid, None)
            del self._tasks[tid]
        if expired:
            logger.info(f"[TaskManager] 清理了 {len(expired)} 个过期任务")


async def ensure_task_access(
    task: AsyncTask,
    db: Any,
    current_user: Any,
    *,
    access: str | None = None,
) -> None:
    """统一校验当前用户是否有权查询或取消指定异步任务（纯 RBAC 权限码判定）。

    规则：
    - 单机免登录模式（is_auth_required()==False）直接放行；
    - 取消/写操作（access='write' 或非 GET/HEAD 请求、无请求上下文）需本人或 `admin.projects.manage`；
    - 查询/读操作（access='read' 或 GET/HEAD 请求）需本人或 `admin.projects.read`；
    - 若 task.project_id 存在，按读写级别复用 `load_project_with_access`；
    - 若 task.owner_id 存在且与 current_user.id 不一致，抛 HTTP 403。
    """
    from fastapi import HTTPException

    from core.settings import get_settings
    from core.usage_context import current_usage_context

    if not get_settings().is_auth_required():
        return

    if access in ("read", "write"):
        effective_access = access
    else:
        ctx = current_usage_context()
        method = (ctx.http_method if ctx else "").upper()
        effective_access = "read" if method in ("GET", "HEAD") else "write"

    if db is not None:
        from services.middleware.rbac_middleware import has_permission

        if effective_access == "write":
            if await has_permission(db, current_user, "admin.projects.manage"):
                return
        else:
            if await has_permission(db, current_user, "admin.projects.read"):
                return

    current_uid = str(getattr(current_user, "id", "") or "")

    if task.project_id and db is not None:
        from services.middleware.rbac_middleware import load_project_with_access

        try:
            await load_project_with_access(
                db,
                str(task.project_id),
                current_user,
                access=effective_access,
            )
        except HTTPException as exc:
            if exc.status_code == 404:
                if task.owner_id and str(task.owner_id) != current_uid:
                    raise HTTPException(status_code=403, detail="无权访问他人的异步任务")
            else:
                raise

    if task.owner_id and str(task.owner_id) != current_uid:
        raise HTTPException(status_code=403, detail="无权访问他人的异步任务")
