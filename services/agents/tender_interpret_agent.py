from __future__ import annotations

import json
from typing import Any

from core.agent_framework.agent import Agent
from core.agent_framework.types import AgentResult, ToolCallItem


class TenderInterpretAgent(Agent):
    name = "tender_interpret_agent"
    config_key = "interpret"
    description = "招投标解读专家：提取招标文件关键信息、构建评分矩阵、识别风险"
    system_prompt = """你是招投标文件解读专家。你可以使用以下工具完成解读任务：
1. dimension_extract - 提取招标文件中的15个关键维度信息
2. scoring_matrix_build - 构建评分矩阵
3. risk_identify - 识别潜在风险点和废标条款
4. search_knowledge_base - 搜索知识库获取补充信息

工作流程：
- 先使用 dimension_extract 逐维度提取关键信息
- 然后使用 scoring_matrix_build 构建评分矩阵
- 最后使用 risk_identify 进行风险评估
- 遇到不确定的信息时，使用 search_knowledge_base 查询知识库"""
    default_temperature: float = 0.2
    default_max_iterations: int = 10
    available_tools: list[str] = [
        "dimension_extract",
        "scoring_matrix_build",
        "risk_identify",
        "search_knowledge_base",
        "query_tender_doc_db",
        "query_analysis_db",
    ]

    async def run(self, task: str, **kwargs) -> AgentResult:
        self.ensure_enabled()
        # 确定性前置步骤：启用项目上下文时，先从 DB 恢复静态摘要，再追加预加载的招标原文与解读上下文
        project_id = kwargs.get("project_id", "")

        if self.enable_project_context:
            if project_id and self.ctx.db:
                try:
                    await self._memory.restore_from_db(project_id)
                except Exception:
                    pass

            if project_id and self.ctx.db and self.ctx.tool_registry:
                try:
                    doc_res = await self.ctx.tool_registry.execute(
                        ToolCallItem(id="tender_doc_preload", function_name="query_tender_doc_db", arguments=json.dumps({})),
                        agent_name=self.name,
                        ctx=self.ctx,
                    )
                    if isinstance(doc_res, dict) and "error" not in doc_res and doc_res.get("document_text"):
                        self._memory.add_static_context(
                            "system",
                            f"已加载招标文件原文（共 {doc_res['text_length']} 字符）：\n{doc_res['document_text'][:6000]}",
                        )
                except Exception:
                    pass

                try:
                    tool_call = ToolCallItem(
                        id="tender_preload",
                        function_name="query_analysis_db",
                        arguments=json.dumps({}),
                    )
                    result = await self.ctx.tool_registry.execute(
                        tool_call, agent_name=self.name, ctx=self.ctx,
                    )
                    if isinstance(result, dict) and "error" not in result:
                        self._memory.add_static_context(
                            "system",
                            f"已加载招标文件解读上下文：{json.dumps(result, ensure_ascii=False)[:1500]}",
                        )
                except Exception:
                    pass
        else:
            self._memory._static_context.clear()

        # 3. 进入 ReAct 循环
        return await self.think_and_act(
            task,
            max_iterations=kwargs.get("max_iterations", self.default_max_iterations),
        )