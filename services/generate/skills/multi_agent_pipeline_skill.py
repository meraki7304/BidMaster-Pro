from __future__ import annotations

import asyncio
import json
import logging
from pathlib import Path
from typing import Any

from core.skill_engine.base import Skill, SkillContext, SkillResult

logger = logging.getLogger(__name__)

PIPELINE_STAGES = [
    {
        "id": "interpret",
        "name": "招标文件解读",
        "description": "解读招标文件，提取关键信息",
        "skill": "tender_interpret",
        "gate": "interpret_review",
        "round": 1,
    },
    {
        "id": "outline",
        "name": "标书目录生成",
        "description": "根据解读结果生成投标目录",
        "skill": "outline_gen",
        "gate": "outline_review",
        "round": 2,
    },
    {
        "id": "content",
        "name": "章节正文撰写",
        "description": "根据目录逐章节撰写正文",
        "skill": "content_gen",
        "gate": "content_review",
        "round": 3,
    },
    {
        "id": "check",
        "name": "合规风险自检",
        "description": "对生成内容进行合规性和质量检查",
        "skill": "compliance_check",
        "gate": "check_review",
        "round": 4,
    },
    {
        "id": "format",
        "name": "版式排版组装",
        "description": "对文档进行格式排版和美化",
        "skill": "docx_format",
        "gate": "format_review",
        "round": 5,
    },
    {
        "id": "final_check",
        "name": "终审质量复核",
        "description": "最终全面检查，确保无遗漏",
        "skill": "full_check",
        "gate": "final_review",
        "round": 6,
    },
    {
        "id": "export",
        "name": "标书文档导出",
        "description": "导出最终投标文件",
        "skill": "pdf_export",
        "gate": None,
        "round": 7,
    },
]


