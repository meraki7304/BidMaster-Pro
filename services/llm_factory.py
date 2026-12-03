from __future__ import annotations

import copy
import importlib
import inspect
import logging
from dataclasses import dataclass, field
from typing import Any, AsyncGenerator, Callable

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from core.exceptions import LLMGatewayError
from core.llm_gateway.gateway import LLMGateway
from core.settings import normalize_llm_protocol
from services.model_hub import (
    DEFAULT_LLM_API_BASE,
    DEFAULT_LLM_MODEL,
    normalize_capabilities,
    resolve_capability,
)

logger = logging.getLogger(__name__)

_gateway: LLMGateway | None = None
_provider_gateways: dict[tuple[str, str], LLMGateway] = {}

MIN_MAX_TOKENS = 256
MAX_MAX_TOKENS = 200000
MIN_TOP_P = 0.05
MAX_TOP_P = 1.0
MIN_CONTEXT_WINDOW = 4096
MAX_CONTEXT_WINDOW = 1000000
MIN_MEMORY_WINDOW = 0
MAX_MEMORY_WINDOW = 50
MIN_MAX_ITERATIONS = 1
MAX_MAX_ITERATIONS = 30
MAX_CUSTOM_INSTRUCTIONS_LEN = 4000

CUSTOM_INSTRUCTIONS_HEADER = "【本环节附加指令约束】"
CONTEXT_TRIM_MARKER = "\n\n...[已按智能体上下文窗口预算自动精简中间长文本]...\n\n"

AGENT_KEYS: tuple[str, ...] = (
    "interpret",
    "outline",
    "content",
    "check",
    "final_check",
    "format",
    "export",
)

_AGENT_CLASS_IMPORTS: dict[str, tuple[str, str]] = {
    "interpret": ("services.agents.tender_interpret_agent", "TenderInterpretAgent"),
    "outline": ("services.agents.outline_agent", "OutlineAgent"),
    "content": ("services.agents.content_agent", "ContentAgent"),
    "check": ("services.agents.compliance_check_agent", "ComplianceCheckAgent"),
    "final_check": ("services.agents.final_check_agent", "FinalCheckAgent"),
    "format": ("services.agents.format_agent", "FormatAgent"),
    "export": ("services.agents.export_agent", "ExportAgent"),
}

DEFAULT_AGENT_SPECS: list[dict[str, Any]] = [
    {
        "name": "interpret",
        "display_name": "招标解读智能体",
        "description": "解读招标文件，提取关键信息、评分标准、资质要求",
        "provider_id": "",
        "model": "",
        "temperature": 0.3,
        "top_p": None,
        "max_tokens": 8192,
        "context_window": 0,
        "memory_window": 10,
        "max_iterations": 10,
        "enable_project_context": True,
        "custom_instructions": "",
        "system_prompt": "",
        "enabled": True,
    },
    {
        "name": "outline",
        "display_name": "目录生成智能体",
        "description": "根据解读结果生成投标目录，对齐评分项",
        "provider_id": "",
        "model": "",
        "temperature": 0.2,
        "top_p": None,
        "max_tokens": 8192,
        "context_window": 0,
        "memory_window": 10,
        "max_iterations": 8,
        "enable_project_context": True,
        "custom_instructions": "",
        "system_prompt": "",
        "enabled": True,
    },
    {
        "name": "content",
        "display_name": "内容生成智能体",
        "description": "根据目录逐章节生成标书内容",
        "provider_id": "",
        "model": "",
        "temperature": 0.7,
        "top_p": None,
        "max_tokens": 8192,
        "context_window": 0,
        "memory_window": 10,
        "max_iterations": 15,
        "enable_project_context": True,
        "custom_instructions": "",
        "system_prompt": "",
        "enabled": True,
    },
    {
        "name": "check",
        "display_name": "质量检查智能体",
        "description": "对生成内容进行合规性、一致性、完整性检查",
        "provider_id": "",
        "model": "",
        "temperature": 0.2,
        "top_p": None,
        "max_tokens": 8192,
        "context_window": 0,
        "memory_window": 10,
        "max_iterations": 10,
        "enable_project_context": True,
        "custom_instructions": "",
        "system_prompt": "",
        "enabled": True,
    },
    {
        "name": "format",
        "display_name": "格式排版智能体",
        "description": "对文档进行格式排版和美化",
        "provider_id": "",
        "model": "",
        "temperature": 0.1,
        "top_p": None,
        "max_tokens": 4096,
        "context_window": 0,
        "memory_window": 10,
        "max_iterations": 6,
        "enable_project_context": True,
        "custom_instructions": "",
        "system_prompt": "",
        "enabled": True,
    },
    {
        "name": "final_check",
        "display_name": "终审智能体",
        "description": "最终全面检查，确保无遗漏",
        "provider_id": "",
        "model": "",
        "temperature": 0.1,
        "top_p": None,
        "max_tokens": 8192,
        "context_window": 0,
        "memory_window": 10,
        "max_iterations": 8,
        "enable_project_context": True,
        "custom_instructions": "",
        "system_prompt": "",
        "enabled": True,
    },
    {
        "name": "export",
        "display_name": "导出智能体",
        "description": "导出最终投标文件",
        "provider_id": "",
        "model": "",
        "temperature": 0.0,
        "top_p": None,
        "max_tokens": 4096,
        "context_window": 0,
        "memory_window": 10,
        "max_iterations": 5,
        "enable_project_context": True,
        "custom_instructions": "",
        "system_prompt": "",
        "enabled": True,
    },
]

