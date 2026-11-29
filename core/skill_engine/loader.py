from __future__ import annotations

import importlib
import importlib.util
from pathlib import Path
from typing import Any

import yaml

from core.exceptions import SkillNotFoundError
from core.skill_engine.base import Skill, SkillContext, SkillResult
from core.skill_engine.registry import SkillRegistry

# 仅含 SKILL.md 时，按内置技能名自动绑定到对应 Python 实现类（避免热重载破坏内置执行逻辑）
_BUILTIN_SKILL_IMPL_MAP: dict[str, str] = {
    "tender_interpret": "services.interpret.skills.tender_interpret_skill:TenderInterpretSkill",
    "content_gen": "services.generate.skills.content_gen_skill:ContentGenSkill",
    "compliance_check": "services.check.skills.compliance_check_skill:ComplianceCheckSkill",
    "docx_format": "services.format.skills.docx_format_skill:DocxFormatSkill",
}


class SkillLoader:
    def __init__(self, skills_dir: Path | str):
        self.skills_dir = Path(skills_dir)
        self._loaded_skills: dict[str, dict[str, Any]] = {}

    def load_all(self) -> dict[str, dict[str, Any]]:
        self._loaded_skills.clear()
        if not self.skills_dir.exists():
            return {}
        for category_dir in sorted(self.skills_dir.iterdir()):
            if not category_dir.is_dir():
                continue
            for skill_dir in sorted(category_dir.iterdir()):
                if not skill_dir.is_dir():
                    continue
                skill_md = skill_dir / "SKILL.md"
                skill_py = skill_dir / "skill.py"
                if skill_md.exists() or skill_py.exists():
                    meta, body = (
                        self._parse_skill_md_with_body(skill_md)
                        if skill_md.exists()
                        else ({"name": skill_dir.name, "category": category_dir.name}, "")
                    )
                    meta.setdefault("name", skill_dir.name)
                    meta.setdefault("category", category_dir.name)
                    self._loaded_skills[meta["name"]] = {
                        "meta": meta,
                        "body": body,
                        "dir": skill_dir,
                        "skill_md": skill_md if skill_md.exists() else None,
                        "module": skill_py,
                    }
        return self._loaded_skills

    def get_skill_class(self, name: str) -> type[Skill]:
        info = self._loaded_skills.get(name)
        if not info:
            raise SkillNotFoundError(f"Skill '{name}' 未找到")

        module_path = info.get("module")
        if module_path and Path(module_path).exists():
            return self._load_from_python_file(name, Path(module_path))

        # 无 skill.py 但有 SKILL.md：优先绑定声明的/内置的 Skill 类，其次构建声明式 Markdown Skill
        meta = info.get("meta") or {}
        body = info.get("body") or ""
        if info.get("skill_md") or meta:
            return self._resolve_or_build_markdown_skill(name, meta, body)

        raise SkillNotFoundError(f"Skill '{name}' 既无 skill.py 也无有效 SKILL.md")

    def _load_from_python_file(self, name: str, module_path: Path) -> type[Skill]:
        spec = importlib.util.spec_from_file_location(f"skills.{name}", str(module_path))
        if not spec or not spec.loader:
            raise SkillNotFoundError(f"Skill '{name}' 模块加载失败")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        for attr_name in dir(module):
            attr = getattr(module, attr_name)
            if isinstance(attr, type) and issubclass(attr, Skill) and attr is not Skill:
                return attr
        raise SkillNotFoundError(f"Skill '{name}' 中未找到Skill子类")

    def _resolve_or_build_markdown_skill(
        self,
        name: str,
        meta: dict[str, Any],
        body: str,
    ) -> type[Skill]:
        # 1. frontmatter 显式声明 implementation 或命中内置映射表
        impl_ref = str(
            meta.get("implementation")
            or (meta.get("metadata") or {}).get("implementation")
            or _BUILTIN_SKILL_IMPL_MAP.get(name, "")
        ).strip()
        if impl_ref and ":" in impl_ref:
            mod_name, cls_name = impl_ref.split(":", 1)
            mod = importlib.import_module(mod_name)
            cls = getattr(mod, cls_name, None)
            if isinstance(cls, type) and issubclass(cls, Skill):
                cls.skill_doc = body
                cls.skill_md_meta = meta
                return cls

        # 2. SkillRegistry 中已注册同名内置 Skill 时直接复用
        registry = SkillRegistry.instance()
        if registry.has(name):
            cls = registry.get(name)
            cls.skill_doc = body
            cls.skill_md_meta = meta
            return cls

        # 3. 构造声明式 Markdown Skill（支持热加载纯 SKILL.md 技能）
        raw_triggers = meta.get("triggers")
        if raw_triggers is None and isinstance(meta.get("metadata"), dict):
            raw_triggers = meta["metadata"].get("triggers")
        skill_triggers = [str(t) for t in (raw_triggers or []) if str(t).strip()]

        skill_name = str(meta.get("name") or name)
        skill_desc = str(meta.get("description") or f"声明式技能: {skill_name}")
        skill_cat = str(meta.get("category") or "general")
        skill_ver = str(meta.get("version") or "1.0.0")
        skill_body = body
        skill_meta = meta

        class _DeclarativeMarkdownSkill(Skill):
            name = skill_name
            description = skill_desc
            category = skill_cat
            version = skill_ver
            triggers = skill_triggers
            skill_doc = skill_body
            skill_md_meta = skill_meta

            async def execute(self, ctx: SkillContext) -> SkillResult:
                if ctx.llm is None:
                    return SkillResult(
                        success=True,
                        data={"skill": self.name, "doc": self.skill_doc, "parameters": ctx.parameters},
                    )
                user_input = (
                    ctx.parameters.get("input")
                    or ctx.parameters.get("prompt")
                    or ctx.parameters.get("text")
                    or str(ctx.parameters)
                )
                messages = [
                    {
                        "role": "system",
                        "content": f"请严格按照以下技能规范执行任务：\n\n{self.skill_doc or self.description}",
                    },
                    {"role": "user", "content": str(user_input)},
                ]
                output = await ctx.llm.chat(messages=messages)
                return SkillResult(
                    success=True,
                    data={"skill": self.name, "output": output},
                )

        _DeclarativeMarkdownSkill.__name__ = f"DeclarativeSkill_{skill_name}"
        return _DeclarativeMarkdownSkill

    def _parse_skill_md(self, path: Path) -> dict:
        meta, _ = self._parse_skill_md_with_body(path)
        return meta

    def _parse_skill_md_with_body(self, path: Path) -> tuple[dict[str, Any], str]:
        content = path.read_text(encoding="utf-8")
        if content.startswith("---"):
            parts = content.split("---", 2)
            if len(parts) >= 3:
                try:
                    loaded = yaml.safe_load(parts[1])
                    meta = loaded if isinstance(loaded, dict) else {}
                    return meta, parts[2].strip()
                except yaml.YAMLError:
                    pass
        return {"name": path.parent.name}, content.strip()
