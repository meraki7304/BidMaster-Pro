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
VersionSource = Literal["initial", "manual_edit", "ai_refill"]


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

    def to_slot(self) -> TemplateSlot:
        return TemplateSlot(
            field_id=self.field_id,
            location=self.location,
            section_type=self.section_type,
            label=self.label,
            current_value=self.current_value,
            context_hint=self.context_hint,
            anchor=dict(self.anchor or {}),
        )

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


class TemplateFillVersionModel(BaseModel):
    version_id: str
    version_no: int
    source: VersionSource = "initial"
    note: str = ""
    changed_field_ids: list[str] = Field(default_factory=list)
    changed_field_labels: list[str] = Field(default_factory=list)
    values_snapshot: dict[str, str] = Field(default_factory=dict)
    filled_count: int = 0
    total_fields: int = 0
    created_at: str = ""


class TemplateFillResponseModel(BaseModel):
    session_id: str
    original_filename: str
    output_filename: str
    summary: FillResultSummary
    fields: list[TemplateFillFieldModel] = Field(default_factory=list)
    current_version_id: str = ""
    current_version_no: int = 1
    version_count: int = 1
    versions: list[TemplateFillVersionModel] = Field(default_factory=list)
    refilled_field_ids: list[str] = Field(default_factory=list)
    locked_field_count: int = 0


class ApplyEditsRequest(BaseModel):
    session_id: str
    updates: dict[str, str] = Field(default_factory=dict)


class RefillFieldsRequest(BaseModel):
    session_id: str
    field_ids: list[str] = Field(default_factory=list)
    instruction: str = ""
    kb_names: list[str] | None = None
    current_values: dict[str, str] | None = None


class RestoreVersionRequest(BaseModel):
    current_values: dict[str, str] | None = None


class TemplateFillVersionsResponseModel(BaseModel):
    session_id: str
    current_version_id: str = ""
    current_version_no: int = 1
    version_count: int = 0
    versions: list[TemplateFillVersionModel] = Field(default_factory=list)
