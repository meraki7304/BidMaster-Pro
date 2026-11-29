from __future__ import annotations

import re
import sys
import uuid
from pathlib import Path

from fastapi import APIRouter, Depends, UploadFile, File, HTTPException, Query
from fastapi.responses import FileResponse
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from core.settings import REPO_ROOT, get_bundle_root, get_settings
from services.database import get_db
from services.middleware.rbac_middleware import get_current_user, load_project_with_access
from services.models import User
from services.llm_factory import get_llm_gateway
from core.skill_engine.base import SkillContext

router = APIRouter(dependencies=[Depends(get_current_user)])


async def _get_format_llm(db: AsyncSession):
    """接入 C1 Agent 级模型配置与停用拦截（未落地前安全回退默认网关）。"""
    try:
        from services.llm_factory import get_agent_llm

        return await get_agent_llm("format", db, fallback_gateway=get_llm_gateway())
    except ImportError:
        return get_llm_gateway()


class BidCoverPayload(BaseModel):
    bidder_name: str | None = None
    legal_rep: str | None = None
    authorized_rep: str | None = None
    bid_date: str | None = None
    lot_no: str | None = None
    project_code: str | None = None
    copy_type: str | None = None


class ExportTemplatePayload(BaseModel):
    template: str


class ProjectFormatCheckPayload(BaseModel):
    template: str | None = None
    copy_type: str | None = None


def _get_upload_dir(*, ensure: bool = False) -> Path:
    """动态解析排版上传目录，避免在模块导入期向只读安装目录执行 mkdir。"""
    upload_dir = (get_settings().get_uploads_dir() / "formatted").resolve()
    if ensure:
        upload_dir.mkdir(parents=True, exist_ok=True)
    return upload_dir


def _get_export_dir(*, ensure: bool = False) -> Path:
    """动态解析导出目录。"""
    export_dir = get_settings().get_exports_dir().resolve()
    if ensure:
        export_dir.mkdir(parents=True, exist_ok=True)
    return export_dir


def _get_builtin_template_dir() -> Path:
    return (get_bundle_root() / "templates").resolve()


def _get_custom_template_dir(*, ensure: bool = False) -> Path:
    """自定义模板可写目录：源码开发态沿用仓库 templates/，打包或自定义 uploads_dir 时落到可写目录。"""
    uploads_dir = get_settings().get_uploads_dir().resolve()
    default_uploads = (REPO_ROOT / "uploads").resolve()
    if uploads_dir == default_uploads and not getattr(sys, "_MEIPASS", None):
        target = _get_builtin_template_dir()
    else:
        target = (uploads_dir / "templates").resolve()
    if ensure:
        target.mkdir(parents=True, exist_ok=True)
    return target


def _safe_upload_path(filename: str, prefix: str = "") -> Path:
    """清洗上传文件名并加唯一前缀，防路径穿越与同名覆盖。"""
    name = Path(filename).name  # 去掉任何目录部分
    name = re.sub(r'[\\/:*?"<>|\s]+', "_", name) or "upload.docx"
    return _get_upload_dir(ensure=True) / f"{prefix}{uuid.uuid4().hex[:8]}_{name}"


def _clean_template_name(name: str) -> str:
    r"""模板名只允许字母/数字/下划线/连字符/中文。

    把斜杠、反斜杠、点号等替换掉后拼接 `templates/{name}.yaml`，
    从根上阻断 `../` 路径穿越读/写/删任意 yaml。
    """
    cleaned = re.sub(r"[^\w\u4e00-\u9fa5-]+", "_", (name or "").strip())
    if not cleaned or cleaned.startswith("."):
        raise HTTPException(status_code=400, detail="非法模板名")
    return cleaned


def _resolve_download_path(path: str) -> Path:
    """下载路径只允许指向受控目录（uploads/formatted、exports）。"""
    if not path:
        raise HTTPException(status_code=400, detail="缺少 path 参数")
    resolved = Path(path).resolve()
    for allowed in (_get_upload_dir(), _get_export_dir()):
        try:
            resolved.relative_to(allowed)
            return resolved
        except ValueError:
            continue
    raise HTTPException(status_code=403, detail="路径不在允许的下载目录内")


