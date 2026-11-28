from __future__ import annotations

import asyncio
import logging
import re
import uuid
from datetime import date, datetime
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlparse

import httpx
from fastapi import APIRouter, Body, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from sqlalchemy import Text, and_, cast, delete as sa_delete, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from core.settings import get_settings
from core.skill_engine.base import SkillContext
from services.database import get_db
from services.llm_factory import get_llm_gateway
from services.middleware.rbac_middleware import get_current_user, require_permission
from services.models import (
    CrawlResult,
    Document,
    DocumentType,
    MonitoringTask,
    Project,
    ProjectStatus,
    User,
)
from services.news.catalog import (
    NOTICE_TYPE_OPTIONS,
    PROVINCE_OPTIONS,
    get_net,
    get_source,
    list_nets,
    list_sources,
)
from services.news.extractor import SPAN_CHOICES, build_structured_notice
from services.news.guard import GLOBAL_BREAKER, is_browser_available
from services.news.identity import content_id

logger = logging.getLogger(__name__)

router = APIRouter(dependencies=[Depends(get_current_user)])

DEFAULT_DIRECT_TASK_NAME = "六张网源头直采"
MAX_ATTACHMENT_BYTES = 30 * 1024 * 1024
ALLOWED_ATTACHMENT_EXTS = {".pdf", ".docx", ".doc", ".txt", ".md", ".wps"}
_CONTENT_TYPE_EXT_MAP = {
    "application/pdf": ".pdf",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
    "application/msword": ".doc",
    "text/plain": ".txt",
    "text/markdown": ".md",
}


class MonitorTaskCreate(BaseModel):
    name: str
    keywords: str = ""
    exclude_keywords: str = ""
    must_contain_keywords: str = ""
    sites: list[str] = Field(default_factory=list)
    biz_nets: list[str] = Field(default_factory=list)
    lookback_hours: int = 72
    max_pages: int = 2
    interval_minutes: int = 60


class MonitorTaskUpdate(BaseModel):
    enabled: bool | None = None
    name: str | None = None
    keywords: str | None = None
    exclude_keywords: str | None = None
    must_contain_keywords: str | None = None
    sites: list[str] | None = None
    biz_nets: list[str] | None = None
    lookback_hours: int | None = None
    max_pages: int | None = None
    interval_minutes: int | None = None


class SemanticFilterRequest(BaseModel):
    company_profile: str | None = None
    threshold: float | None = None


class BreakerResetRequest(BaseModel):
    source_id: str | None = None


class DirectCrawlRequest(BaseModel):
    source_ids: list[str] = Field(default_factory=list)
    biz_nets: list[str] = Field(default_factory=list)
    channels: list[str] = Field(default_factory=list)
    keywords: str = ""
    exclude_keywords: str = ""
    must_contain_keywords: str = ""
    lookback_hours: int = 72
    max_pages: int = 2
    pace: str = "fast"
    task_id: str | None = None
    strict_filter: bool = False


class ManualNoticeCreate(BaseModel):
    title: str = ""
    url: str = ""
    source_id: str = "custom"
    source: str = ""
    pub_date: str = ""
    project_code: str = ""
    content: str = ""


class NoticeUpdate(BaseModel):
    notice_type: str | None = None
    area: str | None = None
    purchaser: str | None = None
    agency: str | None = None
    project_code: str | None = None
    budget: str | None = None
    tender_end_time: str | None = None
    purchase_method: str | None = None
    category: str | None = None


class NoticeToProjectRequest(BaseModel):
    project_name: str | None = None
    download_attachments: bool = True


def _clean_filename(filename: str | None, fallback_prefix: str = "file") -> str:
    name = Path(filename or "").name
    name = re.sub(r'[\\/:*?"<>|\s]+', "_", name).strip("._")
    return name or f"{fallback_prefix}_{uuid.uuid4().hex[:8]}"


def _infer_category(title: str) -> str:
    hot_keywords = ("紧急", "限时", "截止", "今日", "最新", "公告", "变更", "更正")
    biz_keywords = ("招标", "采购", "中标", "成交", "询价", "竞争性", "磋商", "邀请")
    for kw in hot_keywords:
        if kw in title:
            return "hot"
    for kw in biz_keywords:
        if kw in title:
            return "business"
    return "general"


