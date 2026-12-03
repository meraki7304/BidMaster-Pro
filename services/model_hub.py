"""统一模型供应商池与能力默认路由中心（Model Hub）。

两层架构：
1. ModelProvider（供应商池）：集中维护 API Base、API Key、协议与按能力分类的可用模型，
   同一供应商（如硅基流动）只需配置一次密钥即可同时复用于对话、向量化与 AI 配图。
2. ModelBinding（能力绑定）：为 ``llm`` / ``embedding`` / ``image`` 分别绑定默认供应商与模型。

本模块维护线程安全的只读内存快照，便于同步工厂（``llm_factory``、``knowledge``）及
Skill（``AiImageSkill``）在无需持有 DB 会话的场景下快速读取最新配置；若快照尚未初始化
（如孤立单测或 DB 不可用），自动回退到内置默认供应商预设与空密钥默认绑定。
"""
from __future__ import annotations

import logging
import threading
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any
from urllib.parse import urlparse

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

import services.database as database_module
from core.settings import normalize_custom_headers, normalize_llm_protocol
from services.models import AgentConfig, ModelBinding, ModelProvider

logger = logging.getLogger(__name__)

CAPABILITIES: tuple[str, ...] = ("llm", "embedding", "image")

DEFAULT_LLM_PROVIDER_ID: str = "deepseek"
DEFAULT_LLM_MODEL: str = "deepseek/deepseek-chat"
DEFAULT_LLM_API_BASE: str = "https://api.deepseek.com"
DEFAULT_EMBEDDING_PROVIDER_ID: str = "dashscope"
DEFAULT_EMBEDDING_MODEL: str = "text-embedding-v3"
DEFAULT_EMBEDDING_API_BASE: str = "https://dashscope.aliyuncs.com/compatible-mode/v1"

RETIRED_BUILTIN_PROVIDER_IDS: frozenset[str] = frozenset({
    "google",
    "ollama",
    "builtin_free",
})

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
    capability: str = ""

    @property
    def custom_headers(self) -> dict[str, str]:
        return normalize_custom_headers((self.extra or {}).get("custom_headers"))

    @property
    def configured(self) -> bool:
        if not self.enabled:
            return False
        req_cap = (self.capability or "").strip().lower()
        if req_cap and req_cap not in normalize_capabilities(self.capabilities):
            return False
        return is_provider_configured(
            self.provider_id,
            self.api_base,
            self.api_key,
            self.image_protocol,
            custom_headers=self.custom_headers,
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


def is_provider_configured(
    provider_id: str,
    api_base: str | None,
    api_key: str | None,
    image_protocol: str | None = "",
    custom_headers: dict[str, str] | None = None,
) -> bool:
    cleaned = (api_key or "").strip()
    if cleaned and cleaned.lower() != "sk-placeholder":
        return True
    headers = normalize_custom_headers(custom_headers)
    return any(
        k.lower() in ("authorization", "x-api-key", "api-key") and bool((v or "").strip())
        for k, v in headers.items()
    )


def match_host_to_provider_id(
    api_base: str | None,
    candidates: list[dict[str, Any]] | list[ModelProvider] | None = None,
) -> str | None:
    """按 host 匹配已有供应商（优先内置供应商）。"""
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
        if host == c_host and (c_port is None or port is None or c_port == port):
            return pid
    return None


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
    *,
    capability: str = "",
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
        enabled=bool(rec.enabled),
        is_builtin=rec.is_builtin,
        sort_order=rec.sort_order,
        capability=(capability or "").strip().lower(),
    )


def _merge_binding_config(cap: str, raw: dict[str, Any] | None) -> dict[str, Any]:
    if cap == "image":
        merged = dict(DEFAULT_IMAGE_BINDING_CONFIG)
        if isinstance(raw, dict):
            merged.update(raw)
        return merged
    return dict(raw or {})


# ==================== 未初始化时的内置预设回退 ====================

