from __future__ import annotations

import re
import time
import uuid
from datetime import datetime
from typing import Any
from urllib.parse import urlparse

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from core.rag_engine import Embedder
from core.settings import (
    merge_http_headers,
    normalize_custom_headers,
    normalize_embedding_protocol,
    normalize_llm_protocol,
    redact_custom_header_secrets,
)
from core.usage_tracker import clear_usage_stats, get_usage_report
from services.audit import record_audit, record_audit_detached
from services.database import async_session, get_db, is_db_ready
from services.llm_factory import (
    resolve_agent_text,
    AGENT_KEYS,
    DEFAULT_AGENT_SPECS,
    MAX_CONTEXT_WINDOW,
    MAX_CUSTOM_INSTRUCTIONS_LEN,
    MAX_MAX_ITERATIONS,
    MAX_MAX_TOKENS,
    MAX_MEMORY_WINDOW,
    MAX_TOP_P,
    MIN_CONTEXT_WINDOW,
    MIN_MAX_ITERATIONS,
    MIN_MAX_TOKENS,
    MIN_MEMORY_WINDOW,
    MIN_TOP_P,
    get_default_agent_skills,
    get_default_agent_system_prompt,
    get_llm_gateway,
    normalize_skill_names,
    resolve_effective_agent_skills,
)
from services.middleware.rbac_middleware import (
    get_current_user,
    require_any_permission,
    require_permission,
)
from services.model_hub import (
    CAPABILITIES,
    DEFAULT_EMBEDDING_API_BASE,
    DEFAULT_EMBEDDING_MODEL,
    DEFAULT_IMAGE_BINDING_CONFIG,
    DEFAULT_LLM_API_BASE,
    DEFAULT_LLM_MODEL,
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
from services.models import AgentConfig, ModelBinding, ModelProvider, User

router = APIRouter(dependencies=[Depends(get_current_user)])


# ==================== Agent 模型配置 ====================

class AgentModelConfig(BaseModel):
    name: str = ""
    display_name: str | None = None
    description: str | None = None
    provider_id: str | None = None
    model: str | None = None
    temperature: float | None = None
    top_p: float | None = None
    max_tokens: int | None = None
    context_window: int | None = None
    memory_window: int | None = None
    max_iterations: int | None = None
    enable_project_context: bool | None = None
    custom_instructions: str | None = None
    system_prompt: str | None = None
    skills: list[str] | None = None
    enabled: bool | None = None


DEFAULT_AGENTS = [dict(item) for item in DEFAULT_AGENT_SPECS]
_DEFAULT_AGENTS_MAP = {item["name"]: item for item in DEFAULT_AGENTS}


def _serialize_agent_model(
    agent_name: str,
    row: AgentConfig | None,
) -> dict[str, Any]:
    default = _DEFAULT_AGENTS_MAP[agent_name]
    cfg = row.config if (row is not None and isinstance(row.config, dict)) else {}
    default_sys_prompt = get_default_agent_system_prompt(agent_name)
    raw_sys_prompt = str(cfg.get("system_prompt") or "")
    effective_sys_prompt = raw_sys_prompt if raw_sys_prompt.strip() else default_sys_prompt
    skills, default_skills, skills_customized = resolve_effective_agent_skills(agent_name, row)

    raw_top_p = cfg.get("top_p")
    top_p = float(raw_top_p) if raw_top_p is not None else default.get("top_p")
    raw_temp = cfg.get("temperature")
    temperature = float(raw_temp) if raw_temp is not None else float(default["temperature"])
    raw_max_tokens = cfg.get("max_tokens")
    max_tokens = int(raw_max_tokens) if raw_max_tokens is not None else int(default["max_tokens"])
    raw_context_window = cfg.get("context_window")
    context_window = (
        int(raw_context_window)
        if raw_context_window is not None
        else int(default["context_window"])
    )
    raw_memory_window = cfg.get("memory_window")
    memory_window = (
        int(raw_memory_window)
        if raw_memory_window is not None
        else int(default["memory_window"])
    )
    raw_max_iterations = cfg.get("max_iterations")
    max_iterations = (
        int(raw_max_iterations)
        if raw_max_iterations is not None
        else int(default["max_iterations"])
    )
    raw_enable_ctx = cfg.get("enable_project_context")
    enable_project_context = (
        bool(raw_enable_ctx)
        if raw_enable_ctx is not None
        else bool(default["enable_project_context"])
    )
    custom_instructions = str(cfg.get("custom_instructions") or "")
    enabled = bool(row.enabled) if row is not None else bool(default["enabled"])

    return {
        "name": agent_name,
        "display_name": resolve_agent_text(cfg.get("display_name"), default["display_name"]),
        "description": resolve_agent_text(cfg.get("description"), default["description"]),
        "provider_id": str(cfg.get("provider_id") or "").strip(),
        "model": str(cfg.get("model") or "").strip(),
        "temperature": temperature,
        "top_p": top_p,
        "max_tokens": max_tokens,
        "context_window": context_window,
        "memory_window": memory_window,
        "max_iterations": max_iterations,
        "enable_project_context": enable_project_context,
        "custom_instructions": custom_instructions,
        "system_prompt": effective_sys_prompt,
        "default_system_prompt": default_sys_prompt,
        "skills": skills,
        "default_skills": default_skills,
        "skills_customized": skills_customized,
        "enabled": enabled,
    }


@router.get("/agent-models")
async def list_agent_models(db: AsyncSession = Depends(get_db)):
    result = await db.execute(select(AgentConfig).order_by(AgentConfig.name))
    db_agents = result.scalars().all()

    db_map = {a.name: a for a in db_agents}
    agents = [_serialize_agent_model(default["name"], db_map.get(default["name"])) for default in DEFAULT_AGENTS]
    return {"agents": agents}


@router.put("/agent-models/{agent_name}")
async def update_agent_model(
    agent_name: str,
    config: AgentModelConfig,
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_permission("settings.agent")),
):
    if agent_name not in AGENT_KEYS:
        raise HTTPException(
            status_code=400,
            detail=f"不支持的 Agent 名称: {agent_name}（合法值: {', '.join(AGENT_KEYS)}）",
        )

    result = await db.execute(
        select(AgentConfig).where(AgentConfig.name == agent_name)
    )
    agent = result.scalar_one_or_none()
    existing_cfg = dict(agent.config) if (agent is not None and isinstance(agent.config, dict)) else {}
    default_spec = _DEFAULT_AGENTS_MAP[agent_name]
    fields_set = config.model_fields_set

    # 解析并校验各参数（可选字段未传入时保留数据库已有值或回退默认）
    if config.temperature is not None:
        if not (0.0 <= config.temperature <= 2.0):
            raise HTTPException(status_code=400, detail="temperature 必须在 0 到 2 之间")
        temperature = float(config.temperature)
    else:
        raw_t = existing_cfg.get("temperature")
        temperature = float(raw_t) if raw_t is not None else float(default_spec["temperature"])

    if "top_p" in fields_set:
        if config.top_p is not None:
            if not (MIN_TOP_P <= config.top_p <= MAX_TOP_P):
                raise HTTPException(
                    status_code=400,
                    detail=f"top_p 必须在 {MIN_TOP_P} 到 {MAX_TOP_P} 之间",
                )
            top_p: float | None = float(config.top_p)
        else:
            top_p = None
    else:
        raw_tp = existing_cfg.get("top_p")
        top_p = float(raw_tp) if raw_tp is not None else default_spec.get("top_p")

    if config.max_tokens is not None:
        if not (MIN_MAX_TOKENS <= config.max_tokens <= MAX_MAX_TOKENS):
            raise HTTPException(
                status_code=400,
                detail=f"max_tokens 必须在 {MIN_MAX_TOKENS} 到 {MAX_MAX_TOKENS} 之间",
            )
        max_tokens = int(config.max_tokens)
    else:
        raw_mt = existing_cfg.get("max_tokens")
        max_tokens = int(raw_mt) if raw_mt is not None else int(default_spec["max_tokens"])

    if config.context_window is not None:
        if config.context_window != 0 and not (
            MIN_CONTEXT_WINDOW <= config.context_window <= MAX_CONTEXT_WINDOW
        ):
            raise HTTPException(
                status_code=400,
                detail=f"context_window 必须为 0 或在 {MIN_CONTEXT_WINDOW} 到 {MAX_CONTEXT_WINDOW} 之间",
            )
        context_window = int(config.context_window)
    else:
        raw_cw = existing_cfg.get("context_window")
        context_window = int(raw_cw) if raw_cw is not None else int(default_spec["context_window"])

    if config.memory_window is not None:
        if not (MIN_MEMORY_WINDOW <= config.memory_window <= MAX_MEMORY_WINDOW):
            raise HTTPException(
                status_code=400,
                detail=f"memory_window 必须在 {MIN_MEMORY_WINDOW} 到 {MAX_MEMORY_WINDOW} 之间",
            )
        memory_window = int(config.memory_window)
    else:
        raw_mw = existing_cfg.get("memory_window")
        memory_window = int(raw_mw) if raw_mw is not None else int(default_spec["memory_window"])

    if config.max_iterations is not None:
        if not (MIN_MAX_ITERATIONS <= config.max_iterations <= MAX_MAX_ITERATIONS):
            raise HTTPException(
                status_code=400,
                detail=f"max_iterations 必须在 {MIN_MAX_ITERATIONS} 到 {MAX_MAX_ITERATIONS} 之间",
            )
        max_iterations = int(config.max_iterations)
    else:
        raw_mi = existing_cfg.get("max_iterations")
        max_iterations = int(raw_mi) if raw_mi is not None else int(default_spec["max_iterations"])

    if config.enable_project_context is not None:
        enable_project_context = bool(config.enable_project_context)
    else:
        raw_ec = existing_cfg.get("enable_project_context")
        enable_project_context = (
            bool(raw_ec) if raw_ec is not None else bool(default_spec["enable_project_context"])
        )

    if config.custom_instructions is not None:
        if len(config.custom_instructions) > MAX_CUSTOM_INSTRUCTIONS_LEN:
            raise HTTPException(
                status_code=400,
                detail=f"custom_instructions 不能超过 {MAX_CUSTOM_INSTRUCTIONS_LEN} 字符",
            )
        custom_instructions = config.custom_instructions
    else:
        custom_instructions = str(existing_cfg.get("custom_instructions") or "")

    default_sys_prompt = get_default_agent_system_prompt(agent_name)
    if config.system_prompt is not None:
        sp_stripped = config.system_prompt.strip()
        if not sp_stripped or sp_stripped == default_sys_prompt.strip():
            stored_system_prompt = ""
        else:
            stored_system_prompt = sp_stripped
    else:
        stored_system_prompt = str(existing_cfg.get("system_prompt") or "")

    if config.provider_id is not None:
        pid = config.provider_id.strip()
        if pid.lower() == "default":
            pid = ""
    else:
        pid = str(existing_cfg.get("provider_id") or "").strip()
        if pid.lower() == "default":
            pid = ""

    if pid:
        await _ensure_hub_seeded(db)
        provider = (
            await db.execute(select(ModelProvider).where(ModelProvider.id == pid))
        ).scalar_one_or_none()
        if provider is None:
            raise HTTPException(status_code=400, detail=f"指定的平台不存在: {pid}")
        if not provider.enabled:
            raise HTTPException(status_code=400, detail=f"平台「{provider.name}」已停用，请先启用后再绑定")
        if "llm" not in normalize_capabilities(provider.capabilities):
            raise HTTPException(
                status_code=400,
                detail=f"平台「{provider.name}」未启用「{_CAPABILITY_LABELS['llm']}」能力",
            )

    if config.model is not None:
        model_val = config.model.strip()
    else:
        model_val = str(existing_cfg.get("model") or "").strip()

    if config.display_name is not None:
        display_name = resolve_agent_text(config.display_name, default_spec["display_name"])
    else:
        display_name = resolve_agent_text(existing_cfg.get("display_name"), default_spec["display_name"])

    if config.description is not None:
        description = resolve_agent_text(config.description, default_spec["description"])
    else:
        description = resolve_agent_text(existing_cfg.get("description"), default_spec["description"])

    if config.enabled is not None:
        enabled_val = bool(config.enabled)
    elif agent is not None:
        enabled_val = bool(agent.enabled)
    else:
        enabled_val = bool(default_spec["enabled"])

    if config.skills is not None:
        from core.skill_engine.registry import SkillRegistry

        skill_reg = SkillRegistry.instance()
        if not skill_reg.list_all():
            try:
                from services.skill_bootstrap import register_builtin_skills

                register_builtin_skills()
            except Exception:
                pass
        cleaned_skills = normalize_skill_names(config.skills)
        if skill_reg.list_all():
            cleaned_skills = [s for s in cleaned_skills if skill_reg.has(s)]
        default_skills = get_default_agent_skills(agent_name)
        skills_customized = bool(cleaned_skills != default_skills)
        stored_skills = list(cleaned_skills)
    else:
        stored_skills = list(agent.skills) if (agent is not None and isinstance(agent.skills, list)) else []
        skills_customized = bool(existing_cfg.get("skills_customized", False))

    config_dict = {
        "display_name": display_name,
        "description": description,
        "provider_id": pid,
        "model": model_val,
        "temperature": temperature,
        "top_p": top_p,
        "max_tokens": max_tokens,
        "context_window": context_window,
        "memory_window": memory_window,
        "max_iterations": max_iterations,
        "enable_project_context": enable_project_context,
        "custom_instructions": custom_instructions,
        "system_prompt": stored_system_prompt,
        "skills_customized": skills_customized,
    }

    if agent:
        agent.config = config_dict
        agent.skills = stored_skills
        agent.enabled = enabled_val
    else:
        agent = AgentConfig(
            name=agent_name,
            workflow_dsl={},
            skills=stored_skills,
            config=config_dict,
            enabled=enabled_val,
        )
        db.add(agent)

    await record_audit(
        db,
        actor=current_user,
        request=request,
        category="llm_config",
        action="llm.agent.update",
        target_type="agent",
        target_id=agent_name,
        target_name=display_name,
        result="success",
        detail={
            "provider_id": pid,
            "model": model_val,
            "enabled": enabled_val,
            "temperature": temperature,
            "max_tokens": max_tokens,
        },
    )
    await db.flush()

    return {
        "success": True,
        "name": agent_name,
        "agent": _serialize_agent_model(agent_name, agent),
    }


