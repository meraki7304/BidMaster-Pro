"""模板智能填充核心数据结构与 API 响应模型。"""
from __future__ import annotations

from dataclasses import asdict, dataclass, field
from typing import Any, Literal

from pydantic import BaseModel, Field

SectionType = Literal[
    "table_kv",
    "table_row",
    "paragraph_blank",
    "inline_placeholder",
]
FieldStatus = Literal["filled", "unfilled"]


@dataclass
class TemplateSlot:
    """从 .docx 模板解析出的单个可填充槽位。"""

    field_id: str
    location: str
    section_type: str
    label: str
    current_value: str = ""
    context_hint: str = ""
    anchor: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class FilledField:
    """经过本地企业档案 / 知识库匹配或人工编辑后的字段状态。"""

    field_id: str
    location: str
    section_type: str
    label: str
    filled_value: str = ""
    status: FieldStatus = "unfilled"
    source: str = ""
    evidence: str = ""
    current_value: str = ""
    context_hint: str = ""
    anchor: dict[str, Any] = field(default_factory=dict)

    def to_public_dict(self) -> dict[str, Any]:
        return {
            "field_id": self.field_id,
            "location": self.location,
            "section_type": self.section_type,
            "label": self.label,
            "filled_value": self.filled_value,
            "status": self.status,
            "source": self.source,
            "evidence": self.evidence,
        }

    def to_storage_dict(self) -> dict[str, Any]:
        return {
            "field_id": self.field_id,
            "location": self.location,
            "section_type": self.section_type,
            "label": self.label,
            "filled_value": self.filled_value,
            "status": self.status,
            "source": self.source,
            "evidence": self.evidence,
            "current_value": self.current_value,
            "context_hint": self.context_hint,
            "anchor": self.anchor,
        }

    @classmethod
    def from_storage_dict(cls, data: dict[str, Any]) -> "FilledField":
        val = str(data.get("filled_value") or "")
        raw_status = str(data.get("status") or "")
        status: FieldStatus = "filled" if (raw_status == "filled" and val.strip()) else "unfilled"
        return cls(
            field_id=str(data.get("field_id") or ""),
            location=str(data.get("location") or ""),
            section_type=str(data.get("section_type") or "paragraph_blank"),
            label=str(data.get("label") or ""),
            filled_value=val,
            status=status,
            source=str(data.get("source") or ""),
            evidence=str(data.get("evidence") or ""),
            current_value=str(data.get("current_value") or ""),
            context_hint=str(data.get("context_hint") or ""),
            anchor=dict(data.get("anchor") or {}),
        )


class FillResultSummary(BaseModel):
    total_fields: int = 0
    filled_count: int = 0
    unfilled_count: int = 0


class TemplateFillFieldModel(BaseModel):
    field_id: str
    location: str
    section_type: str
    label: str
    filled_value: str = ""
    status: FieldStatus = "unfilled"
    source: str = ""
    evidence: str = ""


class TemplateFillResponseModel(BaseModel):
    session_id: str
    original_filename: str
    output_filename: str
    summary: FillResultSummary
    fields: list[TemplateFillFieldModel] = Field(default_factory=list)


class ApplyEditsRequest(BaseModel):
    session_id: str
    updates: dict[str, str] = Field(default_factory=dict)
