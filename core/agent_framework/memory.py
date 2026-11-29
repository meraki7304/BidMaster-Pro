from collections import deque
from dataclasses import dataclass, field
from typing import Any


@dataclass
class AgentMemory:
    """标书场景记忆管理：静态上下文 + 滑动窗口。

    双层设计：
    - 静态上下文 (static_context)：存储 DB 恢复的摘要信息，永不随窗口滑动丢失
    - 滑动窗口 (working_memory)：仅存合法的 user / 纯文本 assistant 跨轮最终消息，
      严禁将孤立 role:"tool" 或无 tool_calls 的工具调用占位消息写入跨轮记忆。
    """

    window_size: int = 10
    db: Any = None
    _working_memory: deque = field(default_factory=deque, init=False, repr=False)
    _static_context: list[dict] = field(default_factory=list, init=False, repr=False)

    def __post_init__(self):
        self._working_memory = deque(maxlen=self.window_size)

    def add_message(self, role: str, content: str):
        """添加消息：system 归入静态上下文；仅合法 user/assistant 文本进滑动窗口，绝不存 role:'tool'。"""
        role_norm = (role or "").strip().lower()
        text = "" if content is None else str(content)
        if role_norm == "system":
            if text.strip():
                self.add_static_context("system", text)
            return
        if role_norm not in ("user", "assistant"):
            # 严禁将孤立 role:"tool" 写入跨轮 _working_memory
            return
        self._working_memory.append({"role": role_norm, "content": text})

    def add_static_context(self, role: str, content: str):
        """添加静态上下文（永不丢弃，用于DB恢复的摘要信息）"""
        role_norm = (role or "system").strip().lower()
        if role_norm not in ("system", "user", "assistant"):
            role_norm = "system"
        self._static_context.append({"role": role_norm, "content": str(content or "")})

    def add_exchange(self, user: str, assistant: str):
        """添加一次合法的 user → 纯文本 assistant 最终问答对。"""
        self._working_memory.append({"role": "user", "content": str(user or "")})
        self._working_memory.append({"role": "assistant", "content": str(assistant or "")})

    def get_context(self) -> list[dict]:
        """获取完整上下文：静态上下文 + 滑动窗口（仅包含合法的 user / assistant 文本消息）。"""
        safe_working = [
            {"role": m["role"], "content": str(m.get("content") or "")}
            for m in self._working_memory
            if isinstance(m, dict) and m.get("role") in ("user", "assistant")
        ]
        return list(self._static_context) + safe_working

    async def restore_from_db(self, project_id: str):
        """从DB恢复静态上下文——不会被滑动窗口挤出。

        与滑动窗口的区别：静态上下文始终保留在消息列表头部，
        确保 Agent 在长 ReAct 循环中不会忘记已有状态。
        """
        if not self.db:
            return
        from sqlalchemy import select

        from services.models import Analysis, Chapter, Outline

        # 清空旧静态上下文（恢复时重建）
        self._static_context.clear()

        result = await self.db.execute(
            select(Analysis).where(Analysis.project_id == project_id)
        )
        analysis = result.scalar_one_or_none()
        if analysis and analysis.dimensions:
            self.add_static_context("system",
                f"已有解读结果，包含维度：{list(analysis.dimensions.keys())}")

        result = await self.db.execute(
            select(Outline).where(Outline.project_id == project_id)
        )
        outline = result.scalar_one_or_none()
        if outline and outline.tree:
            # Outline.tree 恒为 dict {"chapters": [...]}，历史数据偶有 list
            chapters = (
                outline.tree.get("chapters", [])
                if isinstance(outline.tree, dict)
                else (outline.tree if isinstance(outline.tree, list) else [])
            )
            self.add_static_context("system",
                f"已有大纲，共 {len(chapters)} 个章节")

        result = await self.db.execute(
            select(Chapter).where(Chapter.project_id == project_id)
        )
        chapters = result.scalars().all()
        if chapters:
            completed = [c for c in chapters if c.status == "generated"]
            self.add_static_context("system",
                f"已有 {len(completed)}/{len(chapters)} 个章节已生成")
