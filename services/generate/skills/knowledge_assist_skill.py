from __future__ import annotations

import logging
from typing import Any

from core.skill_engine.base import Skill, SkillContext, SkillResult

logger = logging.getLogger(__name__)


async def search_all_knowledge(query: str, top_k: int = 5) -> list[dict]:
    """跨全部知识库 collection 检索（全局兜底），供正文生成等技能复用。

    无知识库/检索失败时返回空列表，由调用方决定降级策略。
    """
    try:
        from chromadb.errors import InvalidArgumentError
        from sqlalchemy import select

        from core.rag_engine.vector_store import VectorStore
        from core.rag_engine.embedder import Embedder
        from core.rag_engine.retriever import HybridRetriever
        from core.settings import get_settings, normalize_embedding_protocol
        from services.database import async_session
        from services.model_hub import DEFAULT_EMBEDDING_API_BASE, DEFAULT_EMBEDDING_MODEL, resolve_capability
        from services.models import KnowledgeBase

        emb_cfg = resolve_capability("embedding")
        if not emb_cfg.configured:
            return []

        vector_store = VectorStore(persist_dir=str(get_settings().get_chroma_dir()))
        protocol = normalize_embedding_protocol(
            emb_cfg.binding_config.get("protocol")
            if isinstance(emb_cfg.binding_config, dict)
            else "openai"
        )
        embedder = Embedder({
            "protocol": protocol,
            "model": (emb_cfg.model or "").strip() or DEFAULT_EMBEDDING_MODEL,
            "api_key": (emb_cfg.api_key or "").strip(),
            "api_base": (emb_cfg.api_base or "").strip() or DEFAULT_EMBEDDING_API_BASE,
            "custom_headers": emb_cfg.custom_headers,
        })
        retriever = HybridRetriever(vector_store=vector_store, embedder=embedder)
        # 只查数据库指向的正式索引，不读取正在构建或尚未清理的备用集合。
        async with async_session()() as db:
            collection_names = (await db.scalars(select(KnowledgeBase.collection_name))).all()
        results: list[dict] = []
        for collection_name in filter(None, collection_names):
            try:
                results.extend(await retriever.retrieve(query, collection_name, top_k=top_k))
            except InvalidArgumentError as exc:
                if "expecting embedding with dimension" not in str(exc).lower():
                    raise
                logger.warning("跳过待重建的知识库索引 %s: %s", collection_name, exc)
        results.sort(key=lambda r: r.get("score", 0), reverse=True)
        return results[:top_k]
    except Exception as e:
        logger.warning(f"全局知识检索失败: {e}")
        return []


def format_kb_context(results: list[dict]) -> str:
    """把检索结果格式化为可注入 prompt 的参考资料文本。"""
    if not results:
        return ""

    parts = []
    for i, r in enumerate(results, 1):
        content = r.get("content", r.get("text", ""))
        score = r.get("score", 0)
        source = r.get("metadata", {}).get("source", "未知来源")
        parts.append(f"[参考资料{i}] (来源: {source}, 相关度: {score:.2f})\n{content}")

    return "\n\n".join(parts)


class KnowledgeAssistSkill(Skill):
    name = "knowledge_assist"
    description = "知识库辅助生成(检索+注入)"
    category = "generate"
    version = "1.0.0"
    triggers = ["知识库", "RAG辅助", "知识检索"]

    async def execute(self, ctx: SkillContext) -> SkillResult:
        query = ctx.parameters.get("query", "")
        kb_id = ctx.parameters.get("kb_id", "")
        top_k = ctx.parameters.get("top_k", 5)
        chapter_title = ctx.parameters.get("chapter_title", "")
        tender_context = ctx.parameters.get("tender_context", "")

        if not query and not chapter_title:
            return SkillResult(success=False, error="请提供查询内容或章节标题")

        search_query = query or chapter_title

        kb_results = []
        if kb_id:
            kb_results = await self._search_knowledge(kb_id, search_query, top_k, ctx)

        if not kb_results:
            kb_results = await self._search_all_knowledge(search_query, top_k, ctx)

        context_text = self._format_context(kb_results)

        if chapter_title and tender_context:
            enhanced_prompt = self._build_enhanced_prompt(
                chapter_title, tender_context, context_text
            )
        else:
            enhanced_prompt = context_text

        return SkillResult(
            success=True,
            data={
                "query": search_query,
                "kb_results_count": len(kb_results),
                "context": context_text,
                "enhanced_prompt": enhanced_prompt,
                "sources": [
                    {
                        "content": r.get("content", "")[:100],
                        "score": r.get("score", 0),
                        "source": r.get("metadata", {}).get("source", ""),
                    }
                    for r in kb_results
                ],
            },
        )

    async def _search_knowledge(
        self, kb_id: str, query: str, top_k: int, ctx: SkillContext
    ) -> list[dict]:
        try:
            from services.routers.knowledge import search_knowledge_base
            from services.database import async_session

            if ctx.db is not None:
                result = await search_knowledge_base(kb_id, query, top_k, ctx.db)
                return result.get("results", [])

            session_factory = async_session()
            async with session_factory() as db:
                result = await search_knowledge_base(kb_id, query, top_k, db)
                return result.get("results", [])
        except Exception as e:
            logger.warning(f"知识库搜索失败(kb_id={kb_id}): {e}")
            return []

    async def _search_all_knowledge(
        self, query: str, top_k: int, ctx: SkillContext
    ) -> list[dict]:
        return await search_all_knowledge(query, top_k)

    def _format_context(self, results: list[dict]) -> str:
        return format_kb_context(results)

    def _build_enhanced_prompt(
        self, chapter_title: str, tender_context: str, kb_context: str
    ) -> str:
        prompt_parts = [
            f"章节标题: {chapter_title}",
            "",
            "招标要求上下文:",
            tender_context[:2000],
        ]

        if kb_context:
            prompt_parts.extend([
                "",
                "知识库参考资料(请优先使用这些资料中的具体数据和案例):",
                kb_context[:3000],
            ])

        prompt_parts.extend([
            "",
            "撰写要求:",
            "1. 必须针对本项目的招标要求，不得使用通用套话",
            "2. 优先引用知识库中的具体案例、数据和经验",
            "3. 确保内容与招标文件要求一一对应",
            "4. 使用专业术语，体现技术深度",
        ])

        return "\n".join(prompt_parts)
