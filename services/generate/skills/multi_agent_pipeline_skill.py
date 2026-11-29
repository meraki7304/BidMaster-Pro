from __future__ import annotations

import asyncio
import json
import logging
from typing import Any

from core.skill_engine.base import Skill, SkillContext, SkillResult

logger = logging.getLogger(__name__)

PIPELINE_STAGES = [
    {
        "id": "interpret",
        "name": "招标解读Agent",
        "description": "解读招标文件，提取关键信息",
        "skill": "tender_interpret",
        "gate": "interpret_review",
        "round": 1,
    },
    {
        "id": "outline",
        "name": "大纲生成Agent",
        "description": "根据解读结果生成投标大纲",
        "skill": "outline_gen",
        "gate": "outline_review",
        "round": 2,
    },
    {
        "id": "content",
        "name": "内容生成Agent",
        "description": "根据大纲逐章节生成内容",
        "skill": "content_gen",
        "gate": "content_review",
        "round": 3,
    },
    {
        "id": "check",
        "name": "质量检查Agent",
        "description": "对生成内容进行合规性和质量检查",
        "skill": "compliance_check",
        "gate": "check_review",
        "round": 4,
    },
    {
        "id": "format",
        "name": "格式排版Agent",
        "description": "对文档进行格式排版和美化",
        "skill": "docx_format",
        "gate": "format_review",
        "round": 5,
    },
    {
        "id": "final_check",
        "name": "终审Agent",
        "description": "最终全面检查，确保无遗漏",
        "skill": "full_check",
        "gate": "final_review",
        "round": 6,
    },
    {
        "id": "export",
        "name": "导出Agent",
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
        max_concurrent = ctx.parameters.get("max_concurrent", 3)

        if not project_id:
            return SkillResult(success=False, error="缺少project_id")

        # 自动从数据库补齐 tender_text / bid_text，避免调用方未传文本导致流水线中断
        if ctx.db is not None:
            from sqlalchemy import select
            from services.models import Chapter, Project
            from services.routers.interpret import get_project_tender_text

            proj = (await ctx.db.execute(select(Project).where(Project.id == project_id))).scalar_one_or_none()
            if proj and not ctx.parameters.get("tender_text"):
                ctx.parameters["tender_text"] = await get_project_tender_text(ctx.db, proj)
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

        for round_num in sorted_rounds:
            round_stages = rounds[round_num]

            if len(round_stages) == 1:
                result = await self._execute_stage_with_gate(
                    round_stages[0], ctx, stage_results, skip_gates, project_id
                )
                stage_results[round_stages[0]["id"]] = result
                if not result.get("success", False) and not skip_gates:
                    errors.append({
                        "stage": round_stages[0]["id"],
                        "error": result.get("error", "Unknown error"),
                    })
                    break
            else:
                semaphore = asyncio.Semaphore(max_concurrent)

                async def _run_concurrent(stg):
                    async with semaphore:
                        return stg["id"], await self._execute_stage_with_gate(
                            stg, ctx, stage_results, skip_gates, project_id
                        )

                tasks = [_run_concurrent(stg) for stg in round_stages]
                round_results = await asyncio.gather(*tasks, return_exceptions=True)

                should_break = False
                for res in round_results:
                    if isinstance(res, Exception):
                        errors.append({"stage": "unknown", "error": str(res)})
                        should_break = True
                        continue
                    stage_id, result = res
                    stage_results[stage_id] = result
                    if not result.get("success", False) and not skip_gates:
                        errors.append({
                            "stage": stage_id,
                            "error": result.get("error", "Unknown error"),
                        })
                        should_break = True

                if should_break and not skip_gates:
                    break

        completed_stages = len(stage_results)
        total_stages = len(stages_to_run)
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
                        f"闸门 {prev_gate} 未确认：请先在「流程闸门」中审核通过"
                        f"「{prev_name}」的结果，再继续执行"
                    ),
                    "gate_blocked": True,
                    "gate_name": prev_gate,
                }

        stage_result = await self._execute_stage(stage, ctx, prev_results)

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

    async def _execute_stage(
        self, stage: dict, ctx: SkillContext, prev_results: dict
    ) -> dict:
        from core.skill_engine.registry import SkillRegistry
        from services.llm_factory import AgentDisabledError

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
            # 第 3 阶段 content：若已有大纲章节，逐章生成并落库（每章单独 commit，绝不跨 LLM 持 SQLite 写锁）
            if stage["id"] == "content" and ctx.db is not None and not ctx.parameters.get("chapter_title"):
                from sqlalchemy import select
                from services.generate.persistence import save_chapter_content, upsert_outline
                from services.models import Chapter, Outline, Project
                from services.routers.generate import (
                    _build_chapter_tender_context_bundle,
                    _extract_chapter_outline,
                )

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
                if outline_tree and isinstance(outline_tree, dict) and outline_tree.get("chapters"):
                    outline_obj = await upsert_outline(
                        ctx.db,
                        project_id,
                        outline_tree,
                        mode=ctx.parameters.get("outline_mode", "aligned"),
                        score_mapping=outline_tree.get("score_mapping")
                        if isinstance(outline_tree.get("score_mapping"), dict)
                        else None,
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
                    generated_parts: list[str] = []
                    for ch in chapters:
                        if ch.content and ch.content.strip():
                            generated_parts.append(f"## {ch.title}\n{ch.content}")
                            continue
                        ch_outline_text = _extract_chapter_outline(outline_obj, ch.title)
                        if proj_obj is not None:
                            ctx_bundle = await _build_chapter_tender_context_bundle(
                                ctx.db,
                                proj_obj,
                                ch.title,
                                ch_outline_text,
                                chapter_id=ch.id,
                                outline=outline_obj,
                                budget=10000,
                            )
                        else:
                            ctx_bundle = {
                                "text": ctx.parameters.get("tender_text", "")[:10000],
                                "score_items": [],
                                "star_items": [],
                                "chapter_type": None,
                                "target_words": 3000,
                            }
                        ch_ctx = SkillContext(
                            project_id=project_id,
                            db=ctx.db,
                            llm=stage_llm,
                            parameters={
                                "mode": gen_mode,
                                "chapter_title": ch.title,
                                "chapter_outline": ch_outline_text,
                                "tender_context": ctx_bundle["text"],
                                "score_items": ctx_bundle.get("score_items") or [],
                                "star_items": ctx_bundle.get("star_items") or [],
                                "chapter_type": ctx_bundle.get("chapter_type"),
                                "word_count": ctx_bundle.get("target_words", 3000),
                            },
                        )
                        # 先完成本章 LLM 生成，再写入并立即 commit 释放写锁
                        ch_res = await content_cls().safe_execute(ch_ctx)
                        if ch_res.success and isinstance(ch_res.data, dict) and ch_res.data.get("content"):
                            body = str(ch_res.data["content"])
                            await save_chapter_content(
                                ctx.db,
                                project_id,
                                ch.id,
                                body,
                                mode=gen_mode,
                                status="generated",
                                source="ai_generate",
                            )
                            if commit_each_stage:
                                await ctx.db.commit()
                            generated_parts.append(f"## {ch.title}\n{body}")
                    if not commit_each_stage:
                        await ctx.db.flush()
                    ctx.parameters["bid_text"] = "\n\n".join(generated_parts)
                    return {
                        "success": len(generated_parts) > 0,
                        "data": {"generated_count": len(generated_parts), "total_chapters": len(chapters)},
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
                    return {
                        "success": True,
                        "data": exp_res.data,
                        "error": None,
                        "warnings": exp_res.warnings,
                    }
                return {"success": False, "error": exp_res.error or "组装Word文档失败"}

            skill_name = stage["skill"]
            if stage["id"] == "export" and str(ctx.parameters.get("output_format", "pdf")).lower() == "docx":
                skill_name = "bid_docx_export"

            skill_class = registry.get(skill_name)
            if not skill_class:
                return {"success": False, "error": f"Skill未注册: {skill_name}"}

            skill = skill_class()
            stage_ctx = SkillContext(
                project_id=project_id,
                db=ctx.db,
                llm=stage_llm,
                parameters=self._build_stage_params(stage, prev_results, ctx),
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
            elif result.success and ctx.db is not None and commit_each_stage:
                await ctx.db.commit()
            return {
                "success": result.success,
                "data": result.data,
                "error": result.error,
                "warnings": result.warnings,
            }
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
            # TenderInterpretSkill 只产出 dimensions，评分矩阵从 scoring 维度推导
            scoring_matrix = interpret_data.get("scoring_matrix") or {}
            if not scoring_matrix:
                from services.interpret.skills.scoring_matrix_skill import (
                    build_matrix_from_dimensions,
                )

                scoring_matrix = build_matrix_from_dimensions(
                    interpret_data.get("dimensions", {})
                )
            base_params["scoring_matrix"] = scoring_matrix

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
            base_params["input_path"] = format_data.get("output_path", ctx.parameters.get("file_path", ""))
            base_params["output_format"] = ctx.parameters.get("output_format", "pdf")

        return base_params