@router.post("/agent-models/reset")
async def reset_agent_models(
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_permission("settings.agent")),
):
    result = await db.execute(select(AgentConfig))
    agents = result.scalars().all()
    for agent in agents:
        agent.config = {}
        agent.skills = []
        agent.enabled = True
    await record_audit(
        db,
        actor=current_user,
        request=request,
        category="llm_config",
        action="llm.agent.reset",
        target_type="agent",
        target_id="*",
        target_name="全部智能体配置",
        result="success",
        detail={"reset_count": len(agents)},
    )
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
    "llm": "对话模型",
    "embedding": "检索模型",
    "image": "配图模型",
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
_SENSITIVE_HEADER_KEYWORDS: tuple[str, ...] = (
    "auth",
    "key",
    "token",
    "secret",
    "cookie",
    "pass",
)
_AUTH_HEADER_SCHEMES: frozenset[str] = frozenset({"bearer", "basic", "token", "apikey", "digest"})


def _is_sensitive_header_key(key: str) -> bool:
    low = (key or "").strip().lower()
    return any(kw in low for kw in _SENSITIVE_HEADER_KEYWORDS)


def _mask_header_value(val: str) -> str:
    raw = (val or "").strip()
    if not raw:
        return ""
    parts = raw.split(None, 1)
    if len(parts) == 2 and parts[0].lower() in _AUTH_HEADER_SCHEMES:
        return f"{parts[0]} {_mask_key(parts[1])}"
    return _mask_key(raw)