@router.get("/download")
async def download_formatted_file(path: str = Query(...)):
    file_path = _resolve_download_path(path)
    if not file_path.exists():
        raise HTTPException(status_code=404, detail="文件不存在或已过期")
    # 按扩展名给 MIME，zip/PDF 下载不再被标成 docx
    suffix = file_path.suffix.lower()
    if suffix == ".zip":
        media_type = "application/zip"
    elif suffix == ".pdf":
        media_type = "application/pdf"
    else:
        media_type = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    return FileResponse(file_path, filename=file_path.name, media_type=media_type)


@router.post("/format")
async def format_document(
    file: UploadFile = File(...),
    template: str = "通用标准标书",
    mode: str = Query("format", description="format|check|diff|beautify"),
    db: AsyncSession = Depends(get_db),
):
    content = await file.read()
    temp_path = _safe_upload_path(file.filename)
    with open(temp_path, "wb") as f:
        f.write(content)

    from services.format.skills.docx_format_skill import DocxFormatSkill, normalize_template_name

    gateway = await _get_format_llm(db)
    skill = DocxFormatSkill()
    ctx = SkillContext(
        project_id="",
        db=db,
        llm=gateway,
        parameters={
            "file_path": str(temp_path),
            "template": normalize_template_name(template),
            "mode": mode,
        },
    )
    skill_result = await skill.safe_execute(ctx)

    if skill_result.success and skill_result.data:
        result_data = skill_result.data
        output_path = result_data.get("output_path", "")
        if output_path and Path(output_path).exists():
            result_data["file_name"] = Path(output_path).name

        return {
            "success": True,
            "data": result_data,
        }

    return {
        "success": False,
        "error": skill_result.error,
    }


@router.post("/check-format")
async def check_format(
    file: UploadFile = File(...),
    template: str = "通用标准标书",
    db: AsyncSession = Depends(get_db),
):
    content = await file.read()
    temp_path = _safe_upload_path(file.filename, prefix="check_")
    with open(temp_path, "wb") as f:
        f.write(content)

    from services.format.skills.docx_format_skill import DocxFormatSkill, normalize_template_name

    gateway = await _get_format_llm(db)
    skill = DocxFormatSkill()
    ctx = SkillContext(
        project_id="",
        db=db,
        llm=gateway,
        parameters={
            "file_path": str(temp_path),
            "template": normalize_template_name(template),
            "mode": "check",
        },
    )
    skill_result = await skill.safe_execute(ctx)

    if skill_result.success:
        return {"success": True, "data": skill_result.data}

    return {"success": False, "error": skill_result.error}


@router.post("/diff-format")
async def diff_format(
    file: UploadFile = File(...),
    template: str = "通用标准标书",
    db: AsyncSession = Depends(get_db),
):
    content = await file.read()
    temp_path = _safe_upload_path(file.filename, prefix="diff_")
    with open(temp_path, "wb") as f:
        f.write(content)

    from services.format.skills.docx_format_skill import DocxFormatSkill, normalize_template_name

    gateway = await _get_format_llm(db)
    skill = DocxFormatSkill()
    ctx = SkillContext(
        project_id="",
        db=db,
        llm=gateway,
        parameters={
            "file_path": str(temp_path),
            "template": normalize_template_name(template),
            "mode": "diff",
        },
    )
    skill_result = await skill.safe_execute(ctx)

    if skill_result.success:
        return {"success": True, "data": skill_result.data}

    return {"success": False, "error": skill_result.error}


@router.post("/beautify")
async def beautify_document(
    file: UploadFile = File(...),
    db: AsyncSession = Depends(get_db),
):
    content = await file.read()
    temp_path = _safe_upload_path(file.filename)
    with open(temp_path, "wb") as f:
        f.write(content)

    from services.format.skills.docx_format_skill import DocxFormatSkill

    gateway = await _get_format_llm(db)
    skill = DocxFormatSkill()
    ctx = SkillContext(
        project_id="",
        db=db,
        llm=gateway,
        parameters={
            "file_path": str(temp_path),
            "mode": "beautify",
        },
    )
    skill_result = await skill.safe_execute(ctx)

    if skill_result.success and skill_result.data:
        return {"success": True, "data": skill_result.data}

    return {"success": False, "error": skill_result.error}


