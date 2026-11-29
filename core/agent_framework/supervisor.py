from __future__ import annotations

import asyncio
import logging
import re
from typing import Any

from core.agent_framework.agent import Agent
from core.agent_framework.pipeline_templates import (
    OPTIONAL_STEPS,
    PIPELINE_TEMPLATES,
    _step,
)
from core.agent_framework.types import AgentResult

logger = logging.getLogger(__name__)

ERROR_STRATEGY_RULES = [
    ("*",                "timeout",              "retry",  {"max_retries": 2, "backoff_s": 5}),
    ("check",            "critical",             "goto",   {"target": "content", "max_retries": 2}),
    ("check",            "*",                    "retry",  {"max_retries": 1}),
    ("*",                "rate_limit",           "retry",  {"max_retries": 3, "backoff_s": 10}),
    ("interpret",        "*",                    "retry",  {"max_retries": 1}),
    ("format|export",    "*",                    "skip",   {}),
    ("*",                "*",                    "llm",    {}),
]


class ErrorStrategyEngine:

    def __init__(self, rules: list | None = None):
        self.rules = rules or ERROR_STRATEGY_RULES
        self._compile_rules()

    def _compile_rules(self):
        self._compiled = []
        for step_pattern, err_pattern, action, params in self.rules:
            step_re_str = step_pattern.replace("*", ".*")
            err_re_str = err_pattern.replace("*", ".*")
            self._compiled.append({
                "step_re": re.compile(f"^({step_re_str})$"),
                "err_re": re.compile(err_re_str),  # 无锚点，子串匹配
                "action": action,
                "params": params,
            })

    def decide(self, step_id: str, error: str) -> tuple[str, dict]:
        for rule in self._compiled:
            if rule["step_re"].match(step_id) and rule["err_re"].search(error):
                return rule["action"], rule["params"]
        return "llm", {}