def _is_masked_header_value(val: str) -> bool:
    return "****" in (val or "")


def _mask_custom_headers(headers: dict[str, str] | None) -> dict[str, str]:
    normalized = normalize_custom_headers(headers)
    masked: dict[str, str] = {}
    for key, val in normalized.items():
        masked[key] = _mask_header_value(val) if _is_sensitive_header_key(key) else val
    return masked


def _restore_masked_custom_headers(
    incoming_headers: dict[str, str] | None,
    existing_headers: dict[str, str] | None,
) -> dict[str, str]:
    """当提交的敏感自定义请求头值为未改动的脱敏掩码时，自动保留原真实 Header 值。"""
    cleaned_incoming = normalize_custom_headers(incoming_headers)
    if not cleaned_incoming:
        return {}
    cleaned_existing = normalize_custom_headers(existing_headers)
    existing_by_lower = {k.lower(): v for k, v in cleaned_existing.items()}

    restored: dict[str, str] = {}
    for key, val in cleaned_incoming.items():
        old_val = existing_by_lower.get(key.lower())
        if (
            old_val is not None
            and _is_sensitive_header_key(key)
            and (val == _mask_header_value(old_val) or _is_masked_header_value(val))
        ):
            restored[key] = old_val
        else:
            restored[key] = val
    return restored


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
    existing_headers = normalize_custom_headers((existing_extra or {}).get("custom_headers"))
    merged = dict(incoming_extra) if incoming_extra is not None else dict(existing_extra or {})
    if incoming_headers is not None:
        cleaned = _restore_masked_custom_headers(incoming_headers, existing_headers)
        if cleaned:
            merged["custom_headers"] = cleaned
        else:
            merged.pop("custom_headers", None)
    elif "custom_headers" in merged:
        cleaned = _restore_masked_custom_headers(merged.get("custom_headers"), existing_headers)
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
    same_host = _is_same_host(req_base, stored_base)
    if req_headers is not None:
        if same_host:
            return _restore_masked_custom_headers(req_headers, stored_headers)
        return {
            k: v
            for k, v in normalize_custom_headers(req_headers).items()
            if not (_is_sensitive_header_key(k) and _is_masked_header_value(v))
        }
    if same_host:
        return normalize_custom_headers(stored_headers)
    return {}


