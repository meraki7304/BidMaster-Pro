from __future__ import annotations

import os
import re
import time
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import httpx
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from core.rag_engine import Embedder
from core.settings import (
    get_settings,
    merge_http_headers,
    normalize_custom_headers,
    normalize_embedding_protocol,
    normalize_llm_protocol,
    redact_custom_header_secrets,
    reset_settings,
)
from services.database import get_db, is_db_ready
from services.llm_factory import (
    AGENT_KEYS,
    DEFAULT_AGENT_SPECS,
    get_llm_gateway,
    reset_llm_gateway,
)
from services.middleware.rbac_middleware import get_current_user
from services.model_hub import (
    CAPABILITIES,
    DEFAULT_IMAGE_BINDING_CONFIG,
    IMAGE_PROTOCOLS,
    RETIRED_BUILTIN_PROVIDER_IDS,
    init_model_hub,
    is_provider_configured,
    match_host_to_provider_id,
    normalize_capabilities,
    normalize_image_protocol,
    normalize_models_dict,
    reload_model_hub,
    resolve_capability,
)
from services.models import AgentConfig, ModelBinding, ModelProvider
from services.routers.knowledge import reset_embedder

router = APIRouter(dependencies=[Depends(get_current_user)])


# ==================== Agent 模型配置 ====================

class AgentModelConfig(BaseModel):
    name: str
    display_name: str = ""
    description: str = ""
    provider_id: str = ""
    model: str = ""
    temperature: float = 0.7
    max_tokens: int = 4096
    enabled: bool = True


DEFAULT_AGENTS = [dict(item) for item in DEFAULT_AGENT_SPECS]
_DEFAULT_AGENTS_MAP = {item["name"]: item for item in DEFAULT_AGENTS}


@router.get("/agent-models")
async def list_agent_models(db: AsyncSession = Depends(get_db)):
    result = await db.execute(select(AgentConfig).order_by(AgentConfig.name))
    db_agents = result.scalars().all()

    db_map = {a.name: a for a in db_agents}

    agents = []
    for default in DEFAULT_AGENTS:
        agent_name = default["name"]
        if agent_name in db_map:
            cfg = db_map[agent_name].config or {}
            agents.append({
                "name": agent_name,
                "display_name": cfg.get("display_name") or default["display_name"],
                "description": cfg.get("description") or default["description"],
                "provider_id": cfg.get("provider_id", ""),
                "model": cfg.get("model", ""),
                "temperature": cfg.get("temperature", default["temperature"]),
                "max_tokens": cfg.get("max_tokens", default["max_tokens"]),
                "enabled": db_map[agent_name].enabled,
            })
        else:
            agents.append(dict(default))

    return {"agents": agents}


@router.put("/agent-models/{agent_name}")
async def update_agent_model(
    agent_name: str,
    config: AgentModelConfig,
    db: AsyncSession = Depends(get_db),
):
    if agent_name not in AGENT_KEYS:
        raise HTTPException(
            status_code=400,
            detail=f"不支持的 Agent 名称: {agent_name}（合法值: {', '.join(AGENT_KEYS)}）",
        )
    if not (0.0 <= config.temperature <= 2.0):
        raise HTTPException(
            status_code=400,
            detail="temperature 必须在 0 到 2 之间",
        )
    if not (256 <= config.max_tokens <= 65536):
        raise HTTPException(
            status_code=400,
            detail="max_tokens 必须在 256 到 65536 之间",
        )

    pid = (config.provider_id or "").strip()
    if pid.lower() == "default":
        pid = ""
    if pid:
        await _ensure_hub_seeded(db)
        provider = (
            await db.execute(select(ModelProvider).where(ModelProvider.id == pid))
        ).scalar_one_or_none()
        if provider is None:
            raise HTTPException(status_code=400, detail=f"指定的供应商不存在: {pid}")

    result = await db.execute(
        select(AgentConfig).where(AgentConfig.name == agent_name)
    )
    agent = result.scalar_one_or_none()
    default_spec = _DEFAULT_AGENTS_MAP[agent_name]

    config_dict = {
        "display_name": (config.display_name or "").strip() or default_spec["display_name"],
        "description": (config.description or "").strip() or default_spec["description"],
        "provider_id": pid,
        "model": (config.model or "").strip(),
        "temperature": config.temperature,
        "max_tokens": config.max_tokens,
    }

    if agent:
        agent.config = config_dict
        agent.enabled = config.enabled
    else:
        agent = AgentConfig(
            name=agent_name,
            workflow_dsl={},
            skills=[],
            config=config_dict,
            enabled=config.enabled,
        )
        db.add(agent)

    await db.flush()

    return {"success": True, "name": agent_name}


@router.post("/agent-models/reset")
async def reset_agent_models(db: AsyncSession = Depends(get_db)):
    result = await db.execute(select(AgentConfig))
    agents = result.scalars().all()
    for agent in agents:
        agent.config = {}
        agent.enabled = True
    await db.flush()

    return {"success": True, "message": "已重置所有Agent模型配置为默认值"}


# ==================== 协议与历史兼容预设 ====================

PROTOCOLS: list[dict[str, Any]] = [
    {
        "id": "openai",
        "name": "OpenAI Chat Completions (/v1/chat/completions)",
        "endpoint_hint": "/v1/chat/completions",
        "default_base": "https://api.openai.com/v1",
    },
    {
        "id": "openai_responses",
        "name": "OpenAI Responses (/v1/responses)",
        "endpoint_hint": "/v1/responses",
        "default_base": "https://api.openai.com/v1",
    },
    {
        "id": "anthropic",
        "name": "Anthropic Messages (/v1/messages)",
        "endpoint_hint": "/v1/messages",
        "default_base": "https://api.anthropic.com",
    },
]

# 所有云端/API 端点预设均不写死模型列表，统一通过实时接口拉取
LLM_PROVIDERS: list[dict[str, Any]] = [
    {
        "id": "deepseek",
        "name": "DeepSeek",
        "protocol": "openai",
        "api_base": "https://api.deepseek.com",
        "models": [],
    },
    {
        "id": "openai",
        "name": "OpenAI",
        "protocol": "openai_responses",
        "api_base": "https://api.openai.com/v1",
        "models": [],
    },
    {
        "id": "siliconflow",
        "name": "硅基流动",
        "protocol": "openai",
        "api_base": "https://api.siliconflow.cn/v1",
        "models": [],
    },
    {
        "id": "dashscope",
        "name": "阿里百炼",
        "protocol": "openai",
        "api_base": "https://dashscope.aliyuncs.com/compatible-mode/v1",
        "models": [],
    },
    {
        "id": "custom",
        "name": "自定义中转 / 兼容接口",
        "protocol": "openai",
        "api_base": "",
        "models": [],
    },
]

EMBEDDING_PRESETS: list[dict[str, Any]] = [
    {
        "id": "siliconflow",
        "name": "硅基流动",
        "protocol": "openai",
        "api_base": "https://api.siliconflow.cn/v1",
        "models": [],
    },
    {
        "id": "dashscope",
        "name": "阿里百炼",
        "protocol": "openai",
        "api_base": "https://dashscope.aliyuncs.com/compatible-mode/v1",
        "models": [],
    },
    {
        "id": "openai",
        "name": "OpenAI",
        "protocol": "openai",
        "api_base": "https://api.openai.com/v1",
        "models": [],
    },
    {
        "id": "custom",
        "name": "自定义接口",
        "protocol": "openai",
        "api_base": "",
        "models": [],
    },
]

_CAPABILITY_LABELS: dict[str, str] = {
    "llm": "对话大模型",
    "embedding": "知识库向量",
    "image": "AI 配图",
}

_EMBEDDING_KEYWORDS = ("embed", "bge", "gte", "jina", "m3e", "e5", "nomic-embed")
_IMAGE_KEYWORDS = (
    "flux",
    "kolors",
    "dall-e",
    "gpt-image",
    "imagen",
    "seedream",
    "cogview",
    "qwen-image",
    "stable-diffusion",
    "sdxl",
    "sd3",
    "sd-3",
    "wanx",
    "jimeng",
    "ideogram",
    "recraft",
    "hidream",
    "image-generation",
)
_NON_LLM_KEYWORDS = (
    "embedding",
    "embed",
    "rerank",
    "whisper",
    "tts-",
    "bge-",
    "/bge",
) + _IMAGE_KEYWORDS


