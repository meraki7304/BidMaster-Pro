from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from core.agent_framework.agent import Agent
from core.agent_framework.types import AgentResult, ToolCallItem


class FormatAgent(Agent):
    name = "format_agent"
    config_key = "format"
    description = "排版专家：文档格式化和排版美化"
    system_prompt = """你是投标文件排版专家。你可以使用以下工具完成任务：
1. docx_export - 将项目章节导出为 DOCX
2. docx_format - DOCX格式排版与版式检查
3. pdf_export - PDF导出
4. revision_diff - 版本差异对比

排版原则：
- 严格按照招标文件格式要求执行
- 保持目录结构清晰，页码连续
- 表格、图片排版符合规范"""
    default_temperature: float = 0.1
    default_max_tokens: int | None = 4096
    default_max_iterations: int = 6
    available_tools: list[str] = [
        "docx_export", "docx_format", "pdf_export", "revision_diff",
    ]

    def _discover_docx_path(self, project_id: str, kwargs: dict[str, Any]) -> str:
        # 1. 显式参数优先
        explicit = str(kwargs.get("file_path") or kwargs.get("docx_path") or "").strip()
        if explicit and Path(explicit).is_file():
            return explicit

        # 2. 上游 export 步骤产物
        prev = kwargs.get("previous_results")
        if isinstance(prev, dict):
            export_res = prev.get("export")
            if isinstance(export_res, dict):
                for key in ("output_path", "docx_path", "file_path"):
                    cand = str(export_res.get(key) or "").strip()
                    if cand and Path(cand).is_file():
                        return cand

        # 3. 扫描项目导出目录中最新的 .docx 文件
        if project_id:
            try:
                from core.settings import get_settings

                exports_dir = get_settings().get_exports_dir()
                candidates: list[Path] = []
                proj_dir = exports_dir / project_id
                if proj_dir.is_dir():
                    candidates.extend(proj_dir.glob("*.docx"))
                if exports_dir.is_dir():
                    for f in exports_dir.glob("*.docx"):
                        if project_id in f.name or project_id[:8] in f.name:
                            candidates.append(f)
                if candidates:
                    latest = max(candidates, key=lambda p: p.stat().st_mtime)
                    return str(latest)
            except Exception:
                pass
        return ""

    async def run(self, task: str, **kwargs) -> AgentResult:
        self.ensure_enabled()
        if not self.enable_project_context:
            self._memory._static_context.clear()
        project_id = kwargs.get("project_id") or self.ctx.project_id or ""
        template = str(kwargs.get("template") or "通用标准标书")
        mode = str(kwargs.get("mode") or ("check" if "检查" in (task or "") else "format"))

        if self.ctx.tool_registry:
            docx_path = self._discover_docx_path(project_id, kwargs)
            export_data: dict[str, Any] | None = None

            # 若尚未导出 docx 且存在 project_id，先确定性执行 docx_export
            if not docx_path and project_id:
                exp_res = await self.ctx.tool_registry.execute(
                    ToolCallItem(
                        id="format_auto_docx_export",
                        function_name="docx_export",
                        arguments=json.dumps({"template": template}, ensure_ascii=False),
                    ),
                    agent_name=self.name,
                    ctx=self.ctx,
                )
                if isinstance(exp_res, dict) and "error" not in exp_res:
                    export_data = exp_res
                    for key in ("output_path", "docx_path", "file_path"):
                        cand = str(exp_res.get(key) or "").strip()
                        if cand and Path(cand).is_file():
                            docx_path = cand
                            break
                elif isinstance(exp_res, dict) and "error" in exp_res:
                    return AgentResult(
                        success=False,
                        error=str(exp_res["error"]),
                        data=exp_res,
                    )

            if docx_path:
                fmt_config = kwargs.get("config") or (
                    {"heading_level_shift": 1} if project_id else {}
                )
                fmt_res = await self.ctx.tool_registry.execute(
                    ToolCallItem(
                        id="format_docx_exec",
                        function_name="docx_format",
                        arguments=json.dumps(
                            {
                                "file_path": docx_path,
                                "template": template,
                                "mode": mode,
                                "config": fmt_config,
                            },
                            ensure_ascii=False,
                        ),
                    ),
                    agent_name=self.name,
                    ctx=self.ctx,
                )
                if isinstance(fmt_res, dict) and "error" in fmt_res:
                    return AgentResult(success=False, error=str(fmt_res["error"]), data=fmt_res)
                return AgentResult(
                    success=True,
                    data={
                        "file_path": docx_path,
                        "mode": mode,
                        "template": template,
                        "export": export_data,
                        "format_result": fmt_res,
                    },
                )

        # 无可用项目/文件上下文时回退 ReAct
        return await self.think_and_act(
            task,
            max_iterations=kwargs.get("max_iterations", self.default_max_iterations),
        )
