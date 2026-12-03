"""B2 回归与验收测试：向量模型或输出维度变更时严禁误查旧索引或静默降级 BM25。"""
from __future__ import annotations

import asyncio
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import httpx

from core.rag_engine import (
    COLLECTION_META_EMBEDDING_DIM,
    COLLECTION_META_EMBEDDING_MODEL,
    HybridRetriever,
    IndexModelMismatchError,
)
from core.rag_engine.embedder import EmbeddingError
from core.settings import reset_settings
from core.skill_engine.base import SkillContext
from services.database import async_session, close_db, init_db
from services.generate.skills.knowledge_assist_skill import (
    KnowledgeAssistSkill,
    search_all_knowledge,
)
from services.main import app
from services.routers import auth as auth_router
from services.routers import knowledge as knowledge_router
from services.routers.rbac import seed_rbac_defaults


class _DeterministicEmbedder:
    """按模型名与维度生成可区分向量的测试 Embedder。"""

    def __init__(self, model_name: str, dim: int, batch_size: int = 4):
        self.model_name = model_name
        self.dim = dim
        self.batch_size = batch_size
        self.calls = 0
        self.fail_after_calls: int | None = None
        self.raise_error: Exception | None = None

    async def embed(self, texts: list[str]) -> list[list[float]]:
        self.calls += 1
        if self.raise_error is not None:
            raise self.raise_error
        if self.fail_after_calls is not None and self.calls > self.fail_after_calls:
            raise RuntimeError("模拟重建期间向量接口故障")
        seed = float((sum(ord(ch) for ch in self.model_name) % 11) + 1)
        return [[seed + float(len(t) % 5)] + [1.0] * (self.dim - 1) for t in texts]


def _sample_doc(keyword: str = "信息安全等保三级", paragraphs: int = 18) -> bytes:
    blocks = [
        f"第{i}段：我司具备{keyword}资质与 7x24 小时售后运维响应能力。" + "项目案例与技术参数说明。" * 50
        for i in range(paragraphs)
    ]
    return "\n\n".join(blocks).encode("utf-8")


