from __future__ import annotations

import os
import re
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import httpx
from fastapi import APIRouter, Depends
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from core.rag_engine import Embedder
from core.settings import (
    get_settings,
    normalize_embedding_mode,
    normalize_embedding_protocol,
    normalize_llm_protocol,
    reset_settings,
)
from services.database import get_db
from services.llm_factory import get_llm_gateway, reset_llm_gateway
from services.middleware.rbac_middleware import get_current_user
from services.models import AgentConfig
from services.routers.knowledge import reset_embedder

router = APIRouter(dependencies=[Depends(get_current_user)])


class AgentModelConfig(BaseModel):
    name: str
    display_name: str = ""
    description: str = ""
    model: str = ""
    temperature: float = 0.7
    max_tokens: int = 4096
    enabled: bool = True


DEFAULT_AGENTS = [
    {
        "name": "interpret",
        "display_name": "招标解读Agent",
        "description": "解读招标文件，提取关键信息、评分标准、资质要求",
        "model": "",
        "temperature": 0.3,
        "max_tokens": 8192,
        "enabled": True,
    },
    {
        "name": "outline",
        "display_name": "大纲生成Agent",
        "description": "根据解读结果生成投标大纲，对齐评分项",
        "model": "",
        "temperature": 0.5,
        "max_tokens": 4096,
        "enabled": True,
    },
    {
        "name": "content",
        "display_name": "内容生成Agent",
        "description": "根据大纲逐章节生成标书内容",
        "model": "",
        "temperature": 0.7,
        "max_tokens": 8192,
        "enabled": True,
    },
    {
        "name": "check",
        "display_name": "质量检查Agent",
        "description": "对生成内容进行合规性、一致性、完整性检查",
        "model": "",
        "temperature": 0.2,
        "max_tokens": 4096,
        "enabled": True,
    },
    {
        "name": "format",
        "display_name": "格式排版Agent",
        "description": "对文档进行格式排版和美化",
        "model": "",
        "temperature": 0.1,
        "max_tokens": 2048,
        "enabled": True,
    },
    {
        "name": "final_check",
        "display_name": "终审Agent",
        "description": "最终全面检查，确保无遗漏",
        "model": "",
        "temperature": 0.1,
        "max_tokens": 4096,
        "enabled": True,
    },
    {
        "name": "export",
        "display_name": "导出Agent",
        "description": "导出最终投标文件",
        "model": "",
        "temperature": 0.0,
        "max_tokens": 2048,
        "enabled": True,
    },
]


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
                "display_name": cfg.get("display_name", default["display_name"]),
                "description": cfg.get("description", default["description"]),
                "model": cfg.get("model", ""),
                "temperature": cfg.get("temperature", default["temperature"]),
                "max_tokens": cfg.get("max_tokens", default["max_tokens"]),
                "enabled": db_map[agent_name].enabled,
            })
        else:
            agents.append(default)

    return {"agents": agents}


@router.put("/agent-models/{agent_name}")
async def update_agent_model(
    agent_name: str,
    config: AgentModelConfig,
    db: AsyncSession = Depends(get_db),
):
    result = await db.execute(
        select(AgentConfig).where(AgentConfig.name == agent_name)
    )
    agent = result.scalar_one_or_none()

    config_dict = {
        "display_name": config.display_name,
        "description": config.description,
        "model": config.model,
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
        "id": "ollama",
        "name": "Ollama (本地)",
        "protocol": "openai",
        "api_base": "http://localhost:11434/v1",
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
        "mode": "api",
        "protocol": "openai",
        "api_base": "https://api.siliconflow.cn/v1",
        "models": [],
    },
    {
        "id": "dashscope",
        "name": "阿里百炼",
        "mode": "api",
        "protocol": "openai",
        "api_base": "https://dashscope.aliyuncs.com/compatible-mode/v1",
        "models": [],
    },
    {
        "id": "openai",
        "name": "OpenAI",
        "mode": "api",
        "protocol": "openai",
        "api_base": "https://api.openai.com/v1",
        "models": [],
    },
    {
        "id": "ollama",
        "name": "Ollama (本地)",
        "mode": "api",
        "protocol": "openai",
        "api_base": "http://localhost:11434/v1",
        "models": [],
    },
    {
        "id": "custom",
        "name": "自定义接口",
        "mode": "api",
        "protocol": "openai",
        "api_base": "",
        "models": [],
    },
]

_EMBEDDING_KEYWORDS = ("embed", "bge", "gte", "jina", "m3e", "e5", "nomic-embed")
_NON_LLM_KEYWORDS = ("embedding", "embed", "rerank", "whisper", "tts-", "dall-e", "bge-", "/bge")


class FetchModelsRequest(BaseModel):
    protocol: str = ""
    api_base: str = ""
    api_key: str = ""
    kind: str = "llm"
    provider_id: str = ""


