from __future__ import annotations

import json
from typing import Any

from core.agent_framework.agent import Agent
from core.agent_framework.types import AgentResult, ToolCallItem


class ContentAgent(Agent):
    name = "content_agent"
    config_key = "content"
    description = "内容撰写师：根据大纲逐章节生成投标内容，按需配图"
    system_prompt = """你是投标文件内容撰写师。你可以使用以下工具完成任务：
1. chapter_generate - 逐章节/逐子小节生成投标内容（传入完整 chapter_outline JSON 时会自动按叶子小节逐节生成并做完整性补齐）
2. content_expand - 扩写/细化已有内容
3. image_generate - 生成配图（仅限技术方案/实施方案类章节的流程图、架构图等）
4. query_analysis_db - 查询解读结果（DB优先，~5ms）
5. query_outline_db - 查询大纲结构（DB优先，~5ms）
6. ask_outline_agent - 向大纲Agent确认结构疑问（仅DB无法满足时，~5-15s）

工作原则：
- 严格遵守大纲目录边界（尤其是自定义或格式锁定章节）：调用 chapter_generate 时必须完整传入该章的 chapter_outline 节点树（含全部 children），严禁在封面、索引表、报价/价格文件、资格证明或标准附件章节中塞入技术架构或通用企业宣传套话
- 表单与标准附件必须严格保留招标文件原始表头列名与字段顺序，优先使用企业档案占位符（{{company.*}} 等）和知识库事实对位填空，缺失项标注【待补：字段名】
- 跨章节证照按分册作用域去重：同一分册内同一单实例证照（如 [[证照:business_license]]）仅在唯一主挂载小节输出一次，其余小节以规范交叉引用说明
- 仅在技术方案（tech）与实施方案（impl）类章节按需配图或标注 [插图位置]，封面、报价、偏离表、资格证明与标准附件严禁配图
- 优先通过DB获取大纲和解读信息，减少Agent间通信开销"""
    default_temperature: float = 0.6
    default_max_iterations: int = 15
    available_tools: list[str] = [
        "chapter_generate", "content_expand", "image_generate",
        "query_tender_doc_db", "query_analysis_db", "query_outline_db",
        "query_chapter_db", "ask_outline_agent",
    ]

    async def run(self, task: str, **kwargs) -> AgentResult:
        self.ensure_enabled()
        project_id = kwargs.get("project_id", "")

        # DB恢复记忆上下文
        if self.enable_project_context:
            if project_id and self.ctx.db:
                try:
                    await self._memory.restore_from_db(project_id)
                except Exception:
                    pass
        else:
            self._memory._static_context.clear()

        return await self.think_and_act(
            task,
            max_iterations=kwargs.get("max_iterations", self.default_max_iterations),
        )