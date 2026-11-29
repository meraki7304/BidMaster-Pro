from __future__ import annotations

from core.skill_engine.base import Skill, SkillContext, SkillResult

MODE_PROMPTS = {
    "expand": {
        "instruction": "扩写以下内容，在保持原意的基础上增加技术实现细节、可量化指标、执行步骤和佐证要点，使内容更加充实有力。",
        "temperature": 0.5,
    },
    "condense": {
        "instruction": "精简以下内容，去除冗余套话与重复表述，保留核心参数、量化指标与实质性承诺，使内容更加紧凑专业。",
        "temperature": 0.3,
    },
    "rewrite": {
        "instruction": "改写以下内容，调整表述方式和句式结构，保持原意不变但表达更加专业规范。",
        "temperature": 0.5,
    },
    "polish": {
        "instruction": "润色以下内容，优化语言表达，消除空洞套话，提升标书专业度与说服力，修正不通顺的表述。",
        "temperature": 0.3,
    },
    "quantify": {
        "instruction": "量化增强以下内容：将模糊、定性或空泛的表述改写为具体的可量化指标、响应时限、标准号（GB/T、ISO等）、明确责任岗位或标准Markdown表格；对缺少真实数据的数值标注「【待补：具体指标】」，严禁编造虚假证书号或业绩金额。",
        "temperature": 0.3,
    },
}


class ContentExpandSkill(Skill):
    name = "content_expand"
    description = "扩写与改写(G-07): 扩写/精简/改写/润色/量化"
    category = "generate"
    version = "2.0.0"
    triggers = ["扩写", "改写", "精简", "润色", "量化"]

    async def execute(self, ctx: SkillContext) -> SkillResult:
        text = str(ctx.parameters.get("text") or ctx.parameters.get("selection") or "")
        mode = str(ctx.parameters.get("mode", "polish")).strip().lower()

        if not text.strip():
            return SkillResult(success=False, error="待处理文本内容为空")

        if mode not in MODE_PROMPTS:
            return SkillResult(
                success=False,
                error=f"不支持的模式: {mode}，可选: {', '.join(MODE_PROMPTS.keys())}",
            )

        mode_config = MODE_PROMPTS[mode]
        word_count_target = ctx.parameters.get("target_words") or ctx.parameters.get("word_count")
        tender_context = str(ctx.parameters.get("tender_context", "") or "")
        instruction = str(ctx.parameters.get("instruction", "") or "").strip()

        word_count_instruction = ""
        if word_count_target:
            word_count_instruction = f"\n目标字数约{int(word_count_target)}字。"

        extra_instruction = ""
        if instruction:
            extra_instruction = f"\n\n用户附加修改要求（必须优先落实）：\n{instruction[:2000]}"

        context_instruction = ""
        if tender_context:
            from core.doc_engine.parsers.pdf_parser import strip_page_anchors

            clean_tender = strip_page_anchors(tender_context)
            context_instruction = f"\n\n参考招标要求：\n{clean_tender[:4000]}"

        messages = [
            {
                "role": "system",
                "content": f"""你是标书内容撰写专家。{mode_config['instruction']}

要求：
1. 保持专业性和准确性
2. 内容必须针对项目实际情况，不得使用空洞的通用模板套话（如"高度重视""全力以赴""万无一失""行业领先"）
3. 术语使用规范统一，保留原有的标准 Markdown 表格结构
4. 逻辑清晰，层次分明{word_count_instruction}

返回JSON:
{{
  "content": "处理后的文本内容",
  "word_count": 实际字数,
  "mode": "{mode}",
  "changes_summary": "主要修改说明"
}}""",
            },
            {
                "role": "user",
                "content": f"原文内容：\n{text[:12000]}{extra_instruction}{context_instruction}",
            },
        ]

        explicit_temp = ctx.parameters.get("temperature")
        call_kwargs: dict = {"messages": messages}
        if explicit_temp is not None:
            call_kwargs["temperature"] = float(explicit_temp)
        elif not hasattr(ctx.llm, "agent_key"):
            call_kwargs["temperature"] = mode_config["temperature"]

        result = await ctx.llm.collect_json(**call_kwargs)
        if isinstance(result, dict):
            revised = str(result.get("content") or "")
            result = dict(result)
            result["word_count"] = len(revised.strip())
            result.setdefault("mode", mode)
        return SkillResult(success=True, data=result)