# ==================== 请求体模型 ====================

class FetchModelsRequest(BaseModel):
    protocol: str = ""
    api_base: str = ""
    api_key: str = ""
    kind: str = "llm"
    provider_id: str = ""


class EmbeddingConfigUpdate(BaseModel):
    protocol: str = ""
    model: str = ""
    api_base: str = ""
    api_key: str = ""
    clear_api_key: bool = False


class EmbeddingTestRequest(BaseModel):
    protocol: str | None = None
    model: str | None = None
    api_base: str | None = None
    api_key: str | None = None


class ModelProviderCreate(BaseModel):
    id: str | None = None
    name: str
    api_base: str = ""
    api_key: str = ""
    llm_protocol: str = "openai"
    image_protocol: str = ""
    capabilities: list[str] = Field(default_factory=lambda: ["llm"])
    models: dict[str, list[str]] | None = None
    enabled: bool = True
    sort_order: int | None = None
    custom_headers: dict[str, str] | None = None
    extra: dict[str, Any] = Field(default_factory=dict)


class ModelProviderUpdate(BaseModel):
    name: str | None = None
    api_base: str | None = None
    api_key: str | None = None
    clear_api_key: bool = False
    llm_protocol: str | None = None
    image_protocol: str | None = None
    capabilities: list[str] | None = None
    models: dict[str, list[str]] | None = None
    enabled: bool | None = None
    sort_order: int | None = None
    custom_headers: dict[str, str] | None = None
    extra: dict[str, Any] | None = None


class ProviderFetchModelsRequest(BaseModel):
    provider_id: str = ""
    api_base: str = ""
    api_key: str = ""
    llm_protocol: str = ""
    kind: str = "all"
    custom_headers: dict[str, str] | None = None


class ProviderTestRequest(BaseModel):
    provider_id: str = ""
    api_base: str = ""
    api_key: str = ""
    llm_protocol: str = ""
    model: str = ""
    custom_headers: dict[str, str] | None = None


class ModelBindingUpdate(BaseModel):
    provider_id: str
    model: str = ""
    config: dict[str, Any] | None = None


class ModelBindingTestRequest(BaseModel):
    capability: str
    provider_id: str | None = None
    model: str | None = None
    api_base: str | None = None
    api_key: str | None = None
    llm_protocol: str | None = None
    image_protocol: str | None = None
    custom_headers: dict[str, str] | None = None


# ==================== 公共工具函数 ====================

def _mask_key(key: str | None) -> str:
    raw = (key or "").strip()
    if not raw:
        return ""
    if len(raw) <= 8:
        return f"{raw[:2]}****" if len(raw) > 2 else "****"
    return f"{raw[:4]}****{raw[-4:]}"


def _extract_host(url: str | None) -> str:
    raw = (url or "").strip()
    if not raw:
        return ""
    parsed = urlparse(raw if "://" in raw else f"http://{raw}")
    return (parsed.hostname or "").lower()


def _is_same_host(candidate_base: str | None, saved_base: str | None) -> bool:
    cand = (candidate_base or "").strip()
    if not cand:
        return True
    saved = (saved_base or "").strip()
    if not saved:
        return False
    cand_host = _extract_host(cand)
    return bool(cand_host) and cand_host == _extract_host(saved)


def _normalize_openai_base(api_base: str) -> str:
    base = (api_base or "").strip().rstrip("/")
    if not base:
        return ""
    if not re.search(r"/v\d+$", base):
        base = f"{base}/v1"
    return base


def _normalize_anthropic_base(api_base: str) -> str:
    base = (api_base or "").strip().rstrip("/")
    if not base:
        return ""
    if base.endswith("/v1"):
        base = base[:-3]
    return base


def _write_env_updates(env_path: Path, updates: dict[str, str]) -> None:
    lines: list[str] = []
    if env_path.exists():
        with open(env_path, "r", encoding="utf-8") as f:
            lines = f.readlines()

    updated_keys: set[str] = set()
    new_lines: list[str] = []
    for line in lines:
        stripped = line.strip()
        if stripped and not stripped.startswith("#") and "=" in stripped:
            key = stripped.partition("=")[0].strip()
            if key in updates:
                if key not in updated_keys:
                    new_lines.append(f"{key}={updates[key]}\n")
                    updated_keys.add(key)
                continue
        new_lines.append(line if line.endswith("\n") else f"{line}\n")

    for key, value in updates.items():
        if key not in updated_keys:
            new_lines.append(f"{key}={value}\n")

    env_path.parent.mkdir(parents=True, exist_ok=True)
    with open(env_path, "w", encoding="utf-8") as f:
        f.writelines(new_lines)

    # 同步进程环境变量：环境变量优先级高于 .env 文件，
    # 不同步会导致 docker/显式 env 场景下热更新永不生效
    for key, value in updates.items():
        os.environ[key] = value


def _extract_model_ids(payload: Any) -> list[str]:
    items: list[Any] = []
    if isinstance(payload, dict):
        if isinstance(payload.get("data"), list):
            items = payload["data"]
        elif isinstance(payload.get("models"), list):
            items = payload["models"]
    elif isinstance(payload, list):
        items = payload

    model_ids: set[str] = set()
    for item in items:
        model_id = ""
        if isinstance(item, str):
            model_id = item.strip()
        elif isinstance(item, dict):
            raw_id = item.get("id")
            raw_name = item.get("name")
            raw_model = item.get("model")
            raw = raw_id or raw_name or raw_model or ""
            if isinstance(raw, str):
                model_id = raw.strip()
                if not raw_id and model_id.startswith("models/"):
                    model_id = model_id[len("models/"):]
        if model_id:
            model_ids.add(model_id)
    return sorted(model_ids)


def classify_models(all_models: list[str]) -> dict[str, list[str]]:
    """按模型 ID 关键词自动归类为 llm / embedding / image 三组。"""
    embedding = [
        m for m in all_models
        if any(kw in m.lower() for kw in _EMBEDDING_KEYWORDS)
        and "rerank" not in m.lower()
    ]
    emb_set = set(embedding)
    image = [
        m for m in all_models
        if m not in emb_set
        and any(kw in m.lower() for kw in _IMAGE_KEYWORDS)
        and "rerank" not in m.lower()
    ]
    llm = [
        m for m in all_models
        if not any(kw in m.lower() for kw in _NON_LLM_KEYWORDS)
    ]
    return {"llm": llm, "embedding": embedding, "image": image}


def _filter_models_by_kind(all_models: list[str], kind: str) -> tuple[list[str], bool]:
    if kind == "embedding":
        matched = [
            m for m in all_models
            if any(kw in m.lower() for kw in _EMBEDDING_KEYWORDS)
            and "rerank" not in m.lower()
        ]
        if matched:
            return matched, True
        return all_models, False

    if kind == "image":
        matched = [
            m for m in all_models
            if any(kw in m.lower() for kw in _IMAGE_KEYWORDS)
            and "rerank" not in m.lower()
        ]
        if matched:
            return matched, True
        return all_models, False

    filtered = [
        m for m in all_models
        if not any(kw in m.lower() for kw in _NON_LLM_KEYWORDS)
    ]
    return filtered, True


def _find_preset(provider_id: str, kind: str) -> dict[str, Any] | None:
    pid = (provider_id or "").strip().lower()
    if not pid:
        return None
    presets = EMBEDDING_PRESETS if kind == "embedding" else LLM_PROVIDERS
    for item in presets:
        if item["id"] == pid:
            return item
    return None


def _resolve_protocol_default_base(protocol: str) -> str:
    for p in PROTOCOLS:
        if p["id"] == protocol:
            return p["default_base"]
    return ""