def _build_fallback_provider_records() -> tuple[dict[str, _ProviderRecord], dict[str, _BindingRecord]]:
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

    bindings = {
        "llm": _BindingRecord("llm", "", "", {}),
        "embedding": _BindingRecord("embedding", "", "", {"protocol": "openai"}),
        "image": _BindingRecord("image", "", "", dict(DEFAULT_IMAGE_BINDING_CONFIG)),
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

    binding = bindings.get(cap)
    if req_pid:
        target_pid = req_pid
    elif binding and binding.provider_id:
        target_pid = binding.provider_id
    else:
        target_pid = ""

    rec = providers.get(target_pid) if target_pid else None
    b_cfg = _merge_binding_config(cap, binding.config if binding else None)

    if rec is None:
        preset = _BUILTIN_MAP.get(target_pid) if target_pid else None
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
                enabled=True,
                is_builtin=True,
                sort_order=preset["sort_order"],
                capability=cap,
            )
        return ResolvedProviderConfig(
            provider_id=target_pid,
            provider_name=target_pid,
            api_base="",
            api_key="",
            llm_protocol="openai",
            image_protocol="",
            model=(model or "").strip(),
            capabilities=[cap],
            extra={},
            binding_config=b_cfg,
            enabled=True,
            is_builtin=False,
            capability=cap,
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

    return _record_to_resolved(rec, model=resolved_model, binding_config=b_cfg, capability=cap)


def resolve_capability(
    capability: str,
    provider_id: str | None = None,
    model: str | None = None,
) -> ResolvedProviderConfig:
    """同步解析某项能力（llm / embedding / image）对应的供应商与模型配置。

    约定：
    - ``provider_id`` 为 ``None`` / ``""`` / ``"default"`` 时使用当前绑定；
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

        resolved = _record_to_resolved(
            rec,
            model=model,
            binding_config=b_cfg,
            capability=cap_filter or "",
        )
        if configured_only and not resolved.configured:
            continue
        results.append(resolved)
    return results


# ==================== 异步初始化 / 重载 / 同步写入 ====================

async def _seed_builtin_providers(db: AsyncSession) -> dict[str, ModelProvider]:
    existing_rows = (await db.execute(select(ModelProvider))).scalars().all()
    provider_map: dict[str, ModelProvider] = {row.id: row for row in existing_rows}

    # 清理已下线的内置供应商（google / ollama / builtin_free）及其悬空引用
    removed_ids: set[str] = set()
    for retired_id in list(RETIRED_BUILTIN_PROVIDER_IDS):
        retired_row = provider_map.get(retired_id)
        if retired_row is not None and bool(retired_row.is_builtin):
            await db.delete(retired_row)
            provider_map.pop(retired_id, None)
            removed_ids.add(retired_id)

    bindings = (await db.execute(select(ModelBinding))).scalars().all()
    for b in bindings:
        if b.provider_id in RETIRED_BUILTIN_PROVIDER_IDS and b.provider_id not in provider_map:
            b.provider_id = ""
            b.model = ""
            b.updated_at = datetime.now()
        if b.capability == "embedding" and isinstance(b.config, dict) and "mode" in b.config:
            cleaned_cfg = {k: v for k, v in b.config.items() if k != "mode"}
            b.config = cleaned_cfg
            b.updated_at = datetime.now()

    agent_rows = (await db.execute(select(AgentConfig))).scalars().all()
    for agent in agent_rows:
        if not isinstance(agent.config, dict):
            continue
        ref_pid = str(agent.config.get("provider_id") or "").strip()
        if ref_pid in RETIRED_BUILTIN_PROVIDER_IDS and ref_pid not in provider_map:
            next_cfg = dict(agent.config)
            next_cfg["provider_id"] = ""
            next_cfg["model"] = ""
            agent.config = next_cfg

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


_LEGACY_DEFAULT_BINDINGS: dict[str, tuple[str, str]] = {
    "llm": (DEFAULT_LLM_PROVIDER_ID, DEFAULT_LLM_MODEL),
    "embedding": (DEFAULT_EMBEDDING_PROVIDER_ID, DEFAULT_EMBEDDING_MODEL),
}


async def _seed_default_bindings(
    db: AsyncSession,
    provider_map: dict[str, ModelProvider],
) -> None:
    """初始化能力绑定记录；未配置供应商密钥时不预设默认供应商与模型。

    同时清理旧版本在未配置凭证时自动写入的占位绑定（deepseek / dashscope），
    已配置过 API Key 或认证头的用户绑定保持不变。
    """
    existing_bindings = {
        b.capability: b
        for b in (await db.execute(select(ModelBinding))).scalars().all()
    }
    mutated = False

    for cap, (legacy_pid, legacy_model) in _LEGACY_DEFAULT_BINDINGS.items():
        row = existing_bindings.get(cap)
        if row is None:
            continue
        if (row.provider_id or "").strip() == legacy_pid and (row.model or "").strip() == legacy_model:
            prov = provider_map.get(legacy_pid)
            configured = bool(
                prov is not None
                and is_provider_configured(
                    prov.id,
                    prov.api_base,
                    prov.api_key,
                    prov.image_protocol,
                    custom_headers=normalize_custom_headers((prov.extra or {}).get("custom_headers")),
                )
            )
            if not configured:
                row.provider_id = ""
                row.model = ""
                row.updated_at = datetime.now()
                mutated = True

    if "llm" not in existing_bindings:
        db.add(
            ModelBinding(
                capability="llm",
                provider_id="",
                model="",
                config={},
            )
        )
        mutated = True

    if "embedding" not in existing_bindings:
        db.add(
            ModelBinding(
                capability="embedding",
                provider_id="",
                model="",
                config={"protocol": "openai"},
            )
        )
        mutated = True

    if "image" not in existing_bindings:
        db.add(
            ModelBinding(
                capability="image",
                provider_id="",
                model="",
                config=dict(DEFAULT_IMAGE_BINDING_CONFIG),
            )
        )
        mutated = True

    if mutated:
        await db.flush()


def _reset_downstream_runtime_caches() -> None:
    """Model Hub 快照刷新后联动清理 LLMGateway 与 Embedder 单例缓存。"""
    try:
        from services.llm_factory import reset_llm_gateway

        reset_llm_gateway()
    except Exception:
        logger.debug("联动重置 LLMGateway 缓存失败", exc_info=True)
    try:
        from services.routers.knowledge import reset_embedder

        reset_embedder()
    except Exception:
        logger.debug("联动重置 Embedder 缓存失败", exc_info=True)


async def reload_model_hub(db: AsyncSession | None = None) -> None:
    """从数据库全量刷新内存快照，并联动清理下游运行时单例缓存。"""
    if db is not None:
        providers = (
            await db.execute(
                select(ModelProvider).order_by(ModelProvider.sort_order, ModelProvider.id)
            )
        ).scalars().all()
        bindings = (await db.execute(select(ModelBinding))).scalars().all()
        _set_snapshot_from_orm(list(providers), list(bindings), from_db=True)
        _reset_downstream_runtime_caches()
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
        _reset_downstream_runtime_caches()


async def init_model_hub(db: AsyncSession | None = None) -> None:
    """初始化内置供应商预设、写入默认能力绑定并加载内存快照。"""
    if db is not None:
        provider_map = await _seed_builtin_providers(db)
        await _seed_default_bindings(db, provider_map)
        await reload_model_hub(db=db)
        return

    if not database_module.is_db_ready():
        logger.warning("数据库未就绪，Model Hub 将使用内置预设回退模式")
        return

    session_factory = database_module.async_session()
    async with session_factory() as session:
        try:
            provider_map = await _seed_builtin_providers(session)
            await _seed_default_bindings(session, provider_map)
            await session.commit()
            await reload_model_hub(db=session)
            logger.info("Model Hub 初始化完成")
        except Exception:
            await session.rollback()
            raise


async def upsert_provider_api_key(provider_id: str, api_key: str) -> None:
    """更新指定供应商的 API Key 并刷新快照（供 /api/ai-image/config 等兼容路由调用）。"""
    pid = (provider_id or "").strip()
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
                provider_map = await _seed_builtin_providers(session)
                await _seed_default_bindings(session, provider_map)
                row = provider_map.get(pid)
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
