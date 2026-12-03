from __future__ import annotations

import logging
from typing import Any

from fastapi import HTTPException

from core.rag_engine.vector_store import (
    IndexModelMismatchError,
    build_index_mismatch_error,
    parse_chroma_dimension_error,
    validate_index_compatibility,
)
from core.skill_engine.base import Skill, SkillContext, SkillResult

logger = logging.getLogger(__name__)


async def search_all_knowledge_with_diagnostics(
    query: str,
    top_k: int = 5,
    *,
    db: Any = None,
) -> tuple[list[dict], list[dict], list[str]]:
    """跨全部知识库 collection 检索并返回 (results, skipped_kbs, warnings)。

    逐库校验索引绑定的向量模型标识与向量维度：
    - 不匹配的知识库一律跳过（包含同维度不同模型、同模型不同维度），绝不误查或返回旧索引结果；
    - 跳过的知识库统一记录日志与结构化待重建提示。
    """
    skipped_kbs: list[dict] = []
    warnings: list[str] = []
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
            return [], skipped_kbs, warnings

        vector_store = VectorStore(persist_dir=str(get_settings().get_chroma_dir()))
        protocol = normalize_embedding_protocol(
            emb_cfg.binding_config.get("protocol")
            if isinstance(emb_cfg.binding_config, dict)
            else "openai"
        )
        configured_model = (emb_cfg.model or "").strip() or DEFAULT_EMBEDDING_MODEL
        embedder = Embedder({
            "protocol": protocol,
            "model": configured_model,
            "api_key": (emb_cfg.api_key or "").strip(),
            "api_base": (emb_cfg.api_base or "").strip() or DEFAULT_EMBEDDING_API_BASE,
            "custom_headers": emb_cfg.custom_headers,
        })
        current_model = str(getattr(embedder, "model_name", "") or "").strip() or configured_model
        retriever = HybridRetriever(vector_store=vector_store, embedder=embedder)

        # 只查数据库指向的正式索引，不读取正在构建或尚未清理的备用集合。
        if db is not None:
            kbs = (await db.execute(select(KnowledgeBase))).scalars().all()
        else:
            async with async_session()() as session:
                kbs = (await session.execute(select(KnowledgeBase))).scalars().all()

        results: list[dict] = []
        query_vec: list[float] | None = None

        for kb in kbs:
            collection_name = (kb.collection_name or "").strip()
            if not collection_name:
                continue
            kb_id = str(kb.id)
            kb_name = (kb.name or "").strip()

            index_info = await vector_store.get_collection_index_info(collection_name, probe_dim=True)
            if int(index_info.get("count") or 0) <= 0 and int(kb.doc_count or 0) <= 0:
                continue

            # 1. 向量化前先严格核对模型标识（覆盖“同维度不同模型”场景，避免误查与无效 Embedding 调用）
            try:
                validate_index_compatibility(
                    collection_name=collection_name,
                    indexed_count=int(index_info.get("count") or 0),
                    db_doc_count=kb.doc_count,
                    db_embedding_model=kb.embedding_model,
                    collection_embedding_model=index_info.get("embedding_model"),
                    collection_embedding_dim=index_info.get("embedding_dim"),
                    current_model=current_model,
                    current_dim=None,
                    kb_id=kb_id,
                    kb_name=kb_name,
                )
            except IndexModelMismatchError as exc:
                logger.warning("跨库检索跳过待重建知识库 [%s / %s]: %s", kb_name or kb_id, collection_name, exc)
                skipped_kbs.append(exc.to_skip_record())
                warnings.append(str(exc))
                continue

            # 2. 仅在存在模型匹配的知识库时计算一次查询向量并在跨库间复用
            if query_vec is None:
                query_embeddings = await embedder.embed([query])
                if not query_embeddings:
                    return [], skipped_kbs, warnings
                query_vec = query_embeddings[0]

            # 3. 检索前校验向量维度并执行检索（覆盖“同模型不同输出维度”及历史探测维度场景）
            try:
                hits = await retriever.retrieve(
                    query,
                    collection_name,
                    top_k=top_k,
                    expected_model=kb.embedding_model,
                    db_doc_count=kb.doc_count,
                    kb_id=kb_id,
                    kb_name=kb_name,
                    query_embedding=query_vec,
                )
            except IndexModelMismatchError as exc:
                logger.warning("跨库检索跳过待重建知识库 [%s / %s]: %s", kb_name or kb_id, collection_name, exc)
                skipped_kbs.append(exc.to_skip_record())
                warnings.append(str(exc))
                continue
            except InvalidArgumentError as exc:
                parsed = parse_chroma_dimension_error(exc)
                if parsed is None:
                    raise
                mismatch = build_index_mismatch_error(
                    reason="dimension_mismatch",
                    collection_name=collection_name,
                    kb_id=kb_id,
                    kb_name=kb_name,
                    indexed_model=index_info.get("embedding_model") or (kb.embedding_model or ""),
                    current_model=current_model,
                    indexed_dim=parsed[0] or index_info.get("embedding_dim"),
                    current_dim=parsed[1] or (len(query_vec) if query_vec else None),
                )
                logger.warning("跨库检索跳过待重建知识库 [%s / %s]: %s", kb_name or kb_id, collection_name, mismatch)
                skipped_kbs.append(mismatch.to_skip_record())
                warnings.append(str(mismatch))
                continue

            results.extend(hits)

        results.sort(key=lambda r: r.get("score", 0), reverse=True)
        return results[:top_k], skipped_kbs, warnings
    except Exception as e:
        logger.warning(f"全局知识检索失败: {e}")
        return [], skipped_kbs, warnings


