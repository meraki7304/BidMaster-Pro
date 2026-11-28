"""统一模型供应商池与能力默认路由中心（Model Hub）。

两层架构：
1. ModelProvider（供应商池）：集中维护 API Base、API Key、协议与按能力分类的可用模型，
   同一供应商（如硅基流动）只需配置一次密钥即可同时复用于对话、向量化与 AI 配图。
2. ModelBinding（能力绑定）：为 ``llm`` / ``embedding`` / ``image`` 分别绑定默认供应商与模型。

本模块维护线程安全的只读内存快照，便于同步工厂（``llm_factory``、``knowledge``）及
Skill（``AiImageSkill``）在无需持有 DB 会话的场景下快速读取最新配置；若快照尚未初始化
（如孤立单测或 DB 不可用），自动安全回退读取 ``Settings`` / ``os.environ``。
"""
from __future__ import annotations

import logging
import os
import threading
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any
from urllib.parse import urlparse

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

import services.database as database_module
from core.settings import get_settings, normalize_llm_protocol
from services.models import ModelBinding, ModelProvider

logger = logging.getLogger(__name__)

CAPABILITIES: tuple[str, ...] = ("llm", "embedding", "image")

IMAGE_PROTOCOLS: list[dict[str, str]] = [
    {
        "id": "openai_image",
        "name": "OpenAI 兼容 (/images/generations)",
        "endpoint_hint": "/v1/images/generations",
    },
    {
        "id": "siliconflow_image",
        "name": "硅基流动 (/v1/images/generations)",
        "endpoint_hint": "/v1/images/generations",
    },
    {
        "id": "volcengine_ark",
        "name": "火山方舟 Ark (/images/generations)",
        "endpoint_hint": "/api/v3/images/generations",
    },
    {
        "id": "dashscope_image",
        "name": "阿里百炼通义万相",
        "endpoint_hint": "/api/v1/services/aigc/text2image/image-synthesis",
    },
    {
        "id": "google_imagen",
        "name": "Google Imagen",
        "endpoint_hint": "/v1beta/models/{model}:predict",
    },
    {
        "id": "builtin_free",
        "name": "内置免费体验服务",
        "endpoint_hint": "builtin",
    },
]

_VALID_IMAGE_PROTOCOLS: frozenset[str] = frozenset(p["id"] for p in IMAGE_PROTOCOLS)

_IMAGE_PROTOCOL_ALIASES: dict[str, str] = {
    "openai": "openai_image",
    "openai_image": "openai_image",
    "siliconflow": "siliconflow_image",
    "siliconflow_image": "siliconflow_image",
    "volcengine": "volcengine_ark",
    "volcengine_ark": "volcengine_ark",
    "ark": "volcengine_ark",
    "dashscope": "dashscope_image",
    "dashscope_image": "dashscope_image",
    "wanx": "dashscope_image",
    "google": "google_imagen",
    "google_imagen": "google_imagen",
    "imagen": "google_imagen",
    "builtin_free": "builtin_free",
    "fallback": "builtin_free",
}

DEFAULT_IMAGE_BINDING_CONFIG: dict[str, Any] = {
    "default_size": "landscape_16_9",
    "remove_watermark": True,
}