def _http_error_message(resp: httpx.Response) -> str:
    if resp.status_code in (401, 403):
        return f"鉴权失败（HTTP {resp.status_code}），请检查 API Key 是否有效"
    if resp.status_code == 404:
        return "接口不支持自动拉取模型列表（HTTP 404），请手动输入模型名称"
    body_preview = (resp.text or "").strip()[:160]
    return f"获取模型列表失败（HTTP {resp.status_code}）" + (
        f"：{body_preview}" if body_preview else ""
    )


_PROVIDER_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,62}$")
_RESERVED_PROVIDER_IDS: frozenset[str] = frozenset({"default", "auto", "test", "fetch-models"})


def _has_auth_credential(api_key: str, custom_headers: dict[str, str] | None) -> bool:
    if (api_key or "").strip():
        return True
    headers = normalize_custom_headers(custom_headers)
    return any(k.lower() in ("authorization", "x-api-key", "api-key") for k in headers)


def _merge_provider_extra(
    existing_extra: dict[str, Any] | None,
    incoming_extra: dict[str, Any] | None,
    incoming_headers: dict[str, str] | None,
) -> dict[str, Any]:
    merged = dict(incoming_extra) if incoming_extra is not None else dict(existing_extra or {})
    if incoming_headers is not None:
        cleaned = normalize_custom_headers(incoming_headers)
        if cleaned:
            merged["custom_headers"] = cleaned
        else:
            merged.pop("custom_headers", None)
    elif "custom_headers" in merged:
        cleaned = normalize_custom_headers(merged.get("custom_headers"))
        if cleaned:
            merged["custom_headers"] = cleaned
        else:
            merged.pop("custom_headers", None)
    return merged


def _resolve_effective_custom_headers(
    req_headers: dict[str, str] | None,
    stored_headers: dict[str, str] | None,
    req_base: str | None,
    stored_base: str | None,
) -> dict[str, str]:
    if req_headers is not None:
        return normalize_custom_headers(req_headers)
    if _is_same_host(req_base, stored_base):
        return normalize_custom_headers(stored_headers)
    return {}


def _serialize_provider(p: ModelProvider) -> dict[str, Any]:
    raw_key = (p.api_key or "").strip()
    extra = dict(p.extra or {})
    custom_headers = normalize_custom_headers(extra.get("custom_headers"))
    if custom_headers:
        extra["custom_headers"] = custom_headers
    else:
        extra.pop("custom_headers", None)
    return {
        "id": p.id,
        "name": p.name,
        "api_base": (p.api_base or "").strip(),
        "has_api_key": bool(raw_key),
        "api_key_masked": _mask_key(raw_key),
        "llm_protocol": normalize_llm_protocol(p.llm_protocol),
        "image_protocol": normalize_image_protocol(p.image_protocol),
        "capabilities": normalize_capabilities(p.capabilities),
        "models": normalize_models_dict(p.models),
        "is_builtin": bool(p.is_builtin),
        "enabled": bool(p.enabled),
        "configured": is_provider_configured(
            p.id, p.api_base, raw_key, p.image_protocol, custom_headers=custom_headers
        ),
        "sort_order": int(p.sort_order if p.sort_order is not None else 100),
        "custom_headers": custom_headers,
        "extra": extra,
    }


def _serialize_binding(cap: str, row: ModelBinding | None) -> dict[str, Any]:
    default_cfg = dict(DEFAULT_IMAGE_BINDING_CONFIG) if cap == "image" else {}
    if row is None:
        return {
            "capability": cap,
            "provider_id": "",
            "model": "",
            "config": default_cfg,
        }
    merged_cfg = dict(default_cfg)
    if isinstance(row.config, dict):
        merged_cfg.update(row.config)
    return {
        "capability": cap,
        "provider_id": (row.provider_id or "").strip(),
        "model": (row.model or "").strip(),
        "config": merged_cfg,
    }


def _sanitize_error_text(
    text: str,
    api_key: str = "",
    custom_headers: dict[str, str] | None = None,
) -> str:
    """脱敏异常文本中可能携带的查询参数密钥、明文 API Key 与敏感请求头值。"""
    sanitized = re.sub(r"([?&]key=)[^&\s'\"]+", r"\1***", text or "", flags=re.IGNORECASE)
    cleaned_key = (api_key or "").strip()
    if cleaned_key and len(cleaned_key) >= 4:
        sanitized = sanitized.replace(cleaned_key, "***")
    return redact_custom_header_secrets(sanitized, custom_headers)


async def _probe_remote_models(
    raw_base: str,
    api_key: str,
    protocol: str,
    custom_headers: dict[str, str] | None = None,
) -> tuple[list[str] | None, str, int | None, str, int]:
    """探测远端 /models 接口并返回 (models, error, http_status, endpoint_url, latency_ms)。"""
    t0 = time.perf_counter()
    primary_error = ""
    http_status: int | None = None
    models_url = ""
    try:
        async with httpx.AsyncClient(timeout=12.0) as client:
            if protocol == "anthropic":
                anthropic_base = _normalize_anthropic_base(raw_base)
                models_url = f"{anthropic_base}/v1/models"
                base_headers: dict[str, str] = {"anthropic-version": "2023-06-01"}
                if api_key:
                    base_headers["x-api-key"] = api_key
                headers = merge_http_headers(base_headers, custom_headers)
                try:
                    resp = await client.get(models_url, headers=headers)
                    # 部分兼容中转站要求 Authorization: Bearer，返回 401 时自动兜底重试一次
                    if resp.status_code == 401 and api_key:
                        bearer_headers = merge_http_headers(
                            {
                                "Authorization": f"Bearer {api_key}",
                                "anthropic-version": "2023-06-01",
                            },
                            custom_headers,
                        )
                        resp = await client.get(models_url, headers=bearer_headers)
                    http_status = resp.status_code
                    latency_ms = max(1, int((time.perf_counter() - t0) * 1000))
                    if resp.status_code == 200:
                        return _extract_model_ids(resp.json()), "", http_status, models_url, latency_ms
                    primary_error = _http_error_message(resp)
                except httpx.TimeoutException:
                    primary_error = "请求超时，请检查 API Base 地址与网络连接"
                except httpx.ConnectError:
                    primary_error = "无法连接到模型服务，请检查 API Base 地址或网络连接"
                except Exception as e:
                    primary_error = f"获取模型列表失败: {_sanitize_error_text(str(e), api_key, custom_headers)}"
                latency_ms = max(1, int((time.perf_counter() - t0) * 1000))
                return None, primary_error or "获取模型列表失败", http_status, models_url, latency_ms

            # openai / openai_responses
            normalized_base = _normalize_openai_base(raw_base)
            models_url = f"{normalized_base}/models"
            base_headers = {}
            if api_key:
                base_headers["Authorization"] = f"Bearer {api_key}"
            headers = merge_http_headers(base_headers, custom_headers)

            raw_models: list[str] | None = None
            try:
                resp = await client.get(models_url, headers=headers)
                http_status = resp.status_code
                if resp.status_code == 200:
                    raw_models = _extract_model_ids(resp.json())
                else:
                    primary_error = _http_error_message(resp)
            except httpx.TimeoutException:
                primary_error = "请求超时，请检查 API Base 地址与网络连接"
            except httpx.ConnectError:
                primary_error = "无法连接到模型服务，请检查 API Base 地址或网络连接"
            except Exception as e:
                primary_error = f"获取模型列表失败: {_sanitize_error_text(str(e), api_key, custom_headers)}"

            latency_ms = max(1, int((time.perf_counter() - t0) * 1000))
            if raw_models is None:
                return None, primary_error or "获取模型列表失败", http_status, models_url, latency_ms
            return raw_models, "", http_status, models_url, latency_ms
    except Exception as e:
        latency_ms = max(1, int((time.perf_counter() - t0) * 1000))
        return None, f"获取模型列表失败: {_sanitize_error_text(str(e), api_key, custom_headers)}", http_status, models_url, latency_ms


async def _fetch_remote_model_ids(
    raw_base: str,
    api_key: str,
    protocol: str,
    provider_id: str = "",
    custom_headers: dict[str, str] | None = None,
) -> tuple[list[str] | None, str]:
    """统一拉取远端模型列表（支持 OpenAI / Anthropic 兼容协议）。"""
    raw_models, err, _, _, _ = await _probe_remote_models(
        raw_base=raw_base,
        api_key=api_key,
        protocol=protocol,
        custom_headers=custom_headers,
    )
    return raw_models, err


