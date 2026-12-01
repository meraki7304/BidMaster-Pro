"""统一安全审计日志记录助手（同事务落库 + 独立会话 detached 落库 + 递归敏感字段脱敏）。"""

from __future__ import annotations

import asyncio
import enum
import logging
import threading
import time
import uuid
from datetime import date, datetime
from typing import Any

from fastapi import Request
from sqlalchemy import text
from sqlalchemy.exc import OperationalError
from sqlalchemy.ext.asyncio import AsyncSession

from services.database import get_engine, is_db_ready
from services.models import AuditLog

logger = logging.getLogger(__name__)

_SENSITIVE_KEY_KEYWORDS = (
    "password",
    "passwd",
    "api_key",
    "apikey",
    "secret",
    "token",
    "authorization",
    "private_key",
)

# 计量/配额类键名含 token 字样，非敏感凭据，避免脱敏配额和用量审计明细
_SAFE_TOKEN_METRIC_FRAGMENTS = (
    "token_limit",
    "tokens_total",
    "token_count",
    "token_usage",
    "max_tokens",
    "max_token",
)

_MAX_REDACT_DEPTH = 12
_DEDUPE_MAX_ENTRIES = 5000

_dedupe_lock = threading.Lock()
_dedupe_timestamps: dict[str, float] = {}
_pending_retry_tasks: set[asyncio.Task[Any]] = set()


def _is_sensitive_key(key: str) -> bool:
    lower = str(key).strip().lower()
    if not lower:
        return False
    if lower == "tokens" or lower.endswith("_tokens"):
        return False
    if any(frag in lower for frag in _SAFE_TOKEN_METRIC_FRAGMENTS):
        return False
    return any(kw in lower for kw in _SENSITIVE_KEY_KEYWORDS)


def redact_sensitive_detail(data: Any, _depth: int = 0) -> Any:
    """递归脱敏包含 password/api_key/secret/token/authorization 等敏感键名的数据结构。"""
    if _depth >= _MAX_REDACT_DEPTH:
        return str(data)
    if data is None or isinstance(data, (bool, int, float, str)):
        return data
    if isinstance(data, enum.Enum):
        return data.value
    if isinstance(data, (datetime, date)):
        return data.isoformat()
    if isinstance(data, dict):
        sanitized: dict[str, Any] = {}
        for k, v in data.items():
            key_str = str(k)
            if _is_sensitive_key(key_str):
                sanitized[key_str] = "***"
            else:
                sanitized[key_str] = redact_sensitive_detail(v, _depth + 1)
        return sanitized
    if isinstance(data, (list, tuple, set)):
        return [redact_sensitive_detail(item, _depth + 1) for item in data]
    return str(data)


def extract_client_meta(request: Request | None) -> tuple[str, str]:
    """提取客户端 (client_ip, user_agent[:255])，IP 解析口径与 auth._extract_client_ip 一致。"""
    if request is None:
        return "", ""

    client_ip = ""
    x_real_ip = (request.headers.get("X-Real-IP") or "").strip()
    if x_real_ip:
        client_ip = x_real_ip[:64]
    else:
        xff = (request.headers.get("X-Forwarded-For") or "").strip()
        if xff:
            first_hop = xff.split(",", 1)[0].strip()
            if first_hop:
                client_ip = first_hop[:64]
        elif request.client and request.client.host:
            client_ip = str(request.client.host)[:64]

    user_agent = (request.headers.get("User-Agent") or "").strip()[:255]
    return client_ip, user_agent


