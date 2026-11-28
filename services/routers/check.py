from __future__ import annotations

import re
import tempfile
import os
import uuid
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, UploadFile, File, Form
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy import select

from services.database import get_db
from services.middleware.rbac_middleware import get_current_user, load_project_with_access
from services.models import (
    Project, Document, Analysis, Chapter, CheckReport,
    ProjectStatus, CheckType, DocumentType, User,
)
from services.llm_factory import get_llm_gateway
from core.settings import get_settings
from core.skill_engine.base import SkillContext
from services.check.skills._passage_matcher import extract_analysis_context

router = APIRouter(dependencies=[Depends(get_current_user)])


async def _load_analysis_context(db: AsyncSession, project_id: str | None) -> dict:
    """加载并规范化项目 Analysis 上下文（兼容 _key_points、旧 15 维度及无 Analysis 场景）。"""
    if not project_id:
        return extract_analysis_context(None)
    analysis_result = await db.execute(
        select(Analysis).where(Analysis.project_id == project_id)
    )
    analysis = analysis_result.scalar_one_or_none()
    return extract_analysis_context(analysis)


def _build_skill_params(
    check_type: str,
    tender_text: str,
    bid_text: str,
    analysis_ctx: dict,
) -> dict:
    """按检查类型统一拼装 Skill 参数，自动注入已提炼的招标要点与正确单位的限价/截止日。"""
    if check_type == "duplicate":
        return {"bid_text": bid_text, "reference_texts": []}
    if check_type == "aiTextCheck":
        return {"bid_text": bid_text}

    params: dict = {
        "tender_text": tender_text,
        "bid_text": bid_text,
        "analysis_context": analysis_ctx,
    }
    if check_type == "disqualification":
        params["disqualification_clauses"] = analysis_ctx.get("disqualification_clauses", [])
    elif check_type == "qualification":
        params["bid_deadline"] = analysis_ctx.get("bid_deadline", "")
    elif check_type == "pricing":
        params["max_price"] = analysis_ctx.get("max_price_yuan")
        params["budget_display"] = analysis_ctx.get("budget_display", "")
    return params

MAX_FILE_SIZE = 100 * 1024 * 1024
BID_ALLOWED_EXTENSIONS = {".pdf", ".docx", ".doc", ".txt", ".md"}


def _clean_filename(filename: str) -> str:
    """清洗上传文件名（去目录部分与非法字符），防路径穿越与覆盖。"""
    name = Path(filename or "").name
    name = re.sub(r'[\\/:*?"<>|\s]+', "_", name)
    return name or f"upload_{uuid.uuid4().hex[:8]}"


async def _get_tender_and_bid_text(project_id: str, db: AsyncSession, current_user: User):
    project = await load_project_with_access(db, project_id, current_user)

    from services.routers.interpret import get_project_tender_text

    tender_text = await get_project_tender_text(db, project)

    bid_docs = await db.execute(
        select(Document).where(
            Document.project_id == project.id,
            Document.type == "bid",
        )
    )
    bid_doc = bid_docs.scalars().first()
    bid_text = bid_doc.parsed_content if bid_doc and bid_doc.parsed_content else ""

    if not bid_text:
        chapter_result = await db.execute(
            select(Chapter).where(Chapter.project_id == project.id)
        )
        chapters = chapter_result.scalars().all()
        if chapters:
            bid_text = "\n\n".join(
                f"## {ch.title}\n{ch.content or ''}" for ch in chapters if ch.content
            )

    return project, tender_text, bid_text


@router.post("/{project_id}/compliance")
async def check_compliance(project_id: str, db: AsyncSession = Depends(get_db), current_user: User = Depends(get_current_user)):
    project, tender_text, bid_text = await _get_tender_and_bid_text(project_id, db, current_user)

    if not tender_text or not bid_text:
        raise HTTPException(status_code=400, detail="招标文件或投标文件内容为空")

    analysis_ctx = await _load_analysis_context(db, project.id)

    from services.check.skills.compliance_check_skill import ComplianceCheckSkill

    gateway = get_llm_gateway()
    skill = ComplianceCheckSkill()
    ctx = SkillContext(
        project_id=project_id,
        db=db,
        llm=gateway,
        parameters=_build_skill_params("compliance", tender_text, bid_text, analysis_ctx),
    )
    skill_result = await skill.safe_execute(ctx)

    if skill_result.success:
        data = skill_result.data if isinstance(skill_result.data, dict) else {}
        risk_level = data.get("risk_level") or ("high" if data.get("has_critical_issues") else "low")
        report = CheckReport(
            project_id=project.id,
            type=CheckType.COMPLIANCE,
            results=data,
            risk_level=risk_level,
            summary={
                "total": data.get("total_requirements", 0),
                "compliant": data.get("compliant", 0),
                "non_compliant": data.get("non_compliant", 0),
            },
        )
        db.add(report)
        project.status = ProjectStatus.CHECKING
        await db.flush()

    return {
        "success": skill_result.success,
        "data": skill_result.data,
        "error": skill_result.error,
        "warnings": skill_result.warnings,
    }