BUILTIN_PROVIDERS: list[dict[str, Any]] = [
    {
        "id": "siliconflow",
        "name": "硅基流动",
        "api_base": "https://api.siliconflow.cn/v1",
        "llm_protocol": "openai",
        "image_protocol": "siliconflow_image",
        "capabilities": ["llm", "embedding", "image"],
        "sort_order": 10,
        "extra": {"description": "硅基流动一站式模型平台，配置一次 Key 即可同时用于对话、向量化与 AI 配图"},
    },
    {
        "id": "deepseek",
        "name": "DeepSeek",
        "api_base": "https://api.deepseek.com",
        "llm_protocol": "openai",
        "image_protocol": "",
        "capabilities": ["llm"],
        "sort_order": 20,
        "extra": {"description": "DeepSeek 官方推理与对话大模型"},
    },
    {
        "id": "dashscope",
        "name": "阿里百炼",
        "api_base": "https://dashscope.aliyuncs.com/compatible-mode/v1",
        "llm_protocol": "openai",
        "image_protocol": "dashscope_image",
        "capabilities": ["llm", "embedding", "image"],
        "sort_order": 30,
        "extra": {"description": "阿里云百炼平台（通义千问、文本向量与通义万相生图）"},
    },
    {
        "id": "volcengine",
        "name": "火山方舟",
        "api_base": "https://ark.cn-beijing.volces.com/api/v3",
        "llm_protocol": "openai",
        "image_protocol": "volcengine_ark",
        "capabilities": ["llm", "embedding", "image"],
        "sort_order": 40,
        "extra": {"description": "字节火山方舟平台（豆包大模型、向量与视觉生成）"},
    },
    {
        "id": "openai",
        "name": "OpenAI",
        "api_base": "https://api.openai.com/v1",
        "llm_protocol": "openai_responses",
        "image_protocol": "openai_image",
        "capabilities": ["llm", "embedding", "image"],
        "sort_order": 50,
        "extra": {"description": "OpenAI 官方接口（Responses / Embedding / GPT Image）"},
    },
    {
        "id": "google",
        "name": "Google AI Studio",
        "api_base": "https://generativelanguage.googleapis.com/v1beta",
        "llm_protocol": "openai",
        "image_protocol": "google_imagen",
        "capabilities": ["image"],
        "sort_order": 60,
        "extra": {"description": "Google Imagen / Gemini 文生图服务"},
    },
    {
        "id": "ollama",
        "name": "Ollama (本地)",
        "api_base": "http://localhost:11434/v1",
        "llm_protocol": "openai",
        "image_protocol": "",
        "capabilities": ["llm", "embedding"],
        "sort_order": 70,
        "extra": {"description": "本机 Ollama 推理与向量服务，无需 API Key"},
    },
    {
        "id": "builtin_free",
        "name": "内置免费配图",
        "api_base": "",
        "llm_protocol": "openai",
        "image_protocol": "builtin_free",
        "capabilities": ["image"],
        "sort_order": 80,
        "extra": {"description": "内置免费体验配图服务，开箱即用无需 API Key"},
    },
]

_BUILTIN_MAP: dict[str, dict[str, Any]] = {p["id"]: p for p in BUILTIN_PROVIDERS}


@dataclass
class ResolvedProviderConfig:
    provider_id: str
    provider_name: str
    api_base: str
    api_key: str
    llm_protocol: str
    image_protocol: str
    model: str
    capabilities: list[str] = field(default_factory=list)
    extra: dict[str, Any] = field(default_factory=dict)
    binding_config: dict[str, Any] = field(default_factory=dict)
    models: dict[str, list[str]] = field(
        default_factory=lambda: {"llm": [], "embedding": [], "image": []}
    )
    enabled: bool = True
    is_builtin: bool = False
    sort_order: int = 100

    @property
    def configured(self) -> bool:
        return is_provider_configured(
            self.provider_id, self.api_base, self.api_key, self.image_protocol
        )


def normalize_image_protocol(value: str | None) -> str:
    raw = (value or "").strip().lower()
    if not raw:
        return ""
    if raw in _VALID_IMAGE_PROTOCOLS:
        return raw
    return _IMAGE_PROTOCOL_ALIASES.get(raw, "")


def normalize_capabilities(raw: Any) -> list[str]:
    if not isinstance(raw, (list, tuple, set)):
        return []
    seen: list[str] = []
    for item in raw:
        cap = str(item or "").strip().lower()
        if cap in CAPABILITIES and cap not in seen:
            seen.append(cap)
    return seen


def normalize_models_dict(raw: Any) -> dict[str, list[str]]:
    result: dict[str, list[str]] = {"llm": [], "embedding": [], "image": []}
    if not isinstance(raw, dict):
        return result
    for cap in CAPABILITIES:
        items = raw.get(cap)
        if isinstance(items, list):
            cleaned: list[str] = []
            for m in items:
                ms = str(m or "").strip()
                if ms and ms not in cleaned:
                    cleaned.append(ms)
            result[cap] = cleaned
    return result


def extract_host(url: str | None) -> str:
    raw = (url or "").strip()
    if not raw:
        return ""
    parsed = urlparse(raw if "://" in raw else f"http://{raw}")
    return (parsed.hostname or "").lower()


def _extract_host_port(url: str | None) -> tuple[str, int | None]:
    raw = (url or "").strip()
    if not raw:
        return "", None
    parsed = urlparse(raw if "://" in raw else f"http://{raw}")
    return (parsed.hostname or "").lower(), parsed.port


def is_local_host(url: str | None) -> bool:
    return extract_host(url) in {"localhost", "127.0.0.1", "::1"}


def is_provider_configured(
    provider_id: str,
    api_base: str | None,
    api_key: str | None,
    image_protocol: str | None = "",
) -> bool:
    pid = (provider_id or "").strip().lower()
    if pid == "builtin_free" or normalize_image_protocol(image_protocol) == "builtin_free":
        return True
    if is_local_host(api_base):
        return True
    return bool((api_key or "").strip())