def _build_audit_payload(
    *,
    actor: Any = None,
    actor_id: str | None = None,
    actor_name: str = "",
    actor_email: str = "",
    request: Request | None = None,
    category: str,
    action: str,
    target_type: str = "",
    target_id: str = "",
    target_name: str = "",
    result: str = "success",
    detail: dict[str, Any] | None = None,
) -> dict[str, Any]:
    resolved_actor_id: str | None = actor_id
    resolved_actor_name = actor_name
    resolved_actor_email = actor_email

    if actor is not None:
        if resolved_actor_id is None:
            raw_id = getattr(actor, "id", None)
            resolved_actor_id = str(raw_id) if raw_id else None
        if not resolved_actor_name:
            resolved_actor_name = str(getattr(actor, "name", "") or "")
        if not resolved_actor_email:
            resolved_actor_email = str(getattr(actor, "email", "") or "")

    if resolved_actor_id is not None:
        resolved_actor_id = str(resolved_actor_id)[:36] or None

    client_ip, user_agent = extract_client_meta(request)
    safe_detail = redact_sensitive_detail(detail) if detail is not None else {}
    if not isinstance(safe_detail, dict):
        safe_detail = {"value": safe_detail}

    return {
        "created_at": datetime.now(),
        "actor_id": resolved_actor_id,
        "actor_name": str(resolved_actor_name or "")[:100],
        "actor_email": str(resolved_actor_email or "")[:255],
        "category": str(category or "system")[:32],
        "action": str(action or "")[:64],
        "target_type": str(target_type or "")[:32],
        "target_id": str(target_id or "")[:64],
        "target_name": str(target_name or "")[:200],
        "result": str(result or "success")[:16],
        "client_ip": client_ip[:64],
        "user_agent": user_agent[:255],
        "detail": safe_detail,
    }


async def record_audit(
    db: AsyncSession,
    *,
    actor: Any = None,
    actor_id: str | None = None,
    actor_name: str = "",
    actor_email: str = "",
    request: Request | None = None,
    category: str,
    action: str,
    target_type: str = "",
    target_id: str = "",
    target_name: str = "",
    result: str = "success",
    detail: dict[str, Any] | None = None,
) -> AuditLog:
    """在调用方当前数据库事务内追加一条审计日志（不主动 commit，随业务事务原子提交）。"""
    payload = _build_audit_payload(
        actor=actor,
        actor_id=actor_id,
        actor_name=actor_name,
        actor_email=actor_email,
        request=request,
        category=category,
        action=action,
        target_type=target_type,
        target_id=target_id,
        target_name=target_name,
        result=result,
        detail=detail,
    )
    entry = AuditLog(**payload)
    db.add(entry)
    return entry


def _should_skip_dedupe(dedupe_key: str | None, ttl_seconds: int) -> bool:
    if not dedupe_key or ttl_seconds <= 0:
        return False
    now = time.monotonic()
    with _dedupe_lock:
        prev = _dedupe_timestamps.get(dedupe_key)
        if prev is not None and (now - prev) < ttl_seconds:
            return True
        if len(_dedupe_timestamps) >= _DEDUPE_MAX_ENTRIES:
            cutoff = now - max(ttl_seconds, 300)
            expired_keys = [k for k, ts in _dedupe_timestamps.items() if ts < cutoff]
            for k in expired_keys:
                _dedupe_timestamps.pop(k, None)
            if len(_dedupe_timestamps) >= _DEDUPE_MAX_ENTRIES:
                _dedupe_timestamps.clear()
        _dedupe_timestamps[dedupe_key] = now
    return False


def clear_audit_dedupe_cache() -> None:
    """清空进程内审计去重缓存（主要供单元测试使用）。"""
    with _dedupe_lock:
        _dedupe_timestamps.clear()


