from __future__ import annotations

from collections import OrderedDict
from typing import Any


def _step(
    agent: str,
    task: str,
    timeout: int,
    review: bool = False,
    *,
    optional: bool = False,
) -> dict[str, Any]:
    return {
        "agent": agent,
        "task": task,
        "timeout": timeout,
        "require_review": review,
        "optional": optional,
    }


OPTIONAL_STEPS: frozenset[str] = frozenset({
    "check",
    "final_check",
    "format",
    "format_check",
})

# 流程模板顺序：interpret -> outline -> content -> check -> final_check -> export -> format
# 先导出 docx，再对导出文档执行排版美化/校验（避免 format 阶段无 docx 可处理）
PIPELINE_TEMPLATES: dict[str, OrderedDict[str, dict[str, Any]]] = {
    "bid_generation": OrderedDict([
        ("interpret",   _step("tender_interpret_agent", "解读招标文件，提取关键信息", 180)),
        ("outline",     _step("outline_agent",          "基于解读结果生成投标大纲", 120, True)),
        ("content",     _step("content_agent",          "根据大纲逐章节生成投标内容", 300)),
        ("check",       _step("compliance_check_agent", "全面检查投标文件的合规性", 120, optional=True)),
        ("final_check", _step("final_check_agent",      "终审全面检查、20项自查清单与风险评分", 180, optional=True)),
        ("export",      _step("export_agent",           "导出最终投标文件", 60)),
        ("format",      _step("format_agent",           "排版美化并校验导出的投标文件", 60, optional=True)),
    ]),
    "bid_check": OrderedDict([
        ("check",        _step("compliance_check_agent", "全面合规检查", 120)),
        ("final_check",  _step("final_check_agent",      "终审自查清单与风险评分", 180, optional=True)),
        ("format_check", _step("format_agent",           "格式检查", 60, optional=True)),
    ]),
    "full_analysis": OrderedDict([
        ("interpret", _step("tender_interpret_agent", "15维度深度解读招标文件", 180)),
        ("risk",      _step("tender_interpret_agent", "风险预警分析", 60)),
    ]),
}
