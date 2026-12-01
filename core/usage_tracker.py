"""统一模型调用与用量统计中心（LLM / Embedding / AI 生图分类型持久化统计）。

按模型能力严格区分计量口径与物理单位，避免不同模型混淆：
- llm（大语言模型）：调用次数（次，含流式次数）、输入/输出/总计 Tokens、平均耗时（ms/次）；
- embedding（向量模型）：请求批次（次）、向量化文本段数（段）、消耗 Tokens、向量维度（维）、平均耗时（ms/次）；
- image（AI 生图模型）：调用次数（次）、生成图片数（张）、尺寸分布（如 1792x1024）、平均耗时（ms/张）。

统计数据以 JSON 文件持久化在当前 SQLite 数据目录旁（``model_usage_stats.json``），
当单测切换 ``BMP_SQLITE_PATH`` 并调用 ``reset_settings()`` 时自动切换并隔离存储路径。
"""
from __future__ import annotations

import json
import logging
import os
import sys
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from core.settings import get_settings
from core.usage_context import UsageContext, current_usage_context, emit_usage_event

logger = logging.getLogger(__name__)

_MAX_RECENT_CALLS = 50
_DEFAULT_RECENT_LIMIT = 30

_KNOWN_PROVIDER_NAMES: dict[str, str] = {
    "siliconflow": "硅基流动",
    "deepseek": "DeepSeek",
    "dashscope": "阿里百炼",
    "volcengine": "火山方舟",
    "openai": "OpenAI",
    "anthropic": "Anthropic",
    "openrouter": "OpenRouter",
    "zhipu": "智谱 AI",
    "moonshot": "Moonshot",
    "minimax": "MiniMax",
    "custom": "自定义供应商",
}

_KNOWN_HOST_HINTS: tuple[tuple[str, str, str], ...] = (
    ("deepseek.com", "deepseek", "DeepSeek"),
    ("siliconflow", "siliconflow", "硅基流动"),
    ("dashscope", "dashscope", "阿里百炼"),
    ("aliyuncs.com", "dashscope", "阿里百炼"),
    ("volces.com", "volcengine", "火山方舟"),
    ("volcengine", "volcengine", "火山方舟"),
    ("openai.com", "openai", "OpenAI"),
    ("anthropic.com", "anthropic", "Anthropic"),
    ("openrouter.ai", "openrouter", "OpenRouter"),
    ("bigmodel.cn", "zhipu", "智谱 AI"),
    ("moonshot.cn", "moonshot", "Moonshot"),
    ("minimax", "minimax", "MiniMax"),
)


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _safe_int(value: Any, default: int = 0) -> int:
    try:
        num = int(value)
        return num if num >= 0 else default
    except (TypeError, ValueError):
        return default


def estimate_tokens_from_text(text: Any) -> int:
    """估算纯文本的 Token 数量（区分 CJK 非 ASCII 字符与英文 ASCII 字符）。"""
    if text is None:
        return 0
    s = str(text)
    if not s.strip():
        return 0
    non_ascii = sum(1 for ch in s if ord(ch) > 127)
    ascii_chars = len(s) - non_ascii
    est = non_ascii * 0.7 + ascii_chars * 0.25
    return max(1, int(round(est)))


def estimate_messages_tokens(messages: Any) -> int:
    """估算对话消息列表的输入 Token 数量（供流式或未返回 usage 的接口兜底）。"""
    if not messages:
        return 0
    total = 0
    if isinstance(messages, str):
        return estimate_tokens_from_text(messages)
    if not isinstance(messages, (list, tuple)):
        return estimate_tokens_from_text(messages)
    for msg in messages:
        total += 4
        if isinstance(msg, dict):
            content = msg.get("content")
            if isinstance(content, str):
                total += estimate_tokens_from_text(content)
            elif isinstance(content, list):
                for part in content:
                    if isinstance(part, dict):
                        text_val = part.get("text") or part.get("input_text") or ""
                        total += estimate_tokens_from_text(text_val)
                    elif isinstance(part, str):
                        total += estimate_tokens_from_text(part)
            elif content is not None:
                total += estimate_tokens_from_text(content)
        else:
            total += estimate_tokens_from_text(msg)
    return total


