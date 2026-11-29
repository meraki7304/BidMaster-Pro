from __future__ import annotations

import os

from celery import Celery

celery_app = Celery(
    "bidmaster",
    broker=os.getenv("CELERY_BROKER_URL", "redis://localhost:6379/1"),
    backend=os.getenv("CELERY_RESULT_BACKEND", "redis://localhost:6379/2"),
)

celery_app.conf.update(
    task_serializer="json",
    accept_content=["json"],
    result_serializer="json",
    timezone="Asia/Shanghai",
    enable_utc=True,
    task_track_started=True,
    task_acks_late=True,
    worker_prefetch_multiplier=1,
    beat_schedule={
        "news-monitor": {
            "task": "services.celery_app.run_news_monitor",
            "schedule": 3600,
        },
    },
)


@celery_app.task(name="services.celery_app.run_news_monitor", bind=True)
def run_news_monitor(self):
    import asyncio
    from datetime import datetime
    from sqlalchemy import select

    from core.skill_engine.base import SkillContext
    from services.database import async_session, get_engine
    from services.llm_factory import get_llm_gateway
    from services.models import MonitoringTask
    from services.news.skills.news_crawler_skill import NewsCrawlerSkill
    from services.news.skills.notification_skill import send_in_app_notification
    from services.routers.news import _get_user_fingerprints, _save_crawl_results

    async def _run():
        get_engine()
        session_factory = async_session()
        async with session_factory() as db:
            result = await db.execute(
                select(MonitoringTask).where(MonitoringTask.enabled == True)
            )
            tasks = result.scalars().all()
            gateway = get_llm_gateway()
            skill = NewsCrawlerSkill()
            results = []
            for task in tasks:
                try:
                    existing_fps = await _get_user_fingerprints(db, str(task.user_id))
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
                    if skill_result.success:
                        data = skill_result.data or {}
                        items = data.get("results", [])
                        saved_count = await _save_crawl_results(db, str(task.id), items)
                        task.last_run_at = datetime.now()
                        if saved_count > 0 and task.user_id:
                            sample_titles = "、".join(
                                str(it.get("title", ""))[:30] for it in items[:3] if isinstance(it, dict)
                            )
                            await send_in_app_notification(
                                db,
                                str(task.user_id),
                                title=f"招标监控新标讯：{task.name}",
                                content=f"本次新增匹配标讯 {saved_count} 条（{sample_titles}）",
                            )
                        await db.commit()
                        results.append({
                            "task_id": str(task.id),
                            "name": task.name,
                            "status": "completed",
                            "crawled_count": int(data.get("total_crawled", len(items))),
                            "matched_count": len(items),
                            "saved_count": saved_count,
                        })
                    else:
                        results.append({
                            "task_id": str(task.id),
                            "name": task.name,
                            "status": "failed",
                            "crawled_count": 0,
                            "saved_count": 0,
                            "error": skill_result.error,
                        })
                except Exception as exc:
                    await db.rollback()
                    results.append({
                        "task_id": str(task.id),
                        "name": task.name,
                        "status": "error",
                        "crawled_count": 0,
                        "saved_count": 0,
                        "error": str(exc)[:200],
                    })
            return results

    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(_run())
    finally:
        loop.close()


@celery_app.task(name="services.celery_app.run_full_check", bind=True)
def run_full_check(self, project_id: str):
    import asyncio

    async def _run():
        from sqlalchemy import select
        from services.models import Project, User
        from services.routers.check import _get_tender_and_bid_text
        from services.database import async_session
        from services.llm_factory import get_llm_gateway
        from core.skill_engine.base import SkillContext
        from services.check.skills.full_check_skill import FullCheckSkill

        session_factory = async_session()
        async with session_factory() as db:
            proj = (await db.execute(select(Project).where(Project.id == project_id))).scalar_one_or_none()
            if not proj:
                return {"error": "项目不存在"}
            owner = (await db.execute(select(User).where(User.id == proj.user_id))).scalar_one_or_none()
            if not owner:
                return {"error": "项目归属用户不存在"}
            _, tender_text, bid_text = await _get_tender_and_bid_text(project_id, db, owner)
            if not tender_text or not bid_text:
                return {"error": "招标文件或投标文件内容为空"}

            from services.llm_factory import get_agent_llm, get_llm_gateway
            from services.news.skills.notification_skill import send_in_app_notification

            gateway = await get_agent_llm(
                "final_check", db, fallback_gateway=get_llm_gateway()
            )
            skill = FullCheckSkill()
            ctx = SkillContext(
                project_id=project_id,
                db=db,
                llm=gateway,
                parameters={
                    "tender_text": tender_text,
                    "bid_text": bid_text,
                    "persist_reports": True,
                },
            )
            result = await skill.safe_execute(ctx)
            if result.success and isinstance(result.data, dict):
                risk_data = result.data.get("risk_score") or {}
                if result.data.get("has_critical_issues") or risk_data.get("veto"):
                    veto_reasons = "；".join(risk_data.get("veto_reasons") or [])
                    await send_in_app_notification(
                        db,
                        str(proj.user_id),
                        title=f"标书终审高风险预警：{proj.name}",
                        content=veto_reasons or result.data.get("conclusion", "发现高风险或废标否决项，请及时整改"),
                        project_id=project_id,
                    )
                await db.commit()
            return {"success": result.success, "data": result.data, "error": result.error}

    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(_run())
    finally:
        loop.close()


@celery_app.task(name="services.celery_app.run_batch_format", bind=True)
def run_batch_format(self, file_paths: list[str], template: str = "default"):
    import asyncio

    async def _run():
        from services.format.skills.docx_format_skill import DocxFormatSkill
        from services.llm_factory import get_llm_gateway
        from core.skill_engine.base import SkillContext

        gateway = get_llm_gateway()
        skill = DocxFormatSkill()
        results = []
        for fp in file_paths:
            ctx = SkillContext(
                project_id="", db=None, llm=gateway,
                parameters={"file_path": fp, "template": template},
            )
            result = await skill.safe_execute(ctx)
            results.append({"file": fp, "success": result.success, "output": result.data.get("output_path") if result.success else result.error})
        return results

    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(_run())
    finally:
        loop.close()
