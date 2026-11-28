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

    async def _execute_stage(
        self, stage: dict, ctx: SkillContext, prev_results: dict
    ) -> dict:
        from core.skill_engine.registry import SkillRegistry

        registry = SkillRegistry.instance()
        project_id = ctx.parameters.get("project_id") or ctx.project_id or ""

        try:
            # 第 3 阶段 content：若已有大纲章节，逐章生成并落库，拼装完整 bid_text 供后续检查和导出
            if stage["id"] == "content" and ctx.db is not None and not ctx.parameters.get("chapter_title"):
                from sqlalchemy import select
                from services.models import Chapter, Outline
                from services.routers.generate import _sync_chapters_from_outline

                outline_obj = (
                    await ctx.db.execute(select(Outline).where(Outline.project_id == project_id))
                ).scalar_one_or_none()
                outline_tree = (
                    (prev_results.get("outline", {}).get("data") or {}).get("outline")
                    or (outline_obj.tree if outline_obj else None)
                    or {}
                )
                if outline_tree and isinstance(outline_tree, dict) and outline_tree.get("chapters"):
                    if outline_obj is None:
                        outline_obj = Outline(project_id=project_id, mode="aligned", tree=outline_tree)
                        ctx.db.add(outline_obj)
                        await ctx.db.flush()
                    await _sync_chapters_from_outline(ctx.db, project_id, outline_obj, outline_tree)

                chapters = list(
                    (
                        await ctx.db.execute(
                            select(Chapter).where(Chapter.project_id == project_id).order_by(Chapter.sort_order)
                        )
                    ).scalars().all()
                )
                if chapters:
                    content_cls = registry.get("content_gen")
                    generated_parts: list[str] = []
                    for ch in chapters:
                        if ch.content and ch.content.strip():
                            generated_parts.append(f"## {ch.title}\n{ch.content}")
                            continue
                        ch_ctx = SkillContext(
                            project_id=project_id,
                            db=ctx.db,
                            llm=ctx.llm,
                            parameters={
                                "mode": ctx.parameters.get("mode", "A"),
                                "chapter_title": ch.title,
                                "chapter_outline": json.dumps(outline_tree, ensure_ascii=False)[:3000],
                                "tender_context": ctx.parameters.get("tender_text", "")[:4000],
                            },
                        )
                        ch_res = await content_cls().safe_execute(ch_ctx)
                        if ch_res.success and isinstance(ch_res.data, dict) and ch_res.data.get("content"):
                            ch.content = ch_res.data["content"]
                            ch.status = "generated"
                            ch.word_count = len(ch.content)
                            generated_parts.append(f"## {ch.title}\n{ch.content}")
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
                        llm=ctx.llm,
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
                llm=ctx.llm,
                parameters=self._build_stage_params(stage, prev_results, ctx),
            )

            result = await skill.safe_execute(stage_ctx)
            # outline 产出同步落库，保证后续阶段可读
            if stage["id"] == "outline" and result.success and ctx.db is not None:
                outline_data = (result.data or {}).get("outline")
                if isinstance(outline_data, dict) and outline_data.get("chapters"):
                    from sqlalchemy import select
                    from services.models import Outline
                    from services.routers.generate import _sync_chapters_from_outline

                    existing = (
                        await ctx.db.execute(select(Outline).where(Outline.project_id == project_id))
                    ).scalar_one_or_none()
                    if existing:
                        existing.tree = outline_data
                        existing.score_mapping = outline_data.get("score_mapping", {})
                    else:
                        existing = Outline(
                            project_id=project_id,
                            mode="aligned",
                            tree=outline_data,
                            score_mapping=outline_data.get("score_mapping", {}),
                        )
                        ctx.db.add(existing)
                    await ctx.db.flush()
                    await _sync_chapters_from_outline(ctx.db, project_id, existing, outline_data)
            return {
                "success": result.success,
                "data": result.data,
                "error": result.error,
                "warnings": result.warnings,
            }
        except Exception as e:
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