def _extract_host(api_base: str) -> str:
    raw = (api_base or "").strip()
    if not raw:
        return ""
    parsed = urlparse(raw if "://" in raw else f"https://{raw}")
    return (parsed.hostname or "").lower()


def infer_provider_info(
    provider_id: str = "",
    provider_name: str = "",
    api_base: str = "",
) -> tuple[str, str]:
    """解析规范的 (provider_id, provider_name)，优先显式参数，次查 Model Hub 快照与域名规则。"""
    pid = (provider_id or "").strip()
    pname = (provider_name or "").strip()
    if pid.lower() == "default":
        pid = ""

    if pid and pname:
        return pid, pname

    # 延迟导入 services.model_hub，避免 core -> services 硬循环依赖
    try:
        from services.model_hub import get_provider_snapshot, list_provider_snapshots

        if pid:
            snap = get_provider_snapshot(pid)
            if snap is not None and snap.provider_name:
                return snap.provider_id or pid, snap.provider_name
        host = _extract_host(api_base)
        if host:
            for snap in list_provider_snapshots():
                if _extract_host(snap.api_base) == host:
                    return snap.provider_id or pid or "custom", pname or snap.provider_name or snap.provider_id
    except Exception:
        pass

    if pid:
        return pid, pname or _KNOWN_PROVIDER_NAMES.get(pid.lower(), pid)

    host = _extract_host(api_base)
    if host:
        for needle, hint_id, hint_name in _KNOWN_HOST_HINTS:
            if needle in host:
                return hint_id, pname or hint_name
        return host, pname or host

    return "custom", pname or "自定义供应商"


def _resolve_storage_path() -> Path | None:
    """按当前运行配置动态解析统计文件存储路径；内存数据库或未隔离的单测模式返回 None（仅内存）。"""
    if "pytest" in sys.modules or os.getenv("PYTEST_CURRENT_TEST"):
        if not any(os.getenv(k) for k in ("BMP_SQLITE_PATH", "BMP_DATA_DIR", "BMP_DATABASE_URL")):
            return None

    try:
        settings = get_settings()
    except Exception:
        return None

    if settings.effective_db_type() == "sqlite":
        raw_url = (settings.database_url or "").strip()
        if raw_url.lower().startswith("sqlite"):
            url_no_query, _, query = raw_url.partition("?")
            if ":///" in url_no_query:
                db_path_str = url_no_query.split(":///", 1)[1]
                if (
                    not db_path_str
                    or db_path_str == ":memory:"
                    or "mode=memory" in query.lower()
                ):
                    return None
                return Path(db_path_str).expanduser().resolve().parent / "model_usage_stats.json"
        raw_sqlite = (settings.sqlite_path or "").strip()
        if raw_sqlite == ":memory:":
            return None
        db_file = settings._resolve_dir(raw_sqlite, "./data/bidmaster.db")
        return db_file.parent / "model_usage_stats.json"

    raw_data_dir = (settings.data_dir or "").strip()
    if raw_data_dir:
        return Path(raw_data_dir).expanduser().resolve() / "model_usage_stats.json"
    return settings._resolve_dir("./data", "./data") / "model_usage_stats.json"


def _empty_state(now_iso: str | None = None) -> dict[str, Any]:
    ts = now_iso or _utc_now_iso()
    return {
        "version": 1,
        "since_at": ts,
        "updated_at": ts,
        "by_capability": {
            "llm": {
                "requests": 0,
                "stream_requests": 0,
                "prompt_tokens": 0,
                "completion_tokens": 0,
                "total_tokens": 0,
                "estimated_requests": 0,
                "total_latency_ms": 0,
            },
            "embedding": {
                "requests": 0,
                "input_texts": 0,
                "prompt_tokens": 0,
                "total_tokens": 0,
                "estimated_requests": 0,
                "total_latency_ms": 0,
            },
            "image": {
                "requests": 0,
                "images_generated": 0,
                "total_tokens": 0,
                "sizes": {},
                "total_latency_ms": 0,
            },
        },
        "models": {},
        "recent_calls": [],
    }


