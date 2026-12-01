"""管理中心（Admin Console）路由包入口：汇总导出 `admin_router`。"""
from __future__ import annotations

from fastapi import APIRouter

from services.routers.admin.audit import router as audit_router
from services.routers.admin.members import router as members_router
from services.routers.admin.overview import router as overview_router
from services.routers.admin.projects import router as projects_router
from services.routers.admin.usage import router as usage_router

admin_router = APIRouter()
admin_router.include_router(overview_router)
admin_router.include_router(projects_router)
admin_router.include_router(usage_router)
admin_router.include_router(members_router)
admin_router.include_router(audit_router)

__all__ = ["admin_router"]