async def search_all_knowledge(
    query: str,
    top_k: int = 5,
    *,
    skipped_out: list[dict] | None = None,
    warnings_out: list[str] | None = None,
) -> list[dict]:
    """跨全部知识库 collection 检索（全局兜底），供正文生成等技能复用。

    无知识库/检索失败时返回空列表，由调用方决定降级策略；模型或维度不匹配的知识库会被安全跳过。
    """
    results, skipped_kbs, warnings = await search_all_knowledge_with_diagnostics(query, top_k=top_k)
    if skipped_out is not None:
        skipped_out.extend(skipped_kbs)
    if warnings_out is not None:
        warnings_out.extend(warnings)
    return results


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

        kb_results: list[dict] = []
        skipped_kbs: list[dict] = []
        warnings: list[str] = []

        if kb_id:
            try:
                kb_results = await self._search_knowledge_strict(kb_id, search_query, top_k, ctx)
            except IndexModelMismatchError as exc:
                detail = str(exc)
                return SkillResult(
                    success=False,
                    error=detail,
                    warnings=[detail],
                    data={
                        "query": search_query,
                        "kb_id": str(kb_id),
                        "kb_results_count": 0,
                        "context": "",
                        "enhanced_prompt": "",
                        "sources": [],
                        "error_code": "INDEX_MODEL_MISMATCH",
                        "needs_reindex": True,
                        "skipped_kbs": [exc.to_skip_record()],
                    },
                )

        if not kb_results:
            kb_results, skipped_kbs, warnings = await self._search_all_knowledge_with_diagnostics(
                search_query, top_k, ctx
            )

        context_text = self._format_context(kb_results)

        if chapter_title and tender_context:
            enhanced_prompt = self._build_enhanced_prompt(
                chapter_title, tender_context, context_text
            )
        else:
            enhanced_prompt = context_text

        return SkillResult(
            success=True,
            warnings=warnings,
            data={
                "query": search_query,
                "kb_results_count": len(kb_results),
                "context": context_text,
                "enhanced_prompt": enhanced_prompt,
                "skipped_kbs": skipped_kbs,
                "sources": [
                    {
                        "content": (r.get("content") or r.get("text") or "")[:100],
                        "score": r.get("score", 0),
                        "source": r.get("metadata", {}).get("source", ""),
                    }
                    for r in kb_results
                ],
            },
        )

    async def _build_mismatch_from_http_409(
        self,
        kb_id: str,
        detail: str,
        ctx: SkillContext,
    ) -> IndexModelMismatchError:
        kb_name = ""
        collection_name = ""
        indexed_model = ""
        current_model = ""
        indexed_dim: int | None = None
        try:
            from sqlalchemy import select
            from services.database import async_session
            from services.models import KnowledgeBase
            from services.routers import knowledge as knowledge_router

            if ctx.db is not None:
                kb_row = (
                    await ctx.db.execute(select(KnowledgeBase).where(KnowledgeBase.id == kb_id))
                ).scalar_one_or_none()
            else:
                async with async_session()() as db:
                    kb_row = (
                        await db.execute(select(KnowledgeBase).where(KnowledgeBase.id == kb_id))
                    ).scalar_one_or_none()
            if kb_row is not None:
                kb_name = (kb_row.name or "").strip()
                collection_name = (kb_row.collection_name or "").strip()
                indexed_model = (kb_row.embedding_model or "").strip()
                if collection_name:
                    info = await knowledge_router._get_vector_store().get_collection_index_info(
                        collection_name, probe_dim=True
                    )
                    indexed_dim = info.get("embedding_dim")
                    if info.get("embedding_model"):
                        indexed_model = info["embedding_model"]
            try:
                current_model = str(getattr(knowledge_router._get_embedder(), "model_name", "") or "").strip()
            except Exception:
                pass
        except Exception:
            pass

        if "模型和维度" in detail:
            reason = "model_and_dimension_mismatch"
        elif "维度" in detail:
            reason = "dimension_mismatch"
        else:
            reason = "model_mismatch"
        return IndexModelMismatchError(
            detail,
            reason=reason,
            collection_name=collection_name,
            kb_id=str(kb_id),
            kb_name=kb_name,
            indexed_model=indexed_model,
            current_model=current_model,
            indexed_dim=indexed_dim,
        )

    async def _search_knowledge_strict(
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
        except IndexModelMismatchError:
            raise
        except HTTPException as exc:
            if exc.status_code == 409:
                detail = str(exc.detail or "该知识库的索引与当前向量模型或维度不匹配，请先执行「重建索引」")
                logger.warning("指定知识库检索被拦截(kb_id=%s): %s", kb_id, detail)
                raise await self._build_mismatch_from_http_409(kb_id, detail, ctx) from exc
            logger.warning(f"知识库搜索失败(kb_id={kb_id}): {exc.detail}")
            return []
        except Exception as e:
            logger.warning(f"知识库搜索失败(kb_id={kb_id}): {e}")
            return []

    async def _search_knowledge(
        self, kb_id: str, query: str, top_k: int, ctx: SkillContext
    ) -> list[dict]:
        try:
            return await self._search_knowledge_strict(kb_id, query, top_k, ctx)
        except IndexModelMismatchError as exc:
            logger.warning("知识库搜索因模型/维度不匹配跳过(kb_id=%s): %s", kb_id, exc)
            return []

    async def _search_all_knowledge_with_diagnostics(
        self, query: str, top_k: int, ctx: SkillContext
    ) -> tuple[list[dict], list[dict], list[str]]:
        return await search_all_knowledge_with_diagnostics(query, top_k=top_k, db=ctx.db)

    async def _search_all_knowledge(
        self, query: str, top_k: int, ctx: SkillContext
    ) -> list[dict]:
        results, _, _ = await self._search_all_knowledge_with_diagnostics(query, top_k, ctx)
        return results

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
