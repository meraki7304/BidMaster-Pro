from __future__ import annotations

import json
from typing import Any

from core.agent_framework.agent import Agent
from core.agent_framework.types import AgentResult, ToolCallItem


class ExportAgent(Agent):
    name = "export_agent"
    config_key = "export"
    description = "导出专员：文件打包和多格式导出"
    system_prompt = """你是投标文件导出专员。你可以使用以下工具完成任务：
1. pdf_export - PDF导出
2. docx_export - DOCX导出
3. package_bundle - 打包所有文件（支持 split_volumes=true 按顶层目录拆分为独立分册打包）

导出原则：
- 确保文件完整性和格式正确
- 按招标文件要求确定导出格式（合并整本或按顶层分册拆分导出）
- 打包时包含所有必要的附件和签章"""
    default_temperature: float = 0.0
    default_max_tokens: int | None = 4096
    default_max_iterations: int = 5
    available_tools: list[str] = [
        "pdf_export", "docx_export", "package_bundle",
    ]

    async def run(self, task: str, **kwargs) -> AgentResult:
        self.ensure_enabled()
        if not self.enable_project_context:
            self._memory._static_context.clear()
        project_id = kwargs.get("project_id") or self.ctx.project_id or ""
        template = str(kwargs.get("template") or "通用标准标书")
        split_volumes = bool(kwargs.get("split_volumes", False))

        if project_id and self.ctx.tool_registry:
            if kwargs.get("package") or split_volumes:
                pkg_args: dict[str, Any] = {
                    "template": template,
                    "include_pdf": bool(kwargs.get("include_pdf", False)),
                    "split_volumes": split_volumes,
                }
                for opt_key in ("copy_type", "allow_expired_certs", "company_profile_id", "enable_watermark", "watermark_text"):
                    if opt_key in kwargs and kwargs[opt_key] is not None:
                        pkg_args[opt_key] = kwargs[opt_key]
                res = await self.ctx.tool_registry.execute(
                    ToolCallItem(
                        id="export_volumes" if split_volumes else "export_package",
                        function_name="package_bundle",
                        arguments=json.dumps(pkg_args, ensure_ascii=False),
                    ),
                    agent_name=self.name,
                    ctx=self.ctx,
                )
            else:
                res = await self.ctx.tool_registry.execute(
                    ToolCallItem(
                        id="export_docx",
                        function_name="docx_export",
                        arguments=json.dumps({"template": template}, ensure_ascii=False),
                    ),
                    agent_name=self.name,
                    ctx=self.ctx,
                )
            if isinstance(res, dict) and "error" in res:
                return AgentResult(success=False, error=str(res["error"]), data=res)
            return AgentResult(success=True, data=res)

        return await self.think_and_act(
            task,
            max_iterations=kwargs.get("max_iterations", self.default_max_iterations),
        )
