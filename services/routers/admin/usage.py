"""管理中心 — 多维用量与参考费用分析、调用流水检索/导出、模型参考单价配置。"""
from __future__ import annotations

import csv
import io
import math
from datetime import date, datetime, timedelta
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import Response
from pydantic import BaseModel, Field, field_validator
from sqlalchemy import and_, case, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from core.usage_tracker import get_usage_report
from services.audit import record_audit
from services.database import get_db
from services.middleware.rbac_middleware import require_permission
from services.models import ModelPrice, Project, UsageLog, User
from services.routers.admin._cost import (
    compute_row_cost,
    price_join_cond,
    round_cost,
    sum_cost_expr,
    sum_priced_tokens_expr,
    sum_unpriced_tokens_expr,
)
from services.routers.admin.projects import SCENE_LABELS
from services.usage_log_writer import get_usage_log_writer

router = APIRouter()

CAPABILITY_LABELS: dict[str, str] = {
    "llm": "大语言模型",
    "embedding": "向量模型",
    "image": "AI 生图",
}

_VALID_GROUP_BY = frozenset({"user", "project", "scene", "provider", "model", "capability", "day"})
_MAX_CSV_ROWS = 50_000


class ModelPriceUpsertItem(BaseModel):
    provider_id: str = Field(default="", max_length=64)
    model: str = Field(..., min_length=1, max_length=200)
    input_price_per_mtok: float | None = Field(default=None, ge=0, le=1_000_000)
    output_price_per_mtok: float | None = Field(default=None, ge=0, le=1_000_000)
    image_price: float | None = Field(default=None, ge=0, le=1_000_000)

    @field_validator("input_price_per_mtok", "output_price_per_mtok", "image_price")
    @classmethod
    def _validate_finite_price(cls, value: float | None) -> float | None:
        if value is not None and not math.isfinite(value):
            raise ValueError("单价必须为有效有限数值")
        return value


class ModelPricingBatchUpdateRequest(BaseModel):
    items: list[ModelPriceUpsertItem] = Field(..., max_length=500)


async def _flush_usage_safe() -> None:
    try:
        await get_usage_log_writer().flush_now()
    except Exception:
        pass


def _resolve_date_range(
    from_str: str,
    to_str: str,
    *,
    default_days: int = 30,
) -> tuple[date, date, datetime, datetime]:
    today = date.today()
    raw_from = (from_str or "").strip()
    raw_to = (to_str or "").strip()

    if raw_to:
        try:
            end_date = date.fromisoformat(raw_to)
        except ValueError:
            raise HTTPException(status_code=400, detail=f"无效的结束日期格式: {to_str}（需 YYYY-MM-DD）")
    else:
        end_date = today

    if raw_from:
        try:
            start_date = date.fromisoformat(raw_from)
        except ValueError:
            raise HTTPException(status_code=400, detail=f"无效的起始日期格式: {from_str}（需 YYYY-MM-DD）")
    else:
        start_date = end_date - timedelta(days=max(1, default_days) - 1)

    if start_date > end_date:
        raise HTTPException(status_code=400, detail="起始日期不能晚于结束日期")

    start_dt = datetime.combine(start_date, datetime.min.time())
    end_dt_exclusive = datetime.combine(end_date + timedelta(days=1), datetime.min.time())
    return start_date, end_date, start_dt, end_dt_exclusive


def _build_usage_conditions(
    *,
    start_dt: datetime,
    end_dt: datetime,
    capability: str = "",
    user_id: str = "",
    project_id: str = "",
    scene: str = "",
    provider_id: str = "",
    model: str = "",
) -> list[Any]:
    conditions: list[Any] = [
        UsageLog.created_at >= start_dt,
        UsageLog.created_at < end_dt,
    ]
    if (capability or "").strip():
        conditions.append(UsageLog.capability == capability.strip().lower())
    if (user_id or "").strip():
        conditions.append(UsageLog.user_id == user_id.strip())
    if (project_id or "").strip():
        conditions.append(UsageLog.project_id == project_id.strip())
    if (scene or "").strip():
        conditions.append(UsageLog.scene == scene.strip())
    if (provider_id or "").strip():
        conditions.append(UsageLog.provider_id == provider_id.strip())
    if (model or "").strip():
        conditions.append(UsageLog.model == model.strip())
    return conditions


