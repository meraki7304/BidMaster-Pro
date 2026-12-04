from __future__ import annotations

import asyncio
import io
import json
import logging
import re
import uuid
from datetime import date, datetime
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Literal
from urllib.parse import quote, unquote, urlparse

import httpx
from fastapi import APIRouter, Body, Depends, HTTPException, Query, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy import Text, and_, cast, delete as sa_delete, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from core.settings import get_settings
from core.skill_engine.base import SkillContext
from core.task_manager import AsyncTask, TaskManager
from services.audit import record_audit
from services.database import async_session, get_db
from services.llm_factory import get_llm_gateway, get_llm_gateway_for_provider
from services.middleware.rbac_middleware import (
    get_current_user,
    has_permission,
    require_permission,
)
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
    list_regions,
    list_sources,
    resolve_source_by_url_or_id,
    select_default_source_ids,
)
from services.news.extractor import SPAN_CHOICES, build_structured_notice
from services.news.guard import GLOBAL_BREAKER, is_browser_available
from services.news.html_cleaner import clean_inline_text, clean_masked_field, strip_page_noise
from services.news.identity import content_id
from services.news.scheduler import record_task_success, reset_task_backoff

logger = logging.getLogger(__name__)
_ORIG_GET_LLM_GATEWAY = get_llm_gateway

router = APIRouter(dependencies=[Depends(get_current_user)])

# 一键立项进程内按 (user_id, notice_id) 互斥锁，防止慢附件下载期间并发重复建项
_NOTICE_TO_PROJECT_LOCKS: dict[tuple[str, str], asyncio.Lock] = {}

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
    regions: list[str] = Field(default_factory=list)
    lookback_hours: int = 72
    max_pages: int = 2
    interval_minutes: int = 60
    webhook_url: str = ""


class MonitorTaskUpdate(BaseModel):
    enabled: bool | None = None
    name: str | None = None
    keywords: str | None = None
    exclude_keywords: str | None = None
    must_contain_keywords: str | None = None
    sites: list[str] | None = None
    biz_nets: list[str] | None = None
    regions: list[str] | None = None
    lookback_hours: int | None = None
    max_pages: int | None = None
    interval_minutes: int | None = None
    webhook_url: str | None = None


class NoticeAIPickRequest(BaseModel):
    company_profile: str = ""
    threshold: float = 0.6
    limit: int = 30
    q: str = ""
    biz_net: str = ""
    source_id: str = ""
    notice_type: str = ""
    area: str = ""
    has_annex: bool | None = None
    budget_min: float | None = None
    budget_max: float | None = None
    task_id: str = ""
    only_unexpired: bool = True


class SemanticFilterRequest(BaseModel):
    company_profile: str | None = None
    threshold: float | None = None


class BreakerResetRequest(BaseModel):
    source_id: str | None = None


class DirectCrawlRequest(BaseModel):
    source_ids: list[str] = Field(default_factory=list)
    biz_nets: list[str] = Field(default_factory=list)
    regions: list[str] = Field(default_factory=list)
    channels: list[str] = Field(default_factory=list)
    keywords: str = ""
    exclude_keywords: str = ""
    must_contain_keywords: str = ""
    lookback_hours: int = 72
    max_pages: int = 2
    pace: str = "fast"
    task_id: str | None = None
    strict_filter: bool = True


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


_END_DT_RE = re.compile(
    r"(\d{4})\s*[年\-/.]\s*(\d{1,2})\s*[月\-/.]\s*(\d{1,2})\s*日?"
    r"(?:[\sT]*(\d{1,2})\s*(?:[:：]\s*(\d{1,2})(?:\s*[:：]\s*(\d{1,2}))?|时(?:\s*(\d{1,2})\s*分?)?))?"
)
_BUDGET_WAN_RE = re.compile(r"([\d,]+(?:\.\d+)?)\s*(亿元|万元|亿|万|元)")
_EXCEL_ILLEGAL_CHARS_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f]")


def _get_news_llm_gateway():
    """实时解析 ModelHub 最新 LLM 绑定并获取网关，避免命中启动初期的空 Key 单例；
    若测试已 monkeypatch get_llm_gateway 或 ModelHub 无配置则平滑回退 get_llm_gateway()。
    """
    if get_llm_gateway is not _ORIG_GET_LLM_GATEWAY:
        return get_llm_gateway()
    try:
        from services.model_hub import resolve_capability

        cfg = resolve_capability("llm")
        if cfg and (cfg.provider_id or cfg.model):
            return get_llm_gateway_for_provider(cfg.provider_id or None, cfg.model or None)
    except Exception:
        pass
    return get_llm_gateway_for_provider()


def _parse_end_datetime(raw: str | None) -> datetime | None:
    text = (raw or "").strip()
    if not text:
        return None
    m = _END_DT_RE.search(text)
    if not m:
        return None
    try:
        year, month, day = int(m.group(1)), int(m.group(2)), int(m.group(3))
        if m.group(4) is not None:
            hour = int(m.group(4))
            minute = int(m.group(5) or m.group(7) or 0)
            second = int(m.group(6) or 0)
            if hour == 24 and minute == 0 and second == 0:
                return datetime(year, month, day, 23, 59, 59)
            return datetime(year, month, day, hour, minute, second)
        return datetime(year, month, day, 23, 59, 59)
    except ValueError:
        return None


def _parse_budget_str_to_wan(raw: str | None) -> float | None:
    text = (raw or "").strip()
    if not text:
        return None
    m = _BUDGET_WAN_RE.search(text)
    if not m:
        return None
    try:
        val = float(m.group(1).replace(",", ""))
    except (TypeError, ValueError):
        return None
    if val <= 0:
        return None
    unit = m.group(2)
    if unit in ("亿元", "亿"):
        return round(val * 10000.0, 4)
    if unit in ("万元", "万"):
        return round(val, 4)
    if unit == "元":
        return round(val / 10000.0, 4)
    return None


def _extract_row_budget_wan(row: CrawlResult) -> float | None:
    meta = row.extra_meta if isinstance(row.extra_meta, dict) else {}
    raw_wan = meta.get("budget_wan")
    if raw_wan is not None:
        try:
            val = float(raw_wan)
            if val > 0:
                return round(val, 4)
        except (TypeError, ValueError):
            pass
    return _parse_budget_str_to_wan(row.budget)


_REGION_TOKEN_PREFIX = "region:"


def _split_task_nets_and_regions(raw_biz_nets: list[str] | None) -> tuple[list[str], list[str]]:
    """从 MonitoringTask.biz_nets 中拆分旧业务网 ID 与 region:<地区> 标签，保持向后兼容。"""
    plain_nets: list[str] = []
    regions: list[str] = []
    for raw in raw_biz_nets or []:
        val = str(raw or "").strip()
        if not val:
            continue
        if val.startswith(_REGION_TOKEN_PREFIX):
            reg = val[len(_REGION_TOKEN_PREFIX):].strip()
            if reg and reg not in regions:
                regions.append(reg)
        elif val not in plain_nets:
            plain_nets.append(val)
    return plain_nets, regions


def _merge_task_nets_and_regions(
    biz_nets: list[str] | None,
    regions: list[str] | None,
) -> list[str]:
    merged: list[str] = []
    for raw in biz_nets or []:
        val = str(raw or "").strip()
        if val and not val.startswith(_REGION_TOKEN_PREFIX) and val not in merged:
            merged.append(val)
    for raw_r in regions or []:
        reg = str(raw_r or "").strip()
        if reg and reg != "all":
            tok = f"{_REGION_TOKEN_PREFIX}{reg}"
            if tok not in merged:
                merged.append(tok)
    return merged


def _resolve_crawl_targets(
    source_ids: list[str],
    biz_nets: list[str],
    regions: list[str] | None = None,
    keywords: str = "",
    must_contain_keywords: str = "",
) -> list[str]:
    """解析本次多源采集的实际目标列表（标准 source_id + 最多 5 个自定义 URL）。"""
    ordered_specs: list[str] = []
    seen_spec_ids: set[str] = set()
    extra_urls: list[str] = []

    for region in regions or []:
        cleaned_r = (region or "").strip()
        if not cleaned_r or cleaned_r == "all":
            continue
        for s in list_sources(region=cleaned_r):
            if s.id not in seen_spec_ids:
                seen_spec_ids.add(s.id)
                ordered_specs.append(s.id)

    for net_id in biz_nets or []:
        for s in list_sources(net_id):
            if s.id not in seen_spec_ids:
                seen_spec_ids.add(s.id)
                ordered_specs.append(s.id)

    for token in source_ids or []:
        resolved = resolve_source_by_url_or_id(token)
        if resolved:
            if resolved.id not in seen_spec_ids:
                seen_spec_ids.add(resolved.id)
                ordered_specs.append(resolved.id)
        elif token and token.strip().startswith(("http://", "https://")):
            url_str = token.strip()
            if url_str not in extra_urls:
                extra_urls.append(url_str)

    has_kw = bool((keywords or "").strip() or (must_contain_keywords or "").strip())
    if not ordered_specs and not extra_urls:
        for default_id in select_default_source_ids(
            keywords=keywords,
            must_contain_keywords=must_contain_keywords,
        ):
            if get_source(default_id) is not None and default_id not in seen_spec_ids:
                seen_spec_ids.add(default_id)
                ordered_specs.append(default_id)
    elif has_kw and len(ordered_specs) > 1:
        def _kw_sort_key(sid: str) -> tuple[int, int]:
            spec = get_source(sid)
            if spec is None:
                return (2, 2)
            return (0 if spec.supports_keyword_search else 1, 0 if spec.engine_mode == "http" else 1)

        ordered_specs.sort(key=_kw_sort_key)

    return ordered_specs + extra_urls[:5]


