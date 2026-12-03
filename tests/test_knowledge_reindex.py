"""知识库「重建索引」：更换向量模型后无需重新上传文档即可恢复检索。"""
from __future__ import annotations

import asyncio
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import httpx

from core.settings import reset_settings
from services.database import async_session, close_db, init_db
from services.generate.skills.knowledge_assist_skill import search_all_knowledge
from services.main import app
from services.routers import auth as auth_router
from services.routers import knowledge as knowledge_router
from services.routers.rbac import seed_rbac_defaults


class _FakeEmbedder:
    """按固定维度返回向量的假模型，可模拟中途故障或挂起。"""

    def __init__(self, model_name: str, dim: int, batch_size: int = 4):
        self.model_name = model_name
        self.dim = dim
        self.batch_size = batch_size
        self.calls = 0
        self.fail_after_calls: int | None = None
        self.gate: asyncio.Event | None = None

    async def embed(self, texts: list[str]) -> list[list[float]]:
        if self.gate is not None:
            await self.gate.wait()
        self.calls += 1
        if self.fail_after_calls is not None and self.calls > self.fail_after_calls:
            raise RuntimeError("模拟向量接口故障")
        return [[float(len(t) % 7 + 1)] + [1.0] * (self.dim - 1) for t in texts]


def _make_doc_text(paragraphs: int = 30) -> bytes:
    blocks = [f"第{i}段：售后服务响应时间不超过两小时。" + "资料内容" * 70 for i in range(paragraphs)]
    return "\n\n".join(blocks).encode("utf-8")


class KnowledgeReindexTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self._orig_env = os.environ.copy()
        self._tmp_dir = tempfile.TemporaryDirectory()
        root = Path(self._tmp_dir.name)

        os.environ["BMP_DEBUG"] = "false"
        os.environ["BMP_DB_TYPE"] = "sqlite"
        os.environ["BMP_DATA_DIR"] = str(root)
        os.environ["BMP_SQLITE_PATH"] = str(root / "test_reindex.db")
        os.environ["BMP_AUTH_ENABLED"] = "false"
        os.environ["BMP_DISABLE_NEWS_SCHEDULER"] = "1"

        await close_db()
        reset_settings()
        knowledge_router.reset_vector_store()
        auth_router.reset_login_rate_limits()
        await init_db()
        async with async_session()() as db:
            await seed_rbac_defaults(db)

        self.client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://testserver"
        )
        self.embedder = _FakeEmbedder("model-a", dim=3)
        self._patches = [
            patch.object(knowledge_router, "_ensure_embedding_configured", return_value=None),
            patch.object(knowledge_router, "_get_embedder", side_effect=lambda: self.embedder),
            # 缩小分页，确保测试覆盖跨页读取
            patch.object(knowledge_router, "_REINDEX_PAGE_SIZE", 3),
        ]
        for p in self._patches:
            p.start()

    async def asyncTearDown(self) -> None:
        for p in self._patches:
            p.stop()
        await self.client.aclose()
        await close_db()
        knowledge_router.reset_vector_store()
        os.environ.clear()
        os.environ.update(self._orig_env)
        reset_settings()
        auth_router.reset_login_rate_limits()
        self._tmp_dir.cleanup()

    async def _create_kb_with_doc(self) -> dict:
        r_kb = await self.client.post(
            "/api/knowledge/", json={"name": "重建索引测试库", "embedding_model": "创建时的默认模型"}
        )
        self.assertEqual(r_kb.status_code, 200, r_kb.text)
        kb_id = r_kb.json()["id"]
        r_up = await self.client.post(
            f"/api/knowledge/{kb_id}/upload",
            files={"file": ("售后方案.txt", _make_doc_text(), "text/plain")},
        )
        self.assertEqual(r_up.status_code, 200, r_up.text)
        self.assertGreater(r_up.json()["chunks_added"], 3)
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
        self.fail("重建索引任务未在预期时间内结束")

    def _collections(self) -> set[str]:
        return set(knowledge_router._get_vector_store().list_collections())

    async def test_reindex_switches_to_new_model_and_keeps_documents(self) -> None:
        kb = await self._create_kb_with_doc()
        kb_id = kb["id"]
        old_collection = kb["collection_name"]
        chunk_count = kb["doc_count"]
        # 首次入库后，索引模型记录为实际使用的模型而非创建时的默认值
        self.assertEqual(kb["embedding_model"], "model-a")

        # 即使维度相同，也不能把不同模型的向量混写进同一个集合。
        self.embedder = _FakeEmbedder("model-same-dim", dim=3)
        for async_mode in ("true", "false"):
            r_up = await self.client.post(
                f"/api/knowledge/{kb_id}/upload?async_mode={async_mode}",
                files={"file": ("新资料.txt", _make_doc_text(4), "text/plain")},
            )
            self.assertEqual(r_up.status_code, 409, r_up.text)
            self.assertIn("重建索引", r_up.json()["detail"])
        self.assertEqual(self.embedder.calls, 0)

        self.embedder = _FakeEmbedder("model-b", dim=5)
        r_search = await self.client.post(f"/api/knowledge/{kb_id}/search", params={"query": "售后响应"})
        self.assertEqual(r_search.status_code, 409, r_search.text)
        self.assertIn("重建索引", r_search.json()["detail"])

        r = await self.client.post(f"/api/knowledge/{kb_id}/reindex")
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["task_type"], "kb_reindex")
        task = await self._wait_task(r.json()["task_id"])
        self.assertEqual(task["status"], "completed", task)
        self.assertEqual(task["result"]["chunks_reindexed"], chunk_count)
        self.assertEqual(task["result"]["embedding_model"], "model-b")

        kb_after = await self._get_kb(kb_id)
        self.assertEqual(kb_after["embedding_model"], "model-b")
        self.assertEqual(kb_after["doc_count"], chunk_count)
        self.assertNotEqual(kb_after["collection_name"], old_collection)
        # 旧集合已删除，向量库里只剩切换后的集合
        self.assertEqual(self._collections(), {kb_after["collection_name"]})

        r_docs = await self.client.get(f"/api/knowledge/{kb_id}/documents")
        self.assertEqual(r_docs.status_code, 200, r_docs.text)
        self.assertEqual(
            [(d["doc_name"], d["chunks_count"]) for d in r_docs.json()["documents"]],
            [("售后方案.txt", chunk_count)],
        )
        r_search = await self.client.post(f"/api/knowledge/{kb_id}/search", params={"query": "售后响应"})
        self.assertEqual(r_search.status_code, 200, r_search.text)
        self.assertTrue(r_search.json()["results"])

        # 再次重建会换回原集合名，同样可用
        r = await self.client.post(f"/api/knowledge/{kb_id}/reindex")
        task = await self._wait_task(r.json()["task_id"])
        self.assertEqual(task["status"], "completed", task)
        kb_again = await self._get_kb(kb_id)
        self.assertEqual(kb_again["collection_name"], old_collection)
        self.assertEqual(self._collections(), {old_collection})

    async def test_failed_reindex_keeps_original_index(self) -> None:
        kb = await self._create_kb_with_doc()
        kb_id = kb["id"]
        original_embedder = self.embedder

        failing = _FakeEmbedder("model-b", dim=5)
        failing.fail_after_calls = 1
        self.embedder = failing
        r = await self.client.post(f"/api/knowledge/{kb_id}/reindex")
        task = await self._wait_task(r.json()["task_id"])
        self.assertEqual(task["status"], "failed", task)
        self.assertIn("模拟向量接口故障", task["error"])

        # 知识库仍指向原索引，半成品集合已清理，换回原模型后检索照常
        kb_after = await self._get_kb(kb_id)
        self.assertEqual(kb_after["collection_name"], kb["collection_name"])
        self.assertEqual(kb_after["embedding_model"], "model-a")
        self.assertEqual(kb_after["doc_count"], kb["doc_count"])
        self.assertEqual(self._collections(), {kb["collection_name"]})
        self.embedder = original_embedder
        r_search = await self.client.post(f"/api/knowledge/{kb_id}/search", params={"query": "售后响应"})
        self.assertEqual(r_search.status_code, 200, r_search.text)
        self.assertTrue(r_search.json()["results"])

    async def test_running_reindex_blocks_changes_and_cancel_discards_new_index(self) -> None:
        kb = await self._create_kb_with_doc()
        kb_id = kb["id"]

        blocked = _FakeEmbedder("model-b", dim=5)
        blocked.gate = asyncio.Event()
        self.embedder = blocked
        r = await self.client.post(f"/api/knowledge/{kb_id}/reindex")
        self.assertEqual(r.status_code, 200, r.text)
        task_id = r.json()["task_id"]
        new_collection = knowledge_router._reindex_target_collection(kb["collection_name"])
        for _ in range(100):
            if new_collection in self._collections():
                break
            await asyncio.sleep(0.05)
        self.assertIn(new_collection, self._collections())

        r_again = await self.client.post(f"/api/knowledge/{kb_id}/reindex")
        r_upload = await self.client.post(
            f"/api/knowledge/{kb_id}/upload?async_mode=true",
            files={"file": ("新资料.txt", _make_doc_text(4), "text/plain")},
        )
        r_del_doc = await self.client.delete(
            f"/api/knowledge/{kb_id}/documents", params={"doc_name": "售后方案.txt"}
        )
        r_del_kb = await self.client.delete(f"/api/knowledge/{kb_id}")
        for resp in (r_again, r_upload, r_del_doc, r_del_kb):
            self.assertEqual(resp.status_code, 409, resp.text)
            self.assertIn("正在重建索引", resp.json()["detail"])

        r_cancel = await self.client.post(f"/api/tasks/{task_id}/cancel")
        self.assertEqual(r_cancel.status_code, 200, r_cancel.text)
        self.assertTrue(r_cancel.json()["cancelled"])
        for _ in range(100):
            if self._collections() == {kb["collection_name"]}:
                break
            await asyncio.sleep(0.05)
        self.assertEqual(self._collections(), {kb["collection_name"]})
        kb_after = await self._get_kb(kb_id)
        self.assertEqual(kb_after["collection_name"], kb["collection_name"])
        self.assertEqual(kb_after["embedding_model"], "model-a")

        # 取消后恢复可操作
        r_del_doc = await self.client.delete(
            f"/api/knowledge/{kb_id}/documents", params={"doc_name": "售后方案.txt"}
        )
        self.assertEqual(r_del_doc.status_code, 200, r_del_doc.text)

    async def test_reindex_waits_for_synchronous_and_background_uploads(self) -> None:
        kb = await self._create_kb_with_doc()
        kb_id = kb["id"]
        original_embed = self.embedder.embed
        for async_mode in ("false", "true"):
            with self.subTest(async_mode=async_mode):
                embedding = asyncio.Event()
                release_embed = asyncio.Event()

                async def slow_embed(texts):
                    embedding.set()
                    await release_embed.wait()
                    return await original_embed(texts)

                with patch.object(self.embedder, "embed", side_effect=slow_embed):
                    upload = asyncio.create_task(
                        self.client.post(
                            f"/api/knowledge/{kb_id}/upload?async_mode={async_mode}",
                            files={"file": (f"新材料-{async_mode}.txt", _make_doc_text(4), "text/plain")},
                        )
                    )
                    try:
                        await asyncio.wait_for(embedding.wait(), 5)
                        r = await self.client.post(f"/api/knowledge/{kb_id}/reindex")
                        self.assertEqual(r.status_code, 409, r.text)
                    finally:
                        release_embed.set()
                        uploaded = await upload
                    self.assertEqual(uploaded.status_code, 200, uploaded.text)
                    if async_mode == "true":
                        task = await self._wait_task(uploaded.json()["task_id"])
                        self.assertEqual(task["status"], "completed", task)

    async def test_cancel_waits_for_in_flight_vector_write(self) -> None:
        kb = await self._create_kb_with_doc()
        kb_id = kb["id"]
        vs = knowledge_router._get_vector_store()
        original_add = vs.add_documents
        writing = asyncio.Event()
        release_write = asyncio.Event()

        async def slow_add(*args, **kwargs):
            writing.set()
            await release_write.wait()
            await original_add(*args, **kwargs)

        with patch.object(vs, "add_documents", side_effect=slow_add):
            r = await self.client.post(f"/api/knowledge/{kb_id}/reindex")
            task_id = r.json()["task_id"]
            try:
                await asyncio.wait_for(writing.wait(), 5)
                r_cancel = await self.client.post(f"/api/tasks/{task_id}/cancel")
                self.assertTrue(r_cancel.json()["cancelled"])
                r_retry = await self.client.post(f"/api/knowledge/{kb_id}/reindex")
                self.assertEqual(r_retry.status_code, 409, r_retry.text)
            finally:
                release_write.set()
            for _ in range(100):
                r_retry = await self.client.post(f"/api/knowledge/{kb_id}/reindex")
                if r_retry.status_code != 409:
                    break
                await asyncio.sleep(0.02)
            self.assertEqual(r_retry.status_code, 200, r_retry.text)
            task = await self._wait_task(r_retry.json()["task_id"])
            self.assertEqual(task["status"], "completed", task)
            self.assertEqual(task["result"]["chunks_reindexed"], kb["doc_count"])

    async def test_switch_does_not_accept_late_cancellation(self) -> None:
        kb = await self._create_kb_with_doc()
        kb_id = kb["id"]
        original_publish = knowledge_router._publish_rebuilt_index
        publishing = asyncio.Event()
        release_publish = asyncio.Event()

        async def slow_publish(*args, **kwargs):
            publishing.set()
            await release_publish.wait()
            await original_publish(*args, **kwargs)

        self.embedder = _FakeEmbedder("model-b", dim=5)
        with patch.object(knowledge_router, "_publish_rebuilt_index", side_effect=slow_publish):
            r = await self.client.post(f"/api/knowledge/{kb_id}/reindex")
            task_id = r.json()["task_id"]
            try:
                await asyncio.wait_for(publishing.wait(), 5)
                r_cancel = await self.client.post(f"/api/tasks/{task_id}/cancel")
                self.assertFalse(r_cancel.json()["cancelled"])
                self.assertEqual(r_cancel.json()["status"], "running")
            finally:
                release_publish.set()
            task = await self._wait_task(task_id)
            self.assertEqual(task["status"], "completed", task)
        kb_after = await self._get_kb(kb_id)
        self.assertEqual(self._collections(), {kb_after["collection_name"]})
        self.assertEqual(kb_after["doc_count"], kb["doc_count"])
        self.assertEqual(kb_after["embedding_model"], "model-b")

    async def test_empty_index_can_be_reset_after_removing_last_document(self) -> None:
        kb = await self._create_kb_with_doc()
        kb_id = kb["id"]
        deleted = await self.client.delete(f"/api/knowledge/{kb_id}/documents", params={"doc_name": "售后方案.txt"})
        self.assertEqual(deleted.json()["doc_count"], 0)
        self.embedder = _FakeEmbedder("model-b", dim=5)
        r = await self.client.post(f"/api/knowledge/{kb_id}/reindex")
        task = await self._wait_task(r.json()["task_id"])
        self.assertEqual(task["status"], "completed", task)
        self.assertEqual(task["result"]["chunks_reindexed"], 0)
        self.assertEqual(self.embedder.calls, 0)
        upload = await self.client.post(
            f"/api/knowledge/{kb_id}/upload",
            files={"file": ("新资料.txt", _make_doc_text(4), "text/plain")},
        )
        self.assertEqual(upload.status_code, 200, upload.text)

    async def test_global_search_ignores_interrupted_reindex_and_startup_cleans_it(self) -> None:
        kb = await self._create_kb_with_doc()
        live = kb["collection_name"]
        leftover = knowledge_router._reindex_target_collection(live)
        vs = knowledge_router._get_vector_store()
        # 模拟进程在重建中途退出：备用集合里留下了部分新向量
        await vs.add_documents(leftover, ids=["x"], texts=["残留"], embeddings=[[1.0] * 5])
        self.assertEqual(self._collections(), {live, leftover})

        cfg = SimpleNamespace(
            configured=True, binding_config={}, model="model-a", api_key="", api_base="", custom_headers={}
        )
        previous_calls = self.embedder.calls
        with (
            patch("services.model_hub.resolve_capability", return_value=cfg),
            patch("core.rag_engine.embedder.Embedder", return_value=self.embedder),
        ):
            results = await search_all_knowledge("售后响应")
        self.assertTrue(results)
        self.assertTrue(all(result["metadata"]["source"] == "售后方案.txt" for result in results))
        self.assertEqual(self.embedder.calls - previous_calls, 1)

        await knowledge_router.cleanup_interrupted_reindex()

        self.assertEqual(self._collections(), {live})
        self.assertEqual(await vs.count(live), kb["doc_count"])


if __name__ == "__main__":
    unittest.main()
