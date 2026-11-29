from __future__ import annotations

import re
import sys
import uuid
from pathlib import Path

from fastapi import APIRouter, Depends, UploadFile, File, HTTPException, Query
from fastapi.responses import FileResponse
from sqlalchemy.ext.asyncio import AsyncSession

from core.settings import REPO_ROOT, get_bundle_root, get_settings
from services.database import get_db
from services.middleware.rbac_middleware import get_current_user
from services.llm_factory import get_llm_gateway
from core.skill_engine.base import SkillContext

router = APIRouter(dependencies=[Depends(get_current_user)])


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

    gateway = get_llm_gateway()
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

    gateway = get_llm_gateway()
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

    gateway = get_llm_gateway()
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

    gateway = get_llm_gateway()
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
        fmt_res = await DocxFormatSkill().safe_execute(
            SkillContext(
                project_id="",
                db=db,
                llm=get_llm_gateway(),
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