def _escape_like(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _optional_str(value: Any, max_len: int) -> str | None:
    if value is None:
        return None
    text = str(value).strip()
    if not text:
        return None
    return text[:max_len]


def _build_crawl_result_model(task_id: str, item: dict[str, Any]) -> CrawlResult:
    title = str(item.get("title") or "").strip()[:500]
    url = str(item.get("url") or "").strip()[:1000]
    fp = (str(item.get("content_id") or "").strip() or content_id(title))[:64]

    keyword_score = float(item.get("keyword_score") or 0.0)
    relevance_score = float(item.get("relevance_score") or 0.0)
    if item.get("hot_score") is not None:
        hot_score = float(item["hot_score"])
    else:
        hot_score = keyword_score * 0.4 + relevance_score * 0.6
    is_hot = bool(item["is_hot"]) if item.get("is_hot") is not None else (hot_score >= 0.5)

    raw_category = str(item.get("category") or "").strip()
    category = raw_category[:50] if raw_category else _infer_category(title)

    contacts = item.get("contacts")
    contacts_list = list(contacts) if isinstance(contacts, list) else []
    file_urls = item.get("file_urls")
    file_urls_list = [str(u) for u in file_urls if u] if isinstance(file_urls, list) else []

    raw_meta = item.get("extra_meta")
    extra_meta = dict(raw_meta) if isinstance(raw_meta, dict) else {}
    if item.get("budget_wan") is not None and "budget_wan" not in extra_meta:
        extra_meta["budget_wan"] = item["budget_wan"]

    return CrawlResult(
        task_id=task_id,
        content_id=fp,
        title=title,
        url=url,
        source=str(item.get("source") or "")[:500],
        source_id=(str(item.get("source_id") or "custom").strip() or "custom")[:64],
        biz_net=str(item.get("biz_net") or "")[:64],
        industry=str(item.get("industry") or "")[:64],
        notice_type=(str(item.get("notice_type") or "招标公告").strip() or "招标公告")[:64],
        area=(str(item.get("area") or "全国").strip() or "全国")[:64],
        pub_date=str(item.get("pub_date") or "")[:50],
        project_code=_optional_str(item.get("project_code"), 120),
        budget=_optional_str(item.get("budget"), 200),
        budget_label=_optional_str(item.get("budget_label"), 64),
        tender_end_time=_optional_str(item.get("tender_end_time"), 100),
        purchaser=_optional_str(item.get("purchaser"), 300),
        agency=_optional_str(item.get("agency"), 300),
        purchase_method=_optional_str(item.get("purchase_method"), 100),
        winning_bidder=_optional_str(item.get("winning_bidder"), 300),
        winning_amount=_optional_str(item.get("winning_amount"), 200),
        contacts=contacts_list,
        file_urls=file_urls_list,
        extra_meta=extra_meta,
        content=item.get("content") or "",
        keyword_score=keyword_score,
        relevance_score=relevance_score,
        category=category,
        is_hot=is_hot,
        hot_score=hot_score,
    )


def _serialize_notice(row: CrawlResult, include_full_content: bool = False) -> dict[str, Any]:
    contacts = row.contacts if isinstance(row.contacts, list) else []
    file_urls = row.file_urls if isinstance(row.file_urls, list) else []
    extra_meta = row.extra_meta if isinstance(row.extra_meta, dict) else {}
    has_annex = bool(file_urls or extra_meta.get("annex_names"))
    full_content = row.content or ""

    data: dict[str, Any] = {
        "id": str(row.id),
        "task_id": str(row.task_id),
        "content_id": row.content_id or "",
        "title": row.title or "",
        "url": row.url or "",
        "source": row.source or "",
        "source_id": row.source_id or "custom",
        "biz_net": row.biz_net or "",
        "industry": row.industry or "",
        "notice_type": row.notice_type or "招标公告",
        "area": row.area or "全国",
        "pub_date": row.pub_date,
        "project_code": row.project_code,
        "budget": row.budget,
        "budget_label": row.budget_label,
        "tender_end_time": row.tender_end_time,
        "purchaser": row.purchaser,
        "agency": row.agency,
        "purchase_method": row.purchase_method,
        "winning_bidder": row.winning_bidder,
        "winning_amount": row.winning_amount,
        "contacts": contacts,
        "file_urls": file_urls,
        "has_annex": has_annex,
        "brief_text": full_content[:240],
        "keyword_score": float(row.keyword_score or 0.0),
        "relevance_score": float(row.relevance_score or 0.0),
        "category": row.category or "general",
        "is_hot": bool(row.is_hot),
        "hot_score": round(float(row.hot_score or 0.0), 2),
        "extra_meta": extra_meta,
        "created_at": row.created_at.isoformat() if row.created_at else None,
    }
    if include_full_content:
        data["content"] = full_content
    return data


async def _get_or_create_default_task(db: AsyncSession, user: User) -> MonitoringTask:
    result = await db.execute(
        select(MonitoringTask)
        .where(
            MonitoringTask.user_id == user.id,
            MonitoringTask.name == DEFAULT_DIRECT_TASK_NAME,
        )
        .order_by(MonitoringTask.created_at.asc())
        .limit(1)
    )
    task = result.scalars().first()
    if task:
        return task

    task = MonitoringTask(
        user_id=user.id,
        name=DEFAULT_DIRECT_TASK_NAME,
        keywords="",
        exclude_keywords="",
        must_contain_keywords="",
        sites=[],
        biz_nets=[],
        lookback_hours=72,
        max_pages=2,
        interval_minutes=60,
        enabled=False,
    )
    db.add(task)
    await db.flush()
    return task


async def _get_user_fingerprints(db: AsyncSession, user_id: str) -> set[str]:
    result = await db.execute(
        select(CrawlResult.content_id)
        .join(MonitoringTask, CrawlResult.task_id == MonitoringTask.id)
        .where(
            MonitoringTask.user_id == user_id,
            CrawlResult.content_id.isnot(None),
            CrawlResult.content_id != "",
        )
    )
    return {row[0] for row in result.all() if row[0]}


async def _load_notice_with_access(
    db: AsyncSession,
    notice_id: str,
    current_user: User,
) -> CrawlResult:
    result = await db.execute(select(CrawlResult).where(CrawlResult.id == notice_id))
    row = result.scalar_one_or_none()
    if not row:
        raise HTTPException(status_code=404, detail="标讯不存在")

    if current_user.role != "admin":
        task_res = await db.execute(
            select(MonitoringTask.user_id).where(MonitoringTask.id == row.task_id)
        )
        owner_id = task_res.scalar_one_or_none()
        if owner_id != current_user.id:
            raise HTTPException(status_code=403, detail="无权访问该标讯")
    return row


async def _save_crawl_results(db: AsyncSession, task_id: str, items: list[dict[str, Any]]) -> int:
    if not items:
        return 0

    owner_row = (
        await db.execute(select(MonitoringTask.user_id).where(MonitoringTask.id == task_id))
    ).first()
    owner_user_id = owner_row[0] if owner_row else None

    if owner_user_id:
        existing_rows = (
            await db.execute(
                select(CrawlResult.url, CrawlResult.content_id)
                .join(MonitoringTask, CrawlResult.task_id == MonitoringTask.id)
                .where(MonitoringTask.user_id == owner_user_id)
            )
        ).all()
    else:
        existing_rows = (
            await db.execute(
                select(CrawlResult.url, CrawlResult.content_id)
                .where(CrawlResult.task_id == task_id)
            )
        ).all()

    existing_urls = {r[0] for r in existing_rows if r[0]}
    existing_cids = {r[1] for r in existing_rows if r[1]}

    saved_count = 0
    for item in items:
        title = str(item.get("title") or "").strip()
        url = str(item.get("url") or "").strip()
        fp = str(item.get("content_id") or "").strip() or content_id(title)

        if url and url in existing_urls:
            continue
        if fp and fp in existing_cids:
            continue

        crawl_item = _build_crawl_result_model(task_id, item)
        db.add(crawl_item)
        if crawl_item.url:
            existing_urls.add(crawl_item.url)
        if crawl_item.content_id:
            existing_cids.add(crawl_item.content_id)
        saved_count += 1

    await db.flush()
    return saved_count


def _render_notice_markdown(row: CrawlResult) -> str:
    lines: list[str] = [
        f"# {row.title}",
        "",
        "## 项目与公告概览",
        "",
        "| 字段 | 内容 |",
        "| --- | --- |",
    ]
    meta_rows = [
        ("来源平台", row.source or "未知"),
        ("所属业务网", row.biz_net or "-"),
        ("所属行业", row.industry or "-"),
        ("公告类型", row.notice_type or "招标公告"),
        ("所属地区", row.area or "全国"),
        ("发布日期", row.pub_date or "-"),
        ("项目编号", row.project_code or "-"),
        ("采购人 / 招标人", row.purchaser or "-"),
        ("代理机构", row.agency or "-"),
        ("采购方式", row.purchase_method or "-"),
        (
            "预算 / 控制价",
            f"{row.budget}（{row.budget_label}）"
            if row.budget and row.budget_label
            else (row.budget or "-"),
        ),
        ("投标/响应截止时间", row.tender_end_time or "-"),
        ("原文链接", row.url or "-"),
    ]
    if row.winning_bidder:
        meta_rows.append(("中标 / 成交人", row.winning_bidder))
    if row.winning_amount:
        meta_rows.append(("中标 / 成交金额", row.winning_amount))

    for key, val in meta_rows:
        safe_val = str(val).replace("\n", " ").replace("|", "\\|")
        lines.append(f"| {key} | {safe_val} |")

    contacts = row.contacts if isinstance(row.contacts, list) else []
    if contacts:
        lines.extend(["", "## 联系人信息", ""])
        for c in contacts:
            if not isinstance(c, dict):
                continue
            role = c.get("role") or "联系人"
            name = c.get("name") or "-"
            phone = c.get("phone") or "-"
            lines.append(f"- **{role}**：{name}（电话：{phone}）")

    file_urls = row.file_urls if isinstance(row.file_urls, list) else []
    if file_urls:
        lines.extend(["", "## 公开附件链接", ""])
        for u in file_urls:
            lines.append(f"- {u}")

    lines.extend(["", "## 公告正文", "", (row.content or "").strip() or "（无正文内容）", ""])
    return "\n".join(lines)


def _extract_attachment_filename(url: str, headers: Any, idx: int) -> tuple[str, str]:
    cd = ""
    if headers is not None:
        cd = headers.get("content-disposition") or headers.get("Content-Disposition") or ""
    filename = ""
    if cd:
        utf8_match = re.search(r"filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)", cd)
        if utf8_match:
            filename = unquote(utf8_match.group(1).strip().strip('"'))
        else:
            plain_match = re.search(r'filename\s*=\s*"?([^";]+)"?', cd)
            if plain_match:
                filename = unquote(plain_match.group(1).strip())

    if not filename:
        url_path = unquote(urlparse(url).path or "")
        filename = Path(url_path).name

    ext = Path(filename).suffix.lower() if filename else ""
    if not ext and headers is not None:
        ctype = (headers.get("content-type") or headers.get("Content-Type") or "").split(";")[0].strip().lower()
        ext = _CONTENT_TYPE_EXT_MAP.get(ctype, "")
        if ext:
            base = filename or f"attachment_{idx}"
            filename = f"{base}{ext}"

    if not filename:
        filename = f"attachment_{idx}{ext}"
    return filename, ext


def _is_html_intercept(data: bytes, content_type: str) -> bool:
    ctype = (content_type or "").split(";")[0].strip().lower()
    if ctype == "text/html":
        return True
    head = data[:512].lstrip().lower()
    return head.startswith((b"<html", b"<!doctype", b"<head", b"<script"))


# ==================== 监控任务管理端点（向后兼容 + 扩展字段） ====================


@router.get("/tasks")
async def list_monitor_tasks(
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    result = await db.execute(
        select(MonitoringTask)
        .where(MonitoringTask.user_id == current_user.id)
        .order_by(MonitoringTask.created_at.desc())
    )
    tasks = result.scalars().all()
    return {
        "tasks": [
            {
                "id": str(t.id),
                "name": t.name,
                "keywords": t.keywords,
                "exclude_keywords": t.exclude_keywords,
                "must_contain_keywords": t.must_contain_keywords,
                "sites": t.sites or [],
                "biz_nets": t.biz_nets or [],
                "lookback_hours": t.lookback_hours if t.lookback_hours is not None else 72,
                "max_pages": t.max_pages if t.max_pages is not None else 2,
                "interval_minutes": t.interval_minutes,
                "enabled": t.enabled,
                "last_run_at": t.last_run_at.isoformat() if t.last_run_at else None,
            }
            for t in tasks
        ]
    }


@router.post("/tasks")
async def create_monitor_task(
    task: MonitorTaskCreate,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    new_task = MonitoringTask(
        user_id=current_user.id,
        name=task.name,
        keywords=task.keywords,
        exclude_keywords=task.exclude_keywords,
        must_contain_keywords=task.must_contain_keywords,
        sites=task.sites,
        biz_nets=task.biz_nets,
        lookback_hours=max(1, int(task.lookback_hours or 72)),
        max_pages=max(1, min(int(task.max_pages or 2), 10)),
        interval_minutes=max(5, int(task.interval_minutes or 60)),
    )
    db.add(new_task)
    await db.flush()
    return {
        "id": str(new_task.id),
        "name": new_task.name,
        "keywords": new_task.keywords,
        "exclude_keywords": new_task.exclude_keywords,
        "must_contain_keywords": new_task.must_contain_keywords,
        "sites": new_task.sites or [],
        "biz_nets": new_task.biz_nets or [],
        "lookback_hours": new_task.lookback_hours,
        "max_pages": new_task.max_pages,
        "interval_minutes": new_task.interval_minutes,
        "enabled": new_task.enabled,
    }


@router.patch("/tasks/{task_id}")
async def update_monitor_task(
    task_id: str,
    update: MonitorTaskUpdate,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """更新监控任务（启停/改名/改关键词/源头与六张网配置）。前端以 JSON body 提交。"""
    result = await db.execute(
        select(MonitoringTask).where(
            MonitoringTask.id == task_id,
            MonitoringTask.user_id == current_user.id,
        )
    )
    task = result.scalar_one_or_none()
    if not task:
        raise HTTPException(status_code=404, detail="监控任务不存在")

    if update.enabled is not None:
        task.enabled = update.enabled
    if update.name is not None:
        task.name = update.name
    if update.keywords is not None:
        task.keywords = update.keywords
    if update.exclude_keywords is not None:
        task.exclude_keywords = update.exclude_keywords
    if update.must_contain_keywords is not None:
        task.must_contain_keywords = update.must_contain_keywords
    if update.sites is not None:
        task.sites = update.sites
    if update.biz_nets is not None:
        task.biz_nets = update.biz_nets
    if update.lookback_hours is not None:
        task.lookback_hours = max(1, int(update.lookback_hours))
    if update.max_pages is not None:
        task.max_pages = max(1, min(int(update.max_pages), 10))
    if update.interval_minutes is not None:
        task.interval_minutes = max(5, int(update.interval_minutes))
    await db.flush()

    return {
        "id": str(task.id),
        "name": task.name,
        "keywords": task.keywords,
        "exclude_keywords": task.exclude_keywords,
        "must_contain_keywords": task.must_contain_keywords,
        "sites": task.sites or [],
        "biz_nets": task.biz_nets or [],
        "lookback_hours": task.lookback_hours,
        "max_pages": task.max_pages,
        "interval_minutes": task.interval_minutes,
        "enabled": task.enabled,
    }


@router.delete("/tasks/{task_id}")
async def delete_monitor_task(
    task_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    result = await db.execute(
        select(MonitoringTask).where(
            MonitoringTask.id == task_id,
            MonitoringTask.user_id == current_user.id,
        )
    )
    task = result.scalar_one_or_none()
    if not task:
        raise HTTPException(status_code=404, detail="监控任务不存在")

    await db.execute(sa_delete(CrawlResult).where(CrawlResult.task_id == task.id))
    await db.delete(task)
    await db.flush()
    return {"success": True}


@router.post("/tasks/{task_id}/run")
async def run_monitor_task(
    task_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    result = await db.execute(
        select(MonitoringTask).where(
            MonitoringTask.id == task_id,
            MonitoringTask.user_id == current_user.id,
        )
    )
    task = result.scalar_one_or_none()
    if not task:
        raise HTTPException(status_code=404, detail="监控任务不存在")

    from services.news.skills.news_crawler_skill import NewsCrawlerSkill

    existing_fps = await _get_user_fingerprints(db, current_user.id)
    gateway = get_llm_gateway()
    skill = NewsCrawlerSkill()
    ctx = SkillContext(
        project_id="",
        db=db,
        llm=gateway,
        parameters={
            "task_id": task_id,
            "keywords": task.keywords,
            "exclude_keywords": task.exclude_keywords or "",
            "must_contain_keywords": task.must_contain_keywords or "",
            "sites": task.sites or [],
            "biz_nets": task.biz_nets or [],
            "lookback_hours": task.lookback_hours or 72,
            "max_pages": task.max_pages or 2,
            "existing_fingerprints": existing_fps,
        },
    )
    skill_result = await skill.safe_execute(ctx)

    response_data = dict(skill_result.data or {}) if skill_result.data is not None else None
    if skill_result.success:
        task.last_run_at = datetime.now()
        items = (response_data or {}).get("results", [])
        saved_count = await _save_crawl_results(db, task_id, items)
        await db.flush()
        if response_data is None:
            response_data = {}
        response_data["saved_count"] = saved_count

    return {
        "success": skill_result.success,
        "data": response_data,
        "error": skill_result.error,
    }


@router.post("/tasks/{task_id}/semantic-filter")
async def semantic_filter_results(
    task_id: str,
    body: SemanticFilterRequest | None = Body(default=None),
    company_profile: str = Query(default=""),
    threshold: float = Query(default=0.6),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    result = await db.execute(
        select(MonitoringTask).where(
            MonitoringTask.id == task_id,
            MonitoringTask.user_id == current_user.id,
        )
    )
    task = result.scalar_one_or_none()
    if not task:
        raise HTTPException(status_code=404, detail="监控任务不存在")

    eff_profile = (
        body.company_profile
        if (body is not None and body.company_profile is not None)
        else company_profile
    )
    eff_threshold = (
        body.threshold
        if (body is not None and body.threshold is not None)
        else threshold
    )

    from services.news.skills.news_crawler_skill import (
        AISemanticFilterSkill,
        NewsCrawlerSkill,
    )

    crawler_skill = NewsCrawlerSkill()
    gateway = get_llm_gateway()
    ctx = SkillContext(
        project_id="",
        db=db,
        llm=gateway,
        parameters={
            "task_id": task_id,
            "keywords": task.keywords,
            "exclude_keywords": task.exclude_keywords or "",
            "must_contain_keywords": task.must_contain_keywords or "",
            "sites": task.sites or [],
            "biz_nets": task.biz_nets or [],
            "lookback_hours": task.lookback_hours or 72,
            "max_pages": task.max_pages or 2,
        },
    )
    crawl_result = await crawler_skill.safe_execute(ctx)

    if not crawl_result.success:
        return {"success": False, "error": crawl_result.error}

    items = (crawl_result.data or {}).get("results", [])

    filter_skill = AISemanticFilterSkill()
    filter_ctx = SkillContext(
        project_id="",
        db=db,
        llm=gateway,
        parameters={
            "items": items,
            "company_profile": eff_profile,
            "threshold": eff_threshold,
        },
    )
    filter_result = await filter_skill.safe_execute(filter_ctx)

    response_data = dict(filter_result.data or {}) if filter_result.data is not None else None
    if filter_result.success and response_data is not None:
        filtered_items = response_data.get("filtered", [])
        saved_count = await _save_crawl_results(db, task_id, filtered_items)
        response_data["saved_count"] = saved_count

    return {
        "success": filter_result.success,
        "data": response_data,
        "error": filter_result.error,
    }


@router.get("/tasks/{task_id}/results")
async def list_task_results(
    task_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    task_result = await db.execute(
        select(MonitoringTask).where(
            MonitoringTask.id == task_id,
            MonitoringTask.user_id == current_user.id,
        )
    )
    if not task_result.scalar_one_or_none():
        raise HTTPException(status_code=404, detail="监控任务不存在")

    result = await db.execute(
        select(CrawlResult)
        .where(CrawlResult.task_id == task_id)
        .order_by(CrawlResult.created_at.desc())
        .limit(100)
    )
    items = result.scalars().all()
    return {
        "task_id": task_id,
        "results": [
            {
                **_serialize_notice(r, include_full_content=False),
                "content": r.content[:200] if r.content else "",
            }
            for r in items
        ],
    }


@router.get("/today-hot")
async def get_today_hot(
    category: str = Query("all", description="all|hot|business"),
    limit: int = Query(50, ge=1, le=200, description="返回条数"),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    today_start = datetime.combine(date.today(), datetime.min.time())
    is_admin = current_user.role == "admin"

    base_conditions: list[Any] = [CrawlResult.created_at >= today_start]
    if not is_admin:
        base_conditions.append(MonitoringTask.user_id == current_user.id)

    filtered_conditions = list(base_conditions)
    if category == "hot":
        filtered_conditions.append(CrawlResult.category == "hot")
    elif category == "business":
        filtered_conditions.append(CrawlResult.category == "business")

    def _apply_scope(stmt):
        if not is_admin:
            return stmt.join(MonitoringTask, CrawlResult.task_id == MonitoringTask.id)
        return stmt

    count_result = await db.execute(
        _apply_scope(select(func.count(CrawlResult.id))).where(and_(*filtered_conditions))
    )
    total = count_result.scalar() or 0

    result = await db.execute(
        _apply_scope(select(CrawlResult))
        .where(and_(*filtered_conditions))
        .order_by(CrawlResult.hot_score.desc(), CrawlResult.created_at.desc())
        .limit(limit)
    )
    items = result.scalars().all()

    hot_count_result = await db.execute(
        _apply_scope(select(func.count(CrawlResult.id))).where(
            and_(*base_conditions, CrawlResult.category == "hot")
        )
    )
    hot_count = hot_count_result.scalar() or 0

    biz_count_result = await db.execute(
        _apply_scope(select(func.count(CrawlResult.id))).where(
            and_(*base_conditions, CrawlResult.category == "business")
        )
    )
    biz_count = biz_count_result.scalar() or 0

    return {
        "date": date.today().isoformat(),
        "total": total,
        "hot_count": hot_count,
        "business_count": biz_count,
        "category": category,
        "items": [
            {
                **_serialize_notice(r, include_full_content=False),
                "content": r.content[:300] if r.content else "",
            }
            for r in items
        ],
    }


@router.post("/refresh-hot")
async def refresh_today_hot(
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    stmt = select(MonitoringTask).where(MonitoringTask.enabled == True)
    if current_user.role != "admin":
        stmt = stmt.where(MonitoringTask.user_id == current_user.id)

    result = await db.execute(stmt)
    tasks = result.scalars().all()

    if not tasks:
        return {
            "success": True,
            "message": "没有启用的监控任务",
            "tasks_count": 0,
            "items_count": 0,
        }

    from services.news.skills.news_crawler_skill import NewsCrawlerSkill

    gateway = get_llm_gateway()
    total_new = 0

    for task in tasks:
        try:
            existing_fps = await _get_user_fingerprints(db, str(task.user_id))
            skill = NewsCrawlerSkill()
            ctx = SkillContext(
                project_id="",
                db=db,
                llm=gateway,
                parameters={
                    "task_id": str(task.id),
                    "keywords": task.keywords,
                    "exclude_keywords": task.exclude_keywords or "",
                    "must_contain_keywords": task.must_contain_keywords or "",
                    "sites": task.sites or [],
                    "biz_nets": task.biz_nets or [],
                    "lookback_hours": task.lookback_hours or 72,
                    "max_pages": task.max_pages or 2,
                    "existing_fingerprints": existing_fps,
                },
            )
            skill_result = await skill.safe_execute(ctx)

            if skill_result.success and skill_result.data:
                items = skill_result.data.get("results", [])
                saved = await _save_crawl_results(db, str(task.id), items)
                total_new += saved
                task.last_run_at = datetime.now()
        except Exception as exc:
            logger.warning("刷新热点任务 %s 失败: %s", task.id, exc)
            continue

    await db.flush()

    return {
        "success": True,
        "message": f"已刷新 {len(tasks)} 个监控任务，新增 {total_new} 条结果",
        "tasks_count": len(tasks),
        "items_count": total_new,
    }


# ==================== 六张网源头目录、熔断控制与定向直采 ====================


@router.get("/catalog")
async def get_tender_catalog():
    return {
        "nets": list_nets(),
        "sources": [
            {**s.to_dict(), "breaker": GLOBAL_BREAKER.status_of(s.id)}
            for s in list_sources()
        ],
        "spans": [
            {"code": code, "label": label, "hours": hours}
            for code, label, hours in SPAN_CHOICES
        ],
        "notice_types": list(NOTICE_TYPE_OPTIONS),
        "provinces": list(PROVINCE_OPTIONS),
        "browser": is_browser_available(),
    }


@router.post("/breaker/reset")
async def reset_source_breaker(body: BreakerResetRequest | None = Body(default=None)):
    source_id = body.source_id if body else None
    GLOBAL_BREAKER.reset(source_id)
    return {"success": True}


def _ensure_site_home_urls(entries: Any) -> list[dict[str, Any]]:
    if not isinstance(entries, list):
        return []
    enriched: list[dict[str, Any]] = []
    for raw in entries:
        if not isinstance(raw, dict):
            continue
        entry = dict(raw)
        if not entry.get("home_url"):
            src_id = str(entry.get("source_id") or "").strip()
            spec = get_source(src_id) if src_id else None
            if spec:
                entry["home_url"] = spec.home_url or spec.origin
            else:
                site_val = str(entry.get("site") or "").strip()
                entry["home_url"] = site_val if site_val.startswith(("http://", "https://")) else ""
        enriched.append(entry)
    return enriched


async def _resolve_persisted_results(
    db: AsyncSession,
    owner_user_id: str,
    items: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """按用户范围查回本次采集项对应的数据库 CrawlResult 记录并序列化（含真实 DB id）。"""
    if not items:
        return []

    item_keys: list[tuple[str, str]] = []
    urls: set[str] = set()
    fps: set[str] = set()
    for item in items:
        item_url = str(item.get("url") or "").strip()[:1000]
        item_title = str(item.get("title") or "").strip()[:500]
        item_fp = (str(item.get("content_id") or "").strip() or content_id(item_title))[:64]
        item_keys.append((item_url, item_fp))
        if item_url:
            urls.add(item_url)
        if item_fp:
            fps.add(item_fp)

    lookup_conds: list[Any] = []
    if urls:
        lookup_conds.append(CrawlResult.url.in_(list(urls)))
    if fps:
        lookup_conds.append(CrawlResult.content_id.in_(list(fps)))
    if not lookup_conds:
        return []

    rows = (
        await db.execute(
            select(CrawlResult)
            .join(MonitoringTask, CrawlResult.task_id == MonitoringTask.id)
            .where(
                MonitoringTask.user_id == owner_user_id,
                or_(*lookup_conds),
            )
            .order_by(CrawlResult.created_at.desc())
        )
    ).scalars().all()

    by_url: dict[str, CrawlResult] = {}
    by_cid: dict[str, CrawlResult] = {}
    for row in rows:
        if row.url and row.url not in by_url:
            by_url[row.url] = row
        if row.content_id and row.content_id not in by_cid:
            by_cid[row.content_id] = row

    serialized: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for item_url, item_fp in item_keys:
        row = (by_url.get(item_url) if item_url else None) or (by_cid.get(item_fp) if item_fp else None)
        if row is not None and str(row.id) not in seen_ids:
            seen_ids.add(str(row.id))
            serialized.append(_serialize_notice(row, include_full_content=False))
    return serialized


@router.post("/crawl")
async def direct_crawl_notices(
    req: DirectCrawlRequest,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    task: MonitoringTask | None = None
    if req.task_id:
        task_stmt = select(MonitoringTask).where(MonitoringTask.id == req.task_id)
        if current_user.role != "admin":
            task_stmt = task_stmt.where(MonitoringTask.user_id == current_user.id)
        task = (await db.execute(task_stmt)).scalar_one_or_none()

    if task is None:
        task = await _get_or_create_default_task(db, current_user)

    used_task_id = str(task.id)
    existing_fps = await _get_user_fingerprints(db, str(task.user_id))

    from services.news.skills.news_crawler_skill import NewsCrawlerSkill

    gateway = get_llm_gateway()
    skill = NewsCrawlerSkill()
    ctx = SkillContext(
        project_id="",
        db=db,
        llm=gateway,
        parameters={
            "task_id": used_task_id,
            "sites": req.source_ids,
            "biz_nets": req.biz_nets,
            "channels": req.channels,
            "keywords": req.keywords,
            "exclude_keywords": req.exclude_keywords,
            "must_contain_keywords": req.must_contain_keywords,
            "lookback_hours": max(1, min(int(req.lookback_hours or 72), 24 * 90)),
            "max_pages": max(1, min(int(req.max_pages or 2), 10)),
            "pace": req.pace or "fast",
            "strict_filter": bool(req.strict_filter),
            "existing_fingerprints": existing_fps,
        },
    )
    skill_result = await skill.safe_execute(ctx)
    if not skill_result.success:
        return {
            "success": False,
            "task_id": used_task_id,
            "saved_count": 0,
            "error": skill_result.error,
        }

    data = dict(skill_result.data or {})
    items = data.get("results", [])
    saved_count = await _save_crawl_results(db, used_task_id, items)
    task.last_run_at = datetime.now()
    await db.flush()

    data["results"] = await _resolve_persisted_results(db, str(task.user_id), items)
    for key in ("blocked_sites", "errors", "manual_portal_sites"):
        data[key] = _ensure_site_home_urls(data.get(key))

    return {
        "success": True,
        "task_id": used_task_id,
        "saved_count": saved_count,
        **data,
    }


# ==================== 结构化标讯检索、人工补录、整理与一键立项 ====================


@router.get("/notices")
async def search_notices(
    q: str = "",
    biz_net: str = "",
    source_id: str = "",
    notice_type: str = "",
    area: str = "",
    has_annex: bool | None = None,
    category: str = "",
    task_id: str = "",
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    is_admin = current_user.role == "admin"
    conditions: list[Any] = []
    if not is_admin:
        conditions.append(MonitoringTask.user_id == current_user.id)

    q_clean = (q or "").strip()
    if q_clean:
        pattern = f"%{_escape_like(q_clean)}%"
        conditions.append(
            or_(
                CrawlResult.title.ilike(pattern, escape="\\"),
                CrawlResult.purchaser.ilike(pattern, escape="\\"),
                CrawlResult.project_code.ilike(pattern, escape="\\"),
                CrawlResult.agency.ilike(pattern, escape="\\"),
                CrawlResult.content.ilike(pattern, escape="\\"),
            )
        )

    biz_net_clean = (biz_net or "").strip()
    if biz_net_clean and biz_net_clean != "all":
        net = get_net(biz_net_clean)
        if net is None:
            for item in list_nets():
                if item["name"] == biz_net_clean:
                    net = get_net(item["id"])
                    break
        if net is not None:
            net_conds: list[Any] = [
                CrawlResult.biz_net == net.name,
                CrawlResult.biz_net == net.id,
            ]
            if net.source_ids:
                net_conds.append(CrawlResult.source_id.in_(list(net.source_ids)))
            conditions.append(or_(*net_conds))
        else:
            conditions.append(CrawlResult.biz_net == biz_net_clean)

    source_id_clean = (source_id or "").strip()
    if source_id_clean and source_id_clean != "all":
        conditions.append(CrawlResult.source_id == source_id_clean)

    notice_type_clean = (notice_type or "").strip()
    if notice_type_clean and notice_type_clean != "all":
        conditions.append(CrawlResult.notice_type == notice_type_clean)

    area_clean = (area or "").strip()
    if area_clean and area_clean != "all":
        escaped_area = _escape_like(area_clean)
        conditions.append(CrawlResult.area.ilike(f"{escaped_area}%", escape="\\"))

    if has_annex is not None:
        file_urls_txt = func.trim(func.coalesce(cast(CrawlResult.file_urls, Text), ""))
        extra_meta_txt = func.coalesce(cast(CrawlResult.extra_meta, Text), "")
        has_annex_expr = or_(
            and_(
                file_urls_txt != "",
                file_urls_txt != "[]",
                file_urls_txt != "null",
            ),
            and_(
                extra_meta_txt.like('%"annex_names"%'),
                ~extra_meta_txt.like('%"annex_names": []%'),
                ~extra_meta_txt.like('%"annex_names":[]%'),
            ),
        )
        conditions.append(has_annex_expr if has_annex else ~has_annex_expr)

    category_clean = (category or "").strip()
    if category_clean and category_clean != "all":
        conditions.append(CrawlResult.category == category_clean)

    task_id_clean = (task_id or "").strip()
    if task_id_clean:
        conditions.append(CrawlResult.task_id == task_id_clean)

    count_stmt = select(func.count(CrawlResult.id))
    query_stmt = select(CrawlResult)
    if not is_admin:
        count_stmt = count_stmt.join(MonitoringTask, CrawlResult.task_id == MonitoringTask.id)
        query_stmt = query_stmt.join(MonitoringTask, CrawlResult.task_id == MonitoringTask.id)

    if conditions:
        where_clause = and_(*conditions)
        count_stmt = count_stmt.where(where_clause)
        query_stmt = query_stmt.where(where_clause)

    total = (await db.execute(count_stmt)).scalar() or 0
    offset = (page - 1) * page_size
    rows = (
        await db.execute(
            query_stmt.order_by(CrawlResult.pub_date.desc(), CrawlResult.created_at.desc())
            .offset(offset)
            .limit(page_size)
        )
    ).scalars().all()

    return {
        "total": total,
        "page": page,
        "page_size": page_size,
        "items": [_serialize_notice(r, include_full_content=False) for r in rows],
    }


@router.get("/notices/{notice_id}")
async def get_notice_detail(
    notice_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    row = await _load_notice_with_access(db, notice_id, current_user)
    return {"notice": _serialize_notice(row, include_full_content=True)}


@router.post("/notices")
async def create_manual_notice(
    body: ManualNoticeCreate,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    raw_content = body.content or ""
    title = (body.title or "").strip()
    if not title and raw_content.strip():
        for line in raw_content.splitlines():
            cleaned_line = line.strip()
            if cleaned_line:
                title = cleaned_line[:120]
                break
    if not title:
        raise HTTPException(status_code=400, detail="标讯标题或正文不能为空")

    spec = get_source(body.source_id)
    if spec:
        src_id = spec.id
        src_name = body.source.strip() or spec.name
        biz_net = spec.net_name
        industry = spec.industry
    else:
        src_id = (body.source_id or "custom").strip() or "custom"
        src_name = body.source.strip() or "网页粘贴导入"
        biz_net = "网页粘贴导入"
        industry = "综合行业"

    url = (body.url or "").strip()
    if not url:
        fp = content_id(title)
        if spec:
            fp_token = fp[:12] if fp else uuid.uuid4().hex[:12]
            url = f"{spec.home_url or spec.origin}#paste-{fp_token}"
        else:
            url = f"https://manual.local/notice/{fp or uuid.uuid4().hex[:12]}"

    structured = build_structured_notice(
        title=title,
        url=url,
        source=src_name,
        source_id=src_id,
        biz_net=biz_net,
        industry=industry,
        pub_date=(body.pub_date or "").strip(),
        detail_text=raw_content,
        project_code_hint=(body.project_code or "").strip(),
    )

    dup_conds: list[Any] = [CrawlResult.url == structured["url"]]
    if structured.get("content_id"):
        dup_conds.append(CrawlResult.content_id == structured["content_id"])

    existing_res = await db.execute(
        select(CrawlResult)
        .join(MonitoringTask, CrawlResult.task_id == MonitoringTask.id)
        .where(
            MonitoringTask.user_id == current_user.id,
            or_(*dup_conds),
        )
        .order_by(CrawlResult.created_at.desc())
        .limit(1)
    )
    existing = existing_res.scalars().first()
    if existing:
        return {
            "success": True,
            "duplicate": True,
            "notice": _serialize_notice(existing, include_full_content=True),
        }

    default_task = await _get_or_create_default_task(db, current_user)
    row = _build_crawl_result_model(str(default_task.id), structured)
    db.add(row)
    await db.flush()
    return {
        "success": True,
        "duplicate": False,
        "notice": _serialize_notice(row, include_full_content=True),
    }


@router.patch("/notices/{notice_id}")
async def update_notice_fields(
    notice_id: str,
    body: NoticeUpdate,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    row = await _load_notice_with_access(db, notice_id, current_user)

    non_empty_fields = {"notice_type", "area", "category"}
    max_lengths = {
        "notice_type": 64,
        "area": 64,
        "purchaser": 300,
        "agency": 300,
        "project_code": 120,
        "budget": 200,
        "tender_end_time": 100,
        "purchase_method": 100,
        "category": 50,
    }
    for field, max_len in max_lengths.items():
        val = getattr(body, field)
        if val is None:
            continue
        cleaned = val.strip()[:max_len]
        if field in non_empty_fields:
            if cleaned:
                setattr(row, field, cleaned)
        else:
            setattr(row, field, cleaned or None)

    await db.flush()
    return {"success": True, "notice": _serialize_notice(row, include_full_content=True)}


@router.delete("/notices/{notice_id}")
async def delete_notice(
    notice_id: str,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    row = await _load_notice_with_access(db, notice_id, current_user)
    await db.delete(row)
    await db.flush()
    return {"success": True}


@router.post("/notices/{notice_id}/to-project")
async def convert_notice_to_project(
    notice_id: str,
    body: NoticeToProjectRequest | None = Body(default=None),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_permission("project.create")),
):
    """一键将标讯转化为投标项目并生成初始招标文档（附带公开附件自动拉取）。"""
    row = await _load_notice_with_access(db, notice_id, current_user)

    requested_name = body.project_name if body is not None else None
    download_attachments = body.download_attachments if body is not None else True

    proj_name = ((requested_name or row.title or "").strip()[:180]) or "未命名招标项目"
    project = Project(
        name=proj_name,
        status=ProjectStatus.CREATED.value,
        user_id=current_user.id,
        config={
            "from_notice_id": str(row.id),
            "source_url": row.url,
            "source": row.source,
            "budget": row.budget,
            "purchaser": row.purchaser,
            "tender_end_time": row.tender_end_time,
        },
    )
    db.add(project)
    await db.flush()

    project_dir = get_settings().get_projects_dir() / str(project.id)
    project_dir.mkdir(parents=True, exist_ok=True)

    md_text = _render_notice_markdown(row)
    md_bytes = md_text.encode("utf-8")
    base_name = _clean_filename(proj_name, fallback_prefix="tender_notice")[:80]
    orig_md_name = f"{base_name}.md"
    md_path = project_dir / f"{uuid.uuid4().hex[:8]}_{orig_md_name}"
    md_path.write_bytes(md_bytes)

    primary_doc = Document(
        project_id=project.id,
        type=DocumentType.TENDER.value,
        file_path=str(md_path),
        original_name=orig_md_name,
        file_size=len(md_bytes),
        parsed_content=md_text,
        doc_metadata={
            "source": "tender_notice",
            "notice_id": str(row.id),
            "source_url": row.url,
        },
    )
    db.add(primary_doc)
    await db.flush()
    project.tender_doc_id = primary_doc.id

    docs_count = 1
    warnings: list[str] = []
    file_urls = row.file_urls if isinstance(row.file_urls, list) else []

    if download_attachments and file_urls:
        try:
            from core.doc_engine import get_parser
        except Exception:
            get_parser = None

        async with httpx.AsyncClient(timeout=15, follow_redirects=True) as client:
            for idx, raw_url in enumerate(file_urls[:3], start=1):
                file_url = str(raw_url or "").strip()
                if not file_url.startswith(("http://", "https://")):
                    warnings.append(f"附件 {idx} 链接协议不支持，已跳过: {file_url[:80]}")
                    continue
                try:
                    resp = await client.get(file_url)
                    if resp.status_code != 200:
                        warnings.append(f"附件 {idx} 下载返回 HTTP {resp.status_code}，已跳过")
                        continue

                    cl_header = resp.headers.get("content-length") if resp.headers else None
                    if cl_header and cl_header.isdigit() and int(cl_header) > MAX_ATTACHMENT_BYTES:
                        warnings.append(f"附件 {idx} 超过 30MB 大小限制，已跳过")
                        continue

                    data = resp.content or b""
                    if not data:
                        warnings.append(f"附件 {idx} 内容为空，已跳过")
                        continue
                    if len(data) > MAX_ATTACHMENT_BYTES:
                        warnings.append(f"附件 {idx} 超过 30MB 大小限制，已跳过")
                        continue

                    ctype = resp.headers.get("content-type", "") if resp.headers else ""
                    if _is_html_intercept(data, ctype):
                        warnings.append(f"附件 {idx} 返回 HTML 登录或拦截页面，已跳过")
                        continue

                    orig_name, ext = _extract_attachment_filename(file_url, resp.headers, idx)
                    if ext not in ALLOWED_ATTACHMENT_EXTS:
                        warnings.append(f"附件 {idx} ({orig_name}) 格式不受支持，已跳过")
                        continue

                    safe_attach = _clean_filename(orig_name, fallback_prefix=f"attachment_{idx}")
                    if not safe_attach.lower().endswith(ext):
                        safe_attach = f"{safe_attach}{ext}"
                    attach_path = project_dir / f"{uuid.uuid4().hex[:8]}_{safe_attach}"
                    attach_path.write_bytes(data)

                    parsed_text: str | None = None
                    doc_meta: dict[str, Any] = {
                        "source": "notice_attachment",
                        "notice_id": str(row.id),
                        "source_url": file_url,
                    }
                    if ext in {".txt", ".md"}:
                        try:
                            parsed_text = data.decode("utf-8")
                        except UnicodeDecodeError:
                            parsed_text = data.decode("gbk", errors="ignore")
                    elif get_parser is not None:
                        try:
                            parser = get_parser(ext)
                            parsed_obj = await asyncio.to_thread(parser.parse, str(attach_path))
                            if parsed_obj and getattr(parsed_obj, "text", "").strip():
                                parsed_text = parsed_obj.text
                                if getattr(parsed_obj, "metadata", None):
                                    doc_meta["parsed_meta"] = parsed_obj.metadata
                        except Exception as parse_exc:
                            logger.debug("附件预解析跳过 %s: %s", orig_name, parse_exc)

                    attach_doc = Document(
                        project_id=project.id,
                        type=DocumentType.TENDER.value,
                        file_path=str(attach_path),
                        original_name=orig_name[:255],
                        file_size=len(data),
                        parsed_content=parsed_text,
                        doc_metadata=doc_meta,
                    )
                    db.add(attach_doc)
                    docs_count += 1
                except Exception as exc:
                    warnings.append(f"附件 {idx} 下载失败: {str(exc)[:100]}")

    await db.flush()
    return {
        "success": True,
        "project_id": str(project.id),
        "name": project.name,
        "documents_count": docs_count,
        "warnings": warnings,
    }