@router.post("/{project_id}/disqualification")
async def check_disqualification(project_id: str, db: AsyncSession = Depends(get_db), current_user: User = Depends(get_current_user)):
    project, tender_text, bid_text = await _get_tender_and_bid_text(project_id, db, current_user)

    if not tender_text or not bid_text:
        raise HTTPException(status_code=400, detail="招标文件或投标文件内容为空")

    analysis_ctx = await _load_analysis_context(db, project.id)

    from services.check.skills.disqualification_check_skill import DisqualificationCheckSkill

    gateway = get_llm_gateway()
    skill = DisqualificationCheckSkill()
    ctx = SkillContext(
        project_id=project_id,
        db=db,
        llm=gateway,
        parameters=_build_skill_params("disqualification", tender_text, bid_text, analysis_ctx),
    )
    skill_result = await skill.safe_execute(ctx)

    if skill_result.success:
        data = skill_result.data if isinstance(skill_result.data, dict) else {}
        risk_level = data.get("risk_level") or ("high" if data.get("missing", 0) > 0 else "low")
        report = CheckReport(
            project_id=project.id,
            type=CheckType.DISQUALIFICATION,
            results=data,
            risk_level=risk_level,
        )
        db.add(report)
        await db.flush()

    return {
        "success": skill_result.success,
        "data": skill_result.data,
        "error": skill_result.error,
        "warnings": skill_result.warnings,
    }


@router.post("/{project_id}/qualification")
async def check_qualification(project_id: str, db: AsyncSession = Depends(get_db), current_user: User = Depends(get_current_user)):
    project, tender_text, bid_text = await _get_tender_and_bid_text(project_id, db, current_user)

    from services.check.skills.qualification_check_skill import QualificationCheckSkill

    analysis_ctx = await _load_analysis_context(db, project.id)

    gateway = get_llm_gateway()
    skill = QualificationCheckSkill()
    ctx = SkillContext(
        project_id=project_id,
        db=db,
        llm=gateway,
        parameters=_build_skill_params("qualification", tender_text, bid_text, analysis_ctx),
    )
    skill_result = await skill.safe_execute(ctx)

    if skill_result.success:
        report = CheckReport(
            project_id=project.id,
            type=CheckType.QUALIFICATION,
            results=skill_result.data,
            risk_level=skill_result.data.get("risk_level", "low"),
        )
        db.add(report)
        await db.flush()

    return {
        "success": skill_result.success,
        "data": skill_result.data,
        "error": skill_result.error,
        "warnings": skill_result.warnings,
    }


@router.post("/{project_id}/pricing")
async def check_pricing(project_id: str, db: AsyncSession = Depends(get_db), current_user: User = Depends(get_current_user)):
    project, tender_text, bid_text = await _get_tender_and_bid_text(project_id, db, current_user)

    analysis_ctx = await _load_analysis_context(db, project.id)

    from services.check.skills.pricing_check_skill import PricingCheckSkill

    gateway = get_llm_gateway()
    skill = PricingCheckSkill()
    ctx = SkillContext(
        project_id=project_id,
        db=db,
        llm=gateway,
        parameters=_build_skill_params("pricing", tender_text, bid_text, analysis_ctx),
    )
    skill_result = await skill.safe_execute(ctx)

    if skill_result.success:
        report = CheckReport(
            project_id=project.id,
            type=CheckType.PRICING,
            results=skill_result.data,
            risk_level=skill_result.data.get("risk_level", "low"),
        )
        db.add(report)
        await db.flush()

    return {
        "success": skill_result.success,
        "data": skill_result.data,
        "error": skill_result.error,
        "warnings": skill_result.warnings,
    }


@router.post("/{project_id}/fit-score")
async def check_fit_score(project_id: str, db: AsyncSession = Depends(get_db), current_user: User = Depends(get_current_user)):
    project, tender_text, bid_text = await _get_tender_and_bid_text(project_id, db, current_user)

    if not tender_text or not bid_text:
        raise HTTPException(status_code=400, detail="招标文件或投标文件内容为空")

    analysis_ctx = await _load_analysis_context(db, project.id)

    from services.check.skills.fit_score_skill import FitScoreSkill

    gateway = get_llm_gateway()
    skill = FitScoreSkill()
    ctx = SkillContext(
        project_id=project_id,
        db=db,
        llm=gateway,
        parameters=_build_skill_params("fitScore", tender_text, bid_text, analysis_ctx),
    )
    skill_result = await skill.safe_execute(ctx)

    if skill_result.success:
        data = skill_result.data if isinstance(skill_result.data, dict) else {}
        report = CheckReport(
            project_id=project.id,
            type=CheckType.FIT_SCORE,
            results=data,
            risk_level=data.get("risk_level", "low"),
        )
        db.add(report)
        await db.flush()

    return {
        "success": skill_result.success,
        "data": skill_result.data,
        "error": skill_result.error,
        "warnings": skill_result.warnings,
    }


@router.post("/{project_id}/selfcheck")
async def run_selfcheck(project_id: str, db: AsyncSession = Depends(get_db), current_user: User = Depends(get_current_user)):
    project, tender_text, bid_text = await _get_tender_and_bid_text(project_id, db, current_user)

    check_results = {}

    if tender_text and bid_text:
        gateway = get_llm_gateway()
        analysis_ctx = await _load_analysis_context(db, project.id)

        from services.check.skills.compliance_check_skill import ComplianceCheckSkill
        compliance_skill = ComplianceCheckSkill()
        compliance_ctx = SkillContext(
            project_id=project_id, db=db, llm=gateway,
            parameters=_build_skill_params("compliance", tender_text, bid_text, analysis_ctx),
        )
        compliance_result = await compliance_skill.safe_execute(compliance_ctx)
        if compliance_result.success:
            check_results["compliance_check"] = compliance_result.data

        from services.check.skills.pricing_check_skill import PricingCheckSkill
        pricing_skill = PricingCheckSkill()
        pricing_ctx = SkillContext(
            project_id=project_id, db=db, llm=gateway,
            parameters=_build_skill_params("pricing", tender_text, bid_text, analysis_ctx),
        )
        pricing_result = await pricing_skill.safe_execute(pricing_ctx)
        if pricing_result.success:
            check_results["pricing_check"] = pricing_result.data

        from services.check.skills.qualification_check_skill import QualificationCheckSkill
        qual_skill = QualificationCheckSkill()
        qual_ctx = SkillContext(
            project_id=project_id, db=db, llm=gateway,
            parameters=_build_skill_params("qualification", tender_text, bid_text, analysis_ctx),
        )
        qual_result = await qual_skill.safe_execute(qual_ctx)
        if qual_result.success:
            check_results["qualification_check"] = qual_result.data

    from services.check.skills.selfcheck_list_skill import SelfcheckListSkill

    skill = SelfcheckListSkill()
    ctx = SkillContext(
        project_id=project_id,
        db=db,
        llm=get_llm_gateway(),
        parameters={"check_results": check_results},
    )
    skill_result = await skill.safe_execute(ctx)

    if skill_result.success:
        report = CheckReport(
            project_id=project.id,
            type=CheckType.SELFCHECK,
            results=skill_result.data,
            risk_level="low" if skill_result.data.get("can_submit") else "high",
        )
        db.add(report)
        await db.flush()

    return {
        "success": skill_result.success,
        "data": skill_result.data,
        "error": skill_result.error,
        "warnings": skill_result.warnings,
    }