class EmbeddingConfigUpdate(BaseModel):
    mode: str = "api"
    protocol: str = ""
    model: str = ""
    api_base: str = ""
    api_key: str = ""
    clear_api_key: bool = False


class EmbeddingTestRequest(BaseModel):
    mode: str | None = None
    protocol: str | None = None
    model: str | None = None
    api_base: str | None = None
    api_key: str | None = None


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


def _is_local_host(url: str | None) -> bool:
    return _extract_host(url) in {"localhost", "127.0.0.1", "::1"}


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
            raw = item.get("id") or item.get("name") or item.get("model") or ""
            if isinstance(raw, str):
                model_id = raw.strip()
        if model_id:
            model_ids.add(model_id)
    return sorted(model_ids)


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


@router.get("/providers")
async def list_providers():
    settings = get_settings()
    return {
        "protocols": PROTOCOLS,
        "providers": LLM_PROVIDERS,
        "current": {
            "protocol": settings.llm_protocol,
            "model": settings.llm_default_model,
            "api_base": settings.llm_api_base,
            "has_api_key": bool(settings.llm_api_key),
            "api_key_masked": _mask_key(settings.llm_api_key),
        },
    }


@router.post("/fetch-models")
async def fetch_models(req: FetchModelsRequest):
    settings = get_settings()
    kind = (req.kind or "llm").strip().lower()
    if kind not in ("llm", "embedding"):
        kind = "llm"

    saved_base = settings.embedding_api_base if kind == "embedding" else settings.llm_api_base
    saved_key = settings.embedding_api_key if kind == "embedding" else settings.llm_api_key
    saved_protocol = settings.embedding_protocol if kind == "embedding" else settings.llm_protocol
    preset = _find_preset(req.provider_id, kind)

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

    primary_error = ""

    try:
        async with httpx.AsyncClient(timeout=12.0) as client:
            if protocol == "anthropic":
                anthropic_base = _normalize_anthropic_base(raw_base)
                models_url = f"{anthropic_base}/v1/models"
                headers: dict[str, str] = {"anthropic-version": "2023-06-01"}
                if api_key:
                    headers["x-api-key"] = api_key
                try:
                    resp = await client.get(models_url, headers=headers)
                    # 部分兼容中转站要求 Authorization: Bearer，返回 401 时自动兜底重试一次
                    if resp.status_code == 401 and api_key:
                        bearer_headers = {
                            "Authorization": f"Bearer {api_key}",
                            "anthropic-version": "2023-06-01",
                        }
                        resp = await client.get(models_url, headers=bearer_headers)
                    if resp.status_code == 200:
                        raw_models = _extract_model_ids(resp.json())
                        models, filtered = _filter_models_by_kind(raw_models, kind)
                        return {
                            "success": True,
                            "models": models,
                            "total": len(models),
                            "protocol": protocol,
                            "filtered": filtered,
                        }
                    primary_error = _http_error_message(resp)
                except httpx.TimeoutException:
                    primary_error = "请求超时，请检查 API Base 地址与网络连接"
                except httpx.ConnectError:
                    primary_error = "无法连接到模型服务，请检查 API Base 地址或网络连接"
                except Exception as e:
                    primary_error = f"获取模型列表失败: {e}"

                return {
                    "success": False,
                    "models": [],
                    "total": 0,
                    "protocol": protocol,
                    "error": primary_error or "获取模型列表失败",
                }

            # openai / openai_responses
            normalized_base = _normalize_openai_base(raw_base)
            models_url = f"{normalized_base}/models"
            headers = {}
            if api_key:
                headers["Authorization"] = f"Bearer {api_key}"

            parsed = urlparse(normalized_base)
            is_local_ollama = _is_local_host(normalized_base) and (
                parsed.port == 11434 or (req.provider_id or "").strip().lower() == "ollama"
            )
            ollama_tags_url = f"{parsed.scheme}://{parsed.netloc}/api/tags" if is_local_ollama else ""

            raw_models: list[str] | None = None
            try:
                resp = await client.get(models_url, headers=headers)
                if resp.status_code == 200:
                    extracted = _extract_model_ids(resp.json())
                    if extracted or not ollama_tags_url:
                        raw_models = extracted
                    else:
                        primary_error = "OpenAI 兼容接口返回空模型列表"
                else:
                    primary_error = _http_error_message(resp)
            except httpx.TimeoutException:
                primary_error = "请求超时，请检查 API Base 地址与网络连接"
            except httpx.ConnectError:
                primary_error = "无法连接到模型服务，请检查 API Base 地址或本地服务是否已启动"
            except Exception as e:
                primary_error = f"获取模型列表失败: {e}"

            if raw_models is None and ollama_tags_url:
                try:
                    tags_resp = await client.get(ollama_tags_url)
                    if tags_resp.status_code == 200:
                        raw_models = _extract_model_ids(tags_resp.json())
                except Exception:
                    pass

            if raw_models is None:
                return {
                    "success": False,
                    "models": [],
                    "total": 0,
                    "protocol": protocol,
                    "error": primary_error or "获取模型列表失败",
                }

            models, filtered = _filter_models_by_kind(raw_models, kind)
            return {
                "success": True,
                "models": models,
                "total": len(models),
                "protocol": protocol,
                "filtered": filtered,
            }
    except Exception as e:
        return {
            "success": False,
            "models": [],
            "total": 0,
            "protocol": protocol,
            "error": f"获取模型列表失败: {e}",
        }


