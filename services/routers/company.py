"""企业档案、证照原件库、项目绑定、导出前检与「文件放哪儿？」归类助手 REST API。"""
from __future__ import annotations

import asyncio
import logging
import uuid
from typing import Any

from fastapi import APIRouter, Body, Depends, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from core.settings import get_settings
from services.audit import record_audit
from services.company_vault import (
    MAX_ASSET_FILE_BYTES,
    PLACEHOLDER_SPECS,
    STANDARD_ASSET_SLOTS,
    build_export_readiness_report,
    default_slot_is_sensitive,
    default_slot_multi_allowed,
    delete_asset_files,
    delete_profile_files,
    extract_project_known_meta,
    get_assets_root,
    get_slot_label,
    ingest_asset_file_sync,
    is_masked_placeholder,
    is_valid_slot_key,
    load_profile_assets,
    normalize_expiry_str,
    normalize_shareholders,
    preserve_masked_shareholders,
    resolve_asset_path,
    resolve_company_profile_for_project,
    serialize_asset,
    serialize_profile,
)
from services.database import get_db
from services.format.watermark import default_watermark_text
from services.middleware.rbac_middleware import (
    check_user_permission,
    get_current_user,
    load_project_with_access,
    require_permission,
)
from services.models import Analysis, Chapter, CompanyAsset, CompanyProfile, User
from services.assistant_service import AssistantChatRequest, chat_with_assistant
from services.placement_advisor import ADVISOR_EXAMPLES, advise_placement

logger = logging.getLogger(__name__)

router = APIRouter()


# ── Pydantic 请求模型 ─────────────────────────────────────────────────

class ShareholderItem(BaseModel):
    name: str = ""
    shareholder_type: str = "自然人"
    id_no: str = ""
    ratio: str = ""
    capital: str = ""


class CompanyProfileUpsert(BaseModel):
    name: str
    short_name: str = ""
    credit_code: str = ""
    registered_capital: str = ""
    established_date: str = ""
    company_type: str = ""
    registered_address: str = ""
    business_scope: str = ""
    phone: str = ""
    email: str = ""
    website: str = ""
    postal_code: str = ""
    bank_name: str = ""
    bank_account: str = ""
    legal_rep_name: str = ""
    legal_rep_title: str = "法定代表人"
    legal_rep_phone: str = ""
    authorized_rep_name: str = ""
    authorized_rep_title: str = ""
    authorized_rep_phone: str = ""
    extra_fields: dict[str, Any] = Field(default_factory=dict)
    # 本地敏感字段
    legal_rep_id_no: str = ""
    authorized_rep_id_no: str = ""
    shareholders: list[ShareholderItem] = Field(default_factory=list)
    is_default: bool | None = None


class CompanyAssetUpdate(BaseModel):
    slot_key: str | None = None
    title: str | None = None
    cert_no: str | None = None
    issued_by: str | None = None
    issue_date: str | None = None
    expires_at: str | None = None
    is_sensitive: bool | None = None
    notes: str | None = None
    sort_order: int | None = None


class ExportWatermarkConfig(BaseModel):
    enabled: bool = True
    text: str = ""


class ProjectCompanyBindingUpdate(BaseModel):
    company_profile_id: str | None = None
    export_watermark: ExportWatermarkConfig | None = None
    enable_watermark: bool | None = None
    watermark_text: str | None = None


class ProjectExportCheckRequest(BaseModel):
    template: str | None = None
    company_profile_id: str | None = None


class PlacementAdviseRequest(BaseModel):
    query: str = ""
    filename: str = ""
    file_ext: str = ""
    file_size: int | None = None
    is_scanned_hint: bool | None = None
    use_llm: bool = True


# ── RBAC 敏感权限辅助 ────────────────────────────────────────────────

async def _has_sensitive_permission(user: User, db: AsyncSession) -> bool:
    """判断当前用户在当前模式下是否拥有敏感身份信息读写权。

    - 单机免登录模式（auth_required=False）：自动放行；
    - 团队鉴权模式（auth_required=True）：严格检查 RBAC `company.sensitive` 权限。
    """
    if not get_settings().is_auth_required():
        return True
    return await check_user_permission(str(user.id), "company.sensitive", db)