def _normalize_loaded_state(raw: Any) -> dict[str, Any]:
    state = _empty_state()
    if not isinstance(raw, dict):
        return state

    if isinstance(raw.get("since_at"), str) and raw["since_at"]:
        state["since_at"] = raw["since_at"]
    if isinstance(raw.get("updated_at"), str) and raw["updated_at"]:
        state["updated_at"] = raw["updated_at"]

    raw_caps = raw.get("by_capability")
    if isinstance(raw_caps, dict):
        raw_llm = raw_caps.get("llm")
        if isinstance(raw_llm, dict):
            dst = state["by_capability"]["llm"]
            for field in (
                "requests",
                "stream_requests",
                "prompt_tokens",
                "completion_tokens",
                "total_tokens",
                "estimated_requests",
                "total_latency_ms",
            ):
                dst[field] = _safe_int(raw_llm.get(field))

        raw_emb = raw_caps.get("embedding")
        if isinstance(raw_emb, dict):
            dst = state["by_capability"]["embedding"]
            for field in (
                "requests",
                "input_texts",
                "prompt_tokens",
                "total_tokens",
                "estimated_requests",
                "total_latency_ms",
            ):
                dst[field] = _safe_int(raw_emb.get(field))

        raw_img = raw_caps.get("image")
        if isinstance(raw_img, dict):
            dst = state["by_capability"]["image"]
            for field in ("requests", "images_generated", "total_tokens", "total_latency_ms"):
                dst[field] = _safe_int(raw_img.get(field))
            raw_sizes = raw_img.get("sizes")
            if isinstance(raw_sizes, dict):
                dst["sizes"] = {
                    str(k): _safe_int(v)
                    for k, v in raw_sizes.items()
                    if str(k).strip() and _safe_int(v) > 0
                }

    raw_models = raw.get("models")
    if isinstance(raw_models, dict):
        clean_models: dict[str, dict[str, Any]] = {}
        for key, item in raw_models.items():
            if not isinstance(item, dict):
                continue
            cap = str(item.get("capability") or "").strip().lower()
            if cap not in ("llm", "embedding", "image"):
                continue
            model_name = str(item.get("model") or "").strip() or "unknown"
            pid = str(item.get("provider_id") or "custom").strip() or "custom"
            pname = str(item.get("provider_name") or _KNOWN_PROVIDER_NAMES.get(pid.lower(), pid)).strip()
            sizes_raw = item.get("sizes")
            sizes_clean = (
                {
                    str(k): _safe_int(v)
                    for k, v in sizes_raw.items()
                    if str(k).strip() and _safe_int(v) > 0
                }
                if isinstance(sizes_raw, dict)
                else {}
            )
            clean_key = str(key or f"{cap}::{pid}::{model_name}")
            clean_models[clean_key] = {
                "key": clean_key,
                "capability": cap,
                "provider_id": pid,
                "provider_name": pname,
                "model": model_name,
                "protocol": str(item.get("protocol") or ""),
                "requests": _safe_int(item.get("requests")),
                "stream_requests": _safe_int(item.get("stream_requests")),
                "prompt_tokens": _safe_int(item.get("prompt_tokens")),
                "completion_tokens": _safe_int(item.get("completion_tokens")),
                "total_tokens": _safe_int(item.get("total_tokens")),
                "input_texts": _safe_int(item.get("input_texts")),
                "dimension": _safe_int(item.get("dimension")),
                "images_generated": _safe_int(item.get("images_generated")),
                "sizes": sizes_clean,
                "estimated_requests": _safe_int(item.get("estimated_requests")),
                "total_latency_ms": _safe_int(item.get("total_latency_ms")),
                "last_used_at": str(item.get("last_used_at") or ""),
            }
        state["models"] = clean_models

    raw_recent = raw.get("recent_calls")
    if isinstance(raw_recent, list):
        state["recent_calls"] = [
            dict(entry)
            for entry in raw_recent[:_MAX_RECENT_CALLS]
            if isinstance(entry, dict)
        ]

    return state