@router.post("/{project_id}/full-check")
async def full_check(project_id: str, db: AsyncSession = Depends(get_db), current_user: User = Depends(get_current_user)):
    project, tender_text, bid_text = await _get_tender_and_bid_text(project_id, db, current_user)

    if not tender_text or not bid_text:
        raise HTTPException(status_code=400, detail="招标文件或投标文件内容为空")

    analysis_ctx = await _load_analysis_context(db, project.id)
    gateway = get_llm_gateway()
    all_results = {}

    # 与上传模式 fullCheck 同一份 15 项清单（此前项目模式只跑 5 项，
    # 与前端"全面检查-15项核心检查"的文案不符）
    check_types = [
        "compliance", "disqualification", "qualification", "pricing",
        "fitScore", "deposit", "signature", "validity",
        "consistency", "duplicate", "mandatoryReq", "docIntegrity",
        "aiTextCheck", "crossCheck", "pricingLogic",
    ]
    for ct in check_types:
        skill_info = _CHECK_SKILL_MAP.get(ct)
        if not skill_info:
            continue
        module_path, class_name = skill_info
        try:
            import importlib
            module = importlib.import_module(module_path)
            skill_class = getattr(module, class_name)
            skill = skill_class()
            params = _build_skill_params(ct, tender_text, bid_text, analysis_ctx)
            ctx = SkillContext(project_id=project_id, db=db, llm=gateway, parameters=params)
            result = await skill.safe_execute(ctx)
            all_results[ct] = {
                "success": result.success,
                "data": result.data,
                "error": result.error,
            }
            # 逐项落报告（与上传模式关联项目时的行为一致），不再汇总成
            # 一条 SELFCHECK 记录与自查报告混淆
            if result.success:
                report_type = _UPLOAD_CHECK_TYPE_MAP.get(ct)
                if report_type and isinstance(result.data, dict):
                    risk_level = result.data.get("risk_level") or (
                        "high" if result.data.get("has_critical_issues") else "low"
                    )
                    db.add(CheckReport(
                        project_id=project.id,
                        type=report_type,
                        results=result.data,
                        risk_level=risk_level,
                    ))
        except Exception as e:
            all_results[ct] = {"success": False, "error": str(e)}

    has_critical = any(
        r.get("data", {}).get("has_critical_issues") or r.get("data", {}).get("risk_level") == "high"
        for r in all_results.values()
        if r.get("success") and isinstance(r.get("data"), dict)
    )

    project.status = ProjectStatus.CHECKING.value
    await db.flush()

    return {
        "success": True,
        "data": all_results,
        "has_critical": has_critical,
    }


@router.get("/{project_id}/reports")
async def list_check_reports(project_id: str, db: AsyncSession = Depends(get_db), current_user: User = Depends(get_current_user)):
    project = await load_project_with_access(db, project_id, current_user)

    reports_result = await db.execute(
        select(CheckReport).where(CheckReport.project_id == project.id)
    )
    reports = reports_result.scalars().all()

    return {"reports": [
        {
            "id": str(r.id),
            "type": r.type.value if isinstance(r.type, CheckType) else r.type,
            "risk_level": r.risk_level,
            "summary": r.summary,
            "created_at": r.created_at.isoformat() if r.created_at else None,
        }
        for r in reports
    ]}


@router.post("/{project_id}/deposit")
async def check_deposit(project_id: str, db: AsyncSession = Depends(get_db), current_user: User = Depends(get_current_user)):
    project, tender_text, bid_text = await _get_tender_and_bid_text(project_id, db, current_user)
    from services.check.skills.deposit_check_skill import DepositCheckSkill
    gateway = get_llm_gateway()
    skill = DepositCheckSkill()
    ctx = SkillContext(project_id=project_id, db=db, llm=gateway, parameters={"tender_text": tender_text, "bid_text": bid_text})
    skill_result = await skill.safe_execute(ctx)
    if skill_result.success:
        report = CheckReport(project_id=project.id, type=CheckType.DEPOSIT, results=skill_result.data, risk_level=skill_result.data.get("risk_level", "low"))
        db.add(report)
        await db.flush()
    return {"success": skill_result.success, "data": skill_result.data, "error": skill_result.error, "warnings": skill_result.warnings}