def _serialize_provider(p: ModelProvider) -> dict[str, Any]:
    raw_key = (p.api_key or "").strip()
    extra = dict(p.extra or {})
    raw_custom_headers = normalize_custom_headers(extra.get("custom_headers"))
    masked_headers = _mask_custom_headers(raw_custom_headers)
    if masked_headers:
        extra["custom_headers"] = dict(masked_headers)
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
            p.id, p.api_base, raw_key, p.image_protocol, custom_headers=raw_custom_headers
        ),
        "sort_order": int(p.sort_order if p.sort_order is not None else 100),
        "custom_headers": masked_headers,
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

@router.get("/model-hub", dependencies=[Depends(require_permission("settings.llm"))])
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
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_permission("settings.llm")),
):
    await _ensure_hub_seeded(db)
    name = (req.name or "").strip()
    if not name:
        raise HTTPException(status_code=400, detail="平台名称不能为空")

    if req.id is not None and req.id.strip():
        pid = req.id.strip().lower()
        if not _PROVIDER_ID_RE.match(pid):
            raise HTTPException(
                status_code=400,
                detail="平台标识仅支持小写字母、数字、连字符(-)与下划线(_)，且须以字母或数字开头",
            )
        if pid in _RESERVED_PROVIDER_IDS:
            raise HTTPException(status_code=400, detail=f"平台标识「{pid}」为系统保留字，请更换其他标识")
    else:
        pid = f"custom-{uuid.uuid4().hex[:8]}"

    exists = (
        await db.execute(select(ModelProvider).where(ModelProvider.id == pid))
    ).scalar_one_or_none()
    if exists is not None:
        raise HTTPException(status_code=400, detail=f"平台标识「{pid}」已存在，请更换其他标识")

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
    await record_audit(
        db,
        actor=current_user,
        request=request,
        category="llm_config",
        action="llm.provider.create",
        target_type="model_provider",
        target_id=pid,
        target_name=name,
        result="success",
        detail={
            "api_base": provider.api_base,
            "llm_protocol": llm_proto,
            "capabilities": caps,
            "enabled": bool(provider.enabled),
        },
    )
    await db.flush()
    await reload_model_hub(db=db)
    return {"success": True, "provider": _serialize_provider(provider)}


