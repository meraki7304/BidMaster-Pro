from __future__ import annotations

import re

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

_CHUNK_HEADING_RE = re.compile(
    r"^(?:#{1,6}\s+\S|[一二三四五六七八九十百零]+[、.．]\s*\S|第[一二三四五六七八九十百零\d]+[章节部分篇]\s*\S)"
)
_CHUNK_THRESHOLD_CHARS = 8000
_DEFAULT_MAX_CHUNK_CHARS = 7000


def _split_oversized_block(block: str, max_chars: int) -> list[str]:
    """将单个超过 max_chars 的块按行或句末边界安全拆分，严禁截断丢弃任何尾部内容。"""
    if len(block) <= max_chars:
        return [block]

    # 先按单行边界拼接（尽量保持 Markdown 表格行完整）
    lines = block.splitlines(keepends=True)
    if len(lines) > 1:
        pieces: list[str] = []
        buf = ""
        for ln in lines:
            if len(ln) > max_chars:
                if buf:
                    pieces.append(buf.rstrip("\r\n"))
                    buf = ""
                pieces.extend(_split_oversized_block(ln.rstrip("\r\n"), max_chars))
                continue
            if buf and len(buf) + len(ln) > max_chars:
                pieces.append(buf.rstrip("\r\n"))
                buf = ln
            else:
                buf += ln
        if buf.strip():
            pieces.append(buf.rstrip("\r\n"))
        if pieces:
            return pieces

    # 单行超长文本按中文/英文句末标点切分，兜底按字符硬切（不丢字符）
    parts: list[str] = []
    pos = 0
    total = len(block)
    while pos < total:
        end = min(total, pos + max_chars)
        if end < total:
            search_start = pos + int(max_chars * 0.5)
            cut = -1
            for sep in ("。", "；", "！", "？", ";", ".", "\n"):
                idx = block.rfind(sep, search_start, end)
                if idx > cut:
                    cut = idx + 1
            if cut > pos:
                end = cut
        chunk = block[pos:end].strip()
        if chunk:
            parts.append(chunk)
        pos = end
    return parts


def split_text_into_chunks(
    text: str,
    *,
    threshold_chars: int = _CHUNK_THRESHOLD_CHARS,
    max_chunk_chars: int = _DEFAULT_MAX_CHUNK_CHARS,
) -> list[str]:
    """当文本超过 threshold_chars（默认 8000 字）时，按 Markdown 标题或自然段落边界切分为若干 <= max_chunk_chars 的分块。"""
    raw = str(text or "")
    if len(raw) <= threshold_chars:
        return [raw]

    # 先按 Markdown 标题或顶层中文编号边界切分为语义小节块
    lines = raw.splitlines()
    heading_blocks: list[str] = []
    cur_lines: list[str] = []
    in_fence = False
    for ln in lines:
        st = ln.strip()
        if st.startswith(("```", "~~~")):
            in_fence = not in_fence
        if not in_fence and cur_lines and _CHUNK_HEADING_RE.match(st):
            block_txt = "\n".join(cur_lines).strip("\r\n")
            if block_txt.strip():
                heading_blocks.append(block_txt)
            cur_lines = [ln]
        else:
            cur_lines.append(ln)
    if cur_lines:
        block_txt = "\n".join(cur_lines).strip("\r\n")
        if block_txt.strip():
            heading_blocks.append(block_txt)

    # 若单个标题块仍超过 max_chunk_chars，进一步按空行段落拆分
    atomic_blocks: list[str] = []
    for blk in heading_blocks:
        if len(blk) <= max_chunk_chars:
            atomic_blocks.append(blk)
            continue
        paras = [p.strip("\r\n") for p in re.split(r"\n\s*\n", blk) if p.strip()]
        if len(paras) > 1:
            for p in paras:
                atomic_blocks.extend(_split_oversized_block(p, max_chunk_chars))
        else:
            atomic_blocks.extend(_split_oversized_block(blk, max_chunk_chars))

    # 贪心装箱为 <= max_chunk_chars 的连续块
    chunks: list[str] = []
    buf = ""
    for blk in atomic_blocks:
        if not blk:
            continue
        if not buf:
            buf = blk
        elif len(buf) + 2 + len(blk) <= max_chunk_chars:
            buf = f"{buf}\n\n{blk}"
        else:
            chunks.append(buf)
            buf = blk
    if buf:
        chunks.append(buf)

    return chunks if chunks else [raw]