def _csv_safe_cell(value: Any) -> str:
    s = "" if value is None else str(value)
    if s and s[0] in ("=", "+", "-", "@", "\t", "\r"):
        return f"'{s}"
    return s


def _format_csv_cost(val: float | None) -> str:
    if val is None:
        return ""
    return f"{val:.4f}"


async def _compute_usage_summary_items(
    db: AsyncSession,
    *,
    group_by: str,
    conditions: list[Any],
    limit: int,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    where_clause = and_(*conditions) if conditions else True

    agg_cols = (
        func.count(UsageLog.id).label("calls"),
        func.coalesce(func.sum(UsageLog.prompt_tokens), 0).label("prompt_tokens"),
        func.coalesce(func.sum(UsageLog.completion_tokens), 0).label("completion_tokens"),
        func.coalesce(func.sum(UsageLog.total_tokens), 0).label("total_tokens"),
        func.coalesce(func.sum(UsageLog.images_count), 0).label("images"),
        func.coalesce(func.sum(UsageLog.input_texts), 0).label("input_texts"),
        func.coalesce(func.sum(UsageLog.latency_ms), 0).label("total_latency_ms"),
        func.coalesce(
            func.sum(case((UsageLog.estimated == True, 1), else_=0)),
            0,
        ).label("estimated_calls"),
        sum_cost_expr().label("cost"),
        sum_priced_tokens_expr().label("priced_tokens"),
        sum_unpriced_tokens_expr().label("unpriced_tokens"),
    )

    total_row = (
        await db.execute(
            select(
                *agg_cols,
                func.count(
                    func.distinct(
                        case(
                            (
                                (UsageLog.project_id.isnot(None)) & (UsageLog.project_id != ""),
                                UsageLog.project_id,
                            ),
                            else_=None,
                        )
                    )
                ).label("projects_with_usage"),
            )
            .select_from(UsageLog)
            .outerjoin(ModelPrice, price_join_cond())
            .where(where_clause)
        )
    ).one()

    t_calls = int(total_row.calls or 0)
    t_tokens = int(total_row.total_tokens or 0)
    t_cost = round_cost(total_row.cost)
    projects_with_usage = int(total_row.projects_with_usage or 0)
    avg_tokens_per_project = (
        int(round(t_tokens / projects_with_usage)) if projects_with_usage > 0 else 0
    )
    avg_cost_per_project = (
        round_cost(float(total_row.cost) / projects_with_usage)
        if (total_row.cost is not None and projects_with_usage > 0)
        else None
    )

    totals = {
        "calls": t_calls,
        "prompt_tokens": int(total_row.prompt_tokens or 0),
        "completion_tokens": int(total_row.completion_tokens or 0),
        "total_tokens": t_tokens,
        "images": int(total_row.images or 0),
        "input_texts": int(total_row.input_texts or 0),
        "avg_latency_ms": int(round(int(total_row.total_latency_ms or 0) / t_calls)) if t_calls > 0 else 0,
        "estimated_ratio": round(int(total_row.estimated_calls or 0) / t_calls, 4) if t_calls > 0 else 0.0,
        "cost": t_cost,
        "cost_total": t_cost,
        "priced_tokens": int(total_row.priced_tokens or 0),
        "unpriced_tokens": int(total_row.unpriced_tokens or 0),
        "projects_with_usage": projects_with_usage,
        "avg_tokens_per_project": avg_tokens_per_project,
        "avg_cost_per_project": avg_cost_per_project,
    }

    items: list[dict[str, Any]] = []

    def _pack_metrics(row: Any) -> dict[str, Any]:
        calls = int(row.calls or 0)
        return {
            "calls": calls,
            "prompt_tokens": int(row.prompt_tokens or 0),
            "completion_tokens": int(row.completion_tokens or 0),
            "total_tokens": int(row.total_tokens or 0),
            "images": int(row.images or 0),
            "input_texts": int(row.input_texts or 0),
            "avg_latency_ms": int(round(int(row.total_latency_ms or 0) / calls)) if calls > 0 else 0,
            "estimated_ratio": round(int(row.estimated_calls or 0) / calls, 4) if calls > 0 else 0.0,
            "cost": round_cost(row.cost),
            "priced_tokens": int(row.priced_tokens or 0),
            "unpriced_tokens": int(row.unpriced_tokens or 0),
        }

    if group_by == "user":
        rows = (
            await db.execute(
                select(
                    UsageLog.user_id.label("gkey"),
                    func.max(UsageLog.user_name).label("snap_name"),
                    *agg_cols,
                )
                .select_from(UsageLog)
                .outerjoin(ModelPrice, price_join_cond())
                .where(where_clause)
                .group_by(UsageLog.user_id)
            )
        ).all()
        uids = [str(r.gkey) for r in rows if r.gkey]
        user_names: dict[str, str] = {}
        if uids:
            urows = (await db.execute(select(User.id, User.name).where(User.id.in_(uids)))).all()
            user_names = {str(uid): (uname or "") for uid, uname in urows}
        for r in rows:
            key = str(r.gkey or "")
            label = user_names.get(key) or str(r.snap_name or "").strip() or (key if key else "系统/未归因")
            items.append({"key": key or "__system__", "label": label, **_pack_metrics(r)})
    elif group_by == "project":
        rows = (
            await db.execute(
                select(
                    UsageLog.project_id.label("gkey"),
                    func.max(UsageLog.project_name).label("snap_name"),
                    *agg_cols,
                )
                .select_from(UsageLog)
                .outerjoin(ModelPrice, price_join_cond())
                .where(where_clause)
                .group_by(UsageLog.project_id)
            )
        ).all()
        pids = [str(r.gkey) for r in rows if r.gkey]
        proj_names: dict[str, str] = {}
        if pids:
            prows = (await db.execute(select(Project.id, Project.name).where(Project.id.in_(pids)))).all()
            proj_names = {str(pid): (pname or "") for pid, pname in prows}
        for r in rows:
            key = str(r.gkey or "")
            label = proj_names.get(key) or str(r.snap_name or "").strip() or ("非项目调用" if not key else key)
            items.append({"key": key or "__projectless__", "label": label, **_pack_metrics(r)})
    elif group_by == "scene":
        rows = (
            await db.execute(
                select(UsageLog.scene.label("gkey"), *agg_cols)
                .select_from(UsageLog)
                .outerjoin(ModelPrice, price_join_cond())
                .where(where_clause)
                .group_by(UsageLog.scene)
            )
        ).all()
        for r in rows:
            key = str(r.gkey or "other")
            items.append({"key": key, "label": SCENE_LABELS.get(key, key), **_pack_metrics(r)})
    elif group_by == "provider":
        rows = (
            await db.execute(
                select(
                    UsageLog.provider_id.label("gkey"),
                    func.max(UsageLog.provider_name).label("pname"),
                    *agg_cols,
                )
                .select_from(UsageLog)
                .outerjoin(ModelPrice, price_join_cond())
                .where(where_clause)
                .group_by(UsageLog.provider_id)
            )
        ).all()
        for r in rows:
            key = str(r.gkey or "custom")
            label = str(r.pname or "").strip() or key
            items.append({"key": key, "label": label, **_pack_metrics(r)})
    elif group_by == "model":
        rows = (
            await db.execute(
                select(
                    UsageLog.capability.label("cap"),
                    UsageLog.provider_id.label("pid"),
                    func.max(UsageLog.provider_name).label("pname"),
                    UsageLog.model.label("model"),
                    *agg_cols,
                )
                .select_from(UsageLog)
                .outerjoin(ModelPrice, price_join_cond())
                .where(where_clause)
                .group_by(UsageLog.capability, UsageLog.provider_id, UsageLog.model)
            )
        ).all()
        for r in rows:
            m = str(r.model or "unknown")
            pid = str(r.pid or "")
            pname = str(r.pname or pid or "").strip()
            cap = str(r.cap or "llm")
            items.append(
                {
                    "key": f"{cap}::{pid}::{m}",
                    "label": f"{m} ({pname})" if pname else m,
                    "model": m,
                    "provider_id": pid,
                    "provider_name": pname,
                    "capability": cap,
                    **_pack_metrics(r),
                }
            )
    elif group_by == "capability":
        rows = (
            await db.execute(
                select(UsageLog.capability.label("gkey"), *agg_cols)
                .select_from(UsageLog)
                .outerjoin(ModelPrice, price_join_cond())
                .where(where_clause)
                .group_by(UsageLog.capability)
            )
        ).all()
        for r in rows:
            key = str(r.gkey or "llm")
            items.append({"key": key, "label": CAPABILITY_LABELS.get(key, key), **_pack_metrics(r)})
    elif group_by == "day":
        day_expr = func.date(UsageLog.created_at)
        rows = (
            await db.execute(
                select(day_expr.label("gkey"), *agg_cols)
                .select_from(UsageLog)
                .outerjoin(ModelPrice, price_join_cond())
                .where(where_clause)
                .group_by(day_expr)
            )
        ).all()
        for r in rows:
            day_str = str(r.gkey or "")[:10]
            items.append({"key": day_str, "label": day_str, **_pack_metrics(r)})

    if group_by == "day":
        items.sort(key=lambda x: x["key"])
    else:
        items.sort(
            key=lambda x: (x["total_tokens"], x["images"], x["calls"], x["key"]),
            reverse=True,
        )
        items = items[:limit]

    return items, totals


def _build_legacy_overview() -> dict[str, Any]:
    try:
        report = get_usage_report(recent_limit=0)
        ov = dict(report.get("overview") or {})
        return {
            **ov,
            "total_tokens": int(ov.get("language_and_embedding_tokens") or 0),
            "total_calls": int(ov.get("total_calls") or 0),
            "total_images": int(ov.get("images_generated") or 0),
            "total_embedding_texts": int(ov.get("embedding_input_texts") or 0),
            "started_at": report.get("since_at") or None,
            "updated_at": report.get("updated_at") or None,
        }
    except Exception:
        return {}


async def _build_pricing_items(db: AsyncSession) -> list[dict[str, Any]]:
    """合并 usage_logs 中出现过的 (provider_id, model) 与 model_prices 已配项。"""
    usage_rows = (
        await db.execute(
            select(
                UsageLog.provider_id.label("provider_id"),
                UsageLog.model.label("model"),
                UsageLog.capability.label("capability"),
                func.max(UsageLog.provider_name).label("provider_name"),
                func.count(UsageLog.id).label("calls"),
                func.coalesce(func.sum(UsageLog.total_tokens), 0).label("total_tokens"),
                func.coalesce(func.sum(UsageLog.images_count), 0).label("images"),
                func.max(UsageLog.created_at).label("last_used_at"),
            )
            .where(UsageLog.model.isnot(None), UsageLog.model != "")
            .group_by(UsageLog.provider_id, UsageLog.model, UsageLog.capability)
        )
    ).all()

    usage_map: dict[tuple[str, str], dict[str, Any]] = {}
    for row in usage_rows:
        pid = str(row.provider_id or "").strip()
        mdl = str(row.model or "").strip()
        if not mdl:
            continue
        cap = str(row.capability or "llm").strip().lower() or "llm"
        calls = int(row.calls or 0)
        tokens = int(row.total_tokens or 0)
        imgs = int(row.images or 0)
        pname = str(row.provider_name or "").strip()
        last_dt = row.last_used_at

        key = (pid, mdl)
        existing = usage_map.get(key)
        if existing is None:
            usage_map[key] = {
                "provider_id": pid,
                "provider_name": pname or pid,
                "model": mdl,
                "capability": cap,
                "_top_cap_calls": calls,
                "calls": calls,
                "total_tokens": tokens,
                "images": imgs,
                "last_used_at": last_dt,
            }
        else:
            existing["calls"] += calls
            existing["total_tokens"] += tokens
            existing["images"] += imgs
            if pname and not existing["provider_name"]:
                existing["provider_name"] = pname
            if calls > existing["_top_cap_calls"]:
                existing["capability"] = cap
                existing["_top_cap_calls"] = calls
            if last_dt is not None and (
                existing["last_used_at"] is None or last_dt > existing["last_used_at"]
            ):
                existing["last_used_at"] = last_dt

    price_rows = (await db.execute(select(ModelPrice))).scalars().all()
    price_map: dict[tuple[str, str], ModelPrice] = {
        (str(mp.provider_id or "").strip(), str(mp.model or "").strip()): mp
        for mp in price_rows
        if (mp.model or "").strip()
    }

    all_keys = set(usage_map.keys()) | set(price_map.keys())
    items: list[dict[str, Any]] = []
    for key in all_keys:
        pid, mdl = key
        u_info = usage_map.get(key)
        mp = price_map.get(key)
        if u_info is not None:
            provider_name = u_info["provider_name"] or pid
            capability = u_info["capability"]
            calls = int(u_info["calls"])
            total_tokens = int(u_info["total_tokens"])
            images = int(u_info["images"])
            last_dt = u_info["last_used_at"]
        else:
            provider_name = pid
            if (
                mp is not None
                and mp.image_price is not None
                and mp.input_price_per_mtok is None
                and mp.output_price_per_mtok is None
            ):
                capability = "image"
            else:
                capability = "llm"
            calls = 0
            total_tokens = 0
            images = 0
            last_dt = None

        items.append(
            {
                "provider_id": pid,
                "provider_name": provider_name,
                "model": mdl,
                "capability": capability,
                "input_price_per_mtok": (
                    float(mp.input_price_per_mtok)
                    if (mp is not None and mp.input_price_per_mtok is not None)
                    else None
                ),
                "output_price_per_mtok": (
                    float(mp.output_price_per_mtok)
                    if (mp is not None and mp.output_price_per_mtok is not None)
                    else None
                ),
                "image_price": (
                    float(mp.image_price)
                    if (mp is not None and mp.image_price is not None)
                    else None
                ),
                "calls": calls,
                "total_tokens": total_tokens,
                "images": images,
                "last_used_at": last_dt.isoformat() if last_dt else None,
            }
        )

    items.sort(key=lambda x: (-x["calls"], x["provider_id"], x["model"]))
    return items


@router.get("/usage/summary")
async def get_admin_usage_summary(
    from_date: str = Query("", alias="from"),
    to_date: str = Query("", alias="to"),
    group_by: str = Query("user", description="user|project|scene|provider|model|capability|day"),
    capability: str = Query(""),
    user_id: str = Query(""),
    project_id: str = Query(""),
    scene: str = Query(""),
    provider_id: str = Query(""),
    limit: int = Query(50, ge=1, le=500),
    db: AsyncSession = Depends(get_db),
    _current_user: User = Depends(require_permission("admin.usage.read")),
):
    """多维用量与参考费用汇总账单（附带升级前历史全局累计 legacy_global_overview）。"""
    await _flush_usage_safe()

    gb = (group_by or "user").strip().lower()
    if gb not in _VALID_GROUP_BY:
        raise HTTPException(
            status_code=400,
            detail=f"不支持的聚合维度: {group_by}（可选: {', '.join(sorted(_VALID_GROUP_BY))}）",
        )

    start_date, end_date, start_dt, end_dt = _resolve_date_range(from_date, to_date, default_days=30)
    conditions = _build_usage_conditions(
        start_dt=start_dt,
        end_dt=end_dt,
        capability=capability,
        user_id=user_id,
        project_id=project_id,
        scene=scene,
        provider_id=provider_id,
    )
    items, totals = await _compute_usage_summary_items(
        db,
        group_by=gb,
        conditions=conditions,
        limit=limit,
    )
    return {
        "group_by": gb,
        "items": items,
        "totals": totals,
        "range": {"from": start_date.isoformat(), "to": end_date.isoformat()},
        "legacy_global_overview": _build_legacy_overview(),
    }


@router.get("/usage/logs")
async def list_admin_usage_logs(
    from_date: str = Query("", alias="from"),
    to_date: str = Query("", alias="to"),
    user_id: str = Query(""),
    project_id: str = Query(""),
    scene: str = Query(""),
    capability: str = Query(""),
    provider_id: str = Query(""),
    model: str = Query(""),
    page: int = Query(1, ge=1, le=100_000),
    page_size: int = Query(20, ge=1, le=100),
    db: AsyncSession = Depends(get_db),
    _current_user: User = Depends(require_permission("admin.usage.read")),
):
    """分页检索全链路模型调用明细流水（含实时参考费用折算）。"""
    await _flush_usage_safe()

    _, _, start_dt, end_dt = _resolve_date_range(from_date, to_date, default_days=30)
    conditions = _build_usage_conditions(
        start_dt=start_dt,
        end_dt=end_dt,
        capability=capability,
        user_id=user_id,
        project_id=project_id,
        scene=scene,
        provider_id=provider_id,
        model=model,
    )
    where_clause = and_(*conditions)

    total = int(
        (await db.execute(select(func.count(UsageLog.id)).where(where_clause))).scalar() or 0
    )
    rows = (
        await db.execute(
            select(UsageLog, ModelPrice)
            .outerjoin(ModelPrice, price_join_cond())
            .where(where_clause)
            .order_by(UsageLog.created_at.desc(), UsageLog.id.desc())
            .offset((page - 1) * page_size)
            .limit(page_size)
        )
    ).all()

    return {
        "items": [
            {
                "id": str(r.id),
                "created_at": r.created_at.isoformat() if r.created_at else None,
                "user_id": str(r.user_id) if r.user_id else None,
                "user_name": r.user_name or "",
                "project_id": str(r.project_id) if r.project_id else None,
                "project_name": r.project_name or "",
                "scene": r.scene or "other",
                "scene_label": SCENE_LABELS.get(r.scene or "other", r.scene or "other"),
                "action": r.action or "",
                "source": r.source or "api",
                "task_id": r.task_id or "",
                "capability": r.capability or "llm",
                "provider_id": r.provider_id or "",
                "provider_name": r.provider_name or "",
                "model": r.model or "",
                "protocol": r.protocol or "",
                "prompt_tokens": int(r.prompt_tokens or 0),
                "completion_tokens": int(r.completion_tokens or 0),
                "total_tokens": int(r.total_tokens or 0),
                "input_texts": int(r.input_texts or 0),
                "images_count": int(r.images_count or 0),
                "image_size": r.image_size or "",
                "latency_ms": int(r.latency_ms or 0),
                "is_stream": bool(r.is_stream),
                "estimated": bool(r.estimated),
                "cost": compute_row_cost(r, mp),
            }
            for r, mp in rows
        ],
        "total": total,
        "page": page,
        "page_size": page_size,
    }


@router.get("/usage/export.csv")
async def export_admin_usage_csv(
    from_date: str = Query("", alias="from"),
    to_date: str = Query("", alias="to"),
    group_by: str = Query("", description="传入聚合维度时导出汇总账单，留空导出调用明细流水"),
    capability: str = Query(""),
    user_id: str = Query(""),
    project_id: str = Query(""),
    scene: str = Query(""),
    provider_id: str = Query(""),
    model: str = Query(""),
    db: AsyncSession = Depends(get_db),
    _current_user: User = Depends(require_permission("admin.usage.read")),
):
    """导出带 UTF-8 BOM 的 Excel 友好 CSV 用量账单或明细流水（含参考费用列）。"""
    await _flush_usage_safe()

    start_date, end_date, start_dt, end_dt = _resolve_date_range(from_date, to_date, default_days=30)
    conditions = _build_usage_conditions(
        start_dt=start_dt,
        end_dt=end_dt,
        capability=capability,
        user_id=user_id,
        project_id=project_id,
        scene=scene,
        provider_id=provider_id,
        model=model,
    )

    buf = io.StringIO()
    buf.write("\ufeff")
    writer = csv.writer(buf)

    gb = (group_by or "").strip().lower()
    if gb:
        if gb not in _VALID_GROUP_BY:
            raise HTTPException(status_code=400, detail=f"不支持的聚合维度: {group_by}")
        items, _ = await _compute_usage_summary_items(
            db,
            group_by=gb,
            conditions=conditions,
            limit=5000,
        )
        writer.writerow(
            [
                "维度键",
                "名称",
                "调用次数",
                "输入Token",
                "输出Token",
                "总Token",
                "向量文本段数",
                "生图张数",
                "参考费用(元)",
                "未定价Token",
                "平均耗时(ms)",
                "估算占比",
            ]
        )
        for item in items:
            writer.writerow(
                [
                    _csv_safe_cell(item["key"]),
                    _csv_safe_cell(item["label"]),
                    item["calls"],
                    item["prompt_tokens"],
                    item["completion_tokens"],
                    item["total_tokens"],
                    item["input_texts"],
                    item["images"],
                    _format_csv_cost(item["cost"]),
                    item["unpriced_tokens"],
                    item["avg_latency_ms"],
                    item["estimated_ratio"],
                ]
            )
        filename = f"usage_summary_{gb}_{start_date.strftime('%Y%m%d')}_{end_date.strftime('%Y%m%d')}.csv"
    else:
        rows = (
            await db.execute(
                select(UsageLog, ModelPrice)
                .outerjoin(ModelPrice, price_join_cond())
                .where(and_(*conditions))
                .order_by(UsageLog.created_at.desc(), UsageLog.id.desc())
                .limit(_MAX_CSV_ROWS)
            )
        ).all()
        writer.writerow(
            [
                "时间",
                "成员",
                "项目",
                "业务模块",
                "细分动作",
                "来源",
                "能力类型",
                "供应商",
                "模型",
                "协议",
                "输入Token",
                "输出Token",
                "总Token",
                "文本段数",
                "生图张数",
                "参考费用(元)",
                "图片尺寸",
                "耗时(ms)",
                "是否流式",
                "是否估算",
            ]
        )
        for r, mp in rows:
            writer.writerow(
                [
                    r.created_at.strftime("%Y-%m-%d %H:%M:%S") if r.created_at else "",
                    _csv_safe_cell(r.user_name or r.user_id or ""),
                    _csv_safe_cell(r.project_name or r.project_id or ""),
                    _csv_safe_cell(SCENE_LABELS.get(r.scene or "other", r.scene or "other")),
                    _csv_safe_cell(r.action or ""),
                    _csv_safe_cell(r.source or ""),
                    _csv_safe_cell(CAPABILITY_LABELS.get(r.capability or "", r.capability or "")),
                    _csv_safe_cell(r.provider_name or r.provider_id or ""),
                    _csv_safe_cell(r.model or ""),
                    _csv_safe_cell(r.protocol or ""),
                    int(r.prompt_tokens or 0),
                    int(r.completion_tokens or 0),
                    int(r.total_tokens or 0),
                    int(r.input_texts or 0),
                    int(r.images_count or 0),
                    _format_csv_cost(compute_row_cost(r, mp)),
                    _csv_safe_cell(r.image_size or ""),
                    int(r.latency_ms or 0),
                    "是" if r.is_stream else "否",
                    "是" if r.estimated else "否",
                ]
            )
        filename = f"usage_logs_{start_date.strftime('%Y%m%d')}_{end_date.strftime('%Y%m%d')}.csv"

    return Response(
        content=buf.getvalue().encode("utf-8"),
        media_type="text/csv; charset=utf-8",
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
        },
    )