def _extract_profile_sensitive_state(profile: CompanyProfile) -> tuple[str, str, list[dict[str, str]]]:
    return (
        str(profile.legal_rep_id_no or "").strip(),
        str(profile.authorized_rep_id_no or "").strip(),
        normalize_shareholders(profile.shareholders or []),
    )


def _profile_has_sensitive_data(profile: CompanyProfile) -> bool:
    """判断企业档案是否已填写任意非空敏感字段（身份证号、银行账号或股东信息）。"""
    legal_id, auth_id, shareholders = _extract_profile_sensitive_state(profile)
    bank_acct = str(profile.bank_account or "").strip()
    return bool(legal_id or auth_id or bank_acct or shareholders)


# ── 元数据端点 ────────────────────────────────────────────────────────

@router.get("/meta")
async def get_company_meta(
    _current_user: User = Depends(require_permission("company.read")),
):
    """返回标准证照槽位、占位符说明及「文件放哪儿？」快捷示例。"""
    return {
        "slots": STANDARD_ASSET_SLOTS,
        "placeholders": PLACEHOLDER_SPECS,
        "advisor_examples": ADVISOR_EXAMPLES,
    }


# ── 企业档案 CRUD ─────────────────────────────────────────────────────

@router.get("/profiles")
async def list_company_profiles(
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_permission("company.read")),
):
    can_sensitive = await _has_sensitive_permission(current_user, db)
    profiles = (
        await db.execute(
            select(CompanyProfile).order_by(
                CompanyProfile.is_default.desc(),
                CompanyProfile.created_at.asc(),
            )
        )
    ).scalars().all()

    all_assets = (
        await db.execute(
            select(CompanyAsset).order_by(
                CompanyAsset.sort_order.asc(),
                CompanyAsset.created_at.asc(),
            )
        )
    ).scalars().all()
    assets_by_profile: dict[str, list[CompanyAsset]] = {}
    for a in all_assets:
        assets_by_profile.setdefault(str(a.profile_id), []).append(a)

    default_id = next((str(p.id) for p in profiles if p.is_default), None)
    return {
        "profiles": [
            serialize_profile(
                p,
                include_sensitive=can_sensitive,
                assets=assets_by_profile.get(str(p.id), []),
            )
            for p in profiles
        ],
        "default_profile_id": default_id,
    }


@router.post("/profiles")
async def create_company_profile(
    payload: CompanyProfileUpsert,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_permission("company.write")),
):
    name = (payload.name or "").strip()
    if not name:
        raise HTTPException(status_code=400, detail="企业全称不能为空")

    can_sensitive = await _has_sensitive_permission(current_user, db)
    cleaned_shareholders = normalize_shareholders([s.model_dump() for s in payload.shareholders])
    has_sensitive_input = bool(
        payload.legal_rep_id_no.strip()
        or payload.authorized_rep_id_no.strip()
        or payload.bank_account.strip()
        or any(sh.get("id_no") for sh in cleaned_shareholders)
    )
    if has_sensitive_input and not can_sensitive:
        raise HTTPException(status_code=403, detail="权限不足: 需要 company.sensitive")

    existing_any = (
        await db.execute(select(CompanyProfile.id).limit(1))
    ).scalar_one_or_none()
    should_be_default = True if existing_any is None else bool(payload.is_default)

    if should_be_default:
        await db.execute(update(CompanyProfile).values(is_default=False))

    profile = CompanyProfile(
        name=name,
        short_name=payload.short_name.strip(),
        credit_code=payload.credit_code.strip(),
        registered_capital=payload.registered_capital.strip(),
        established_date=payload.established_date.strip(),
        company_type=payload.company_type.strip(),
        registered_address=payload.registered_address.strip(),
        business_scope=payload.business_scope.strip(),
        phone=payload.phone.strip(),
        email=payload.email.strip(),
        website=payload.website.strip(),
        postal_code=payload.postal_code.strip(),
        bank_name=payload.bank_name.strip(),
        bank_account=payload.bank_account.strip(),
        legal_rep_name=payload.legal_rep_name.strip(),
        legal_rep_title=(payload.legal_rep_title or "法定代表人").strip() or "法定代表人",
        legal_rep_phone=payload.legal_rep_phone.strip(),
        authorized_rep_name=payload.authorized_rep_name.strip(),
        authorized_rep_title=payload.authorized_rep_title.strip(),
        authorized_rep_phone=payload.authorized_rep_phone.strip(),
        extra_fields=dict(payload.extra_fields or {}),
        legal_rep_id_no=payload.legal_rep_id_no.strip(),
        authorized_rep_id_no=payload.authorized_rep_id_no.strip(),
        shareholders=cleaned_shareholders,
        is_default=should_be_default,
        created_by=str(current_user.id) if getattr(current_user, "id", None) else None,
    )
    db.add(profile)
    await db.flush()
    await db.commit()
    await db.refresh(profile)

    return {
        "success": True,
        "id": str(profile.id),
        "profile": serialize_profile(profile, include_sensitive=can_sensitive, assets=[]),
    }


