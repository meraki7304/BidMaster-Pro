from __future__ import annotations

import logging

from core.skill_engine.base import Skill, SkillContext, SkillResult

logger = logging.getLogger(__name__)

# 正文排版约束：流式(SSE)与非流式(collect_json)共用，保证两条生成路径产出格式一致
FORMAT_RULES = (
    "不要在正文首行重复输出本章标题（导出时会自动生成章标题）；"
    "子标题层级使用中文序号（一、（一）、1.、（1））独占一行，不得包含句末句号或冒号，不要使用 # 号标题；"
    "正文段落中的并列要点用①②③编号或完整句子表述，不得使用 - 或 * 无序列表符；"
    "涉及技术参数响应、人员配置、实施计划、设备清单、报价明细等结构化数据时，请使用标准 Markdown 表格（| 列1 | 列2 |）呈现，并在表格上方一行标注表题注（如：表1-1 核心技术参数响应表）；"
    "在适合插入架构图、流程图的位置独占一行标注 [插图位置：具体图名]，并在下一行标注图题注（如：图1-1 系统总体架构图）；"
    "除上述表格线与必要的 **重点加粗** 外，禁止输出代码块反引号等其他 Markdown 标记。"
)

# B模式(纯知识库)在没有任何知识库资料时的显式错误，不再静默降级为 A
NO_KB_ERROR = (
    "当前没有可用的知识库资料，无法使用B模式(纯知识库)。"
    "请先在「知识库」中上传文档，或改用 A/C/D 模式"
)