@router.post("/test")
async def test_connection(config: dict):
    try:
        from core.llm_gateway import LLMGateway

        settings = get_settings()
        model = (config.get("model") or "").strip() or settings.llm_default_model or "deepseek/deepseek-chat"
        raw_api_base = (config.get("api_base") or "").strip()
        api_base = raw_api_base or settings.llm_api_base
        api_key = (config.get("api_key") or "").strip()
        if not api_key and settings.llm_api_key and _is_same_host(raw_api_base, settings.llm_api_base):
            api_key = settings.llm_api_key

        raw_protocol = (config.get("protocol") or "").strip()
        if raw_protocol:
            protocol = normalize_llm_protocol(raw_protocol)
        elif not raw_api_base or _is_same_host(raw_api_base, settings.llm_api_base):
            protocol = settings.llm_protocol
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
        return {"success": False, "error": str(e)}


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
    if raw_protocol:
        updates["BMP_LLM_PROTOCOL"] = normalize_llm_protocol(raw_protocol)
    if clear_api_key:
        updates["BMP_LLM_API_KEY"] = ""
    elif api_key:
        updates["BMP_LLM_API_KEY"] = api_key
    if api_base:
        updates["BMP_LLM_API_BASE"] = api_base

    _write_env_updates(env_path, updates)
    reset_llm_gateway()

    new_settings = get_settings()
    return {
        "success": True,
        "protocol": new_settings.llm_protocol,
        "model": new_settings.llm_default_model,
        "api_base": new_settings.llm_api_base,
        "has_api_key": bool(new_settings.llm_api_key),
    }


@router.get("/embedding-config")
async def get_embedding_config():
    settings = get_settings()
    return {
        "mode": settings.embedding_mode,
        "protocol": settings.embedding_protocol,
        "model": settings.embedding_model,
        "api_base": settings.embedding_api_base,
        "has_api_key": bool(settings.embedding_api_key),
        "api_key_masked": _mask_key(settings.embedding_api_key),
        "presets": EMBEDDING_PRESETS,
    }


@router.put("/embedding-config")
async def update_embedding_config(req: EmbeddingConfigUpdate):
    mode = normalize_embedding_mode(req.mode)

    model = (req.model or "").strip()
    if not model:
        return {"success": False, "error": "Embedding 模型不能为空"}

    api_base = (req.api_base or "").strip()
    api_key = (req.api_key or "").strip()
    raw_protocol = (req.protocol or "").strip()

    env_path = get_settings().get_env_file_path()
    updates: dict[str, str] = {
        "BMP_EMBEDDING_MODE": mode,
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
    return {
        "success": True,
        "mode": new_settings.embedding_mode,
        "protocol": new_settings.embedding_protocol,
        "model": new_settings.embedding_model,
        "api_base": new_settings.embedding_api_base,
        "has_api_key": bool(new_settings.embedding_api_key),
        "api_key_masked": _mask_key(new_settings.embedding_api_key),
    }


@router.post("/embedding-test")
async def test_embedding(req: EmbeddingTestRequest):
    try:
        settings = get_settings()
        mode = normalize_embedding_mode(req.mode or settings.embedding_mode)

        model = (req.model or settings.embedding_model or "text-embedding-v3").strip()
        raw_api_base = (req.api_base or "").strip()
        api_base = raw_api_base or settings.embedding_api_base
        api_key = (req.api_key or "").strip()

        raw_protocol = (req.protocol or "").strip()
        if raw_protocol:
            protocol = normalize_embedding_protocol(raw_protocol)
        elif not raw_api_base or _is_same_host(raw_api_base, settings.embedding_api_base):
            protocol = settings.embedding_protocol
        else:
            protocol = "openai"

        if not api_key and settings.embedding_api_key and _is_same_host(raw_api_base, settings.embedding_api_base):
            api_key = settings.embedding_api_key

        if not api_base:
            return {"success": False, "error": "请先填写 Embedding API Base 地址"}
        if not _is_local_host(api_base) and not api_key:
            return {"success": False, "error": "请先填写 Embedding API Key"}
        effective_base = _normalize_openai_base(api_base)
        effective_key = api_key or "ollama"

        embedder = Embedder({
            "mode": mode,
            "protocol": protocol,
            "model": model,
            "api_base": effective_base,
            "api_key": effective_key,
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
        return {"success": False, "error": str(e)}
