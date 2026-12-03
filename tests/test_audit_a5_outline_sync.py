"""A5 回归测试：大纲编辑同步严格以稳定 node_id 绝对优先，杜绝改标题/重排/删后新建同名导致正文与资产串绑。

覆盖场景（通过真实 FastAPI 路由 PUT/GET /api/generate/{project_id}/outline、
GET /api/generate/{project_id}/chapters、GET/PUT /api/generate/{project_id}/content/{chapter_id}
以及 persistence.py 直接调用入口）：
1. 互换两章标题 -> 正文、章节版本（chapter_versions）、补充说明、修改建议历史、磁盘配图（illustrations/{cid}.png）
   全部严格跟随原节点 ID，绝不串绑；
2. 两个同名章节调整顺序（重排）-> 正文、版本、补充说明、配图各自跟对原节点 ID 不串位；
3. 删除某章节后再新增同名节点（分别测试带新 ID 与不带 ID 两种情况）->
   旧章节正文、版本、补充说明、修改建议、磁盘配图全部被清理，新增同名章节为空白 pending，绝不继承旧内容；
4. 无 node_id 的历史旧大纲迁移 -> 首次编辑/同步保守保留对应正文、版本、补充说明与配图，
   同时为顶层及嵌套子级节点自动补齐稳定唯一 node_id 回写 outline.tree 与 score_mapping['chapters']；
   后续再互换标题同样按新赋的稳定 ID 准确跟随；
5. 直接调用 sync_chapters_from_outline（不显式传 prev_chapter_node_ids）自动提取旧映射并执行稳定 ID 匹配，
   且对多级嵌套/重复 ID 节点完成唯一化补齐。
"""
from __future__ import annotations

import base64
import io
import os
import tempfile
import unittest
from pathlib import Path

import httpx
from PIL import Image
from sqlalchemy import select

from core.settings import get_settings, reset_settings
from services.database import async_session, close_db, init_db
from services.generate.persistence import sync_chapters_from_outline, upsert_outline
from services.main import app
from services.models import Chapter, Outline, Project, User
from services.routers import auth as auth_router
from services.routers.rbac import seed_rbac_defaults


def _make_png_bytes(color: tuple[int, int, int]) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (16, 16), color).save(buf, format="PNG")
    return buf.getvalue()


def _decode_data_url_bytes(data_url: str | None) -> bytes:
    assert data_url and "," in data_url, f"无效 data URL: {data_url!r}"
    return base64.b64decode(data_url.split(",", 1)[1])


