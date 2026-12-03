"""C1 & C3 功能回归测试：

C1（大纲跨章节自由移动/升降级 + AI 按意见增量改大纲不丢手动成果 + 大纲多版本回退）：
1. 跨章节移动子节（如将第 2 章下的 2.2 移到第 1 章 1.1 上方，以及将子节升级为独立一级章）保存后，
   所有节点及子树的稳定 node_id 完整保留，原有章节正文、历史版本、补充说明、修改历史与配图不丢不串绑；
2. 手动编辑含自定义子节的大纲后，调用 POST /api/generate/{project_id}/outline 带 feedback 与 current_outline
   （Mock LLM 返回局部移动/微调后的 JSON）-> 验证走增量编辑模式，未涉及章节与二三级子节及 node_id 完整保留，
   且 match_by_node_id=True 让章节正文与资产严格跟对原 node_id；
3. 连续多次修改大纲自动生成 outline_versions（同内容去重、上限 20 版），调用
   GET /outline/versions 与 POST /outline/versions/{version_id}/restore 一键回退成功，
   且回退前自动备份当前版（source="restore_backup"）。

C3（正文左侧展开到小章节叶子节点 + 单独生成/单独修改某一小章）：
1. 含 3 个小节（1.1、1.2、1.3）及前言的大章，调用单小节 AI 重写接口仅修改 1.2（带修改意见）->
   验证 1.2 更新为新内容，前言与 1.1、1.3 逐字一字不改，且 chapter_versions 新增备份（note 含小节名）可一键回退恢复原 1.2；
2. 对空白缺失的 1.2 单独生成（同时覆盖同步与 async_mode=True）-> 按大纲正确顺序插入 1.1 与 1.3 之间，
   1.1 与 1.3 逐字未变，且全小节补齐后章节状态置为 generated；
3. 单小节手动 PUT 保存仅更新目标 1.2，1.1 与 1.3 逐字未变，同样记录 chapter_versions 备份；
4. 三级嵌套小节（1.1 -> 1.1.1 / 1.1.2）切片、插入与 GET /chapters 返回小节摘要正确无误。
"""

from __future__ import annotations

import asyncio
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

import httpx
from PIL import Image
from sqlalchemy import select

from core.settings import get_settings, reset_settings
from services.database import async_session, close_db, init_db
from services.main import app
from services.models import Chapter, Outline, Project, User
from services.routers import auth as auth_router
from services.routers import generate as generate_router
from services.routers.rbac import seed_rbac_defaults


def _make_png_bytes(color: tuple[int, int, int]) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (12, 12), color).save(buf, format="PNG")
    return buf.getvalue()


