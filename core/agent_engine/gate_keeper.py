from __future__ import annotations

import json
import re
from pathlib import Path
from datetime import datetime

_STAGE_NAME_RE = re.compile(r"^[a-z0-9_]+$")

# 流水线全部审核闸门（与 multi_agent_pipeline_skill.PIPELINE_STAGES 的 gate 字段对应）
GATE_DEFINITIONS: list[dict] = [
    {"stage": "interpret_review", "label": "招标解读审核", "items": ["关键信息提取完整", "评分办法识别准确", "废标项已标注"]},
    {"stage": "outline_review", "label": "大纲审核", "items": ["覆盖全部评分项", "章节结构合理", "页码分配适当"]},
    {"stage": "content_review", "label": "内容生成审核", "items": ["内容与大纲一致", "无离题内容", "引用准确"]},
    {"stage": "check_review", "label": "质量检查审核", "items": ["无高风险问题", "合规性通过", "关键点无遗漏"]},
    {"stage": "format_review", "label": "格式排版审核", "items": ["格式符合招标要求", "目录页码正确", "图表清晰"]},
    {"stage": "final_review", "label": "终审", "items": ["全文一致性", "签字盖章页齐全", "可导出提交"]},
]


class GateKeeper:
    def __init__(self, projects_root: Path | str | None = None):
        if projects_root is None:
            from core.settings import get_settings

            self.projects_root = get_settings().get_projects_dir()
        else:
            self.projects_root = Path(projects_root)

    def _project_stages_dir(self, project_id: str) -> Path:
        pid = str(project_id or "").strip()
        if (
            not pid
            or pid in (".", "..")
            or "/" in pid
            or "\\" in pid
            or ".." in pid
            or "\x00" in pid
        ):
            raise ValueError(f"非法项目ID: {project_id!r}")
        root_resolved = self.projects_root.resolve()
        project_dir = (self.projects_root / pid).resolve()
        try:
            project_dir.relative_to(root_resolved)
        except ValueError as e:
            raise ValueError(f"项目路径越界: {project_id!r}") from e
        if project_dir == root_resolved:
            raise ValueError(f"非法项目ID: {project_id!r}")
        return (project_dir / ".stages").resolve()

    def _stage_file(self, project_id: str, stage: str) -> Path:
        stages_root = self._project_stages_dir(project_id)
        if not isinstance(stage, str) or not _STAGE_NAME_RE.fullmatch(stage):
            raise ValueError(f"非法闸门阶段名: {stage!r}")
        gate_file = (stages_root / stage / ".reviewed").resolve()
        try:
            gate_file.relative_to(stages_root)
        except ValueError as e:
            raise ValueError(f"闸门路径越界: {stage!r}") from e
        return gate_file

    def is_passed(self, project_id: str, stage: str) -> bool:
        gate_file = self._stage_file(project_id, stage)
        return gate_file.exists()

    def mark_passed(self, project_id: str, stage: str, reviewer: str, notes: str = ""):
        gate_file = self._stage_file(project_id, stage)
        try:
            gate_file.parent.mkdir(parents=True, exist_ok=True)
            gate_data = {
                "stage": stage,
                "reviewer": reviewer,
                "timestamp": datetime.now().isoformat(),
                "notes": notes,
            }
            gate_file.write_text(json.dumps(gate_data, ensure_ascii=False, indent=2), encoding="utf-8")
        except OSError as e:
            raise RuntimeError(f"写入闸门文件失败: {e}") from e

    def reset(self, project_id: str, stage: str):
        gate_file = self._stage_file(project_id, stage)
        if gate_file.exists():
            gate_file.unlink()

    def get_gate_info(self, project_id: str, stage: str) -> dict | None:
        gate_file = self._stage_file(project_id, stage)
        if not gate_file.exists():
            return None
        try:
            return json.loads(gate_file.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, Exception):
            return None

    def list_passed_stages(self, project_id: str) -> list[str]:
        stages_dir = self._project_stages_dir(project_id)
        if not stages_dir.exists():
            return []
        return sorted([d.name for d in stages_dir.iterdir() if d.is_dir() and (d / ".reviewed").exists()])

    def list_gates(self, project_id: str) -> list[dict]:
        """返回流水线全部闸门及其状态（confirmed=已确认，pending=待确认）。"""
        passed = set(self.list_passed_stages(project_id))
        gates: list[dict] = []
        for idx, definition in enumerate(GATE_DEFINITIONS, start=1):
            stage = definition["stage"]
            gate = {
                "order": idx,
                "stage": stage,
                "label": definition["label"],
                "items": definition["items"],
                "status": "confirmed" if stage in passed else "pending",
            }
            if stage in passed:
                info = self.get_gate_info(project_id, stage)
                if info:
                    gate["review"] = {
                        "reviewer": info.get("reviewer", ""),
                        "timestamp": info.get("timestamp", ""),
                        "notes": info.get("notes", ""),
                    }
            gates.append(gate)
        return gates