def _sync_env_for_llm_binding(provider: ModelProvider, model: str) -> None:
    env_path = get_settings().get_env_file_path()
    updates: dict[str, str] = {
        "BMP_LLM_PROTOCOL": normalize_llm_protocol(provider.llm_protocol),
        "BMP_LLM_API_BASE": (provider.api_base or "").strip(),
        "BMP_LLM_API_KEY": (provider.api_key or "").strip(),
    }
    if (model or "").strip():
        updates["BMP_LLM_DEFAULT_MODEL"] = model.strip()
    _write_env_updates(env_path, updates)
    reset_llm_gateway()


def _sync_env_for_embedding_binding(provider: ModelProvider, model: str) -> None:
    env_path = get_settings().get_env_file_path()
    updates: dict[str, str] = {
        "BMP_EMBEDDING_PROTOCOL": "openai",
        "BMP_EMBEDDING_API_BASE": (provider.api_base or "").strip(),
        "BMP_EMBEDDING_API_KEY": (provider.api_key or "").strip(),
    }
    if (model or "").strip():
        updates["BMP_EMBEDDING_MODEL"] = model.strip()
    _write_env_updates(env_path, updates)
    reset_settings()
    reset_embedder()


def _sync_env_for_image_provider(provider: ModelProvider) -> None:
    env_path = get_settings().get_env_file_path()
    key = (provider.api_key or "").strip()
    if provider.id == "volcengine":
        _write_env_updates(env_path, {"VOLCENGINE_API_KEY": key})


async def _ensure_hub_seeded(db: AsyncSession) -> None:
    first = (await db.execute(select(ModelProvider.id).limit(1))).scalar_one_or_none()
    if first is None:
        await init_model_hub(db=db)
        return
    retired = (
        await db.execute(
            select(ModelProvider.id)
            .where(
                ModelProvider.id.in_(list(RETIRED_BUILTIN_PROVIDER_IDS)),
                ModelProvider.is_builtin.is_(True),
            )
            .limit(1)
        )
    ).scalar_one_or_none()
    if retired is not None:
        await init_model_hub(db=db)


# ==================== Model Hub REST API（两层解耦新架构） ====================

@router.get("/model-hub")
async def get_model_hub(db: AsyncSession = Depends(get_db)):
    await _ensure_hub_seeded(db)
    providers = (
        await db.execute(
            select(ModelProvider).order_by(ModelProvider.sort_order, ModelProvider.created_at, ModelProvider.id)
        )
    ).scalars().all()
    binding_rows = {
        b.capability: b for b in (await db.execute(select(ModelBinding))).scalars().all()
    }
    bindings = {cap: _serialize_binding(cap, binding_rows.get(cap)) for cap in CAPABILITIES}
    return {
        "protocols": {
            "llm": PROTOCOLS,
            "image": IMAGE_PROTOCOLS,
        },
        "providers": [_serialize_provider(p) for p in providers],
        "bindings": bindings,
    }


@router.post("/model-providers")
async def create_model_provider(
    req: ModelProviderCreate,
    db: AsyncSession = Depends(get_db),
):
    await _ensure_hub_seeded(db)
    name = (req.name or "").strip()
    if not name:
        raise HTTPException(status_code=400, detail="供应商名称不能为空")

    if req.id is not None and req.id.strip():
        pid = req.id.strip().lower()
        if not _PROVIDER_ID_RE.match(pid):
            raise HTTPException(
                status_code=400,
                detail="供应商标识仅支持小写字母、数字、连字符(-)与下划线(_)，且须以字母或数字开头",
            )
        if pid in _RESERVED_PROVIDER_IDS:
            raise HTTPException(status_code=400, detail=f"供应商标识「{pid}」为系统保留字，请更换其他标识")
    else:
        pid = f"custom-{uuid.uuid4().hex[:8]}"

    exists = (
        await db.execute(select(ModelProvider).where(ModelProvider.id == pid))
    ).scalar_one_or_none()
    if exists is not None:
        raise HTTPException(status_code=400, detail=f"供应商标识「{pid}」已存在，请更换其他标识")

    caps = normalize_capabilities(req.capabilities) or ["llm"]
    llm_proto = normalize_llm_protocol(req.llm_protocol)
    image_proto = normalize_image_protocol(req.image_protocol)
    if "image" in caps and not image_proto:
        image_proto = "openai_image"

    merged_extra = _merge_provider_extra(None, req.extra, req.custom_headers)

    provider = ModelProvider(
        id=pid,
        name=name,
        api_base=(req.api_base or "").strip(),
        api_key=(req.api_key or "").strip(),
        llm_protocol=llm_proto,
        image_protocol=image_proto,
        capabilities=caps,
        models=normalize_models_dict(req.models),
        is_builtin=False,
        enabled=bool(req.enabled),
        sort_order=req.sort_order if req.sort_order is not None else 100,
        extra=merged_extra,
    )
    db.add(provider)
    await db.flush()
    await reload_model_hub(db=db)
    return {"success": True, "provider": _serialize_provider(provider)}


@router.post("/model-providers/test")
async def test_model_provider(
    req: ProviderTestRequest,
    db: AsyncSession = Depends(get_db),
):
    """供应商级连接测试（支持新建草稿与已保存供应商），返回状态与延迟（ms）。"""
    await _ensure_hub_seeded(db)
    provider: ModelProvider | None = None
    pid = (req.provider_id or "").strip()
    if pid:
        provider = (
            await db.execute(select(ModelProvider).where(ModelProvider.id == pid))
        ).scalar_one_or_none()

    req_base = (req.api_base or "").strip()
    stored_base = (provider.api_base or "").strip() if provider else ""
    raw_base = req_base or stored_base
    if not raw_base:
        return {"success": False, "error": "请先填写 API Base URL"}
    if not raw_base.startswith(("http://", "https://")):
        return {"success": False, "error": "API Base 地址无效，请以 http:// 或 https:// 开头"}

    protocol = (
        normalize_llm_protocol(req.llm_protocol)
        if (req.llm_protocol or "").strip()
        else normalize_llm_protocol(provider.llm_protocol if provider else "openai")
    )

    api_key = (req.api_key or "").strip()
    if not api_key and provider and (provider.api_key or "").strip() and _is_same_host(raw_base, stored_base):
        api_key = provider.api_key.strip()

    stored_headers = (provider.extra or {}).get("custom_headers") if provider else None
    custom_headers = _resolve_effective_custom_headers(
        req.custom_headers, stored_headers, req_base, stored_base
    )

    if not _has_auth_credential(api_key, custom_headers):
        return {"success": False, "error": "请先填写 API Key（或在自定义请求头中配置鉴权头）"}

    raw_models, err, http_status, endpoint_url, latency_ms = await _probe_remote_models(
        raw_base=raw_base,
        api_key=api_key,
        protocol=protocol,
        custom_headers=custom_headers,
    )
    if raw_models is not None:
        return {
            "success": True,
            "latency_ms": latency_ms,
            "models_count": len(raw_models),
            "protocol": protocol,
            "endpoint": endpoint_url,
            "message": f"连接成功（发现 {len(raw_models)} 个模型）",
        }

    # 若网关未实现 /models (HTTP 404)，且存在可用模型，则回退发一次轻量对话探测
    fallback_model = (req.model or "").strip()
    if not fallback_model and provider is not None:
        provider_models = normalize_models_dict(provider.models)
        if provider_models.get("llm"):
            fallback_model = provider_models["llm"][0]

    if http_status == 404 and fallback_model:
        from core.llm_gateway import LLMGateway

        t_chat = time.perf_counter()
        try:
            gateway = LLMGateway({
                "protocol": protocol,
                "providers": [{
                    "protocol": protocol,
                    "api_key": api_key,
                    "api_base": raw_base,
                    "custom_headers": custom_headers,
                }],
                "default_model": fallback_model,
                "fallback_models": [],
                "max_retries": 1,
            })
            await gateway.chat(
                messages=[{"role": "user", "content": "ping"}],
                temperature=0.0,
                max_tokens=16,
            )
            chat_latency_ms = max(1, int((time.perf_counter() - t_chat) * 1000))
            return {
                "success": True,
                "latency_ms": chat_latency_ms,
                "protocol": protocol,
                "message": f"接口连通成功（该网关未开放 /models，已通过模型 {fallback_model} 实测）",
            }
        except Exception as e:
            chat_latency_ms = max(1, int((time.perf_counter() - t_chat) * 1000))
            return {
                "success": False,
                "latency_ms": chat_latency_ms,
                "protocol": protocol,
                "error": _sanitize_error_text(str(e), api_key, custom_headers),
            }

    return {
        "success": False,
        "latency_ms": latency_ms,
        "protocol": protocol,
        "endpoint": endpoint_url,
        "error": _sanitize_error_text(err or "连接测试失败", api_key, custom_headers),
    }