@router.post("/model-providers/test", dependencies=[Depends(require_permission("settings.llm"))])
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
                "provider_id": provider.id if provider is not None else "",
                "provider_name": provider.name if provider is not None else "",
                "providers": [{
                    "protocol": protocol,
                    "provider_id": provider.id if provider is not None else "",
                    "provider_name": provider.name if provider is not None else "",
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


@router.post("/model-providers/fetch-models", dependencies=[Depends(require_permission("settings.llm"))])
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


async def _find_provider_references(
    db: AsyncSession,
    provider_id: str,
) -> tuple[list[ModelBinding], list[str]]:
    """查询指定供应商当前被哪些默认能力绑定与智能体引用。"""
    used_bindings = list(
        (
            await db.execute(select(ModelBinding).where(ModelBinding.provider_id == provider_id))
        ).scalars().all()
    )
    agent_rows = (await db.execute(select(AgentConfig))).scalars().all()
    referencing_agents = [
        (a.config or {}).get("display_name") or a.name
        for a in agent_rows
        if isinstance(a.config, dict) and (a.config.get("provider_id") or "").strip() == provider_id
    ]
    return used_bindings, referencing_agents


@router.put("/model-providers/{provider_id}")
async def update_model_provider(
    provider_id: str,
    req: ModelProviderUpdate,
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_permission("settings.llm")),
):
    await _ensure_hub_seeded(db)
    provider = (
        await db.execute(select(ModelProvider).where(ModelProvider.id == provider_id))
    ).scalar_one_or_none()
    if provider is None:
        raise HTTPException(status_code=404, detail="平台不存在")

    # 校验前置条件：停用供应商或移除能力时若仍被默认绑定 / 智能体引用，拦截并给出清晰提示（与 delete_model_provider 对齐）
    next_caps: list[str] | None = None
    if req.capabilities is not None:
        next_caps = normalize_capabilities(req.capabilities)
        if not next_caps:
            raise HTTPException(status_code=400, detail="请至少为平台选择一项能力")

    will_disable = req.enabled is False
    if will_disable or next_caps is not None:
        used_bindings, referencing_agents = await _find_provider_references(db, provider_id)
        if will_disable:
            if used_bindings:
                labels = "、".join(
                    _CAPABILITY_LABELS.get(b.capability, b.capability) for b in used_bindings
                )
                raise HTTPException(
                    status_code=400,
                    detail=f"该平台正被默认「{labels}」绑定使用，请先切换默认绑定后再停用",
                )
            if referencing_agents:
                raise HTTPException(
                    status_code=400,
                    detail=f"该平台正被智能体「{'、'.join(referencing_agents)}」引用，请先切换或清空对应智能体的平台配置后再停用",
                )
        if next_caps is not None:
            removed_bindings = [b for b in used_bindings if b.capability not in next_caps]
            if removed_bindings:
                labels = "、".join(
                    _CAPABILITY_LABELS.get(b.capability, b.capability) for b in removed_bindings
                )
                raise HTTPException(
                    status_code=400,
                    detail=f"该平台正被默认「{labels}」绑定使用，请先切换默认绑定后再移除对应能力",
                )
            if "llm" not in next_caps and referencing_agents:
                raise HTTPException(
                    status_code=400,
                    detail=f"该平台正被智能体「{'、'.join(referencing_agents)}」引用，请先切换或清空对应智能体的平台配置后再移除对话模型能力",
                )

    if req.name is not None:
        cleaned_name = req.name.strip()
        if not cleaned_name:
            raise HTTPException(status_code=400, detail="平台名称不能为空")
        provider.name = cleaned_name

    if req.api_base is not None:
        provider.api_base = req.api_base.strip()

    if req.clear_api_key:
        provider.api_key = ""
    elif req.api_key is not None and req.api_key.strip():
        provider.api_key = req.api_key.strip()

    if req.llm_protocol is not None:
        provider.llm_protocol = normalize_llm_protocol(req.llm_protocol)

    if req.image_protocol is not None:
        provider.image_protocol = normalize_image_protocol(req.image_protocol)

    if next_caps is not None:
        provider.capabilities = next_caps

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
    await record_audit(
        db,
        actor=current_user,
        request=request,
        category="llm_config",
        action="llm.provider.update",
        target_type="model_provider",
        target_id=str(provider.id),
        target_name=provider.name or "",
        result="success",
        detail={
            "api_base": provider.api_base,
            "llm_protocol": provider.llm_protocol,
            "capabilities": provider.capabilities,
            "enabled": bool(provider.enabled),
            "api_key_updated": bool(req.clear_api_key or (req.api_key and req.api_key.strip())),
        },
    )
    await db.flush()
    await reload_model_hub(db=db)

    return {"success": True, "provider": _serialize_provider(provider)}


@router.delete("/model-providers/{provider_id}")
async def delete_model_provider(
    provider_id: str,
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_permission("settings.llm")),
):
    await _ensure_hub_seeded(db)
    provider = (
        await db.execute(select(ModelProvider).where(ModelProvider.id == provider_id))
    ).scalar_one_or_none()
    if provider is None:
        raise HTTPException(status_code=404, detail="平台不存在")

    if provider.is_builtin:
        raise HTTPException(
            status_code=400,
            detail="内置平台不可删除，如需停用请关闭启用开关",
        )

    used_bindings, referencing_agents = await _find_provider_references(db, provider_id)
    if used_bindings:
        labels = "、".join(
            _CAPABILITY_LABELS.get(b.capability, b.capability) for b in used_bindings
        )
        raise HTTPException(
            status_code=400,
            detail=f"该平台正被默认「{labels}」绑定使用，请先切换默认绑定后再删除",
        )

    if referencing_agents:
        raise HTTPException(
            status_code=400,
            detail=f"该平台正被智能体「{'、'.join(referencing_agents)}」引用，请先切换或清空对应智能体的平台配置后再删除",
        )

    provider_name = provider.name or ""
    await db.delete(provider)
    await record_audit(
        db,
        actor=current_user,
        request=request,
        category="llm_config",
        action="llm.provider.delete",
        target_type="model_provider",
        target_id=str(provider_id),
        target_name=provider_name,
        result="success",
        detail={"provider_id": str(provider_id), "name": provider_name},
    )
    await db.flush()
    await reload_model_hub(db=db)
    return {"success": True}