class MultiAgentPipelineSkill(Skill):
    name = "multi_agent_pipeline"
    description = "7-Agent标书生成流水线"
    category = "generate"
    version = "2.0.0"
    triggers = ["流水线", "多Agent", "全流程", "自动生成"]

    async def execute(self, ctx: SkillContext) -> SkillResult:
        project_id = ctx.parameters.get("project_id") or ctx.project_id or ""
        start_stage = ctx.parameters.get("start_stage", "interpret")
        skip_gates = ctx.parameters.get("skip_gates", False)
        try:
            max_concurrent = max(1, min(int(ctx.parameters.get("max_concurrent", 3) or 3), 5))
        except (TypeError, ValueError):
            max_concurrent = 3

        if not project_id:
            return SkillResult(success=False, error="缺少project_id")

        # 自动从数据库补齐 tender_text / bid_text，避免调用方未传文本导致流水线中断
        if ctx.db is not None:
            from sqlalchemy import select
            from services.models import Chapter, Project
            from services.routers.generate import _get_project_multi_doc_corpus

            proj = (await ctx.db.execute(select(Project).where(Project.id == project_id))).scalar_one_or_none()
            if proj and not ctx.parameters.get("tender_text"):
                corpus_text, avail_docs = await _get_project_multi_doc_corpus(ctx.db, proj)
                ctx.parameters["tender_text"] = corpus_text
                if avail_docs and not ctx.parameters.get("available_docs"):
                    ctx.parameters["available_docs"] = avail_docs
            if proj and not ctx.parameters.get("bid_text"):
                chs = (
                    await ctx.db.execute(
                        select(Chapter).where(Chapter.project_id == project_id).order_by(Chapter.sort_order)
                    )
                ).scalars().all()
                if any(c.content for c in chs):
                    ctx.parameters["bid_text"] = "\n\n".join(
                        f"## {c.title}\n{c.content}" for c in chs if c.content
                    )

        stage_results = {}
        errors = []
        start_idx = 0

        for i, stage in enumerate(PIPELINE_STAGES):
            if stage["id"] == start_stage:
                start_idx = i
                break

        stages_to_run = PIPELINE_STAGES[start_idx:]

        rounds = {}
        for stage in stages_to_run:
            round_num = stage.get("round", 0)
            if round_num not in rounds:
                rounds[round_num] = []
            rounds[round_num].append(stage)

        sorted_rounds = sorted(rounds.keys())
        progress_cb = ctx.parameters.get("progress_callback") or ctx.progress_callback
        cancel_event = ctx.parameters.get("cancel_event")
        total_stages = len(stages_to_run)

        async def _emit_progress(
            done: int | float,
            stg: dict | None = None,
            extra: dict[str, Any] | None = None,
        ) -> None:
            if cancel_event is not None and cancel_event.is_set():
                raise asyncio.CancelledError("任务已取消")
            if progress_cb:
                payload: dict[str, Any] = {
                    "done": done,
                    "total": total_stages,
                    "stage": stg["id"] if stg else None,
                    "stage_name": stg.get("name") if stg else None,
                }
                if extra:
                    payload.update(extra)
                try:
                    await progress_cb(
                        self.name,
                        "progress",
                        payload,
                    )
                except asyncio.CancelledError:
                    raise
                except Exception:
                    pass

        for round_num in sorted_rounds:
            round_stages = rounds[round_num]

            if len(round_stages) == 1:
                done_before = len(stage_results)
                await _emit_progress(done_before, round_stages[0])
                result = await self._execute_stage_with_gate(
                    round_stages[0],
                    ctx,
                    stage_results,
                    skip_gates,
                    project_id,
                    done_stages_before=done_before,
                    total_stages=total_stages,
                    emit_progress=_emit_progress,
                )
                stage_results[round_stages[0]["id"]] = result
                await _emit_progress(len(stage_results), round_stages[0])
                if not result.get("success", False):
                    errors.append({
                        "stage": round_stages[0]["id"],
                        "error": result.get("error", "Unknown error"),
                    })
                    break
            else:
                done_before = len(stage_results)
                await _emit_progress(done_before, round_stages[0])
                semaphore = asyncio.Semaphore(max_concurrent)

                async def _run_concurrent(stg):
                    async with semaphore:
                        return stg["id"], await self._execute_stage_with_gate(
                            stg,
                            ctx,
                            stage_results,
                            skip_gates,
                            project_id,
                            done_stages_before=done_before,
                            total_stages=total_stages,
                            emit_progress=_emit_progress,
                        )

                tasks = [_run_concurrent(stg) for stg in round_stages]
                round_results = await asyncio.gather(*tasks, return_exceptions=True)

                should_break = False
                for res in round_results:
                    if isinstance(res, asyncio.CancelledError):
                        raise res
                    if isinstance(res, Exception):
                        errors.append({"stage": "unknown", "error": str(res)})
                        should_break = True
                        continue
                    stage_id, result = res
                    stage_results[stage_id] = result
                    if not result.get("success", False):
                        errors.append({
                            "stage": stage_id,
                            "error": result.get("error", "Unknown error"),
                        })
                        should_break = True

                await _emit_progress(len(stage_results), round_stages[-1])
                if should_break:
                    break

        completed_stages = len(stage_results)
        progress = round(completed_stages / max(total_stages, 1) * 100, 1)

        return SkillResult(
            success=len(errors) == 0,
            data={
                "pipeline_id": f"pipeline_{project_id[:8]}",
                "progress": progress,
                "completed_stages": completed_stages,
                "total_stages": total_stages,
                "stage_results": stage_results,
                "errors": errors,
                "current_stage": list(stage_results.keys())[-1] if stage_results else None,
            },
        )

    async def _execute_stage_with_gate(
        self,
        stage: dict,
        ctx: SkillContext,
        prev_results: dict,
        skip_gates: bool,
        project_id: str,
        *,
        done_stages_before: int = 0,
        total_stages: int = len(PIPELINE_STAGES),
        emit_progress: Any = None,
    ) -> dict:
        # 闸门语义：第 N 阶段的审核闸门（如 interpret_review）确认的是第 N 阶段的
        # 产出。因此运行第 N 阶段前，应检查的是"上一阶段"的闸门是否已人工确认；
        # 首个阶段无需闸门。闸门名使用 stage["gate"]（*_review），而非 stage id。
        if not skip_gates:
            prev_gate, prev_name = self._previous_stage_gate(stage["id"])
            if prev_gate and not self._check_filesystem_gate(project_id, prev_gate):
                return {
                    "success": False,
                    "error": (
                        f"等待人工确认：请先审核通过「{prev_name}」阶段的结果，再继续执行下一阶段"
                    ),
                    "gate_blocked": True,
                    "gate_name": prev_gate,
                }

        stage_result = await self._execute_stage(
            stage,
            ctx,
            prev_results,
            done_stages_before=done_stages_before,
            total_stages=total_stages,
            emit_progress=emit_progress,
        )

        if stage_result.get("success", False):
            data = stage_result.get("data", {})
            if isinstance(data, dict):
                risk_level = data.get("risk_level", "low")
                has_critical = data.get("has_critical_issues", False)
                if (risk_level == "high" or has_critical) and not skip_gates:
                    stage_result["gate_blocked"] = True
                    stage_result["gate_reason"] = (
                        f"存在高风险问题(risk_level={risk_level})，需要人工审核"
                    )

        return stage_result

    @staticmethod
    def _previous_stage_gate(stage_id: str) -> tuple[str | None, str]:
        """返回 (上一阶段的闸门名, 上一阶段名称)；首阶段返回 (None, "")。"""
        for i, stage in enumerate(PIPELINE_STAGES):
            if stage["id"] == stage_id:
                if i == 0:
                    return None, ""
                prev = PIPELINE_STAGES[i - 1]
                return prev.get("gate"), prev.get("name", prev["id"])
        return None, ""

    def _check_filesystem_gate(self, project_id: str, gate_name: str) -> bool:
        try:
            from core.agent_engine.gate_keeper import GateKeeper

            keeper = GateKeeper()
            return keeper.is_passed(project_id, gate_name)
        except Exception:
            # fail-closed：闸门检查异常时按未通过处理，避免绕过人工审核
            logger.exception(f"[流水线] 闸门 {gate_name} 检查异常，按未通过处理")
            return False

    async def _resolve_stage_llm(self, stage_id: str, ctx: SkillContext):
        """按阶段职责解析对应 AgentScopedLLM（C1）：
        - 可选阶段（check/final_check/format）停用时由调用方记 skipped_disabled；
        - 必需阶段（interpret/outline/content）停用时向上抛出 AgentDisabledError 中止。
        """
        from services.llm_factory import get_agent_llm, get_llm_gateway

        stage_to_agent = {
            "interpret": "interpret",
            "outline": "outline",
            "content": "content",
            "check": "check",
            "format": "format",
            "final_check": "final_check",
            "export": "export",
        }
        agent_key = stage_to_agent.get(stage_id, "content")
        fallback_gw = (
            getattr(ctx.llm, "_gateway", None)
            or ctx.llm
            or get_llm_gateway()
        )
        # export 阶段属确定性组装导出，不受停用拦截
        require_enabled = stage_id != "export"
        return await get_agent_llm(
            agent_key,
            ctx.db,
            require_enabled=require_enabled,
            fallback_gateway=fallback_gw,
        )

    @staticmethod
    async def _advance_project_status(
        db: Any,
        project_id: str,
        target_status: str,
        *,
        commit: bool = True,
    ) -> None:
        if db is None or not project_id:
            return
        from sqlalchemy import select
        from services.models import Project, ProjectStatus

        proj = (await db.execute(select(Project).where(Project.id == project_id))).scalar_one_or_none()
        if proj is None:
            return
        cur = proj.status.value if isinstance(proj.status, ProjectStatus) else str(proj.status or "")
        if target_status == ProjectStatus.FORMATTING.value:
            if cur in (ProjectStatus.COMPLETED.value, ProjectStatus.ARCHIVED.value):
                return
        elif target_status == ProjectStatus.COMPLETED.value:
            if cur == ProjectStatus.ARCHIVED.value:
                return
        proj.status = target_status
        if commit:
            await db.commit()
        else:
            await db.flush()

    @staticmethod
    async def _load_analysis_data_from_db(db: Any, project_id: str) -> dict[str, Any]:
        if db is None or not project_id:
            return {}
        from sqlalchemy import select
        from services.check.skills._passage_matcher import (
            build_matrix_from_scoring_points,
            extract_analysis_context,
        )
        from services.interpret.skills.scoring_matrix_skill import (
            build_matrix_from_dimensions,
            build_matrix_from_key_points,
        )
        from services.models import Analysis

        analysis = (
            await db.execute(select(Analysis).where(Analysis.project_id == project_id))
        ).scalar_one_or_none()
        if analysis is None:
            return {}

        actx = extract_analysis_context(analysis)
        clean_dims = actx.get("clean_dims") or {}
        key_points = actx.get("key_points")
        scoring_matrix = analysis.scoring_matrix if isinstance(analysis.scoring_matrix, dict) and analysis.scoring_matrix.get("rows") else {}
        if not scoring_matrix and isinstance(key_points, dict):
            scoring_matrix = build_matrix_from_key_points(key_points)
        if not scoring_matrix and actx.get("scoring_points"):
            scoring_matrix = build_matrix_from_scoring_points(actx["scoring_points"])
        if not scoring_matrix and isinstance(clean_dims, dict) and clean_dims:
            scoring_matrix = build_matrix_from_dimensions(clean_dims)
        return {
            "dimensions": clean_dims,
            "key_points": key_points,
            "scoring_matrix": scoring_matrix or {},
            "mandatory_requirements": actx.get("mandatory_technical") or [],
            "analysis_context": actx,
        }

    async def _execute_stage(
        self,
        stage: dict,
        ctx: SkillContext,
        prev_results: dict,
        *,
        done_stages_before: int = 0,
        total_stages: int = len(PIPELINE_STAGES),
        emit_progress: Any = None,
    ) -> dict:
        from core.skill_engine.registry import SkillRegistry
        from services.llm_factory import AgentDisabledError
        from services.models import ProjectStatus

        registry = SkillRegistry.instance()
        project_id = ctx.parameters.get("project_id") or ctx.project_id or ""
        commit_each_stage = bool(ctx.parameters.get("commit_each_stage", True))
        optional_stages = {"check", "final_check", "format"}

        try:
            stage_llm = await self._resolve_stage_llm(stage["id"], ctx)
        except AgentDisabledError as disabled_err:
            if stage["id"] in optional_stages:
                logger.info(f"[流水线] 可选阶段 {stage['id']} 已停用，自动跳过: {disabled_err}")
                return {
                    "success": True,
                    "skipped_disabled": True,
                    "data": {
                        "status": "skipped_disabled",
                        "agent": disabled_err.agent_key,
                        "reason": str(disabled_err),
                    },
                    "error": None,
                    "warnings": [str(disabled_err)],
                }
            return {
                "success": False,
                "disabled": True,
                "agent": disabled_err.agent_key,
                "error": str(disabled_err),
            }

        try:
            # 第 3 阶段 content：若已有大纲章节，优先受控并发生成并原子落库，实时发射章节细粒度子进度
            if stage["id"] == "content" and ctx.db is not None and not ctx.parameters.get("chapter_title"):
                from sqlalchemy import select
                from services.generate.persistence import save_chapter_content, upsert_outline
                from services.generate.skills.content_gen_skill import (
                    deduplicate_volume_chapters,
                    plan_cert_ownership,
                )
                from services.models import Chapter, Outline, Project
                from services.routers.generate import (
                    _build_chapter_tender_context_bundle,
                    _extract_chapter_outline,
                    _get_chapter_revisions,
                    _get_chapter_supplement,
                    _resolve_generation_company_context,
                )

                cancel_event = ctx.parameters.get("cancel_event")
                progress_cb = ctx.parameters.get("progress_callback") or ctx.progress_callback
                try:
                    raw_max_conc = int(ctx.parameters.get("max_concurrent", 3) or 3)
                except (TypeError, ValueError):
                    raw_max_conc = 3
                ch_concurrency = max(1, min(raw_max_conc, 5))

                proj_obj = (
                    await ctx.db.execute(select(Project).where(Project.id == project_id))
                ).scalar_one_or_none()
                outline_obj = (
                    await ctx.db.execute(select(Outline).where(Outline.project_id == project_id))
                ).scalar_one_or_none()
                outline_tree = (
                    (prev_results.get("outline", {}).get("data") or {}).get("outline")
                    or (outline_obj.tree if outline_obj else None)
                    or {}
                )
                chapters = list(
                    (
                        await ctx.db.execute(
                            select(Chapter).where(Chapter.project_id == project_id).order_by(Chapter.sort_order)
                        )
                    ).scalars().all()
                )
                has_fresh_outline = bool(prev_results.get("outline", {}).get("success"))
                if (not chapters or has_fresh_outline) and outline_tree and isinstance(outline_tree, dict) and outline_tree.get("chapters"):
                    outline_obj = await upsert_outline(
                        ctx.db,
                        project_id,
                        outline_tree,
                        mode=ctx.parameters.get("outline_mode") or (outline_obj.mode if outline_obj else "aligned"),
                        score_mapping=outline_tree.get("score_mapping")
                        if isinstance(outline_tree.get("score_mapping"), dict)
                        else (outline_obj.score_mapping if outline_obj else None),
                    )
                    if commit_each_stage:
                        await ctx.db.commit()
                    chapters = list(
                        (
                            await ctx.db.execute(
                                select(Chapter).where(Chapter.project_id == project_id).order_by(Chapter.sort_order)
                            )
                        ).scalars().all()
                    )

                if chapters:
                    content_cls = registry.get("content_gen")
                    gen_mode = ctx.parameters.get("mode", "A")
                    total_chs = len(chapters)

                    # 探测全局 async_session 是否指向与 ctx.db 相同的库（单测隔离内存库时安全回退 ctx.db 逐章模式）
                    use_isolated_sessions = False
                    session_factory = None
                    if commit_each_stage:
                        try:
                            from services.database import async_session as _get_async_session

                            cand_factory = _get_async_session()
                            async with cand_factory() as probe_db:
                                probe_proj = (
                                    await probe_db.execute(
                                        select(Project.id).where(Project.id == project_id)
                                    )
                                ).scalar_one_or_none()
                                if probe_proj is not None:
                                    probe_chs = (
                                        await probe_db.execute(
                                            select(Chapter.id).where(Chapter.project_id == project_id)
                                        )
                                    ).scalars().all()
                                    if len(probe_chs) >= total_chs:
                                        use_isolated_sessions = True
                                        session_factory = cand_factory
                        except Exception:
                            use_isolated_sessions = False

                    results_by_id: dict[str, str] = {}
                    chapter_order: list[tuple[str, str]] = []
                    pending_chapters: list[tuple[str, str]] = []
                    for ch in chapters:
                        ch_id_str = str(ch.id)
                        ch_title_str = str(ch.title or "")
                        chapter_order.append((ch_id_str, ch_title_str))
                        if ch.content and ch.content.strip() and (ch.status or "") != "partial":
                            results_by_id[ch_id_str] = str(ch.content)
                        else:
                            pending_chapters.append((ch_id_str, ch_title_str))

                    completed_chs = len(results_by_id)
                    active_chapters: dict[str, str] = {}
                    active_sub_info: dict[str, tuple[int, int, str]] = {}
                    write_lock = asyncio.Lock()
                    state_lock = asyncio.Lock()

                    pipeline_company_ctx = ""
                    pipeline_is_dark_bid = False
                    if proj_obj is not None:
                        try:
                            pipeline_company_ctx, pipeline_is_dark_bid = (
                                await _resolve_generation_company_context(ctx.db, proj_obj)
                            )
                        except Exception:
                            pipeline_company_ctx, pipeline_is_dark_bid = "", False
                    pipeline_cert_plan = (
                        plan_cert_ownership(outline_tree)
                        if (outline_tree and not pipeline_is_dark_bid)
                        else None
                    )

                    async def _emit_content_subprogress() -> None:
                        if cancel_event is not None and cancel_event.is_set():
                            raise asyncio.CancelledError("任务已取消")
                        active_ids = list(active_chapters.keys())
                        sub_detail = ""
                        if active_ids:
                            first_cid = active_ids[0]
                            first_title = active_chapters.get(first_cid, "")
                            sub_tuple = active_sub_info.get(first_cid)
                            if sub_tuple and sub_tuple[1] > 1:
                                sub_detail = f"《{first_title}》子节 {sub_tuple[0]}/{sub_tuple[1]}，"
                        stage_name = f"正在生成标书正文（{sub_detail}已完成 {completed_chs}/{total_chs} 章）"
                        sub_done = done_stages_before + round(
                            completed_chs / max(total_chs, 1), 3
                        )
                        extra_payload = {
                            "stage_name": stage_name,
                            "completed_chapters": completed_chs,
                            "total_chapters": total_chs,
                            "active_chapter_ids": active_ids,
                        }
                        if emit_progress is not None:
                            await emit_progress(sub_done, stage, extra_payload)
                        elif progress_cb is not None:
                            try:
                                await progress_cb(
                                    self.name,
                                    "progress",
                                    {
                                        "done": sub_done,
                                        "total": total_stages,
                                        "stage": "content",
                                        **extra_payload,
                                    },
                                )
                            except asyncio.CancelledError:
                                raise
                            except Exception:
                                pass

                    await _emit_content_subprogress()

                    if use_isolated_sessions and session_factory is not None and pending_chapters:
                        ch_sem = asyncio.Semaphore(ch_concurrency)

                        async def _run_chapter_isolated(cid: str, ctitle: str) -> None:
                            nonlocal completed_chs
                            if cancel_event is not None and cancel_event.is_set():
                                raise asyncio.CancelledError("任务已取消")

                            async with ch_sem:
                                if cancel_event is not None and cancel_event.is_set():
                                    raise asyncio.CancelledError("任务已取消")

                                # Step A: 独立短只读事务构造上下文，立即释放连接
                                async with session_factory() as read_db:
                                    r_proj = (
                                        await read_db.execute(
                                            select(Project).where(Project.id == project_id)
                                        )
                                    ).scalar_one_or_none()
                                    r_outline = (
                                        await read_db.execute(
                                            select(Outline).where(Outline.project_id == project_id)
                                        )
                                    ).scalar_one_or_none()
                                    ch_outline_text = _extract_chapter_outline(r_outline, ctitle, chapter_id=cid)
                                    ch_supplement = _get_chapter_supplement(r_proj, cid) if r_proj is not None else ""
                                    ch_revisions = (
                                        [
                                            str(r.get("instruction") or "").strip()
                                            for r in _get_chapter_revisions(r_proj, cid)
                                            if isinstance(r, dict) and str(r.get("instruction") or "").strip()
                                        ]
                                        if r_proj is not None
                                        else []
                                    )
                                    ch_user_instr = "\n".join(
                                        p for p in (ch_supplement.strip(), *ch_revisions[-3:]) if p
                                    )
                                    if r_proj is not None:
                                        ctx_bundle = await _build_chapter_tender_context_bundle(
                                            read_db,
                                            r_proj,
                                            ctitle,
                                            ch_outline_text,
                                            chapter_id=cid,
                                            outline=r_outline,
                                            budget=10000,
                                            user_instruction=ch_user_instr,
                                        )
                                    else:
                                        ctx_bundle = {
                                            "text": ctx.parameters.get("tender_text", "")[:10000],
                                            "tender_raw_text": ctx.parameters.get("tender_text", ""),
                                            "score_items": [],
                                            "star_items": [],
                                            "chapter_type": None,
                                            "target_words": 3000,
                                        }
                                    r_outline_tree = (
                                        r_outline.tree if (r_outline and r_outline.tree) else outline_tree
                                    )

                                async with state_lock:
                                    active_chapters[cid] = ctitle
                                await _emit_content_subprogress()

                                async def _on_iso_sec_prog(k: int, n_tot: int, stitle: str, _st: str) -> None:
                                    async with state_lock:
                                        active_sub_info[cid] = (k, n_tot, stitle)
                                    await _emit_content_subprogress()

                                try:
                                    # Step B: 无 DB 会话状态下执行内容生成（自动按叶子小节逐节生成 + 完整性补齐）
                                    ch_ctx = SkillContext(
                                        project_id=project_id,
                                        db=None,
                                        llm=stage_llm,
                                        parameters={
                                            "mode": gen_mode,
                                            "chapter_title": ctitle,
                                            "chapter_outline": ch_outline_text,
                                            "tender_context": ctx_bundle["text"],
                                            "tender_raw_text": ctx_bundle.get("tender_raw_text") or ctx.parameters.get("tender_text", ""),
                                            "outline_tree": r_outline_tree,
                                            "outline_manifest": ctx_bundle.get("outline_manifest", ""),
                                            "project_info": ctx_bundle.get("project_info"),
                                            "scoped_context": ctx_bundle.get("scoped_context"),
                                            "cert_plan": pipeline_cert_plan,
                                            "score_items": ctx_bundle.get("score_items") or [],
                                            "star_items": ctx_bundle.get("star_items") or [],
                                            "chapter_type": ctx_bundle.get("chapter_type"),
                                            "word_count": ctx_bundle.get("target_words", 3000),
                                            "user_supplement": ch_supplement,
                                            "revision_history": ch_revisions,
                                            "company_context": pipeline_company_ctx,
                                            "is_dark_bid": pipeline_is_dark_bid,
                                            "section_progress_callback": _on_iso_sec_prog,
                                            "cancel_event": cancel_event,
                                        },
                                    )
                                    ch_res = await content_cls().safe_execute(ch_ctx)
                                    if cancel_event is not None and cancel_event.is_set():
                                        raise asyncio.CancelledError("任务已取消")

                                    if ch_res.success and isinstance(ch_res.data, dict) and ch_res.data.get("content"):
                                        body = str(ch_res.data["content"])
                                        # Step C: write_lock 保护短原子写事务
                                        async with write_lock:
                                            if cancel_event is not None and cancel_event.is_set():
                                                raise asyncio.CancelledError("任务已取消")
                                            async with session_factory() as write_db:
                                                await save_chapter_content(
                                                    write_db,
                                                    project_id,
                                                    cid,
                                                    body,
                                                    mode=gen_mode,
                                                    status="generated",
                                                    source="ai_generate",
                                                )
                                                await write_db.commit()
                                        async with state_lock:
                                            results_by_id[cid] = body
                                            completed_chs += 1
                                finally:
                                    async with state_lock:
                                        active_chapters.pop(cid, None)
                                        active_sub_info.pop(cid, None)
                                    if cancel_event is None or not cancel_event.is_set():
                                        await _emit_content_subprogress()

                        ch_tasks = [
                            asyncio.create_task(_run_chapter_isolated(cid, ctitle))
                            for cid, ctitle in pending_chapters
                        ]
                        cancel_watcher = None
                        if cancel_event is not None:
                            async def _watch_content_cancel() -> None:
                                await cancel_event.wait()
                                for t in ch_tasks:
                                    if not t.done():
                                        t.cancel()

                            cancel_watcher = asyncio.create_task(_watch_content_cancel())
                        try:
                            await asyncio.gather(*ch_tasks)
                        except asyncio.CancelledError:
                            for t in ch_tasks:
                                if not t.done():
                                    t.cancel()
                            await asyncio.gather(*ch_tasks, return_exceptions=True)
                            raise
                        finally:
                            if cancel_watcher is not None and not cancel_watcher.done():
                                cancel_watcher.cancel()
                                await asyncio.gather(cancel_watcher, return_exceptions=True)
                            unfinished = [t for t in ch_tasks if not t.done()]
                            if unfinished:
                                for t in unfinished:
                                    t.cancel()
                                await asyncio.gather(*unfinished, return_exceptions=True)

                        # 刷新主会话缓存，确保后续阶段（check/format/export）读取到最新落库正文
                        ctx.db.expire_all()
                    else:
                        # 安全回退路径（单元测试隔离内存库或 commit_each_stage=False）：基于 ctx.db + write_lock 逐章执行
                        for cid, ctitle in pending_chapters:
                            if cancel_event is not None and cancel_event.is_set():
                                raise asyncio.CancelledError("任务已取消")

                            ch_outline_text = _extract_chapter_outline(outline_obj, ctitle, chapter_id=cid)
                            ch_supplement = _get_chapter_supplement(proj_obj, cid) if proj_obj is not None else ""
                            ch_revisions = (
                                [
                                    str(r.get("instruction") or "").strip()
                                    for r in _get_chapter_revisions(proj_obj, cid)
                                    if isinstance(r, dict) and str(r.get("instruction") or "").strip()
                                ]
                                if proj_obj is not None
                                else []
                            )
                            ch_user_instr = "\n".join(
                                p for p in (ch_supplement.strip(), *ch_revisions[-3:]) if p
                            )
                            if proj_obj is not None:
                                ctx_bundle = await _build_chapter_tender_context_bundle(
                                    ctx.db,
                                    proj_obj,
                                    ctitle,
                                    ch_outline_text,
                                    chapter_id=cid,
                                    outline=outline_obj,
                                    budget=10000,
                                    user_instruction=ch_user_instr,
                                )
                            else:
                                ctx_bundle = {
                                    "text": ctx.parameters.get("tender_text", "")[:10000],
                                    "tender_raw_text": ctx.parameters.get("tender_text", ""),
                                    "score_items": [],
                                    "star_items": [],
                                    "chapter_type": None,
                                    "target_words": 3000,
                                }
                            active_chapters[cid] = ctitle
                            await _emit_content_subprogress()

                            async def _on_fb_sec_prog(
                                k: int, n_tot: int, stitle: str, _st: str, _cid: str = cid
                            ) -> None:
                                active_sub_info[_cid] = (k, n_tot, stitle)
                                await _emit_content_subprogress()

                            try:
                                ch_ctx = SkillContext(
                                    project_id=project_id,
                                    db=ctx.db,
                                    llm=stage_llm,
                                    parameters={
                                        "mode": gen_mode,
                                        "chapter_title": ctitle,
                                        "chapter_outline": ch_outline_text,
                                        "tender_context": ctx_bundle["text"],
                                        "tender_raw_text": ctx_bundle.get("tender_raw_text") or ctx.parameters.get("tender_text", ""),
                                        "outline_tree": outline_tree,
                                        "outline_manifest": ctx_bundle.get("outline_manifest", ""),
                                        "project_info": ctx_bundle.get("project_info"),
                                        "scoped_context": ctx_bundle.get("scoped_context"),
                                        "cert_plan": pipeline_cert_plan,
                                        "score_items": ctx_bundle.get("score_items") or [],
                                        "star_items": ctx_bundle.get("star_items") or [],
                                        "chapter_type": ctx_bundle.get("chapter_type"),
                                        "word_count": ctx_bundle.get("target_words", 3000),
                                        "user_supplement": ch_supplement,
                                        "revision_history": ch_revisions,
                                        "company_context": pipeline_company_ctx,
                                        "is_dark_bid": pipeline_is_dark_bid,
                                        "section_progress_callback": _on_fb_sec_prog,
                                        "cancel_event": cancel_event,
                                    },
                                )
                                ch_res = await content_cls().safe_execute(ch_ctx)
                                if cancel_event is not None and cancel_event.is_set():
                                    raise asyncio.CancelledError("任务已取消")
                                if ch_res.success and isinstance(ch_res.data, dict) and ch_res.data.get("content"):
                                    body = str(ch_res.data["content"])
                                    async with write_lock:
                                        await save_chapter_content(
                                            ctx.db,
                                            project_id,
                                            cid,
                                            body,
                                            mode=gen_mode,
                                            status="generated",
                                            source="ai_generate",
                                        )
                                        if commit_each_stage:
                                            await ctx.db.commit()
                                    results_by_id[cid] = body
                                    completed_chs += 1
                            finally:
                                active_chapters.pop(cid, None)
                                active_sub_info.pop(cid, None)
                                if cancel_event is None or not cancel_event.is_set():
                                    await _emit_content_subprogress()
                        if not commit_each_stage:
                            await ctx.db.flush()

                    # 同分册跨章节证照确定性去重对账（独立分册间互不误删）
                    if not pipeline_is_dark_bid and len(results_by_id) >= 2:
                        ordered_ch_dicts = [
                            {"id": cid, "title": ctitle, "content": results_by_id[cid]}
                            for cid, ctitle in chapter_order
                            if cid in results_by_id
                        ]
                        deduped_chs = deduplicate_volume_chapters(ordered_ch_dicts, outline_tree)
                        changed_ids: list[tuple[str, str]] = []
                        for orig, upd in zip(ordered_ch_dicts, deduped_chs):
                            if upd["content"] != orig["content"]:
                                results_by_id[orig["id"]] = upd["content"]
                                changed_ids.append((orig["id"], upd["content"]))
                        if changed_ids:
                            try:
                                for cid_chg, new_body in changed_ids:
                                    await save_chapter_content(
                                        ctx.db,
                                        project_id,
                                        cid_chg,
                                        new_body,
                                        mode=gen_mode,
                                        status="generated",
                                        source="ai_generate",
                                    )
                                if commit_each_stage:
                                    await ctx.db.commit()
                                else:
                                    await ctx.db.flush()
                            except Exception as dedup_save_err:
                                logger.warning(f"[流水线] 跨章证照去重回写异常: {dedup_save_err}")

                    # 按章节原始 sort_order 组装 bid_text，保持输出顺序稳定（不触碰已 expire 的 ORM 实例）
                    generated_parts = [
                        f"## {ctitle}\n{results_by_id[cid]}"
                        for cid, ctitle in chapter_order
                        if cid in results_by_id
                    ]
                    ctx.parameters["bid_text"] = "\n\n".join(generated_parts)
                    return {
                        "success": len(generated_parts) > 0,
                        "data": {"generated_count": len(generated_parts), "total_chapters": total_chs},
                        "error": None if generated_parts else "章节正文生成失败",
                        "warnings": [],
                    }

            # 第 5 阶段 format：若未提供现成 docx 路径，先调用 bid_docx_export 组装排版 Word
            if stage["id"] == "format" and not ctx.parameters.get("file_path") and ctx.db is not None:
                export_cls = registry.get("bid_docx_export")
                exp_res = await export_cls().safe_execute(
                    SkillContext(
                        project_id=project_id,
                        db=ctx.db,
                        llm=stage_llm,
                        parameters={
                            "project_id": project_id,
                            "template": ctx.parameters.get("template", "default"),
                        },
                    )
                )
                if exp_res.success and (exp_res.data or {}).get("output_path"):
                    ctx.parameters["file_path"] = exp_res.data["output_path"]
                    await self._advance_project_status(
                        ctx.db,
                        project_id,
                        ProjectStatus.FORMATTING.value,
                        commit=commit_each_stage,
                    )
                    return {
                        "success": True,
                        "data": exp_res.data,
                        "error": None,
                        "warnings": exp_res.warnings,
                    }
                return {"success": False, "error": exp_res.error or "组装Word文档失败"}

            # 第 7 阶段 export：若导出 PDF 但缺少前置 docx 路径，自动先调 bid_docx_export 生成 Word 再转 PDF
            if stage["id"] == "export" and str(ctx.parameters.get("output_format", "pdf")).lower() == "pdf":
                format_data = prev_results.get("format", {}).get("data") or {}
                existing_input = str(format_data.get("output_path") or ctx.parameters.get("file_path") or "").strip()
                if (not existing_input or not Path(existing_input).exists()) and ctx.db is not None:
                    export_docx_cls = registry.get("bid_docx_export")
                    if not export_docx_cls:
                        return {"success": False, "error": "Skill未注册: bid_docx_export"}
                    exp_res = await export_docx_cls().safe_execute(
                        SkillContext(
                            project_id=project_id,
                            db=ctx.db,
                            llm=stage_llm,
                            parameters={
                                "project_id": project_id,
                                "template": ctx.parameters.get("template", "default"),
                            },
                        )
                    )
                    if not exp_res.success or not (exp_res.data or {}).get("output_path"):
                        return {"success": False, "error": exp_res.error or "导出PDF前组装Word文档失败"}
                    ctx.parameters["file_path"] = exp_res.data["output_path"]

            skill_name = stage["skill"]
            if stage["id"] == "export" and str(ctx.parameters.get("output_format", "pdf")).lower() == "docx":
                skill_name = "bid_docx_export"

            skill_class = registry.get(skill_name)
            if not skill_class:
                return {"success": False, "error": f"Skill未注册: {skill_name}"}

            # 当从 outline/content 中段启动缺少 prev_results["interpret"] 时，自动从 DB Analysis 补齐上下文
            effective_prev = prev_results
            if stage["id"] in ("outline", "content") and ctx.db is not None and not (prev_results.get("interpret") or {}).get("data"):
                db_analysis_data = await self._load_analysis_data_from_db(ctx.db, project_id)
                if db_analysis_data:
                    effective_prev = dict(prev_results)
                    effective_prev["interpret"] = {"success": True, "data": db_analysis_data}

            skill = skill_class()
            stage_ctx = SkillContext(
                project_id=project_id,
                db=ctx.db,
                llm=stage_llm,
                parameters=self._build_stage_params(stage, effective_prev, ctx),
            )

            result = await skill.safe_execute(stage_ctx)
            # interpret 产出同步落库并立即 commit，避免持锁跨越后续大纲/正文 LLM 调用
            if stage["id"] == "interpret" and result.success and ctx.db is not None and isinstance(result.data, dict):
                from services.interpret.persistence import upsert_analysis
                from services.interpret.skills.scoring_matrix_skill import build_matrix_from_dimensions

                dims = result.data.get("dimensions")
                s_mat = result.data.get("scoring_matrix") or (
                    build_matrix_from_dimensions(dims) if isinstance(dims, dict) else None
                )
                await upsert_analysis(
                    ctx.db,
                    project_id,
                    dimensions=dims if isinstance(dims, dict) else None,
                    scoring_matrix=s_mat if isinstance(s_mat, dict) and s_mat else None,
                    risk_flags=result.data.get("risk_flags") if isinstance(result.data.get("risk_flags"), dict) else None,
                    sections=result.data.get("sections") if isinstance(result.data.get("sections"), list) else None,
                    merge=True,
                )
                if commit_each_stage:
                    await ctx.db.commit()
            # outline 产出同步落库并立即 commit
            elif stage["id"] == "outline" and result.success and ctx.db is not None:
                outline_data = (result.data or {}).get("outline")
                if isinstance(outline_data, dict) and outline_data.get("chapters"):
                    from services.generate.persistence import upsert_outline

                    await upsert_outline(
                        ctx.db,
                        project_id,
                        outline_data,
                        mode=str((result.data or {}).get("mode") or "aligned"),
                        score_mapping=outline_data.get("score_mapping")
                        if isinstance(outline_data.get("score_mapping"), dict)
                        else {},
                    )
                    if commit_each_stage:
                        await ctx.db.commit()
            elif stage["id"] == "format" and result.success and ctx.db is not None:
                await self._advance_project_status(
                    ctx.db,
                    project_id,
                    ProjectStatus.FORMATTING.value,
                    commit=commit_each_stage,
                )
            elif stage["id"] == "export" and result.success and ctx.db is not None:
                await self._advance_project_status(
                    ctx.db,
                    project_id,
                    ProjectStatus.COMPLETED.value,
                    commit=commit_each_stage,
                )
            elif result.success and ctx.db is not None and commit_each_stage:
                await ctx.db.commit()
            return {
                "success": result.success,
                "data": result.data,
                "error": result.error,
                "warnings": result.warnings,
            }
        except asyncio.CancelledError:
            if ctx.db is not None and commit_each_stage:
                try:
                    await ctx.db.rollback()
                except Exception:
                    pass
            raise
        except Exception as e:
            if ctx.db is not None and commit_each_stage:
                try:
                    await ctx.db.rollback()
                except Exception:
                    pass
            return {"success": False, "error": str(e)}

    def _build_stage_params(
        self, stage: dict, prev_results: dict, ctx: SkillContext
    ) -> dict:
        project_id = ctx.parameters.get("project_id") or ctx.project_id or ""
        base_params = {"project_id": project_id}

        if stage["id"] == "interpret":
            base_params["document_text"] = ctx.parameters.get("tender_text", "")

        elif stage["id"] == "outline":
            interpret_data = prev_results.get("interpret", {}).get("data", {})
            base_params["mode"] = "aligned"
            base_params["document_text"] = ctx.parameters.get("tender_text", "")
            # 优先使用已有评分矩阵，其次从 key_points / dimensions 推导
            scoring_matrix = interpret_data.get("scoring_matrix") or {}
            if not scoring_matrix and isinstance(interpret_data.get("key_points"), dict):
                from services.interpret.skills.scoring_matrix_skill import (
                    build_matrix_from_key_points,
                )

                scoring_matrix = build_matrix_from_key_points(interpret_data["key_points"])
            if not scoring_matrix:
                from services.interpret.skills.scoring_matrix_skill import (
                    build_matrix_from_dimensions,
                )

                scoring_matrix = build_matrix_from_dimensions(
                    interpret_data.get("dimensions", {})
                )
            base_params["scoring_matrix"] = scoring_matrix
            if interpret_data.get("analysis_context"):
                base_params["analysis_context"] = interpret_data["analysis_context"]
            if ctx.parameters.get("available_docs"):
                base_params["available_docs"] = ctx.parameters["available_docs"]
            if ctx.parameters.get("outline_feedback") or ctx.parameters.get("feedback"):
                base_params["feedback"] = str(
                    ctx.parameters.get("outline_feedback") or ctx.parameters.get("feedback") or ""
                ).strip()

        elif stage["id"] == "content":
            outline_data = prev_results.get("outline", {}).get("data", {})
            base_params["chapter_title"] = ctx.parameters.get("chapter_title", "")
            base_params["chapter_outline"] = json.dumps(
                outline_data.get("outline", {}), ensure_ascii=False
            )
            base_params["tender_context"] = ctx.parameters.get("tender_text", "")[:4000]
            interpret_data = prev_results.get("interpret", {}).get("data", {})
            base_params["mandatory_requirements"] = interpret_data.get(
                "mandatory_requirements", []
            )

        elif stage["id"] == "check":
            base_params["tender_text"] = ctx.parameters.get("tender_text", "")
            base_params["bid_text"] = ctx.parameters.get("bid_text", "")

        elif stage["id"] == "format":
            base_params["file_path"] = ctx.parameters.get("file_path", "")
            base_params["mode"] = "format"

        elif stage["id"] == "final_check":
            base_params["tender_text"] = ctx.parameters.get("tender_text", "")
            base_params["bid_text"] = ctx.parameters.get("bid_text", "")
            check_data = prev_results.get("check", {}).get("data", {})
            base_params["check_results"] = check_data

        elif stage["id"] == "export":
            format_data = prev_results.get("format", {}).get("data", {})
            input_path = str(format_data.get("output_path") or ctx.parameters.get("file_path") or "")
            output_format = str(ctx.parameters.get("output_format", "pdf")).lower()
            base_params["input_path"] = input_path
            base_params["output_format"] = output_format
            base_params["template"] = ctx.parameters.get("template", "default")
            if output_format == "pdf" and input_path:
                base_params["output_dir"] = str(Path(input_path).parent)

        return base_params