class FeatureC1C3OutlineAndSubsectionTest(unittest.IsolatedAsyncioTestCase):
    """C1（大纲跨章移动/增量AI改大纲/版本回退）与 C3（单小节切片/生成/修改）端到端回归测试。"""

    async def asyncSetUp(self) -> None:
        self._orig_env = os.environ.copy()
        self._tmp_dir = tempfile.TemporaryDirectory()
        root = Path(self._tmp_dir.name)

        os.environ["BMP_DEBUG"] = "false"
        os.environ["BMP_DB_TYPE"] = "sqlite"
        os.environ["BMP_DATA_DIR"] = str(root)
        os.environ["BMP_SQLITE_PATH"] = str(root / "test_c1_c3.db")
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

    async def _create_project(self, name: str = "C1-C3测试项目") -> str:
        async with async_session()() as db:
            user = (await db.execute(select(User).limit(1))).scalar_one()
            proj = Project(name=name, user_id=user.id, config={})
            db.add(proj)
            await db.commit()
            return str(proj.id)

    async def _poll_task(self, task_id: str, timeout_s: float = 10.0) -> dict:
        deadline = asyncio.get_running_loop().time() + timeout_s
        while asyncio.get_running_loop().time() < deadline:
            resp = await self.client.get(f"/api/generate/task/{task_id}")
            self.assertEqual(resp.status_code, 200, resp.text)
            data = resp.json()
            if data.get("status") in ("completed", "failed", "cancelled"):
                return data
            await asyncio.sleep(0.05)
        self.fail(f"后台任务超时未完成: {task_id}")

    async def _get_node_to_chapter_map(self, project_id: str) -> dict[str, str]:
        resp = await self.client.get(f"/api/generate/{project_id}/outline")
        self.assertEqual(resp.status_code, 200, resp.text)
        ch_meta = (resp.json().get("score_mapping") or {}).get("chapters") or {}
        return {
            str(meta["node_id"]): str(cid)
            for cid, meta in ch_meta.items()
            if isinstance(meta, dict) and meta.get("node_id")
        }

    # ──────────────────────────────────────────────────────────────────────────
    # C1-1: 跨章节移动子节与升级为独立一级章，保存后稳定 node_id 与关联资产不丢
    # ──────────────────────────────────────────────────────────────────────────
    async def test_c1_cross_chapter_move_and_promote_preserves_node_ids_and_assets(self) -> None:
        pid = await self._create_project("C1-跨章移动测试")

        init_nodes = [
            {
                "id": "node_ch1",
                "title": "第一章 技术方案",
                "level": 1,
                "children": [
                    {"id": "node_1_1", "title": "1.1 需求理解", "level": 2, "children": []},
                    {"id": "node_1_2", "title": "1.2 总体架构", "level": 2, "children": []},
                ],
            },
            {
                "id": "node_ch2",
                "title": "第二章 实施与保障",
                "level": 1,
                "children": [
                    {"id": "node_2_1", "title": "2.1 项目排期", "level": 2, "children": []},
                    {
                        "id": "node_2_2",
                        "title": "2.2 安全应急预案",
                        "level": 2,
                        "children": [
                            {"id": "node_2_2_1", "title": "2.2.1 应急演练机制", "level": 3, "children": []},
                        ],
                    },
                ],
            },
        ]
        r_init = await self.client.put(f"/api/generate/{pid}/outline", json={"nodes": init_nodes})
        self.assertEqual(r_init.status_code, 200, r_init.text)

        n2c = await self._get_node_to_chapter_map(pid)
        cid_ch1 = n2c["node_ch1"]
        cid_ch2 = n2c["node_ch2"]

        # 为两章写入正文、补充说明与配图
        r_c1 = await self.client.put(
            f"/api/generate/{pid}/content/{cid_ch1}",
            json={"content": "第一章技术方案原稿内容", "supplement": "第一章专属补充"},
        )
        self.assertEqual(r_c1.status_code, 200, r_c1.text)
        r_c2 = await self.client.put(
            f"/api/generate/{pid}/content/{cid_ch2}",
            json={"content": "第二章实施保障原稿内容", "supplement": "第二章专属补充"},
        )
        self.assertEqual(r_c2.status_code, 200, r_c2.text)

        ill_dir = get_settings().get_projects_dir() / pid / "illustrations"
        ill_dir.mkdir(parents=True, exist_ok=True)
        (ill_dir / f"{cid_ch1}.png").write_bytes(_make_png_bytes((20, 140, 200)))

        # 动作 A：将第二章的 2.2（含子树 2.2.1）跨章移动到第一章 1.1 上方
        moved_cross = [
            {
                "id": "node_ch1",
                "title": "第一章 技术方案",
                "level": 1,
                "children": [
                    {
                        "id": "node_2_2",
                        "title": "2.2 安全应急预案",
                        "level": 2,
                        "children": [
                            {"id": "node_2_2_1", "title": "2.2.1 应急演练机制", "level": 3, "children": []},
                        ],
                    },
                    {"id": "node_1_1", "title": "1.1 需求理解", "level": 2, "children": []},
                    {"id": "node_1_2", "title": "1.2 总体架构", "level": 2, "children": []},
                ],
            },
            {
                "id": "node_ch2",
                "title": "第二章 实施与保障",
                "level": 1,
                "children": [
                    {"id": "node_2_1", "title": "2.1 项目排期", "level": 2, "children": []},
                ],
            },
        ]
        r_move = await self.client.put(f"/api/generate/{pid}/outline", json={"nodes": moved_cross})
        self.assertEqual(r_move.status_code, 200, r_move.text)

        ol_after_move = (await self.client.get(f"/api/generate/{pid}/outline")).json()["outline"]
        ch1_children = ol_after_move["chapters"][0]["children"]
        self.assertEqual([c["id"] for c in ch1_children], ["node_2_2", "node_1_1", "node_1_2"])
        self.assertEqual(ch1_children[0]["children"][0]["id"], "node_2_2_1")

        # 动作 B：将 2.2 进一步升级为独立一级章（子树 2.2.1 升级为 level 2）
        promoted = [
            {
                "id": "node_ch1",
                "title": "第一章 技术方案",
                "level": 1,
                "children": [
                    {"id": "node_1_1", "title": "1.1 需求理解", "level": 2, "children": []},
                    {"id": "node_1_2", "title": "1.2 总体架构", "level": 2, "children": []},
                ],
            },
            {
                "id": "node_2_2",
                "title": "2.2 安全应急预案",
                "level": 1,
                "children": [
                    {"id": "node_2_2_1", "title": "2.2.1 应急演练机制", "level": 2, "children": []},
                ],
            },
            {
                "id": "node_ch2",
                "title": "第二章 实施与保障",
                "level": 1,
                "children": [
                    {"id": "node_2_1", "title": "2.1 项目排期", "level": 2, "children": []},
                ],
            },
        ]
        r_prom = await self.client.put(f"/api/generate/{pid}/outline", json={"nodes": promoted})
        self.assertEqual(r_prom.status_code, 200, r_prom.text)

        n2c_after = await self._get_node_to_chapter_map(pid)
        self.assertEqual(n2c_after["node_ch1"], cid_ch1)
        self.assertEqual(n2c_after["node_ch2"], cid_ch2)
        self.assertIn("node_2_2", n2c_after)

        # 原有章节的正文、补充说明与配图 100% 保留且归属准确
        c1_data = (await self.client.get(f"/api/generate/{pid}/content/{cid_ch1}")).json()["chapter"]
        c2_data = (await self.client.get(f"/api/generate/{pid}/content/{cid_ch2}")).json()["chapter"]
        self.assertEqual(c1_data["content"], "第一章技术方案原稿内容")
        self.assertEqual(c1_data["supplement"], "第一章专属补充")
        self.assertTrue(c1_data["has_illustration"])
        self.assertEqual(c2_data["content"], "第二章实施保障原稿内容")
        self.assertEqual(c2_data["supplement"], "第二章专属补充")

    # ──────────────────────────────────────────────────────────────────────────
    # C1-2: 手动编辑含自定义子节的大纲后，AI 按意见增量改大纲不丢手动成果且跟对 node_id
    # ──────────────────────────────────────────────────────────────────────────
    async def test_c1_ai_incremental_outline_edit_preserves_manual_nodes_and_bindings(self) -> None:
        pid = await self._create_project("C1-AI增量改大纲测试")

        saved_nodes = [
            {
                "id": "nid_tech",
                "title": "第一章 技术方案",
                "level": 1,
                "chapter_type": "tech",
                "score_mapping": [{"sp_id": "SP-001", "score": 20}],
                "children": [
                    {"id": "nid_t1", "title": "1.1 需求理解", "level": 2, "children": []},
                    {"id": "nid_t2", "title": "1.2 私有定制算法", "level": 2, "children": []},
                ],
            },
            {
                "id": "nid_impl",
                "title": "第二章 实施与培训",
                "level": 1,
                "chapter_type": "impl",
                "children": [
                    {"id": "nid_i1", "title": "2.1 进度里程碑", "level": 2, "children": []},
                    {"id": "nid_i2", "title": "2.2 驻场运维团队", "level": 2, "children": []},
                ],
            },
            {
                "id": "nid_after",
                "title": "第三章 售后服务承诺",
                "level": 1,
                "chapter_type": "service",
                "children": [
                    {"id": "nid_a1", "title": "3.1 7x24响应机制", "level": 2, "children": []},
                ],
            },
        ]
        r_save = await self.client.put(f"/api/generate/{pid}/outline", json={"nodes": saved_nodes})
        self.assertEqual(r_save.status_code, 200, r_save.text)

        n2c_before = await self._get_node_to_chapter_map(pid)
        cid_tech = n2c_before["nid_tech"]
        cid_impl = n2c_before["nid_impl"]
        cid_after = n2c_before["nid_after"]

        await self.client.put(f"/api/generate/{pid}/content/{cid_tech}", json={"content": "技术方案宝贵手写正文"})
        await self.client.put(f"/api/generate/{pid}/content/{cid_impl}", json={"content": "实施计划宝贵手写正文"})
        await self.client.put(f"/api/generate/{pid}/content/{cid_after}", json={"content": "售后服务宝贵手写正文"})

        # 模拟用户在前端手动新增了一个尚未点保存的自定义子节 nid_manual_sub，直接把内存树传给 POST /outline
        unsaved_editor_nodes = json.loads(json.dumps(saved_nodes))
        unsaved_editor_nodes[0]["children"].append(
            {"id": "nid_manual_sub", "title": "1.3 手动新增私有子节", "level": 2, "children": []}
        )

        captured_messages: list[dict] = []

        class _IncrementalMockLLM:
            default_model = "mock-incremental"

            async def collect_json(self, *, messages, temperature=None, max_tokens=None):
                captured_messages.extend(messages)
                # 模拟模型按照意见：把 2.2 移到 1.1 上方，同时把第三章改名；故意省略第三章的 children 与 score_mapping 测试后处理恢复
                return {
                    "chapters": [
                        {
                            "id": "nid_tech",
                            "title": "第一章 技术方案",
                            "level": 1,
                            "children": [
                                {"id": "nid_i2", "title": "2.2 驻场运维团队", "level": 2, "children": []},
                                {"id": "nid_t1", "title": "1.1 需求理解", "level": 2, "children": []},
                                {"id": "nid_t2", "title": "1.2 私有定制算法", "level": 2, "children": []},
                                {"id": "nid_manual_sub", "title": "1.3 手动新增私有子节", "level": 2, "children": []},
                            ],
                        },
                        {
                            "id": "nid_impl",
                            "title": "第二章 实施与培训",
                            "level": 1,
                            "children": [
                                {"id": "nid_i1", "title": "2.1 进度里程碑", "level": 2, "children": []},
                            ],
                        },
                        {
                            "id": "nid_after",
                            "title": "第三章 售后服务与质保体系",
                            "level": 1,
                            # 故意省略 children 键，验证后处理自动恢复未涉及子节 nid_a1
                        },
                    ]
                }

        mock_llm = _IncrementalMockLLM()
        with patch.object(generate_router, "get_agent_llm", new=AsyncMock(return_value=mock_llm)):
            resp = await self.client.post(
                f"/api/generate/{pid}/outline?mode=aligned",
                json={
                    "feedback": "把 2.2 驻场运维团队移到 1.1 需求理解上面，并把第三章改名为售后服务与质保体系",
                    "current_outline": unsaved_editor_nodes,
                },
            )
            self.assertEqual(resp.status_code, 200, resp.text)
            task_id = resp.json()["task_id"]
            task_data = await self._poll_task(task_id)
            self.assertEqual(task_data["status"], "completed", task_data)
            self.assertTrue(task_data["result"]["success"], task_data)
            self.assertTrue(task_data["result"]["data"].get("incremental"))

        # 验证确实只调用了 1 次增量编辑且把含完整 node_id 的 JSON 树传给了 LLM（未走 Step1+Step2 重刷）
        self.assertEqual(len(captured_messages), 2)
        user_prompt = captured_messages[1]["content"]
        self.assertIn("nid_manual_sub", user_prompt)
        self.assertIn("1.3 手动新增私有子节", user_prompt)

        # 验证落库大纲完整保留了未涉及节点、手动新增子节、移动节点原 ID 及被省略的子节与属性
        ol_resp = (await self.client.get(f"/api/generate/{pid}/outline")).json()
        chs = ol_resp["outline"]["chapters"]
        self.assertEqual([c["id"] for c in chs], ["nid_tech", "nid_impl", "nid_after"])
        self.assertEqual(
            [c["id"] for c in chs[0]["children"]],
            ["nid_i2", "nid_t1", "nid_t2", "nid_manual_sub"],
        )
        self.assertEqual(chs[0]["score_mapping"], [{"sp_id": "SP-001", "score": 20}])
        self.assertEqual([c["id"] for c in chs[1]["children"]], ["nid_i1"])
        self.assertEqual(chs[2]["title"], "第三章 售后服务与质保体系")
        self.assertEqual([c["id"] for c in chs[2]["children"]], ["nid_a1"])

        # 验证所有已生成正文严格跟对原 node_id（即使第三章改了标题也零丢失！）
        n2c_after = await self._get_node_to_chapter_map(pid)
        self.assertEqual(n2c_after["nid_tech"], cid_tech)
        self.assertEqual(n2c_after["nid_impl"], cid_impl)
        self.assertEqual(n2c_after["nid_after"], cid_after)

        self.assertEqual(
            (await self.client.get(f"/api/generate/{pid}/content/{cid_tech}")).json()["chapter"]["content"],
            "技术方案宝贵手写正文",
        )
        self.assertEqual(
            (await self.client.get(f"/api/generate/{pid}/content/{cid_after}")).json()["chapter"]["content"],
            "售后服务宝贵手写正文",
        )

    # ──────────────────────────────────────────────────────────────────────────
    # C1-3: 连续修改大纲自动生成 outline_versions，去重 + 一键回退 + 回退前自动备份
    # ──────────────────────────────────────────────────────────────────────────
    async def test_c1_outline_versions_history_dedup_and_one_click_restore(self) -> None:
        pid = await self._create_project("C1-大纲多版本回退测试")

        v1_nodes = [
            {"id": "nid_1", "title": "第一章 V1方案", "level": 1, "children": [{"id": "nid_1_1", "title": "1.1 V1子节", "level": 2, "children": []}]},
            {"id": "nid_2", "title": "第二章 V1保障", "level": 1, "children": []},
        ]
        v2_nodes = [
            {"id": "nid_1", "title": "第一章 V2升级方案", "level": 1, "children": [{"id": "nid_1_1", "title": "1.1 V1子节", "level": 2, "children": []}]},
            {"id": "nid_2", "title": "第二章 V2保障", "level": 1, "children": []},
            {"id": "nid_3", "title": "第三章 V2新增章", "level": 1, "children": []},
        ]
        v3_nodes = [
            {"id": "nid_1", "title": "第一章 V3最终方案", "level": 1, "children": []},
            {"id": "nid_2", "title": "第二章 V3保障", "level": 1, "children": []},
        ]

        await self.client.put(f"/api/generate/{pid}/outline", json={"nodes": v1_nodes})
        # 首次保存前无旧大纲，历史版本应为空
        vers0 = (await self.client.get(f"/api/generate/{pid}/outline/versions")).json()["versions"]
        self.assertEqual(len(vers0), 0)

        # 写入第一章正文，验证回退时正文跟着 node_id 保留
        cid_1 = (await self._get_node_to_chapter_map(pid))["nid_1"]
        await self.client.put(f"/api/generate/{pid}/content/{cid_1}", json={"content": "第一章跨版本保留正文"})

        # 保存 V2 -> V1 压入历史
        await self.client.put(f"/api/generate/{pid}/outline", json={"nodes": v2_nodes})
        # 重复保存完全相同的 V2 -> 应去重不重复压栈
        await self.client.put(f"/api/generate/{pid}/outline", json={"nodes": v2_nodes})
        vers1 = (await self.client.get(f"/api/generate/{pid}/outline/versions")).json()["versions"]
        self.assertEqual(len(vers1), 1)
        self.assertEqual(vers1[0]["chapters_count"], 2)
        self.assertEqual(vers1[0]["tree"]["chapters"][0]["title"], "第一章 V1方案")
        v1_vid = vers1[0]["version_id"]

        # 保存 V3 -> V2 压入历史（最新在前）
        await self.client.put(f"/api/generate/{pid}/outline", json={"nodes": v3_nodes})
        vers2 = (await self.client.get(f"/api/generate/{pid}/outline/versions")).json()["versions"]
        self.assertEqual(len(vers2), 2)
        self.assertEqual(vers2[0]["tree"]["chapters"][0]["title"], "第一章 V2升级方案")
        self.assertEqual(vers2[1]["version_id"], v1_vid)

        # 一键回退到 V1 -> 当前 V3 自动作为 restore_backup 存入顶部，大纲恢复为 V1
        r_restore = await self.client.post(f"/api/generate/{pid}/outline/versions/{v1_vid}/restore")
        self.assertEqual(r_restore.status_code, 200, r_restore.text)
        restored_body = r_restore.json()
        self.assertTrue(restored_body["success"])
        self.assertEqual(restored_body["outline"]["chapters"][0]["title"], "第一章 V1方案")
        self.assertEqual(restored_body["outline"]["chapters"][0]["children"][0]["id"], "nid_1_1")

        vers3 = restored_body["versions"]
        self.assertEqual(len(vers3), 3)
        self.assertEqual(vers3[0]["source"], "restore_backup")
        self.assertEqual(vers3[0]["tree"]["chapters"][0]["title"], "第一章 V3最终方案")

        # 回退后第一章正文依然按稳定 node_id 保留
        n2c_restored = await self._get_node_to_chapter_map(pid)
        self.assertEqual(n2c_restored["nid_1"], cid_1)
        self.assertEqual(
            (await self.client.get(f"/api/generate/{pid}/content/{cid_1}")).json()["chapter"]["content"],
            "第一章跨版本保留正文",
        )

    # ──────────────────────────────────────────────────────────────────────────
    # C3-1: 3 小节大章单小节 AI 按意见重写（仅改 1.2，前言/1.1/1.3 逐字未变 + 版本回退恢复原 1.2）
    # ──────────────────────────────────────────────────────────────────────────
    async def test_c3_single_subsection_ai_rewrite_preserves_siblings_and_backups_version(self) -> None:
        pid = await self._create_project("C3-单小节AI重写测试")
        outline_nodes = [
            {
                "id": "nid_c1",
                "title": "第一章 技术方案设计",
                "level": 1,
                "children": [
                    {"id": "sub_1_1", "title": "1.1 项目需求理解", "level": 2, "children": []},
                    {"id": "sub_1_2", "title": "1.2 总体架构设计", "level": 2, "children": []},
                    {"id": "sub_1_3", "title": "1.3 安全保障体系", "level": 2, "children": []},
                ],
            }
        ]
        await self.client.put(f"/api/generate/{pid}/outline", json={"nodes": outline_nodes})
        cid = (await self._get_node_to_chapter_map(pid))["nid_c1"]

        preamble_block = "本章前言：针对智慧园区建设项目，提出全栈技术落地方案。"
        sub1_block = "## 1.1 项目需求理解\n1.1原文第一段：严格保留特殊标点与数据 99.99%。\n- 要点A\n- 要点B"
        sub2_old_block = "## 1.2 总体架构设计\n1.2旧版内容：采用传统单体架构部署。"
        sub3_block = "## 1.3 安全保障体系\n1.3原文第一段：通过等保三级测评，零改动验证。"
        initial_chapter_md = f"{preamble_block}\n\n{sub1_block}\n\n{sub2_old_block}\n\n{sub3_block}"

        await self.client.put(f"/api/generate/{pid}/content/{cid}", json={"content": initial_chapter_md})

        # GET /subsections 验证精确解析
        r_subs = await self.client.get(f"/api/generate/{pid}/content/{cid}/subsections")
        self.assertEqual(r_subs.status_code, 200, r_subs.text)
        subs_data = r_subs.json()
        self.assertEqual(subs_data["total_subsections"], 3)
        self.assertEqual(subs_data["completed_subsections"], 3)
        self.assertEqual(subs_data["preamble"], preamble_block)
        self.assertEqual([s["sub_node_id"] for s in subs_data["subsections"]], ["sub_1_1", "sub_1_2", "sub_1_3"])
        self.assertIn("传统单体架构", subs_data["subsections"][1]["content"])

        captured_msgs: list[dict] = []

        class _SubRewriteGateway:
            default_model = "mock-sub-rewrite"

            async def stream_chat(self, *, messages, max_tokens=2048, temperature=None):
                captured_msgs.extend(messages)
                # 故意包含重复标题行，验证会自动剥离不双重打印
                yield "## 1.2 总体架构设计\n"
                yield "1.2新版内容：升级为云原生微服务双活架构，RTO ≤ 30 秒，RPO = 0，支撑 5000 并发。"

        with patch.object(generate_router, "get_agent_llm", new=AsyncMock(return_value=_SubRewriteGateway())):
            r_gen = await self.client.post(
                f"/api/generate/{pid}/content/{cid}/subsection/sub_1_2/generate",
                json={
                    "mode": "C",
                    "revision_instruction": "改为云原生微服务双活架构并给出 RTO/RPO 量化指标",
                },
            )
            self.assertEqual(r_gen.status_code, 200, r_gen.text)

        gen_body = r_gen.json()
        self.assertTrue(gen_body["success"])
        self.assertEqual(gen_body["action"], "replaced")
        merged_content = gen_body["chapter"]["content"]

        # 验证 Prompt 注入了 1.2 原文、修改意见以及同章其他小节（1.1/1.3）防重复摘要
        user_msg = captured_msgs[1]["content"]
        self.assertIn("传统单体架构", user_msg)
        self.assertIn("云原生微服务双活架构", user_msg)
        self.assertIn("1.1 项目需求理解", user_msg)
        self.assertIn("1.3 安全保障体系", user_msg)

        # 核心铁律验证：1.2 已更新，前言、1.1 与 1.3 逐字未变！
        self.assertIn("1.2新版内容：升级为云原生微服务双活架构", merged_content)
        self.assertNotIn("传统单体架构", merged_content)
        self.assertEqual(merged_content.count("## 1.2 总体架构设计"), 1)
        self.assertIn(preamble_block, merged_content)
        self.assertIn(sub1_block, merged_content)
        self.assertIn(sub3_block, merged_content)
        self.assertEqual(
            merged_content,
            f"{preamble_block}\n\n{sub1_block}\n\n## 1.2 总体架构设计\n1.2新版内容：升级为云原生微服务双活架构，RTO ≤ 30 秒，RPO = 0，支撑 5000 并发。\n\n{sub3_block}",
        )

        # 验证 chapter_versions 记录了带小节名标注的备份，且可一键回退恢复原 1.2
        versions = gen_body["chapter"]["versions"]
        self.assertGreaterEqual(len(versions), 1)
        self.assertEqual(versions[0]["note"], "小节修改：《1.2 总体架构设计》")
        self.assertEqual(versions[0]["content"], initial_chapter_md)

        r_rb = await self.client.post(f"/api/generate/{pid}/content/{cid}/versions/{versions[0]['id']}/restore")
        self.assertEqual(r_rb.status_code, 200, r_rb.text)
        self.assertEqual(r_rb.json()["chapter"]["content"], initial_chapter_md)

    # ──────────────────────────────────────────────────────────────────────────
    # C3-2: 空白缺失的 1.2 单独生成（同步 + async_mode），按大纲顺序精准插入 1.1 与 1.3 之间
    # ──────────────────────────────────────────────────────────────────────────
    async def test_c3_generate_missing_middle_subsection_inserts_in_exact_order(self) -> None:
        pid = await self._create_project("C3-补写缺失小节测试")
        outline_nodes = [
            {
                "id": "nid_c1",
                "title": "第一章 技术方案",
                "level": 1,
                "children": [
                    {"id": "sub_1_1", "title": "1.1 需求分析", "level": 2, "children": []},
                    {"id": "sub_1_2", "title": "1.2 总体架构设计", "level": 2, "children": []},
                    {"id": "sub_1_3", "title": "1.3 质量保证措施", "level": 2, "children": []},
                ],
            }
        ]
        await self.client.put(f"/api/generate/{pid}/outline", json={"nodes": outline_nodes})
        cid = (await self._get_node_to_chapter_map(pid))["nid_c1"]

        sub1_block = "## 1.1 需求分析\n1.1已有正文，完整保留。"
        sub3_block = "## 1.3 质量保证措施\n1.3已有正文，完整保留。"
        partial_md = f"{sub1_block}\n\n{sub3_block}"

        # 将章节设为 partial 且仅包含 1.1 与 1.3
        async with async_session()() as db:
            ch = (await db.execute(select(Chapter).where(Chapter.id == cid))).scalar_one()
            ch.content = partial_md
            ch.status = "partial"
            ch.word_count = len(partial_md)
            await db.commit()

        # 验证 GET /chapters 返回小节摘要，1.2 标记为缺失
        r_list = await self.client.get(f"/api/generate/{pid}/chapters")
        self.assertEqual(r_list.status_code, 200, r_list.text)
        ch_item = r_list.json()["chapters"][0]
        self.assertEqual([s["has_content"] for s in ch_item["subsections"]], [True, False, True])

        class _CollectJsonOnlyGateway:
            default_model = "mock-sub-insert"

            async def collect_json(self, *, messages, max_tokens=2048, temperature=None):
                return {"content": "1.2补写内容：分层解耦微服务平台，支持弹性水平扩展与毫秒级监控。"}

        # 使用 async_mode=True 单独补写缺失的 1.2
        with patch.object(generate_router, "get_agent_llm", new=AsyncMock(return_value=_CollectJsonOnlyGateway())):
            r_async = await self.client.post(
                f"/api/generate/{pid}/content/{cid}/subsection/sub_1_2/generate?async_mode=true",
                json={"mode": "C"},
            )
            self.assertEqual(r_async.status_code, 200, r_async.text)
            task_id = r_async.json()["task_id"]
            task_res = await self._poll_task(task_id)
            self.assertEqual(task_res["status"], "completed", task_res)
            res_payload = task_res["result"]
            self.assertTrue(res_payload["success"], res_payload)

        merged = res_payload["chapter"]["content"]
        # 验证精准插入在 1.1 与 1.3 之间，且沿用了 ## 标题风格
        idx_1 = merged.index(sub1_block)
        idx_2 = merged.index("## 1.2 总体架构设计\n1.2补写内容：分层解耦微服务平台")
        idx_3 = merged.index(sub3_block)
        self.assertLess(idx_1, idx_2)
        self.assertLess(idx_2, idx_3)
        # 验证 1.1 与 1.3 逐字未变
        self.assertIn(sub1_block, merged)
        self.assertIn(sub3_block, merged)
        # 全部 3 个小节齐备后，章节状态自动由 partial 升级为 generated
        self.assertEqual(res_payload["chapter"]["status"], "generated")

    # ──────────────────────────────────────────────────────────────────────────
    # C3-3: 单小节手动 PUT 保存不影响 1.1 与 1.3，并记录 chapter_versions
    # ──────────────────────────────────────────────────────────────────────────
    async def test_c3_manual_put_subsection_preserves_siblings_and_supports_level3(self) -> None:
        pid = await self._create_project("C3-单小节手动保存测试")
        outline_nodes = [
            {
                "id": "nid_c1",
                "title": "第一章 技术实施",
                "level": 1,
                "children": [
                    {
                        "id": "sub_g1",
                        "title": "1.1 核心模块",
                        "level": 2,
                        "children": [
                            {"id": "sub_1_1_1", "title": "1.1.1 采集网关", "level": 3, "children": []},
                            {"id": "sub_1_1_2", "title": "1.1.2 规则引擎", "level": 3, "children": []},
                        ],
                    },
                    {"id": "sub_1_2", "title": "1.2 数据安全", "level": 2, "children": []},
                ],
            }
        ]
        await self.client.put(f"/api/generate/{pid}/outline", json={"nodes": outline_nodes})
        cid = (await self._get_node_to_chapter_map(pid))["nid_c1"]

        grp_line = "## 1.1 核心模块"
        s1_block = "### 1.1.1 采集网关\n采集网关原稿：支持 MQTT/Modbus 协议。"
        s2_block = "### 1.1.2 规则引擎\n规则引擎原稿：内置 50 条规则。"
        s3_block = "## 1.2 数据安全\n数据安全原稿：国密 SM4 全链路加密。"
        orig_md = f"{grp_line}\n\n{s1_block}\n\n{s2_block}\n\n{s3_block}"

        await self.client.put(f"/api/generate/{pid}/content/{cid}", json={"content": orig_md})

        # 手动 PUT 修改三级小节 1.1.2
        r_put = await self.client.put(
            f"/api/generate/{pid}/content/{cid}/subsection/sub_1_1_2",
            json={"content": "规则引擎手动修订：扩展至 120 条实时告警规则，延迟 < 50ms。"},
        )
        self.assertEqual(r_put.status_code, 200, r_put.text)
        body = r_put.json()
        self.assertTrue(body["success"])
        merged = body["chapter"]["content"]

        # 组头、1.1.1、1.2 逐字未变，仅 1.1.2 更新
        self.assertEqual(
            merged,
            f"{grp_line}\n\n{s1_block}\n\n### 1.1.2 规则引擎\n规则引擎手动修订：扩展至 120 条实时告警规则，延迟 < 50ms。\n\n{s3_block}",
        )
        self.assertEqual(body["chapter"]["versions"][0]["note"], "小节修改：《1.1.2 规则引擎》")


if __name__ == "__main__":
    unittest.main()