class AuditA5OutlineSyncTest(unittest.IsolatedAsyncioTestCase):
    """A5 稳定节点 ID 大纲同步回归测试（真实 FastAPI 路由 + 持久化直调）。"""

    async def asyncSetUp(self) -> None:
        self._orig_env = os.environ.copy()
        self._tmp_dir = tempfile.TemporaryDirectory()
        root = Path(self._tmp_dir.name)

        os.environ["BMP_DEBUG"] = "false"
        os.environ["BMP_DB_TYPE"] = "sqlite"
        os.environ["BMP_DATA_DIR"] = str(root)
        os.environ["BMP_SQLITE_PATH"] = str(root / "test_audit_a5.db")
        os.environ["BMP_AUTH_ENABLED"] = "false"
        os.environ["BMP_DISABLE_NEWS_SCHEDULER"] = "1"

        await close_db()
        reset_settings()
        auth_router.reset_login_rate_limits()
        await init_db()
        async with async_session()() as db:
            await seed_rbac_defaults(db)

        self.client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://testserver",
        )

    async def asyncTearDown(self) -> None:
        await self.client.aclose()
        await close_db()
        os.environ.clear()
        os.environ.update(self._orig_env)
        reset_settings()
        auth_router.reset_login_rate_limits()
        self._tmp_dir.cleanup()

    async def _create_project(self, name: str = "合成智慧园区投标项目") -> str:
        async with async_session()() as db:
            user = (await db.execute(select(User).limit(1))).scalar_one()
            proj = Project(name=name, user_id=user.id, config={})
            db.add(proj)
            await db.commit()
            return str(proj.id)

    def _illustration_path(self, project_id: str, chapter_id: str) -> Path:
        return get_settings().get_projects_dir() / str(project_id) / "illustrations" / f"{chapter_id}.png"

    async def _populate_chapter_assets(
        self,
        project_id: str,
        chapter_id: str,
        *,
        v1_content: str,
        v2_content: str,
        supplement: str,
        revision_note: str,
        png_bytes: bytes,
    ) -> None:
        """通过真实接口写入两版正文（自动生成 chapter_versions）与补充说明，并写入修改历史与磁盘配图。"""
        r1 = await self.client.put(
            f"/api/generate/{project_id}/content/{chapter_id}",
            json={"content": v1_content, "supplement": supplement},
        )
        self.assertEqual(r1.status_code, 200, r1.text)

        r2 = await self.client.put(
            f"/api/generate/{project_id}/content/{chapter_id}",
            json={"content": v2_content, "supplement": supplement},
        )
        self.assertEqual(r2.status_code, 200, r2.text)
        self.assertEqual(len(r2.json()["chapter"]["versions"]), 1)

        async with async_session()() as db:
            proj = (await db.execute(select(Project).where(Project.id == project_id))).scalar_one()
            cfg = dict(proj.config or {})
            rev_map = dict(cfg.get("chapter_revision_history") or {})
            rev_map[chapter_id] = [
                {
                    "id": f"rev_{chapter_id[:8]}",
                    "instruction": revision_note,
                    "created_at": "2026-12-03T10:00:00",
                }
            ]
            cfg["chapter_revision_history"] = rev_map
            proj.config = cfg
            await db.commit()

        ill_path = self._illustration_path(project_id, chapter_id)
        ill_path.parent.mkdir(parents=True, exist_ok=True)
        ill_path.write_bytes(png_bytes)

    async def _get_node_to_chapter_map(self, project_id: str) -> dict[str, str]:
        resp = await self.client.get(f"/api/generate/{project_id}/outline")
        self.assertEqual(resp.status_code, 200, resp.text)
        sm = resp.json().get("score_mapping") or {}
        ch_meta = sm.get("chapters") or {}
        return {
            str(meta["node_id"]): str(cid)
            for cid, meta in ch_meta.items()
            if isinstance(meta, dict) and meta.get("node_id")
        }

    # ──────────────────────────────────────────────────────────────────────────
    # 场景 1：互换两章标题 -> 正文、版本、补充说明、修改历史、磁盘配图全部严格跟对原节点 ID
    # ──────────────────────────────────────────────────────────────────────────
    async def test_scenario1_swap_two_chapter_titles_preserves_assets_by_node_id(self) -> None:
        pid = await self._create_project("场景1-互换标题测试")

        init_nodes = [
            {"id": "nid_alpha", "title": "第一章 技术方案", "level": 1, "children": []},
            {"id": "nid_beta", "title": "第二章 售后服务", "level": 1, "children": []},
        ]
        put_init = await self.client.put(f"/api/generate/{pid}/outline", json={"nodes": init_nodes})
        self.assertEqual(put_init.status_code, 200, put_init.text)

        node_to_cid = await self._get_node_to_chapter_map(pid)
        cid_alpha = node_to_cid["nid_alpha"]
        cid_beta = node_to_cid["nid_beta"]
        self.assertNotEqual(cid_alpha, cid_beta)

        png_alpha = _make_png_bytes((220, 40, 40))
        png_beta = _make_png_bytes((40, 80, 220))

        await self._populate_chapter_assets(
            pid,
            cid_alpha,
            v1_content="ALPHA初稿：微服务高可用架构设计",
            v2_content="ALPHA定稿：微服务高可用架构设计（增强版）",
            supplement="ALPHA补充：要求三地五中心容灾指标",
            revision_note="ALPHA建议：增加系统架构图说明",
            png_bytes=png_alpha,
        )
        await self._populate_chapter_assets(
            pid,
            cid_beta,
            v1_content="BETA初稿：7x24小时驻场维保承诺",
            v2_content="BETA定稿：7x24小时驻场维保与备件响应承诺",
            supplement="BETA补充：质保期三年免费巡检",
            revision_note="BETA建议：细化故障分级响应时间",
            png_bytes=png_beta,
        )

        # 互换两章标题（节点 ID 保持不变）
        swapped_nodes = [
            {"id": "nid_alpha", "title": "第二章 售后服务", "level": 1, "children": []},
            {"id": "nid_beta", "title": "第一章 技术方案", "level": 1, "children": []},
        ]
        put_swap = await self.client.put(f"/api/generate/{pid}/outline", json={"nodes": swapped_nodes})
        self.assertEqual(put_swap.status_code, 200, put_swap.text)

        new_map = await self._get_node_to_chapter_map(pid)
        self.assertEqual(new_map["nid_alpha"], cid_alpha)
        self.assertEqual(new_map["nid_beta"], cid_beta)

        detail_alpha = (await self.client.get(f"/api/generate/{pid}/content/{cid_alpha}")).json()["chapter"]
        detail_beta = (await self.client.get(f"/api/generate/{pid}/content/{cid_beta}")).json()["chapter"]

        # nid_alpha 标题变为「第二章 售后服务」，但正文/版本/补充说明/修改建议/配图全部仍是 ALPHA
        self.assertEqual(detail_alpha["title"], "第二章 售后服务")
        self.assertEqual(detail_alpha["sort_order"], 0)
        self.assertEqual(detail_alpha["content"], "ALPHA定稿：微服务高可用架构设计（增强版）")
        self.assertEqual(detail_alpha["versions"][0]["content"], "ALPHA初稿：微服务高可用架构设计")
        self.assertEqual(detail_alpha["supplement"], "ALPHA补充：要求三地五中心容灾指标")
        self.assertEqual(detail_alpha["revision_history"][0]["instruction"], "ALPHA建议：增加系统架构图说明")
        self.assertTrue(detail_alpha["has_illustration"])
        self.assertEqual(_decode_data_url_bytes(detail_alpha["illustration_data_url"]), png_alpha)

        # nid_beta 标题变为「第一章 技术方案」，但正文/版本/补充说明/修改建议/配图全部仍是 BETA
        self.assertEqual(detail_beta["title"], "第一章 技术方案")
        self.assertEqual(detail_beta["sort_order"], 1)
        self.assertEqual(detail_beta["content"], "BETA定稿：7x24小时驻场维保与备件响应承诺")
        self.assertEqual(detail_beta["versions"][0]["content"], "BETA初稿：7x24小时驻场维保承诺")
        self.assertEqual(detail_beta["supplement"], "BETA补充：质保期三年免费巡检")
        self.assertEqual(detail_beta["revision_history"][0]["instruction"], "BETA建议：细化故障分级响应时间")
        self.assertTrue(detail_beta["has_illustration"])
        self.assertEqual(_decode_data_url_bytes(detail_beta["illustration_data_url"]), png_beta)

    # ──────────────────────────────────────────────────────────────────────────
    # 场景 2：两个同名章节调整顺序（重排）-> 正文、版本、配图各自跟对原节点 ID 不串位
    # ──────────────────────────────────────────────────────────────────────────
    async def test_scenario2_reorder_duplicate_title_chapters_keeps_node_binding(self) -> None:
        pid = await self._create_project("场景2-同名章节重排测试")

        init_nodes = [
            {"id": "dup_1", "title": "系统实施方案", "level": 1, "children": []},
            {"id": "dup_2", "title": "系统实施方案", "level": 1, "children": []},
        ]
        put_init = await self.client.put(f"/api/generate/{pid}/outline", json={"nodes": init_nodes})
        self.assertEqual(put_init.status_code, 200, put_init.text)

        node_to_cid = await self._get_node_to_chapter_map(pid)
        cid_1 = node_to_cid["dup_1"]
        cid_2 = node_to_cid["dup_2"]
        self.assertNotEqual(cid_1, cid_2)

        png_1 = _make_png_bytes((20, 180, 60))
        png_2 = _make_png_bytes((240, 190, 20))

        await self._populate_chapter_assets(
            pid,
            cid_1,
            v1_content="第一标段实施初稿",
            v2_content="第一标段实施定稿（北京中心）",
            supplement="第一标段补充：60日历天交付",
            revision_note="第一标段建议：突出里程碑",
            png_bytes=png_1,
        )
        await self._populate_chapter_assets(
            pid,
            cid_2,
            v1_content="第二标段实施初稿",
            v2_content="第二标段实施定稿（上海灾备）",
            supplement="第二标段补充：90日历天交付",
            revision_note="第二标段建议：突出双活切换",
            png_bytes=png_2,
        )

        # 将 dup_2 拖到 dup_1 前面
        reordered_nodes = [
            {"id": "dup_2", "title": "系统实施方案", "level": 1, "children": []},
            {"id": "dup_1", "title": "系统实施方案", "level": 1, "children": []},
        ]
        put_reorder = await self.client.put(f"/api/generate/{pid}/outline", json={"nodes": reordered_nodes})
        self.assertEqual(put_reorder.status_code, 200, put_reorder.text)

        chapters_list = (await self.client.get(f"/api/generate/{pid}/chapters")).json()["chapters"]
        self.assertEqual([c["id"] for c in chapters_list], [cid_2, cid_1])
        self.assertEqual([c["sort_order"] for c in chapters_list], [0, 1])

        new_map = await self._get_node_to_chapter_map(pid)
        self.assertEqual(new_map["dup_2"], cid_2)
        self.assertEqual(new_map["dup_1"], cid_1)

        d_first = (await self.client.get(f"/api/generate/{pid}/content/{cid_2}")).json()["chapter"]
        d_second = (await self.client.get(f"/api/generate/{pid}/content/{cid_1}")).json()["chapter"]

        self.assertEqual(d_first["sort_order"], 0)
        self.assertEqual(d_first["content"], "第二标段实施定稿（上海灾备）")
        self.assertEqual(d_first["versions"][0]["content"], "第二标段实施初稿")
        self.assertEqual(d_first["supplement"], "第二标段补充：90日历天交付")
        self.assertEqual(_decode_data_url_bytes(d_first["illustration_data_url"]), png_2)

        self.assertEqual(d_second["sort_order"], 1)
        self.assertEqual(d_second["content"], "第一标段实施定稿（北京中心）")
        self.assertEqual(d_second["versions"][0]["content"], "第一标段实施初稿")
        self.assertEqual(d_second["supplement"], "第一标段补充：60日历天交付")
        self.assertEqual(_decode_data_url_bytes(d_second["illustration_data_url"]), png_1)

    # ──────────────────────────────────────────────────────────────────────────
    # 场景 3：删除某章节后再新增同名节点（带新 ID 与不带 ID 两种情况）
    #         -> 旧章节正文/版本/补充/配图全部清理，新同名章节为空白 pending 绝不复活继承
    # ──────────────────────────────────────────────────────────────────────────
    async def test_scenario3_delete_and_recreate_same_title_with_new_id_and_without_id(self) -> None:
        for case_label, recreated_node in (
            ("with_new_id", {"id": "nid_brand_new", "title": "第一章 技术方案", "level": 1, "children": []}),
            ("without_id", {"title": "第一章 技术方案", "level": 1, "children": []}),
        ):
            with self.subTest(case=case_label):
                pid = await self._create_project(f"场景3-删后重建同名-{case_label}")

                init_nodes = [
                    {"id": "nid_delete_me", "title": "第一章 技术方案", "level": 1, "children": []},
                    {"id": "nid_keep_me", "title": "第二章 商务响应", "level": 1, "children": []},
                ]
                put_init = await self.client.put(f"/api/generate/{pid}/outline", json={"nodes": init_nodes})
                self.assertEqual(put_init.status_code, 200, put_init.text)

                node_to_cid = await self._get_node_to_chapter_map(pid)
                old_deleted_cid = node_to_cid["nid_delete_me"]
                kept_cid = node_to_cid["nid_keep_me"]

                png_old = _make_png_bytes((150, 30, 150))
                png_kept = _make_png_bytes((30, 150, 150))

                await self._populate_chapter_assets(
                    pid,
                    old_deleted_cid,
                    v1_content="待删旧章节初稿",
                    v2_content="待删旧章节定稿（绝不能被新建同名章节继承）",
                    supplement="待删旧章节补充说明",
                    revision_note="待删旧章节修改建议",
                    png_bytes=png_old,
                )
                await self._populate_chapter_assets(
                    pid,
                    kept_cid,
                    v1_content="保留章节初稿",
                    v2_content="保留章节定稿",
                    supplement="保留章节补充说明",
                    revision_note="保留章节修改建议",
                    png_bytes=png_kept,
                )

                old_ill_path = self._illustration_path(pid, old_deleted_cid)
                kept_ill_path = self._illustration_path(pid, kept_cid)
                self.assertTrue(old_ill_path.is_file())
                self.assertTrue(kept_ill_path.is_file())

                # 删除 nid_delete_me 并新增同名节点（带新 ID 或不带 ID）
                next_nodes = [
                    {"id": "nid_keep_me", "title": "第二章 商务响应", "level": 1, "children": []},
                    dict(recreated_node),
                ]
                put_next = await self.client.put(f"/api/generate/{pid}/outline", json={"nodes": next_nodes})
                self.assertEqual(put_next.status_code, 200, put_next.text)

                # 旧章节记录必须已删除（404）
                old_resp = await self.client.get(f"/api/generate/{pid}/content/{old_deleted_cid}")
                self.assertEqual(old_resp.status_code, 404)

                # 旧章节磁盘配图与 project.config 中所有孤儿元数据必须已彻底清理
                self.assertFalse(old_ill_path.exists())
                self.assertTrue(kept_ill_path.is_file())
                async with async_session()() as db:
                    proj = (await db.execute(select(Project).where(Project.id == pid))).scalar_one()
                    cfg = proj.config or {}
                    for map_key in ("chapter_versions", "chapter_supplements", "chapter_revision_history"):
                        self.assertNotIn(old_deleted_cid, cfg.get(map_key) or {})
                        self.assertIn(kept_cid, cfg.get(map_key) or {})

                # 新同名章节必须是全新 Chapter ID、状态为 pending 且完全空白，且获得了非空稳定 node_id
                chapters_list = (await self.client.get(f"/api/generate/{pid}/chapters")).json()["chapters"]
                self.assertEqual(len(chapters_list), 2)
                self.assertEqual(chapters_list[0]["id"], kept_cid)
                new_ch = chapters_list[1]
                self.assertNotEqual(new_ch["id"], old_deleted_cid)
                self.assertEqual(new_ch["title"], "第一章 技术方案")
                self.assertEqual(new_ch["status"], "pending")
                self.assertEqual(new_ch["word_count"], 0)
                self.assertEqual(new_ch["version_count"], 0)
                self.assertFalse(new_ch["has_supplement"])
                self.assertFalse(new_ch["has_illustration"])

                new_detail = (await self.client.get(f"/api/generate/{pid}/content/{new_ch['id']}")).json()["chapter"]
                self.assertEqual(new_detail["content"], "")
                self.assertEqual(new_detail["versions"], [])
                self.assertEqual(new_detail["supplement"], "")
                self.assertEqual(new_detail["revision_history"], [])
                self.assertFalse(new_detail["has_illustration"])

                # 检查 outline.tree 与 score_mapping 均写入了新节点 ID（且不等于被删除的 nid_delete_me）
                outline_resp = (await self.client.get(f"/api/generate/{pid}/outline")).json()
                tree_chapters = outline_resp["outline"]["chapters"]
                assigned_nid = tree_chapters[1].get("id")
                self.assertTrue(isinstance(assigned_nid, str) and assigned_nid.strip())
                self.assertNotEqual(assigned_nid, "nid_delete_me")
                if case_label == "with_new_id":
                    self.assertEqual(assigned_nid, "nid_brand_new")
                self.assertEqual(
                    outline_resp["score_mapping"]["chapters"][new_ch["id"]]["node_id"],
                    assigned_nid,
                )

    # ──────────────────────────────────────────────────────────────────────────
    # 场景 4：无 node_id 的历史旧大纲迁移 -> 首次同步保守保留正文并补齐稳定 ID，
    #         后续互换标题按新赋稳定 ID 准确跟随
    # ──────────────────────────────────────────────────────────────────────────
    async def test_scenario4_legacy_outline_without_node_ids_migrates_and_swaps_safely(self) -> None:
        pid = await self._create_project("场景4-历史无ID大纲平滑迁移")

        # 直接在 DB 构造历史无 node_id 旧大纲与已有正文/版本/补充/配图的旧 Chapter
        png_a = _make_png_bytes((10, 120, 200))
        png_b = _make_png_bytes((200, 120, 10))
        async with async_session()() as db:
            legacy_outline = Outline(
                project_id=pid,
                mode="aligned",
                tree={
                    "chapters": [
                        {
                            "title": "第一章 总体技术方案",
                            "level": 1,
                            "children": [
                                {
                                    "title": "1.1 系统总体架构",
                                    "level": 2,
                                    "children": [{"title": "1.1.1 核心组件设计", "level": 3}],
                                }
                            ],
                        },
                        {
                            "title": "第二章 运维服务方案",
                            "level": 1,
                            "children": [{"title": "2.1 应急响应机制", "level": 2}],
                        },
                    ]
                },
                score_mapping={},  # 历史大纲无 chapters node_id 映射
                reviewed=False,
            )
            db.add(legacy_outline)
            await db.flush()

            ch_a = Chapter(
                project_id=pid,
                outline_id=legacy_outline.id,
                title="第一章 总体技术方案",
                sort_order=0,
                status="generated",
                content="历史正文A：总体技术方案核心内容",
                word_count=16,
            )
            ch_b = Chapter(
                project_id=pid,
                outline_id=legacy_outline.id,
                title="第二章 运维服务方案",
                sort_order=1,
                status="generated",
                content="历史正文B：运维服务与应急保障内容",
                word_count=17,
            )
            db.add_all([ch_a, ch_b])
            await db.flush()
            cid_a, cid_b = str(ch_a.id), str(ch_b.id)

            proj = (await db.execute(select(Project).where(Project.id == pid))).scalar_one()
            proj.config = {
                "chapter_versions": {
                    cid_a: [{"id": "ver_old_a", "content": "历史版本A-v1", "source": "manual_edit"}],
                    cid_b: [{"id": "ver_old_b", "content": "历史版本B-v1", "source": "manual_edit"}],
                },
                "chapter_supplements": {
                    cid_a: "历史补充A",
                    cid_b: "历史补充B",
                },
            }
            await db.commit()

        ill_a = self._illustration_path(pid, cid_a)
        ill_b = self._illustration_path(pid, cid_b)
        ill_a.parent.mkdir(parents=True, exist_ok=True)
        ill_a.write_bytes(png_a)
        ill_b.write_bytes(png_b)

        # 第 1 次同步：传入无 id 的历史节点（同时新增一个带新 id 的第三章），保守保留历史正文并补齐稳定 ID
        first_sync_nodes = [
            {
                "title": "第一章 总体技术方案",
                "level": 1,
                "children": [
                    {
                        "title": "1.1 系统总体架构",
                        "level": 2,
                        "children": [{"title": "1.1.1 核心组件设计", "level": 3}],
                    }
                ],
            },
            {
                "title": "第二章 运维服务方案",
                "level": 1,
                "children": [{"title": "2.1 应急响应机制", "level": 2}],
            },
            {
                "id": "new_ch_3",
                "title": "第三章 培训计划",
                "level": 1,
                "children": [],
            },
        ]
        put_migrate = await self.client.put(f"/api/generate/{pid}/outline", json={"nodes": first_sync_nodes})
        self.assertEqual(put_migrate.status_code, 200, put_migrate.text)

        # 验证历史两章正文/版本/补充/配图全部保守保留
        d_a = (await self.client.get(f"/api/generate/{pid}/content/{cid_a}")).json()["chapter"]
        d_b = (await self.client.get(f"/api/generate/{pid}/content/{cid_b}")).json()["chapter"]
        self.assertEqual(d_a["content"], "历史正文A：总体技术方案核心内容")
        self.assertEqual(d_a["versions"][0]["content"], "历史版本A-v1")
        self.assertEqual(d_a["supplement"], "历史补充A")
        self.assertEqual(_decode_data_url_bytes(d_a["illustration_data_url"]), png_a)
        self.assertEqual(d_b["content"], "历史正文B：运维服务与应急保障内容")
        self.assertEqual(d_b["versions"][0]["content"], "历史版本B-v1")
        self.assertEqual(d_b["supplement"], "历史补充B")
        self.assertEqual(_decode_data_url_bytes(d_b["illustration_data_url"]), png_b)

        # 验证 outline.tree 中顶层及所有二三级子节点均已自动补齐稳定唯一 id，并回写 score_mapping['chapters']
        outline_data = (await self.client.get(f"/api/generate/{pid}/outline")).json()
        migrated_chapters = outline_data["outline"]["chapters"]
        all_ids: list[str] = []

        def _collect_ids(nodes: list[dict]) -> None:
            for n in nodes:
                nid = n.get("id")
                self.assertTrue(isinstance(nid, str) and nid.strip(), f"节点未补齐稳定 id: {n}")
                all_ids.append(nid)
                if n.get("children"):
                    _collect_ids(n["children"])

        _collect_ids(migrated_chapters)
        self.assertEqual(len(all_ids), len(set(all_ids)), f"补齐后的节点 id 存在重复: {all_ids}")
        self.assertEqual(len(all_ids), 6)  # 3 顶层 + 2 二级 + 1 三级

        migrated_nid_a = migrated_chapters[0]["id"]
        migrated_nid_b = migrated_chapters[1]["id"]
        migrated_nid_c = migrated_chapters[2]["id"]
        self.assertEqual(migrated_nid_c, "new_ch_3")
        sm_chapters = outline_data["score_mapping"]["chapters"]
        self.assertEqual(sm_chapters[cid_a]["node_id"], migrated_nid_a)
        self.assertEqual(sm_chapters[cid_b]["node_id"], migrated_nid_b)

        # 第 2 次同步：使用刚刚迁移自动补齐的稳定 ID 互换前两章标题
        swapped_after_migration = [
            {**migrated_chapters[0], "title": "第二章 运维服务方案"},
            {**migrated_chapters[1], "title": "第一章 总体技术方案"},
            migrated_chapters[2],
        ]
        put_swap = await self.client.put(
            f"/api/generate/{pid}/outline",
            json={"nodes": swapped_after_migration},
        )
        self.assertEqual(put_swap.status_code, 200, put_swap.text)

        # 互换后仍精准按迁移生成的稳定 ID 跟随原正文/版本/补充/配图
        d_a_after = (await self.client.get(f"/api/generate/{pid}/content/{cid_a}")).json()["chapter"]
        d_b_after = (await self.client.get(f"/api/generate/{pid}/content/{cid_b}")).json()["chapter"]
        self.assertEqual(d_a_after["title"], "第二章 运维服务方案")
        self.assertEqual(d_a_after["content"], "历史正文A：总体技术方案核心内容")
        self.assertEqual(d_a_after["versions"][0]["content"], "历史版本A-v1")
        self.assertEqual(d_a_after["supplement"], "历史补充A")
        self.assertEqual(_decode_data_url_bytes(d_a_after["illustration_data_url"]), png_a)

        self.assertEqual(d_b_after["title"], "第一章 总体技术方案")
        self.assertEqual(d_b_after["content"], "历史正文B：运维服务与应急保障内容")
        self.assertEqual(d_b_after["versions"][0]["content"], "历史版本B-v1")
        self.assertEqual(d_b_after["supplement"], "历史补充B")
        self.assertEqual(_decode_data_url_bytes(d_b_after["illustration_data_url"]), png_b)

    # ──────────────────────────────────────────────────────────────────────────
    # 场景 5：直接调用 sync_chapters_from_outline（不显式传 prev_chapter_node_ids）
    #         自动提取旧映射、稳定 ID 优先匹配、且自动修复重复/缺失 ID（保护顶层 ID 不被子级抢占）
    # ──────────────────────────────────────────────────────────────────────────
    async def test_direct_sync_chapters_from_outline_auto_extracts_prev_map_and_dedups_ids(self) -> None:
        pid = await self._create_project("场景5-直调sync_chapters_from_outline")

        async with async_session()() as db:
            outline = Outline(
                project_id=pid,
                mode="aligned",
                tree={
                    "chapters": [
                        {"id": "top_1", "title": "甲章", "level": 1},
                        {"id": "top_2", "title": "乙章", "level": 1},
                    ]
                },
                score_mapping={},
            )
            db.add(outline)
            await db.flush()
            chs = await sync_chapters_from_outline(db, pid, outline, outline.tree)
            chs[0].content = "甲章专属正文"
            chs[0].status = "generated"
            chs[0].word_count = len(chs[0].content)
            chs[1].content = "乙章专属正文"
            chs[1].status = "generated"
            chs[1].word_count = len(chs[1].content)
            cid_1, cid_2 = str(chs[0].id), str(chs[1].id)
            await db.commit()

        # 不传 prev_chapter_node_ids，直接传互换标题的新树，且刻意在子级制造与 top_2 冲突的 ID 以及缺失 ID
        async with async_session()() as db:
            outline = (await db.execute(select(Outline).where(Outline.project_id == pid))).scalar_one()
            new_tree = {
                "chapters": [
                    {
                        "id": "top_1",
                        "title": "乙章",
                        "level": 1,
                        "children": [
                            {"id": "top_2", "title": "故意撞顶层ID的子节", "level": 2},
                            {"title": "缺失ID的子节", "level": 2},
                        ],
                    },
                    {
                        "id": "top_2",
                        "title": "甲章",
                        "level": 1,
                        "children": [],
                    },
                ]
            }
            synced = await sync_chapters_from_outline(db, pid, outline, new_tree)
            await db.commit()

            self.assertEqual([str(c.id) for c in synced], [cid_1, cid_2])
            self.assertEqual(synced[0].title, "乙章")
            self.assertEqual(synced[0].content, "甲章专属正文")
            self.assertEqual(synced[1].title, "甲章")
            self.assertEqual(synced[1].content, "乙章专属正文")

            # 顶层 top_2 必须被保护不被子节抢占，子节冲突 ID 和缺失 ID 均已重新补齐唯一 ID
            persisted_outline = (await db.execute(select(Outline).where(Outline.project_id == pid))).scalar_one()
            p_chapters = persisted_outline.tree["chapters"]
            self.assertEqual(p_chapters[0]["id"], "top_1")
            self.assertEqual(p_chapters[1]["id"], "top_2")
            child_ids = [c["id"] for c in p_chapters[0]["children"]]
            self.assertTrue(all(isinstance(x, str) and x.strip() for x in child_ids))
            self.assertNotIn("top_1", child_ids)
            self.assertNotIn("top_2", child_ids)
            self.assertEqual(len(set(["top_1", "top_2", *child_ids])), 4)
            self.assertEqual(persisted_outline.score_mapping["chapters"][cid_1]["node_id"], "top_1")
            self.assertEqual(persisted_outline.score_mapping["chapters"][cid_2]["node_id"], "top_2")

    # ──────────────────────────────────────────────────────────────────────────
    # 场景 6：AI 生成/重写大纲（upsert_outline 默认 match_by_node_id=False）
    #         位置序号 "1"/"2" 不当作稳定 node_id 串绑，落库替换为稳定 node_<hex>，
    #         后续手动互换标题依然按稳定 node_id 精确跟随
    # ──────────────────────────────────────────────────────────────────────────
    async def test_scenario6_ai_rewrite_positional_ids_never_misbind_and_upgrade_to_stable_ids(self) -> None:
        pid = await self._create_project("场景6-AI重写位置序号隔离与稳定ID化")

        # 1) 模拟 AI 初次生成大纲（带纯位置序号 "1"/"2" 和 "1.1"/"2.1"，不传 match_by_node_id 走默认 False）
        ai_initial_tree = {
            "chapters": [
                {
                    "id": "1",
                    "title": "第一章 技术方案",
                    "level": 1,
                    "children": [{"id": "1.1", "title": "系统架构设计", "level": 2}],
                },
                {
                    "id": "2",
                    "title": "第二章 售后服务",
                    "level": 1,
                    "children": [{"id": "2.1", "title": "质保与响应", "level": 2}],
                },
            ],
            "score_mapping": {"技术评分项": "1", "售后评分项": "2"},
        }
        async with async_session()() as db:
            outline = await upsert_outline(db, pid, ai_initial_tree, mode="aligned")
            await db.commit()
            initial_chapters = outline.tree["chapters"]
            initial_nids = [ch["id"] for ch in initial_chapters]
            child_nids = [ch["children"][0]["id"] for ch in initial_chapters]
            # 落库后顶层与子级均已替换为 node_<hex>，绝不残留裸数字位置序号
            for nid in (*initial_nids, *child_nids):
                self.assertTrue(nid.startswith("node_"), f"AI 生成大纲未替换为稳定 UUID: {nid}")
            self.assertEqual(outline.score_mapping["技术评分项"], initial_nids[0])
            self.assertEqual(outline.score_mapping["售后评分项"], initial_nids[1])

        node_to_cid = await self._get_node_to_chapter_map(pid)
        cid_tech = node_to_cid[initial_nids[0]]
        cid_service = node_to_cid[initial_nids[1]]
        png_tech = _make_png_bytes((210, 60, 60))
        png_service = _make_png_bytes((60, 120, 210))

        await self._populate_chapter_assets(
            pid,
            cid_tech,
            v1_content="技术方案v1初稿",
            v2_content="技术方案v2定稿（不应串绑到新插入第一章）",
            supplement="技术方案补充说明",
            revision_note="技术方案修改建议",
            png_bytes=png_tech,
        )
        await self._populate_chapter_assets(
            pid,
            cid_service,
            v1_content="售后服务v1初稿",
            v2_content="售后服务v2定稿",
            supplement="售后服务补充说明",
            revision_note="售后服务修改建议",
            png_bytes=png_service,
        )

        # 刻意也将旧 score_mapping 中模拟成历史上曾经存过位置序号 "1"/"2" 的最坏场景，
        # 再执行 AI 重写，双重证明 match_by_node_id=False 绝不把位置序号 "1" 当作稳定 ID 误匹配！
        async with async_session()() as db:
            old_ol = (await db.execute(select(Outline).where(Outline.project_id == pid))).scalar_one()
            sm = dict(old_ol.score_mapping or {})
            ch_map = {k: dict(v) for k, v in (sm.get("chapters") or {}).items()}
            ch_map[cid_tech]["node_id"] = "1"
            ch_map[cid_service]["node_id"] = "2"
            sm["chapters"] = ch_map
            old_ol.score_mapping = sm
            await db.commit()

        # 2) 模拟 AI 按意见重写：在最前面插入新章，新树仍使用位置序号 "1", "2", "3"
        ai_rewritten_tree = {
            "chapters": [
                {"id": "1", "title": "前言 投标函与承诺", "level": 1, "children": []},
                {
                    "id": "2",
                    "title": "第一章 技术方案",
                    "level": 1,
                    "children": [{"id": "2.1", "title": "系统架构设计", "level": 2}],
                },
                {
                    "id": "3",
                    "title": "第二章 售后服务",
                    "level": 1,
                    "children": [{"id": "3.1", "title": "质保与响应", "level": 2}],
                },
            ],
            "score_mapping": {"合规函件": "1", "技术评分项": "2", "售后评分项": "3"},
        }
        async with async_session()() as db:
            rewritten_ol = await upsert_outline(db, pid, ai_rewritten_tree, mode="aligned")
            await db.commit()
            rewritten_chapters = rewritten_ol.tree["chapters"]
            rewritten_nids = [ch["id"] for ch in rewritten_chapters]
            for nid in rewritten_nids:
                self.assertTrue(nid.startswith("node_"), f"AI 重写大纲未替换为稳定 UUID: {nid}")
            self.assertEqual(len(set(rewritten_nids)), 3)
            self.assertEqual(rewritten_ol.score_mapping["合规函件"], rewritten_nids[0])
            self.assertEqual(rewritten_ol.score_mapping["技术评分项"], rewritten_nids[1])
            self.assertEqual(rewritten_ol.score_mapping["售后评分项"], rewritten_nids[2])

        # 验证：新插的第一章「前言 投标函与承诺」为空白 pending，绝未串绑旧第一章正文/版本/配图；
        # 原两章按唯一标题保守保留了各自正文/版本/补充/配图且顺移到 sort_order=1, 2
        ch_list = (await self.client.get(f"/api/generate/{pid}/chapters")).json()["chapters"]
        self.assertEqual(len(ch_list), 3)
        new_first_cid = ch_list[0]["id"]
        self.assertNotIn(new_first_cid, (cid_tech, cid_service))
        self.assertEqual(ch_list[0]["title"], "前言 投标函与承诺")
        self.assertEqual(ch_list[0]["status"], "pending")
        self.assertEqual(ch_list[0]["word_count"], 0)
        self.assertFalse(ch_list[0]["has_illustration"])
        self.assertEqual(ch_list[1]["id"], cid_tech)
        self.assertEqual(ch_list[2]["id"], cid_service)

        d_new_first = (await self.client.get(f"/api/generate/{pid}/content/{new_first_cid}")).json()["chapter"]
        self.assertEqual(d_new_first["content"], "")
        self.assertEqual(d_new_first["versions"], [])
        self.assertEqual(d_new_first["supplement"], "")
        self.assertFalse(d_new_first["has_illustration"])

        d_tech = (await self.client.get(f"/api/generate/{pid}/content/{cid_tech}")).json()["chapter"]
        d_service = (await self.client.get(f"/api/generate/{pid}/content/{cid_service}")).json()["chapter"]
        self.assertEqual(d_tech["content"], "技术方案v2定稿（不应串绑到新插入第一章）")
        self.assertEqual(d_tech["versions"][0]["content"], "技术方案v1初稿")
        self.assertEqual(d_tech["supplement"], "技术方案补充说明")
        self.assertEqual(_decode_data_url_bytes(d_tech["illustration_data_url"]), png_tech)
        self.assertEqual(d_service["content"], "售后服务v2定稿")
        self.assertEqual(d_service["versions"][0]["content"], "售后服务v1初稿")
        self.assertEqual(_decode_data_url_bytes(d_service["illustration_data_url"]), png_service)

        # 3) 此后通过真实 PUT /outline 手动互换后两章标题 -> 按新赋稳定 node_<hex> 精确跟随
        ol_resp = (await self.client.get(f"/api/generate/{pid}/outline")).json()["outline"]["chapters"]
        swapped_manual = [
            ol_resp[0],
            {**ol_resp[1], "title": "第二章 售后服务"},
            {**ol_resp[2], "title": "第一章 技术方案"},
        ]
        put_swap = await self.client.put(f"/api/generate/{pid}/outline", json={"nodes": swapped_manual})
        self.assertEqual(put_swap.status_code, 200, put_swap.text)

        d_tech_swapped = (await self.client.get(f"/api/generate/{pid}/content/{cid_tech}")).json()["chapter"]
        d_service_swapped = (await self.client.get(f"/api/generate/{pid}/content/{cid_service}")).json()["chapter"]
        self.assertEqual(d_tech_swapped["title"], "第二章 售后服务")
        self.assertEqual(d_tech_swapped["content"], "技术方案v2定稿（不应串绑到新插入第一章）")
        self.assertEqual(_decode_data_url_bytes(d_tech_swapped["illustration_data_url"]), png_tech)
        self.assertEqual(d_service_swapped["title"], "第一章 技术方案")
        self.assertEqual(d_service_swapped["content"], "售后服务v2定稿")
        self.assertEqual(_decode_data_url_bytes(d_service_swapped["illustration_data_url"]), png_service)


if __name__ == "__main__":
    unittest.main()