@router.get("/usage/pricing")
async def get_admin_usage_pricing(
    db: AsyncSession = Depends(get_db),
    _current_user: User = Depends(require_permission("admin.usage.read")),
):
    """查询模型参考单价列表（合并历史调用中出现过的模型与已配置单价的模型）。"""
    await _flush_usage_safe()
    items = await _build_pricing_items(db)
    return {
        "currency": "CNY",
        "items": items,
    }


@router.put("/usage/pricing")
async def update_admin_usage_pricing(
    body: ModelPricingBatchUpdateRequest,
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_permission("settings.llm")),
):
    """批量配置或清空模型参考单价（仅 settings.llm 权限可编辑；null 表示清空）。"""
    deduped: dict[tuple[str, str], ModelPriceUpsertItem] = {}
    for item in body.items:
        pid = (item.provider_id or "").strip()
        mdl = (item.model or "").strip()
        if not mdl:
            raise HTTPException(status_code=422, detail="模型名称不能为空")
        deduped[(pid, mdl)] = item

    now = datetime.now()
    existing_rows = (await db.execute(select(ModelPrice))).scalars().all()
    existing_map: dict[tuple[str, str], ModelPrice] = {
        (str(mp.provider_id or "").strip(), str(mp.model or "").strip()): mp
        for mp in existing_rows
    }

    changed_models: list[str] = []
    for (pid, mdl), item in deduped.items():
        all_cleared = (
            item.input_price_per_mtok is None
            and item.output_price_per_mtok is None
            and item.image_price is None
        )
        row = existing_map.get((pid, mdl))
        if all_cleared:
            if row is not None:
                await db.delete(row)
        else:
            if row is None:
                row = ModelPrice(
                    provider_id=pid,
                    model=mdl,
                    input_price_per_mtok=item.input_price_per_mtok,
                    output_price_per_mtok=item.output_price_per_mtok,
                    image_price=item.image_price,
                    currency="CNY",
                    updated_by=str(current_user.id),
                    updated_at=now,
                )
                db.add(row)
            else:
                row.input_price_per_mtok = item.input_price_per_mtok
                row.output_price_per_mtok = item.output_price_per_mtok
                row.image_price = item.image_price
                row.currency = "CNY"
                row.updated_by = str(current_user.id)
                row.updated_at = now
        changed_models.append(f"{pid}/{mdl}" if pid else mdl)

    await record_audit(
        db,
        actor=current_user,
        request=request,
        category="llm_config",
        action="usage.pricing.update",
        target_type="model_price",
        target_id="batch",
        target_name=f"更新 {len(deduped)} 项模型参考单价",
        result="success",
        detail={
            "count": len(deduped),
            "models": changed_models[:20],
        },
    )
    await db.flush()

    items = await _build_pricing_items(db)
    return {
        "success": True,
        "currency": "CNY",
        "updated": len(deduped),
        "items": items,
    }