@router.get("/profiles/{profile_id}")
async def get_company_profile(
    profile_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_permission("company.read")),
):
    profile = (
        await db.execute(select(CompanyProfile).where(CompanyProfile.id == profile_id))
    ).scalar_one_or_none()
    if not profile:
        raise HTTPException(status_code=404, detail="企业档案不存在")

    can_sensitive = await _has_sensitive_permission(current_user, db)
    assets = await load_profile_assets(db, profile.id)
    return {
        "profile": serialize_profile(profile, include_sensitive=can_sensitive, assets=assets),
        "assets": [serialize_asset(a, include_sensitive=can_sensitive) for a in assets],
    }


@router.put("/profiles/{profile_id}")
async def update_company_profile(
    profile_id: str,
    payload: CompanyProfileUpsert,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_permission("company.write")),
):
    profile = (
        await db.execute(select(CompanyProfile).where(CompanyProfile.id == profile_id))
    ).scalar_one_or_none()
    if not profile:
        raise HTTPException(status_code=404, detail="企业档案不存在")

    name = (payload.name or "").strip()
    if not name:
        raise HTTPException(status_code=400, detail="企业全称不能为空")

    can_sensitive = await _has_sensitive_permission(current_user, db)
    old_legal_id, old_auth_id, old_shareholders = _extract_profile_sensitive_state(profile)

    # 关键保真逻辑：当敏感字段带 '****' 脱敏串回传时，强制保留数据库真实值，绝不覆写！
    incoming_legal_id = payload.legal_rep_id_no.strip()
    new_legal_id = old_legal_id if is_masked_placeholder(incoming_legal_id) else incoming_legal_id

    incoming_auth_id = payload.authorized_rep_id_no.strip()
    new_auth_id = old_auth_id if is_masked_placeholder(incoming_auth_id) else incoming_auth_id

    old_bank_acct = str(profile.bank_account or "").strip()
    incoming_bank_acct = payload.bank_account.strip()
    new_bank_acct = (
        old_bank_acct
        if is_masked_placeholder(incoming_bank_acct)
        else incoming_bank_acct
    )

    incoming_sh = normalize_shareholders([s.model_dump() for s in payload.shareholders])
    new_shareholders = preserve_masked_shareholders(incoming_sh, old_shareholders)

    sensitive_changed = (
        new_legal_id != old_legal_id
        or new_auth_id != old_auth_id
        or new_bank_acct != old_bank_acct
        or [s.get("id_no", "") for s in new_shareholders]
        != [s.get("id_no", "") for s in old_shareholders]
    )
    if sensitive_changed and not can_sensitive:
        raise HTTPException(status_code=403, detail="权限不足: 需要 company.sensitive")

    if payload.is_default is True:
        await db.execute(
            update(CompanyProfile)
            .where(CompanyProfile.id != profile.id)
            .values(is_default=False)
        )
        profile.is_default = True
    elif payload.is_default is False:
        profile.is_default = False

    profile.name = name
    profile.short_name = payload.short_name.strip()
    profile.credit_code = payload.credit_code.strip()
    profile.registered_capital = payload.registered_capital.strip()
    profile.established_date = payload.established_date.strip()
    profile.company_type = payload.company_type.strip()
    profile.registered_address = payload.registered_address.strip()
    profile.business_scope = payload.business_scope.strip()
    profile.phone = payload.phone.strip()
    profile.email = payload.email.strip()
    profile.website = payload.website.strip()
    profile.postal_code = payload.postal_code.strip()
    profile.bank_name = payload.bank_name.strip()
    profile.bank_account = new_bank_acct
    profile.legal_rep_name = payload.legal_rep_name.strip()
    profile.legal_rep_title = (payload.legal_rep_title or "法定代表人").strip() or "法定代表人"
    profile.legal_rep_phone = payload.legal_rep_phone.strip()
    profile.authorized_rep_name = payload.authorized_rep_name.strip()
    profile.authorized_rep_title = payload.authorized_rep_title.strip()
    profile.authorized_rep_phone = payload.authorized_rep_phone.strip()
    profile.extra_fields = dict(payload.extra_fields or {})
    profile.legal_rep_id_no = new_legal_id
    profile.authorized_rep_id_no = new_auth_id
    profile.shareholders = new_shareholders

    await db.commit()
    await db.refresh(profile)
    assets = await load_profile_assets(db, profile.id)
    return {
        "success": True,
        "profile": serialize_profile(profile, include_sensitive=can_sensitive, assets=assets),
    }