def match_host_to_provider_id(
    api_base: str | None,
    candidates: list[dict[str, Any]] | list[ModelProvider] | None = None,
) -> str | None:
    """按 host 匹配已有供应商（优先内置供应商）；本机地址仅当端口一致或为 Ollama 默认端口时匹配 ollama。"""
    host, port = _extract_host_port(api_base)
    if not host:
        return None

    items = candidates if candidates is not None else BUILTIN_PROVIDERS
    for item in items:
        if isinstance(item, dict):
            pid = item.get("id", "")
            base = item.get("api_base", "")
        else:
            pid = item.id
            base = item.api_base or ""
        c_host, c_port = _extract_host_port(base)
        if not c_host:
            continue
        if is_local_host(base) and is_local_host(api_base):
            if c_port is None or port is None or c_port == port:
                return pid
            continue
        if host == c_host:
            return pid
    return None


def _read_bare_env_value(key: str) -> str:
    """优先读进程环境变量，缺失时回退读取当前隔离 .env 文件中的裸键（如 VOLCENGINE_API_KEY）。"""
    val = (os.getenv(key) or "").strip()
    if val:
        return val
    try:
        env_path = get_settings().get_env_file_path()
        if env_path.is_file():
            from dotenv import dotenv_values

            values = dotenv_values(env_path)
            return str(values.get(key) or "").strip()
    except Exception:
        pass
    return ""


# ==================== 线程安全内存快照 ====================

@dataclass
class _ProviderRecord:
    id: str
    name: str
    api_base: str
    api_key: str
    llm_protocol: str
    image_protocol: str
    capabilities: list[str]
    models: dict[str, list[str]]
    is_builtin: bool
    enabled: bool
    sort_order: int
    extra: dict[str, Any]


@dataclass
class _BindingRecord:
    capability: str
    provider_id: str
    model: str
    config: dict[str, Any]


_lock = threading.RLock()
_initialized: bool = False
_snapshot_from_db: bool = False
_snapshot_engine_ref: Any = None
_providers_snapshot: dict[str, _ProviderRecord] = {}
_bindings_snapshot: dict[str, _BindingRecord] = {}


def _is_snapshot_active_locked() -> bool:
    global _initialized, _snapshot_from_db, _snapshot_engine_ref
    if not _initialized:
        return False
    # 若快照源自 DB 且测试/进程已调用 close_db() 切换或销毁了引擎，自动失效回退
    if _snapshot_from_db and database_module._engine is not _snapshot_engine_ref:
        _initialized = False
        _snapshot_from_db = False
        _snapshot_engine_ref = None
        _providers_snapshot.clear()
        _bindings_snapshot.clear()
        return False
    return True


def reset_model_hub_cache() -> None:
    """清空内存快照（进程关闭或单测隔离重置时调用）。"""
    global _initialized, _snapshot_from_db, _snapshot_engine_ref
    with _lock:
        _initialized = False
        _snapshot_from_db = False
        _snapshot_engine_ref = None
        _providers_snapshot.clear()
        _bindings_snapshot.clear()


def _set_snapshot_from_orm(
    providers: list[ModelProvider],
    bindings: list[ModelBinding],
    *,
    from_db: bool = True,
) -> None:
    global _initialized, _snapshot_from_db, _snapshot_engine_ref
    new_providers: dict[str, _ProviderRecord] = {}
    for p in providers:
        new_providers[p.id] = _ProviderRecord(
            id=p.id,
            name=p.name,
            api_base=(p.api_base or "").strip(),
            api_key=(p.api_key or "").strip(),
            llm_protocol=normalize_llm_protocol(p.llm_protocol),
            image_protocol=normalize_image_protocol(p.image_protocol),
            capabilities=normalize_capabilities(p.capabilities),
            models=normalize_models_dict(p.models),
            is_builtin=bool(p.is_builtin),
            enabled=bool(p.enabled),
            sort_order=int(p.sort_order if p.sort_order is not None else 100),
            extra=dict(p.extra or {}),
        )

    new_bindings: dict[str, _BindingRecord] = {}
    for b in bindings:
        cap = (b.capability or "").strip().lower()
        if cap:
            new_bindings[cap] = _BindingRecord(
                capability=cap,
                provider_id=(b.provider_id or "").strip(),
                model=(b.model or "").strip(),
                config=dict(b.config or {}),
            )

    with _lock:
        _providers_snapshot.clear()
        _providers_snapshot.update(new_providers)
        _bindings_snapshot.clear()
        _bindings_snapshot.update(new_bindings)
        _initialized = True
        _snapshot_from_db = from_db
        _snapshot_engine_ref = database_module._engine if from_db else None