_DEFAULT_AGENT_MAP: dict[str, dict[str, Any]] = {
    item["name"]: item for item in DEFAULT_AGENT_SPECS
}

# 旧版默认名称/说明：界面不提供改名，保存配置时会把当时的默认值原样写回；
# 读取时视同未自定义，回落到当前默认值，保证改名后已保存的配置也显示统一叫法
_LEGACY_DEFAULT_TEXTS: frozenset[str] = frozenset({
    "招标解读Agent",
    "大纲生成Agent",
    "内容生成Agent",
    "质量检查Agent",
    "格式排版Agent",
    "终审Agent",
    "导出Agent",
    "根据解读结果生成投标大纲，对齐评分项",
    "根据大纲逐章节生成标书内容",
})


def resolve_agent_text(stored: Any, default: str) -> str:
    """返回智能体展示名称/说明：未填写或仍是旧版默认值时使用当前默认值。"""
    value = str(stored or "").strip()
    return default if not value or value in _LEGACY_DEFAULT_TEXTS else value


def normalize_skill_names(raw: Any) -> list[str]:
    """清洗技能名称列表：去除空白、非字符串与重复项，保持原有顺序。"""
    if not isinstance(raw, (list, tuple, set)):
        return []
    cleaned: list[str] = []
    seen: set[str] = set()
    for item in raw:
        if not isinstance(item, str):
            continue
        name = item.strip()
        if not name or name in seen:
            continue
        seen.add(name)
        cleaned.append(name)
    return cleaned


def get_default_agent_system_prompt(agent_key: str) -> str:
    """读取内置 Agent 子类定义的原始 system_prompt 常量。"""
    spec = _AGENT_CLASS_IMPORTS.get((agent_key or "").strip())
    if not spec:
        return ""
    mod_name, cls_name = spec
    try:
        mod = importlib.import_module(mod_name)
        cls = getattr(mod, cls_name, None)
        if cls is None:
            return ""
        return str(getattr(cls, "system_prompt", "") or "")
    except Exception as exc:
        logger.warning("读取 Agent(%s) 默认 system_prompt 失败: %s", agent_key, exc)
        return ""


def get_default_agent_skills(agent_key: str) -> list[str]:
    """基于 SkillRegistry 与技能归属规则，按确定性注册顺序返回指定 Agent 默认 Skill 列表。"""
    key = (agent_key or "").strip()
    if key not in AGENT_KEYS:
        return []
    from core.skill_engine.registry import SkillRegistry
    from services.routers.skills import _resolve_skill_agent_key

    registry = SkillRegistry.instance()
    skills_list = registry.list_all()
    if not skills_list:
        try:
            from services.skill_bootstrap import register_builtin_skills

            register_builtin_skills()
            skills_list = registry.list_all()
        except Exception as exc:
            logger.warning("按需注册内置技能失败: %s", exc)
            skills_list = []

    return [
        info["name"]
        for info in skills_list
        if _resolve_skill_agent_key(info["name"], info.get("category", "")) == key
    ]