async def _parse_uploaded_file(file: UploadFile) -> str:
    suffix = os.path.splitext(file.filename or "")[1].lower()
    content_bytes = await file.read()

    if suffix == ".txt" or suffix == ".md":
        return content_bytes.decode("utf-8", errors="replace")

    if suffix == ".docx":
        tmp_path = ""
        try:
            with tempfile.NamedTemporaryFile(suffix=".docx", delete=False) as tmp:
                tmp.write(content_bytes)
                tmp_path = tmp.name

            from docx import Document as DocxDocument
            doc = DocxDocument(tmp_path)
            paragraphs = []
            for para in doc.paragraphs:
                text = para.text.strip()
                if text:
                    style_name = (para.style.name or "").lower() if para.style else ""
                    if "heading" in style_name or "标题" in style_name:
                        level = "1"
                        for ch in style_name:
                            if ch.isdigit():
                                level = ch
                                break
                        paragraphs.append(f"{'#' * int(level)} {text}")
                    else:
                        paragraphs.append(text)

            for table in doc.tables:
                for row in table.rows:
                    cells = [cell.text.strip() for cell in row.cells]
                    if any(cells):
                        paragraphs.append(" | ".join(cells))

            return "\n\n".join(paragraphs)
        except Exception as e:
            # 解析失败明确报错，而不是把二进制当文本返回（下游 LLM 会拿到乱码）
            raise HTTPException(
                status_code=400,
                detail=f"Word 文件解析失败: {e}（.doc 老格式请先另存为 .docx）",
            )
        finally:
            if tmp_path and os.path.exists(tmp_path):
                os.unlink(tmp_path)

    if suffix == ".pdf":
        tmp_path = ""
        try:
            with tempfile.NamedTemporaryFile(suffix=".pdf", delete=False) as tmp:
                tmp.write(content_bytes)
                tmp_path = tmp.name

            try:
                import pdfplumber
                texts = []
                with pdfplumber.open(tmp_path) as pdf:
                    for page in pdf.pages:
                        page_text = page.extract_text()
                        if page_text:
                            texts.append(page_text)
                if not texts:
                    raise HTTPException(
                        status_code=400,
                        detail="PDF 未提取到文本，疑似扫描件/图片版，请转换为文字版后重试",
                    )
                return "\n\n".join(texts)
            except ImportError:
                pass

            try:
                import fitz
                doc = fitz.open(tmp_path)
                texts = []
                for page in doc:
                    texts.append(page.get_text())
                doc.close()
                if not any(t.strip() for t in texts):
                    raise HTTPException(
                        status_code=400,
                        detail="PDF 未提取到文本，疑似扫描件/图片版，请转换为文字版后重试",
                    )
                return "\n\n".join(texts)
            except ImportError:
                pass

            raise HTTPException(
                status_code=400,
                detail="PDF 解析失败：服务端未安装 pdfplumber/PyMuPDF",
            )
        finally:
            if tmp_path and os.path.exists(tmp_path):
                os.unlink(tmp_path)

    raise HTTPException(
        status_code=400,
        detail=f"暂不支持该格式的文本解析: {suffix}（.doc 老格式请先在 Word 中另存为 .docx）",
    )


_CHECK_SKILL_MAP = {
    "compliance": ("services.check.skills.compliance_check_skill", "ComplianceCheckSkill"),
    "disqualification": ("services.check.skills.disqualification_check_skill", "DisqualificationCheckSkill"),
    "qualification": ("services.check.skills.qualification_check_skill", "QualificationCheckSkill"),
    "pricing": ("services.check.skills.pricing_check_skill", "PricingCheckSkill"),
    "fitScore": ("services.check.skills.fit_score_skill", "FitScoreSkill"),
    "deposit": ("services.check.skills.deposit_check_skill", "DepositCheckSkill"),
    "signature": ("services.check.skills.signature_check_skill", "SignatureCheckSkill"),
    "validity": ("services.check.skills.validity_check_skill", "ValidityCheckSkill"),
    "consistency": ("services.check.skills.consistency_check_skill", "ConsistencyCheckSkill"),
    "duplicate": ("services.check.skills.duplicate_check_skill", "DuplicateCheckSkill"),
    "mandatoryReq": ("services.check.skills.mandatory_req_check_skill", "MandatoryReqCheckSkill"),
    "docIntegrity": ("services.check.skills.doc_integrity_check_skill", "DocIntegrityCheckSkill"),
    "aiTextCheck": ("services.check.skills.ai_text_check_skill", "AITextCheckSkill"),
    "riskScore": ("services.check.skills.risk_score_skill", "RiskScoreSkill"),
    "crossCheck": ("services.check.skills.cross_check_skill", "CrossCheckSkill"),
    "sampleReport": ("services.check.skills.sample_report_check_skill", "SampleReportCheckSkill"),
    "jointBid": ("services.check.skills.joint_bid_check_skill", "JointBidCheckSkill"),
    "ebidSubmit": ("services.check.skills.ebid_submit_check_skill", "EbidSubmitCheckSkill"),
    "pricingLogic": ("services.check.skills.pricing_logic_check_skill", "PricingLogicCheckSkill"),
}

# 检查类型字符串 -> CheckType 枚举（上传检查落库用）
_UPLOAD_CHECK_TYPE_MAP = {
    "compliance": CheckType.COMPLIANCE,
    "disqualification": CheckType.DISQUALIFICATION,
    "qualification": CheckType.QUALIFICATION,
    "pricing": CheckType.PRICING,
    "fitScore": CheckType.FIT_SCORE,
    "deposit": CheckType.DEPOSIT,
    "signature": CheckType.SIGNATURE,
    "validity": CheckType.VALIDITY,
    "consistency": CheckType.CONSISTENCY,
    "duplicate": CheckType.DUPLICATE,
    "mandatoryReq": CheckType.MANDATORY,
    "docIntegrity": CheckType.DOC_INTEGRITY,
    "aiTextCheck": CheckType.AI_TEXT,
    "riskScore": CheckType.RISK_SCORE,
    "crossCheck": CheckType.CROSS_CHECK,
    "sampleReport": CheckType.SAMPLE_REPORT,
    "jointBid": CheckType.JOINT_BID,
    "ebidSubmit": CheckType.EBID_SUBMIT,
    "pricingLogic": CheckType.PRICING_LOGIC,
    "selfcheck": CheckType.SELFCHECK,
}