@router.post("/model-providers/fetch-models")
async def fetch_draft_provider_models(
    req: ProviderFetchModelsRequest,
    db: AsyncSession = Depends(get_db),
):
    """草稿态/新建态拉取并自动分类模型列表（无需先保存供应商）。"""
    await _ensure_hub_seeded(db)
    provider: ModelProvider | None = None
    pid = (req.provider_id or "").strip()
    if pid:
        provider = (
            await db.execute(select(ModelProvider).where(ModelProvider.id == pid))
        ).scalar_one_or_none()

    empty_models = {"llm": [], "embedding": [], "image": []}
    req_base = (req.api_base or "").strip()
    stored_base = (provider.api_base or "").strip() if provider else ""
    raw_base = req_base or stored_base
    if not raw_base:
        return {
            "success": False,
            "models": empty_models,
            "raw_total": 0,
            "error": "请先填写 API Base 地址后再拉取模型列表",
        }
    if not raw_base.startswith(("http://", "https://")):
        return {
            "success": False,
            "models": empty_models,
            "raw_total": 0,
            "error": "API Base 地址无效，请以 http:// 或 https:// 开头",
        }

    protocol = (
        normalize_llm_protocol(req.llm_protocol)
        if (req.llm_protocol or "").strip()
        else normalize_llm_protocol(provider.llm_protocol if provider else "openai")
    )
    api_key = (req.api_key or "").strip()
    if not api_key and provider and (provider.api_key or "").strip() and _is_same_host(raw_base, stored_base):
        api_key = provider.api_key.strip()

    stored_headers = (provider.extra or {}).get("custom_headers") if provider else None
    custom_headers = _resolve_effective_custom_headers(
        req.custom_headers, stored_headers, req_base, stored_base
    )

    raw_models, err, _, _, latency_ms = await _probe_remote_models(
        raw_base=raw_base,
        api_key=api_key,
        protocol=protocol,
        custom_headers=custom_headers,
    )
    if raw_models is None:
        return {
            "success": False,
            "models": empty_models,
            "raw_total": 0,
            "latency_ms": latency_ms,
            "error": _sanitize_error_text(err or "获取模型列表失败", api_key, custom_headers),
        }

    kind = (req.kind or "all").strip().lower()
    if kind in CAPABILITIES:
        filtered, _ = _filter_models_by_kind(raw_models, kind)
        classified = dict(empty_models)
        classified[kind] = filtered
    else:
        classified = classify_models(raw_models)

    return {
        "success": True,
        "models": classified,
        "raw_total": len(raw_models),
        "latency_ms": latency_ms,
    }


@router.put("/model-providers/{provider_id}")
async def update_model_provider(
    provider_id: str,
    req: ModelProviderUpdate,
    db: AsyncSession = Depends(get_db),
):
    await _ensure_hub_seeded(db)
    provider = (
        await db.execute(select(ModelProvider).where(ModelProvider.id == provider_id))
    ).scalar_one_or_none()
    if provider is None:
        raise HTTPException(status_code=404, detail="供应商不存在")

    if req.name is not None:
        cleaned_name = req.name.strip()
        if not cleaned_name:
            raise HTTPException(status_code=400, detail="供应商名称不能为空")
        provider.name = cleaned_name

    if req.api_base is not None:
        provider.api_base = req.api_base.strip()

    key_changed = False
    if req.clear_api_key:
        provider.api_key = ""
        key_changed = True
    elif req.api_key is not None and req.api_key.strip():
        provider.api_key = req.api_key.strip()
        key_changed = True

    if req.llm_protocol is not None:
        provider.llm_protocol = normalize_llm_protocol(req.llm_protocol)

    if req.image_protocol is not None:
        provider.image_protocol = normalize_image_protocol(req.image_protocol)

    if req.capabilities is not None:
        caps = normalize_capabilities(req.capabilities)
        if not caps:
            raise HTTPException(status_code=400, detail="请至少为供应商选择一项能力")
        provider.capabilities = caps

    if req.models is not None:
        merged_models = normalize_models_dict(provider.models)
        incoming_models = normalize_models_dict(req.models)
        for cap in CAPABILITIES:
            if cap in req.models:
                merged_models[cap] = incoming_models[cap]
        provider.models = merged_models

    if req.enabled is not None:
        provider.enabled = bool(req.enabled)

    if req.sort_order is not None:
        provider.sort_order = int(req.sort_order)

    if req.extra is not None or req.custom_headers is not None:
        provider.extra = _merge_provider_extra(provider.extra, req.extra, req.custom_headers)

    provider.updated_at = datetime.now()
    await db.flush()
    await reload_model_hub(db=db)

    # 若该供应商已被默认绑定为 llm / embedding，同步刷新运行时工厂与 .env
    active_bindings = (
        await db.execute(select(ModelBinding).where(ModelBinding.provider_id == provider_id))
    ).scalars().all()
    bound_caps = {b.capability for b in active_bindings}
    for binding in active_bindings:
        if binding.capability == "llm":
            _sync_env_for_llm_binding(provider, binding.model)
        elif binding.capability == "embedding":
            _sync_env_for_embedding_binding(provider, binding.model)

    # 非默认绑定的供应商变更后也清理网关/向量缓存（避免按 Agent 缓存的独立网关残留旧 Key）
    if "llm" not in bound_caps:
        reset_llm_gateway()
    if "embedding" not in bound_caps:
        reset_embedder()

    if key_changed and provider.id == "volcengine":
        _sync_env_for_image_provider(provider)

    return {"success": True, "provider": _serialize_provider(provider)}


@router.delete("/model-providers/{provider_id}")
async def delete_model_provider(
    provider_id: str,
    db: AsyncSession = Depends(get_db),
):
    await _ensure_hub_seeded(db)
    provider = (
        await db.execute(select(ModelProvider).where(ModelProvider.id == provider_id))
    ).scalar_one_or_none()
    if provider is None:
        raise HTTPException(status_code=404, detail="供应商不存在")

    if provider.is_builtin:
        raise HTTPException(
            status_code=400,
            detail="内置供应商不可删除，如需停用请关闭启用开关",
        )

    used_bindings = (
        await db.execute(select(ModelBinding).where(ModelBinding.provider_id == provider_id))
    ).scalars().all()
    if used_bindings:
        labels = "、".join(
            _CAPABILITY_LABELS.get(b.capability, b.capability) for b in used_bindings
        )
        raise HTTPException(
            status_code=400,
            detail=f"该供应商正被默认「{labels}」绑定使用，请先切换默认绑定后再删除",
        )

    agent_rows = (await db.execute(select(AgentConfig))).scalars().all()
    referencing_agents = [
        (a.config or {}).get("display_name") or a.name
        for a in agent_rows
        if isinstance(a.config, dict) and (a.config.get("provider_id") or "").strip() == provider_id
    ]
    if referencing_agents:
        raise HTTPException(
            status_code=400,
            detail=f"该供应商正被 Agent「{'、'.join(referencing_agents)}」引用，请先切换或清空对应 Agent 的供应商配置后再删除",
        )

    await db.delete(provider)
    await db.flush()
    await reload_model_hub(db=db)
    return {"success": True}