@router.post("/export-pdf")
async def export_uploaded_docx_to_pdf(
    file: UploadFile = File(...),
    template: str = Query("通用标准标书", description="排版模板；传 none 则保持原样直接转 PDF"),
    db: AsyncSession = Depends(get_db),
):
    """上传 .docx 文件，按模板排版后输出高保真 PDF（可通过 /format/download 下载）。"""
    from services.format.skills.docx_format_skill import DocxFormatSkill, normalize_template_name

    content = await file.read()
    temp_path = _safe_upload_path(file.filename or "upload.docx", prefix="pdf_")
    with open(temp_path, "wb") as f:
        f.write(content)

    normalized_template = normalize_template_name(template)
    target_docx = str(temp_path)
    if normalized_template and normalized_template != "none":
        gateway = await _get_format_llm(db)
        fmt_res = await DocxFormatSkill().safe_execute(
            SkillContext(
                project_id="",
                db=db,
                llm=gateway,
                parameters={
                    "file_path": str(temp_path),
                    "template": normalized_template,
                    "mode": "format",
                },
            )
        )
        fmt_out = (fmt_res.data or {}).get("output_path", "") if fmt_res.success else ""
        if fmt_out and Path(fmt_out).exists():
            target_docx = fmt_out

    from services.format.skills.pdf_export_skill import PdfExportSkill

    pdf_res = await PdfExportSkill().safe_execute(
        SkillContext(
            project_id="",
            db=db,
            llm=None,
            parameters={
                "input_path": target_docx,
                "output_dir": str(_get_export_dir(ensure=True)),
                "template": normalized_template,
            },
        )
    )
    if pdf_res.success and pdf_res.data:
        result_data = dict(pdf_res.data)
        out_path = str(result_data.get("output_path", ""))
        if out_path and Path(out_path).exists():
            orig_stem = Path(file.filename or "formatted").stem
            result_data["file_name"] = f"{orig_stem}.pdf"
        return {"success": True, "data": result_data}

    return {"success": False, "error": pdf_res.error or "PDF转换失败"}


@router.get("/templates")
async def list_templates():
    from services.format.skills.docx_format_skill import (
        BUILTIN_TEMPLATE_NAMES,
        LEGACY_TEMPLATE_ALIASES,
    )

    templates = [
        {"name": "通用标准标书", "description": "仿宋小四正文+黑体标题+五号表格，通用商务与技术标规范"},
        {"name": "政府采购标书", "description": "GB/T 9704公文版心+黑楷仿宋分级+五号页码表格，政采与公文规范"},
        {"name": "工程建设标书", "description": "宋体紧凑正文(23磅)+黑体标题+五号宽表小五页码，施工组织与工程规范"},
        {"name": "技术标暗标", "description": "全篇黑体+宋体+固定28磅+无页码+自动脱敏去封面去页眉，盲评防废标专用"},
        {"name": "信息化现代标书", "description": "全套微软雅黑+Arial+11pt正文22磅行距+10pt紧凑表，软件/算力电子标规范"},
    ]
    skip_names = set(BUILTIN_TEMPLATE_NAMES) | set(LEGACY_TEMPLATE_ALIASES.keys())

    for tpl_dir in (_get_builtin_template_dir(), _get_custom_template_dir()):
        if not tpl_dir.is_dir():
            continue
        for tpl_file in sorted(tpl_dir.glob("*.yaml")):
            name = tpl_file.stem
            if name in skip_names:
                continue
            if not any(t["name"] == name for t in templates):
                templates.append({"name": name, "description": "自定义排版样式模板"})

    return {"templates": templates}