def resolve_effective_agent_skills(
    agent_key: str,
    row: Any | None,
) -> tuple[list[str], list[str], bool]:
    """解析指定 Agent 的 (当前生效 skills, 默认 default_skills, skills_customized)。"""
    default_skills = get_default_agent_skills(agent_key)
    if row is None:
        return list(default_skills), default_skills, False

    cfg = row.config if isinstance(getattr(row, "config", None), dict) else {}
    raw_skills = getattr(row, "skills", None)
    if "skills_customized" in cfg:
        skills_customized = bool(cfg.get("skills_customized"))
        if skills_customized:
            return normalize_skill_names(raw_skills), default_skills, True
        return list(default_skills), default_skills, False

    if isinstance(raw_skills, list) and len(raw_skills) > 0:
        cleaned = normalize_skill_names(raw_skills)
        if cleaned != default_skills:
            return cleaned, default_skills, True
    return list(default_skills), default_skills, False


def _message_text_contains(content: Any, needle: str) -> bool:
    if isinstance(content, str):
        return needle in content
    if isinstance(content, list):
        for part in content:
            if isinstance(part, str) and needle in part:
                return True
            if isinstance(part, dict):
                txt = part.get("text") or part.get("input_text") or ""
                if isinstance(txt, str) and needle in txt:
                    return True
    return False


def apply_custom_instructions_to_messages(
    messages: list[dict],
    custom_instructions: str,
) -> list[dict]:
    """非破坏地将本环节附加指令注入消息列表首条 system 消息（无则头部插入），并防止重复追加。"""
    prepared: list[dict] = [
        copy.deepcopy(m) if isinstance(m, dict) else m for m in messages
    ]
    ci = (custom_instructions or "").strip()
    if not ci:
        return prepared

    block = f"{CUSTOM_INSTRUCTIONS_HEADER}\n{ci}"
    for msg in prepared:
        if isinstance(msg, dict) and str(msg.get("role") or "").strip().lower() == "system":
            content = msg.get("content")
            if _message_text_contains(content, block):
                return prepared
            if isinstance(content, str):
                msg["content"] = f"{content}\n\n{block}" if content.strip() else block
            elif isinstance(content, list):
                content.append({"type": "text", "text": f"\n\n{block}"})
            elif content is None:
                msg["content"] = block
            else:
                text = str(content)
                msg["content"] = f"{text}\n\n{block}" if text.strip() else block
            return prepared

    prepared.insert(0, {"role": "system", "content": block})
    return prepared


def _head_tail_trim(text: str, keep_chars: int) -> str:
    """按头 65 : 尾 25 比例做头尾保留裁剪（keep_chars == 0.9*len 时精确保留前 65% + 后 25%）。"""
    text_len = len(text)
    if keep_chars >= text_len or text_len <= 80:
        return text
    head_len = max(40, int(keep_chars * 65 / 90))
    tail_len = max(20, keep_chars - head_len)
    if head_len + tail_len >= text_len:
        target_keep = max(60, int(text_len * 0.9))
        if target_keep >= text_len:
            return text
        head_len = max(30, int(target_keep * 65 / 90))
        tail_len = max(15, target_keep - head_len)
    if head_len + tail_len >= text_len:
        return text
    return f"{text[:head_len]}{CONTEXT_TRIM_MARKER}{text[-tail_len:]}"