@router.delete("/profiles/{profile_id}")
async def delete_company_profile(
    profile_id: str,
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_permission("company.write")),
):
    profile = (
        await db.execute(select(CompanyProfile).where(CompanyProfile.id == profile_id))
    ).scalar_one_or_none()
    if not profile:
        raise HTTPException(status_code=404, detail="企业档案不存在")

    has_sensitive_asset = (
        await db.execute(
            select(CompanyAsset.id)
            .where(
                CompanyAsset.profile_id == profile.id,
                CompanyAsset.is_sensitive.is_(True),
            )
            .limit(1)
        )
    ).scalar_one_or_none() is not None
    if (_profile_has_sensitive_data(profile) or has_sensitive_asset) and not await _has_sensitive_permission(
        current_user, db
    ):
        raise HTTPException(
            status_code=403,
            detail="权限不足: 该企业档案包含敏感身份信息或敏感证照原件，删除需要 company.sensitive 权限",
        )

    was_default = bool(profile.is_default)
    pid = str(profile.id)
    profile_name = profile.name or ""
    await db.delete(profile)
    await db.flush()

    new_default_id: str | None = None
    if was_default:
        oldest = (
            await db.execute(
                select(CompanyProfile)
                .order_by(CompanyProfile.created_at.asc())
                .limit(1)
            )
        ).scalars().first()
        if oldest is not None:
            oldest.is_default = True
            new_default_id = str(oldest.id)

    await record_audit(
        db,
        actor=current_user,
        request=request,
        category="company",
        action="company.profile.delete",
        target_type="company_profile",
        target_id=pid,
        target_name=profile_name,
        result="success",
        detail={"was_default": was_default, "new_default_profile_id": new_default_id},
    )
    await db.commit()
    delete_profile_files(pid)
    return {
        "success": True,
        "deleted_id": pid,
        "new_default_profile_id": new_default_id,
    }


@router.post("/profiles/{profile_id}/set-default")
async def set_default_company_profile(
    profile_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_permission("company.write")),
):
    profile = (
        await db.execute(select(CompanyProfile).where(CompanyProfile.id == profile_id))
    ).scalar_one_or_none()
    if not profile:
        raise HTTPException(status_code=404, detail="企业档案不存在")

    await db.execute(update(CompanyProfile).values(is_default=False))
    profile.is_default = True
    await db.commit()
    await db.refresh(profile)

    can_sensitive = await _has_sensitive_permission(current_user, db)
    assets = await load_profile_assets(db, profile.id)
    return {
        "success": True,
        "default_profile_id": str(profile.id),
        "profile": serialize_profile(profile, include_sensitive=can_sensitive, assets=assets),
    }


# ── 企业证照原件库 CRUD ───────────────────────────────────────────────

@router.get("/profiles/{profile_id}/assets")
async def list_company_assets(
    profile_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_permission("company.read")),
):
    profile = (
        await db.execute(select(CompanyProfile).where(CompanyProfile.id == profile_id))
    ).scalar_one_or_none()
    if not profile:
        raise HTTPException(status_code=404, detail="企业档案不存在")

    can_sensitive = await _has_sensitive_permission(current_user, db)
    assets = await load_profile_assets(db, profile.id)
    return {
        "assets": [serialize_asset(a, include_sensitive=can_sensitive) for a in assets],
    }