def _record_to_resolved(
    rec: _ProviderRecord,
    model: str = "",
    binding_config: dict[str, Any] | None = None,
) -> ResolvedProviderConfig:
    return ResolvedProviderConfig(
        provider_id=rec.id,
        provider_name=rec.name,
        api_base=rec.api_base,
        api_key=rec.api_key,
        llm_protocol=rec.llm_protocol,
        image_protocol=rec.image_protocol,
        model=model,
        capabilities=list(rec.capabilities),
        extra=dict(rec.extra),
        binding_config=dict(binding_config or {}),
        models={k: list(v) for k, v in rec.models.items()},
        enabled=rec.enabled,
        is_builtin=rec.is_builtin,
        sort_order=rec.sort_order,
    )


def _merge_binding_config(cap: str, raw: dict[str, Any] | None) -> dict[str, Any]:
    if cap == "image":
        merged = dict(DEFAULT_IMAGE_BINDING_CONFIG)
        if isinstance(raw, dict):
            merged.update(raw)
        return merged
    return dict(raw or {})


# ==================== 未初始化时的安全回退（Settings / os.environ） ====================

def _build_fallback_provider_records() -> tuple[dict[str, _ProviderRecord], dict[str, _BindingRecord]]:
    settings = get_settings()
    providers: dict[str, _ProviderRecord] = {}
    for preset in BUILTIN_PROVIDERS:
        providers[preset["id"]] = _ProviderRecord(
            id=preset["id"],
            name=preset["name"],
            api_base=preset["api_base"],
            api_key="",
            llm_protocol=preset["llm_protocol"],
            image_protocol=preset["image_protocol"],
            capabilities=list(preset["capabilities"]),
            models={"llm": [], "embedding": [], "image": []},
            is_builtin=True,
            enabled=True,
            sort_order=preset["sort_order"],
            extra=dict(preset.get("extra") or {}),
        )

    # LLM
    llm_base = (settings.llm_api_base or "").strip()
    llm_key = (settings.llm_api_key or "").strip()
    llm_proto = normalize_llm_protocol(settings.llm_protocol)
    llm_model = (settings.llm_default_model or "").strip()
    llm_pid = match_host_to_provider_id(llm_base, BUILTIN_PROVIDERS)
    if llm_pid and llm_pid in providers:
        p = providers[llm_pid]
        p.llm_protocol = llm_proto
        if llm_base:
            p.api_base = llm_base
        if llm_key:
            p.api_key = llm_key
        if "llm" not in p.capabilities:
            p.capabilities.append("llm")
    else:
        llm_pid = "custom-llm"
        providers[llm_pid] = _ProviderRecord(
            id=llm_pid,
            name="自定义对话供应商",
            api_base=llm_base,
            api_key=llm_key,
            llm_protocol=llm_proto,
            image_protocol="",
            capabilities=["llm"],
            models={"llm": [], "embedding": [], "image": []},
            is_builtin=False,
            enabled=True,
            sort_order=90,
            extra={},
        )

    # Embedding
    emb_base = (settings.embedding_api_base or "").strip()
    emb_key = (settings.embedding_api_key or "").strip()
    emb_model = (settings.embedding_model or "").strip()
    emb_pid: str | None = None
    llm_rec = providers[llm_pid]
    if emb_base and extract_host(emb_base) and extract_host(emb_base) == extract_host(llm_rec.api_base):
        if not emb_key or not llm_rec.api_key or emb_key == llm_rec.api_key:
            emb_pid = llm_pid
            if emb_key and not llm_rec.api_key:
                llm_rec.api_key = emb_key
            if "embedding" not in llm_rec.capabilities:
                llm_rec.capabilities.append("embedding")
    if emb_pid is None:
        matched_emb = match_host_to_provider_id(emb_base, BUILTIN_PROVIDERS)
        if matched_emb and matched_emb in providers:
            ep = providers[matched_emb]
            if not emb_key or not ep.api_key or ep.api_key == emb_key:
                emb_pid = matched_emb
                if emb_base:
                    ep.api_base = emb_base
                if emb_key and not ep.api_key:
                    ep.api_key = emb_key
                if "embedding" not in ep.capabilities:
                    ep.capabilities.append("embedding")
    if emb_pid is None:
        emb_pid = "custom-embedding"
        providers[emb_pid] = _ProviderRecord(
            id=emb_pid,
            name="自定义向量供应商",
            api_base=emb_base,
            api_key=emb_key,
            llm_protocol="openai",
            image_protocol="",
            capabilities=["embedding"],
            models={"llm": [], "embedding": [], "image": []},
            is_builtin=False,
            enabled=True,
            sort_order=91,
            extra={},
        )

    # Image
    volc_key = _read_bare_env_value("VOLCENGINE_API_KEY")
    google_key = _read_bare_env_value("GOOGLE_API_KEY")
    if volc_key and not providers["volcengine"].api_key:
        providers["volcengine"].api_key = volc_key
    if google_key and not providers["google"].api_key:
        providers["google"].api_key = google_key

    if volc_key:
        img_pid = "volcengine"
    elif google_key:
        img_pid = "google"
    else:
        img_pid = "builtin_free"

    bindings = {
        "llm": _BindingRecord("llm", llm_pid, llm_model, {}),
        "embedding": _BindingRecord(
            "embedding", emb_pid, emb_model, {"mode": "api", "protocol": "openai"}
        ),
        "image": _BindingRecord("image", img_pid, "", dict(DEFAULT_IMAGE_BINDING_CONFIG)),
    }
    return providers, bindings