@router.post("/model-providers/{provider_id}/fetch-models")
async def fetch_provider_models(
    provider_id: str,
    req: ProviderFetchModelsRequest,
    db: AsyncSession = Depends(get_db),
):
    await _ensure_hub_seeded(db)
    provider = (
        await db.execute(select(ModelProvider).where(ModelProvider.id == provider_id))
    ).scalar_one_or_none()
    if provider is None:
        raise HTTPException(status_code=404, detail="供应商不存在")

    current_models = normalize_models_dict(provider.models)
    req_base = (req.api_base or "").strip()
    stored_base = (provider.api_base or "").strip()
    raw_base = req_base or stored_base
    if not raw_base:
        return {
            "success": False,
            "models": current_models,
            "raw_total": 0,
            "error": "该供应商未填写 API Base 地址，无法拉取远端模型列表",
        }

    if not raw_base.startswith(("http://", "https://")):
        return {
            "success": False,
            "models": current_models,
            "raw_total": 0,
            "error": "API Base 地址无效，请以 http:// 或 https:// 开头",
        }

    protocol = (
        normalize_llm_protocol(req.llm_protocol)
        if (req.llm_protocol or "").strip()
        else normalize_llm_protocol(provider.llm_protocol)
    )
    api_key = (req.api_key or "").strip()
    if not api_key and (provider.api_key or "").strip() and _is_same_host(raw_base, stored_base):
        api_key = provider.api_key.strip()

    stored_headers = (provider.extra or {}).get("custom_headers")
    custom_headers = _resolve_effective_custom_headers(
        req.custom_headers, stored_headers, req_base, stored_base
    )

    raw_models, err, _, _, latency_ms = await _probe_remote_models(
        raw_base=raw_base,
        api_key=api_key,
        protocol=protocol,
        custom_headers=custom_headers,
    )
    if raw_models is None:
        return {
            "success": False,
            "models": current_models,
            "raw_total": 0,
            "latency_ms": latency_ms,
            "error": _sanitize_error_text(err or "获取模型列表失败", api_key, custom_headers),
        }

    kind = (req.kind or "all").strip().lower()
    if kind in CAPABILITIES:
        filtered, _ = _filter_models_by_kind(raw_models, kind)
        updated_models = dict(current_models)
        updated_models[kind] = filtered
    else:
        updated_models = classify_models(raw_models)

    provider.models = updated_models
    provider.updated_at = datetime.now()
    await db.flush()
    await reload_model_hub(db=db)

    return {
        "success": True,
        "models": updated_models,
        "raw_total": len(raw_models),
        "latency_ms": latency_ms,
    }


@router.put("/model-bindings/{capability}")
async def update_model_binding(
    capability: str,
    req: ModelBindingUpdate,
    db: AsyncSession = Depends(get_db),
):
    cap = (capability or "").strip().lower()
    if cap not in CAPABILITIES:
        raise HTTPException(status_code=400, detail=f"不支持的能力类型: {capability}")

    await _ensure_hub_seeded(db)
    pid = (req.provider_id or "").strip()
    if not pid:
        raise HTTPException(status_code=400, detail="请选择模型供应商")

    provider = (
        await db.execute(select(ModelProvider).where(ModelProvider.id == pid))
    ).scalar_one_or_none()
    if provider is None:
        raise HTTPException(status_code=400, detail=f"指定的供应商不存在: {pid}")
    if not provider.enabled:
        raise HTTPException(status_code=400, detail=f"供应商「{provider.name}」已停用，请先启用后再绑定")

    caps = normalize_capabilities(provider.capabilities)
    if cap not in caps:
        raise HTTPException(
            status_code=400,
            detail=f"供应商「{provider.name}」未启用「{_CAPABILITY_LABELS.get(cap, cap)}」能力",
        )

    model = (req.model or "").strip()
    if cap in ("llm", "embedding") and not model:
        raise HTTPException(status_code=400, detail="模型名称不能为空")

    binding = (
        await db.execute(select(ModelBinding).where(ModelBinding.capability == cap))
    ).scalar_one_or_none()

    merged_config: dict[str, Any] = dict(DEFAULT_IMAGE_BINDING_CONFIG) if cap == "image" else {}
    if binding is not None and isinstance(binding.config, dict):
        merged_config.update(binding.config)
    if isinstance(req.config, dict):
        merged_config.update(req.config)

    if binding is None:
        binding = ModelBinding(
            capability=cap,
            provider_id=provider.id,
            model=model,
            config=merged_config,
        )
        db.add(binding)
    else:
        binding.provider_id = provider.id
        binding.model = model
        binding.config = merged_config
        binding.updated_at = datetime.now()

    await db.flush()
    await reload_model_hub(db=db)

    if cap == "llm":
        _sync_env_for_llm_binding(provider, model)
    elif cap == "embedding":
        _sync_env_for_embedding_binding(provider, model)
    elif cap == "image" and provider.id == "volcengine" and (provider.api_key or "").strip():
        _sync_env_for_image_provider(provider)

    return {
        "success": True,
        "binding": _serialize_binding(cap, binding),
    }


@router.post("/model-bindings/test")
async def test_model_binding(req: ModelBindingTestRequest):
    cap = (req.capability or "").strip().lower()
    if cap not in CAPABILITIES:
        return {"success": False, "error": f"不支持的能力类型: {req.capability}"}

    resolved = resolve_capability(
        cap,
        provider_id=req.provider_id,
        model=req.model,
    )
    req_base = (req.api_base or "").strip()
    effective_base = req_base or resolved.api_base
    effective_key = (req.api_key or "").strip()
    if not effective_key and resolved.api_key and (not req_base or _is_same_host(req_base, resolved.api_base)):
        effective_key = resolved.api_key
    effective_headers = _resolve_effective_custom_headers(
        req.custom_headers, resolved.custom_headers, req_base, resolved.api_base
    )
    effective_model = (req.model or "").strip() or resolved.model
    effective_llm_proto = (
        normalize_llm_protocol(req.llm_protocol)
        if (req.llm_protocol or "").strip()
        else resolved.llm_protocol
    )
    effective_img_proto = (
        normalize_image_protocol(req.image_protocol)
        if (req.image_protocol or "").strip()
        else resolved.image_protocol
    )

    t0 = time.perf_counter()
    try:
        if cap == "llm":
            from core.llm_gateway import LLMGateway

            if not effective_model:
                return {"success": False, "error": "请先选择或填写对话模型名称"}
            if not effective_base:
                return {"success": False, "error": "请先填写 API Base 地址"}
            if not _has_auth_credential(effective_key, effective_headers):
                return {"success": False, "error": "请先为该供应商配置 API Key"}

            gateway = LLMGateway({
                "protocol": effective_llm_proto,
                "providers": [{
                    "protocol": effective_llm_proto,
                    "api_key": effective_key,
                    "api_base": effective_base,
                    "custom_headers": effective_headers,
                }],
                "default_model": effective_model,
                "fallback_models": [],
                "max_retries": 1,
            })
            result = await gateway.chat(
                messages=[{"role": "user", "content": "你好，请回复'连接成功'"}],
                temperature=0.1,
            )
            return {
                "success": True,
                "message": "对话模型连通性测试成功",
                "response": result,
                "protocol": effective_llm_proto,
                "latency_ms": max(1, int((time.perf_counter() - t0) * 1000)),
            }

        if cap == "embedding":
            if not effective_model:
                return {"success": False, "error": "请先选择或填写 Embedding 模型名称"}
            if not effective_base:
                return {"success": False, "error": "请先填写 Embedding API Base 地址"}
            if not _has_auth_credential(effective_key, effective_headers):
                return {"success": False, "error": "请先为该供应商配置 API Key"}

            embedder = Embedder({
                "protocol": "openai",
                "model": effective_model,
                "api_base": _normalize_openai_base(effective_base),
                "api_key": effective_key,
                "custom_headers": effective_headers,
            })
            vectors = await embedder.embed(["招投标知识库向量连通性测试"])
            if not vectors or not vectors[0]:
                return {"success": False, "error": "Embedding 服务返回空向量"}
            dim = len(vectors[0])
            return {
                "success": True,
                "dimension": dim,
                "model": effective_model,
                "protocol": "openai",
                "latency_ms": max(1, int((time.perf_counter() - t0) * 1000)),
                "message": f"向量化成功（维度: {dim}）",
            }

        # cap == "image"
        from core.skill_engine.base import SkillContext
        from services.generate.skills.ai_image_skill import AiImageSkill

        if not resolved.provider_id and not effective_img_proto:
            return {"success": False, "error": "请先选择已配置的 AI 配图供应商"}

        params: dict[str, Any] = {
            "prompt": "Simple clean geometric blue and white icon, minimal flat style",
            "provider_id": resolved.provider_id,
            "provider": resolved.provider_id,
            "model": effective_model,
            "api_base": effective_base,
            "api_key": effective_key,
            "image_protocol": effective_img_proto,
            "image_size": "square",
            "remove_watermark": False,
        }
        if effective_headers:
            params["custom_headers"] = effective_headers
        ctx = SkillContext(project_id="", db=None, llm=None, parameters=params)
        skill_res = await AiImageSkill().safe_execute(ctx)
        if not skill_res.success:
            return {"success": False, "error": skill_res.error or "AI 配图测试失败"}
        data = skill_res.data or {}
        return {
            "success": True,
            "message": "AI 配图测试生成成功",
            "image_url": data.get("image_url", ""),
            "base64": data.get("base64", ""),
            "latency_ms": max(1, int((time.perf_counter() - t0) * 1000)),
        }
    except Exception as e:
        return {"success": False, "error": _sanitize_error_text(str(e), effective_key, effective_headers)}


