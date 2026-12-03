"""需求书 / 标准 Word 模板智能填充模块（无损解析 -> 多源零幻觉匹配 -> 原格式回写）。"""
from __future__ import annotations

from services.template_filler.models import (
    FillResultSummary,
    FilledField,
    RefillFieldsRequest,
    RestoreVersionRequest,
    TemplateFillResponseModel,
    TemplateFillVersionModel,
    TemplateFillVersionsResponseModel,
    TemplateSlot,
)
from services.template_filler.parser import parse_docx_template
from services.template_filler.writer import write_filled_docx

__all__ = [
    "FillResultSummary",
    "FilledField",
    "RefillFieldsRequest",
    "RestoreVersionRequest",
    "TemplateFillResponseModel",
    "TemplateFillVersionModel",
    "TemplateFillVersionsResponseModel",
    "TemplateSlot",
    "parse_docx_template",
    "write_filled_docx",
]
