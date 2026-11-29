"""多通道通知推送 Skill（站内 Notification 落库 + Apprise 外部通道）。"""

from __future__ import annotations

import asyncio
import logging
import os
from datetime import datetime
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from core.skill_engine.base import Skill, SkillContext, SkillResult
from services.models import Notification, Project

logger = logging.getLogger(__name__)


def _to_apprise_webhook_url(url: str) -> str:
    cleaned = (url or "").strip()
    if cleaned.startswith("https://"):
        return "jsons://" + cleaned[len("https://"):]
    if cleaned.startswith("http://"):
        return "json://" + cleaned[len("http://"):]
    return cleaned


async def _send_via_apprise(url: str, title: str, body: str) -> dict[str, Any]:
    """通过已安装的 apprise 发送通知，拒绝假成功。"""
    try:
        import apprise
    except ImportError as exc:
        return {"status": "unavailable", "reason": f"未安装 apprise 依赖: {exc}"}

    apobj = apprise.Apprise()
    if not apobj.add(url):
        return {
            "status": "invalid_url",
            "reason": "目标推送地址格式不被 Apprise 识别，请检查协议配置",
        }

    try:
        ok = await asyncio.to_thread(apobj.notify, body=body or title, title=title)
        return {
            "status": "sent" if ok else "failed",
            "via": "apprise",
        }
    except Exception as exc:
        logger.warning("Apprise 通知发送失败: %s", exc)
        return {"status": "failed", "via": "apprise", "error": str(exc)}


async def send_in_app_notification(
    db: AsyncSession,
    user_id: str,
    title: str,
    content: str,
    *,
    project_id: str = "",
) -> Notification | None:
    """便捷封装：通过 NotificationSkill 写入站内通知（只 flush 不 commit）。"""
    skill = NotificationSkill()
    ctx = SkillContext(
        project_id=project_id,
        db=db,
        llm=None,
        parameters={
            "title": title,
            "content": content,
            "channels": ["in_app"],
            "user_id": str(user_id),
        },
    )
    res = await skill.safe_execute(ctx)
    if res.success and isinstance(res.data, dict):
        nid = (res.data.get("notification_results") or {}).get("in_app", {}).get("notification_id")
        if nid:
            row = (await db.execute(select(Notification).where(Notification.id == nid))).scalar_one_or_none()
            return row
    return None


class NotificationSkill(Skill):
    name = "notification"
    description = "多通道通知推送(站内落库 + Apprise 桌面/邮件/Webhook)"
    category = "news"
    version = "2.0.0"
    triggers = ["通知", "推送", "提醒"]

    async def execute(self, ctx: SkillContext) -> SkillResult:
        title = str(ctx.parameters.get("title") or "招标资讯通知").strip()
        content = str(ctx.parameters.get("content") or "").strip()
        raw_channels = ctx.parameters.get("channels")
        if isinstance(raw_channels, list) and raw_channels:
            channels = [str(c).strip().lower() for c in raw_channels if str(c).strip()]
        else:
            channels = ["in_app"] if ctx.db is not None else ["desktop"]

        user_id = str(ctx.parameters.get("user_id") or "").strip()
        webhook_url = str(
            ctx.parameters.get("webhook_url") or os.getenv("BIDMASTER_WEBHOOK_URL", "")
        ).strip()
        email_url = str(
            ctx.parameters.get("email_url") or os.getenv("BIDMASTER_EMAIL_URL", "")
        ).strip()
        email_to = str(ctx.parameters.get("email_to") or "").strip()
        desktop_url = str(
            ctx.parameters.get("desktop_url") or os.getenv("BIDMASTER_DESKTOP_URL", "")
        ).strip()

        results: dict[str, Any] = {}

        if "in_app" in channels:
            results["in_app"] = await self._handle_in_app(ctx, user_id, title, content)

        if "desktop" in channels:
            if not desktop_url:
                results["desktop"] = {
                    "status": "unconfigured",
                    "reason": "未配置桌面推送目标 URL（desktop_url / BIDMASTER_DESKTOP_URL）",
                    "title": title,
                }
            else:
                res = await _send_via_apprise(desktop_url, title, content)
                res["title"] = title
                results["desktop"] = res

        if "webhook" in channels:
            if not webhook_url:
                results["webhook"] = {
                    "status": "unconfigured",
                    "reason": "未配置 Webhook 目标 URL（webhook_url / BIDMASTER_WEBHOOK_URL）",
                }
            else:
                apprise_url = _to_apprise_webhook_url(webhook_url)
                results["webhook"] = await _send_via_apprise(apprise_url, title, content)

        if "email" in channels:
            target_email_url = email_url
            if not target_email_url and email_to and "://" in email_to:
                target_email_url = email_to
            if not target_email_url:
                results["email"] = {
                    "status": "unconfigured",
                    "reason": "未配置邮件推送 Apprise URL（email_url / BIDMASTER_EMAIL_URL，如 mailto://user:pass@smtp.example.com）",
                    "to": email_to,
                }
            else:
                res = await _send_via_apprise(target_email_url, title, content)
                if email_to:
                    res["to"] = email_to
                results["email"] = res

        sent_channels = [
            ch for ch, info in results.items()
            if isinstance(info, dict) and info.get("status") == "sent"
        ]
        return SkillResult(
            success=True,
            data={
                "notification_results": results,
                "channels_used": list(results.keys()),
                "sent_channels": sent_channels,
                "all_sent": bool(results) and len(sent_channels) == len(results),
            },
        )

    async def _handle_in_app(
        self,
        ctx: SkillContext,
        user_id: str,
        title: str,
        content: str,
    ) -> dict[str, Any]:
        if ctx.db is None:
            return {
                "status": "unconfigured",
                "reason": "未提供数据库会话(ctx.db)，无法写入站内通知",
            }

        resolved_user_id = user_id
        if not resolved_user_id and ctx.project_id:
            proj = (
                await ctx.db.execute(
                    select(Project).where(Project.id == ctx.project_id)
                )
            ).scalar_one_or_none()
            if proj and proj.user_id:
                resolved_user_id = str(proj.user_id)

        if not resolved_user_id:
            return {
                "status": "unconfigured",
                "reason": "未指定通知接收人 user_id，无法写入站内通知",
            }

        full_text = f"【{title}】{content}" if content else f"【{title}】"
        notif = Notification(
            user_id=resolved_user_id,
            channel="in_app",
            content=full_text,
            status="sent",
            sent_at=datetime.now(),
        )
        ctx.db.add(notif)
        await ctx.db.flush()
        return {
            "status": "sent",
            "notification_id": str(notif.id),
            "user_id": resolved_user_id,
            "title": title,
        }