@router.post("/profiles/{profile_id}/assets")
async def upload_company_asset(
    profile_id: str,
    request: Request,
    file: UploadFile = File(...),
    slot_key: str = Form(...),
    title: str = Form(""),
    cert_no: str = Form(""),
    issued_by: str = Form(""),
    issue_date: str = Form(""),
    expires_at: str = Form(""),
    is_sensitive: bool | None = Form(None),
    notes: str = Form(""),
    replace_existing: bool | None = Form(None),
    page_range: str = Form(""),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_permission("company.write")),
):
    profile = (
        await db.execute(select(CompanyProfile).where(CompanyProfile.id == profile_id))
    ).scalar_one_or_none()
    if not profile:
        raise HTTPException(status_code=404, detail="企业档案不存在")

    pid = str(profile.id)
    profile_name = profile.name or ""

    clean_slot = (slot_key or "").strip().lower()
    if not is_valid_slot_key(clean_slot):
        raise HTTPException(
            status_code=400,
            detail="非法证照槽位标识（仅允许小写字母、数字、下划线或连字符，长度 2~64 位）",
        )

    resolved_sensitive = (
        default_slot_is_sensitive(clean_slot) if is_sensitive is None else bool(is_sensitive)
    )
    can_sensitive = await _has_sensitive_permission(current_user, db)
    if resolved_sensitive and not can_sensitive:
        raise HTTPException(status_code=403, detail="权限不足: 需要 company.sensitive")

    should_replace = (
        (not default_slot_multi_allowed(clean_slot))
        if replace_existing is None
        else bool(replace_existing)
    )
    # 落盘前先检查同槽位待替换记录，防止无 company.sensitive 权限时用 is_sensitive=false&replace_existing=true 覆盖销毁敏感证照
    if should_replace:
        precheck_old_rows = (
            await db.execute(
                select(CompanyAsset).where(
                    CompanyAsset.profile_id == pid,
                    CompanyAsset.slot_key == clean_slot,
                )
            )
        ).scalars().all()
        if not can_sensitive and any(bool(old.is_sensitive) for old in precheck_old_rows):
            raise HTTPException(
                status_code=403,
                detail="权限不足: 替换包含敏感证照的槽位需要 company.sensitive 权限",
            )

    try:
        normalized_issue_date = (
            normalize_expiry_str(issue_date, strict=True, field_label="发证日期")
            if issue_date.strip()
            else ""
        )
        normalized_expires_at = (
            normalize_expiry_str(expires_at, strict=True, field_label="有效期")
            if expires_at.strip()
            else ""
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    raw_bytes = await file.read()
    if len(raw_bytes) > MAX_ASSET_FILE_BYTES:
        raise HTTPException(
            status_code=413,
            detail=f"证照文件大小超过限制（最大 {MAX_ASSET_FILE_BYTES // 1024 // 1024}MB）",
        )

    new_asset_id = str(uuid.uuid4())
    assets_root = get_assets_root(ensure=True)
    try:
        ingest_info = await asyncio.to_thread(
            ingest_asset_file_sync,
            raw_bytes,
            file.filename or "certificate.png",
            pid,
            new_asset_id,
            assets_root,
            slot_key=clean_slot,
            page_range=page_range,
        )
    except ValueError as exc:
        delete_asset_files(pid, new_asset_id)
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception:
        delete_asset_files(pid, new_asset_id)
        raise

    replaced_asset_ids: list[str] = []
    try:
        if should_replace:
            old_rows = (
                await db.execute(
                    select(CompanyAsset).where(
                        CompanyAsset.profile_id == pid,
                        CompanyAsset.slot_key == clean_slot,
                    )
                )
            ).scalars().all()
            if not can_sensitive and any(bool(old.is_sensitive) for old in old_rows):
                raise HTTPException(
                    status_code=403,
                    detail="权限不足: 替换包含敏感证照的槽位需要 company.sensitive 权限",
                )
            for old in old_rows:
                replaced_asset_ids.append(str(old.id))
                await db.delete(old)
            if old_rows:
                await db.flush()

        existing_count = len(
            (
                await db.execute(
                    select(CompanyAsset.id).where(CompanyAsset.profile_id == pid)
                )
            ).all()
        )

        clean_title = (title or "").strip() or get_slot_label(clean_slot)
        asset = CompanyAsset(
            id=new_asset_id,
            profile_id=pid,
            slot_key=clean_slot,
            title=clean_title,
            cert_no=cert_no.strip(),
            issued_by=issued_by.strip(),
            issue_date=normalized_issue_date,
            expires_at=normalized_expires_at,
            is_sensitive=resolved_sensitive,
            notes=notes.strip(),
            original_filename=ingest_info["original_filename"],
            mime_type=ingest_info["mime_type"],
            file_size=ingest_info["file_size"],
            original_file=ingest_info["original_file"],
            page_images=ingest_info["page_images"],
            page_count=ingest_info["page_count"],
            width=ingest_info["width"],
            height=ingest_info["height"],
            sort_order=existing_count,
        )
        db.add(asset)
        await record_audit(
            db,
            actor=current_user,
            request=request,
            category="company",
            action="company.asset.upload",
            target_type="company_asset",
            target_id=str(asset.id),
            target_name=clean_title,
            result="success",
            detail={
                "profile_id": pid,
                "profile_name": profile_name,
                "slot_key": clean_slot,
                "is_sensitive": resolved_sensitive,
                "expires_at": asset.expires_at or "",
                "replaced_count": len(replaced_asset_ids),
                "page_count": ingest_info["page_count"],
                "source_page_count": ingest_info.get("source_page_count", ingest_info["page_count"]),
                "selected_page_range": ingest_info.get("selected_page_range", ""),
            },
        )
        await db.commit()
        await db.refresh(asset)
    except Exception:
        await db.rollback()
        delete_asset_files(pid, new_asset_id)
        raise

    # DB 提交后再清理被替换的旧磁盘文件
    for old_id in replaced_asset_ids:
        delete_asset_files(pid, old_id)

    return {
        "success": True,
        "asset": serialize_asset(asset, include_sensitive=can_sensitive),
        "source_page_count": ingest_info.get("source_page_count", ingest_info["page_count"]),
        "selected_page_range": ingest_info.get("selected_page_range", ""),
    }


@router.patch("/assets/{asset_id}")
async def update_company_asset(
    asset_id: str,
    payload: CompanyAssetUpdate,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_permission("company.write")),
):
    asset = (
        await db.execute(select(CompanyAsset).where(CompanyAsset.id == asset_id))
    ).scalar_one_or_none()
    if not asset:
        raise HTTPException(status_code=404, detail="证照记录不存在")

    can_sensitive = await _has_sensitive_permission(current_user, db)
    if (bool(asset.is_sensitive) or bool(payload.is_sensitive)) and not can_sensitive:
        raise HTTPException(status_code=403, detail="权限不足: 需要 company.sensitive")

    if payload.slot_key is not None:
        clean_slot = payload.slot_key.strip().lower()
        if not is_valid_slot_key(clean_slot):
            raise HTTPException(status_code=400, detail="非法证照槽位标识")
        asset.slot_key = clean_slot
    if payload.title is not None:
        cleaned_title = payload.title.strip()
        if not cleaned_title:
            raise HTTPException(status_code=400, detail="证照标题不能为空")
        asset.title = cleaned_title
    if payload.cert_no is not None:
        incoming_cert_no = payload.cert_no.strip()
        if not is_masked_placeholder(incoming_cert_no):
            asset.cert_no = incoming_cert_no
    if payload.issued_by is not None:
        asset.issued_by = payload.issued_by.strip()
    if payload.issue_date is not None:
        try:
            asset.issue_date = (
                normalize_expiry_str(payload.issue_date, strict=True, field_label="发证日期")
                if payload.issue_date.strip()
                else ""
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
    if payload.expires_at is not None:
        try:
            asset.expires_at = (
                normalize_expiry_str(payload.expires_at, strict=True, field_label="有效期")
                if payload.expires_at.strip()
                else ""
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
    if payload.is_sensitive is not None:
        asset.is_sensitive = bool(payload.is_sensitive)
    if payload.notes is not None:
        asset.notes = payload.notes.strip()
    if payload.sort_order is not None:
        asset.sort_order = int(payload.sort_order)

    await db.commit()
    await db.refresh(asset)
    return {
        "success": True,
        "asset": serialize_asset(asset, include_sensitive=can_sensitive),
    }


@router.delete("/assets/{asset_id}")
async def delete_company_asset(
    asset_id: str,
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_permission("company.write")),
):
    asset = (
        await db.execute(select(CompanyAsset).where(CompanyAsset.id == asset_id))
    ).scalar_one_or_none()
    if not asset:
        raise HTTPException(status_code=404, detail="证照记录不存在")

    can_sensitive = await _has_sensitive_permission(current_user, db)
    if bool(asset.is_sensitive) and not can_sensitive:
        raise HTTPException(status_code=403, detail="权限不足: 需要 company.sensitive")

    pid = str(asset.profile_id)
    aid = str(asset.id)
    asset_title = asset.title or ""
    slot_key = asset.slot_key or ""
    await db.delete(asset)
    await record_audit(
        db,
        actor=current_user,
        request=request,
        category="company",
        action="company.asset.delete",
        target_type="company_asset",
        target_id=aid,
        target_name=asset_title,
        result="success",
        detail={"profile_id": pid, "slot_key": slot_key},
    )
    await db.commit()
    delete_asset_files(pid, aid)
    return {"success": True, "deleted_id": aid}


@router.get("/assets/{asset_id}/pages/{page_no}")
async def get_company_asset_page(
    asset_id: str,
    page_no: int,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_permission("company.read")),
):
    """返回本地渲染好的证照页面 PNG 图片（支持 Authorization 头及 ?token= 查询参数）。"""
    asset = (
        await db.execute(select(CompanyAsset).where(CompanyAsset.id == asset_id))
    ).scalar_one_or_none()
    if not asset:
        raise HTTPException(status_code=404, detail="证照记录不存在")

    if bool(asset.is_sensitive) and not await _has_sensitive_permission(current_user, db):
        raise HTTPException(status_code=403, detail="权限不足: 需要 company.sensitive 才能预览敏感证件原件")

    pages = list(asset.page_images or []) if isinstance(asset.page_images, list) else []
    if page_no < 1 or page_no > len(pages):
        raise HTTPException(status_code=404, detail="证照页码不存在")

    try:
        resolved = resolve_asset_path(pages[page_no - 1])
    except ValueError as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from exc

    if not resolved.is_file():
        raise HTTPException(status_code=404, detail="证照图片文件缺失，请重新上传")

    headers = {"Cache-Control": "private, no-store"} if bool(asset.is_sensitive) else {}
    return FileResponse(str(resolved), media_type="image/png", headers=headers)