# ==================== 历史兼容路由（同步更新 model_hub） ====================

async def _sync_legacy_llm_to_hub(
    db: AsyncSession,
    *,
    model: str,
    api_base: str,
    api_key: str,
    protocol: str,
    clear_api_key: bool,
) -> None:
    await _ensure_hub_seeded(db)
    all_providers = (
        await db.execute(
            select(ModelProvider).order_by(ModelProvider.is_builtin.desc(), ModelProvider.sort_order, ModelProvider.id)
        )
    ).scalars().all()
    provider_map = {p.id: p for p in all_providers}

    effective_base = api_base or get_settings().llm_api_base
    matched_pid = match_host_to_provider_id(effective_base, list(all_providers))
    if matched_pid and matched_pid in provider_map:
        provider = provider_map[matched_pid]
    else:
        cid = "custom-llm"
        provider = provider_map.get(cid)
        if provider is None:
            provider = ModelProvider(
                id=cid,
                name="自定义对话供应商",
                api_base=effective_base,
                api_key="",
                llm_protocol=protocol,
                image_protocol="",
                capabilities=["llm"],
                models={"llm": [], "embedding": [], "image": []},
                is_builtin=False,
                enabled=True,
                sort_order=90,
                extra={},
            )
            db.add(provider)

    if effective_base:
        provider.api_base = effective_base
    if protocol:
        provider.llm_protocol = normalize_llm_protocol(protocol)
    if clear_api_key:
        provider.api_key = ""
    elif api_key:
        provider.api_key = api_key
    caps = normalize_capabilities(provider.capabilities)
    if "llm" not in caps:
        caps.append("llm")
        provider.capabilities = caps
    provider.updated_at = datetime.now()

    binding = (
        await db.execute(select(ModelBinding).where(ModelBinding.capability == "llm"))
    ).scalar_one_or_none()
    if binding is None:
        db.add(ModelBinding(capability="llm", provider_id=provider.id, model=model, config={}))
    else:
        binding.provider_id = provider.id
        binding.model = model
        binding.updated_at = datetime.now()

    await db.flush()
    await reload_model_hub(db=db)


async def _sync_legacy_embedding_to_hub(
    db: AsyncSession,
    *,
    model: str,
    api_base: str,
    api_key: str,
    clear_api_key: bool,
) -> None:
    await _ensure_hub_seeded(db)
    all_providers = (
        await db.execute(
            select(ModelProvider).order_by(ModelProvider.is_builtin.desc(), ModelProvider.sort_order, ModelProvider.id)
        )
    ).scalars().all()
    provider_map = {p.id: p for p in all_providers}

    effective_base = api_base or get_settings().embedding_api_base
    matched_pid = match_host_to_provider_id(effective_base, list(all_providers))
    if matched_pid and matched_pid in provider_map:
        provider = provider_map[matched_pid]
    else:
        cid = "custom-embedding"
        provider = provider_map.get(cid)
        if provider is None:
            provider = ModelProvider(
                id=cid,
                name="自定义向量供应商",
                api_base=effective_base,
                api_key="",
                llm_protocol="openai",
                image_protocol="",
                capabilities=["embedding"],
                models={"llm": [], "embedding": [], "image": []},
                is_builtin=False,
                enabled=True,
                sort_order=91,
                extra={},
            )
            db.add(provider)

    if effective_base:
        provider.api_base = effective_base
    if clear_api_key:
        provider.api_key = ""
    elif api_key:
        provider.api_key = api_key
    caps = normalize_capabilities(provider.capabilities)
    if "embedding" not in caps:
        caps.append("embedding")
        provider.capabilities = caps
    provider.updated_at = datetime.now()

    binding = (
        await db.execute(select(ModelBinding).where(ModelBinding.capability == "embedding"))
    ).scalar_one_or_none()
    if binding is None:
        db.add(
            ModelBinding(
                capability="embedding",
                provider_id=provider.id,
                model=model,
                config={"protocol": "openai"},
            )
        )
    else:
        binding.provider_id = provider.id
        binding.model = model
        binding.config = {"protocol": "openai"}
        binding.updated_at = datetime.now()

    await db.flush()
    await reload_model_hub(db=db)


@router.get("/providers")
async def list_providers():
    settings = get_settings()
    resolved = resolve_capability("llm")
    api_key = resolved.api_key
    return {
        "protocols": PROTOCOLS,
        "providers": LLM_PROVIDERS,
        "current": {
            "protocol": resolved.llm_protocol or settings.llm_protocol,
            "model": resolved.model or settings.llm_default_model,
            "api_base": resolved.api_base or settings.llm_api_base,
            "has_api_key": bool(api_key),
            "api_key_masked": _mask_key(api_key),
        },
    }


@router.post("/fetch-models")
async def fetch_models(req: FetchModelsRequest):
    settings = get_settings()
    kind = (req.kind or "llm").strip().lower()
    if kind not in ("llm", "embedding", "image"):
        kind = "llm"

    resolved = resolve_capability(kind, provider_id=req.provider_id or None)
    if kind == "embedding":
        saved_base = resolved.api_base
        saved_key = resolved.api_key
        saved_protocol = settings.embedding_protocol
    elif kind == "image":
        saved_base = resolved.api_base
        saved_key = resolved.api_key
        saved_protocol = resolved.llm_protocol or "openai"
    else:
        saved_base = resolved.api_base
        saved_key = resolved.api_key
        saved_protocol = resolved.llm_protocol or settings.llm_protocol

    preset = _find_preset(req.provider_id, kind) if kind in ("llm", "embedding") else None

    raw_protocol = (req.protocol or "").strip()
    if raw_protocol:
        protocol = (
            normalize_embedding_protocol(raw_protocol)
            if kind == "embedding"
            else normalize_llm_protocol(raw_protocol)
        )
    elif preset:
        protocol = preset["protocol"]
    elif not (req.api_base or "").strip() or _is_same_host(req.api_base, saved_base):
        protocol = saved_protocol
    else:
        protocol = "openai"

    raw_base = (req.api_base or "").strip()
    if not raw_base:
        if preset and preset.get("api_base"):
            raw_base = preset["api_base"]
        elif raw_protocol and protocol != saved_protocol:
            raw_base = _resolve_protocol_default_base(protocol)
        else:
            raw_base = saved_base or _resolve_protocol_default_base(protocol)

    if not raw_base:
        return {
            "success": False,
            "models": [],
            "total": 0,
            "protocol": protocol,
            "error": "请先填写 API Base 地址",
        }

    if not raw_base.startswith(("http://", "https://")):
        return {
            "success": False,
            "models": [],
            "total": 0,
            "protocol": protocol,
            "error": "API Base 地址无效，请以 http:// 或 https:// 开头",
        }

    api_key = (req.api_key or "").strip()
    if not api_key and saved_key and _is_same_host(raw_base, saved_base):
        api_key = saved_key

    raw_models, err = await _fetch_remote_model_ids(
        raw_base=raw_base,
        api_key=api_key,
        protocol=protocol,
        provider_id=req.provider_id,
    )
    if raw_models is None:
        return {
            "success": False,
            "models": [],
            "total": 0,
            "protocol": protocol,
            "error": err or "获取模型列表失败",
        }

    models, filtered = _filter_models_by_kind(raw_models, kind)
    return {
        "success": True,
        "models": models,
        "total": len(models),
        "protocol": protocol,
        "filtered": filtered,
    }


