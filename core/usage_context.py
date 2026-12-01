"""全链路用量归因上下文与运行时事件钩子注册表。

设计原则：位于 core 层，零 services 依赖。
- 业务与运行时（中间件、TaskManager、Agent、调度器、MCP）通过 bind_usage_context / usage_scope 写入上下文；
- 用量汇聚点（usage_tracker）通过 emit_usage_event 发出标准化事件；
- services 层在应用 lifespan 启动时注册真实持久化 sink；未注册时自动降级为 no-op（便于单测零副作用）。
"""

from __future__ import annotations

import logging
import threading
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, fields as dataclass_fields, replace
from typing import Any, Callable, Iterator

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class UsageContext:
    user_id: str = ""
    user_name: str = ""
    project_id: str = ""
    project_name: str = ""
    scene: str = ""
    action: str = ""
    source: str = "api"
    task_id: str = ""
    http_method: str = ""


_USAGE_CONTEXT_FIELD_NAMES = frozenset(f.name for f in dataclass_fields(UsageContext))

USAGE_CTX: ContextVar[UsageContext | None] = ContextVar("BMP_USAGE_CTX", default=None)


def current_usage_context() -> UsageContext | None:
    """获取当前协程/线程绑定的用量归因上下文。"""
    return USAGE_CTX.get()


def _merge_usage_context(base: UsageContext | None, updates: dict[str, Any]) -> UsageContext:
    ctx = base if base is not None else UsageContext()
    filtered: dict[str, str] = {}
    for key, value in updates.items():
        if key not in _USAGE_CONTEXT_FIELD_NAMES or value is None:
            continue
        filtered[key] = str(value)
    if not filtered:
        return ctx
    return replace(ctx, **filtered)


def bind_usage_context(**fields: Any) -> UsageContext:
    """将字段合并写入当前上下文（不自动 reset，适用于本请求/本后台任务剩余生命周期）。"""
    merged = _merge_usage_context(USAGE_CTX.get(), fields)
    USAGE_CTX.set(merged)
    return merged


@contextmanager
def usage_scope(**fields: Any) -> Iterator[UsageContext]:
    """在局部作用域内覆盖归因上下文字段，退出时精确恢复原上下文。"""
    merged = _merge_usage_context(USAGE_CTX.get(), fields)
    token = USAGE_CTX.set(merged)
    try:
        yield merged
    finally:
        USAGE_CTX.reset(token)


_PATH_SCENE_PREFIXES: tuple[tuple[str, str], ...] = (
    ("/api/interpret", "interpret"),
    ("/api/generate", "generate"),
    ("/api/check", "check"),
    ("/api/format", "format"),
    ("/api/assistant", "assistant"),
    ("/api/knowledge", "knowledge"),
    ("/api/company", "company"),
    ("/api/ai-image", "ai_image"),
    ("/api/agent", "agent"),
    ("/api/news", "news"),
    ("/api/llm", "settings_test"),
)


def scene_from_path(path: str) -> str:
    """根据 HTTP 请求路径推导业务归因场景。"""
    clean = (path or "").split("?", 1)[0].strip().lower()
    for prefix, scene in _PATH_SCENE_PREFIXES:
        if clean == prefix or clean.startswith(prefix + "/"):
            return scene
    return "other"


_sink_lock = threading.Lock()
_usage_sinks: list[Callable[[dict[str, Any]], None]] = []


def register_usage_sink(fn: Callable[[dict[str, Any]], None] | None) -> None:
    """注册同步用量事件消费者；传入 None 时清空全部已注册 sink。"""
    with _sink_lock:
        if fn is None:
            _usage_sinks.clear()
            return
        if fn not in _usage_sinks:
            _usage_sinks.append(fn)


def unregister_usage_sink(fn: Callable[[dict[str, Any]], None]) -> None:
    """注销指定的用量事件消费者。"""
    with _sink_lock:
        try:
            _usage_sinks.remove(fn)
        except ValueError:
            pass


def emit_usage_event(event: dict[str, Any]) -> None:
    """向已注册 sink 广播标准化用量事件（吞掉所有异常，绝不影响业务调用）。"""
    with _sink_lock:
        if not _usage_sinks:
            return
        sinks = tuple(_usage_sinks)

    for sink in sinks:
        try:
            sink(event)
        except Exception as exc:
            logger.warning("usage sink 执行失败（已忽略）: %s", exc)