@router.post("/{project_id}/upload-bid")
async def upload_bid_file(
    project_id: str,
    file: UploadFile = File(..., description="投标文件(.docx/.pdf/.txt)"),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """上传投标文件并登记为 type=bid 的 Document（含解析文本）。

    此前全项目没有任何入口创建 bid 文档，检查阶段只能回退用 chapters
    拼正文；本端点补上这条链路，外部成稿（非站内生成）也能参与检查。
    """
    project = await load_project_with_access(db, project_id, current_user)

    file_ext = Path(file.filename or "").suffix.lower()
    if file_ext not in BID_ALLOWED_EXTENSIONS:
        raise HTTPException(status_code=400, detail=f"不支持的文件格式: {file_ext}")

    bid_text = await _parse_uploaded_file(file)
    if not bid_text.strip():
        raise HTTPException(status_code=400, detail="投标文件内容为空或无法解析")

    upload_dir = get_settings().get_projects_dir() / project_id / "bid"
    upload_dir.mkdir(parents=True, exist_ok=True)
    safe_name = _clean_filename(file.filename or "bid_file")
    file_path = upload_dir / f"{uuid.uuid4().hex[:8]}_{safe_name}"

    # _parse_uploaded_file 已消费上传流，seek 回开头取原始字节
    await file.seek(0)
    raw = await file.read()
    file_path.write_bytes(raw)

    doc = Document(
        project_id=project.id,
        type=DocumentType.BID.value,
        file_path=str(file_path),
        original_name=file.filename,
        file_size=len(raw),
        parsed_content=bid_text,
    )
    db.add(doc)
    await db.flush()

    return {
        "document_id": str(doc.id),
        "file_name": file.filename,
        "file_size": len(raw),
        "text_length": len(bid_text),
    }


@router.post("/upload-check")
async def upload_and_check(
    bid_file: UploadFile = File(..., description="投标文件(.docx/.pdf/.txt)"),
    tender_file: UploadFile | None = File(None, description="招标文件(可选，.docx/.pdf/.txt)"),
    check_type: str = Form("fullCheck", description="检查类型: fullCheck/compliance/disqualification/..."),
    project_id: str = Form("", description="项目ID(可选)：提供时投标文件入库、检查报告落库"),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    bid_text = await _parse_uploaded_file(bid_file)
    if not bid_text.strip():
        raise HTTPException(status_code=400, detail="投标文件内容为空或无法解析")

    tender_text = ""
    if tender_file:
        tender_text = await _parse_uploaded_file(tender_file)

    # 关联项目时：投标文件登记为 type=bid 的 Document（解析文本直接落库），并加载项目解读要点
    linked_project = None
    analysis_ctx = extract_analysis_context(None)
    if project_id:
        linked_project = await load_project_with_access(db, project_id, current_user)
        analysis_ctx = await _load_analysis_context(db, linked_project.id)

        # 未单独上传招标文件时，自动回退读取关联项目已解析的招标文本
        if not tender_text:
            from services.routers.interpret import get_project_tender_text

            tender_text = await get_project_tender_text(db, linked_project)

        await bid_file.seek(0)
        raw = await bid_file.read()
        upload_dir = get_settings().get_projects_dir() / project_id / "bid"
        upload_dir.mkdir(parents=True, exist_ok=True)
        file_path = upload_dir / f"{uuid.uuid4().hex[:8]}_{_clean_filename(bid_file.filename or 'bid_file')}"
        file_path.write_bytes(raw)
        db.add(Document(
            project_id=linked_project.id,
            type=DocumentType.BID.value,
            file_path=str(file_path),
            original_name=bid_file.filename,
            file_size=len(raw),
            parsed_content=bid_text,
        ))
        await db.flush()

    async def _persist_report(ct: str, check_data: dict):
        """检查结果落 CheckReport（需已关联项目）。"""
        if not linked_project:
            return
        report_type = _UPLOAD_CHECK_TYPE_MAP.get(ct)
        if not report_type or not isinstance(check_data, dict):
            return
        fallback_risk = "high" if (
            check_data.get("has_critical_issues") or check_data.get("risk_level") == "high"
        ) else "low"
        db.add(CheckReport(
            project_id=linked_project.id,
            type=report_type,
            results=check_data,
            risk_level=check_data.get("risk_level") or fallback_risk,
        ))
        linked_project.status = ProjectStatus.CHECKING.value

    gateway = get_llm_gateway()

    if check_type == "fullCheck":
        all_results = {}
        check_types = [
            "compliance", "disqualification", "qualification", "pricing",
            "fitScore", "deposit", "signature", "validity",
            "consistency", "duplicate", "mandatoryReq", "docIntegrity",
            "aiTextCheck", "crossCheck", "pricingLogic",
        ]
        for ct in check_types:
            skill_info = _CHECK_SKILL_MAP.get(ct)
            if not skill_info:
                continue
            module_path, class_name = skill_info
            try:
                import importlib
                module = importlib.import_module(module_path)
                skill_class = getattr(module, class_name)
                skill = skill_class()
                params = _build_skill_params(ct, tender_text, bid_text, analysis_ctx)
                ctx = SkillContext(project_id=project_id or "", db=db, llm=gateway, parameters=params)
                result = await skill.safe_execute(ctx)
                all_results[ct] = {
                    "success": result.success,
                    "data": result.data,
                    "error": result.error,
                }
                if result.success:
                    await _persist_report(ct, result.data or {})
            except Exception as e:
                all_results[ct] = {"success": False, "error": str(e)}

        if linked_project:
            await db.flush()

        has_critical = any(
            r.get("data", {}).get("has_critical_issues") or r.get("data", {}).get("risk_level") == "high"
            for r in all_results.values()
            if r.get("success") and isinstance(r.get("data"), dict)
        )

        return {
            "success": True,
            "data": all_results,
            "has_critical": has_critical,
            "source": "upload",
            "project_id": project_id or None,
            "bid_filename": bid_file.filename,
            "tender_filename": tender_file.filename if tender_file else None,
        }

    skill_info = _CHECK_SKILL_MAP.get(check_type)
    if not skill_info:
        if check_type == "selfcheck":
            from services.check.skills.selfcheck_list_skill import SelfcheckListSkill
            skill = SelfcheckListSkill()
            params = {"check_results": {}}
        else:
            raise HTTPException(status_code=400, detail=f"不支持的检查类型: {check_type}")
    else:
        module_path, class_name = skill_info
        import importlib
        module = importlib.import_module(module_path)
        skill_class = getattr(module, class_name)
        skill = skill_class()
        params = _build_skill_params(check_type, tender_text, bid_text, analysis_ctx)

    ctx = SkillContext(project_id=project_id or "", db=db, llm=gateway, parameters=params)
    skill_result = await skill.safe_execute(ctx)

    if skill_result.success:
        await _persist_report(check_type, skill_result.data or {})
        if linked_project:
            await db.flush()

    return {
        "success": skill_result.success,
        "data": skill_result.data,
        "error": skill_result.error,
        "warnings": skill_result.warnings,
        "source": "upload",
        "project_id": project_id or None,
        "bid_filename": bid_file.filename,
        "tender_filename": tender_file.filename if tender_file else None,
    }


@router.post("/{project_id}/signature")
async def check_signature(project_id: str, db: AsyncSession = Depends(get_db), current_user: User = Depends(get_current_user)):
    project, tender_text, bid_text = await _get_tender_and_bid_text(project_id, db, current_user)
    from services.check.skills.signature_check_skill import SignatureCheckSkill
    gateway = get_llm_gateway()
    skill = SignatureCheckSkill()
    ctx = SkillContext(project_id=project_id, db=db, llm=gateway, parameters={"tender_text": tender_text, "bid_text": bid_text})
    skill_result = await skill.safe_execute(ctx)
    if skill_result.success:
        report = CheckReport(project_id=project.id, type=CheckType.SIGNATURE, results=skill_result.data, risk_level=skill_result.data.get("risk_level", "low"))
        db.add(report)
        await db.flush()
    return {"success": skill_result.success, "data": skill_result.data, "error": skill_result.error, "warnings": skill_result.warnings}


@router.post("/{project_id}/validity")
async def check_validity(project_id: str, db: AsyncSession = Depends(get_db), current_user: User = Depends(get_current_user)):
    project, tender_text, bid_text = await _get_tender_and_bid_text(project_id, db, current_user)
    from services.check.skills.validity_check_skill import ValidityCheckSkill
    gateway = get_llm_gateway()
    skill = ValidityCheckSkill()
    ctx = SkillContext(project_id=project_id, db=db, llm=gateway, parameters={"tender_text": tender_text, "bid_text": bid_text})
    skill_result = await skill.safe_execute(ctx)
    if skill_result.success:
        report = CheckReport(project_id=project.id, type=CheckType.VALIDITY, results=skill_result.data, risk_level=skill_result.data.get("risk_level", "low"))
        db.add(report)
        await db.flush()
    return {"success": skill_result.success, "data": skill_result.data, "error": skill_result.error, "warnings": skill_result.warnings}


@router.post("/{project_id}/consistency")
async def check_consistency(project_id: str, db: AsyncSession = Depends(get_db), current_user: User = Depends(get_current_user)):
    project, tender_text, bid_text = await _get_tender_and_bid_text(project_id, db, current_user)
    from services.check.skills.consistency_check_skill import ConsistencyCheckSkill
    gateway = get_llm_gateway()
    skill = ConsistencyCheckSkill()
    ctx = SkillContext(project_id=project_id, db=db, llm=gateway, parameters={"tender_text": tender_text, "bid_text": bid_text})
    skill_result = await skill.safe_execute(ctx)
    if skill_result.success:
        report = CheckReport(project_id=project.id, type=CheckType.CONSISTENCY, results=skill_result.data, risk_level=skill_result.data.get("risk_level", "low"))
        db.add(report)
        await db.flush()
    return {"success": skill_result.success, "data": skill_result.data, "error": skill_result.error, "warnings": skill_result.warnings}


@router.post("/{project_id}/duplicate")
async def check_duplicate(project_id: str, db: AsyncSession = Depends(get_db), current_user: User = Depends(get_current_user)):
    project, tender_text, bid_text = await _get_tender_and_bid_text(project_id, db, current_user)
    from services.check.skills.duplicate_check_skill import DuplicateCheckSkill
    gateway = get_llm_gateway()
    skill = DuplicateCheckSkill()
    ctx = SkillContext(project_id=project_id, db=db, llm=gateway, parameters={"bid_text": bid_text, "reference_texts": []})
    skill_result = await skill.safe_execute(ctx)
    if skill_result.success:
        report = CheckReport(project_id=project.id, type=CheckType.DUPLICATE, results=skill_result.data, risk_level=skill_result.data.get("overall_risk", "low"))
        db.add(report)
        await db.flush()
    return {"success": skill_result.success, "data": skill_result.data, "error": skill_result.error, "warnings": skill_result.warnings}


@router.post("/{project_id}/mandatory-req")
async def check_mandatory_req(project_id: str, db: AsyncSession = Depends(get_db), current_user: User = Depends(get_current_user)):
    project, tender_text, bid_text = await _get_tender_and_bid_text(project_id, db, current_user)
    if not tender_text or not bid_text:
        raise HTTPException(status_code=400, detail="招标文件或投标文件内容为空")
    analysis_ctx = await _load_analysis_context(db, project.id)
    from services.check.skills.mandatory_req_check_skill import MandatoryReqCheckSkill
    gateway = get_llm_gateway()
    skill = MandatoryReqCheckSkill()
    ctx = SkillContext(
        project_id=project_id,
        db=db,
        llm=gateway,
        parameters=_build_skill_params("mandatoryReq", tender_text, bid_text, analysis_ctx),
    )
    skill_result = await skill.safe_execute(ctx)
    if skill_result.success:
        data = skill_result.data if isinstance(skill_result.data, dict) else {}
        risk_level = data.get("risk_level") or ("high" if data.get("has_critical_issues") else "low")
        report = CheckReport(project_id=project.id, type=CheckType.MANDATORY, results=data, risk_level=risk_level)
        db.add(report)
        await db.flush()
    return {"success": skill_result.success, "data": skill_result.data, "error": skill_result.error, "warnings": skill_result.warnings}


@router.get("/{project_id}/reports/{report_id}/export")
async def export_check_report(
    project_id: str,
    report_id: str,
    format: str = "markdown",
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    from fastapi.responses import PlainTextResponse

    # 先校验项目归属，再限定报告必须属于该项目，防止跨项目读取他人报告
    project = await load_project_with_access(db, project_id, current_user)
    project_name = project.name

    result = await db.execute(
        select(CheckReport).where(
            CheckReport.id == report_id,
            CheckReport.project_id == project_id,
        )
    )
    report = result.scalar_one_or_none()
    if not report:
        raise HTTPException(status_code=404, detail="报告不存在")

    from services.check.skills.check_report_export_skill import CheckReportExportSkill
    from services.llm_factory import get_llm_gateway

    gateway = get_llm_gateway()
    skill = CheckReportExportSkill()
    ctx = SkillContext(
        project_id=project_id,
        db=db,
        llm=gateway,
        parameters={
            "report_data": report.results or {},
            "format": format,
            "project_name": project_name,
        },
    )
    skill_result = await skill.safe_execute(ctx)

    if not skill_result.success:
        raise HTTPException(status_code=500, detail=skill_result.error)

    content = skill_result.data.get("content", "")
    content_type = "text/markdown" if format == "markdown" else "text/html" if format == "html" else "application/json"
    return PlainTextResponse(content=content, media_type=content_type)


@router.post("/{project_id}/doc-integrity")
async def check_doc_integrity(project_id: str, db: AsyncSession = Depends(get_db), current_user: User = Depends(get_current_user)):
    project, tender_text, bid_text = await _get_tender_and_bid_text(project_id, db, current_user)
    from services.check.skills.doc_integrity_check_skill import DocIntegrityCheckSkill
    gateway = get_llm_gateway()
    skill = DocIntegrityCheckSkill()
    ctx = SkillContext(project_id=project_id, db=db, llm=gateway, parameters={"tender_text": tender_text, "bid_text": bid_text})
    skill_result = await skill.safe_execute(ctx)
    if skill_result.success:
        report = CheckReport(project_id=project.id, type=CheckType.DOC_INTEGRITY, results=skill_result.data, risk_level=skill_result.data.get("risk_level", "low"))
        db.add(report)
        await db.flush()
    return {"success": skill_result.success, "data": skill_result.data, "error": skill_result.error, "warnings": skill_result.warnings}


@router.post("/{project_id}/ai-text-check")
async def check_ai_text(project_id: str, db: AsyncSession = Depends(get_db), current_user: User = Depends(get_current_user)):
    project, tender_text, bid_text = await _get_tender_and_bid_text(project_id, db, current_user)
    from services.check.skills.ai_text_check_skill import AITextCheckSkill
    gateway = get_llm_gateway()
    skill = AITextCheckSkill()
    ctx = SkillContext(project_id=project_id, db=db, llm=gateway, parameters={"bid_text": bid_text})
    skill_result = await skill.safe_execute(ctx)
    if skill_result.success:
        report = CheckReport(project_id=project.id, type=CheckType.AI_TEXT, results=skill_result.data, risk_level=skill_result.data.get("risk_level", "low"))
        db.add(report)
        await db.flush()
    return {"success": skill_result.success, "data": skill_result.data, "error": skill_result.error, "warnings": skill_result.warnings}


@router.post("/{project_id}/risk-score")
async def check_risk_score(project_id: str, db: AsyncSession = Depends(get_db), current_user: User = Depends(get_current_user)):
    project, tender_text, bid_text = await _get_tender_and_bid_text(project_id, db, current_user)
    reports_result = await db.execute(
        select(CheckReport).where(CheckReport.project_id == project.id)
    )
    reports = reports_result.scalars().all()
    check_results = {r.type.value if isinstance(r.type, CheckType) else str(r.type): r.results for r in reports}
    from services.check.skills.risk_score_skill import RiskScoreSkill
    skill = RiskScoreSkill()
    ctx = SkillContext(project_id=project_id, db=db, llm=get_llm_gateway(), parameters={"check_results": check_results})
    skill_result = await skill.safe_execute(ctx)
    # 与其他 20 项检查一致：结果落 CheckReport，报告列表可见
    if skill_result.success:
        report = CheckReport(
            project_id=project.id,
            type=CheckType.RISK_SCORE,
            results=skill_result.data,
            risk_level=skill_result.data.get("risk_level", "low"),
        )
        db.add(report)
        await db.flush()
    return {"success": skill_result.success, "data": skill_result.data, "error": skill_result.error}


@router.post("/{project_id}/cross-check")
async def check_cross(project_id: str, db: AsyncSession = Depends(get_db), current_user: User = Depends(get_current_user)):
    project, tender_text, bid_text = await _get_tender_and_bid_text(project_id, db, current_user)
    if not tender_text or not bid_text:
        raise HTTPException(status_code=400, detail="招标文件或投标文件内容为空")
    analysis_ctx = await _load_analysis_context(db, project.id)
    from services.check.skills.cross_check_skill import CrossCheckSkill
    gateway = get_llm_gateway()
    skill = CrossCheckSkill()
    ctx = SkillContext(
        project_id=project_id,
        db=db,
        llm=gateway,
        parameters=_build_skill_params("crossCheck", tender_text, bid_text, analysis_ctx),
    )
    skill_result = await skill.safe_execute(ctx)
    if skill_result.success:
        data = skill_result.data if isinstance(skill_result.data, dict) else {}
        risk_level = data.get("risk_level") or ("high" if data.get("has_critical_issues") else "low")
        report = CheckReport(project_id=project.id, type=CheckType.CROSS_CHECK, results=data, risk_level=risk_level)
        db.add(report)
        await db.flush()
    return {"success": skill_result.success, "data": skill_result.data, "error": skill_result.error, "warnings": skill_result.warnings}


@router.post("/{project_id}/sample-report")
async def check_sample_report(project_id: str, db: AsyncSession = Depends(get_db), current_user: User = Depends(get_current_user)):
    project, tender_text, bid_text = await _get_tender_and_bid_text(project_id, db, current_user)
    from services.check.skills.sample_report_check_skill import SampleReportCheckSkill
    gateway = get_llm_gateway()
    skill = SampleReportCheckSkill()
    ctx = SkillContext(project_id=project_id, db=db, llm=gateway, parameters={"tender_text": tender_text, "bid_text": bid_text})
    skill_result = await skill.safe_execute(ctx)
    if skill_result.success:
        report = CheckReport(project_id=project.id, type=CheckType.SAMPLE_REPORT, results=skill_result.data, risk_level=skill_result.data.get("risk_level", "low"))
        db.add(report)
        await db.flush()
    return {"success": skill_result.success, "data": skill_result.data, "error": skill_result.error, "warnings": skill_result.warnings}


@router.post("/{project_id}/joint-bid")
async def check_joint_bid(project_id: str, db: AsyncSession = Depends(get_db), current_user: User = Depends(get_current_user)):
    project, tender_text, bid_text = await _get_tender_and_bid_text(project_id, db, current_user)
    from services.check.skills.joint_bid_check_skill import JointBidCheckSkill
    gateway = get_llm_gateway()
    skill = JointBidCheckSkill()
    ctx = SkillContext(project_id=project_id, db=db, llm=gateway, parameters={"tender_text": tender_text, "bid_text": bid_text})
    skill_result = await skill.safe_execute(ctx)
    if skill_result.success:
        report = CheckReport(project_id=project.id, type=CheckType.JOINT_BID, results=skill_result.data, risk_level=skill_result.data.get("risk_level", "low"))
        db.add(report)
        await db.flush()
    return {"success": skill_result.success, "data": skill_result.data, "error": skill_result.error, "warnings": skill_result.warnings}


@router.post("/{project_id}/ebid-submit")
async def check_ebid_submit(project_id: str, db: AsyncSession = Depends(get_db), current_user: User = Depends(get_current_user)):
    project, tender_text, bid_text = await _get_tender_and_bid_text(project_id, db, current_user)
    from services.check.skills.ebid_submit_check_skill import EbidSubmitCheckSkill
    gateway = get_llm_gateway()
    skill = EbidSubmitCheckSkill()
    ctx = SkillContext(project_id=project_id, db=db, llm=gateway, parameters={"tender_text": tender_text, "bid_text": bid_text})
    skill_result = await skill.safe_execute(ctx)
    if skill_result.success:
        report = CheckReport(project_id=project.id, type=CheckType.EBID_SUBMIT, results=skill_result.data, risk_level=skill_result.data.get("risk_level", "low"))
        db.add(report)
        await db.flush()
    return {"success": skill_result.success, "data": skill_result.data, "error": skill_result.error, "warnings": skill_result.warnings}


@router.post("/{project_id}/pricing-logic")
async def check_pricing_logic(project_id: str, db: AsyncSession = Depends(get_db), current_user: User = Depends(get_current_user)):
    project, tender_text, bid_text = await _get_tender_and_bid_text(project_id, db, current_user)
    from services.check.skills.pricing_logic_check_skill import PricingLogicCheckSkill
    gateway = get_llm_gateway()
    skill = PricingLogicCheckSkill()
    ctx = SkillContext(project_id=project_id, db=db, llm=gateway, parameters={"tender_text": tender_text, "bid_text": bid_text})
    skill_result = await skill.safe_execute(ctx)
    if skill_result.success:
        report = CheckReport(project_id=project.id, type=CheckType.PRICING_LOGIC, results=skill_result.data, risk_level=skill_result.data.get("risk_level", "low"))
        db.add(report)
        await db.flush()
    return {"success": skill_result.success, "data": skill_result.data, "error": skill_result.error, "warnings": skill_result.warnings}
