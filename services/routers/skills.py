from __future__ import annotations

import inspect
import re
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from core.settings import get_bundle_root
from core.skill_engine.registry import SkillRegistry
from core.skill_engine.base import SkillContext
from services.database import get_db
from services.middleware.rbac_middleware import get_current_user, load_project_with_access, require_permission
from services.llm_factory import get_agent_llm, get_llm_gateway, normalize_skill_names
from services.models import AgentConfig, User

router = APIRouter(dependencies=[Depends(get_current_user)])

_SKILL_NAME_AGENT_MAP: dict[str, str] = {
    "full_check": "final_check",
    "outline_gen": "outline",
    "structure_template": "outline",
    "score_coverage": "outline",
    "mandatory_req_extract": "interpret",
    "bid_docx_export": "export",
    "pdf_export": "export",
    "bid_package": "export",
    "docx_format": "format",
    "revision": "format",
}

_SKILL_CATEGORY_AGENT_MAP: dict[str, str] = {
    "interpret": "interpret",
    "outline": "outline",
    "generate": "content",
    "content": "content",
    "check": "check",
    "final_check": "final_check",
    "format": "format",
    "export": "export",
}

# 按 C1 契约：停用开关仅拦截调用 LLM 的入口；纯确定性无 LLM 技能不受停用阻断
_NON_LLM_SKILLS: frozenset[str] = frozenset({
    "selfcheck_list",
    "risk_score",
    "check_report_export",
    "bid_docx_export",
    "pdf_export",
    "bid_package",
    "revision",
    "interpret_export",
    "whitelist_filter",
})


def _resolve_skill_agent_key(skill_name: str, category: str) -> str | None:
    if skill_name in _SKILL_NAME_AGENT_MAP:
        return _SKILL_NAME_AGENT_MAP[skill_name]
    cat = (category or "").strip().lower()
    return _SKILL_CATEGORY_AGENT_MAP.get(cat)


_PARAM_GET_RE = re.compile(
    r"""(?:ctx\.parameters|parameters)\s*(?:\.get\(\s*|\[\s*)(['"])([A-Za-z_][A-Za-z0-9_]*)\1"""
)
_INTERNAL_PARAM_KEYS: frozenset[str] = frozenset({"progress_callback"})


def _extract_skill_parameters(cls: type) -> list[str]:
    """从 Skill.execute 源码静态提取读取的参数键（失败时安全返回空列表）。"""
    try:
        src = inspect.getsource(cls.execute)
    except (OSError, TypeError):
        return []
    found: list[str] = []
    seen: set[str] = set()
    for match in _PARAM_GET_RE.finditer(src):
        key = match.group(2)
        if key not in seen and key not in _INTERNAL_PARAM_KEYS:
            seen.add(key)
            found.append(key)
    return found


def _resolve_skill_source_file(cls: type) -> str:
    """返回相对于项目根目录的源码路径，避免暴露宿主机绝对路径。"""
    try:
        raw_file = inspect.getsourcefile(cls) or inspect.getfile(cls)
    except (OSError, TypeError):
        return ""
    if not raw_file:
        return ""
    file_path = Path(raw_file).resolve()
    bundle_root = get_bundle_root().resolve()
    try:
        return file_path.relative_to(bundle_root).as_posix()
    except ValueError:
        return file_path.name


def _load_skill_markdown_doc(skill_name: str, cls: type) -> tuple[str, dict]:
    """优先读取类上已加载的 SKILL.md 文档，其次按技能名扫描 skills 目录。"""
    doc = str(getattr(cls, "skill_doc", "") or "").strip()
    meta = getattr(cls, "skill_md_meta", None)
    if doc:
        return doc, meta if isinstance(meta, dict) else {}

    skills_root = get_bundle_root() / "skills"
    if not skills_root.exists():
        return "", {}

    try:
        from core.skill_engine.loader import SkillLoader

        loader = SkillLoader(skills_root)
        loaded = loader.load_all()
        info = loaded.get(skill_name)
        if info:
            return str(info.get("body") or "").strip(), (
                info.get("meta") if isinstance(info.get("meta"), dict) else {}
            )
    except Exception:
        pass
    return "", {}


def _extract_skill_docstring(cls: type) -> str:
    """提取 Skill 类、execute 方法或所属模块的中文文档说明。"""
    parts: list[str] = []
    cls_doc = (inspect.getdoc(cls) or "").strip()
    if cls_doc:
        parts.append(cls_doc)
    exec_doc = (inspect.getdoc(getattr(cls, "execute", None)) or "").strip()
    if exec_doc and exec_doc not in parts:
        parts.append(exec_doc)
    if not parts:
        mod = inspect.getmodule(cls)
        mod_doc = (inspect.getdoc(mod) or "").strip() if mod else ""
        if mod_doc:
            parts.append(mod_doc)
    return "\n\n".join(parts)


@router.get("/")
async def list_skills():
    registry = SkillRegistry.instance()
    skills_list = []
    for info in registry.list_all():
        name = info["name"]
        category = info.get("category", "")
        skills_list.append({
            **info,
            "agent_key": _resolve_skill_agent_key(name, category),
            "requires_llm": bool(name not in _NON_LLM_SKILLS),
        })
    return {"skills": skills_list}


