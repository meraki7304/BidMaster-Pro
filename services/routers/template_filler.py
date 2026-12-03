"""需求书 / 标准 Word 模板智能填充 REST API（挂载于 /api/template-filler）。"""
from __future__ import annotations

from fastapi import APIRouter, Body, Depends, File, Form, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse
from sqlalchemy.ext.asyncio import AsyncSession

from services.database import get_db
from services.middleware.rbac_middleware import get_current_user, has_permission
from services.models import User
from services.template_filler.models import (
    ApplyEditsRequest,
    RefillFieldsRequest,
    RestoreVersionRequest,
    TemplateFillResponseModel,
    TemplateFillVersionsResponseModel,
)
from services.template_filler.service import (
    MAX_TEMPLATE_FILE_BYTES,
    analyze_and_fill_template,
    apply_template_edits,
    list_session_versions,
    refill_template_fields,
    resolve_download_docx,
    restore_session_version,
)

router = APIRouter(dependencies=[Depends(get_current_user)])

_DOCX_MEDIA_TYPE = (
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
)


@router.post("/analyze-and-fill", response_model=TemplateFillResponseModel)
async def analyze_and_fill(
    file: UploadFile = File(...),
    kb_names: str | None = Form(None),
    extra_instruction: str | None = Form(None),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """上传 .docx 需求书/标准表格模板，自动匹配企业档案与知识库真实数据并原格式回写。"""
    content = await file.read()
    if len(content) > MAX_TEMPLATE_FILE_BYTES:
        raise HTTPException(
            status_code=413,
            detail=f"模板文件大小超过限制（最大 {MAX_TEMPLATE_FILE_BYTES // 1024 // 1024}MB）",
        )

    allow_sensitive = await has_permission(db, current_user, "company.sensitive")
    return await analyze_and_fill_template(
        filename=file.filename,
        content=content,
        user_id=str(current_user.id),
        db=db,
        kb_names_raw=kb_names,
        extra_instruction=extra_instruction,
        allow_sensitive=allow_sensitive,
    )


@router.post("/apply-edits", response_model=TemplateFillResponseModel)
async def apply_edits(
    payload: ApplyEditsRequest,
    current_user: User = Depends(get_current_user),
):
    """应用人工补填/修改字段，基于原始模板副本无损重生成输出 .docx。"""
    return await apply_template_edits(
        session_id=payload.session_id,
        updates=payload.updates,
        user_id=str(current_user.id),
    )


@router.post("/refill-fields", response_model=TemplateFillResponseModel)
async def refill_fields(
    payload: RefillFieldsRequest,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """仅针对选定字段执行带指令的 AI 定向优化重填，其余字段 100% 锁定不动并记录新版本。"""
    allow_sensitive = await has_permission(db, current_user, "company.sensitive")
    return await refill_template_fields(
        session_id=payload.session_id,
        field_ids=payload.field_ids,
        instruction=payload.instruction,
        kb_names=payload.kb_names,
        current_values=payload.current_values,
        user_id=str(current_user.id),
        db=db,
        allow_sensitive=allow_sensitive,
    )


@router.get("/sessions/{session_id}/versions", response_model=TemplateFillVersionsResponseModel)
async def get_session_versions(
    session_id: str,
    current_user: User = Depends(get_current_user),
):
    """获取填充会话的多轮编辑版本历史（最多保留 20 轮）。"""
    return list_session_versions(
        session_id=session_id,
        user_id=str(current_user.id),
    )


@router.post(
    "/sessions/{session_id}/versions/{version_id}/restore",
    response_model=TemplateFillResponseModel,
)
async def restore_version(
    session_id: str,
    version_id: str,
    payload: RestoreVersionRequest | None = Body(default=None),
    current_user: User = Depends(get_current_user),
):
    """一键回退到指定历史版本：回退前自动保护当前未保存/当前轮状态，并立即重生成 .docx。"""
    return await restore_session_version(
        session_id=session_id,
        version_id=version_id,
        user_id=str(current_user.id),
        current_values=payload.current_values if payload is not None else None,
    )


@router.get("/download")
async def download_filled_template(
    session_id: str = Query(...),
    current_user: User = Depends(get_current_user),
):
    """校验用户归属后下载填充完成的 .docx 文档。"""
    file_path, output_filename = resolve_download_docx(
        session_id=session_id,
        user_id=str(current_user.id),
    )
    return FileResponse(
        path=file_path,
        filename=output_filename,
        media_type=_DOCX_MEDIA_TYPE,
    )