class ContentGenSkill(Skill):
    name = "content_gen"
    description = "正文生成(四模式：A知识库+大纲/B纯知识库/C纯大纲/D自由生成)，支持自动配图"
    category = "generate"
    version = "2.1.0"
    triggers = ["生成", "撰写", "写内容"]

    @classmethod
    def build_messages(
        cls,
        mode: str,
        title: str,
        chapter_outline: str = "",
        tender_context: str = "",
        kb_context: str = "",
        word_count: int = 3000,
        json_output: bool = False,
        user_supplement: str = "",
        revision_instruction: str = "",
        existing_content: str = "",
    ) -> list[dict]:
        """按 UI 四模式语义构建对话消息（流式/非流式共用）。

        A=知识库+大纲（知识库作可选增强，缺失不报错）
        B=纯知识库（依赖 kb_context，缺失由调用方拦截）
        C=纯大纲（只依据大纲展开，不引入外部材料）
        D=自由生成（凭专业经验撰写）
        json_output=True 时要求模型返回 JSON（非流式 collect_json 路径）。
        """
        word = int(word_count or 3000)
        illustration_rule = "在适当位置标注[插图位置]以便后续插入配图。"

        if mode == "A":
            system = (
                f'你是标书撰写专家。请撰写"{title}"章节。'
                f"内容必须针对本项目，逐点回应招标要求上下文中的具体参数指标、★/▲ 强制性与重要条款及本章对应的评分细则得分点，"
                f"必要时主动使用标准 Markdown 表格列出技术参数响应表或评分要点对照表，确保不遗漏任何实质性条款与得分抓手；"
                f"不得使用空洞的通用模板套话，字数约{word}字。"
                + ("有知识库参考资料时，优先引用其中的具体数据、案例与经验。" if kb_context else "")
                + illustration_rule
                + FORMAT_RULES
            )
            user_parts = []
            if chapter_outline:
                user_parts.append(f"本章节大纲：\n{chapter_outline}")
            if tender_context:
                user_parts.append(f"招标要求与评分细则上下文：\n{tender_context[:10000]}")
            if kb_context:
                user_parts.append(f"知识库参考资料（优先使用）：\n{kb_context[:6000]}")
            user = "\n\n".join(user_parts)
        elif mode == "B":
            system = (
                f'你是标书撰写专家。基于提供的知识库参考资料撰写"{title}"章节，'
                f"整合改写为适合本项目的表述，不得直接复制原文，字数约{word}字。"
                + illustration_rule
                + FORMAT_RULES
            )
            user_parts = []
            if chapter_outline:
                user_parts.append(f"章节大纲（仅作结构参考）：\n{chapter_outline}")
            user_parts.append(f"参考材料：\n{kb_context[:6000]}")
            user = "\n\n".join(user_parts)
        elif mode == "C":
            system = (
                f'你是标书撰写专家。请严格依据给定大纲撰写"{title}"章节，'
                f"只对大纲条目做专业展开，不引入大纲之外的承诺或案例，字数约{word}字。"
                + illustration_rule
                + FORMAT_RULES
            )
            user = f"章节大纲：\n{chapter_outline}"
        elif mode == "D":
            system = (
                f'你是资深标书撰写专家。请凭专业经验自由撰写"{title}"章节，'
                f"突出专业性与说服力，字数约{word}字。"
                + illustration_rule
                + FORMAT_RULES
            )
            user = f"章节标题：{title}"
        else:
            raise ValueError(f"未知模式: {mode}（可选 A/B/C/D）")

        sup = (user_supplement or "").strip()
        rev = (revision_instruction or "").strip()
        existing = (existing_content or "").strip()
        extra_user_parts: list[str] = []

        if sup:
            system += (
                "用户已提供本章补充素材与特定要求，必须优先将其中的具体事实、技术参数、设备与团队配置、"
                "企业优势及量化履约承诺自然融入章节正文中，确保内容真实贴合、不遗漏重点。"
            )
            extra_user_parts.append(f"本章用户补充素材与特定要求（优先融入正文）：\n{sup[:6000]}")

        if rev:
            if existing:
                system += (
                    "本次为基于当前章节已有正文的定向改写与精修任务：请严格按照用户的修改/重写建议逐条落实每一项改动，"
                    "同时保留原稿中真实有效的项目特定事实、关键参数与标准表格，输出完整、连贯、可直接入标的章节正文。"
                )
                extra_user_parts.append(
                    f"当前章节已有正文（请在此基础上按修改意见重写完整章节）：\n{existing[:12000]}"
                )
                extra_user_parts.append(f"用户修改/重写建议（必须严格落实）：\n{rev[:4000]}")
            else:
                system += "用户给出了明确的写作要求与建议，必须严格逐条落实并在正文中充分体现。"
                extra_user_parts.append(f"用户写作要求与建议（必须严格落实）：\n{rev[:4000]}")

        if extra_user_parts:
            user = "\n\n".join(([user] if user else []) + extra_user_parts)

        if json_output:
            system += (
                ' 返回JSON: {"content": "章节正文内容", "word_count": 实际字数, '
                '"illustration_suggestions": ["建议配图1描述", "建议配图2描述"]}'
            )
        return [
            {"role": "system", "content": system},
            {"role": "user", "content": user},
        ]

    async def execute(self, ctx: SkillContext) -> SkillResult:
        mode = str(ctx.parameters.get("mode", "A")).strip().upper() or "A"
        chapter_title = ctx.parameters.get("chapter_title", "")
        chapter_outline = ctx.parameters.get("chapter_outline", "")
        tender_context = ctx.parameters.get("tender_context", "")
        word_count_target = ctx.parameters.get("word_count", 3000)
        user_supplement = str(
            ctx.parameters.get("user_supplement")
            if ctx.parameters.get("user_supplement") is not None
            else (ctx.parameters.get("supplement") or "")
        )
        revision_instruction = str(ctx.parameters.get("revision_instruction") or "")
        existing_content = str(ctx.parameters.get("existing_content") or "")
        # 默认关闭自动配图：生成的 illustration 目前仅随任务结果返回，不落库、
        # 不进导出文档（导出只渲染[插图位置]占位），却要付出一次外部图片服务
        # 调用（最长120s）。需要配图时显式传 enable_illustration=true。
        enable_illustration = ctx.parameters.get("enable_illustration", False)
        raw_provider = str(ctx.parameters.get("illustration_provider", "") or "").strip()
        illustration_provider = "" if raw_provider.lower() == "default" else raw_provider
        illustration_model = str(ctx.parameters.get("illustration_model", "") or "").strip()
        illustration_size = ctx.parameters.get("illustration_size", "landscape_16_9")
        remove_watermark = bool(ctx.parameters.get("remove_watermark", True))

        # A/B 模式接通知识库：调用方未显式注入 kb_context 时全局检索兜底
        kb_context = ctx.parameters.get("kb_context", "") or ""
        if mode in ("A", "B") and not kb_context:
            from services.generate.skills.knowledge_assist_skill import (
                format_kb_context,
                search_all_knowledge,
            )

            query = f"{chapter_title} {str(chapter_outline)[:500]}".strip()
            kb_context = format_kb_context(await search_all_knowledge(query, top_k=5))

        if mode == "B" and not kb_context:
            return SkillResult(success=False, error=NO_KB_ERROR)

        try:
            messages = self.build_messages(
                mode,
                chapter_title,
                chapter_outline,
                tender_context,
                kb_context,
                word_count_target,
                json_output=True,
                user_supplement=user_supplement,
                revision_instruction=revision_instruction,
                existing_content=existing_content,
            )
        except ValueError as e:
            return SkillResult(success=False, error=str(e))

        temperature = {"A": 0.5, "B": 0.4, "C": 0.3, "D": 0.4}[mode]
        result = await ctx.llm.collect_json(messages=messages, temperature=temperature)

        if not isinstance(result, dict):
            return SkillResult(success=False, error=f"模型返回格式异常: {result!r:.200}")

        if enable_illustration and chapter_title:
            return await self._add_illustration(
                SkillResult(success=True, data=result), ctx, chapter_title,
                illustration_provider, illustration_size,
                model=illustration_model,
                remove_watermark=remove_watermark,
            )
        return SkillResult(success=True, data=result)

    async def _add_illustration(
        self,
        content_result: SkillResult,
        ctx: SkillContext,
        chapter_title: str,
        provider: str,
        image_size: str,
        model: str = "",
        remove_watermark: bool = True,
    ) -> SkillResult:
        try:
            from services.generate.skills.ai_image_skill import AiImageSkill

            normalized_provider = (
                "" if (provider or "").strip().lower() in ("", "default") else provider.strip()
            )
            image_params: dict[str, object] = {
                "prompt": f"Professional illustration for bidding document section: {chapter_title}",
                "provider_id": normalized_provider,
                "provider": normalized_provider,
                "image_size": image_size,
                "remove_watermark": remove_watermark,
                "chapter_title": chapter_title,
                "style_hint": "professional,business,technical,clean,diagram",
            }
            if (model or "").strip():
                image_params["model"] = model.strip()

            image_skill = AiImageSkill()
            image_ctx = SkillContext(
                project_id=ctx.project_id,
                db=ctx.db,
                llm=ctx.llm,
                parameters=image_params,
            )
            image_result = await image_skill.safe_execute(image_ctx)

            if image_result.success and image_result.data:
                if not content_result.data:
                    content_result.data = {}
                content_result.data["illustration"] = {
                    "image_url": image_result.data.get("image_url", ""),
                    "base64": image_result.data.get("base64", ""),
                    "provider": image_result.data.get("provider", ""),
                    "provider_id": image_result.data.get("provider_id", ""),
                    "provider_name": image_result.data.get("provider_name", ""),
                    "model": image_result.data.get("model", ""),
                    "image_protocol": image_result.data.get("image_protocol", ""),
                    "watermark_removed": image_result.data.get("watermark_removed", False),
                    "prompt": image_result.data.get("prompt", ""),
                }
            else:
                logger.info(f"Illustration generation skipped for '{chapter_title}': {image_result.error}")
                if not content_result.data:
                    content_result.data = {}
                content_result.data["illustration"] = None

        except Exception as e:
            logger.warning(f"Illustration generation failed for '{chapter_title}': {e}")
            if not content_result.data:
                content_result.data = {}
            content_result.data["illustration"] = None

        return content_result
