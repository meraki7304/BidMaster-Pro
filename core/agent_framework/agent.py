from __future__ import annotations

import asyncio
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


class Agent(ABC):
    name: str = ""
    description: str = ""
    version: str = "1.0.0"
    system_prompt: str = ""
    default_model: str | None = None
    default_temperature: float = 0.3
    default_max_tokens: int | None = None
    enabled: bool = True
    config_key: str = ""

    available_tools: list[str] = []

    def __init__(self, ctx: AgentContext):
        self.ctx = ctx
        # 熔断器兜底：所有创建路径（含 AgentPool 透传 parent_ctx）都不保证已初始化
        if ctx.circuit_breaker is None:
            from core.agent_framework.circuit_breaker import CircuitBreaker

            ctx.circuit_breaker = CircuitBreaker()
        self._memory = AgentMemory(
            window_size=ctx.parameters.get("memory_window", 10),
            db=ctx.db,
        )

    def ensure_enabled(self) -> None:
        """若该 Agent 已在平台设置中停用，立即抛出 AgentDisabledError。"""
        if not self.enabled:
            from services.llm_factory import AgentDisabledError

            key = self.config_key or self.name
            raise AgentDisabledError(key, self.description or self.name)

    @abstractmethod
    async def run(self, task: str, **kwargs) -> AgentResult:
        ...

    async def think_and_act(self, task: str, max_iterations: int = 10) -> AgentResult:
        self.ensure_enabled()

        messages = [
            {"role": "system", "content": self.system_prompt},
            *self._memory.get_context(),
            {"role": "user", "content": task},
        ]
        tool_calls_log: list[dict] = []

        for _ in range(max_iterations):
            call_kwargs: dict[str, Any] = {
                "messages": messages,
                "tools": self.ctx.tool_registry.list_schemas(self.name) if self.ctx.tool_registry else None,
                "tool_choice": "auto",
                "model": self.default_model,
                "temperature": self.default_temperature,
            }
            if self.default_max_tokens is not None and _accepts_kwarg(
                self.ctx.llm.chat_with_tools, "max_tokens"
            ):
                call_kwargs["max_tokens"] = self.default_max_tokens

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