@router.get("/templates/{template_name}")
async def get_template_detail(template_name: str):
    from services.format.skills.docx_format_skill import (
        DEFAULT_FORMAT_CONFIG,
        LEGACY_TEMPLATE_ALIASES,
        normalize_template_name,
    )

    template_name = _clean_template_name(normalize_template_name(template_name))
    custom_dir = _get_custom_template_dir()
    builtin_dir = _get_builtin_template_dir()
    candidates = [custom_dir / f"{template_name}.yaml"]
    legacy_alias = next(
        (alias for alias, canonical in LEGACY_TEMPLATE_ALIASES.items() if canonical == template_name),
        None,
    )
    if legacy_alias:
        candidates.append(custom_dir / f"{legacy_alias}.yaml")
    candidates.append(builtin_dir / f"{template_name}.yaml")
    if legacy_alias:
        candidates.append(builtin_dir / f"{legacy_alias}.yaml")

    template_path = next((p for p in candidates if p.exists()), None)
    if template_path is not None:
        try:
            import yaml
            with open(template_path, encoding="utf-8") as f:
                custom_config = yaml.safe_load(f) or {}
            merged = {**DEFAULT_FORMAT_CONFIG, **custom_config}
        except Exception:
            merged = DEFAULT_FORMAT_CONFIG
    else:
        merged = DEFAULT_FORMAT_CONFIG

    return {"name": template_name, "config": merged}


@router.put("/templates/{template_name}")
async def save_template(template_name: str, config: dict):
    import yaml
    from services.format.skills.docx_format_skill import normalize_template_name

    template_name = _clean_template_name(normalize_template_name(template_name))
    template_path = _get_custom_template_dir(ensure=True) / f"{template_name}.yaml"
    with open(template_path, "w", encoding="utf-8") as f:
        yaml.dump(config, f, allow_unicode=True, default_flow_style=False)

    return {"success": True, "name": template_name}


@router.delete("/templates/{template_name}")
async def delete_template(template_name: str):
    from services.format.skills.docx_format_skill import (
        BUILTIN_TEMPLATE_NAMES,
        normalize_template_name,
    )

    template_name = _clean_template_name(normalize_template_name(template_name))
    if template_name in BUILTIN_TEMPLATE_NAMES:
        return {"success": False, "error": "内置模板不可删除"}

    template_path = _get_custom_template_dir() / f"{template_name}.yaml"
    if template_path.exists():
        template_path.unlink()
        return {"success": True}
    return {"success": False, "error": "模板不存在"}