class ContentExpandSkill(Skill):
    name = "content_expand"
    description = "扩写与改写(G-07): 扩写/精简/改写/润色/量化（长文本自动按标题/段落分块无损精修）"
    category = "generate"
    version = "2.1.0"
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

        extra_instruction = ""
        if instruction:
            extra_instruction = f"\n\n用户附加修改要求（必须优先落实）：\n{instruction[:2000]}"

        context_instruction = ""
        if tender_context:
            clean_tender = tender_context
            if "[[P:" in clean_tender or "[[DOC:" in clean_tender:
                from core.doc_engine.parsers.pdf_parser import strip_page_anchors

                clean_tender = strip_page_anchors(clean_tender)
            tc_budget = 12000 if "【用户指定招标范围原文" in clean_tender else 6000
            context_instruction = f"\n\n参考招标要求：\n{clean_tender[:tc_budget]}"

        chunks = split_text_into_chunks(
            text,
            threshold_chars=_CHUNK_THRESHOLD_CHARS,
            max_chunk_chars=_DEFAULT_MAX_CHUNK_CHARS,
        )
        total_chunks = len(chunks)
        total_orig_len = max(sum(len(c) for c in chunks), 1)

        explicit_temp = ctx.parameters.get("temperature")

        has_scoped_ref = "【用户指定招标范围原文" in context_instruction
        scoped_ref_rule = (
            "\n5. 用户指定了具体招标文件或页码范围原文，必须优先核对并严格落实【用户指定招标范围原文】中的具体条款、参数指标与格式要求"
            if has_scoped_ref
            else ""
        )

        def _build_chunk_messages(chunk_text: str, idx: int, chunk_target_words: int | None) -> list[dict]:
            word_count_instruction = ""
            if chunk_target_words:
                word_count_instruction = f"\n本段目标字数约{int(chunk_target_words)}字。"
            chunk_header = (
                f"原文内容（第 {idx}/{total_chunks} 部分，请仅精修本部分并完整保留原有小节标题与 Markdown 表格结构，严禁删减或重复其他部分）："
                if total_chunks > 1
                else "原文内容："
            )
            return [
                {
                    "role": "system",
                    "content": f"""你是标书内容撰写专家。{mode_config['instruction']}

要求：
1. 保持专业性和准确性
2. 内容必须针对项目实际情况，不得使用空洞的通用模板套话（如"高度重视""全力以赴""万无一失""行业领先"）
3. 术语使用规范统一，保留原有的标准 Markdown 表格结构与小节标题层级
4. 逻辑清晰，层次分明{scoped_ref_rule}{word_count_instruction}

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
                    "content": f"{chunk_header}\n{chunk_text}{extra_instruction}{context_instruction}",
                },
            ]

        refined_parts: list[str] = []
        summaries: list[str] = []
        last_result: dict = {}

        for idx, chunk_text in enumerate(chunks, start=1):
            chunk_target: int | None = None
            if word_count_target:
                try:
                    tw_int = int(word_count_target)
                    if tw_int > 0:
                        chunk_target = (
                            tw_int
                            if total_chunks == 1
                            else max(120, round(tw_int * (len(chunk_text) / total_orig_len)))
                        )
                except (TypeError, ValueError):
                    chunk_target = None

            messages = _build_chunk_messages(chunk_text, idx, chunk_target)
            call_kwargs: dict = {"messages": messages}
            if explicit_temp is not None:
                call_kwargs["temperature"] = float(explicit_temp)
            elif not hasattr(ctx.llm, "agent_key"):
                call_kwargs["temperature"] = mode_config["temperature"]

            res = await ctx.llm.collect_json(**call_kwargs)
            if isinstance(res, dict):
                last_result = dict(res)
                revised_piece = str(res.get("content") or "").strip()
                refined_parts.append(revised_piece if revised_piece else chunk_text)
                summary_piece = str(res.get("changes_summary") or "").strip()
                if summary_piece:
                    summaries.append(
                        f"第{idx}/{total_chunks}部分：{summary_piece}" if total_chunks > 1 else summary_piece
                    )
            else:
                refined_parts.append(chunk_text)

        combined = "\n\n".join(p for p in refined_parts if p)
        output_data = dict(last_result) if total_chunks == 1 else {}
        output_data["content"] = combined
        output_data["word_count"] = len(combined.strip())
        output_data["mode"] = mode
        output_data["changes_summary"] = "；".join(summaries) if summaries else str(output_data.get("changes_summary") or "")
        if total_chunks > 1:
            output_data["chunk_count"] = total_chunks
        return SkillResult(success=True, data=output_data)