# ==================== 同步查询接口 ====================

def _resolve_from_maps(
    providers: dict[str, _ProviderRecord],
    bindings: dict[str, _BindingRecord],
    capability: str,
    provider_id: str | None = None,
    model: str | None = None,
) -> ResolvedProviderConfig:
    cap = (capability or "llm").strip().lower()
    if cap not in CAPABILITIES:
        cap = "llm"

    req_pid = (provider_id or "").strip()
    if req_pid.lower() == "default":
        req_pid = ""
    elif req_pid.lower() == "fallback":
        req_pid = "builtin_free"

    binding = bindings.get(cap)
    if req_pid:
        target_pid = req_pid
    elif binding and binding.provider_id:
        target_pid = binding.provider_id
    else:
        target_pid = {"llm": "deepseek", "embedding": "dashscope", "image": "builtin_free"}[cap]

    rec = providers.get(target_pid)
    b_cfg = _merge_binding_config(cap, binding.config if binding else None)

    if rec is None:
        preset = _BUILTIN_MAP.get(target_pid)
        if preset:
            return ResolvedProviderConfig(
                provider_id=preset["id"],
                provider_name=preset["name"],
                api_base=preset["api_base"],
                api_key="",
                llm_protocol=preset["llm_protocol"],
                image_protocol=preset["image_protocol"],
                model=(model or "").strip(),
                capabilities=list(preset["capabilities"]),
                extra=dict(preset.get("extra") or {}),
                binding_config=b_cfg,
                is_builtin=True,
                sort_order=preset["sort_order"],
            )
        return ResolvedProviderConfig(
            provider_id=target_pid,
            provider_name=target_pid,
            api_base="",
            api_key="",
            llm_protocol="openai",
            image_protocol="builtin_free" if target_pid == "builtin_free" else "",
            model=(model or "").strip(),
            capabilities=[cap],
            extra={},
            binding_config=b_cfg,
            is_builtin=False,
        )

    explicit_model = (model or "").strip()
    if explicit_model:
        resolved_model = explicit_model
    elif binding and binding.provider_id == rec.id and binding.model:
        resolved_model = binding.model
    elif rec.models.get(cap):
        resolved_model = rec.models[cap][0]
    else:
        resolved_model = ""

    return _record_to_resolved(rec, model=resolved_model, binding_config=b_cfg)


def resolve_capability(
    capability: str,
    provider_id: str | None = None,
    model: str | None = None,
) -> ResolvedProviderConfig:
    """同步解析某项能力（llm / embedding / image）对应的供应商与模型配置。

    约定：
    - ``provider_id`` 为 ``None`` / ``""`` / ``"default"`` 时使用当前绑定；
    - ``provider_id == "fallback"`` 自动映射到 ``"builtin_free"``；
    - 传入具体 ``provider_id`` 时使用该供应商，``model`` 省略则回退到绑定模型或该供应商该能力的首个模型。
    """
    with _lock:
        if _is_snapshot_active_locked():
            return _resolve_from_maps(
                _providers_snapshot, _bindings_snapshot, capability, provider_id, model
            )
    fb_providers, fb_bindings = _build_fallback_provider_records()
    return _resolve_from_maps(fb_providers, fb_bindings, capability, provider_id, model)