@router.get("/project/{project_id}/cover")
async def get_project_cover(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    from services.format.skills.bid_docx_export_skill import resolve_project_cover
    from services.format.skills.docx_format_skill import normalize_template_name

    project = await load_project_with_access(db, project_id, current_user)

    cover = await resolve_project_cover(db, project)
    raw_tpl = (project.config or {}).get("export_template") if isinstance(project.config, dict) else None
    export_template = "none" if raw_tpl == "none" else normalize_template_name(raw_tpl)
    return {
        "project_id": project_id,
        "cover": cover,
        "export_template": export_template,
    }


@router.put("/project/{project_id}/cover")
async def update_project_cover(
    project_id: str,
    payload: BidCoverPayload,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    from services.format.skills.bid_docx_export_skill import resolve_project_cover

    project = await load_project_with_access(db, project_id, current_user)

    cfg = dict(project.config or {}) if isinstance(project.config, dict) else {}
    existing = dict(cfg.get("bid_cover") or {}) if isinstance(cfg.get("bid_cover"), dict) else {}
    updates = payload.model_dump(exclude_none=True)
    for key, val in updates.items():
        existing[key] = str(val).strip()
    cfg["bid_cover"] = existing
    project.config = cfg
    await db.commit()

    cover = await resolve_project_cover(db, project)
    return {"success": True, "project_id": project_id, "cover": cover}


@router.put("/project/{project_id}/export-template")
async def update_project_export_template(
    project_id: str,
    payload: ExportTemplatePayload,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    from services.format.skills.docx_format_skill import normalize_template_name

    project = await load_project_with_access(db, project_id, current_user)

    raw_tpl = (payload.template or "").strip()
    normalized = "none" if raw_tpl == "none" else normalize_template_name(raw_tpl)
    cfg = dict(project.config or {}) if isinstance(project.config, dict) else {}
    cfg["export_template"] = normalized
    project.config = cfg
    await db.commit()
    return {"success": True, "project_id": project_id, "export_template": normalized}


@router.post("/project/{project_id}/check")
async def check_project_format(
    project_id: str,
    payload: ProjectFormatCheckPayload | None = None,
    template: str | None = Query(None, description="排版模板，缺省读取项目配置"),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """导出项目当前标书并执行真实版式合规检查，返回问题明细与合规率。"""
    from services.format.skills.bid_docx_export_skill import BidDocxExportSkill
    from services.format.skills.docx_format_skill import DocxFormatSkill, normalize_template_name

    project = await load_project_with_access(db, project_id, current_user)

    req_tpl = template or (payload.template if payload else None)
    if not req_tpl and isinstance(project.config, dict):
        req_tpl = project.config.get("export_template")
    target_tpl = normalize_template_name(req_tpl) if req_tpl != "none" else "通用标准标书"
    copy_type = payload.copy_type if payload and payload.copy_type else None

    export_params: dict = {
        "project_id": project_id,
        "template": target_tpl,
        "include_cover": True,
    }
    if copy_type:
        export_params["copy_type"] = copy_type

    exp_res = await BidDocxExportSkill().safe_execute(
        SkillContext(
            project_id=project_id,
            db=db,
            llm=None,
            parameters=export_params,
        )
    )
    if not exp_res.success or not exp_res.data:
        raise HTTPException(status_code=400, detail=exp_res.error or "项目标书导出失败，无法检查版式")

    output_path = str(exp_res.data.get("output_path") or "")
    chk_res = await DocxFormatSkill().safe_execute(
        SkillContext(
            project_id=project_id,
            db=db,
            llm=None,
            parameters={
                "file_path": output_path,
                "template": target_tpl,
                "mode": "check",
                "config": {"heading_level_shift": 1},
            },
        )
    )
    if not chk_res.success:
        return {"success": False, "error": chk_res.error or "版式合规检查失败"}

    return {
        "success": True,
        "project_id": project_id,
        "template": target_tpl,
        "output_path": output_path,
        "generated_chapters": exp_res.data.get("generated_chapters", ""),
        "format_warning": exp_res.data.get("format_warning"),
        "data": chk_res.data,
    }


@router.post("/revision")
async def compare_docx_revisions(
    original: UploadFile = File(...),
    revised: UploadFile = File(...),
    author: str = Query("BidMaster-Pro", description="修订作者名"),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """上传原版与修改版 .docx，生成带标准 Word 修订痕迹（w:ins / w:del）的对比文档。"""
    from services.format.skills.revision_skill import RevisionSkill

    orig_bytes = await original.read()
    rev_bytes = await revised.read()
    if not orig_bytes or not rev_bytes:
        raise HTTPException(status_code=400, detail="请同时上传原版与修改版 .docx 文档")

    orig_path = _safe_upload_path(original.filename or "original.docx", prefix="rev_orig_")
    rev_path = _safe_upload_path(revised.filename or "revised.docx", prefix="rev_new_")
    orig_path.write_bytes(orig_bytes)
    rev_path.write_bytes(rev_bytes)

    skill = RevisionSkill()
    res = await skill.safe_execute(
        SkillContext(
            project_id="",
            db=db,
            llm=None,
            parameters={
                "original_path": str(orig_path),
                "revised_path": str(rev_path),
                "output_dir": str(_get_upload_dir(ensure=True)),
                "author": author,
            },
        )
    )
    if res.success and res.data:
        data = dict(res.data)
        out_p = str(data.get("output_path", ""))
        if out_p and Path(out_p).exists():
            orig_stem = Path(original.filename or "document").stem
            data["file_name"] = f"{orig_stem}_修订对比.docx"
        return {"success": True, "data": data}

    return {"success": False, "error": res.error or "修订对比文档生成失败"}