@router.post("/model-providers/{provider_id}/fetch-models", dependencies=[Depends(require_permission("settings.llm"))])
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
        raise HTTPException(status_code=404, detail="平台不存在")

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
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_permission("settings.llm")),
):
    cap = (capability or "").strip().lower()
    if cap not in CAPABILITIES:
        raise HTTPException(status_code=400, detail=f"不支持的能力类型: {capability}")

    await _ensure_hub_seeded(db)
    pid = (req.provider_id or "").strip()
    if not pid:
        raise HTTPException(status_code=400, detail="请选择模型平台")

    provider = (
        await db.execute(select(ModelProvider).where(ModelProvider.id == pid))
    ).scalar_one_or_none()
    if provider is None:
        raise HTTPException(status_code=400, detail=f"指定的平台不存在: {pid}")
    if not provider.enabled:
        raise HTTPException(status_code=400, detail=f"平台「{provider.name}」已停用，请先启用后再绑定")

    caps = normalize_capabilities(provider.capabilities)
    if cap not in caps:
        raise HTTPException(
            status_code=400,
            detail=f"平台「{provider.name}」未启用「{_CAPABILITY_LABELS.get(cap, cap)}」能力",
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

    await record_audit(
        db,
        actor=current_user,
        request=request,
        category="llm_config",
        action="llm.binding.update",
        target_type="model_binding",
        target_id=cap,
        target_name=_CAPABILITY_LABELS.get(cap, cap),
        result="success",
        detail={
            "capability": cap,
            "provider_id": provider.id,
            "provider_name": provider.name,
            "model": model,
        },
    )
    await db.flush()
    await reload_model_hub(db=db)

    return {
        "success": True,
        "binding": _serialize_binding(cap, binding),
    }


@router.post("/model-bindings/test", dependencies=[Depends(require_permission("settings.llm"))])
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
                "provider_id": resolved.provider_id,
                "provider_name": resolved.provider_name,
                "providers": [{
                    "protocol": effective_llm_proto,
                    "provider_id": resolved.provider_id,
                    "provider_name": resolved.provider_name,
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
                max_tokens=32,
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

            emb_protocol = normalize_embedding_protocol(
                resolved.binding_config.get("protocol")
                if isinstance(resolved.binding_config, dict)
                else "openai"
            )
            embedder = Embedder({
                "protocol": emb_protocol,
                "model": effective_model,
                "api_base": _normalize_openai_base(effective_base),
                "api_key": effective_key,
                "custom_headers": effective_headers,
                "provider_id": resolved.provider_id,
                "provider_name": resolved.provider_name,
            })
            vectors = await embedder.embed(["招投标知识库向量连通性测试"])
            if not vectors or not vectors[0]:
                return {"success": False, "error": "Embedding 服务返回空向量"}
            dim = len(vectors[0])
            return {
                "success": True,
                "dimension": dim,
                "model": effective_model,
                "protocol": emb_protocol,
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

    binding = (
        await db.execute(select(ModelBinding).where(ModelBinding.capability == "llm"))
    ).scalar_one_or_none()
    current_provider = (
        provider_map.get(binding.provider_id)
        if binding is not None and binding.provider_id
        else None
    )

    cleaned_base = (api_base or "").strip()
    if not cleaned_base and current_provider is not None:
        provider = current_provider
        effective_base = (current_provider.api_base or "").strip() or DEFAULT_LLM_API_BASE
    else:
        effective_base = cleaned_base or DEFAULT_LLM_API_BASE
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
                    llm_protocol=normalize_llm_protocol(protocol) if protocol else "openai",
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

    if binding is None:
        db.add(ModelBinding(capability="llm", provider_id=provider.id, model=model, config={}))
    else:
        binding.provider_id = provider.id
        binding.model = model
        binding.updated_at = datetime.now()

    await db.flush()
    await db.commit()
    await reload_model_hub(db=db)


async def _sync_legacy_embedding_to_hub(
    db: AsyncSession,
    *,
    model: str,
    api_base: str,
    api_key: str,
    clear_api_key: bool,
    protocol: str = "openai",
) -> None:
    await _ensure_hub_seeded(db)
    all_providers = (
        await db.execute(
            select(ModelProvider).order_by(ModelProvider.is_builtin.desc(), ModelProvider.sort_order, ModelProvider.id)
        )
    ).scalars().all()
    provider_map = {p.id: p for p in all_providers}

    binding = (
        await db.execute(select(ModelBinding).where(ModelBinding.capability == "embedding"))
    ).scalar_one_or_none()
    current_provider = (
        provider_map.get(binding.provider_id)
        if binding is not None and binding.provider_id
        else None
    )

    cleaned_base = (api_base or "").strip()
    if not cleaned_base and current_provider is not None:
        provider = current_provider
        effective_base = (current_provider.api_base or "").strip() or DEFAULT_EMBEDDING_API_BASE
    else:
        effective_base = cleaned_base or DEFAULT_EMBEDDING_API_BASE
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

    norm_proto = normalize_embedding_protocol(protocol)
    if binding is None:
        db.add(
            ModelBinding(
                capability="embedding",
                provider_id=provider.id,
                model=model,
                config={"protocol": norm_proto},
            )
        )
    else:
        binding.provider_id = provider.id
        binding.model = model
        binding.config = {"protocol": norm_proto}
        binding.updated_at = datetime.now()

    await db.flush()
    await db.commit()
    await reload_model_hub(db=db)


@router.get("/providers")
async def list_providers():
    resolved = resolve_capability("llm")
    api_key = resolved.api_key
    return {
        "protocols": PROTOCOLS,
        "providers": LLM_PROVIDERS,
        "current": {
            "protocol": normalize_llm_protocol(resolved.llm_protocol),
            "model": resolved.model or DEFAULT_LLM_MODEL,
            "api_base": resolved.api_base or DEFAULT_LLM_API_BASE,
            "has_api_key": bool(api_key),
            "api_key_masked": _mask_key(api_key),
        },
    }


@router.post("/fetch-models", dependencies=[Depends(require_permission("settings.llm"))])
async def fetch_models(req: FetchModelsRequest):
    kind = (req.kind or "llm").strip().lower()
    if kind not in ("llm", "embedding", "image"):
        kind = "llm"

    resolved = resolve_capability(kind, provider_id=req.provider_id or None)
    if kind == "embedding":
        saved_base = resolved.api_base
        saved_key = resolved.api_key
        saved_protocol = normalize_embedding_protocol(
            resolved.binding_config.get("protocol")
            if isinstance(resolved.binding_config, dict)
            else "openai"
        )
    elif kind == "image":
        saved_base = resolved.api_base
        saved_key = resolved.api_key
        saved_protocol = resolved.llm_protocol or "openai"
    else:
        saved_base = resolved.api_base
        saved_key = resolved.api_key
        saved_protocol = normalize_llm_protocol(resolved.llm_protocol)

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


@router.post("/test", dependencies=[Depends(require_permission("settings.llm"))])
async def test_connection(config: dict):
    try:
        from core.llm_gateway import LLMGateway

        resolved = resolve_capability("llm")
        saved_base = resolved.api_base
        saved_key = resolved.api_key
        saved_protocol = normalize_llm_protocol(resolved.llm_protocol)

        model = (config.get("model") or "").strip() or resolved.model or DEFAULT_LLM_MODEL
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

        same_host = not raw_api_base or _is_same_host(raw_api_base, saved_base)
        gateway = LLMGateway({
            "protocol": protocol,
            "provider_id": resolved.provider_id if same_host else "",
            "provider_name": resolved.provider_name if same_host else "",
            "providers": [{
                "protocol": protocol,
                "provider_id": resolved.provider_id if same_host else "",
                "provider_name": resolved.provider_name if same_host else "",
                "api_key": api_key,
                "api_base": api_base,
            }],
            "default_model": model,
            "fallback_models": [],
            "max_retries": 1,
        })
        result = await gateway.chat(
            messages=[{"role": "user", "content": "你好，请回复'连接成功'"}],
            temperature=0.1,
            max_tokens=32,
        )
        return {"success": True, "response": result, "protocol": protocol}
    except Exception as e:
        return {"success": False, "error": _sanitize_error_text(str(e))}


@router.get(
    "/usage",
    dependencies=[Depends(require_any_permission("settings.llm", "admin.usage.read"))],
)
async def get_token_usage():
    return get_usage_report()


@router.delete("/usage")
async def reset_token_usage(
    request: Request,
    current_user: User = Depends(require_permission("settings.llm")),
):
    prev_overview = (get_usage_report(recent_limit=0) or {}).get("overview") or {}
    report = clear_usage_stats()
    await record_audit_detached(
        actor=current_user,
        request=request,
        category="llm_config",
        action="llm.usage.reset",
        target_type="usage_stats",
        target_id="model_usage_stats",
        target_name="全局历史调用统计",
        result="success",
        detail={"previous_overview": prev_overview},
    )
    return report


@router.post("/usage/reset")
async def reset_token_usage_post(
    request: Request,
    current_user: User = Depends(require_permission("settings.llm")),
):
    prev_overview = (get_usage_report(recent_limit=0) or {}).get("overview") or {}
    report = clear_usage_stats()
    await record_audit_detached(
        actor=current_user,
        request=request,
        category="llm_config",
        action="llm.usage.reset",
        target_type="usage_stats",
        target_id="model_usage_stats",
        target_name="全局历史调用统计",
        result="success",
        detail={"previous_overview": prev_overview},
    )
    return report


@router.put("/default-model")
async def set_default_model(
    config: dict,
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_permission("settings.llm")),
):
    model = (config.get("model") or "").strip()
    api_key = (config.get("api_key") or "").strip()
    api_base = (config.get("api_base") or "").strip()
    raw_protocol = (config.get("protocol") or "").strip()
    clear_api_key = bool(config.get("clear_api_key", False))

    if not model:
        return {"success": False, "error": "模型不能为空"}

    effective_proto = normalize_llm_protocol(raw_protocol) if raw_protocol else ""

    if db is not None:
        await _sync_legacy_llm_to_hub(
            db,
            model=model,
            api_base=api_base,
            api_key=api_key,
            protocol=effective_proto,
            clear_api_key=clear_api_key,
        )
    elif is_db_ready():
        async with async_session()() as session:
            await _sync_legacy_llm_to_hub(
                session,
                model=model,
                api_base=api_base,
                api_key=api_key,
                protocol=effective_proto,
                clear_api_key=clear_api_key,
            )
    else:
        raise HTTPException(
            status_code=503,
            detail="数据库暂不可用，无法保存默认对话模型配置",
        )

    resolved = resolve_capability("llm")
    if db is not None:
        await record_audit(
            db,
            actor=current_user,
            request=request,
            category="llm_config",
            action="llm.binding.update",
            target_type="model_binding",
            target_id="llm",
            target_name="默认对话模型",
            result="success",
            detail={
                "model": resolved.model or DEFAULT_LLM_MODEL,
                "protocol": normalize_llm_protocol(resolved.llm_protocol),
            },
        )
    return {
        "success": True,
        "protocol": normalize_llm_protocol(resolved.llm_protocol),
        "model": resolved.model or DEFAULT_LLM_MODEL,
        "api_base": resolved.api_base or DEFAULT_LLM_API_BASE,
        "has_api_key": bool(resolved.api_key),
    }


@router.get("/embedding-config")
async def get_embedding_config():
    resolved = resolve_capability("embedding")
    api_key = resolved.api_key
    protocol = normalize_embedding_protocol(
        resolved.binding_config.get("protocol")
        if isinstance(resolved.binding_config, dict)
        else "openai"
    )
    return {
        "protocol": protocol,
        "model": resolved.model or DEFAULT_EMBEDDING_MODEL,
        "api_base": resolved.api_base or DEFAULT_EMBEDDING_API_BASE,
        "has_api_key": bool(api_key),
        "api_key_masked": _mask_key(api_key),
        "presets": EMBEDDING_PRESETS,
    }


@router.put("/embedding-config")
async def update_embedding_config(
    req: EmbeddingConfigUpdate,
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_permission("settings.llm")),
):
    model = (req.model or "").strip()
    if not model:
        return {"success": False, "error": "Embedding 模型不能为空"}

    api_base = (req.api_base or "").strip()
    api_key = (req.api_key or "").strip()
    raw_protocol = (req.protocol or "").strip()
    effective_proto = normalize_embedding_protocol(raw_protocol) if raw_protocol else "openai"

    if db is not None:
        await _sync_legacy_embedding_to_hub(
            db,
            model=model,
            api_base=api_base,
            api_key=api_key,
            clear_api_key=req.clear_api_key,
            protocol=effective_proto,
        )
    elif is_db_ready():
        async with async_session()() as session:
            await _sync_legacy_embedding_to_hub(
                session,
                model=model,
                api_base=api_base,
                api_key=api_key,
                clear_api_key=req.clear_api_key,
                protocol=effective_proto,
            )
    else:
        raise HTTPException(
            status_code=503,
            detail="数据库暂不可用，无法保存 Embedding 模型配置",
        )

    resolved = resolve_capability("embedding")
    effective_key = resolved.api_key
    protocol = normalize_embedding_protocol(
        resolved.binding_config.get("protocol")
        if isinstance(resolved.binding_config, dict)
        else effective_proto
    )
    if db is not None:
        await record_audit(
            db,
            actor=current_user,
            request=request,
            category="llm_config",
            action="llm.embedding.update",
            target_type="model_binding",
            target_id="embedding",
            target_name="向量模型配置",
            result="success",
            detail={
                "model": resolved.model or DEFAULT_EMBEDDING_MODEL,
                "protocol": protocol,
            },
        )
    return {
        "success": True,
        "protocol": protocol,
        "model": resolved.model or DEFAULT_EMBEDDING_MODEL,
        "api_base": resolved.api_base or DEFAULT_EMBEDDING_API_BASE,
        "has_api_key": bool(effective_key),
        "api_key_masked": _mask_key(effective_key),
    }


@router.post("/embedding-test", dependencies=[Depends(require_permission("settings.llm"))])
async def test_embedding(req: EmbeddingTestRequest):
    try:
        resolved = resolve_capability("embedding")
        saved_base = resolved.api_base
        saved_key = resolved.api_key
        saved_protocol = normalize_embedding_protocol(
            resolved.binding_config.get("protocol")
            if isinstance(resolved.binding_config, dict)
            else "openai"
        )

        model = (req.model or resolved.model or DEFAULT_EMBEDDING_MODEL).strip()
        raw_api_base = (req.api_base or "").strip()
        api_base = raw_api_base or saved_base
        api_key = (req.api_key or "").strip()

        raw_protocol = (req.protocol or "").strip()
        if raw_protocol:
            protocol = normalize_embedding_protocol(raw_protocol)
        elif not raw_api_base or _is_same_host(raw_api_base, saved_base):
            protocol = saved_protocol
        else:
            protocol = "openai"

        if not api_key and saved_key and _is_same_host(raw_api_base, saved_base):
            api_key = saved_key

        if not api_base:
            return {"success": False, "error": "请先填写 Embedding API Base 地址"}
        if not api_key:
            return {"success": False, "error": "请先填写 Embedding API Key"}
        effective_base = _normalize_openai_base(api_base)

        same_host = not raw_api_base or _is_same_host(raw_api_base, saved_base)
        embedder = Embedder({
            "protocol": protocol,
            "model": model,
            "api_base": effective_base,
            "api_key": api_key,
            "provider_id": resolved.provider_id if same_host else "",
            "provider_name": resolved.provider_name if same_host else "",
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


@router.get("/readiness")
async def get_model_readiness(db: AsyncSession = Depends(get_db)):
    """返回模型能力就绪状态摘要（任何已登录用户可读，绝不泄露明文密钥）。"""
    await _ensure_hub_seeded(db)
    llm_cfg = resolve_capability("llm")
    emb_cfg = resolve_capability("embedding")
    img_cfg = resolve_capability("image")

    return {
        "llm_ready": bool(llm_cfg.enabled and llm_cfg.configured),
        "embedding_ready": bool(emb_cfg.enabled and emb_cfg.configured),
        "image_ready": bool(img_cfg.enabled and img_cfg.configured),
        "default_llm_provider": llm_cfg.provider_id or "",
        "default_llm_model": llm_cfg.model or "",
    }