# ── 项目级企业档案绑定与导出前体检 ────────────────────────────────────

@router.get("/projects/{project_id}/binding")
async def get_project_company_binding(
    project_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    project = await load_project_with_access(db, project_id, current_user)
    cfg = project.config if isinstance(project.config, dict) else {}
    explicit_profile_id = str(cfg.get("company_profile_id") or "").strip() or None
    effective_profile = await resolve_company_profile_for_project(db, project)

    saved_wm = cfg.get("export_watermark") if isinstance(cfg.get("export_watermark"), dict) else {}
    wm_enabled = bool(saved_wm.get("enabled", True)) if "enabled" in saved_wm else True
    wm_text = str(saved_wm.get("text") or "").strip() or default_watermark_text(project.name)

    return {
        "success": True,
        "project_id": str(project.id),
        "company_profile_id": explicit_profile_id,
        "effective_profile_id": str(effective_profile.id) if effective_profile else None,
        "effective_profile_name": str(effective_profile.name) if effective_profile else "",
        "export_watermark": {
            "enabled": wm_enabled,
            "text": wm_text,
        },
    }


@router.put("/projects/{project_id}/binding")
async def update_project_company_binding(
    project_id: str,
    payload: ProjectCompanyBindingUpdate,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    project = await load_project_with_access(db, project_id, current_user)
    cfg = dict(project.config or {}) if isinstance(project.config, dict) else {}

    if "company_profile_id" in payload.model_fields_set:
        raw_pid = (payload.company_profile_id or "").strip()
        if raw_pid:
            prof = (
                await db.execute(select(CompanyProfile).where(CompanyProfile.id == raw_pid))
            ).scalar_one_or_none()
            if not prof:
                raise HTTPException(status_code=404, detail="所选企业档案不存在")
            cfg["company_profile_id"] = str(prof.id)
        else:
            cfg.pop("company_profile_id", None)

    saved_wm = dict(cfg.get("export_watermark") or {}) if isinstance(cfg.get("export_watermark"), dict) else {}
    if payload.export_watermark is not None:
        saved_wm["enabled"] = bool(payload.export_watermark.enabled)
        saved_wm["text"] = payload.export_watermark.text.strip()
        cfg["export_watermark"] = saved_wm
    elif payload.enable_watermark is not None or payload.watermark_text is not None:
        if payload.enable_watermark is not None:
            saved_wm["enabled"] = bool(payload.enable_watermark)
        if payload.watermark_text is not None:
            saved_wm["text"] = payload.watermark_text.strip()
        cfg["export_watermark"] = saved_wm

    project.config = cfg
    await db.commit()

    effective_profile = await resolve_company_profile_for_project(db, project)
    final_wm = cfg.get("export_watermark") if isinstance(cfg.get("export_watermark"), dict) else {}
    wm_enabled = bool(final_wm.get("enabled", True)) if "enabled" in final_wm else True
    wm_text = str(final_wm.get("text") or "").strip() or default_watermark_text(project.name)
    return {
        "success": True,
        "project_id": str(project.id),
        "company_profile_id": str(cfg.get("company_profile_id") or "").strip() or None,
        "effective_profile_id": str(effective_profile.id) if effective_profile else None,
        "effective_profile_name": str(effective_profile.name) if effective_profile else "",
        "export_watermark": {
            "enabled": wm_enabled,
            "text": wm_text,
        },
    }


@router.post("/projects/{project_id}/export-check")
async def check_project_export_readiness(
    project_id: str,
    payload: ProjectExportCheckRequest | None = Body(default=None),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """导出前体检：校验占位符缺失字段、缺失证照原件、过期/临期证照拦截与暗标防泄露扫描。"""
    from services.format.skills.docx_format_skill import DocxFormatSkill, normalize_template_name

    project = await load_project_with_access(db, project_id, current_user)
    req_tpl = payload.template if payload and payload.template else None
    if not req_tpl and isinstance(project.config, dict):
        req_tpl = project.config.get("export_template")
    template = normalize_template_name(req_tpl) if req_tpl != "none" else "none"
    tpl_cfg = DocxFormatSkill._load_template_config(template) if template != "none" else {}
    is_dark_bid = bool(tpl_cfg.get("strip_metadata", False)) or template == "技术标暗标"

    explicit_pid = payload.company_profile_id if payload else None
    profile = await resolve_company_profile_for_project(
        db, project, explicit_profile_id=explicit_pid
    )
    assets = await load_profile_assets(db, profile.id if profile else None)

    ch_rows = (
        await db.execute(
            select(Chapter)
            .where(Chapter.project_id == project.id)
            .order_by(Chapter.sort_order.asc())
        )
    ).scalars().all()
    chapters = [
        (str(c.id), str(c.title or ""), str(c.content or ""))
        for c in ch_rows
        if c.content and c.content.strip()
    ]

    analysis_row = (
        await db.execute(
            select(Analysis)
            .where(Analysis.project_id == project.id)
            .order_by(Analysis.created_at.desc())
            .limit(1)
        )
    ).scalars().first()
    project_meta = extract_project_known_meta(project, analysis_row)

    return build_export_readiness_report(
        project_id=str(project.id),
        template=template,
        is_dark_bid=is_dark_bid,
        chapters=chapters,
        profile=profile,
        assets=assets,
        project_meta=project_meta,
    )


# ── 「文件放哪儿？」智能归类问答助手 ─────────────────────────────────

@router.post("/placement-advise")
async def placement_advise(
    payload: PlacementAdviseRequest,
    _current_user: User = Depends(get_current_user),
):
    """根据用户自然语言描述或本地文件元信息（不含文件字节流）给出精准归类建议与一键跳转路由。"""
    try:
        return await advise_placement(
            query=payload.query,
            filename=payload.filename,
            file_ext=payload.file_ext,
            file_size=payload.file_size,
            is_scanned_hint=payload.is_scanned_hint,
            use_llm=payload.use_llm,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@router.post("/assistant/chat")
async def company_assistant_chat_alias(
    payload: AssistantChatRequest,
    _current_user: User = Depends(get_current_user),
):
    """通用 AI 助手兼容别名路由（委托至 /api/assistant/chat 同一服务实现）。"""
    try:
        return await chat_with_assistant(
            message=payload.message,
            history=payload.history,
            current_route=payload.current_route,
            current_tab=payload.current_tab,
            use_llm=payload.use_llm,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