def _estimate_crawl_total_sources(
    source_ids: list[str],
    biz_nets: list[str],
    regions: list[str] | None = None,
    keywords: str = "",
    must_contain_keywords: str = "",
) -> int:
    targets = _resolve_crawl_targets(
        source_ids,
        biz_nets,
        regions=regions,
        keywords=keywords,
        must_contain_keywords=must_contain_keywords,
    )
    return len(targets) if targets else 6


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
    # 历史标讯入库时未清洗，输出前用与入库相同的规则去掉源站高亮标签与页面杂项（不改库）
    full_content = strip_page_noise(row.content)

    data: dict[str, Any] = {
        "id": str(row.id),
        "task_id": str(row.task_id),
        "content_id": row.content_id or "",
        "title": clean_inline_text(row.title),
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
        "purchaser": clean_masked_field(row.purchaser) or None,
        "agency": clean_masked_field(row.agency) or None,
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
    """获取或创建全库唯一的默认定向直采/人工补录挂载桶（团队共享，不再按用户分桶）。"""
    result = await db.execute(
        select(MonitoringTask)
        .where(MonitoringTask.name == DEFAULT_DIRECT_TASK_NAME)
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


async def _get_global_fingerprints(db: AsyncSession) -> set[str]:
    """查询全库共享标讯池的已入库指纹集合，用于跨成员全局去重。"""
    result = await db.execute(
        select(CrawlResult.content_id).where(
            CrawlResult.content_id.isnot(None),
            CrawlResult.content_id != "",
        )
    )
    return {row[0] for row in result.all() if row[0]}


async def _get_user_fingerprints(db: AsyncSession, user_id: str | None = None) -> set[str]:
    """向后兼容别名：资讯中心已改为全员同源共享，统一返回全局指纹集合。"""
    _ = user_id
    return await _get_global_fingerprints(db)


async def _load_notice_with_access(
    db: AsyncSession,
    notice_id: str,
    current_user: User,
    *,
    access: Literal["read", "write", "delete"] = "read",
) -> CrawlResult:
    """加载共享标讯：全员可读可编辑字段，仅具备 news.manage 的管理员可删除。"""
    if access == "delete" and not await has_permission(db, current_user, "news.manage"):
        raise HTTPException(status_code=403, detail="仅管理员可删除共享标讯")

    result = await db.execute(select(CrawlResult).where(CrawlResult.id == notice_id))
    row = result.scalar_one_or_none()
    if not row:
        raise HTTPException(status_code=404, detail="标讯不存在")
    return row


async def _save_crawl_results(db: AsyncSession, task_id: str, items: list[dict[str, Any]]) -> int:
    if not items:
        return 0

    existing_rows = (
        await db.execute(select(CrawlResult.url, CrawlResult.content_id))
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
        f"# {clean_inline_text(row.title)}",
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
        ("采购人 / 招标人", clean_masked_field(row.purchaser) or "-"),
        ("代理机构", clean_masked_field(row.agency) or "-"),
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

    lines.extend(["", "## 公告正文", "", strip_page_noise(row.content).strip() or "（无正文内容）", ""])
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


def _serialize_monitor_task(t: MonitoringTask, creator_name: str = "") -> dict[str, Any]:
    plain_nets, regions = _split_task_nets_and_regions(t.biz_nets)
    last_attempt_at = getattr(t, "last_attempt_at", None)
    next_retry_at = getattr(t, "next_retry_at", None)
    return {
        "id": str(t.id),
        "user_id": str(t.user_id) if t.user_id is not None else None,
        "creator_name": creator_name,
        "name": t.name,
        "keywords": t.keywords,
        "exclude_keywords": t.exclude_keywords,
        "must_contain_keywords": t.must_contain_keywords,
        "sites": t.sites or [],
        "biz_nets": plain_nets,
        "regions": regions,
        "lookback_hours": t.lookback_hours if t.lookback_hours is not None else 72,
        "max_pages": t.max_pages if t.max_pages is not None else 2,
        "interval_minutes": t.interval_minutes,
        "webhook_url": getattr(t, "webhook_url", None) or "",
        "enabled": t.enabled,
        "last_run_at": t.last_run_at.isoformat() if t.last_run_at else None,
        "last_attempt_at": last_attempt_at.isoformat() if last_attempt_at else None,
        "next_retry_at": next_retry_at.isoformat() if next_retry_at else None,
        "consecutive_failures": int(getattr(t, "consecutive_failures", 0) or 0),
        "last_error": str(getattr(t, "last_error", "") or ""),
    }


@router.get("/tasks")
async def list_monitor_tasks(
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    _ = current_user
    result = await db.execute(
        select(MonitoringTask)
        .where(MonitoringTask.name != DEFAULT_DIRECT_TASK_NAME)
        .order_by(MonitoringTask.created_at.desc())
    )
    tasks = result.scalars().all()
    creator_ids = {str(t.user_id) for t in tasks if t.user_id is not None}
    creator_map: dict[str, str] = {}
    if creator_ids:
        u_rows = (
            await db.execute(
                select(User.id, User.name).where(User.id.in_(creator_ids))
            )
        ).all()
        creator_map = {str(uid): str(uname or "") for uid, uname in u_rows}
    return {
        "tasks": [
            _serialize_monitor_task(t, creator_name=creator_map.get(str(t.user_id), ""))
            for t in tasks
        ]
    }


@router.post("/tasks")
async def create_monitor_task(
    task: MonitorTaskCreate,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    stored_biz_nets = _merge_task_nets_and_regions(task.biz_nets, task.regions)
    new_task = MonitoringTask(
        user_id=current_user.id,
        name=task.name,
        keywords=task.keywords,
        exclude_keywords=task.exclude_keywords,
        must_contain_keywords=task.must_contain_keywords,
        sites=task.sites,
        biz_nets=stored_biz_nets,
        lookback_hours=max(1, int(task.lookback_hours or 72)),
        max_pages=max(1, min(int(task.max_pages or 2), 10)),
        interval_minutes=max(5, int(task.interval_minutes or 60)),
        webhook_url=(task.webhook_url or "").strip()[:500],
    )
    db.add(new_task)
    await db.flush()
    return _serialize_monitor_task(new_task, creator_name=current_user.name or "")


@router.patch("/tasks/{task_id}")
async def update_monitor_task(
    task_id: str,
    update: MonitorTaskUpdate,
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """更新共享监控任务（启停/改名/改关键词/地区与站点配置，全员可协同维护）。"""
    result = await db.execute(
        select(MonitoringTask).where(MonitoringTask.id == task_id)
    )
    task = result.scalar_one_or_none()
    if not task:
        raise HTTPException(status_code=404, detail="监控任务不存在")

    is_cross_user = str(task.user_id) != str(current_user.id)
    previous_enabled = bool(task.enabled)
    previous_crawl_signature = (
        task.keywords or "",
        task.exclude_keywords or "",
        task.must_contain_keywords or "",
        list(task.sites or []),
        list(task.biz_nets or []),
        int(task.lookback_hours or 72),
        int(task.max_pages or 2),
        int(task.interval_minutes or 60),
    )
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
    if update.biz_nets is not None or update.regions is not None:
        cur_nets, cur_regions = _split_task_nets_and_regions(task.biz_nets)
        next_nets = update.biz_nets if update.biz_nets is not None else cur_nets
        next_regions = update.regions if update.regions is not None else cur_regions
        task.biz_nets = _merge_task_nets_and_regions(next_nets, next_regions)
    if update.lookback_hours is not None:
        task.lookback_hours = max(1, int(update.lookback_hours))
    if update.max_pages is not None:
        task.max_pages = max(1, min(int(update.max_pages), 10))
    if update.interval_minutes is not None:
        task.interval_minutes = max(5, int(update.interval_minutes))
    if update.webhook_url is not None:
        task.webhook_url = update.webhook_url.strip()[:500]

    current_crawl_signature = (
        task.keywords or "",
        task.exclude_keywords or "",
        task.must_contain_keywords or "",
        list(task.sites or []),
        list(task.biz_nets or []),
        int(task.lookback_hours or 72),
        int(task.max_pages or 2),
        int(task.interval_minutes or 60),
    )
    re_enabled = update.enabled is True and not previous_enabled
    crawl_config_changed = current_crawl_signature != previous_crawl_signature
    if re_enabled or crawl_config_changed:
        reset_task_backoff(task)

    if is_cross_user or (update.enabled is not None and bool(task.enabled) != previous_enabled):
        await record_audit(
            db,
            actor=current_user,
            request=request,
            category="news",
            action="monitor.task.toggle",
            target_type="monitor_task",
            target_id=str(task.id),
            target_name=task.name or "",
            result="success",
            detail={
                "owner_id": str(task.user_id),
                "previous_enabled": previous_enabled,
                "enabled": bool(task.enabled),
                "via": "news_router",
            },
        )
    await db.flush()

    creator_name = current_user.name or ""
    if is_cross_user and task.user_id is not None:
        u_row = (
            await db.execute(select(User.name).where(User.id == task.user_id))
        ).first()
        creator_name = str(u_row[0] or "") if u_row else ""
    return _serialize_monitor_task(task, creator_name=creator_name)


@router.delete("/tasks/{task_id}")
async def delete_monitor_task(
    task_id: str,
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    if not await has_permission(db, current_user, "news.manage"):
        raise HTTPException(status_code=403, detail="仅管理员可删除监控任务")

    result = await db.execute(
        select(MonitoringTask).where(MonitoringTask.id == task_id)
    )
    task = result.scalar_one_or_none()
    if not task:
        raise HTTPException(status_code=404, detail="监控任务不存在")

    task_name = task.name or ""
    owner_id = str(task.user_id)
    await db.execute(sa_delete(CrawlResult).where(CrawlResult.task_id == task.id))
    await db.delete(task)
    await record_audit(
        db,
        actor=current_user,
        request=request,
        category="news",
        action="monitor.task.delete",
        target_type="monitor_task",
        target_id=str(task_id),
        target_name=task_name,
        result="success",
        detail={"owner_id": owner_id, "via": "news_router"},
    )
    await db.flush()
    return {"success": True}


def _find_active_monitor_bg_task(
    owner_id: str | None,
    task_type: str,
    monitor_task_id: str,
) -> AsyncTask | None:
    """按 (owner_id 可选, task_type, monitor_task_id) 查找当前活跃的后台任务，实现同任务防重入复用。"""
    tm = TaskManager.instance()
    active_list = tm.list_tasks(
        owner_id=owner_id,
        task_types={task_type},
        active_only=True,
        projectless_only=True,
    )
    target_mid = str(monitor_task_id)
    for bg in active_list:
        if str(bg.meta.get("monitor_task_id") or "") == target_mid:
            return bg
    return None


async def _do_monitor_task_run(
    task: AsyncTask,
    *,
    monitor_task_id: str,
    task_name: str,
    owner_user_id: str,
    keywords: str,
    exclude_keywords: str,
    must_contain_keywords: str,
    sites: list[str],
    biz_nets: list[str],
    lookback_hours: int,
    max_pages: int,
) -> dict[str, Any]:
    """监控任务「立即采集」后台执行体：独立会话、逐源增量写库、细粒度进度与快速取消。"""
    if task.cancel_event.is_set():
        raise asyncio.CancelledError()

    targets = _resolve_crawl_targets(
        sites,
        biz_nets,
        keywords=keywords,
        must_contain_keywords=must_contain_keywords,
    )
    total_sources = max(1, len(targets))
    task.progress = 0.10
    task.progress_message = f"正在准备任务「{task_name}」的采集源（共 {len(targets)} 个站点）..."
    task.meta.update({
        "monitor_task_id": monitor_task_id,
        "task_name": task_name,
        "total_sources": len(targets),
        "completed_sources": 0,
        "crawled_count": 0,
        "saved_count": 0,
    })
    await asyncio.sleep(0)

    async with async_session()() as read_db:
        existing_fps = await _get_global_fingerprints(read_db)

    if task.cancel_event.is_set():
        raise asyncio.CancelledError()

    crawled_acc = 0
    saved_acc = 0

    async def _on_event(ev: dict[str, Any]) -> None:
        nonlocal crawled_acc, saved_acc
        if task.cancel_event.is_set():
            return
        ev_type = ev.get("type")
        if ev_type == "source_start":
            completed = int(ev.get("completed") or 0)
            site = str(ev.get("site") or "")
            ratio = 0.15 + 0.70 * (min(completed, total_sources) / total_sources)
            task.progress = round(min(0.85, max(0.15, ratio)), 3)
            task.meta["current_site"] = site
            task.progress_message = (
                f"正在采集任务「{task_name}」：{site}"
                f"（已完成 {completed}/{len(targets)} 个站点，累计抓取 {crawled_acc} 条）"
            )
        elif ev_type == "source_done":
            completed = int(ev.get("completed") or 0)
            crawled_cnt = int(ev.get("crawled_count") or 0)
            saved_cnt = int(ev.get("saved_count") or 0)
            crawled_acc += crawled_cnt
            saved_acc += saved_cnt
            ratio = 0.15 + 0.70 * (min(completed, total_sources) / total_sources)
            task.progress = round(min(0.85, max(0.15, ratio)), 3)
            task.meta.update({
                "completed_sources": completed,
                "crawled_count": crawled_acc,
                "saved_count": saved_acc,
            })
            task.progress_message = (
                f"正在采集任务「{task_name}」：已完成 {completed}/{len(targets)} 个站点"
                f"（累计抓取 {crawled_acc} 条）"
            )

    req = DirectCrawlRequest(
        source_ids=list(sites or []),
        biz_nets=list(biz_nets or []),
        keywords=keywords or "",
        exclude_keywords=exclude_keywords or "",
        must_contain_keywords=must_contain_keywords or "",
        lookback_hours=lookback_hours or 72,
        max_pages=max_pages or 2,
        pace="fast",
        task_id=monitor_task_id,
        strict_filter=True,
    )

    task.progress = 0.15
    task.progress_message = f"正在采集任务「{task_name}」：已完成 0/{len(targets)} 个站点（累计抓取 0 条）"

    report = await _run_incremental_crawl(
        req=req,
        used_task_id=monitor_task_id,
        owner_user_id=owner_user_id,
        existing_fps=existing_fps,
        on_event=_on_event,
        cancel_event=task.cancel_event,
    )

    if task.cancel_event.is_set():
        raise asyncio.CancelledError()

    task.progress = 0.92
    task.progress_message = f"正在过滤与保存任务「{task_name}」的新增标讯..."
    await asyncio.sleep(0)

    total_crawled = int(report.get("total_crawled") or crawled_acc)
    saved_count = int(report.get("saved_count") or saved_acc)
    crawl_ok = report.get("success") is not False
    crawl_error = report.get("error") if not crawl_ok else None
    task.meta.update({
        "completed_sources": len(targets),
        "crawled_count": total_crawled,
        "saved_count": saved_count,
    })
    task.progress = 1.0
    task.progress_message = (
        f"任务「{task_name}」采集完成：扫描 {total_crawled} 条，新增入库 {saved_count} 条"
        if crawl_ok
        else f"任务「{task_name}」采集失败：{crawl_error or '全部采集源均不可达'}"
    )
    response_data = {
        "task_id": monitor_task_id,
        "total_crawled": total_crawled,
        "after_filter": int(report.get("after_filter") or 0),
        "keyword_matched_count": int(report.get("keyword_matched_count") or 0),
        "duplicates_skipped": int(report.get("duplicates_skipped") or 0),
        "sources_used": report.get("sources_used") or targets,
        "results": report.get("results") or [],
        "blocked_sites": report.get("blocked_sites") or [],
        "manual_portal_sites": report.get("manual_portal_sites") or [],
        "errors": report.get("errors") or [],
        "saved_count": saved_count,
        "crawled_at": report.get("crawled_at"),
    }
    return {
        "success": crawl_ok,
        "data": response_data,
        "error": crawl_error,
    }


@router.post("/tasks/{task_id}/run")
async def run_monitor_task(
    task_id: str,
    async_mode: bool = Query(False),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    result = await db.execute(
        select(MonitoringTask).where(MonitoringTask.id == task_id)
    )
    task = result.scalar_one_or_none()
    if not task:
        raise HTTPException(status_code=404, detail="监控任务不存在")

    if async_mode:
        uid = str(current_user.id)
        existing = _find_active_monitor_bg_task(None, "news_task_run", task_id)
        if existing is not None:
            return {
                "task_id": existing.task_id,
                "task_type": existing.task_type,
                "status": existing.status.value,
                "already_running": True,
            }

        task_name = task.name or "监控任务"
        sites_snap = list(task.sites or [])
        biz_nets_snap = list(task.biz_nets or [])
        keywords_snap = task.keywords or ""
        exclude_snap = task.exclude_keywords or ""
        must_contain_snap = task.must_contain_keywords or ""
        lookback_snap = int(task.lookback_hours or 72)
        max_pages_snap = int(task.max_pages or 2)

        tm = TaskManager.instance()
        bg_task = await tm.submit(
            "news_task_run",
            _do_monitor_task_run,
            monitor_task_id=task_id,
            task_name=task_name,
            owner_user_id=uid,
            keywords=keywords_snap,
            exclude_keywords=exclude_snap,
            must_contain_keywords=must_contain_snap,
            sites=sites_snap,
            biz_nets=biz_nets_snap,
            lookback_hours=lookback_snap,
            max_pages=max_pages_snap,
            pass_task=True,
            owner_id=None,
            project_id=None,
            meta={
                "monitor_task_id": task_id,
                "task_name": task_name,
                "triggered_by": uid,
            },
        )
        return {
            "task_id": bg_task.task_id,
            "task_type": bg_task.task_type,
            "status": bg_task.status.value,
            "already_running": False,
        }

    from services.news.skills.news_crawler_skill import (
        NewsCrawlerSkill,
        summarize_all_sources_failure,
    )

    existing_fps = await _get_global_fingerprints(db)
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
    if response_data is not None:
        for key in ("blocked_sites", "errors", "manual_portal_sites"):
            if key in response_data:
                response_data[key] = _ensure_site_home_urls(response_data.get(key))

    all_failed_err = (
        summarize_all_sources_failure(response_data)
        if skill_result.success and response_data is not None
        else None
    )
    effective_success = bool(skill_result.success and all_failed_err is None)
    effective_error = skill_result.error if not skill_result.success else all_failed_err

    if effective_success:
        record_task_success(task, datetime.now())
        items = (response_data or {}).get("results", [])
        saved_count = await _save_crawl_results(db, task_id, items)
        await db.flush()
        if response_data is None:
            response_data = {}
        response_data["saved_count"] = saved_count

    return {
        "success": effective_success,
        "data": response_data,
        "error": effective_error,
    }


def _apply_ai_scores_to_rows(
    candidates: list[CrawlResult],
    skill_items: list[dict[str, Any]],
    filtered_items: list[dict[str, Any]],
    threshold: float,
) -> tuple[int, list[CrawlResult]]:
    """将 AISemanticFilterSkill 评分结果（含命中与未命中项）回写至数据库 ORM 行。"""
    row_by_id: dict[str, CrawlResult] = {str(r.id): r for r in candidates}
    row_by_url: dict[str, CrawlResult] = {r.url: r for r in candidates if r.url}
    row_by_title: dict[str, CrawlResult] = {r.title: r for r in candidates if r.title}

    scored_map: dict[str, tuple[float, str]] = {}
    filtered_row_ids: set[str] = set()

    def _resolve_row(item: dict[str, Any]) -> CrawlResult | None:
        rid = str(item.get("id") or "")
        if rid and rid in row_by_id:
            return row_by_id[rid]
        u = str(item.get("url") or "")
        if u and u in row_by_url:
            return row_by_url[u]
        t = str(item.get("title") or "")
        if t and t in row_by_title:
            return row_by_title[t]
        return None

    for item in skill_items:
        if "relevance_score" not in item and "relevance_reason" not in item:
            continue
        row = _resolve_row(item)
        if row is None:
            continue
        score = float(item.get("relevance_score") or 0.0)
        reason = str(
            item.get("relevance_reason")
            or ((item.get("extra_meta") or {}).get("relevance_reason") if isinstance(item.get("extra_meta"), dict) else "")
            or ""
        ).strip()
        scored_map[str(row.id)] = (score, reason)

    for item in filtered_items or []:
        row = _resolve_row(item)
        if row is None:
            continue
        rid = str(row.id)
        filtered_row_ids.add(rid)
        if "relevance_score" in item or "relevance_reason" in item or rid not in scored_map:
            score = float(item.get("relevance_score") if item.get("relevance_score") is not None else threshold)
            reason = str(
                item.get("relevance_reason")
                or ((item.get("extra_meta") or {}).get("relevance_reason") if isinstance(item.get("extra_meta"), dict) else "")
                or ""
            ).strip()
            scored_map[rid] = (score, reason)

    now_iso = datetime.now().isoformat(timespec="seconds")
    updated_count = 0
    matched_rows: list[CrawlResult] = []
    matched_ids: set[str] = set()

    for row in candidates:
        rid = str(row.id)
        if rid not in scored_map:
            continue
        score, reason = scored_map[rid]
        row.relevance_score = round(max(0.0, min(score, 1.0)), 4)
        row.hot_score = round(float(row.keyword_score or 0.0) * 0.4 + row.relevance_score * 0.6, 4)
        row.is_hot = row.hot_score >= 0.5

        new_meta = dict(row.extra_meta) if isinstance(row.extra_meta, dict) else {}
        if reason:
            new_meta["relevance_reason"] = reason
        new_meta["ai_picked_at"] = now_iso
        row.extra_meta = new_meta
        updated_count += 1

        if row.relevance_score >= threshold or rid in filtered_row_ids:
            if (row.category or "general") == "general":
                row.category = "business"
            if rid not in matched_ids:
                matched_ids.add(rid)
                matched_rows.append(row)

    matched_rows.sort(
        key=lambda r: (
            float(r.relevance_score or 0.0),
            r.pub_date or "",
            r.created_at or datetime.min,
        ),
        reverse=True,
    )
    return updated_count, matched_rows


async def _do_monitor_semantic_filter(
    task: AsyncTask,
    *,
    monitor_task_id: str,
    task_name: str,
    owner_user_id: str,
    company_profile: str,
    threshold: float,
    keywords: str,
    exclude_keywords: str,
    must_contain_keywords: str,
    sites: list[str],
    biz_nets: list[str],
    lookback_hours: int,
    max_pages: int,
) -> dict[str, Any]:
    """监控任务「AI 语义过滤」后台执行体：独立会话、分批 LLM 评分、批次间取消与精确进度。"""
    from services.news.skills.news_crawler_skill import (
        AISemanticFilterSkill,
        NewsCrawlerSkill,
    )

    if task.cancel_event.is_set():
        raise asyncio.CancelledError()

    task.progress = 0.08
    task.progress_message = f"正在读取任务「{task_name}」的候选标讯..."
    task.meta.update({
        "monitor_task_id": monitor_task_id,
        "task_name": task_name,
        "threshold": threshold,
        "total_evaluated": 0,
        "evaluated_count": 0,
        "matched_count": 0,
    })
    await asyncio.sleep(0)

    # 短只读事务：先读候选标讯快照并释放会话，避免跨 LLM 慢调用持有 SQLite 连接
    async with async_session()() as read_db:
        existing_rows = (
            await read_db.execute(
                select(CrawlResult)
                .where(CrawlResult.task_id == monitor_task_id)
                .order_by(CrawlResult.created_at.desc())
                .limit(50)
            )
        ).scalars().all()
        candidate_ids = [str(r.id) for r in existing_rows]
        skill_items = [
            {
                "id": str(r.id),
                "title": r.title or "",
                "url": r.url or "",
                "purchaser": clean_masked_field(r.purchaser),
                "budget": r.budget or "",
                "area": r.area or "全国",
                "content": r.content or "",
                "extra_meta": dict(r.extra_meta) if isinstance(r.extra_meta, dict) else {},
            }
            for r in existing_rows
        ]

    if task.cancel_event.is_set():
        raise asyncio.CancelledError()

    gateway = _get_news_llm_gateway()
    filter_skill = AISemanticFilterSkill()
    from_cache = True

    if not skill_items:
        from_cache = False
        task.progress = 0.15
        task.progress_message = f"任务「{task_name}」暂无本地标讯，正在先行采集最新公告..."
        crawler_skill = NewsCrawlerSkill()
        crawl_ctx = SkillContext(
            project_id="",
            db=None,
            llm=gateway,
            parameters={
                "task_id": monitor_task_id,
                "keywords": keywords,
                "exclude_keywords": exclude_keywords,
                "must_contain_keywords": must_contain_keywords,
                "sites": sites,
                "biz_nets": biz_nets,
                "lookback_hours": lookback_hours or 72,
                "max_pages": max_pages or 2,
            },
        )
        crawl_result = await crawler_skill.safe_execute(crawl_ctx)
        if task.cancel_event.is_set():
            raise asyncio.CancelledError()
        if not crawl_result.success:
            return {
                "success": False,
                "data": None,
                "error": crawl_result.error or "采集任务标讯失败",
            }
        skill_items = list((crawl_result.data or {}).get("results") or [])
        if not skill_items:
            task.progress = 1.0
            task.progress_message = f"任务「{task_name}」暂无可评估标讯"
            return {
                "success": True,
                "data": {
                    "filtered": [],
                    "total_evaluated": 0,
                    "total": 0,
                    "relevant": 0,
                    "threshold": threshold,
                    "saved_count": 0,
                    "from_cache": False,
                },
                "error": None,
            }

    total_evaluated = len(skill_items)
    batch_size = 10
    batches = [skill_items[i : i + batch_size] for i in range(0, total_evaluated, batch_size)]
    all_filtered: list[dict[str, Any]] = []
    evaluated_so_far = 0
    failed_batches = 0
    last_err = ""

    progress_start = 0.15 if from_cache else 0.40
    progress_span = 0.88 - progress_start
    task.meta["total_evaluated"] = total_evaluated
    task.progress = progress_start
    task.progress_message = (
        f"AI 语义评分中（已评估 0/{total_evaluated} 条 · 当前命中 0 条高相关商机）"
    )

    for batch in batches:
        if task.cancel_event.is_set():
            raise asyncio.CancelledError()

        filter_ctx = SkillContext(
            project_id="",
            db=None,
            llm=gateway,
            parameters={
                "items": batch,
                "company_profile": company_profile,
                "threshold": threshold,
            },
        )
        res = await filter_skill.safe_execute(filter_ctx)
        if task.cancel_event.is_set():
            raise asyncio.CancelledError()

        if not res.success:
            failed_batches += 1
            last_err = res.error or "AI 模型调用失败"
        else:
            all_filtered.extend((res.data or {}).get("filtered", []))

        evaluated_so_far += len(batch)
        matched_so_far = len(all_filtered)
        task.meta.update({
            "evaluated_count": evaluated_so_far,
            "matched_count": matched_so_far,
        })
        task.progress = round(
            min(0.88, progress_start + progress_span * (evaluated_so_far / max(1, total_evaluated))),
            3,
        )
        task.progress_message = (
            f"AI 语义评分中（已评估 {evaluated_so_far}/{total_evaluated} 条 · "
            f"当前命中 {matched_so_far} 条高相关商机）"
        )

    if failed_batches == len(batches):
        return {
            "success": False,
            "data": None,
            "error": last_err or "AI 模型调用失败，请检查模型配置",
        }

    if task.cancel_event.is_set():
        raise asyncio.CancelledError()

    task.progress = 0.94
    task.progress_message = f"正在回写任务「{task_name}」的 AI 语义评分结果..."

    async with async_session()() as write_db:
        if from_cache:
            rows_to_update = (
                await write_db.execute(
                    select(CrawlResult).where(CrawlResult.id.in_(candidate_ids))
                )
            ).scalars().all()
            updated_count, matched_rows = _apply_ai_scores_to_rows(
                list(rows_to_update), skill_items, all_filtered, threshold
            )
            await write_db.commit()
            serialized = [_serialize_notice(r, include_full_content=False) for r in matched_rows]
            saved_count = 0
        else:
            saved_count = await _save_crawl_results(write_db, monitor_task_id, all_filtered)
            await write_db.commit()
            persisted = await _resolve_persisted_results(write_db, owner_user_id, all_filtered)
            serialized = persisted if persisted else all_filtered
            updated_count = 0

    task.meta["matched_count"] = len(serialized)
    task.progress = 1.0
    warnings: list[str] = []
    if failed_batches > 0:
        detail = f"（{last_err[:120]}）" if last_err else ""
        warnings.append(
            f"共 {len(batches)} 个 AI 评分批次中有 {failed_batches} 个批次调用失败{detail}，部分标讯未完成打分，结果可能不完整"
        )
    task.progress_message = (
        f"AI 语义过滤完成：已评估 {total_evaluated} 条，命中 {len(serialized)} 条高相关商机"
    )
    return {
        "success": True,
        "data": {
            "filtered": serialized,
            "total_evaluated": total_evaluated,
            "total": total_evaluated,
            "relevant": len(serialized),
            "threshold": threshold,
            "saved_count": saved_count,
            "updated_count": updated_count,
            "from_cache": from_cache,
            "failed_batches": failed_batches,
            "warnings": warnings,
        },
        "warnings": warnings,
        "error": None,
    }


@router.post("/tasks/{task_id}/semantic-filter")
async def semantic_filter_results(
    task_id: str,
    body: SemanticFilterRequest | None = Body(default=None),
    company_profile: str = Query(default=""),
    threshold: float = Query(default=0.6),
    async_mode: bool = Query(False),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    result = await db.execute(
        select(MonitoringTask).where(MonitoringTask.id == task_id)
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

    if async_mode:
        uid = str(current_user.id)
        clamped_threshold = max(0.0, min(float(eff_threshold if eff_threshold is not None else 0.6), 1.0))
        existing = _find_active_monitor_bg_task(uid, "news_semantic_filter", task_id)
        if existing is not None:
            return {
                "task_id": existing.task_id,
                "task_type": existing.task_type,
                "status": existing.status.value,
                "already_running": True,
            }

        task_name = task.name or "监控任务"
        sites_snap = list(task.sites or [])
        biz_nets_snap = list(task.biz_nets or [])
        keywords_snap = task.keywords or ""
        exclude_snap = task.exclude_keywords or ""
        must_contain_snap = task.must_contain_keywords or ""
        lookback_snap = int(task.lookback_hours or 72)
        max_pages_snap = int(task.max_pages or 2)

        tm = TaskManager.instance()
        bg_task = await tm.submit(
            "news_semantic_filter",
            _do_monitor_semantic_filter,
            monitor_task_id=task_id,
            task_name=task_name,
            owner_user_id=uid,
            company_profile=(eff_profile or "").strip(),
            threshold=clamped_threshold,
            keywords=keywords_snap,
            exclude_keywords=exclude_snap,
            must_contain_keywords=must_contain_snap,
            sites=sites_snap,
            biz_nets=biz_nets_snap,
            lookback_hours=lookback_snap,
            max_pages=max_pages_snap,
            pass_task=True,
            owner_id=uid,
            project_id=None,
            meta={
                "monitor_task_id": task_id,
                "task_name": task_name,
                "threshold": clamped_threshold,
            },
        )
        return {
            "task_id": bg_task.task_id,
            "task_type": bg_task.task_type,
            "status": bg_task.status.value,
            "already_running": False,
        }

    from services.news.skills.news_crawler_skill import (
        AISemanticFilterSkill,
        NewsCrawlerSkill,
    )

    gateway = _get_news_llm_gateway()

    # 优先对数据库该任务已有标讯（最近 50 条）直接做 AI 语义评分，避免重复爬取外网
    existing_rows = (
        await db.execute(
            select(CrawlResult)
            .where(CrawlResult.task_id == task_id)
            .order_by(CrawlResult.created_at.desc())
            .limit(50)
        )
    ).scalars().all()

    if existing_rows:
        skill_items = [
            {
                "id": str(r.id),
                "title": r.title or "",
                "url": r.url or "",
                "purchaser": clean_masked_field(r.purchaser),
                "budget": r.budget or "",
                "area": r.area or "全国",
                "content": r.content or "",
                "extra_meta": dict(r.extra_meta) if isinstance(r.extra_meta, dict) else {},
            }
            for r in existing_rows
        ]
        filter_skill = AISemanticFilterSkill()
        filter_ctx = SkillContext(
            project_id="",
            db=db,
            llm=gateway,
            parameters={
                "items": skill_items,
                "company_profile": eff_profile,
                "threshold": eff_threshold,
            },
        )
        filter_result = await filter_skill.safe_execute(filter_ctx)
        if not filter_result.success:
            return {"success": False, "data": None, "error": filter_result.error}

        raw_data = dict(filter_result.data or {})
        filtered_items = raw_data.get("filtered", [])
        updated_count, matched_rows = _apply_ai_scores_to_rows(
            existing_rows, skill_items, filtered_items, float(eff_threshold)
        )
        await db.flush()
        raw_data["filtered"] = [_serialize_notice(r, include_full_content=False) for r in matched_rows]
        raw_data["relevant"] = len(matched_rows)
        raw_data["total"] = len(existing_rows)
        raw_data["saved_count"] = 0
        raw_data["updated_count"] = updated_count
        raw_data["from_cache"] = True
        return {"success": True, "data": raw_data, "error": None}

    # 仅当该任务库内尚无任何记录时才执行一次爬取
    crawler_skill = NewsCrawlerSkill()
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
        response_data["from_cache"] = False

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
    _ = current_user
    task_result = await db.execute(
        select(MonitoringTask).where(MonitoringTask.id == task_id)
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
                "content": strip_page_noise(r.content)[:200],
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
    _ = current_user
    today_start = datetime.combine(date.today(), datetime.min.time())

    base_conditions: list[Any] = [CrawlResult.created_at >= today_start]
    filtered_conditions = list(base_conditions)
    if category == "hot":
        filtered_conditions.append(CrawlResult.category == "hot")
    elif category == "business":
        filtered_conditions.append(CrawlResult.category == "business")

    count_result = await db.execute(
        select(func.count(CrawlResult.id)).where(and_(*filtered_conditions))
    )
    total = count_result.scalar() or 0

    result = await db.execute(
        select(CrawlResult)
        .where(and_(*filtered_conditions))
        .order_by(CrawlResult.hot_score.desc(), CrawlResult.created_at.desc())
        .limit(limit)
    )
    items = result.scalars().all()

    hot_count_result = await db.execute(
        select(func.count(CrawlResult.id)).where(
            and_(*base_conditions, CrawlResult.category == "hot")
        )
    )
    hot_count = hot_count_result.scalar() or 0

    biz_count_result = await db.execute(
        select(func.count(CrawlResult.id)).where(
            and_(*base_conditions, CrawlResult.category == "business")
        )
    )
    biz_count = biz_count_result.scalar() or 0

    # total 按当前分类过滤；all_count 为今日入库总数，供「全部」计数使用
    if category in ("hot", "business"):
        all_count_result = await db.execute(
            select(func.count(CrawlResult.id)).where(and_(*base_conditions))
        )
        all_count = all_count_result.scalar() or 0
    else:
        all_count = total

    return {
        "date": date.today().isoformat(),
        "total": total,
        "all_count": all_count,
        "hot_count": hot_count,
        "business_count": biz_count,
        "category": category,
        "items": [
            {
                **_serialize_notice(r, include_full_content=False),
                "content": strip_page_noise(r.content)[:300],
            }
            for r in items
        ],
    }


async def _do_refresh_hot_task(
    task: AsyncTask,
    *,
    current_user_id: str,
    can_manage_all: bool = True,
) -> dict[str, Any]:
    """刷新今日热点/商机后台执行体：全员共享全部启用监控任务，按源平滑进度回写与快速取消。"""
    _ = (current_user_id, can_manage_all)
    if task.cancel_event.is_set():
        raise asyncio.CancelledError()

    task.progress = 0.08
    task.progress_message = "正在加载已启用的监控任务与热点采集源..."
    task.meta.update({
        "label": "刷新今日热点商机",
        "total_sources": 0,
        "completed_sources": 0,
        "tasks_count": 0,
        "items_count": 0,
    })
    await asyncio.sleep(0)

    async with async_session()() as read_db:
        stmt = select(MonitoringTask).where(
            MonitoringTask.enabled == True,
            MonitoringTask.name != DEFAULT_DIRECT_TASK_NAME,
        )
        rows = (await read_db.execute(stmt)).scalars().all()
        task_snapshots = [
            {
                "id": str(t.id),
                "user_id": str(t.user_id),
                "name": t.name or "监控任务",
                "keywords": t.keywords or "",
                "exclude_keywords": t.exclude_keywords or "",
                "must_contain_keywords": t.must_contain_keywords or "",
                "sites": list(t.sites or []),
                "biz_nets": list(t.biz_nets or []),
                "lookback_hours": int(t.lookback_hours or 72),
                "max_pages": int(t.max_pages or 2),
            }
            for t in rows
        ]

    if task.cancel_event.is_set():
        raise asyncio.CancelledError()

    if not task_snapshots:
        task.progress = 1.0
        task.progress_message = "没有启用的监控任务"
        return {
            "success": True,
            "message": "没有启用的监控任务",
            "tasks_count": 0,
            "items_count": 0,
        }

    targets_per_task = [
        _resolve_crawl_targets(
            snap["sites"],
            snap["biz_nets"],
            keywords=snap["keywords"],
            must_contain_keywords=snap["must_contain_keywords"],
        )
        for snap in task_snapshots
    ]
    grand_total_sources = max(1, sum(len(t) for t in targets_per_task))
    global_completed_sources = 0
    total_new = 0
    failed_tasks = 0
    last_error = ""

    task.meta.update({
        "total_sources": grand_total_sources,
        "completed_sources": 0,
        "tasks_count": len(task_snapshots),
        "items_count": 0,
    })
    task.progress = 0.15
    task.progress_message = f"正在刷新今日热点源 (0/{grand_total_sources})..."

    for snap in task_snapshots:
        if task.cancel_event.is_set():
            raise asyncio.CancelledError()

        try:
            async with async_session()() as fp_db:
                existing_fps = await _get_global_fingerprints(fp_db)

            if task.cancel_event.is_set():
                raise asyncio.CancelledError()

            async def _on_event(ev: dict[str, Any]) -> None:
                nonlocal global_completed_sources, total_new
                if task.cancel_event.is_set():
                    return
                ev_type = ev.get("type")
                if ev_type == "source_start":
                    site = str(ev.get("site") or "")
                    task.meta["current_site"] = site
                    task.progress_message = (
                        f"正在刷新今日热点源 ({global_completed_sources}/{grand_total_sources})：{site}..."
                    )
                elif ev_type == "source_done":
                    global_completed_sources += 1
                    saved_cnt = int(ev.get("saved_count") or 0)
                    total_new += saved_cnt
                    ratio = 0.15 + 0.70 * (min(global_completed_sources, grand_total_sources) / grand_total_sources)
                    task.progress = round(min(0.85, max(0.15, ratio)), 3)
                    task.meta.update({
                        "completed_sources": global_completed_sources,
                        "items_count": total_new,
                    })
                    task.progress_message = (
                        f"正在刷新今日热点源 ({global_completed_sources}/{grand_total_sources})..."
                    )

            req = DirectCrawlRequest(
                source_ids=snap["sites"],
                biz_nets=snap["biz_nets"],
                keywords=snap["keywords"],
                exclude_keywords=snap["exclude_keywords"],
                must_contain_keywords=snap["must_contain_keywords"],
                lookback_hours=snap["lookback_hours"],
                max_pages=snap["max_pages"],
                pace="fast",
                task_id=snap["id"],
                strict_filter=True,
            )
            report = await _run_incremental_crawl(
                req=req,
                used_task_id=snap["id"],
                owner_user_id=snap["user_id"],
                existing_fps=existing_fps,
                on_event=_on_event,
                cancel_event=task.cancel_event,
            )
            if isinstance(report, dict) and report.get("success") is False and not report.get("cancelled"):
                failed_tasks += 1
                last_error = str(report.get("error") or "全部采集源均失败")
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            failed_tasks += 1
            last_error = str(exc) or exc.__class__.__name__
            logger.warning("后台刷新热点任务 %s 失败: %s", snap["id"], exc)
            continue

    if task.cancel_event.is_set():
        raise asyncio.CancelledError()

    task.progress = 0.94
    task.progress_message = "正在整理今日热点与商机列表..."
    await asyncio.sleep(0)

    all_failed = failed_tasks >= len(task_snapshots) and total_new == 0
    task.meta.update({
        "completed_sources": grand_total_sources,
        "items_count": total_new,
    })
    task.progress = 1.0
    task.progress_message = (
        f"刷新今日热点失败：{last_error or '全部监控任务采集源均不可达'}"
        if all_failed
        else f"已刷新 {len(task_snapshots)} 个监控任务，新增 {total_new} 条热点商机"
    )
    return {
        "success": not all_failed,
        "message": (
            f"刷新今日热点失败：{last_error or '全部监控任务采集源均不可达'}"
            if all_failed
            else f"已刷新 {len(task_snapshots)} 个监控任务，新增 {total_new} 条结果"
        ),
        "error": last_error if all_failed else None,
        "tasks_count": len(task_snapshots),
        "failed_tasks": failed_tasks,
        "items_count": total_new,
    }


@router.post("/refresh-hot")
async def refresh_today_hot(
    async_mode: bool = Query(False),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    if async_mode:
        uid = str(current_user.id)
        tm = TaskManager.instance()
        # 全员共享热点刷新任务：按 task_types 全局防重入复用，并以 owner_id=None 提交使任意成员轮询进度均不触发 403
        existing = tm.get_active_task(
            task_types={"news_refresh_hot"},
            projectless_only=True,
        )
        if existing is not None:
            return {
                "task_id": existing.task_id,
                "task_type": existing.task_type,
                "status": existing.status.value,
                "already_running": True,
            }

        bg_task = await tm.submit(
            "news_refresh_hot",
            _do_refresh_hot_task,
            current_user_id=uid,
            can_manage_all=True,
            pass_task=True,
            owner_id=None,
            project_id=None,
            meta={"label": "刷新今日热点商机", "triggered_by": uid},
        )
        return {
            "task_id": bg_task.task_id,
            "task_type": bg_task.task_type,
            "status": bg_task.status.value,
            "already_running": False,
        }

    stmt = select(MonitoringTask).where(
        MonitoringTask.enabled == True,
        MonitoringTask.name != DEFAULT_DIRECT_TASK_NAME,
    )

    result = await db.execute(stmt)
    tasks = result.scalars().all()

    if not tasks:
        return {
            "success": True,
            "message": "没有启用的监控任务",
            "tasks_count": 0,
            "items_count": 0,
        }

    from services.news.skills.news_crawler_skill import (
        NewsCrawlerSkill,
        summarize_all_sources_failure,
    )

    gateway = get_llm_gateway()
    total_new = 0
    failed_tasks = 0
    last_error = ""

    for task in tasks:
        try:
            existing_fps = await _get_global_fingerprints(db)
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
            all_failed_err = (
                summarize_all_sources_failure(skill_result.data)
                if skill_result.success and isinstance(skill_result.data, dict)
                else None
            )

            if skill_result.success and all_failed_err is None and skill_result.data is not None:
                items = skill_result.data.get("results", [])
                saved = await _save_crawl_results(db, str(task.id), items)
                total_new += saved
                record_task_success(task, datetime.now())
            else:
                failed_tasks += 1
                last_error = skill_result.error or all_failed_err or "全部采集源均失败"
        except Exception as exc:
            failed_tasks += 1
            last_error = str(exc) or exc.__class__.__name__
            logger.warning("刷新热点任务 %s 失败: %s", task.id, exc)
            continue

    await db.flush()
    all_failed = failed_tasks >= len(tasks) and total_new == 0

    return {
        "success": not all_failed,
        "message": (
            f"刷新今日热点失败：{last_error or '全部监控任务采集源均不可达'}"
            if all_failed
            else f"已刷新 {len(tasks)} 个监控任务，新增 {total_new} 条结果"
        ),
        "error": last_error if all_failed else None,
        "tasks_count": len(tasks),
        "failed_tasks": failed_tasks,
        "items_count": total_new,
    }


# ==================== 六张网源头目录、熔断控制与定向直采 ====================


@router.get("/catalog")
async def get_tender_catalog():
    return {
        "nets": list_nets(),
        "regions": list_regions(),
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
    owner_user_id: str | None,
    items: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """按全库共享池查回本次采集项对应的数据库 CrawlResult 记录并序列化（含真实 DB id）。"""
    _ = owner_user_id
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
            .where(or_(*lookup_conds))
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


@router.get("/scheduler/status")
async def get_scheduler_status(
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    _ = current_user
    from services.news.scheduler import get_news_scheduler

    st = get_news_scheduler().status()
    count_stmt = select(func.count(MonitoringTask.id)).where(
        MonitoringTask.enabled == True,
        MonitoringTask.name != DEFAULT_DIRECT_TASK_NAME,
    )
    active_count = (await db.execute(count_stmt)).scalar() or 0
    return {
        "running": bool(st["running"]),
        "last_tick_at": st["last_tick_at"],
        "active_tasks_count": int(active_count),
    }


async def _run_incremental_crawl(
    *,
    req: DirectCrawlRequest,
    used_task_id: str,
    owner_user_id: str,
    existing_fps: set[str],
    on_event: Any = None,
    cancel_event: asyncio.Event | None = None,
) -> dict[str, Any]:
    """按源并发采集并在每个源完成后立即增量落库，避免中断或断连导致已采数据丢失。"""
    from services.news.skills.news_crawler_skill import (
        NewsCrawlerSkill,
        summarize_all_sources_failure,
    )

    targets = _resolve_crawl_targets(
        req.source_ids,
        req.biz_nets,
        regions=req.regions,
        keywords=req.keywords,
        must_contain_keywords=req.must_contain_keywords,
    )
    total_sources = len(targets)
    lookback_hours = max(1, min(int(req.lookback_hours or 72), 24 * 90))
    max_pages = max(1, min(int(req.max_pages or 2), 10))
    pace = req.pace or "fast"
    strict_filter = bool(req.strict_filter)
    gateway = _get_news_llm_gateway()
    skill = NewsCrawlerSkill()

    sem = asyncio.Semaphore(4)
    save_lock = asyncio.Lock()
    state_lock = asyncio.Lock()

    seen_fps: set[str] = set(existing_fps)
    completed_count = 0
    total_saved = 0
    total_crawled = 0
    total_after_filter = 0
    total_keyword_matched = 0
    total_duplicates = 0
    all_filtered_items: list[dict[str, Any]] = []
    sources_used: list[str] = []
    blocked_sites: list[dict[str, Any]] = []
    manual_portal_sites: list[dict[str, Any]] = []
    errors: list[dict[str, Any]] = []

    async def _emit(payload: dict[str, Any]) -> None:
        if on_event is None:
            return
        try:
            res = on_event(payload)
            if asyncio.iscoroutine(res):
                await res
        except Exception as exc:
            logger.debug("增量采集进度回调忽略异常: %s", exc)

    async def _crawl_one_target(target: str) -> dict[str, Any]:
        nonlocal completed_count, total_saved, total_crawled, total_after_filter
        nonlocal total_keyword_matched, total_duplicates

        if cancel_event is not None and cancel_event.is_set():
            return {"cancelled": True}

        spec = resolve_source_by_url_or_id(target)
        default_source_id = spec.id if spec else "custom"
        default_site = spec.name if spec else target
        default_home = (spec.home_url or spec.origin) if spec else target

        async with sem:
            if cancel_event is not None and cancel_event.is_set():
                return {"cancelled": True}

            emitted_start = False
            captured_done: dict[str, Any] | None = None

            async def _on_single_progress(ev: dict[str, Any]) -> None:
                nonlocal emitted_start, captured_done
                if not isinstance(ev, dict):
                    return
                ev_type = ev.get("type")
                if ev_type == "source_start":
                    emitted_start = True
                    await _emit({
                        **ev,
                        "completed": completed_count,
                        "total_sources": total_sources,
                    })
                elif ev_type == "source_done":
                    captured_done = dict(ev)

            ctx = SkillContext(
                project_id="",
                db=None,
                llm=gateway,
                parameters={
                    "task_id": used_task_id,
                    "sites": [target],
                    "biz_nets": [],
                    "channels": req.channels,
                    "keywords": req.keywords,
                    "exclude_keywords": req.exclude_keywords,
                    "must_contain_keywords": req.must_contain_keywords,
                    "lookback_hours": lookback_hours,
                    "max_pages": max_pages,
                    "pace": pace,
                    "strict_filter": strict_filter,
                    "concurrency": 1,
                    "progress_callback": _on_single_progress,
                    "existing_fingerprints": set(seen_fps),
                },
            )

            batch_saved = 0
            source_data: dict[str, Any] = {}
            source_error_text = ""

            try:
                skill_result = await skill.safe_execute(ctx)
                if not emitted_start:
                    emitted_start = True
                    await _emit({
                        "type": "source_start",
                        "source_id": default_source_id,
                        "site": default_site,
                        "completed": completed_count,
                        "total_sources": total_sources,
                    })

                if not skill_result.success:
                    source_error_text = skill_result.error or "采集失败"
                    raw_err_data = dict(skill_result.data or {}) if isinstance(skill_result.data, dict) else {}
                    existing_errors = list(raw_err_data.get("errors") or [])
                    existing_blocked = list(raw_err_data.get("blocked_sites") or [])
                    if not existing_errors and not existing_blocked:
                        existing_errors = [{
                            "source_id": default_source_id,
                            "site": default_site,
                            "home_url": default_home,
                            "error": source_error_text,
                        }]
                    source_data = {
                        "total_crawled": int(raw_err_data.get("total_crawled") or 0),
                        "after_filter": int(raw_err_data.get("after_filter") or 0),
                        "keyword_matched_count": int(raw_err_data.get("keyword_matched_count") or 0),
                        "duplicates_skipped": int(raw_err_data.get("duplicates_skipped") or 0),
                        "sources_used": list(raw_err_data.get("sources_used") or [target]),
                        "results": list(raw_err_data.get("results") or []),
                        "blocked_sites": existing_blocked,
                        "manual_portal_sites": list(raw_err_data.get("manual_portal_sites") or []),
                        "errors": existing_errors,
                    }
                else:
                    source_data = dict(skill_result.data or {})
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                source_error_text = str(exc) or "采集异常"
                if not emitted_start:
                    emitted_start = True
                    await _emit({
                        "type": "source_start",
                        "source_id": default_source_id,
                        "site": default_site,
                        "completed": completed_count,
                        "total_sources": total_sources,
                    })
                source_data = {
                    "total_crawled": 0,
                    "after_filter": 0,
                    "keyword_matched_count": 0,
                    "duplicates_skipped": 0,
                    "sources_used": [target],
                    "results": [],
                    "blocked_sites": [],
                    "manual_portal_sites": [],
                    "errors": [{
                        "source_id": default_source_id,
                        "site": default_site,
                        "home_url": default_home,
                        "error": source_error_text,
                    }],
                }

            raw_items = list(source_data.get("results") or [])
            deduped_items: list[dict[str, Any]] = []
            cross_dup_count = 0

            async with state_lock:
                for item in raw_items:
                    fp = str(item.get("content_id") or "") or content_id(str(item.get("title") or ""))
                    if fp and fp in seen_fps:
                        cross_dup_count += 1
                        continue
                    if fp:
                        seen_fps.add(fp)
                    deduped_items.append(item)

            if deduped_items:
                async with save_lock:
                    session_factory = async_session()
                    async with session_factory() as save_db:
                        batch_saved = await _save_crawl_results(save_db, used_task_id, deduped_items)
                        await save_db.commit()

            async with state_lock:
                completed_count += 1
                cur_completed = completed_count
                total_saved += batch_saved
                total_crawled += int(source_data.get("total_crawled") or len(raw_items))
                total_after_filter += len(deduped_items)
                total_keyword_matched += int(source_data.get("keyword_matched_count") or 0)
                total_duplicates += int(source_data.get("duplicates_skipped") or 0) + cross_dup_count
                all_filtered_items.extend(deduped_items)
                for su in source_data.get("sources_used") or [target]:
                    if su not in sources_used:
                        sources_used.append(su)
                blocked_sites.extend(source_data.get("blocked_sites") or [])
                manual_portal_sites.extend(source_data.get("manual_portal_sites") or [])
                errors.extend(source_data.get("errors") or [])

            done_payload: dict[str, Any]
            if captured_done is not None:
                done_msg = str(captured_done.get("message") or "")
                raw_cnt = int(captured_done.get("crawled_count") or 0)
                if captured_done.get("status") == "ok" and raw_cnt > 0 and len(deduped_items) != raw_cnt:
                    if len(deduped_items) > 0:
                        done_msg = f"命中 {len(deduped_items)} 条（扫描 {raw_cnt} 条）"
                    else:
                        done_msg = f"扫描 {raw_cnt} 条，0 条命中关键词"
                done_payload = {
                    **captured_done,
                    "completed": cur_completed,
                    "total_sources": total_sources,
                    "crawled_count": len(deduped_items),
                    "saved_count": batch_saved,
                    "message": done_msg,
                }
            else:
                if source_data.get("blocked_sites"):
                    status_val = "blocked"
                elif source_data.get("manual_portal_sites") and not source_error_text and not source_data.get("errors"):
                    status_val = "manual"
                elif source_error_text or source_data.get("errors"):
                    status_val = "error"
                else:
                    status_val = "ok"
                done_payload = {
                    "type": "source_done",
                    "source_id": default_source_id,
                    "site": default_site,
                    "completed": cur_completed,
                    "total_sources": total_sources,
                    "crawled_count": len(deduped_items),
                    "saved_count": batch_saved,
                    "duplicates": int(source_data.get("duplicates_skipped") or 0) + cross_dup_count,
                    "status": status_val,
                    "message": source_error_text or (f"采集 {len(deduped_items)} 条" if deduped_items else "暂无新公告"),
                }

            await _emit(done_payload)
            return {
                "target": target,
                "saved_count": batch_saved,
                "items_count": len(deduped_items),
            }

    if targets:
        await asyncio.gather(*(_crawl_one_target(t) for t in targets))

    if cancel_event is not None and cancel_event.is_set():
        return {
            "success": False,
            "cancelled": True,
            "task_id": used_task_id,
            "saved_count": total_saved,
            "total_crawled": total_crawled,
            "after_filter": total_after_filter,
            "keyword_matched_count": total_keyword_matched,
            "duplicates_skipped": total_duplicates,
            "sources_used": sources_used or targets,
            "results": [],
            "blocked_sites": _ensure_site_home_urls(blocked_sites),
            "manual_portal_sites": _ensure_site_home_urls(manual_portal_sites),
            "errors": _ensure_site_home_urls(errors),
            "crawled_at": datetime.now().isoformat(),
        }

    ensured_blocked = _ensure_site_home_urls(blocked_sites)
    ensured_manual = _ensure_site_home_urls(manual_portal_sites)
    ensured_errors = _ensure_site_home_urls(errors)
    effective_sources = sources_used or targets
    all_failed_error = summarize_all_sources_failure({
        "total_crawled": total_crawled,
        "duplicates_skipped": total_duplicates,
        "sources_used": effective_sources,
        "blocked_sites": ensured_blocked,
        "manual_portal_sites": ensured_manual,
        "errors": ensured_errors,
    })

    session_factory = async_session()
    async with session_factory() as final_db:
        if all_failed_error is None:
            task_row = (
                await final_db.execute(
                    select(MonitoringTask).where(MonitoringTask.id == used_task_id)
                )
            ).scalar_one_or_none()
            if task_row is not None:
                record_task_success(task_row, datetime.now())
                await final_db.commit()

        persisted_results = await _resolve_persisted_results(final_db, owner_user_id, all_filtered_items)

    return {
        "success": all_failed_error is None,
        "error": all_failed_error,
        "task_id": used_task_id,
        "saved_count": total_saved,
        "total_crawled": total_crawled,
        "after_filter": total_after_filter,
        "keyword_matched_count": total_keyword_matched,
        "duplicates_skipped": total_duplicates,
        "sources_used": effective_sources,
        "results": persisted_results,
        "blocked_sites": ensured_blocked,
        "manual_portal_sites": ensured_manual,
        "errors": ensured_errors,
        "crawled_at": datetime.now().isoformat(),
    }


async def _do_async_crawl(
    task: AsyncTask,
    req: DirectCrawlRequest,
    used_task_id: str,
    owner_user_id: str,
    existing_fps: set[str],
) -> dict[str, Any]:
    """后台异步多源直采任务：每完成一个源增量写库并同步更新 TaskManager 进度与元信息。"""
    targets = _resolve_crawl_targets(
        req.source_ids,
        req.biz_nets,
        regions=req.regions,
        keywords=req.keywords,
        must_contain_keywords=req.must_contain_keywords,
    )
    total_sources = max(1, len(targets))
    source_statuses: list[dict[str, Any]] = []
    crawled_acc = 0
    saved_acc = 0
    dup_acc = 0

    task.progress = 0.02
    task.progress_message = f"正在初始化 {len(targets)} 个招投标源头采集..."
    task.meta.update({
        "total_sources": len(targets),
        "completed_sources": 0,
        "crawled_count": 0,
        "saved_count": 0,
        "duplicates_skipped": 0,
        "current_site": "",
        "source_statuses": [],
    })

    async def _on_event(ev: dict[str, Any]) -> None:
        nonlocal crawled_acc, saved_acc, dup_acc
        ev_type = ev.get("type")
        if ev_type == "source_start":
            site = str(ev.get("site") or "")
            completed = int(ev.get("completed") or 0)
            task.meta["current_site"] = site
            task.meta["completed_sources"] = completed
            task.progress = min(0.95, max(0.02, completed / total_sources))
            task.progress_message = f"正在采集：{site}（已完成 {completed}/{len(targets)} 个源）"
        elif ev_type == "source_done":
            completed = int(ev.get("completed") or 0)
            crawled_cnt = int(ev.get("crawled_count") or 0)
            saved_cnt = int(ev.get("saved_count") or 0)
            dups = int(ev.get("duplicates") or 0)
            crawled_acc += crawled_cnt
            saved_acc += saved_cnt
            dup_acc += dups
            entry = {
                "source_id": str(ev.get("source_id") or ""),
                "site": str(ev.get("site") or ""),
                "status": str(ev.get("status") or "ok"),
                "crawled_count": crawled_cnt,
                "saved_count": saved_cnt,
                "duplicates": dups,
                "message": str(ev.get("message") or ""),
            }
            source_statuses.append(entry)
            task.meta.update({
                "total_sources": len(targets),
                "completed_sources": completed,
                "crawled_count": crawled_acc,
                "saved_count": saved_acc,
                "duplicates_skipped": dup_acc,
                "current_site": entry["site"],
                "source_statuses": list(source_statuses[-30:]),
            })
            task.progress = min(0.98, max(0.05, completed / total_sources))
            task.progress_message = (
                f"已完成 {completed}/{len(targets)} 个源 · "
                f"累计采集 {crawled_acc} 条 / 已入库 {saved_acc} 条"
            )

    report = await _run_incremental_crawl(
        req=req,
        used_task_id=used_task_id,
        owner_user_id=owner_user_id,
        existing_fps=existing_fps,
        on_event=_on_event,
        cancel_event=task.cancel_event,
    )
    task.meta.update({
        "total_sources": len(targets),
        "completed_sources": len(targets),
        "crawled_count": int(report.get("total_crawled") or crawled_acc),
        "saved_count": int(report.get("saved_count") or saved_acc),
        "duplicates_skipped": int(report.get("duplicates_skipped") or dup_acc),
        "source_statuses": list(source_statuses[-30:]),
    })
    task.progress_message = (
        f"采集失败：{report.get('error') or '全部采集源均不可达'}"
        if report.get("success") is False
        else (
            f"采集完成：共采集 {report.get('total_crawled', 0)} 条，"
            f"新增入库 {report.get('saved_count', 0)} 条"
        )
    )
    return report


@router.post("/crawl/async")
async def start_async_direct_crawl(
    req: DirectCrawlRequest,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """后台异步多源定向直采：切走标签页不断连，每源增量写库，支持按用户幂等复用与主动取消。"""
    tm = TaskManager.instance()
    existing = tm.get_active_task(
        owner_id=str(current_user.id),
        task_types={"news_crawl"},
        projectless_only=True,
    )
    if existing is not None:
        return {
            "task_id": existing.task_id,
            "task_type": existing.task_type,
            "status": existing.status.value,
            "already_running": True,
        }

    task_row: MonitoringTask | None = None
    if req.task_id:
        task_stmt = select(MonitoringTask).where(MonitoringTask.id == req.task_id)
        task_row = (await db.execute(task_stmt)).scalar_one_or_none()

    if task_row is None:
        task_row = await _get_or_create_default_task(db, current_user)

    used_task_id = str(task_row.id)
    owner_user_id = str(task_row.user_id)
    existing_fps = await _get_global_fingerprints(db)
    await db.commit()

    targets = _resolve_crawl_targets(
        req.source_ids,
        req.biz_nets,
        regions=req.regions,
        keywords=req.keywords,
        must_contain_keywords=req.must_contain_keywords,
    )
    bg_task = await tm.submit(
        "news_crawl",
        _do_async_crawl,
        req,
        used_task_id,
        owner_user_id,
        existing_fps,
        pass_task=True,
        owner_id=str(current_user.id),
        project_id=None,
        meta={
            "total_sources": len(targets),
            "completed_sources": 0,
            "crawled_count": 0,
            "saved_count": 0,
            "duplicates_skipped": 0,
            "current_site": "",
            "source_statuses": [],
            "keywords": req.keywords or "",
            "monitor_task_id": used_task_id,
        },
    )
    return {
        "task_id": bg_task.task_id,
        "task_type": bg_task.task_type,
        "status": bg_task.status.value,
        "already_running": False,
    }


@router.post("/crawl/stream")
async def stream_direct_crawl_notices(
    req: DirectCrawlRequest,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """SSE 流式定向直采：每源完成后立即增量落库并实时推送进度，断连也不会丢失已采完源的数据。"""
    task: MonitoringTask | None = None
    if req.task_id:
        task_stmt = select(MonitoringTask).where(MonitoringTask.id == req.task_id)
        task = (await db.execute(task_stmt)).scalar_one_or_none()

    if task is None:
        task = await _get_or_create_default_task(db, current_user)

    used_task_id = str(task.id)
    owner_user_id = str(task.user_id)
    existing_fps = await _get_global_fingerprints(db)
    await db.commit()

    total_sources = _estimate_crawl_total_sources(
        req.source_ids,
        req.biz_nets,
        regions=req.regions,
        keywords=req.keywords,
        must_contain_keywords=req.must_contain_keywords,
    )

    async def event_generator():
        yield f"data: {json.dumps({'type': 'init', 'total_sources': total_sources}, ensure_ascii=False)}\n\n"

        queue: asyncio.Queue[dict[str, Any] | None] = asyncio.Queue()

        def _on_progress(event: dict[str, Any]) -> None:
            if isinstance(event, dict):
                queue.put_nowait(dict(event))

        async def _worker() -> None:
            try:
                report = await _run_incremental_crawl(
                    req=req,
                    used_task_id=used_task_id,
                    owner_user_id=owner_user_id,
                    existing_fps=existing_fps,
                    on_event=_on_progress,
                )
                await queue.put({
                    "type": "complete",
                    "data": report,
                })
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                logger.warning("流式采集异常: %s", exc)
                await queue.put({"type": "error", "error": str(exc)})
            finally:
                await queue.put(None)

        worker_task = asyncio.create_task(_worker())
        try:
            while True:
                ev = await queue.get()
                if ev is None:
                    break
                yield f"data: {json.dumps(ev, ensure_ascii=False)}\n\n"
        finally:
            if not worker_task.done():
                worker_task.cancel()
                try:
                    await worker_task
                except (asyncio.CancelledError, Exception):
                    pass

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
        },
    )


@router.post("/crawl")
async def direct_crawl_notices(
    req: DirectCrawlRequest,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    task: MonitoringTask | None = None
    if req.task_id:
        task_stmt = select(MonitoringTask).where(MonitoringTask.id == req.task_id)
        task = (await db.execute(task_stmt)).scalar_one_or_none()

    if task is None:
        task = await _get_or_create_default_task(db, current_user)

    used_task_id = str(task.id)
    existing_fps = await _get_global_fingerprints(db)

    from services.news.skills.news_crawler_skill import (
        NewsCrawlerSkill,
        summarize_all_sources_failure,
    )

    resolved_targets = _resolve_crawl_targets(
        req.source_ids,
        req.biz_nets,
        regions=req.regions,
        keywords=req.keywords,
        must_contain_keywords=req.must_contain_keywords,
    )
    gateway = _get_news_llm_gateway()
    skill = NewsCrawlerSkill()
    ctx = SkillContext(
        project_id="",
        db=db,
        llm=gateway,
        parameters={
            "task_id": used_task_id,
            "sites": resolved_targets,
            "biz_nets": [],
            "channels": req.channels,
            "keywords": req.keywords,
            "exclude_keywords": req.exclude_keywords,
            "must_contain_keywords": req.must_contain_keywords,
            "lookback_hours": max(1, min(int(req.lookback_hours or 72), 24 * 90)),
            "max_pages": max(1, min(int(req.max_pages or 2), 10)),
            "pace": req.pace or "fast",
            "strict_filter": bool(req.strict_filter),
            "concurrency": 4,
            "existing_fingerprints": existing_fps,
        },
    )
    skill_result = await skill.safe_execute(ctx)
    data = dict(skill_result.data or {})
    for key in ("blocked_sites", "errors", "manual_portal_sites"):
        if key in data:
            data[key] = _ensure_site_home_urls(data.get(key))

    all_failed_err = (
        summarize_all_sources_failure(data)
        if skill_result.success and data
        else None
    )
    if not skill_result.success or all_failed_err is not None:
        data.setdefault("results", [])
        return {
            **data,
            "success": False,
            "task_id": used_task_id,
            "saved_count": 0,
            "error": skill_result.error if not skill_result.success else all_failed_err,
        }

    items = data.get("results", [])
    saved_count = await _save_crawl_results(db, used_task_id, items)
    record_task_success(task, datetime.now())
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


async def _query_notices_filtered(
    db: AsyncSession,
    current_user: User,
    *,
    q: str = "",
    biz_net: str = "",
    source_id: str = "",
    notice_type: str = "",
    area: str = "",
    has_annex: bool | None = None,
    category: str = "",
    task_id: str = "",
    only_unexpired: bool = False,
    budget_min: float | None = None,
    budget_max: float | None = None,
    sort_by: str = "pub_date",
    page: int = 1,
    page_size: int = 20,
    max_rows: int | None = None,
) -> tuple[int, list[CrawlResult]]:
    """统一标讯多维筛选、排序与分页查询（全员共享标讯池，供搜索库、AI 智能挑标与 Excel 导出复用）。"""
    _ = current_user
    conditions: list[Any] = []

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
        conditions.append(CrawlResult.area.ilike(f"%{escaped_area}%", escape="\\"))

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

    if conditions:
        where_clause = and_(*conditions)
        count_stmt = count_stmt.where(where_clause)
        query_stmt = query_stmt.where(where_clause)

    sort_key = (sort_by or "pub_date").strip().lower()
    need_python_post = (
        bool(only_unexpired)
        or budget_min is not None
        or budget_max is not None
        or sort_key == "budget_desc"
    )

    if not need_python_post:
        if sort_key == "relevance":
            ordered_stmt = query_stmt.order_by(
                CrawlResult.relevance_score.desc(),
                CrawlResult.pub_date.desc(),
                CrawlResult.created_at.desc(),
            )
        else:
            ordered_stmt = query_stmt.order_by(
                CrawlResult.pub_date.desc(),
                CrawlResult.created_at.desc(),
            )

        if max_rows is not None:
            rows = (await db.execute(ordered_stmt.limit(max_rows))).scalars().all()
            return len(rows), list(rows)

        total = (await db.execute(count_stmt)).scalar() or 0
        offset = (page - 1) * page_size
        rows = (await db.execute(ordered_stmt.offset(offset).limit(page_size))).scalars().all()
        return int(total), list(rows)

    all_rows = list(
        (
            await db.execute(
                query_stmt.order_by(CrawlResult.pub_date.desc(), CrawlResult.created_at.desc())
            )
        ).scalars().all()
    )

    now = datetime.now()
    filtered: list[tuple[CrawlResult, float | None]] = []
    for row in all_rows:
        if only_unexpired:
            end_dt = _parse_end_datetime(row.tender_end_time)
            if end_dt is not None and end_dt < now:
                continue

        b_wan = _extract_row_budget_wan(row)
        if budget_min is not None or budget_max is not None:
            if b_wan is None:
                continue
            if budget_min is not None and b_wan < float(budget_min):
                continue
            if budget_max is not None and b_wan > float(budget_max):
                continue

        filtered.append((row, b_wan))

    if sort_key == "budget_desc":
        filtered.sort(
            key=lambda pair: (
                pair[1] is not None,
                pair[1] if pair[1] is not None else -1.0,
                pair[0].pub_date or "",
                pair[0].created_at or datetime.min,
            ),
            reverse=True,
        )
    elif sort_key == "relevance":
        filtered.sort(
            key=lambda pair: (
                float(pair[0].relevance_score or 0.0),
                pair[0].pub_date or "",
                pair[0].created_at or datetime.min,
            ),
            reverse=True,
        )
    else:
        filtered.sort(
            key=lambda pair: (
                pair[0].pub_date or "",
                pair[0].created_at or datetime.min,
            ),
            reverse=True,
        )

    ordered_rows = [pair[0] for pair in filtered]
    total = len(ordered_rows)
    if max_rows is not None:
        sliced = ordered_rows[:max_rows]
        return len(sliced), sliced

    offset = (page - 1) * page_size
    return total, ordered_rows[offset : offset + page_size]


def _excel_safe(val: Any) -> Any:
    if isinstance(val, str):
        return _EXCEL_ILLEGAL_CHARS_RE.sub("", val)
    return val


def _display_width(text: str) -> int:
    width = 0
    for ch in text:
        width += 2 if ord(ch) > 127 else 1
    return width


def _build_notices_excel_bytes(rows: list[CrawlResult]) -> io.BytesIO:
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Font, PatternFill
    from openpyxl.utils import get_column_letter

    wb = Workbook()
    ws = wb.active
    ws.title = "招投标标讯清单"

    headers = [
        "序号",
        "公告标题",
        "公告类型",
        "所属业务网",
        "来源平台",
        "地区",
        "发布日期",
        "投标截止时间",
        "预算/控制价",
        "折算万元",
        "采购人",
        "代理机构",
        "项目编号",
        "采购方式",
        "联系人及电话",
        "AI匹配分",
        "AI推荐理由",
        "原文链接",
    ]
    ws.append(headers)

    header_font = Font(bold=True, color="FFFFFF")
    header_fill = PatternFill(fill_type="solid", start_color="1E40AF", end_color="1E40AF")
    header_align = Alignment(horizontal="center", vertical="center", wrap_text=True)
    for col_idx in range(1, len(headers) + 1):
        cell = ws.cell(row=1, column=col_idx)
        cell.font = header_font
        cell.fill = header_fill
        cell.alignment = header_align
    ws.row_dimensions[1].height = 26
    ws.freeze_panes = "A2"

    col_widths = [_display_width(h) + 4 for h in headers]

    for idx, r in enumerate(rows, start=1):
        contacts_list = r.contacts if isinstance(r.contacts, list) else []
        contact_parts: list[str] = []
        for c in contacts_list:
            if not isinstance(c, dict):
                continue
            role = str(c.get("role") or "").strip()
            name = str(c.get("name") or "").strip()
            phone = str(c.get("phone") or "").strip()
            seg = name or role
            if role and name and role != name:
                seg = f"{role}:{name}"
            if phone:
                seg = f"{seg}({phone})" if seg else phone
            if seg:
                contact_parts.append(seg)
        contacts_str = "；".join(contact_parts)

        meta = r.extra_meta if isinstance(r.extra_meta, dict) else {}
        budget_wan = _extract_row_budget_wan(r)
        rel_score = float(r.relevance_score or 0.0)
        rel_display = f"{round(rel_score * 100)}%" if rel_score > 0 else ""
        rel_reason = str(meta.get("relevance_reason") or "").strip()

        row_values = [
            idx,
            _excel_safe(clean_inline_text(r.title)),
            _excel_safe(r.notice_type or "招标公告"),
            _excel_safe(r.biz_net or ""),
            _excel_safe(r.source or ""),
            _excel_safe(r.area or "全国"),
            _excel_safe(r.pub_date or ""),
            _excel_safe(r.tender_end_time or ""),
            _excel_safe(r.budget or ""),
            budget_wan if budget_wan is not None else "",
            _excel_safe(clean_masked_field(r.purchaser)),
            _excel_safe(clean_masked_field(r.agency)),
            _excel_safe(r.project_code or ""),
            _excel_safe(r.purchase_method or ""),
            _excel_safe(contacts_str),
            rel_display,
            _excel_safe(rel_reason),
            _excel_safe(r.url or ""),
        ]
        ws.append(row_values)

        for col_i, val in enumerate(row_values):
            val_str = str(val or "")
            sample = val_str[:46]
            w = _display_width(sample) + 3
            if w > col_widths[col_i]:
                col_widths[col_i] = w

    for col_idx, w in enumerate(col_widths, start=1):
        ws.column_dimensions[get_column_letter(col_idx)].width = max(8, min(w, 52))

    buf = io.BytesIO()
    wb.save(buf)
    buf.seek(0)
    return buf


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
    only_unexpired: bool = False,
    budget_min: float | None = None,
    budget_max: float | None = None,
    sort_by: str = "pub_date",
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    total, rows = await _query_notices_filtered(
        db,
        current_user,
        q=q,
        biz_net=biz_net,
        source_id=source_id,
        notice_type=notice_type,
        area=area,
        has_annex=has_annex,
        category=category,
        task_id=task_id,
        only_unexpired=only_unexpired,
        budget_min=budget_min,
        budget_max=budget_max,
        sort_by=sort_by,
        page=page,
        page_size=page_size,
    )

    return {
        "total": total,
        "page": page,
        "page_size": page_size,
        "items": [_serialize_notice(r, include_full_content=False) for r in rows],
    }


async def _do_ai_pick_task(
    task: AsyncTask,
    *,
    body: NoticeAIPickRequest,
    current_user_id: str,
    current_user_role: str,
) -> dict[str, Any]:
    from services.news.skills.news_crawler_skill import AISemanticFilterSkill

    user_actor = SimpleNamespace(id=current_user_id, role=current_user_role)
    company_profile = (body.company_profile or "").strip()
    threshold = max(0.0, min(float(body.threshold if body.threshold is not None else 0.6), 1.0))
    limit = max(1, min(int(body.limit or 30), 60))

    if task.cancel_event.is_set():
        raise asyncio.CancelledError()
    task.progress = 0.12
    task.progress_message = "正在从标讯库筛选候选公告..."
    await asyncio.sleep(0)

    async with async_session()() as bg_db:
        _, candidates = await _query_notices_filtered(
            bg_db,
            user_actor,  # type: ignore[arg-type]
            q=body.q,
            biz_net=body.biz_net,
            source_id=body.source_id,
            notice_type=body.notice_type,
            area=body.area,
            has_annex=body.has_annex,
            task_id=body.task_id,
            only_unexpired=bool(body.only_unexpired),
            budget_min=body.budget_min,
            budget_max=body.budget_max,
            sort_by="pub_date",
            max_rows=limit,
        )

        if not candidates:
            task.progress_message = "当前筛选条件下暂无可评估标讯"
            return {
                "success": True,
                "scanned_count": 0,
                "matched_count": 0,
                "threshold": threshold,
                "items": [],
                "failed_batches": 0,
                "warnings": [],
            }

        skill_items = [
            {
                "id": str(r.id),
                "title": r.title or "",
                "url": r.url or "",
                "purchaser": clean_masked_field(r.purchaser),
                "budget": r.budget or "",
                "area": r.area or "全国",
                "content": r.content or "",
                "extra_meta": dict(r.extra_meta) if isinstance(r.extra_meta, dict) else {},
            }
            for r in candidates
        ]

        gateway = _get_news_llm_gateway()
        filter_skill = AISemanticFilterSkill()
        batch_size = 10
        batches = [skill_items[i : i + batch_size] for i in range(0, len(skill_items), batch_size)]
        total_batches = max(1, len(batches))
        all_filtered: list[dict[str, Any]] = []
        failed_batches = 0
        last_err = ""

        task.meta.update({"scanned_count": len(candidates), "total_batches": total_batches, "completed_batches": 0})
        for b_idx, batch in enumerate(batches, start=1):
            if task.cancel_event.is_set():
                raise asyncio.CancelledError()
            task.progress = round(0.20 + 0.65 * ((b_idx - 1) / total_batches), 3)
            task.progress_message = f"AI 正在评估标讯匹配度（第 {b_idx}/{total_batches} 批，共 {len(candidates)} 条）..."
            filter_ctx = SkillContext(
                project_id="",
                db=bg_db,
                llm=gateway,
                parameters={
                    "items": batch,
                    "company_profile": company_profile,
                    "threshold": threshold,
                },
            )
            res = await filter_skill.safe_execute(filter_ctx)
            if not res.success:
                failed_batches += 1
                last_err = res.error or "AI 模型调用失败"
            else:
                res_data = res.data or {}
                all_filtered.extend(res_data.get("filtered", []))
                sub_failed = int(res_data.get("failed_batches") or 0)
                if sub_failed > 0:
                    failed_batches += sub_failed
                    if res_data.get("warnings"):
                        last_err = str(res_data["warnings"][0])
            task.meta["completed_batches"] = b_idx
            task.progress = round(0.20 + 0.65 * (b_idx / total_batches), 3)

        if failed_batches >= len(batches):
            return {
                "success": False,
                "scanned_count": len(candidates),
                "matched_count": 0,
                "threshold": threshold,
                "items": [],
                "failed_batches": failed_batches,
                "warnings": [],
                "error": last_err or "AI 模型调用失败，请检查模型配置",
            }

        if task.cancel_event.is_set():
            raise asyncio.CancelledError()
        task.progress = 0.92
        task.progress_message = "正在回写匹配评分与推荐理由..."

        _, matched_rows = _apply_ai_scores_to_rows(candidates, skill_items, all_filtered, threshold)
        await bg_db.commit()
        serialized = [_serialize_notice(r, include_full_content=False) for r in matched_rows]

    warnings: list[str] = []
    if failed_batches > 0:
        detail = f"（{last_err[:120]}）" if last_err else ""
        warnings.append(
            f"共 {len(batches)} 个 AI 评分批次中有 {failed_batches} 个批次调用失败{detail}，部分标讯未完成打分，结果可能不完整"
        )

    task.progress_message = f"AI 智能挑标完成：评估 {len(candidates)} 条，命中 {len(serialized)} 条"
    return {
        "success": True,
        "scanned_count": len(candidates),
        "matched_count": len(serialized),
        "threshold": threshold,
        "items": serialized,
        "failed_batches": failed_batches,
        "warnings": warnings,
    }


@router.post("/notices/ai-pick")
async def ai_pick_notices(
    body: NoticeAIPickRequest,
    async_mode: bool = Query(False),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """对本地已入库标讯执行 AI 智能挑标（不重爬外网），回写匹配分与理由并返回高匹配商机。"""
    company_profile = (body.company_profile or "").strip()
    if not company_profile:
        raise HTTPException(status_code=400, detail="请先填写企业业务画像后再执行 AI 智能挑标")

    threshold = max(0.0, min(float(body.threshold if body.threshold is not None else 0.6), 1.0))
    limit = max(1, min(int(body.limit or 30), 60))

    if async_mode:
        uid = str(current_user.id)
        role = str(current_user.role)
        tm = TaskManager.instance()
        existing = tm.get_active_task(owner_id=uid, task_types={"news_ai_pick"}, projectless_only=True)
        if existing is not None:
            return {
                "task_id": existing.task_id,
                "task_type": existing.task_type,
                "status": existing.status.value,
                "already_running": True,
            }
        bg_task = await tm.submit(
            "news_ai_pick",
            _do_ai_pick_task,
            body=body,
            current_user_id=uid,
            current_user_role=role,
            pass_task=True,
            owner_id=uid,
            project_id=None,
            meta={"threshold": threshold, "limit": limit},
        )
        return {
            "task_id": bg_task.task_id,
            "task_type": bg_task.task_type,
            "status": bg_task.status.value,
            "already_running": False,
        }

    _, candidates = await _query_notices_filtered(
        db,
        current_user,
        q=body.q,
        biz_net=body.biz_net,
        source_id=body.source_id,
        notice_type=body.notice_type,
        area=body.area,
        has_annex=body.has_annex,
        task_id=body.task_id,
        only_unexpired=bool(body.only_unexpired),
        budget_min=body.budget_min,
        budget_max=body.budget_max,
        sort_by="pub_date",
        max_rows=limit,
    )

    if not candidates:
        return {
            "success": True,
            "scanned_count": 0,
            "matched_count": 0,
            "threshold": threshold,
            "items": [],
            "failed_batches": 0,
            "warnings": [],
        }

    skill_items = [
        {
            "id": str(r.id),
            "title": r.title or "",
            "url": r.url or "",
            "purchaser": clean_masked_field(r.purchaser),
            "budget": r.budget or "",
            "area": r.area or "全国",
            "content": r.content or "",
            "extra_meta": dict(r.extra_meta) if isinstance(r.extra_meta, dict) else {},
        }
        for r in candidates
    ]

    from services.news.skills.news_crawler_skill import AISemanticFilterSkill

    gateway = _get_news_llm_gateway()
    filter_skill = AISemanticFilterSkill()
    filter_ctx = SkillContext(
        project_id="",
        db=db,
        llm=gateway,
        parameters={
            "items": skill_items,
            "company_profile": company_profile,
            "threshold": threshold,
        },
    )
    filter_result = await filter_skill.safe_execute(filter_ctx)
    if not filter_result.success:
        return {
            "success": False,
            "scanned_count": len(candidates),
            "matched_count": 0,
            "threshold": threshold,
            "items": [],
            "failed_batches": int((filter_result.data or {}).get("failed_batches") or 0),
            "warnings": list((filter_result.data or {}).get("warnings") or filter_result.warnings or []),
            "error": filter_result.error or "AI 模型调用失败，请检查模型配置",
        }

    res_data = filter_result.data or {}
    filtered_items = res_data.get("filtered", [])
    failed_batches = int(res_data.get("failed_batches") or 0)
    warnings = list(res_data.get("warnings") or filter_result.warnings or [])
    if failed_batches > 0 and not warnings:
        warnings.append(f"有 {failed_batches} 个 AI 评分批次调用失败，部分标讯未完成打分，结果可能不完整")

    _, matched_rows = _apply_ai_scores_to_rows(candidates, skill_items, filtered_items, threshold)
    await db.flush()

    return {
        "success": True,
        "scanned_count": len(candidates),
        "matched_count": len(matched_rows),
        "threshold": threshold,
        "items": [_serialize_notice(r, include_full_content=False) for r in matched_rows],
        "failed_batches": failed_batches,
        "warnings": warnings,
    }


@router.get("/notices/export")
async def export_notices_excel(
    q: str = "",
    biz_net: str = "",
    source_id: str = "",
    notice_type: str = "",
    area: str = "",
    has_annex: bool | None = None,
    category: str = "",
    task_id: str = "",
    only_unexpired: bool = False,
    budget_min: float | None = None,
    budget_max: float | None = None,
    sort_by: str = "pub_date",
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """按当前筛选条件将标讯库导出为 .xlsx 表格（最多 1000 条）。"""
    _, rows = await _query_notices_filtered(
        db,
        current_user,
        q=q,
        biz_net=biz_net,
        source_id=source_id,
        notice_type=notice_type,
        area=area,
        has_annex=has_annex,
        category=category,
        task_id=task_id,
        only_unexpired=only_unexpired,
        budget_min=budget_min,
        budget_max=budget_max,
        sort_by=sort_by,
        max_rows=1000,
    )

    excel_buf = _build_notices_excel_bytes(rows)
    stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    ascii_name = f"tender_notices_{stamp}.xlsx"
    utf8_name = quote(f"招投标标讯清单_{stamp}.xlsx")

    return StreamingResponse(
        excel_buf,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={
            "Content-Disposition": f'attachment; filename="{ascii_name}"; filename*=UTF-8\'\'{utf8_name}',
        },
    )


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
        source_region=spec.region if spec else "",
    )

    dup_conds: list[Any] = [CrawlResult.url == structured["url"]]
    if structured.get("content_id"):
        dup_conds.append(CrawlResult.content_id == structured["content_id"])

    existing_res = await db.execute(
        select(CrawlResult)
        .where(or_(*dup_conds))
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
    row = await _load_notice_with_access(db, notice_id, current_user, access="write")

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

    if body.budget is not None:
        new_meta = dict(row.extra_meta) if isinstance(row.extra_meta, dict) else {}
        parsed_wan = _parse_budget_str_to_wan(row.budget)
        if parsed_wan is not None:
            new_meta["budget_wan"] = parsed_wan
        else:
            new_meta.pop("budget_wan", None)
        row.extra_meta = new_meta

    await db.flush()
    return {"success": True, "notice": _serialize_notice(row, include_full_content=True)}


@router.delete("/notices/{notice_id}")
async def delete_notice(
    notice_id: str,
    request: Request,
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    row = await _load_notice_with_access(db, notice_id, current_user, access="delete")
    notice_title = row.title or ""
    await db.delete(row)
    await record_audit(
        db,
        actor=current_user,
        request=request,
        category="news",
        action="notice.delete",
        target_type="notice",
        target_id=str(notice_id),
        target_name=notice_title[:200],
        result="success",
        detail={"via": "news_router"},
    )
    await db.flush()
    return {"success": True}


def _is_primary_notice_doc(doc: Document, project: Project) -> bool:
    meta = doc.doc_metadata if isinstance(doc.doc_metadata, dict) else {}
    if meta.get("source") == "tender_notice":
        return True
    if project.tender_doc_id is not None and str(doc.id) == str(project.tender_doc_id):
        return True
    return False


async def _cleanup_cancelled_new_project(
    project_id: str,
    extra_files: list[Path] | None = None,
) -> None:
    """取消本次新建项目的一键立项任务后，干净级联回滚删除项目及磁盘目录。"""
    from services.project_ops import delete_project_cascade, execute_pending_disk_cleanup

    async def _do_cleanup() -> None:
        session_factory = async_session()
        async with session_factory() as cleanup_db:
            proj_row = (
                await cleanup_db.execute(
                    select(Project).where(Project.id == project_id)
                )
            ).scalar_one_or_none()
            if proj_row is not None:
                delete_res = await delete_project_cascade(
                    cleanup_db,
                    proj_row,
                    auto_cleanup_on_commit=False,
                )
                await cleanup_db.commit()
                await execute_pending_disk_cleanup(
                    cleanup_db,
                    delete_res["cleanup_id"],
                    drain_due_failed=False,
                )
        for fpath in extra_files or []:
            try:
                fpath.unlink(missing_ok=True)
            except Exception:
                pass

    cleanup_task = asyncio.create_task(_do_cleanup())
    while True:
        try:
            await asyncio.shield(cleanup_task)
            break
        except asyncio.CancelledError:
            if cleanup_task.cancelled():
                break


async def _download_notice_attachments(
    *,
    target_attach_urls: list[str],
    project_dir: Path,
    notice_id_str: str,
    task: AsyncTask | None,
    set_progress: Any,
    written_paths_out: list[Path],
    progress_prefix: str = "正在下载附件",
) -> tuple[list[dict[str, Any]], list[str]]:
    """拉取并预解析标讯外部公开附件；取消时抛出 asyncio.CancelledError 交由上层统一清理。"""
    pending_attach_docs: list[dict[str, Any]] = []
    warnings: list[str] = []
    if not target_attach_urls:
        return pending_attach_docs, warnings

    if task is not None and task.cancel_event.is_set():
        raise asyncio.CancelledError()

    project_dir.mkdir(parents=True, exist_ok=True)
    total_att = len(target_attach_urls)
    try:
        from core.doc_engine import get_parser
    except Exception:
        get_parser = None

    async with httpx.AsyncClient(timeout=15, follow_redirects=True) as client:
        for idx, raw_url in enumerate(target_attach_urls, start=1):
            if task is not None and task.cancel_event.is_set():
                raise asyncio.CancelledError()
            set_progress(
                round(0.35 + 0.50 * ((idx - 1) / max(1, total_att)), 3),
                f"{progress_prefix} {idx}/{total_att}...",
            )
            file_url = str(raw_url or "").strip()
            if not file_url.startswith(("http://", "https://")):
                warnings.append(f"附件 {idx} 链接协议不支持，已跳过: {file_url[:80]}")
                continue
            try:
                resp = await client.get(file_url)
                if task is not None and task.cancel_event.is_set():
                    raise asyncio.CancelledError()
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
                written_paths_out.append(attach_path)
                attach_path.write_bytes(data)

                if task is not None and task.cancel_event.is_set():
                    raise asyncio.CancelledError()

                set_progress(
                    round(0.35 + 0.50 * ((idx - 0.5) / max(1, total_att)), 3),
                    f"正在解析招标附件 {idx}/{total_att}（{orig_name}）...",
                )

                parsed_text: str | None = None
                doc_meta: dict[str, Any] = {
                    "source": "notice_attachment",
                    "notice_id": notice_id_str,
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
                        else:
                            warnings.append(
                                f"附件 {idx} ({orig_name}) 自动解析未提取到文本，请在招标解读页手动解析或转换格式"
                            )
                    except asyncio.CancelledError:
                        raise
                    except Exception as parse_exc:
                        logger.debug("附件预解析跳过 %s: %s", orig_name, parse_exc)
                        warnings.append(
                            f"附件 {idx} ({orig_name}) 自动解析失败，请在招标解读页手动解析或转换格式"
                        )
                else:
                    warnings.append(
                        f"附件 {idx} ({orig_name}) 自动解析失败，请在招标解读页手动解析或转换格式"
                    )

                if task is not None and task.cancel_event.is_set():
                    raise asyncio.CancelledError()

                pending_attach_docs.append({
                    "file_path": str(attach_path),
                    "original_name": orig_name[:255],
                    "file_size": len(data),
                    "parsed_content": parsed_text,
                    "doc_metadata": doc_meta,
                })
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                warnings.append(f"附件 {idx} 下载失败: {str(exc)[:100]}")

    return pending_attach_docs, warnings


async def _convert_notice_to_project_impl(
    *,
    notice_id_key: str,
    body: NoticeToProjectRequest | None,
    current_user_id: str,
    current_user_role: str,
    task: AsyncTask | None = None,
) -> dict[str, Any]:
    """核心一键立项执行体（支持同步直接调用与 TaskManager 后台带进度调用）。"""
    user_actor = SimpleNamespace(id=current_user_id, role=current_user_role)

    def _set_progress(ratio: float, msg: str) -> None:
        if task is not None:
            task.progress = ratio
            task.progress_message = msg

    lock_key = (current_user_id, notice_id_key)
    lock = _NOTICE_TO_PROJECT_LOCKS.get(lock_key)
    if lock is None:
        lock = asyncio.Lock()
        _NOTICE_TO_PROJECT_LOCKS[lock_key] = lock

    async with lock:
        if task is not None and task.cancel_event.is_set():
            raise asyncio.CancelledError()

        created_project_id: str | None = None
        uncommitted_primary_path: Path | None = None
        written_attach_paths: list[Path] = []

        try:
            _set_progress(0.10, "正在核验标讯权限与历史立项记录...")
            # 锁内开启独立新会话，保证后入锁请求一定读取到前序请求 commit 后的最新 WAL 快照（杜绝 SQLITE_BUSY_SNAPSHOT）
            session_factory = async_session()
            async with session_factory() as op_db:
                row = await _load_notice_with_access(op_db, notice_id_key, user_actor)  # type: ignore[arg-type]
                notice_id_str = str(row.id)
                if task is not None:
                    task.meta["notice_title"] = clean_inline_text(row.title)

                download_attachments = body.download_attachments if body is not None else True
                file_urls = (
                    [str(u).strip() for u in row.file_urls if str(u or "").strip()]
                    if isinstance(row.file_urls, list)
                    else []
                )
                target_attach_urls = file_urls[:3] if (download_attachments and file_urls) else []

                # 1. 幂等防重：检查当前用户下是否已存在由同一条标讯创建的项目
                existing_projects = (
                    await op_db.execute(
                        select(Project)
                        .where(Project.user_id == current_user_id)
                        .order_by(Project.created_at.desc())
                    )
                ).scalars().all()
                existing_project: Project | None = None
                for proj in existing_projects:
                    cfg = proj.config if isinstance(proj.config, dict) else {}
                    if str(cfg.get("from_notice_id") or "") == notice_id_str:
                        existing_project = proj
                        break

                if existing_project is not None:
                    existing_pid = str(existing_project.id)
                    existing_name = existing_project.name
                    existing_status = (
                        existing_project.status.value
                        if isinstance(existing_project.status, ProjectStatus)
                        else str(existing_project.status)
                    )
                    existing_created_iso = (
                        existing_project.created_at.isoformat() if existing_project.created_at else None
                    )
                    existing_docs = (
                        await op_db.execute(
                            select(Document).where(Document.project_id == existing_pid)
                        )
                    ).scalars().all()
                    docs_count = len(existing_docs)
                    has_downloaded_attachments = any(
                        isinstance(d.doc_metadata, dict)
                        and d.doc_metadata.get("source") == "notice_attachment"
                        for d in existing_docs
                    )
                    only_primary_notice = all(
                        _is_primary_notice_doc(d, existing_project) for d in existing_docs
                    )
                    should_backfill = bool(
                        target_attach_urls
                        and not has_downloaded_attachments
                        and only_primary_notice
                    )

                    pending_attach_docs: list[dict[str, Any]] = []
                    warnings: list[str] = []
                    if should_backfill:
                        # 释放读事务快照后再执行外部附件网络补拉
                        await op_db.rollback()
                        project_dir = get_settings().get_projects_dir() / existing_pid
                        pending_attach_docs, warnings = await _download_notice_attachments(
                            target_attach_urls=target_attach_urls,
                            project_dir=project_dir,
                            notice_id_str=notice_id_str,
                            task=task,
                            set_progress=_set_progress,
                            written_paths_out=written_attach_paths,
                            progress_prefix="正在补拉缺失附件",
                        )
                        if task is not None and task.cancel_event.is_set():
                            raise asyncio.CancelledError()
                        if pending_attach_docs:
                            _set_progress(0.92, "正在保存补拉的原公告附件...")
                            has_parsed_attach = False
                            for item in pending_attach_docs:
                                if item["parsed_content"] and item["parsed_content"].strip():
                                    has_parsed_attach = True
                                op_db.add(
                                    Document(
                                        project_id=existing_pid,
                                        type=DocumentType.TENDER.value,
                                        file_path=item["file_path"],
                                        original_name=item["original_name"],
                                        file_size=item["file_size"],
                                        parsed_content=item["parsed_content"],
                                        doc_metadata=item["doc_metadata"],
                                    )
                                )
                            if has_parsed_attach and existing_status == ProjectStatus.CREATED.value:
                                proj_row = (
                                    await op_db.execute(select(Project).where(Project.id == existing_pid))
                                ).scalar_one_or_none()
                                if proj_row is not None:
                                    proj_row.status = ProjectStatus.INTERPRETING.value
                                    existing_status = ProjectStatus.INTERPRETING.value
                            await op_db.commit()
                            docs_count += len(pending_attach_docs)

                    from services.routers.projects import _build_projects_workflow, _empty_workflow

                    workflow_map = await _build_projects_workflow(op_db, [existing_pid])
                    workflow = workflow_map.get(
                        existing_pid, _empty_workflow(has_tender_doc=docs_count > 0)
                    )
                    _set_progress(
                        1.0,
                        f"该标讯已立项，已补拉 {len(pending_attach_docs)} 个原公告附件"
                        if pending_attach_docs
                        else "该标讯已立项，已定位既有项目",
                    )
                    return {
                        "success": True,
                        "already_exists": True,
                        "project_id": existing_pid,
                        "name": existing_name,
                        "status": existing_status,
                        "created_at": existing_created_iso,
                        "workflow": workflow,
                        "documents_count": int(docs_count),
                        "attachments_added": len(pending_attach_docs),
                        "warnings": warnings,
                    }

                if task is not None and task.cancel_event.is_set():
                    raise asyncio.CancelledError()

                _set_progress(0.25, "正在创建投标项目并生成主公告招标文档...")
                requested_name = body.project_name if body is not None else None

                proj_name = ((requested_name or clean_inline_text(row.title)).strip()[:180]) or "未命名招标项目"
                project = Project(
                    name=proj_name,
                    status=ProjectStatus.CREATED.value,
                    user_id=current_user_id,
                    config={
                        "from_notice_id": notice_id_str,
                        "source_url": row.url,
                        "source": row.source,
                        "budget": row.budget,
                        "purchaser": row.purchaser,
                        "tender_end_time": row.tender_end_time,
                    },
                )
                op_db.add(project)
                await op_db.flush()

                project_dir = get_settings().get_projects_dir() / str(project.id)
                project_dir.mkdir(parents=True, exist_ok=True)

                md_text = _render_notice_markdown(row)
                md_bytes = md_text.encode("utf-8")
                base_name = _clean_filename(proj_name, fallback_prefix="tender_notice")[:80]
                orig_md_name = f"{base_name}.md"
                md_path = project_dir / f"{uuid.uuid4().hex[:8]}_{orig_md_name}"
                uncommitted_primary_path = md_path
                md_path.write_bytes(md_bytes)

                from core.doc_engine.parsers.legacy_doc import ensure_virtual_page_anchors

                paged_md_text, md_page_count, _ = ensure_virtual_page_anchors(md_text)
                primary_doc = Document(
                    project_id=project.id,
                    type=DocumentType.TENDER.value,
                    file_path=str(md_path),
                    original_name=orig_md_name,
                    file_size=len(md_bytes),
                    parsed_content=paged_md_text or md_text,
                    doc_metadata={
                        "source": "tender_notice",
                        "notice_id": notice_id_str,
                        "source_url": row.url,
                        "page_count": md_page_count,
                        "page_estimated": md_page_count > 1,
                        "has_page_anchors": md_page_count > 0,
                    },
                )
                op_db.add(primary_doc)
                await op_db.flush()
                project.tender_doc_id = primary_doc.id
                if md_text.strip():
                    project.status = ProjectStatus.INTERPRETING.value

                # 短事务：先提交项目与主公告文档释放 SQLite 写锁，再执行外部附件网络下载与解析
                project_id_str = str(project.id)
                project_name_str = project.name
                project_status_str = (
                    project.status.value if isinstance(project.status, ProjectStatus) else str(project.status)
                )
                project_created_iso = project.created_at.isoformat() if project.created_at else None
                await op_db.commit()
                created_project_id = project_id_str
                uncommitted_primary_path = None

                if task is not None and task.cancel_event.is_set():
                    raise asyncio.CancelledError()

                docs_count = 1
                pending_attach_docs, warnings = await _download_notice_attachments(
                    target_attach_urls=target_attach_urls,
                    project_dir=project_dir,
                    notice_id_str=notice_id_str,
                    task=task,
                    set_progress=_set_progress,
                    written_paths_out=written_attach_paths,
                )

                if task is not None and task.cancel_event.is_set():
                    raise asyncio.CancelledError()

                _set_progress(0.92, "正在保存招标文档并初始化工作流...")
                if pending_attach_docs:
                    has_parsed_attach = False
                    for item in pending_attach_docs:
                        if item["parsed_content"] and item["parsed_content"].strip():
                            has_parsed_attach = True
                        op_db.add(
                            Document(
                                project_id=project_id_str,
                                type=DocumentType.TENDER.value,
                                file_path=item["file_path"],
                                original_name=item["original_name"],
                                file_size=item["file_size"],
                                parsed_content=item["parsed_content"],
                                doc_metadata=item["doc_metadata"],
                            )
                        )
                    if has_parsed_attach and project_status_str == ProjectStatus.CREATED.value:
                        proj_row = (
                            await op_db.execute(select(Project).where(Project.id == project_id_str))
                        ).scalar_one_or_none()
                        if proj_row is not None:
                            proj_row.status = ProjectStatus.INTERPRETING.value
                            project_status_str = ProjectStatus.INTERPRETING.value
                    await op_db.commit()
                    docs_count += len(pending_attach_docs)

                if task is not None and task.cancel_event.is_set():
                    raise asyncio.CancelledError()

                from services.routers.projects import _build_projects_workflow, _empty_workflow

                workflow_map = await _build_projects_workflow(op_db, [project_id_str])
                workflow = workflow_map.get(project_id_str, _empty_workflow(has_tender_doc=True))
                _set_progress(1.0, "立项完成")
                return {
                    "success": True,
                    "already_exists": False,
                    "project_id": project_id_str,
                    "name": project_name_str,
                    "status": project_status_str,
                    "created_at": project_created_iso,
                    "workflow": workflow,
                    "documents_count": docs_count,
                    "attachments_added": len(pending_attach_docs),
                    "warnings": warnings,
                }
        except asyncio.CancelledError:
            if created_project_id:
                await _cleanup_cancelled_new_project(
                    created_project_id,
                    extra_files=written_attach_paths,
                )
            else:
                if uncommitted_primary_path is not None:
                    try:
                        uncommitted_primary_path.unlink(missing_ok=True)
                    except Exception:
                        pass
                for fpath in written_attach_paths:
                    try:
                        fpath.unlink(missing_ok=True)
                    except Exception:
                        pass
            raise
        except Exception:
            if not created_project_id and uncommitted_primary_path is not None:
                try:
                    uncommitted_primary_path.unlink(missing_ok=True)
                except Exception:
                    pass
            raise


async def _do_convert_notice_task(
    task: AsyncTask,
    *,
    notice_id_key: str,
    body: NoticeToProjectRequest | None,
    current_user_id: str,
    current_user_role: str,
) -> dict[str, Any]:
    return await _convert_notice_to_project_impl(
        notice_id_key=notice_id_key,
        body=body,
        current_user_id=current_user_id,
        current_user_role=current_user_role,
        task=task,
    )


@router.post("/notices/{notice_id}/to-project")
async def convert_notice_to_project(
    notice_id: str,
    body: NoticeToProjectRequest | None = Body(default=None),
    async_mode: bool = Query(False),
    db: AsyncSession = Depends(get_db),
    current_user: User = Depends(require_permission("project.create")),
):
    """一键将标讯转化为投标项目并生成初始招标文档（带同源防重、WAL 快照隔离保护与 async_mode 进度）。"""
    # 在进入锁/释放依赖读事务前先固化用户标量字段，避免 ORM 对象过期触发延迟加载
    current_user_id = str(current_user.id)
    current_user_role = str(current_user.role)

    # 释放 FastAPI 依赖注入阶段在请求级 db 上开启的只读事务，避免并发等待锁期间持有旧 SQLite WAL 快照
    if db.in_transaction() and not db.new and not db.dirty and not db.deleted:
        await db.rollback()

    notice_id_key = str(notice_id).strip()

    if async_mode:
        tm = TaskManager.instance()
        existing = tm.get_active_task(
            owner_id=current_user_id,
            task_types={"news_to_project"},
            projectless_only=True,
        )
        if existing is not None and str(existing.meta.get("notice_id") or "") == notice_id_key:
            return {
                "task_id": existing.task_id,
                "task_type": existing.task_type,
                "status": existing.status.value,
                "already_running": True,
            }
        bg_task = await tm.submit(
            "news_to_project",
            _do_convert_notice_task,
            notice_id_key=notice_id_key,
            body=body,
            current_user_id=current_user_id,
            current_user_role=current_user_role,
            pass_task=True,
            owner_id=current_user_id,
            project_id=None,
            meta={
                "notice_id": notice_id_key,
                "project_name": (body.project_name if body and body.project_name else ""),
            },
        )
        return {
            "task_id": bg_task.task_id,
            "task_type": bg_task.task_type,
            "status": bg_task.status.value,
            "already_running": False,
        }

    return await _convert_notice_to_project_impl(
        notice_id_key=notice_id_key,
        body=body,
        current_user_id=current_user_id,
        current_user_role=current_user_role,
        task=None,
    )