class AuditB2VectorModelGuardTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self._orig_env = os.environ.copy()
        self._tmp_dir = tempfile.TemporaryDirectory()
        root = Path(self._tmp_dir.name)

        os.environ["BMP_DEBUG"] = "false"
        os.environ["BMP_DB_TYPE"] = "sqlite"
        os.environ["BMP_DATA_DIR"] = str(root)
        os.environ["BMP_SQLITE_PATH"] = str(root / "test_b2_vector_guard.db")
        os.environ["BMP_AUTH_ENABLED"] = "false"
        os.environ["BMP_DISABLE_NEWS_SCHEDULER"] = "1"

        await close_db()
        reset_settings()
        knowledge_router.reset_embedder()
        knowledge_router.reset_vector_store()
        auth_router.reset_login_rate_limits()
        await init_db()
        async with async_session()() as db:
            await seed_rbac_defaults(db)

        self.client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        )
        self.embedder = _DeterministicEmbedder("embed-model-a", dim=8)
        self._patches = [
            patch.object(knowledge_router, "_ensure_embedding_configured", return_value=None),
            patch.object(knowledge_router, "_get_embedder", side_effect=lambda: self.embedder),
            patch.object(knowledge_router, "_REINDEX_PAGE_SIZE", 3),
        ]
        for p in self._patches:
            p.start()

    async def asyncTearDown(self) -> None:
        for p in self._patches:
            p.stop()
        await self.client.aclose()
        await close_db()
        knowledge_router.reset_embedder()
        knowledge_router.reset_vector_store()
        os.environ.clear()
        os.environ.update(self._orig_env)
        reset_settings()
        auth_router.reset_login_rate_limits()
        self._tmp_dir.cleanup()

    def _embedding_cfg(self, model_name: str | None = None) -> SimpleNamespace:
        return SimpleNamespace(
            configured=True,
            binding_config={"protocol": "openai"},
            model=model_name or self.embedder.model_name,
            api_key="sk-test-key",
            api_base="https://example.invalid/v1",
            custom_headers={},
        )

    async def _create_and_upload_kb(
        self,
        name: str = "企业案例知识库",
        filename: str = "案例集.txt",
        keyword: str = "信息安全等保三级",
        async_mode: bool = False,
    ) -> dict:
        r_kb = await self.client.post("/api/knowledge/", json={"name": name})
        self.assertEqual(r_kb.status_code, 200, r_kb.text)
        kb_id = r_kb.json()["id"]

        r_up = await self.client.post(
            f"/api/knowledge/{kb_id}/upload",
            params={"async_mode": str(async_mode).lower()},
            files={"file": (filename, _sample_doc(keyword=keyword), "text/plain")},
        )
        self.assertEqual(r_up.status_code, 200, r_up.text)
        if async_mode:
            task = await self._wait_task(r_up.json()["task_id"])
            self.assertEqual(task["status"], "completed", task)
        return await self._get_kb(kb_id)

    async def _get_kb(self, kb_id: str) -> dict:
        r = await self.client.get("/api/knowledge/")
        self.assertEqual(r.status_code, 200, r.text)
        return next(kb for kb in r.json()["knowledge_bases"] if kb["id"] == kb_id)

    async def _wait_task(self, task_id: str) -> dict:
        for _ in range(200):
            r = await self.client.get(f"/api/tasks/{task_id}")
            self.assertEqual(r.status_code, 200, r.text)
            task = r.json()
            if task["status"] not in ("pending", "running"):
                return task
            await asyncio.sleep(0.05)
        self.fail("后台任务未在预期时间内结束")

    async def test_scene1_same_dim_different_model_blocks_single_and_cross_kb_search(self) -> None:
        """场景 1：model-a(dim=8) 建库 -> 切同维度不同模型 model-b(dim=8) -> 单库 409、跨库跳过并提示重建。"""
        kb = await self._create_and_upload_kb(name="资质案例库A", keyword="等保三级测评")
        kb_id = kb["id"]
        collection_name = kb["collection_name"]

        # 写入后 DB 与 Chroma collection metadata 均已记录模型标识与维度
        self.assertEqual(kb["embedding_model"], "embed-model-a")
        self.assertEqual(kb["embedding_dim"], 8)
        vs = knowledge_router._get_vector_store()
        info = await vs.get_collection_index_info(collection_name, probe_dim=False)
        self.assertEqual(info["embedding_model"], "embed-model-a")
        self.assertEqual(info["embedding_dim"], 8)
        self.assertEqual(info["dim_source"], "metadata")

        # 切换前正常检索命中
        r_ok = await self.client.post(f"/api/knowledge/{kb_id}/search", params={"query": "等保三级"})
        self.assertEqual(r_ok.status_code, 200, r_ok.text)
        self.assertTrue(r_ok.json()["results"])

        # 切换为“同维度（dim=8）但不同模型（embed-model-b）”
        self.embedder = _DeterministicEmbedder("embed-model-b", dim=8)

        # 1) 单库 HTTP /search 必须返回 409 且提示重建索引，绝不返回旧结果且不发起无效 embedding 调用
        r_search = await self.client.post(f"/api/knowledge/{kb_id}/search", params={"query": "等保三级"})
        self.assertEqual(r_search.status_code, 409, r_search.text)
        detail = r_search.json()["detail"]
        self.assertIn("重建索引", detail)
        self.assertIn("embed-model-a", detail)
        self.assertIn("embed-model-b", detail)
        self.assertNotIn("results", r_search.json())
        self.assertEqual(self.embedder.calls, 0)

        # 2) KnowledgeAssistSkill 指定 kb_id 同样直接报错提示重建，绝不回退跨库或返回旧结果
        skill = KnowledgeAssistSkill()
        cfg = self._embedding_cfg("embed-model-b")
        with (
            patch("services.model_hub.resolve_capability", return_value=cfg),
            patch("core.rag_engine.embedder.Embedder", return_value=self.embedder),
        ):
            single_skill_res = await skill.execute(
                SkillContext(
                    project_id="proj-b2-1",
                    db=None,
                    llm=None,  # type: ignore[arg-type]
                    parameters={"query": "等保三级", "kb_id": kb_id, "top_k": 5},
                )
            )
            self.assertFalse(single_skill_res.success)
            self.assertIn("重建索引", single_skill_res.error or "")
            self.assertEqual(single_skill_res.data.get("kb_results_count"), 0)
            self.assertTrue(single_skill_res.data.get("needs_reindex"))
            self.assertTrue(single_skill_res.warnings)
            self.assertEqual(len(single_skill_res.data.get("skipped_kbs", [])), 1)

            # 3) 跨库 search_all_knowledge 跳过同维不同模型的旧库，返回空并记录警告
            skipped_out: list[dict] = []
            warnings_out: list[str] = []
            with self.assertLogs("services.generate.skills.knowledge_assist_skill", level="WARNING") as cm:
                all_hits = await search_all_knowledge(
                    "等保三级", top_k=5, skipped_out=skipped_out, warnings_out=warnings_out
                )
            self.assertEqual(all_hits, [])
            self.assertEqual(self.embedder.calls, 0)
            self.assertEqual(len(skipped_out), 1)
            self.assertEqual(skipped_out[0]["kb_id"], kb_id)
            self.assertEqual(skipped_out[0]["reason"], "model_mismatch")
            self.assertTrue(any("重建索引" in w for w in warnings_out))
            self.assertTrue(any("重建索引" in line for line in cm.output))

            # 4) KnowledgeAssistSkill 跨库检索不误查旧库，且在 warnings 与 data["skipped_kbs"] 明确提示
            cross_res = await skill.execute(
                SkillContext(
                    project_id="proj-b2-1",
                    db=None,
                    llm=None,  # type: ignore[arg-type]
                    parameters={"query": "等保三级", "top_k": 5},
                )
            )
            self.assertTrue(cross_res.success)
            self.assertEqual(cross_res.data["kb_results_count"], 0)
            self.assertEqual(cross_res.data["context"], "")
            self.assertEqual(len(cross_res.data["skipped_kbs"]), 1)
            self.assertEqual(cross_res.data["skipped_kbs"][0]["kb_name"], "资质案例库A")
            self.assertTrue(any("重建索引" in w for w in cross_res.warnings))

            # 5) 混合场景：再新建一个用 model-b(dim=8) 建库的 KB2 -> 跨库检索只命中 KB2、跳过 KB1 并保留待重建提示
            kb2 = await self._create_and_upload_kb(
                name="新模型产品库B", filename="产品手册.txt", keyword="工业网关冗余架构"
            )
            mixed_res = await skill.execute(
                SkillContext(
                    project_id="proj-b2-1",
                    db=None,
                    llm=None,  # type: ignore[arg-type]
                    parameters={"query": "工业网关", "top_k": 5},
                )
            )
            self.assertTrue(mixed_res.success)
            self.assertGreater(mixed_res.data["kb_results_count"], 0)
            self.assertTrue(all(s["source"] == "产品手册.txt" for s in mixed_res.data["sources"]))
            self.assertEqual([s["kb_id"] for s in mixed_res.data["skipped_kbs"]], [kb_id])
            self.assertTrue(any("资质案例库A" in w and "重建索引" in w for w in mixed_res.warnings))
            self.assertEqual(kb2["embedding_model"], "embed-model-b")

    async def test_scene2_same_model_different_dim_blocks_and_never_falls_back_to_bm25(self) -> None:
        """场景 2：同模型名不同输出维度（dim=8 -> dim=16），单库/跨库/历史无元数据集合均精准拦截且绝不回退 BM25。"""
        kb = await self._create_and_upload_kb(name="同模型变维测试库", keyword="液冷服务器能效", async_mode=True)
        kb_id = kb["id"]
        collection_name = kb["collection_name"]
        vs = knowledge_router._get_vector_store()

        # 确认异步入库同样持久化了 (embedding_model, embedding_dim)
        info = await vs.get_collection_index_info(collection_name, probe_dim=False)
        self.assertEqual(info["embedding_model"], "embed-model-a")
        self.assertEqual(info["embedding_dim"], 8)

        # 构造一个已缓存内存 BM25 语料的 HybridRetriever，确保维度或模型不匹配时绝不会静默退回 BM25
        retriever_with_bm25 = HybridRetriever(vector_store=vs, embedder=self.embedder)
        retriever_with_bm25._documents = ["液冷服务器能效 PUE 低于 1.15"]
        retriever_with_bm25._doc_metadatas = [{"source": "旧缓存.txt"}]
        retriever_with_bm25._build_tfidf(retriever_with_bm25._documents)

        # 切换为“相同模型名（embed-model-a）但输出维度变为 16”
        self.embedder = _DeterministicEmbedder("embed-model-a", dim=16)
        retriever_with_bm25.embedder = self.embedder
        with self.assertRaises(IndexModelMismatchError) as ctx_err:
            await retriever_with_bm25.retrieve(
                "液冷服务器能效",
                collection_name,
                top_k=5,
                expected_model="embed-model-a",
                db_doc_count=kb["doc_count"],
                kb_id=kb_id,
                kb_name="同模型变维测试库",
            )
        self.assertEqual(ctx_err.exception.reason, "dimension_mismatch")
        self.assertEqual(ctx_err.exception.indexed_dim, 8)
        self.assertEqual(ctx_err.exception.current_dim, 16)

        # 单库 HTTP /search 返回 409 并明确提示维度不一致需重建索引
        r_search = await self.client.post(f"/api/knowledge/{kb_id}/search", params={"query": "液冷服务器"})
        self.assertEqual(r_search.status_code, 409, r_search.text)
        detail = r_search.json()["detail"]
        self.assertIn("8", detail)
        self.assertIn("16", detail)
        self.assertIn("重建索引", detail)

        # 同步上传同模型不同维度也被 409 拦截，不损坏原索引
        r_up = await self.client.post(
            f"/api/knowledge/{kb_id}/upload",
            files={"file": ("追加文档.txt", _sample_doc("追加内容", paragraphs=4), "text/plain")},
        )
        self.assertEqual(r_up.status_code, 409, r_up.text)
        self.assertIn("重建索引", r_up.json()["detail"])

        # 异步上传同模型不同维度同样在入库前拦截失败，保留原索引与原元数据
        r_up_async = await self.client.post(
            f"/api/knowledge/{kb_id}/upload?async_mode=true",
            files={"file": ("异步追加.txt", _sample_doc("异步追加内容", paragraphs=4), "text/plain")},
        )
        self.assertEqual(r_up_async.status_code, 200, r_up_async.text)
        async_task = await self._wait_task(r_up_async.json()["task_id"])
        self.assertEqual(async_task["status"], "failed", async_task)
        self.assertIn("重建索引", async_task.get("error") or "")
        self.assertEqual(await vs.count(collection_name), kb["doc_count"])

        # 跨库 search_all_knowledge & KnowledgeAssistSkill 均拦截并提示维度不匹配需重建
        cfg = self._embedding_cfg("embed-model-a")
        skill = KnowledgeAssistSkill()
        with (
            patch("services.model_hub.resolve_capability", return_value=cfg),
            patch("core.rag_engine.embedder.Embedder", return_value=self.embedder),
        ):
            skipped_out: list[dict] = []
            warnings_out: list[str] = []
            hits = await search_all_knowledge(
                "液冷服务器", top_k=5, skipped_out=skipped_out, warnings_out=warnings_out
            )
            self.assertEqual(hits, [])
            self.assertEqual(len(skipped_out), 1)
            self.assertEqual(skipped_out[0]["reason"], "dimension_mismatch")
            self.assertEqual(skipped_out[0]["indexed_dim"], 8)
            self.assertEqual(skipped_out[0]["current_dim"], 16)
            self.assertTrue(any("重建索引" in w for w in warnings_out))

            skill_cross = await skill.execute(
                SkillContext(
                    project_id="proj-b2-2",
                    db=None,
                    llm=None,  # type: ignore[arg-type]
                    parameters={"query": "液冷服务器", "top_k": 5},
                )
            )
            self.assertTrue(skill_cross.success)
            self.assertEqual(skill_cross.data["kb_results_count"], 0)
            self.assertEqual(skill_cross.data["skipped_kbs"][0]["reason"], "dimension_mismatch")
            self.assertTrue(any("重建索引" in w for w in skill_cross.warnings))

            # 指定 kb_id 的 KnowledgeAssistSkill 同样返回失败而非旧结果
            skill_single = await skill.execute(
                SkillContext(
                    project_id="proj-b2-2",
                    db=None,
                    llm=None,  # type: ignore[arg-type]
                    parameters={"query": "液冷服务器", "kb_id": kb_id, "top_k": 5},
                )
            )
            self.assertFalse(skill_single.success)
            self.assertTrue(skill_single.data.get("needs_reindex"))
            self.assertIn("重建索引", skill_single.error or "")

        # 兼容历史集合：清除 collection metadata 中的 embedding_dim/embedding_model，验证从首条已存向量动态探测维度
        raw_col = vs.client.get_collection(collection_name)
        raw_col.modify(metadata={"legacy_marker": "true"})
        probed_info = await vs.get_collection_index_info(collection_name, probe_dim=True)
        self.assertEqual(probed_info["embedding_dim"], 8)
        self.assertEqual(probed_info["dim_source"], "probed")

        r_legacy_search = await self.client.post(f"/api/knowledge/{kb_id}/search", params={"query": "液冷服务器"})
        self.assertEqual(r_legacy_search.status_code, 409, r_legacy_search.text)
        self.assertIn("8", r_legacy_search.json()["detail"])
        self.assertIn("16", r_legacy_search.json()["detail"])
        self.assertIn("重建索引", r_legacy_search.json()["detail"])

    async def test_scene3_failed_reindex_preserves_index_and_successful_reindex_restores_search(self) -> None:
        """场景 3：重建中途失败保留原集合与元数据；重建成功后同步更新元数据并恢复单库/跨库检索。"""
        original_embedder = self.embedder  # embed-model-a, dim=8
        kb = await self._create_and_upload_kb(name="重建闭环库", keyword="国产信创数据库适配")
        kb_id = kb["id"]
        orig_collection = kb["collection_name"]
        orig_doc_count = kb["doc_count"]
        vs = knowledge_router._get_vector_store()

        # 切换至新模型 embed-model-b(dim=16)，模拟重建中途失败
        failing_embedder = _DeterministicEmbedder("embed-model-b", dim=16)
        failing_embedder.fail_after_calls = 1
        self.embedder = failing_embedder

        r_fail = await self.client.post(f"/api/knowledge/{kb_id}/reindex")
        self.assertEqual(r_fail.status_code, 200, r_fail.text)
        task_fail = await self._wait_task(r_fail.json()["task_id"])
        self.assertEqual(task_fail["status"], "failed", task_fail)

        # 验证原集合、原 DB 模型与原 Chroma metadata (model-a, dim=8) 完好无损且临时集合已清理
        kb_after_fail = await self._get_kb(kb_id)
        self.assertEqual(kb_after_fail["collection_name"], orig_collection)
        self.assertEqual(kb_after_fail["embedding_model"], "embed-model-a")
        self.assertEqual(kb_after_fail["embedding_dim"], 8)
        self.assertEqual(kb_after_fail["doc_count"], orig_doc_count)
        self.assertEqual(set(vs.list_collections()), {orig_collection})
        orig_meta = vs.client.get_collection(orig_collection).metadata
        self.assertEqual(orig_meta.get(COLLECTION_META_EMBEDDING_MODEL), "embed-model-a")
        self.assertEqual(orig_meta.get(COLLECTION_META_EMBEDDING_DIM), 8)

        # 切回原模型仍可正常单库与跨库检索
        self.embedder = original_embedder
        r_orig_ok = await self.client.post(f"/api/knowledge/{kb_id}/search", params={"query": "国产信创数据库"})
        self.assertEqual(r_orig_ok.status_code, 200, r_orig_ok.text)
        self.assertTrue(r_orig_ok.json()["results"])

        # 再切到正常的新模型 embed-model-b(dim=16)：重建前仍准确报 409
        self.embedder = _DeterministicEmbedder("embed-model-b", dim=16)
        r_before_reindex = await self.client.post(
            f"/api/knowledge/{kb_id}/search", params={"query": "国产信创数据库"}
        )
        self.assertEqual(r_before_reindex.status_code, 409, r_before_reindex.text)
        self.assertIn("重建索引", r_before_reindex.json()["detail"])

        # 正常执行重建索引
        r_reindex = await self.client.post(f"/api/knowledge/{kb_id}/reindex")
        self.assertEqual(r_reindex.status_code, 200, r_reindex.text)
        task_ok = await self._wait_task(r_reindex.json()["task_id"])
        self.assertEqual(task_ok["status"], "completed", task_ok)
        self.assertEqual(task_ok["result"]["embedding_model"], "embed-model-b")
        self.assertEqual(task_ok["result"]["embedding_dim"], 16)
        self.assertEqual(task_ok["result"]["chunks_reindexed"], orig_doc_count)

        # 验证 DB 与新集合 metadata 已同步更新为 (embed-model-b, 16)，且旧集合已删除
        kb_after_ok = await self._get_kb(kb_id)
        new_collection = kb_after_ok["collection_name"]
        self.assertNotEqual(new_collection, orig_collection)
        self.assertEqual(kb_after_ok["embedding_model"], "embed-model-b")
        self.assertEqual(kb_after_ok["embedding_dim"], 16)
        self.assertEqual(kb_after_ok["doc_count"], orig_doc_count)
        self.assertEqual(set(vs.list_collections()), {new_collection})
        new_meta = vs.client.get_collection(new_collection).metadata
        self.assertEqual(new_meta.get(COLLECTION_META_EMBEDDING_MODEL), "embed-model-b")
        self.assertEqual(new_meta.get(COLLECTION_META_EMBEDDING_DIM), 16)

        # 单库 /search 恢复命中新向量结果
        r_after = await self.client.post(f"/api/knowledge/{kb_id}/search", params={"query": "国产信创数据库"})
        self.assertEqual(r_after.status_code, 200, r_after.text)
        self.assertTrue(r_after.json()["results"])

        # 跨库 search_all_knowledge 与 KnowledgeAssistSkill 均恢复命中且无 skipped_kbs / warnings
        cfg = self._embedding_cfg("embed-model-b")
        skill = KnowledgeAssistSkill()
        with (
            patch("services.model_hub.resolve_capability", return_value=cfg),
            patch("core.rag_engine.embedder.Embedder", return_value=self.embedder),
        ):
            skipped_out: list[dict] = []
            warnings_out: list[str] = []
            cross_hits = await search_all_knowledge(
                "国产信创数据库", top_k=5, skipped_out=skipped_out, warnings_out=warnings_out
            )
            self.assertTrue(cross_hits)
            self.assertEqual(skipped_out, [])
            self.assertEqual(warnings_out, [])

            skill_cross = await skill.execute(
                SkillContext(
                    project_id="proj-b2-3",
                    db=None,
                    llm=None,  # type: ignore[arg-type]
                    parameters={"query": "国产信创数据库", "top_k": 5},
                )
            )
            self.assertTrue(skill_cross.success)
            self.assertGreater(skill_cross.data["kb_results_count"], 0)
            self.assertEqual(skill_cross.data["skipped_kbs"], [])
            self.assertEqual(skill_cross.warnings, [])

            skill_single = await skill.execute(
                SkillContext(
                    project_id="proj-b2-3",
                    db=None,
                    llm=None,  # type: ignore[arg-type]
                    parameters={"query": "国产信创数据库", "kb_id": kb_id, "top_k": 5},
                )
            )
            self.assertTrue(skill_single.success)
            self.assertGreater(skill_single.data["kb_results_count"], 0)
            self.assertEqual(skill_single.warnings, [])

    async def test_upstream_embedding_runtime_error_still_returns_502(self) -> None:
        """真正的外部向量接口运行时故障仍返回 502，不与 409 模型/维度冲突混淆。"""
        kb = await self._create_and_upload_kb(name="接口异常区分测试库", keyword="应急演练方案")
        kb_id = kb["id"]

        # 1) EmbeddingError(http_status=502)
        broken_api = _DeterministicEmbedder("embed-model-a", dim=8)
        broken_api.raise_error = EmbeddingError("向量模型服务响应超时（60s）", http_status=502)
        self.embedder = broken_api
        r_err1 = await self.client.post(f"/api/knowledge/{kb_id}/search", params={"query": "应急演练"})
        self.assertEqual(r_err1.status_code, 502, r_err1.text)
        self.assertIn("超时", r_err1.json()["detail"])

        # 2) 未包装的运行时异常
        broken_runtime = _DeterministicEmbedder("embed-model-a", dim=8)
        broken_runtime.raise_error = RuntimeError("模拟上游连接重置")
        self.embedder = broken_runtime
        r_err2 = await self.client.post(f"/api/knowledge/{kb_id}/search", params={"query": "应急演练"})
        self.assertEqual(r_err2.status_code, 502, r_err2.text)
        self.assertIn("模拟上游连接重置", r_err2.json()["detail"])


if __name__ == "__main__":
    unittest.main()
