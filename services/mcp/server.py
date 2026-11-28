from __future__ import annotations

import json
import logging
from typing import Any

logger = logging.getLogger(__name__)

try:
    from mcp.server.fastmcp import FastMCP
except ImportError:
    FastMCP = None

if FastMCP is not None:
    mcp = FastMCP("BidMaster Pro MCP Server")
else:
    class _MCPStub:
        def tool(self, *args, **kwargs):
            def decorator(func):
                return func
            return decorator
        def resource(self, *args, **kwargs):
            def decorator(func):
                return func
            return decorator
        def run(self, *args, **kwargs):
            logger.warning("MCP server not available: 'mcp' package not installed. Install with: pip install mcp")
    mcp = _MCPStub()


async def _system_admin_user(db):
    """MCP 工具以管理员身份直调路由函数（绕过 HTTP 层鉴权依赖）。"""
    from sqlalchemy import select

    from services.models import User

    result = await db.execute(select(User).where(User.role == "admin").limit(1))
    return result.scalar_one_or_none()


_NO_ADMIN_ERROR = json.dumps({"error": "系统中不存在管理员用户"}, ensure_ascii=False)


@mcp.tool()
async def interpret_tender(project_id: str) -> str:
    from services.database import async_session
    from services.routers.interpret import interpret_tender as _interpret
    async with async_session()() as db:
        admin = await _system_admin_user(db)
        if admin is None:
            return _NO_ADMIN_ERROR
        result = await _interpret(project_id, db, current_user=admin)
        await db.commit()  # 直调路由只有 flush，需显式提交持久化
    return json.dumps(result, ensure_ascii=False)


@mcp.tool()
async def generate_outline(project_id: str, mode: str = "aligned") -> str:
    from services.database import async_session
    from services.routers.generate import generate_outline as _gen_outline
    async with async_session()() as db:
        admin = await _system_admin_user(db)
        if admin is None:
            return _NO_ADMIN_ERROR
        result = await _gen_outline(project_id, mode, db, current_user=admin)
        await db.commit()
    return json.dumps(result, ensure_ascii=False)


@mcp.tool()
async def run_compliance_check(project_id: str) -> str:
    from services.database import async_session
    from services.routers.check import check_compliance as _check
    async with async_session()() as db:
        admin = await _system_admin_user(db)
        if admin is None:
            return _NO_ADMIN_ERROR
        result = await _check(project_id, db, current_user=admin)
        await db.commit()
    return json.dumps(result, ensure_ascii=False)


@mcp.tool()
async def run_full_check(project_id: str) -> str:
    from services.database import async_session
    from services.routers.check import full_check as _full
    async with async_session()() as db:
        admin = await _system_admin_user(db)
        if admin is None:
            return _NO_ADMIN_ERROR
        result = await _full(project_id, db, current_user=admin)
        await db.commit()
    return json.dumps(result, ensure_ascii=False)


@mcp.tool()
async def run_selfcheck(project_id: str) -> str:
    from services.database import async_session
    from services.routers.check import run_selfcheck as _selfcheck
    async with async_session()() as db:
        admin = await _system_admin_user(db)
        if admin is None:
            return _NO_ADMIN_ERROR
        result = await _selfcheck(project_id, db, current_user=admin)
        await db.commit()
    return json.dumps(result, ensure_ascii=False)


@mcp.tool()
async def search_knowledge(kb_id: str, query: str, top_k: int = 5) -> str:
    from services.database import async_session
    from services.routers.knowledge import search_knowledge_base as _search
    async with async_session()() as db:
        result = await _search(kb_id, query, top_k, db)
    return json.dumps(result, ensure_ascii=False)


@mcp.tool()
async def list_skills() -> str:
    from core.skill_engine.registry import SkillRegistry
    registry = SkillRegistry.instance()
    return json.dumps({"skills": registry.list_all()}, ensure_ascii=False)


@mcp.tool()
async def get_project_status(project_id: str) -> str:
    from services.database import async_session
    from services.routers.projects import get_project as _get
    async with async_session()() as db:
        admin = await _system_admin_user(db)
        if admin is None:
            return json.dumps({"error": "系统中不存在管理员用户"}, ensure_ascii=False)
        result = await _get(project_id, db, current_user=admin)
    return json.dumps(result, ensure_ascii=False)


@mcp.resource("bidmaster://skills")
def get_skills_resource() -> str:
    from core.skill_engine.registry import SkillRegistry
    registry = SkillRegistry.instance()
    return json.dumps(registry.list_all(), ensure_ascii=False)


@mcp.resource("bidmaster://project/{project_id}")
async def get_project_resource(project_id: str) -> str:
    from services.database import async_session
    from services.routers.projects import get_project as _get

    async with async_session()() as db:
        admin = await _system_admin_user(db)
        if admin is None:
            return _NO_ADMIN_ERROR
        result = await _get(project_id, db, current_user=admin)
    return json.dumps(result, ensure_ascii=False)


if __name__ == "__main__":
    # 独立进程启动时注册内置 Skill，否则 registry 为空、list_skills 恒返回 []
    from services.skill_bootstrap import register_builtin_skills

    register_builtin_skills()
    mcp.run()