def get_provider_snapshot(provider_id: str) -> ResolvedProviderConfig | None:
    """获取单个供应商的内存快照；若不存在返回 None。"""
    pid = (provider_id or "").strip()
    if pid.lower() == "fallback":
        pid = "builtin_free"
    if not pid:
        return None

    with _lock:
        if _is_snapshot_active_locked():
            rec = _providers_snapshot.get(pid)
            if rec is None:
                return None
            bound_model = ""
            b_cfg: dict[str, Any] = {}
            for cap in CAPABILITIES:
                b = _bindings_snapshot.get(cap)
                if b and b.provider_id == rec.id:
                    if not bound_model and b.model:
                        bound_model = b.model
                    if cap == "image":
                        b_cfg = _merge_binding_config("image", b.config)
            return _record_to_resolved(rec, model=bound_model, binding_config=b_cfg)

    fb_providers, fb_bindings = _build_fallback_provider_records()
    rec = fb_providers.get(pid)
    if rec is None:
        return None
    bound_model = ""
    b_cfg = {}
    for cap in CAPABILITIES:
        b = fb_bindings.get(cap)
        if b and b.provider_id == rec.id:
            if not bound_model and b.model:
                bound_model = b.model
            if cap == "image":
                b_cfg = _merge_binding_config("image", b.config)
    return _record_to_resolved(rec, model=bound_model, binding_config=b_cfg)


def list_provider_snapshots(
    capability: str | None = None,
    configured_only: bool = False,
) -> list[ResolvedProviderConfig]:
    """按排序权重返回启用状态的供应商快照列表，可按能力与是否已配置过滤。"""
    cap_filter = (capability or "").strip().lower() or None

    with _lock:
        if _is_snapshot_active_locked():
            providers = dict(_providers_snapshot)
            bindings = dict(_bindings_snapshot)
        else:
            providers = None
            bindings = None

    if providers is None or bindings is None:
        providers, bindings = _build_fallback_provider_records()

    ordered = sorted(providers.values(), key=lambda r: (r.sort_order, r.id))
    results: list[ResolvedProviderConfig] = []
    for rec in ordered:
        if not rec.enabled:
            continue
        if cap_filter and cap_filter not in rec.capabilities:
            continue
        b = bindings.get(cap_filter) if cap_filter else None
        model = ""
        b_cfg: dict[str, Any] = {}
        if b and b.provider_id == rec.id:
            model = b.model
            b_cfg = _merge_binding_config(cap_filter or "", b.config)
        elif cap_filter and rec.models.get(cap_filter):
            model = rec.models[cap_filter][0]
        elif cap_filter == "image":
            b_cfg = _merge_binding_config("image", b.config if b else None)

        resolved = _record_to_resolved(rec, model=model, binding_config=b_cfg)
        if configured_only and not resolved.configured:
            continue
        results.append(resolved)
    return results


# ==================== 异步初始化 / 重载 / 同步写入 ====================

async def _seed_builtin_providers(db: AsyncSession) -> dict[str, ModelProvider]:
    existing_rows = (await db.execute(select(ModelProvider))).scalars().all()
    provider_map: dict[str, ModelProvider] = {row.id: row for row in existing_rows}

    for preset in BUILTIN_PROVIDERS:
        if preset["id"] not in provider_map:
            row = ModelProvider(
                id=preset["id"],
                name=preset["name"],
                api_base=preset["api_base"],
                api_key="",
                llm_protocol=preset["llm_protocol"],
                image_protocol=preset["image_protocol"],
                capabilities=list(preset["capabilities"]),
                models={"llm": [], "embedding": [], "image": []},
                is_builtin=True,
                enabled=True,
                sort_order=preset["sort_order"],
                extra=dict(preset.get("extra") or {}),
            )
            db.add(row)
            provider_map[row.id] = row

    await db.flush()
    return provider_map