def _extract_usage_context_fields(usage_ctx: UsageContext | None = None) -> dict[str, str]:
    ctx = usage_ctx if usage_ctx is not None else current_usage_context()
    if ctx is None:
        return {
            "user_id": "",
            "user_name": "",
            "project_id": "",
            "project_name": "",
            "scene": "other",
            "action": "",
            "source": "system",
            "task_id": "",
        }
    return {
        "user_id": ctx.user_id or "",
        "user_name": ctx.user_name or "",
        "project_id": ctx.project_id or "",
        "project_name": ctx.project_name or "",
        "scene": ctx.scene or "other",
        "action": ctx.action or "",
        "source": ctx.source or "api",
        "task_id": ctx.task_id or "",
    }


class _ModelUsageTracker:
    """线程安全的模型调用统计器，自动按当前配置路径同步本地 JSON 文件。"""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._loaded: bool = False
        self._loaded_path: Path | None = None
        self._state: dict[str, Any] = _empty_state()

    def _ensure_loaded_locked(self) -> Path | None:
        target_path = _resolve_storage_path()
        if self._loaded and target_path == self._loaded_path:
            return target_path

        self._loaded = True
        self._loaded_path = target_path
        if target_path is not None and target_path.exists():
            try:
                content = target_path.read_text(encoding="utf-8")
                self._state = _normalize_loaded_state(json.loads(content))
                return target_path
            except Exception as exc:
                logger.warning("读取模型用量统计文件失败，将重新初始化: %s", exc)
        self._state = _empty_state()
        return target_path

    def _save_locked(self, target_path: Path | None) -> None:
        if target_path is None:
            return
        try:
            target_path.parent.mkdir(parents=True, exist_ok=True)
            tmp_path = target_path.with_suffix(".json.tmp")
            tmp_path.write_text(
                json.dumps(self._state, ensure_ascii=False, indent=2),
                encoding="utf-8",
            )
            tmp_path.replace(target_path)
        except Exception as exc:
            logger.warning("持久化模型用量统计失败（不影响业务调用）: %s", exc)

    def _get_or_create_model_bucket_locked(
        self,
        *,
        capability: str,
        provider_id: str,
        provider_name: str,
        model: str,
        protocol: str,
    ) -> dict[str, Any]:
        clean_model = (model or "").strip() or "unknown"
        key = f"{capability}::{provider_id}::{clean_model}"
        models = self._state["models"]
        bucket = models.get(key)
        if bucket is None:
            bucket = {
                "key": key,
                "capability": capability,
                "provider_id": provider_id,
                "provider_name": provider_name,
                "model": clean_model,
                "protocol": protocol,
                "requests": 0,
                "stream_requests": 0,
                "prompt_tokens": 0,
                "completion_tokens": 0,
                "total_tokens": 0,
                "input_texts": 0,
                "dimension": 0,
                "images_generated": 0,
                "sizes": {},
                "estimated_requests": 0,
                "total_latency_ms": 0,
                "last_used_at": "",
            }
            models[key] = bucket
        else:
            if provider_name and (not bucket.get("provider_name") or bucket["provider_name"] == provider_id):
                bucket["provider_name"] = provider_name
            if protocol and not bucket.get("protocol"):
                bucket["protocol"] = protocol
        return bucket

    def _push_recent_locked(self, entry: dict[str, Any]) -> None:
        recent = self._state["recent_calls"]
        recent.insert(0, entry)
        if len(recent) > _MAX_RECENT_CALLS:
            del recent[_MAX_RECENT_CALLS:]

    def record_llm(
        self,
        *,
        model: str,
        prompt_tokens: int,
        completion_tokens: int,
        total_tokens: int | None = None,
        provider_id: str = "",
        provider_name: str = "",
        api_base: str = "",
        protocol: str = "",
        latency_ms: int = 0,
        is_stream: bool = False,
        estimated: bool = False,
        usage_ctx: UsageContext | None = None,
    ) -> None:
        p_tok = _safe_int(prompt_tokens)
        c_tok = _safe_int(completion_tokens)
        t_tok = _safe_int(total_tokens) if total_tokens is not None else (p_tok + c_tok)
        if t_tok == 0 and (p_tok > 0 or c_tok > 0):
            t_tok = p_tok + c_tok
        lat = _safe_int(latency_ms)
        pid, pname = infer_provider_info(provider_id, provider_name, api_base)
        clean_model = (model or "").strip() or "unknown"
        clean_protocol = (protocol or "openai").strip()
        now_iso = _utc_now_iso()
        now_local = datetime.now()
        ctx_fields = _extract_usage_context_fields(usage_ctx)

        with self._lock:
            target_path = self._ensure_loaded_locked()
            cap_stats = self._state["by_capability"]["llm"]
            cap_stats["requests"] += 1
            if is_stream:
                cap_stats["stream_requests"] += 1
            cap_stats["prompt_tokens"] += p_tok
            cap_stats["completion_tokens"] += c_tok
            cap_stats["total_tokens"] += t_tok
            if estimated:
                cap_stats["estimated_requests"] += 1
            cap_stats["total_latency_ms"] += lat

            bucket = self._get_or_create_model_bucket_locked(
                capability="llm",
                provider_id=pid,
                provider_name=pname,
                model=clean_model,
                protocol=clean_protocol,
            )
            bucket["requests"] += 1
            if is_stream:
                bucket["stream_requests"] += 1
            bucket["prompt_tokens"] += p_tok
            bucket["completion_tokens"] += c_tok
            bucket["total_tokens"] += t_tok
            if estimated:
                bucket["estimated_requests"] += 1
            bucket["total_latency_ms"] += lat
            bucket["last_used_at"] = now_iso

            self._push_recent_locked({
                "timestamp": now_iso,
                "capability": "llm",
                "provider_id": pid,
                "provider_name": pname,
                "model": clean_model,
                "protocol": clean_protocol,
                "prompt_tokens": p_tok,
                "completion_tokens": c_tok,
                "total_tokens": t_tok,
                "input_texts": 0,
                "dimension": 0,
                "images_generated": 0,
                "image_size": "",
                "latency_ms": lat,
                "is_stream": bool(is_stream),
                "estimated": bool(estimated),
                "user_name": ctx_fields["user_name"],
                "project_name": ctx_fields["project_name"],
                "scene": ctx_fields["scene"],
            })
            self._state["updated_at"] = now_iso
            self._save_locked(target_path)

        emit_usage_event({
            "created_at": now_local,
            **ctx_fields,
            "capability": "llm",
            "provider_id": pid,
            "provider_name": pname,
            "model": clean_model,
            "protocol": clean_protocol,
            "prompt_tokens": p_tok,
            "completion_tokens": c_tok,
            "total_tokens": t_tok,
            "input_texts": 0,
            "images_count": 0,
            "image_size": "",
            "latency_ms": lat,
            "is_stream": bool(is_stream),
            "estimated": bool(estimated),
        })

    def record_embedding(
        self,
        *,
        model: str,
        input_texts: int,
        total_tokens: int = 0,
        prompt_tokens: int = 0,
        dimension: int = 0,
        provider_id: str = "",
        provider_name: str = "",
        api_base: str = "",
        latency_ms: int = 0,
        estimated: bool = False,
        usage_ctx: UsageContext | None = None,
    ) -> None:
        texts_cnt = _safe_int(input_texts)
        p_tok = _safe_int(prompt_tokens)
        t_tok = _safe_int(total_tokens) or p_tok
        if p_tok == 0 and t_tok > 0:
            p_tok = t_tok
        dim = _safe_int(dimension)
        lat = _safe_int(latency_ms)
        pid, pname = infer_provider_info(provider_id, provider_name, api_base)
        clean_model = (model or "").strip() or "unknown"
        now_iso = _utc_now_iso()
        now_local = datetime.now()
        ctx_fields = _extract_usage_context_fields(usage_ctx)

        with self._lock:
            target_path = self._ensure_loaded_locked()
            cap_stats = self._state["by_capability"]["embedding"]
            cap_stats["requests"] += 1
            cap_stats["input_texts"] += texts_cnt
            cap_stats["prompt_tokens"] += p_tok
            cap_stats["total_tokens"] += t_tok
            if estimated:
                cap_stats["estimated_requests"] += 1
            cap_stats["total_latency_ms"] += lat

            bucket = self._get_or_create_model_bucket_locked(
                capability="embedding",
                provider_id=pid,
                provider_name=pname,
                model=clean_model,
                protocol="openai",
            )
            bucket["requests"] += 1
            bucket["input_texts"] += texts_cnt
            bucket["prompt_tokens"] += p_tok
            bucket["total_tokens"] += t_tok
            if dim > 0:
                bucket["dimension"] = dim
            if estimated:
                bucket["estimated_requests"] += 1
            bucket["total_latency_ms"] += lat
            bucket["last_used_at"] = now_iso

            self._push_recent_locked({
                "timestamp": now_iso,
                "capability": "embedding",
                "provider_id": pid,
                "provider_name": pname,
                "model": clean_model,
                "protocol": "openai",
                "prompt_tokens": p_tok,
                "completion_tokens": 0,
                "total_tokens": t_tok,
                "input_texts": texts_cnt,
                "dimension": dim,
                "images_generated": 0,
                "image_size": "",
                "latency_ms": lat,
                "is_stream": False,
                "estimated": bool(estimated),
                "user_name": ctx_fields["user_name"],
                "project_name": ctx_fields["project_name"],
                "scene": ctx_fields["scene"],
            })
            self._state["updated_at"] = now_iso
            self._save_locked(target_path)

        emit_usage_event({
            "created_at": now_local,
            **ctx_fields,
            "capability": "embedding",
            "provider_id": pid,
            "provider_name": pname,
            "model": clean_model,
            "protocol": "openai",
            "prompt_tokens": p_tok,
            "completion_tokens": 0,
            "total_tokens": t_tok,
            "input_texts": texts_cnt,
            "images_count": 0,
            "image_size": "",
            "latency_ms": lat,
            "is_stream": False,
            "estimated": bool(estimated),
        })

    def record_image(
        self,
        *,
        model: str,
        images_count: int = 1,
        image_size: str = "",
        provider_id: str = "",
        provider_name: str = "",
        api_base: str = "",
        image_protocol: str = "",
        total_tokens: int = 0,
        latency_ms: int = 0,
        usage_ctx: UsageContext | None = None,
    ) -> None:
        img_cnt = max(1, _safe_int(images_count, default=1))
        t_tok = _safe_int(total_tokens)
        lat = _safe_int(latency_ms)
        size_label = (image_size or "").strip()
        pid, pname = infer_provider_info(provider_id, provider_name, api_base)
        clean_model = (model or "").strip() or "unknown"
        clean_protocol = (image_protocol or "openai_image").strip()
        now_iso = _utc_now_iso()
        now_local = datetime.now()
        ctx_fields = _extract_usage_context_fields(usage_ctx)

        with self._lock:
            target_path = self._ensure_loaded_locked()
            cap_stats = self._state["by_capability"]["image"]
            cap_stats["requests"] += 1
            cap_stats["images_generated"] += img_cnt
            cap_stats["total_tokens"] += t_tok
            cap_stats["total_latency_ms"] += lat
            if size_label:
                cap_stats["sizes"][size_label] = cap_stats["sizes"].get(size_label, 0) + img_cnt

            bucket = self._get_or_create_model_bucket_locked(
                capability="image",
                provider_id=pid,
                provider_name=pname,
                model=clean_model,
                protocol=clean_protocol,
            )
            bucket["requests"] += 1
            bucket["images_generated"] += img_cnt
            bucket["total_tokens"] += t_tok
            bucket["total_latency_ms"] += lat
            if size_label:
                bucket["sizes"][size_label] = bucket["sizes"].get(size_label, 0) + img_cnt
            bucket["last_used_at"] = now_iso

            self._push_recent_locked({
                "timestamp": now_iso,
                "capability": "image",
                "provider_id": pid,
                "provider_name": pname,
                "model": clean_model,
                "protocol": clean_protocol,
                "prompt_tokens": 0,
                "completion_tokens": 0,
                "total_tokens": t_tok,
                "input_texts": 0,
                "dimension": 0,
                "images_generated": img_cnt,
                "image_size": size_label,
                "latency_ms": lat,
                "is_stream": False,
                "estimated": False,
                "user_name": ctx_fields["user_name"],
                "project_name": ctx_fields["project_name"],
                "scene": ctx_fields["scene"],
            })
            self._state["updated_at"] = now_iso
            self._save_locked(target_path)

        emit_usage_event({
            "created_at": now_local,
            **ctx_fields,
            "capability": "image",
            "provider_id": pid,
            "provider_name": pname,
            "model": clean_model,
            "protocol": clean_protocol,
            "prompt_tokens": 0,
            "completion_tokens": 0,
            "total_tokens": t_tok,
            "input_texts": 0,
            "images_count": img_cnt,
            "image_size": size_label,
            "latency_ms": lat,
            "is_stream": False,
            "estimated": False,
        })

    def get_report(self, recent_limit: int = _DEFAULT_RECENT_LIMIT) -> dict[str, Any]:
        with self._lock:
            self._ensure_loaded_locked()
            llm = dict(self._state["by_capability"]["llm"])
            emb = dict(self._state["by_capability"]["embedding"])
            img = dict(self._state["by_capability"]["image"])
            img["sizes"] = dict(img.get("sizes") or {})

            llm["avg_latency_ms"] = (
                int(round(llm["total_latency_ms"] / llm["requests"]))
                if llm["requests"] > 0
                else 0
            )
            llm["unit"] = "Tokens"

            emb["avg_latency_ms"] = (
                int(round(emb["total_latency_ms"] / emb["requests"]))
                if emb["requests"] > 0
                else 0
            )
            emb["unit"] = "Tokens"
            emb["chunk_unit"] = "段"

            img_denom = img["images_generated"] if img["images_generated"] > 0 else img["requests"]
            img["avg_latency_ms"] = (
                int(round(img["total_latency_ms"] / img_denom))
                if img_denom > 0
                else 0
            )
            img["unit"] = "张"

            models_list: list[dict[str, Any]] = []
            for bucket in self._state["models"].values():
                item = dict(bucket)
                item["sizes"] = dict(bucket.get("sizes") or {})
                if item["capability"] == "image":
                    denom = item["images_generated"] if item["images_generated"] > 0 else item["requests"]
                else:
                    denom = item["requests"]
                item["avg_latency_ms"] = (
                    int(round(item["total_latency_ms"] / denom)) if denom > 0 else 0
                )
                models_list.append(item)

            models_list.sort(
                key=lambda m: (m.get("last_used_at") or "", m.get("requests") or 0),
                reverse=True,
            )

            cap_limit = max(0, int(recent_limit))
            recent = [dict(r) for r in self._state["recent_calls"][:cap_limit]]

            return {
                # 兼容旧版客户端顶层字段（保持指向大语言模型累计值）
                "total_requests": llm["requests"],
                "total_prompt_tokens": llm["prompt_tokens"],
                "total_completion_tokens": llm["completion_tokens"],
                "total_tokens": llm["total_tokens"],
                # 新版分模型能力与物理单位完整统计
                "since_at": self._state["since_at"],
                "updated_at": self._state["updated_at"],
                "overview": {
                    "total_calls": llm["requests"] + emb["requests"] + img["requests"],
                    "llm_calls": llm["requests"],
                    "embedding_calls": emb["requests"],
                    "image_calls": img["requests"],
                    "language_and_embedding_tokens": llm["total_tokens"] + emb["total_tokens"],
                    "llm_total_tokens": llm["total_tokens"],
                    "embedding_total_tokens": emb["total_tokens"],
                    "embedding_input_texts": emb["input_texts"],
                    "images_generated": img["images_generated"],
                    "active_models_count": len(models_list),
                },
                "by_capability": {
                    "llm": llm,
                    "embedding": emb,
                    "image": img,
                },
                "models": models_list,
                "recent_calls": recent,
            }

    def clear(self) -> dict[str, Any]:
        with self._lock:
            target_path = self._ensure_loaded_locked()
            self._state = _empty_state()
            self._save_locked(target_path)
        return self.get_report()

    def reset_cache(self) -> None:
        with self._lock:
            self._loaded = False
            self._loaded_path = None
            self._state = _empty_state()