@router.get("/{skill_name}")
async def get_skill_detail(skill_name: str):
    registry = SkillRegistry.instance()
    if not registry.has(skill_name):
        raise HTTPException(status_code=404, detail=f"Skill '{skill_name}' 未找到")
    cls = registry.get(skill_name)
    agent_key = _resolve_skill_agent_key(cls.name, getattr(cls, "category", ""))
    skill_doc, skill_md_meta = _load_skill_markdown_doc(cls.name, cls)
    return {
        "name": cls.name,
        "description": cls.description,
        "category": cls.category,
        "version": cls.version,
        "triggers": list(cls.triggers or []),
        "agent_key": agent_key,
        "requires_llm": cls.name not in _NON_LLM_SKILLS,
        "class_name": cls.__name__,
        "module": cls.__module__,
        "source_file": _resolve_skill_source_file(cls),
        "docstring": _extract_skill_docstring(cls),
        "parameters": _extract_skill_parameters(cls),
        "skill_doc": skill_doc,
        "skill_md_meta": skill_md_meta,
    }


@router.post("/{skill_name}/execute")
async def execute_skill(
    skill_name: str,
    parameters: dict,
    project_id: str = "",
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_permission("settings.agent")),
):
    registry = SkillRegistry.instance()
    if not registry.has(skill_name):
        raise HTTPException(status_code=404, detail=f"Skill '{skill_name}' 未找到")

    # 兼容直接传参数字典与 {parameters: {...}} 两种请求体结构
    if (
        isinstance(parameters, dict)
        and set(parameters.keys()) == {"parameters"}
        and isinstance(parameters["parameters"], dict)
    ):
        parameters = parameters["parameters"]

    # 指定了 project_id 的技能（解读/生成/导出等）统一做项目归属校验，
    # 防止任意登录用户借通用执行端点操作他人项目（如 skip_gates 绕过审核闸门）
    target_project_id = str(project_id or parameters.get("project_id") or "").strip()
    if target_project_id:
        await load_project_with_access(db, target_project_id, current_user)

    skill_cls = registry.get(skill_name)
    agent_key = _resolve_skill_agent_key(skill_name, getattr(skill_cls, "category", ""))
    effective_agent_key = agent_key
    if agent_key and db is not None:
        rows = {
            row.name: row
            for row in (await db.execute(select(AgentConfig))).scalars().all()
        }
        owner_row = rows.get(agent_key)
        owner_cfg = (
            owner_row.config
            if (owner_row is not None and isinstance(owner_row.config, dict))
            else {}
        )
        if owner_row is not None and bool(owner_cfg.get("skills_customized", False)):
            owner_skills = normalize_skill_names(owner_row.skills)
            if skill_name not in owner_skills:
                bound_agent_key: str | None = None
                for other_name, other_row in rows.items():
                    if other_name == agent_key or not bool(other_row.enabled):
                        continue
                    other_cfg = (
                        other_row.config
                        if isinstance(other_row.config, dict)
                        else {}
                    )
                    if bool(other_cfg.get("skills_customized", False)) and (
                        skill_name in normalize_skill_names(other_row.skills)
                    ):
                        bound_agent_key = other_name
                        break
                if bound_agent_key is None:
                    raise HTTPException(
                        status_code=409,
                        detail=f"技能「{skill_name}」已在「平台设置 → 智能体」中停用，请先重新启用后再执行",
                    )
                effective_agent_key = bound_agent_key

    if effective_agent_key:
        gateway = await get_agent_llm(
            effective_agent_key,
            db,
            require_enabled=(skill_name not in _NON_LLM_SKILLS),
            fallback_gateway=get_llm_gateway(),
        )
    else:
        gateway = get_llm_gateway()
    skill = skill_cls()
    ctx = SkillContext(
        project_id=target_project_id,
        db=db,
        llm=gateway,
        parameters=parameters,
    )
    result = await skill.safe_execute(ctx)
    return {
        "success": result.success,
        "data": result.data,
        "error": result.error,
        "tokens_consumed": result.tokens_consumed,
        "warnings": result.warnings,
    }


@router.post("/reload", dependencies=[Depends(require_permission("settings.agent"))])
async def reload_skills():
    from core.settings import get_bundle_root
    from core.skill_engine.loader import SkillLoader

    # skills 目录优先从只读打包资源根（PyInstaller _MEIPASS / 源码根）加载
    loader = SkillLoader(get_bundle_root() / "skills")
    loaded = loader.load_all()
    registry = SkillRegistry.instance()
    registered: list[str] = []
    errors: list[str] = []
    for name, info in loaded.items():
        try:
            cls = loader.get_skill_class(name)
            registry.register(cls)
            registered.append(name)
        except Exception as e:
            # 不再静默吞掉加载失败：返回真实错误，避免"reload 成功"的假象
            errors.append(f"{name}: {e}")
    return {
        "loaded_skills": registered,
        "loaded_count": len(registered),
        "errors": errors,
    }