@router.post("/test")
async def test_connection(config: dict):
    try:
        from core.llm_gateway import LLMGateway

        settings = get_settings()
        resolved = resolve_capability("llm")
        saved_base = resolved.api_base
        saved_key = resolved.api_key
        saved_protocol = resolved.llm_protocol or settings.llm_protocol

        model = (config.get("model") or "").strip() or resolved.model or settings.llm_default_model or "deepseek/deepseek-chat"
        raw_api_base = (config.get("api_base") or "").strip()
        api_base = raw_api_base or saved_base
        api_key = (config.get("api_key") or "").strip()
        if not api_key and saved_key and _is_same_host(raw_api_base, saved_base):
            api_key = saved_key

        raw_protocol = (config.get("protocol") or "").strip()
        if raw_protocol:
            protocol = normalize_llm_protocol(raw_protocol)
        elif not raw_api_base or _is_same_host(raw_api_base, saved_base):
            protocol = saved_protocol
        else:
            protocol = "openai"

        gateway = LLMGateway({
            "protocol": protocol,
            "providers": [{"protocol": protocol, "api_key": api_key, "api_base": api_base}],
            "default_model": model,
            "fallback_models": [],
            "max_retries": 1,
        })
        result = await gateway.chat(
            messages=[{"role": "user", "content": "你好，请回复'连接成功'"}],
            temperature=0.1,
        )
        return {"success": True, "response": result, "protocol": protocol}
    except Exception as e:
        return {"success": False, "error": _sanitize_error_text(str(e))}


@router.get("/usage")
async def get_token_usage():
    gateway = get_llm_gateway()
    return gateway.get_token_summary()


@router.put("/default-model")
async def set_default_model(config: dict, db: AsyncSession = Depends(get_db)):
    model = (config.get("model") or "").strip()
    api_key = (config.get("api_key") or "").strip()
    api_base = (config.get("api_base") or "").strip()
    raw_protocol = (config.get("protocol") or "").strip()
    clear_api_key = bool(config.get("clear_api_key", False))

    if not model:
        return {"success": False, "error": "模型不能为空"}

    env_path = get_settings().get_env_file_path()
    updates: dict[str, str] = {"BMP_LLM_DEFAULT_MODEL": model}
    effective_proto = ""
    if raw_protocol:
        effective_proto = normalize_llm_protocol(raw_protocol)
        updates["BMP_LLM_PROTOCOL"] = effective_proto
    if clear_api_key:
        updates["BMP_LLM_API_KEY"] = ""
    elif api_key:
        updates["BMP_LLM_API_KEY"] = api_key
    if api_base:
        updates["BMP_LLM_API_BASE"] = api_base

    _write_env_updates(env_path, updates)
    reset_llm_gateway()

    new_settings = get_settings()
    if db is not None and is_db_ready():
        await _sync_legacy_llm_to_hub(
            db,
            model=model,
            api_base=api_base or new_settings.llm_api_base,
            api_key=api_key,
            protocol=effective_proto or new_settings.llm_protocol,
            clear_api_key=clear_api_key,
        )

    resolved = resolve_capability("llm")
    return {
        "success": True,
        "protocol": resolved.llm_protocol or new_settings.llm_protocol,
        "model": resolved.model or new_settings.llm_default_model,
        "api_base": resolved.api_base or new_settings.llm_api_base,
        "has_api_key": bool(resolved.api_key if (db is not None and is_db_ready()) else new_settings.llm_api_key),
    }


@router.get("/embedding-config")
async def get_embedding_config():
    settings = get_settings()
    resolved = resolve_capability("embedding")
    api_key = resolved.api_key
    return {
        "protocol": settings.embedding_protocol,
        "model": resolved.model or settings.embedding_model,
        "api_base": resolved.api_base or settings.embedding_api_base,
        "has_api_key": bool(api_key),
        "api_key_masked": _mask_key(api_key),
        "presets": EMBEDDING_PRESETS,
    }


@router.put("/embedding-config")
async def update_embedding_config(
    req: EmbeddingConfigUpdate,
    db: AsyncSession = Depends(get_db),
):
    model = (req.model or "").strip()
    if not model:
        return {"success": False, "error": "Embedding 模型不能为空"}

    api_base = (req.api_base or "").strip()
    api_key = (req.api_key or "").strip()
    raw_protocol = (req.protocol or "").strip()

    env_path = get_settings().get_env_file_path()
    updates: dict[str, str] = {
        "BMP_EMBEDDING_MODEL": model,
    }
    if raw_protocol:
        updates["BMP_EMBEDDING_PROTOCOL"] = normalize_embedding_protocol(raw_protocol)
    if api_base:
        updates["BMP_EMBEDDING_API_BASE"] = api_base
    if req.clear_api_key:
        updates["BMP_EMBEDDING_API_KEY"] = ""
    elif api_key:
        updates["BMP_EMBEDDING_API_KEY"] = api_key

    _write_env_updates(env_path, updates)
    reset_settings()
    reset_embedder()

    new_settings = get_settings()
    if db is not None and is_db_ready():
        await _sync_legacy_embedding_to_hub(
            db,
            model=model,
            api_base=api_base or new_settings.embedding_api_base,
            api_key=api_key,
            clear_api_key=req.clear_api_key,
        )

    resolved = resolve_capability("embedding")
    effective_key = resolved.api_key if (db is not None and is_db_ready()) else new_settings.embedding_api_key
    return {
        "success": True,
        "protocol": new_settings.embedding_protocol,
        "model": resolved.model or new_settings.embedding_model,
        "api_base": resolved.api_base or new_settings.embedding_api_base,
        "has_api_key": bool(effective_key),
        "api_key_masked": _mask_key(effective_key),
    }


@router.post("/embedding-test")
async def test_embedding(req: EmbeddingTestRequest):
    try:
        settings = get_settings()
        resolved = resolve_capability("embedding")
        saved_base = resolved.api_base
        saved_key = resolved.api_key

        model = (req.model or resolved.model or settings.embedding_model or "text-embedding-v3").strip()
        raw_api_base = (req.api_base or "").strip()
        api_base = raw_api_base or saved_base
        api_key = (req.api_key or "").strip()

        raw_protocol = (req.protocol or "").strip()
        if raw_protocol:
            protocol = normalize_embedding_protocol(raw_protocol)
        elif not raw_api_base or _is_same_host(raw_api_base, saved_base):
            protocol = settings.embedding_protocol
        else:
            protocol = "openai"

        if not api_key and saved_key and _is_same_host(raw_api_base, saved_base):
            api_key = saved_key

        if not api_base:
            return {"success": False, "error": "请先填写 Embedding API Base 地址"}
        if not api_key:
            return {"success": False, "error": "请先填写 Embedding API Key"}
        effective_base = _normalize_openai_base(api_base)

        embedder = Embedder({
            "protocol": protocol,
            "model": model,
            "api_base": effective_base,
            "api_key": api_key,
        })
        vectors = await embedder.embed(["招投标知识库向量连通性测试"])
        if not vectors or not vectors[0]:
            return {"success": False, "error": "Embedding 服务返回空向量"}

        dim = len(vectors[0])
        return {
            "success": True,
            "dimension": dim,
            "model": model,
            "protocol": protocol,
            "message": f"向量化成功（维度: {dim}）",
        }
    except Exception as e:
        return {"success": False, "error": _sanitize_error_text(str(e))}