async def _migrate_env_to_model_hub(
    db: AsyncSession,
    provider_map: dict[str, ModelProvider],
) -> None:
    """首次启动时（对应能力尚无绑定记录）自动从现有 .env / Settings 迁移配置。"""
    existing_bindings = {
        b.capability: b
        for b in (await db.execute(select(ModelBinding))).scalars().all()
    }
    if all(cap in existing_bindings for cap in CAPABILITIES):
        return

    settings = get_settings()
    all_providers_ordered = sorted(
        provider_map.values(), key=lambda p: (not bool(p.is_builtin), p.sort_order or 100, p.id)
    )

    llm_provider: ModelProvider | None = None

    # 1. 迁移 LLM 绑定
    if "llm" not in existing_bindings:
        llm_base = (settings.llm_api_base or "").strip()
        llm_key = (settings.llm_api_key or "").strip()
        llm_proto = normalize_llm_protocol(settings.llm_protocol)
        llm_model = (settings.llm_default_model or "").strip()

        matched_pid = match_host_to_provider_id(llm_base, all_providers_ordered)
        if matched_pid and matched_pid in provider_map:
            llm_provider = provider_map[matched_pid]
            llm_provider.llm_protocol = llm_proto
            if llm_base:
                llm_provider.api_base = llm_base
            if llm_key and not (llm_provider.api_key or "").strip():
                llm_provider.api_key = llm_key
            caps = normalize_capabilities(llm_provider.capabilities)
            if "llm" not in caps:
                caps.append("llm")
                llm_provider.capabilities = caps
            llm_provider.updated_at = datetime.now()
        else:
            cid = "custom-llm"
            if cid in provider_map:
                llm_provider = provider_map[cid]
                llm_provider.api_base = llm_base
                llm_provider.llm_protocol = llm_proto
                if llm_key:
                    llm_provider.api_key = llm_key
                llm_provider.updated_at = datetime.now()
            else:
                llm_provider = ModelProvider(
                    id=cid,
                    name="自定义对话供应商",
                    api_base=llm_base,
                    api_key=llm_key,
                    llm_protocol=llm_proto,
                    image_protocol="",
                    capabilities=["llm"],
                    models={"llm": [], "embedding": [], "image": []},
                    is_builtin=False,
                    enabled=True,
                    sort_order=90,
                    extra={"description": "从历史 .env 自动迁移的对话模型供应商"},
                )
                db.add(llm_provider)
                provider_map[cid] = llm_provider
                all_providers_ordered.append(llm_provider)

        db.add(
            ModelBinding(
                capability="llm",
                provider_id=llm_provider.id,
                model=llm_model,
                config={},
            )
        )
    else:
        llm_provider = provider_map.get(existing_bindings["llm"].provider_id)

    # 2. 迁移 Embedding 绑定（若与 LLM 同 host 且 Key 相同或为空，直接复用同一供应商）
    if "embedding" not in existing_bindings:
        emb_base = (settings.embedding_api_base or "").strip()
        emb_key = (settings.embedding_api_key or "").strip()
        emb_model = (settings.embedding_model or "").strip()
        emb_provider: ModelProvider | None = None

        if (
            llm_provider is not None
            and emb_base
            and extract_host(emb_base)
            and extract_host(emb_base) == extract_host(llm_provider.api_base)
        ):
            llm_existing_key = (llm_provider.api_key or "").strip()
            if not emb_key or not llm_existing_key or emb_key == llm_existing_key:
                emb_provider = llm_provider
                if emb_key and not llm_existing_key:
                    emb_provider.api_key = emb_key
                caps = normalize_capabilities(emb_provider.capabilities)
                if "embedding" not in caps:
                    caps.append("embedding")
                    emb_provider.capabilities = caps
                emb_provider.updated_at = datetime.now()

        if emb_provider is None:
            matched_pid = match_host_to_provider_id(emb_base, all_providers_ordered)
            if matched_pid and matched_pid in provider_map:
                cand = provider_map[matched_pid]
                cand_key = (cand.api_key or "").strip()
                if not emb_key or not cand_key or cand_key == emb_key:
                    emb_provider = cand
                    if emb_base:
                        emb_provider.api_base = emb_base
                    if emb_key and not cand_key:
                        emb_provider.api_key = emb_key
                    caps = normalize_capabilities(emb_provider.capabilities)
                    if "embedding" not in caps:
                        caps.append("embedding")
                        emb_provider.capabilities = caps
                    emb_provider.updated_at = datetime.now()

        if emb_provider is None:
            cid = "custom-embedding"
            if cid in provider_map:
                emb_provider = provider_map[cid]
                emb_provider.api_base = emb_base
                if emb_key:
                    emb_provider.api_key = emb_key
                emb_provider.updated_at = datetime.now()
            else:
                emb_provider = ModelProvider(
                    id=cid,
                    name="自定义向量供应商",
                    api_base=emb_base,
                    api_key=emb_key,
                    llm_protocol="openai",
                    image_protocol="",
                    capabilities=["embedding"],
                    models={"llm": [], "embedding": [], "image": []},
                    is_builtin=False,
                    enabled=True,
                    sort_order=91,
                    extra={"description": "从历史 .env 自动迁移的向量模型供应商"},
                )
                db.add(emb_provider)
                provider_map[cid] = emb_provider

        db.add(
            ModelBinding(
                capability="embedding",
                provider_id=emb_provider.id,
                model=emb_model,
                config={"mode": "api", "protocol": "openai"},
            )
        )

    # 3. 迁移 AI 配图绑定（读取 VOLCENGINE_API_KEY / GOOGLE_API_KEY，否则默认 builtin_free）
    if "image" not in existing_bindings:
        volc_key = _read_bare_env_value("VOLCENGINE_API_KEY")
        google_key = _read_bare_env_value("GOOGLE_API_KEY")

        if volc_key and "volcengine" in provider_map:
            if not (provider_map["volcengine"].api_key or "").strip():
                provider_map["volcengine"].api_key = volc_key
                provider_map["volcengine"].updated_at = datetime.now()

        if google_key and "google" in provider_map:
            if not (provider_map["google"].api_key or "").strip():
                provider_map["google"].api_key = google_key
                provider_map["google"].updated_at = datetime.now()

        if volc_key and "volcengine" in provider_map:
            image_pid = "volcengine"
        elif google_key and "google" in provider_map:
            image_pid = "google"
        else:
            image_pid = "builtin_free"

        db.add(
            ModelBinding(
                capability="image",
                provider_id=image_pid,
                model="",
                config=dict(DEFAULT_IMAGE_BINDING_CONFIG),
            )
        )

    await db.flush()