def trim_messages_to_context_window(
    messages: list[dict],
    context_window: int,
    max_tokens: int = 8192,
) -> list[dict]:
    """按智能体上下文窗口预算对超长非 system 消息做头尾保留裁剪（不修改调用方原始列表）。"""
    prepared: list[dict] = [
        copy.deepcopy(m) if isinstance(m, dict) else m for m in messages
    ]
    if not context_window or context_window < MIN_CONTEXT_WINDOW:
        return prepared

    from core.usage_tracker import estimate_messages_tokens, estimate_tokens_from_text

    eff_max_tokens = max(0, int(max_tokens or 0))
    input_budget = max(2048, int(context_window) - min(eff_max_tokens, int(context_window) // 3))
    current_tokens = estimate_messages_tokens(prepared)
    if current_tokens <= input_budget:
        return prepared

    marker_tokens = estimate_tokens_from_text(CONTEXT_TRIM_MARKER)
    min_keep_chars = 160
    orig_texts: dict[int, str] = {}
    keep_budget_chars: dict[int, int] = {}

    for _ in range(32):
        current_tokens = estimate_messages_tokens(prepared)
        if current_tokens <= input_budget:
            break
        excess_tokens = current_tokens - input_budget

        # 优先挑选当前最长且仍可继续精简的非 system 文本消息（保护首条 system 指令）
        best_idx: int | None = None
        best_len = 0
        for idx, msg in enumerate(prepared):
            if not isinstance(msg, dict):
                continue
            role = str(msg.get("role") or "").strip().lower()
            if role == "system":
                continue
            content = msg.get("content")
            if not isinstance(content, str):
                continue
            cur_keep = keep_budget_chars.get(idx, len(content))
            if cur_keep <= min_keep_chars or len(content) <= min_keep_chars + len(CONTEXT_TRIM_MARKER):
                continue
            if len(content) > best_len:
                best_len = len(content)
                best_idx = idx

        if best_idx is None:
            break

        msg = prepared[best_idx]
        if best_idx not in orig_texts:
            orig_texts[best_idx] = msg["content"]
        orig_text = orig_texts[best_idx]
        cur_text = msg["content"]
        cur_msg_tokens = max(1, estimate_tokens_from_text(cur_text))
        target_msg_tokens = max(128, cur_msg_tokens - excess_tokens - marker_tokens)

        prev_keep = keep_budget_chars.get(best_idx, len(orig_text))
        ratio = min(0.9, target_msg_tokens / cur_msg_tokens)
        next_keep = max(min_keep_chars, int(prev_keep * ratio))
        if next_keep >= prev_keep:
            next_keep = max(min_keep_chars, int(prev_keep * 0.85))
        if next_keep >= prev_keep:
            break

        trimmed = _head_tail_trim(orig_text, next_keep)
        if trimmed == cur_text:
            break
        msg["content"] = trimmed
        keep_budget_chars[best_idx] = next_keep

    return prepared


class AgentDisabledError(Exception):
    """指定 Agent 已在模型配置中停用时抛出，由全局异常处理转为 HTTP 409。"""

    def __init__(self, agent_key: str, display_name: str = "", detail: str | None = None):
        self.agent_key = agent_key
        self.display_name = display_name or _DEFAULT_AGENT_MAP.get(agent_key, {}).get(
            "display_name", agent_key
        )
        msg = detail or f"「{self.display_name}」已被停用，请在「平台设置 → 智能体」中重新启用"
        super().__init__(msg)


@dataclass
class AgentLLMConfig:
    agent_key: str
    display_name: str
    provider_id: str = ""
    model: str = ""
    temperature: float = 0.7
    max_tokens: int = 8192
    enabled: bool = True
    top_p: float | None = None
    context_window: int = 0
    memory_window: int = 10
    max_iterations: int = 10
    enable_project_context: bool = True
    custom_instructions: str = ""
    system_prompt: str = ""
    skills: list[str] = field(default_factory=list)
    skills_customized: bool = False


def _callable_accepts_kwarg(fn: Any, kwarg: str) -> bool:
    try:
        sig = inspect.signature(fn)
    except (TypeError, ValueError):
        return True
    for param in sig.parameters.values():
        if param.kind == inspect.Parameter.VAR_KEYWORD or param.name == kwarg:
            return True
    return False


def _callable_declares_kwarg(fn: Any, kwarg: str) -> bool:
    """仅当目标函数显式声明了指定参数名时返回 True（避免向不支持未知参数的网关透传 top_p）。"""
    try:
        sig = inspect.signature(fn)
    except (TypeError, ValueError):
        return False
    return kwarg in sig.parameters


class AgentScopedLLM:
    """按 Agent 配置封装底层 LLMGateway 的鸭子类型代理。

    参数合并规则：显式传入的值优先，未显式传入（None）时自动使用 Agent 配置。
    自动按 Agent 配置注入 custom_instructions 并按 context_window 预算裁剪超长消息。
    其余属性与方法通过 __getattr__ 透传到底层 gateway。
    """

    def __init__(self, gateway: Any, config: AgentLLMConfig):
        self._gateway = gateway
        self.config = config
        self.agent_key = config.agent_key

    @property
    def default_model(self) -> str:
        return self.config.model or getattr(self._gateway, "default_model", "")

    def _merge_model(self, model: str | None) -> str | None:
        return model or (self.config.model or None)

    def _merge_temperature(self, temperature: float | None) -> float:
        return self.config.temperature if temperature is None else temperature

    def _merge_max_tokens(self, max_tokens: int | None) -> int | None:
        return self.config.max_tokens if max_tokens is None else max_tokens

    def _merge_top_p(self, top_p: float | None) -> float | None:
        return self.config.top_p if top_p is None else top_p

    def _prepare_messages(
        self,
        messages: list[dict],
        *,
        max_tokens: int | None = None,
    ) -> list[dict]:
        """复制并预处理消息列表：注入附加业务指令 + 按 context_window 预算裁剪长文本。"""
        prepared = apply_custom_instructions_to_messages(
            messages,
            self.config.custom_instructions,
        )
        if self.config.context_window >= MIN_CONTEXT_WINDOW:
            eff_max = self._merge_max_tokens(max_tokens) or self.config.max_tokens or 8192
            prepared = trim_messages_to_context_window(
                prepared,
                context_window=self.config.context_window,
                max_tokens=eff_max,
            )
        return prepared

    async def chat(
        self,
        messages: list[dict],
        model: str | None = None,
        temperature: float | None = None,
        stream: bool = False,
        response_format: dict | None = None,
        max_tokens: int | None = None,
        **kwargs: Any,
    ) -> str | AsyncGenerator[str, None]:
        req_top_p = kwargs.pop("top_p", None)
        merged_max = self._merge_max_tokens(max_tokens)
        prepared_messages = self._prepare_messages(messages, max_tokens=merged_max)
        call_kwargs: dict[str, Any] = {
            "messages": prepared_messages,
            "temperature": self._merge_temperature(temperature),
            **kwargs,
        }
        merged_model = self._merge_model(model)
        if _callable_accepts_kwarg(self._gateway.chat, "model"):
            call_kwargs["model"] = merged_model
        if _callable_accepts_kwarg(self._gateway.chat, "stream"):
            call_kwargs["stream"] = stream
        if _callable_accepts_kwarg(self._gateway.chat, "response_format"):
            call_kwargs["response_format"] = response_format
        if merged_max is not None and _callable_accepts_kwarg(self._gateway.chat, "max_tokens"):
            call_kwargs["max_tokens"] = merged_max
        merged_top_p = self._merge_top_p(req_top_p)
        if merged_top_p is not None and _callable_declares_kwarg(self._gateway.chat, "top_p"):
            call_kwargs["top_p"] = merged_top_p
        from core.usage_context import current_usage_context, usage_scope

        cur = current_usage_context()
        if self.agent_key and (cur is None or not cur.action):
            with usage_scope(action=self.agent_key):
                return await self._gateway.chat(**call_kwargs)
        return await self._gateway.chat(**call_kwargs)

    async def collect_json(
        self,
        messages: list[dict],
        schema: type | None = None,
        validator: Callable | None = None,
        model: str | None = None,
        temperature: float | None = None,
        max_repair_attempts: int = 2,
        max_tokens: int | None = None,
        **kwargs: Any,
    ) -> dict:
        req_top_p = kwargs.pop("top_p", None)
        merged_max = self._merge_max_tokens(max_tokens)
        prepared_messages = self._prepare_messages(messages, max_tokens=merged_max)
        call_kwargs: dict[str, Any] = {
            "messages": prepared_messages,
            "temperature": self._merge_temperature(temperature),
            **kwargs,
        }
        if _callable_accepts_kwarg(self._gateway.collect_json, "schema"):
            call_kwargs["schema"] = schema
        if _callable_accepts_kwarg(self._gateway.collect_json, "validator"):
            call_kwargs["validator"] = validator
        if _callable_accepts_kwarg(self._gateway.collect_json, "model"):
            call_kwargs["model"] = self._merge_model(model)
        if _callable_accepts_kwarg(self._gateway.collect_json, "max_repair_attempts"):
            call_kwargs["max_repair_attempts"] = max_repair_attempts
        if merged_max is not None and _callable_accepts_kwarg(
            self._gateway.collect_json, "max_tokens"
        ):
            call_kwargs["max_tokens"] = merged_max
        merged_top_p = self._merge_top_p(req_top_p)
        if merged_top_p is not None and _callable_declares_kwarg(
            self._gateway.collect_json, "top_p"
        ):
            call_kwargs["top_p"] = merged_top_p
        from core.usage_context import current_usage_context, usage_scope

        cur = current_usage_context()
        if self.agent_key and (cur is None or not cur.action):
            with usage_scope(action=self.agent_key):
                return await self._gateway.collect_json(**call_kwargs)
        return await self._gateway.collect_json(**call_kwargs)

    async def stream_chat(
        self,
        messages: list[dict],
        model: str | None = None,
        temperature: float | None = None,
        max_tokens: int | None = None,
        **kwargs: Any,
    ) -> AsyncGenerator[str, None]:
        req_top_p = kwargs.pop("top_p", None)
        merged_max = self._merge_max_tokens(max_tokens)
        prepared_messages = self._prepare_messages(messages, max_tokens=merged_max)
        call_kwargs: dict[str, Any] = {
            "messages": prepared_messages,
            "temperature": self._merge_temperature(temperature),
            **kwargs,
        }
        if _callable_accepts_kwarg(self._gateway.stream_chat, "model"):
            call_kwargs["model"] = self._merge_model(model)
        if merged_max is not None and _callable_accepts_kwarg(
            self._gateway.stream_chat, "max_tokens"
        ):
            call_kwargs["max_tokens"] = merged_max
        merged_top_p = self._merge_top_p(req_top_p)
        if merged_top_p is not None and _callable_declares_kwarg(
            self._gateway.stream_chat, "top_p"
        ):
            call_kwargs["top_p"] = merged_top_p
        async for chunk in self._gateway.stream_chat(**call_kwargs):
            yield chunk

    async def chat_with_tools(
        self,
        messages: list[dict],
        tools: list[dict] | None = None,
        tool_choice: str = "auto",
        model: str | None = None,
        temperature: float | None = None,
        max_tokens: int | None = None,
        **kwargs: Any,
    ) -> Any:
        req_top_p = kwargs.pop("top_p", None)
        merged_max = self._merge_max_tokens(max_tokens)
        prepared_messages = self._prepare_messages(messages, max_tokens=merged_max)
        call_kwargs: dict[str, Any] = {
            "messages": prepared_messages,
            "tools": tools,
            "tool_choice": tool_choice,
            "model": self._merge_model(model),
            "temperature": self._merge_temperature(temperature),
            **kwargs,
        }
        if merged_max is not None and _callable_accepts_kwarg(
            self._gateway.chat_with_tools, "max_tokens"
        ):
            call_kwargs["max_tokens"] = merged_max
        merged_top_p = self._merge_top_p(req_top_p)
        if merged_top_p is not None and _callable_declares_kwarg(
            self._gateway.chat_with_tools, "top_p"
        ):
            call_kwargs["top_p"] = merged_top_p
        from core.usage_context import current_usage_context, usage_scope

        cur = current_usage_context()
        if self.agent_key and (cur is None or not cur.action):
            with usage_scope(action=self.agent_key):
                return await self._gateway.chat_with_tools(**call_kwargs)
        return await self._gateway.chat_with_tools(**call_kwargs)

    def __getattr__(self, name: str) -> Any:
        return getattr(self._gateway, name)


def _parse_fallback_models(raw: Any) -> list[str]:
    if isinstance(raw, str):
        items = raw.split(",")
    elif isinstance(raw, (list, tuple)):
        items = [str(item) for item in raw]
    else:
        return []
    return [
        m.strip()
        for m in items
        if m.strip() and not m.strip().lower().startswith("ollama/")
    ]


def _parse_max_retries(raw: Any, default: int = 3) -> int:
    if raw is None or raw == "":
        return default
    try:
        val = int(raw)
        return val if val > 0 else default
    except (TypeError, ValueError):
        return default


def _ensure_resolved_llm_available(cfg: Any) -> None:
    """强制止损校验：供应商已停用或未启用 llm 能力时立即抛出不可用配置错误。"""
    if not getattr(cfg, "enabled", True):
        provider_label = getattr(cfg, "provider_name", "") or getattr(cfg, "provider_id", "") or "当前默认"
        raise LLMGatewayError(
            f"模型供应商「{provider_label}」已停用，请前往「平台设置 → 模型配置」重新启用或切换其他供应商",
            code="unconfigured",
            fatal=True,
            retryable=False,
        )
    provider_id = str(getattr(cfg, "provider_id", "") or "").strip()
    raw_caps = getattr(cfg, "capabilities", None)
    if provider_id and raw_caps is not None and "llm" not in normalize_capabilities(raw_caps):
        provider_label = getattr(cfg, "provider_name", "") or provider_id
        raise LLMGatewayError(
            f"模型供应商「{provider_label}」未启用对话模型（llm）能力，请前往「平台设置 → 模型配置」调整能力配置或切换供应商",
            code="unconfigured",
            fatal=True,
            retryable=False,
        )


def _build_gateway_for_resolved(
    provider_id: str | None = None,
    model: str | None = None,
    *,
    include_fallbacks: bool = True,
) -> LLMGateway:
    cfg = resolve_capability("llm", provider_id=provider_id, model=model)
    _ensure_resolved_llm_available(cfg)
    b_cfg = cfg.binding_config if isinstance(cfg.binding_config, dict) else {}
    protocol = normalize_llm_protocol(cfg.llm_protocol)
    api_base = cfg.api_base or DEFAULT_LLM_API_BASE
    default_model = cfg.model or DEFAULT_LLM_MODEL
    fallback_models = (
        _parse_fallback_models(b_cfg.get("fallback_models"))
        if include_fallbacks
        else []
    )
    max_retries = _parse_max_retries(b_cfg.get("max_retries"), default=3)
    return LLMGateway({
        "protocol": protocol,
        "provider_id": cfg.provider_id,
        "provider_name": cfg.provider_name,
        "providers": [
            {
                "protocol": protocol,
                "provider_id": cfg.provider_id,
                "provider_name": cfg.provider_name,
                "api_key": cfg.api_key,
                "api_base": api_base,
                "custom_headers": cfg.custom_headers,
            }
        ],
        "default_model": default_model,
        "fallback_models": fallback_models,
        "max_retries": max_retries,
    })


def get_llm_gateway() -> LLMGateway:
    global _gateway
    if _gateway is None:
        _gateway = _build_gateway_for_resolved(include_fallbacks=True)
    return _gateway


def get_llm_gateway_for_provider(
    provider_id: str | None = None,
    model: str | None = None,
) -> LLMGateway:
    """按指定供应商与模型获取/缓存 LLMGateway，支持多 Agent 跨供应商路由。"""
    pid = (provider_id or "").strip()
    mdl = (model or "").strip()
    if pid.lower() == "default":
        pid = ""
    if not pid and not mdl:
        return get_llm_gateway()

    cfg = resolve_capability("llm", provider_id=pid or None, model=mdl or None)
    cache_key = (cfg.provider_id, cfg.model or "")
    try:
        _ensure_resolved_llm_available(cfg)
    except LLMGatewayError:
        _provider_gateways.pop(cache_key, None)
        raise
    gw = _provider_gateways.get(cache_key)
    if gw is None:
        gw = _build_gateway_for_resolved(
            provider_id=cfg.provider_id,
            model=cfg.model or None,
            include_fallbacks=not bool(pid),
        )
        _provider_gateways[cache_key] = gw
    return gw


async def resolve_agent_config(
    agent_key: str,
    db: AsyncSession | None = None,
) -> AgentLLMConfig:
    """读取指定 Agent 的有效 LLM 配置（DB AgentConfig 覆盖内置默认值）。"""
    key = (agent_key or "").strip()
    if key not in AGENT_KEYS:
        raise ValueError(
            f"未知的 Agent key: {agent_key!r}（合法值: {', '.join(AGENT_KEYS)}）"
        )
    default = _DEFAULT_AGENT_MAP[key]

    row = None
    from services.models import AgentConfig

    if db is not None:
        res = await db.execute(select(AgentConfig).where(AgentConfig.name == key))
        row = res.scalar_one_or_none()
    else:
        try:
            from services.database import async_session, is_db_ready

            if is_db_ready():
                async with async_session()() as session:
                    res = await session.execute(
                        select(AgentConfig).where(AgentConfig.name == key)
                    )
                    row = res.scalar_one_or_none()
        except Exception as exc:
            logger.warning("后台读取 AgentConfig(%s) 失败，回退默认配置: %s", key, exc)

    cfg = row.config if (row is not None and isinstance(row.config, dict)) else {}
    provider_id = str(cfg.get("provider_id") or "").strip()
    if provider_id.lower() == "default":
        provider_id = ""
    model = str(cfg.get("model") or "").strip()
    display_name = resolve_agent_text(cfg.get("display_name"), default["display_name"])

    raw_temp = cfg.get("temperature")
    temperature = (
        float(raw_temp) if raw_temp is not None else float(default["temperature"])
    )
    raw_top_p = cfg.get("top_p")
    top_p = float(raw_top_p) if raw_top_p is not None else default.get("top_p")
    raw_max_tokens = cfg.get("max_tokens")
    max_tokens = (
        int(raw_max_tokens) if raw_max_tokens is not None else int(default["max_tokens"])
    )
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
    default_sys_prompt = get_default_agent_system_prompt(key)
    raw_sys_prompt = str(cfg.get("system_prompt") or "")
    system_prompt = raw_sys_prompt if raw_sys_prompt.strip() else default_sys_prompt
    skills, _, skills_customized = resolve_effective_agent_skills(key, row)
    enabled = bool(row.enabled) if row is not None else bool(default["enabled"])

    return AgentLLMConfig(
        agent_key=key,
        display_name=display_name,
        provider_id=provider_id,
        model=model,
        temperature=temperature,
        top_p=top_p,
        max_tokens=max_tokens,
        context_window=context_window,
        memory_window=memory_window,
        max_iterations=max_iterations,
        enable_project_context=enable_project_context,
        custom_instructions=custom_instructions,
        system_prompt=system_prompt,
        skills=skills,
        skills_customized=skills_customized,
        enabled=enabled,
    )


async def get_agent_llm(
    agent_key: str,
    db: AsyncSession | None = None,
    *,
    require_enabled: bool = True,
    fallback_gateway: Any | None = None,
) -> AgentScopedLLM:
    """获取绑定了指定 Agent 模型配置的 LLM 代理。

    - require_enabled=True 且 Agent 被停用时抛出 AgentDisabledError。
    - provider_id 为空时复用 fallback_gateway 或全局默认 get_llm_gateway()，
      确保测试中注入的 FakeLLMGateway 100% 生效。
    """
    cfg = await resolve_agent_config(agent_key, db=db)
    if require_enabled and not cfg.enabled:
        raise AgentDisabledError(cfg.agent_key, cfg.display_name)

    if cfg.provider_id:
        base_gw = get_llm_gateway_for_provider(cfg.provider_id, cfg.model or None)
    else:
        base_gw = fallback_gateway if fallback_gateway is not None else get_llm_gateway()

    return AgentScopedLLM(base_gw, cfg)


def reset_llm_gateway():
    global _gateway
    _gateway = None
    _provider_gateways.clear()