class SupervisorAgent(Agent):

    name = "supervisor"
    description = "主管Agent：模板化流程编排，异常时LLM决策"
    available_tools = ["delegate_to_agent", "ask_human"]

    async def run(self, task: str, **kwargs) -> AgentResult:
        pipeline_type = kwargs.get("pipeline_type", "bid_generation")
        project_id = kwargs.get("project_id", "")
        completed_steps = list(kwargs.get("completed_steps") or [])
        pause_on_review = bool(kwargs.get("pause_on_review", False))
        progress_callback = kwargs.get("progress_callback")

        template = PIPELINE_TEMPLATES.get(pipeline_type)
        if template:
            plan = list(template.items())
        else:
            plan = await self._llm_plan(task, project_id)

        self.strategy = ErrorStrategyEngine()

        results, step_log, final_status, error_msg = await self._execute_plan(
            plan,
            project_id,
            pipeline_type,
            completed_steps=completed_steps,
            pause_on_review=pause_on_review,
            progress_callback=progress_callback,
        )

        is_success = final_status in ("completed", "awaiting_review")
        return AgentResult(
            success=is_success,
            error=error_msg if not is_success else None,
            data={
                "results": results,
                "step_log": step_log,
                "status": final_status,
                "used_template": template is not None,
            },
        )

    async def _save_checkpoint_safe(
        self,
        *,
        project_id: str,
        step_id: str,
        pipeline_type: str,
        completed_steps: list[str],
        step_results: dict[str, Any],
        step_log: list[dict[str, Any]],
        retry_counts: dict[str, int],
        status: str,
    ) -> None:
        if not self.ctx.checkpoint:
            return
        try:
            errors = [
                sl
                for sl in step_log
                if sl.get("status")
                not in ("completed", "skipped", "skipped_by_llm", "skipped_disabled", "skipped_completed")
            ]
            await self.ctx.checkpoint.save(
                project_id=project_id,
                step_id=step_id,
                pipeline_type=pipeline_type,
                completed_steps=completed_steps,
                step_results=step_results,
                errors=errors,
                retry_counts=retry_counts,
                status=status,
                step_log=step_log,
            )
        except Exception as exc:
            logger.warning("保存检查点失败(project=%s, step=%s): %s", project_id, step_id, exc)

    async def _execute_plan(
        self,
        plan: list,
        project_id: str,
        pipeline_type: str,
        *,
        completed_steps: list[str] | None = None,
        pause_on_review: bool = False,
        progress_callback=None,
    ) -> tuple[dict[str, Any], list[dict[str, Any]], str, str | None]:
        """执行计划（含配置化策略异常处理 + goto 回退 + 断点跳过 + 停用降级/中止）。"""
        from services.llm_factory import AgentDisabledError

        results: dict[str, Any] = {}
        step_log: list[dict[str, Any]] = []
        retry_counts: dict[str, int] = {}
        goto_targets: dict[str, int] = {}
        completed_set: set[str] = set(completed_steps or [])
        completed_order: list[str] = list(completed_steps or [])

        step_index: dict[str, int] = {}
        for i, (sid, _) in enumerate(plan):
            step_index[sid] = i

        idx = 0
        total_steps = max(len(plan), 1)
        last_step_id = plan[0][0] if plan else ""

        while idx < len(plan):
            step_id, step_def = plan[idx]
            last_step_id = step_id

            # 断点恢复：跳过已完成步骤
            if step_id in completed_set:
                step_log.append({"step": step_id, "status": "skipped_completed"})
                idx += 1
                continue

            if progress_callback:
                try:
                    progress_callback(idx / total_steps, f"正在执行步骤: {step_id}")
                except Exception:
                    pass

            agent = self.ctx.agent_pool.get_or_create(step_def["agent"], project_id, self.ctx)
            is_optional = bool(step_def.get("optional")) or step_id in OPTIONAL_STEPS
            step_done = False
            jumped = False

            while not step_done:
                try:
                    if not getattr(agent, "enabled", True):
                        raise AgentDisabledError(
                            getattr(agent, "config_key", "") or agent.name,
                            getattr(agent, "description", "") or agent.name,
                        )
                    result = await asyncio.wait_for(
                        agent.run(
                            step_def["task"],
                            project_id=project_id,
                            previous_results=results,
                        ),
                        timeout=step_def.get("timeout", 180),
                    )
                except AgentDisabledError as disabled_exc:
                    if is_optional:
                        step_log.append({
                            "step": step_id,
                            "status": "skipped_disabled",
                            "reason": str(disabled_exc),
                        })
                        step_done = True
                        break
                    err_msg = str(disabled_exc)
                    step_log.append({
                        "step": step_id,
                        "status": "failed",
                        "error": err_msg,
                        "code": "AGENT_DISABLED",
                    })
                    await self._save_checkpoint_safe(
                        project_id=project_id,
                        step_id=step_id,
                        pipeline_type=pipeline_type,
                        completed_steps=completed_order,
                        step_results=results,
                        step_log=step_log,
                        retry_counts=retry_counts,
                        status="failed",
                    )
                    return results, step_log, "failed", err_msg
                except asyncio.TimeoutError:
                    result = AgentResult(success=False, error="timeout")
                except Exception as exc:
                    result = AgentResult(success=False, error=str(exc) or type(exc).__name__)

                if result.success:
                    # 每步成功后立即提交本步 persist 落库数据，释放 SQLite WAL 写锁，
                    # 防止跨越后续步骤的 LLM 调用持锁，并确保 resume 时前序步骤数据已在库
                    if self.ctx.db is not None and hasattr(self.ctx.db, "commit"):
                        await self.ctx.db.commit()

                    results[step_id] = result.data
                    step_log.append({"step": step_id, "status": "completed"})
                    if step_id not in completed_set:
                        completed_set.add(step_id)
                        completed_order.append(step_id)

                    if pause_on_review and step_def.get("require_review"):
                        await self._save_checkpoint_safe(
                            project_id=project_id,
                            step_id=step_id,
                            pipeline_type=pipeline_type,
                            completed_steps=completed_order,
                            step_results=results,
                            step_log=step_log,
                            retry_counts=retry_counts,
                            status="awaiting_review",
                        )
                        return results, step_log, "awaiting_review", None

                    await self._save_checkpoint_safe(
                        project_id=project_id,
                        step_id=step_id,
                        pipeline_type=pipeline_type,
                        completed_steps=completed_order,
                        step_results=results,
                        step_log=step_log,
                        retry_counts=retry_counts,
                        status="in_progress",
                    )
                    step_done = True
                    break

                err_text = result.error or "unknown"
                action, params = self.strategy.decide(step_id, err_text)
                retry_key = f"{step_id}_{action}"
                retry_counts[retry_key] = retry_counts.get(retry_key, 0) + 1
                max_r = params.get("max_retries", 1)

                if action == "retry" and retry_counts[retry_key] <= max_r:
                    backoff = params.get("backoff_s", 0)
                    if backoff:
                        await asyncio.sleep(backoff)
                    continue
                elif action == "goto":
                    target = params["target"]
                    goto_targets[target] = goto_targets.get(target, 0) + 1
                    if goto_targets[target] > 2:
                        step_log.append({
                            "step": step_id,
                            "status": "goto_limit_exceeded",
                            "target": target,
                            "error": err_text,
                        })
                        await self._save_checkpoint_safe(
                            project_id=project_id,
                            step_id=step_id,
                            pipeline_type=pipeline_type,
                            completed_steps=completed_order,
                            step_results=results,
                            step_log=step_log,
                            retry_counts=retry_counts,
                            status="failed",
                        )
                        return results, step_log, "failed", err_text
                    results.pop(target, None)
                    completed_set.discard(target)
                    if target in completed_order:
                        completed_order.remove(target)
                    step_log.append({"step": step_id, "status": f"goto_{target}"})
                    idx = step_index.get(target, idx)
                    jumped = True
                    step_done = True
                    break
                elif action == "skip":
                    step_log.append({"step": step_id, "status": "skipped", "error": err_text})
                    step_done = True
                    break
                elif action == "llm":
                    try:
                        llm_decision = await self._llm_decide_failure(
                            step_id, err_text, pipeline_type
                        )
                    except Exception as llm_err:
                        logger.warning("LLM 故障裁决失败，按 abort 处理: %s", llm_err)
                        llm_decision = {"action": "abort"}
                    llm_action = (
                        llm_decision.get("action", "abort")
                        if isinstance(llm_decision, dict)
                        else "abort"
                    )
                    llm_retry_key = f"{step_id}_llm"
                    retry_counts[llm_retry_key] = retry_counts.get(llm_retry_key, 0) + 1

                    if llm_action == "retry" and retry_counts[llm_retry_key] <= 1:
                        continue
                    elif llm_action == "skip":
                        step_log.append({"step": step_id, "status": "skipped_by_llm", "error": err_text})
                        step_done = True
                        break
                    else:
                        step_log.append({"step": step_id, "status": "failed", "error": err_text})
                        await self._save_checkpoint_safe(
                            project_id=project_id,
                            step_id=step_id,
                            pipeline_type=pipeline_type,
                            completed_steps=completed_order,
                            step_results=results,
                            step_log=step_log,
                            retry_counts=retry_counts,
                            status="failed",
                        )
                        return results, step_log, "failed", err_text
                else:
                    step_log.append({"step": step_id, "status": "failed", "error": err_text})
                    await self._save_checkpoint_safe(
                        project_id=project_id,
                        step_id=step_id,
                        pipeline_type=pipeline_type,
                        completed_steps=completed_order,
                        step_results=results,
                        step_log=step_log,
                        retry_counts=retry_counts,
                        status="failed",
                    )
                    return results, step_log, "failed", err_text

            if not jumped:
                idx += 1

        # 全部步骤执行完毕，写入 completed 终态
        await self._save_checkpoint_safe(
            project_id=project_id,
            step_id=last_step_id,
            pipeline_type=pipeline_type,
            completed_steps=completed_order,
            step_results=results,
            step_log=step_log,
            retry_counts=retry_counts,
            status="completed",
        )
        return results, step_log, "completed", None

    async def _llm_plan(self, task: str, project_id: str) -> list:
        messages = [
            {
                "role": "system",
                "content": (
                    "你是投标业务流程主管。请为以下任务规划执行步骤，"
                    "每个步骤必须包含：id(步骤ID)、agent(执行的Agent名)、"
                    "task(任务描述)、timeout(超时秒数，默认180)、"
                    "require_review(是否需要人工审核，默认false)。"
                ),
            },
            {"role": "user", "content": task},
        ]
        plan = await self.ctx.llm.collect_json(messages=messages, temperature=0.2)
        return [
            (
                s["id"],
                {
                    "agent": s.get("agent", s.get("id", "")),
                    "task": s.get("task", s.get("description", s.get("id", ""))),
                    "timeout": s.get("timeout", 180),
                    "require_review": s.get("require_review", False),
                    "optional": bool(s.get("optional", False)),
                },
            )
            for s in plan.get("steps", [])
        ]

    async def _llm_decide_failure(self, step_id: str, error: str, pipeline_type: str) -> dict:
        messages = [
            {"role": "system", "content": "当前步骤失败，固定策略无法处理。请决定：abort(终止)/retry(重试)/skip(跳过)"},
            {"role": "user", "content": f"步骤: {step_id}, 错误: {error}, 流程: {pipeline_type}"},
        ]
        return await self.ctx.llm.collect_json(messages=messages, temperature=0.1)


__all__ = [
    "SupervisorAgent",
    "ErrorStrategyEngine",
    "ERROR_STRATEGY_RULES",
    "PIPELINE_TEMPLATES",
    "OPTIONAL_STEPS",
    "_step",
]
