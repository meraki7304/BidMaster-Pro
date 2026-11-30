from __future__ import annotations

import asyncio
from collections import deque
import inspect
import json
from abc import ABC, abstractmethod
from typing import Any

from core.agent_framework.memory import AgentMemory
from core.agent_framework.types import AgentContext, AgentMessage, AgentResult


def _accepts_kwarg(fn: Any, kwarg: str) -> bool:
    try:
        sig = inspect.signature(fn)
    except (TypeError, ValueError):
        return True
    for param in sig.parameters.values():
        if param.kind == inspect.Parameter.VAR_KEYWORD or param.name == kwarg:
            return True
    return False


def _declares_kwarg(fn: Any, kwarg: str) -> bool:
    try:
        sig = inspect.signature(fn)
    except (TypeError, ValueError):
        return False
    return kwarg in sig.parameters


class Agent(ABC):
    name: str = ""
    description: str = ""
    version: str = "1.0.0"
    system_prompt: str = ""
    default_model: str | None = None
    default_temperature: float = 0.3
    default_top_p: float | None = None
    default_max_tokens: int | None = None
    default_max_iterations: int = 10
    enable_project_context: bool = True
    context_window: int = 0
    custom_instructions: str = ""
    enabled: bool = True
    config_key: str = ""

    available_tools: list[str] = []

    def __init__(self, ctx: AgentContext):
        self.ctx = ctx
        # 熔断器兜底：所有创建路径（含 AgentPool 透传 parent_ctx）都不保证已初始化
        if ctx.circuit_breaker is None:
            from core.agent_framework.circuit_breaker import CircuitBreaker

            ctx.circuit_breaker = CircuitBreaker()
        raw_window = ctx.parameters.get("memory_window", 10)
        try:
            init_window = max(0, min(50, int(raw_window)))
        except (TypeError, ValueError):
            init_window = 10
        self._memory = AgentMemory(
            window_size=init_window,
            db=ctx.db,
        )

    def set_memory_window(self, window_size: int) -> None:
        """动态更新多轮滑动记忆窗口条数（0 表示单轮无跨轮工作记忆），保留现有静态上下文。"""
        size = max(0, min(50, int(window_size)))
        old_memory = getattr(self, "_memory", None)
        if old_memory is None:
            self._memory = AgentMemory(window_size=size, db=self.ctx.db)
            return
        old_memory.window_size = size
        if size == 0:
            old_memory._working_memory = deque(maxlen=0)
        else:
            old_memory._working_memory = deque(old_memory._working_memory, maxlen=size)

    def ensure_enabled(self) -> None:
        """若该 Agent 已在平台设置中停用，立即抛出 AgentDisabledError。"""
        if not self.enabled:
            from services.llm_factory import AgentDisabledError

            key = self.config_key or self.name
            raise AgentDisabledError(key, self.description or self.name)

    @abstractmethod
    async def run(self, task: str, **kwargs) -> AgentResult:
        ...

    async def think_and_act(self, task: str, max_iterations: int | None = None) -> AgentResult:
        self.ensure_enabled()
        effective_max_iterations = (
            self.default_max_iterations
            if max_iterations is None
            else int(max_iterations)
        )
        effective_max_iterations = max(1, effective_max_iterations)

        sys_content = self.system_prompt or ""
        ci = (self.custom_instructions or "").strip()
        if ci:
            block = f"【本环节附加指令约束】\n{ci}"
            if block not in sys_content:
                sys_content = f"{sys_content}\n\n{block}" if sys_content.strip() else block

        messages = [
            {"role": "system", "content": sys_content},
            *self._memory.get_context(),
            {"role": "user", "content": task},
        ]
        tool_calls_log: list[dict] = []

        for _ in range(effective_max_iterations):
            if self.context_window >= 4096:
                from services.llm_factory import trim_messages_to_context_window

                send_messages = trim_messages_to_context_window(
                    messages,
                    context_window=self.context_window,
                    max_tokens=self.default_max_tokens or 8192,
                )
            else:
                send_messages = messages

            call_kwargs: dict[str, Any] = {
                "messages": send_messages,
                "tools": self.ctx.tool_registry.list_schemas(self.name) if self.ctx.tool_registry else None,
                "tool_choice": "auto",
                "model": self.default_model,
                "temperature": self.default_temperature,
            }
            if self.default_max_tokens is not None and _accepts_kwarg(
                self.ctx.llm.chat_with_tools, "max_tokens"
            ):
                call_kwargs["max_tokens"] = self.default_max_tokens
            if self.default_top_p is not None and _declares_kwarg(
                self.ctx.llm.chat_with_tools, "top_p"
            ):
                call_kwargs["top_p"] = self.default_top_p

            response = await self.ctx.llm.chat_with_tools(**call_kwargs)

            if response.has_tool_calls:
                # OpenAI/Anthropic 兼容 API 要求 role:"tool" 消息前必须紧跟带 tool_calls 的 assistant 消息；
                # 仅保留在当前 ReAct 局部 messages 中，绝不把无 tool_calls 的 assistant 或孤立 tool 写入跨轮 _working_memory。
                messages.append({
                    "role": "assistant",
                    "content": response.content or None,
                    "tool_calls": [
                        {
                            "id": tc.id,
                            "type": "function",
                            "function": {"name": tc.function_name, "arguments": tc.arguments},
                        }
                        for tc in response.tool_calls
                    ],
                })
                for tool_call in response.tool_calls:
                    result = await self._execute_tool_with_retry(tool_call, max_retries=2)
                    messages.append({"role": "tool", "content": result, "tool_call_id": tool_call.id})
                    tool_calls_log.append({
                        "tool": tool_call.function_name,
                        "result_preview": result[:200],
                    })
            else:
                final_text = response.content or ""
                self._memory.add_exchange(task, final_text)
                return AgentResult(
                    success=True,
                    data=final_text,
                    tool_calls_log=tool_calls_log,
                )

        return AgentResult(
            success=False,
            error="达到最大迭代次数，未能产出最终回答",
            tool_calls_log=tool_calls_log,
        )

    async def _execute_tool_with_retry(self, tool_call, max_retries: int = 2) -> str:
        tool_name = tool_call.function.name

        if not self.ctx.circuit_breaker.can_execute(tool_name):
            return json.dumps({"error": f"工具 {tool_name} 已熔断，请稍后重试"}, ensure_ascii=False)

        for attempt in range(max_retries + 1):
            try:
                result = await asyncio.wait_for(
                    self.ctx.tool_registry.execute(tool_call, agent_name=self.name, ctx=self.ctx),
                    timeout=60.0,
                )
                self.ctx.circuit_breaker.record_success(tool_name)
                return json.dumps(result, ensure_ascii=False)[:4000]
            except asyncio.TimeoutError:
                self.ctx.circuit_breaker.record_failure(tool_name)
                if attempt < max_retries:
                    continue
                return json.dumps({"error": f"工具 {tool_name} 执行超时"}, ensure_ascii=False)
            except Exception as e:
                self.ctx.circuit_breaker.record_failure(tool_name)
                if attempt < max_retries:
                    continue
                return json.dumps({"error": f"工具执行失败: {str(e)}"}, ensure_ascii=False)

    async def send_message(self, receiver: str, content: Any, msg_type: str = "inform") -> AgentMessage:
        msg = AgentMessage(
            sender=self.name,
            receiver=receiver,
            message_type=msg_type,
            content=content,
        )
        await self.ctx.message_bus.send(msg)
        return msg

    async def ask_agent(self, agent_name: str, question: str, timeout: float = 60.0) -> Any:
        await self.send_message(agent_name, question, "question")
        response = await self.ctx.message_bus.receive(self.name, timeout=timeout)
        if response and response.message_type == "answer":
            return response.content
        return None


# 兼容别名
BaseAgent = Agent
