from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from core.skill_engine.registry import SkillRegistry
from core.skill_engine.base import SkillContext
from services.database import get_db
from services.middleware.rbac_middleware import get_current_user, load_project_with_access, require_permission
from services.llm_factory import get_llm_gateway
from services.models import User

router = APIRouter(dependencies=[Depends(get_current_user)])


@router.get("/")
async def list_skills():
    registry = SkillRegistry.instance()
    return {"skills": registry.list_all()}


@router.get("/{skill_name}")
async def get_skill_detail(skill_name: str):
    registry = SkillRegistry.instance()
    if not registry.has(skill_name):
        raise HTTPException(status_code=404, detail=f"Skill '{skill_name}' 未找到")
    cls = registry.get(skill_name)
    return {
        "name": cls.name,
        "description": cls.description,
        "category": cls.category,
        "version": cls.version,
        "triggers": cls.triggers,
    }


@router.post("/{skill_name}/execute")
async def execute_skill(
    skill_name: str,
    parameters: dict,
    project_id: str = "",
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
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

    gateway = get_llm_gateway()
    skill_cls = registry.get(skill_name)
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