async def _insert_detached_payload(
    payload: dict[str, Any],
    *,
    fail_fast_sqlite: bool = True,
) -> bool:
    """写入单条独立审计记录；返回 False 表示命中 SQLite 写锁竞争需后台异步退避重试。

    在单条 pinned `engine.connect()` 上完成 `PRAGMA busy_timeout=0 -> INSERT -> commit -> PRAGMA busy_timeout=30000`，
    确保归还连接池前必定在同一物理连接上恢复默认超时，绝不残留 `busy_timeout=0`。
    """
    if not is_db_ready():
        return True

    row_values = dict(payload)
    row_values.setdefault("id", str(uuid.uuid4()))

    try:
        engine = get_engine()
        async with engine.connect() as conn:
            dialect_name = (getattr(conn.dialect, "name", "") or "").lower()
            is_sqlite = "sqlite" in dialect_name
            try:
                if is_sqlite and fail_fast_sqlite:
                    # SQLite 单写锁下，若同协程外层请求事务正持有写锁，设为 0ms 立即感知并转后台重试，避免 30s 自死锁
                    await conn.execute(text("PRAGMA busy_timeout = 0"))

                await conn.execute(AuditLog.__table__.insert().values(**row_values))
                await conn.commit()
                return True
            except OperationalError as exc:
                try:
                    await conn.rollback()
                except Exception:
                    pass
                err_msg = str(exc).lower()
                if is_sqlite and ("locked" in err_msg or "busy" in err_msg):
                    return False
                logger.warning(
                    "detached 审计日志写入失败（已忽略）: category=%s action=%s err=%s",
                    payload.get("category"),
                    payload.get("action"),
                    exc,
                )
                return True
            except Exception as exc:
                try:
                    await conn.rollback()
                except Exception:
                    pass
                logger.warning(
                    "detached 审计日志写入失败（已忽略）: category=%s action=%s err=%s",
                    payload.get("category"),
                    payload.get("action"),
                    exc,
                )
                return True
            finally:
                if is_sqlite and fail_fast_sqlite:
                    try:
                        await conn.execute(text("PRAGMA busy_timeout = 30000"))
                        await conn.rollback()
                    except Exception:
                        pass
    except Exception as exc:
        logger.warning(
            "detached 审计日志获取连接失败（已忽略）: category=%s action=%s err=%s",
            payload.get("category"),
            payload.get("action"),
            exc,
        )
        return True


def _schedule_detached_retry(payload: dict[str, Any]) -> None:
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return

    async def _retry_runner() -> None:
        for delay in (0.03, 0.12, 0.4, 1.2):
            await asyncio.sleep(delay)
            if not is_db_ready():
                return
            try:
                done = await _insert_detached_payload(payload, fail_fast_sqlite=True)
                if done:
                    return
            except Exception:
                return
        logger.warning(
            "detached 审计日志在 SQLite 锁竞争重试后仍未落库（已忽略）: category=%s action=%s",
            payload.get("category"),
            payload.get("action"),
        )

    task = asyncio.create_task(_retry_runner(), name="detached-audit-retry")
    _pending_retry_tasks.add(task)
    task.add_done_callback(_pending_retry_tasks.discard)


async def record_audit_detached(
    *,
    actor: Any = None,
    actor_id: str | None = None,
    actor_name: str = "",
    actor_email: str = "",
    request: Request | None = None,
    category: str,
    action: str,
    target_type: str = "",
    target_id: str = "",
    target_name: str = "",
    result: str = "failure",
    detail: dict[str, Any] | None = None,
    dedupe_key: str | None = None,
    dedupe_ttl_seconds: int = 60,
) -> None:
    """使用独立短事务写入审计日志（适用于登录失败、权限拒绝、配额超限等业务会回滚/抛错的场景）。

    - 在 SQLite 单写锁模式下，若当前协程外层事务正持有写锁，自动 fail-fast 并在外层释放锁后后台重试，
      既避免 30s 自死锁，又保证审计事件不丢失；
    - DB 未就绪或写入异常时仅记 warning 并吞掉，绝不干扰主请求。
    """
    if _should_skip_dedupe(dedupe_key, dedupe_ttl_seconds):
        return
    if not is_db_ready():
        return

    try:
        payload = _build_audit_payload(
            actor=actor,
            actor_id=actor_id,
            actor_name=actor_name,
            actor_email=actor_email,
            request=request,
            category=category,
            action=action,
            target_type=target_type,
            target_id=target_id,
            target_name=target_name,
            result=result,
            detail=detail,
        )
        done = await _insert_detached_payload(payload, fail_fast_sqlite=True)
        if not done:
            _schedule_detached_retry(payload)
    except Exception as exc:
        logger.warning(
            "detached 审计日志写入失败（已忽略）: category=%s action=%s err=%s",
            category,
            action,
            exc,
        )