async def reload_model_hub(db: AsyncSession | None = None) -> None:
    """从数据库全量刷新内存快照。"""
    if db is not None:
        providers = (
            await db.execute(
                select(ModelProvider).order_by(ModelProvider.sort_order, ModelProvider.id)
            )
        ).scalars().all()
        bindings = (await db.execute(select(ModelBinding))).scalars().all()
        _set_snapshot_from_orm(list(providers), list(bindings), from_db=True)
        return

    if not database_module.is_db_ready():
        return

    session_factory = database_module.async_session()
    async with session_factory() as session:
        providers = (
            await session.execute(
                select(ModelProvider).order_by(ModelProvider.sort_order, ModelProvider.id)
            )
        ).scalars().all()
        bindings = (await session.execute(select(ModelBinding))).scalars().all()
        _set_snapshot_from_orm(list(providers), list(bindings), from_db=True)


async def init_model_hub(db: AsyncSession | None = None) -> None:
    """初始化内置供应商预设、执行首次 .env 迁移并加载内存快照。"""
    if db is not None:
        provider_map = await _seed_builtin_providers(db)
        await _migrate_env_to_model_hub(db, provider_map)
        await reload_model_hub(db=db)
        return

    if not database_module.is_db_ready():
        logger.warning("数据库未就绪，Model Hub 将使用 Settings/环境变量回退模式")
        return

    session_factory = database_module.async_session()
    async with session_factory() as session:
        try:
            provider_map = await _seed_builtin_providers(session)
            await _migrate_env_to_model_hub(session, provider_map)
            await session.commit()
            await reload_model_hub(db=session)
            logger.info("Model Hub 初始化完成")
        except Exception:
            await session.rollback()
            raise


async def upsert_provider_api_key(provider_id: str, api_key: str) -> None:
    """更新指定供应商的 API Key 并刷新快照（供 /api/ai-image/config 等兼容路由调用）。"""
    pid = (provider_id or "").strip()
    if pid.lower() == "fallback":
        pid = "builtin_free"
    if not pid:
        return
    cleaned_key = (api_key or "").strip()

    if not database_module.is_db_ready():
        # DB 不可用时若已有内存快照，原地更新以保持一致
        with _lock:
            if _is_snapshot_active_locked() and pid in _providers_snapshot:
                _providers_snapshot[pid].api_key = cleaned_key
        return

    session_factory = database_module.async_session()
    async with session_factory() as session:
        try:
            row = (
                await session.execute(select(ModelProvider).where(ModelProvider.id == pid))
            ).scalar_one_or_none()
            if row is None and pid in _BUILTIN_MAP:
                await _seed_builtin_providers(session)
                row = (
                    await session.execute(select(ModelProvider).where(ModelProvider.id == pid))
                ).scalar_one_or_none()
            if row is None:
                logger.warning(f"upsert_provider_api_key: 未知供应商 {pid}，跳过入库")
                return
            row.api_key = cleaned_key
            row.updated_at = datetime.now()
            await session.commit()
            await reload_model_hub(db=session)
        except Exception:
            await session.rollback()
            raise