_tracker = _ModelUsageTracker()


def record_llm_usage(
    *,
    model: str,
    prompt_tokens: int,
    completion_tokens: int,
    total_tokens: int | None = None,
    provider_id: str = "",
    provider_name: str = "",
    api_base: str = "",
    protocol: str = "",
    latency_ms: int = 0,
    is_stream: bool = False,
    estimated: bool = False,
    usage_ctx: UsageContext | None = None,
) -> None:
    _tracker.record_llm(
        model=model,
        prompt_tokens=prompt_tokens,
        completion_tokens=completion_tokens,
        total_tokens=total_tokens,
        provider_id=provider_id,
        provider_name=provider_name,
        api_base=api_base,
        protocol=protocol,
        latency_ms=latency_ms,
        is_stream=is_stream,
        estimated=estimated,
        usage_ctx=usage_ctx,
    )


def record_embedding_usage(
    *,
    model: str,
    input_texts: int,
    total_tokens: int = 0,
    prompt_tokens: int = 0,
    dimension: int = 0,
    provider_id: str = "",
    provider_name: str = "",
    api_base: str = "",
    latency_ms: int = 0,
    estimated: bool = False,
    usage_ctx: UsageContext | None = None,
) -> None:
    _tracker.record_embedding(
        model=model,
        input_texts=input_texts,
        total_tokens=total_tokens,
        prompt_tokens=prompt_tokens,
        dimension=dimension,
        provider_id=provider_id,
        provider_name=provider_name,
        api_base=api_base,
        latency_ms=latency_ms,
        estimated=estimated,
        usage_ctx=usage_ctx,
    )


def record_image_usage(
    *,
    model: str,
    images_count: int = 1,
    image_size: str = "",
    provider_id: str = "",
    provider_name: str = "",
    api_base: str = "",
    image_protocol: str = "",
    total_tokens: int = 0,
    latency_ms: int = 0,
    usage_ctx: UsageContext | None = None,
) -> None:
    _tracker.record_image(
        model=model,
        images_count=images_count,
        image_size=image_size,
        provider_id=provider_id,
        provider_name=provider_name,
        api_base=api_base,
        image_protocol=image_protocol,
        total_tokens=total_tokens,
        latency_ms=latency_ms,
        usage_ctx=usage_ctx,
    )


def get_usage_report(recent_limit: int = _DEFAULT_RECENT_LIMIT) -> dict[str, Any]:
    return _tracker.get_report(recent_limit=recent_limit)


def clear_usage_stats() -> dict[str, Any]:
    return _tracker.clear()


def reset_usage_tracker_cache() -> None:
    _tracker.reset_cache()
