"""D1 回归测试：
1. 单小节并发生成与并发手写编辑防旧快照覆写丢稿、无跨 LLM SQLite 写锁、以及同章/同小节 409 互斥校验；
2. 同步 generate_chapter 释放读事务无锁调 LLM、独立写会话按章锁合入（防跨 LLM 持 SQLite 写锁）；
3. 章节 AI 配图原子落盘、本地持久多版本（上限 5 版磁盘图片不依赖外部过期 URL）、一键回退、删除解绑（保留历史供找回）、基于上轮 prompt + refinement_instruction 微调重绘；
4. 主流程两处边界收口：
   - _do_mandatory_extract（异步）与 extract_mandatory_requirements（同步）在删换招标书后通过 verify_tender_version 拒绝过期串版写回；
   - restore_chapter_version 恢复仅含部分小节的历史版本时按大纲小节重算真实状态为 partial 并调用 _reconcile_project_status_strict 同步回退项目 completed 状态。
"""

from __future__ import annotations

import asyncio
import base64
import io
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

import httpx
from PIL import Image
from sqlalchemy import delete, select

from core.settings import get_settings, reset_settings
from core.skill_engine.base import SkillResult
from core.task_manager import TaskManager
from services.database import async_session, close_db, init_db
from services.generate.skills.ai_image_skill import AiImageSkill, _FallbackResolvedConfig
from services.interpret.persistence import TENDER_VERSION_SEQ_CONFIG_KEY
from services.main import app
from services.models import Analysis, Chapter, Document, Project, ProjectStatus, User
from services.routers import auth as auth_router
from services.routers import generate as generate_router
from services.routers.rbac import seed_rbac_defaults


def _make_png_bytes(color: tuple[int, int, int], size: tuple[int, int] = (24, 16)) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", size, color).save(buf, format="PNG")
    return buf.getvalue()


def _make_png_b64(color: tuple[int, int, int]) -> str:
    return base64.b64encode(_make_png_bytes(color)).decode("ascii")


class PolishD1FlowAndGenerateTest(unittest.IsolatedAsyncioTestCase):
    """D1 后端并发安全、配图多版本生命周期与主流程收口回归测试。"""

    async def asyncSetUp(self) -> None:
        self._orig_env = os.environ.copy()
        self._tmp_dir = tempfile.TemporaryDirectory()
        root = Path(self._tmp_dir.name)

        os.environ["BMP_DEBUG"] = "false"
        os.environ["BMP_DB_TYPE"] = "sqlite"
        os.environ["BMP_DATA_DIR"] = str(root)
        os.environ["BMP_SQLITE_PATH"] = str(root / "test_d1.db")
        os.environ["BMP_AUTH_ENABLED"] = "false"
        os.environ["BMP_DISABLE_NEWS_SCHEDULER"] = "1"

        await close_db()
        reset_settings()
        auth_router.reset_login_rate_limits()
        generate_router._ACTIVE_CHAPTER_SYNC_GEN.clear()
        generate_router._ACTIVE_SUBSECTION_SYNC_GEN.clear()
        generate_router._MANDATORY_EXTRACT_TASKS.clear()
        await init_db()
        async with async_session()() as db:
            await seed_rbac_defaults(db)

        self.client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://testserver",
        )

    async def asyncTearDown(self) -> None:
        await self.client.aclose()
        generate_router._ACTIVE_CHAPTER_SYNC_GEN.clear()
        generate_router._ACTIVE_SUBSECTION_SYNC_GEN.clear()
        generate_router._MANDATORY_EXTRACT_TASKS.clear()
        await close_db()
        os.environ.clear()
        os.environ.update(self._orig_env)
        reset_settings()
        auth_router.reset_login_rate_limits()
        self._tmp_dir.cleanup()

    async def _create_project(self, name: str = "D1测试项目") -> str:
        async with async_session()() as db:
            user = (await db.execute(select(User).limit(1))).scalar_one()
            proj = Project(name=name, user_id=user.id, config={})
            db.add(proj)
            await db.commit()
            return str(proj.id)

    async def _setup_three_subsection_chapter(self, pid: str) -> tuple[str, dict[str, str]]:
        nodes = [
            {
                "id": "node_ch1",
                "title": "第一章 技术方案设计",
                "level": 1,
                "children": [
                    {"id": "node_1_1", "title": "1.1 总体架构设计", "level": 2, "children": []},
                    {"id": "node_1_2", "title": "1.2 核心算法实现", "level": 2, "children": []},
                    {"id": "node_1_3", "title": "1.3 性能与高可用保障", "level": 2, "children": []},
                ],
            }
        ]
        r_out = await self.client.put(f"/api/generate/{pid}/outline", json={"nodes": nodes})
        self.assertEqual(r_out.status_code, 200, r_out.text)
        r_get = await self.client.get(f"/api/generate/{pid}/outline")
        ch_meta = (r_get.json().get("score_mapping") or {}).get("chapters") or {}
        cid = next(
            str(k) for k, v in ch_meta.items() if isinstance(v, dict) and v.get("node_id") == "node_ch1"
        )
        initial_content = (
            "## 1.1 总体架构设计\n初始1.1内容\n\n"
            "## 1.2 核心算法实现\n初始1.2内容\n\n"
            "## 1.3 性能与高可用保障\n初始1.3内容"
        )
        r_put = await self.client.put(
            f"/api/generate/{pid}/content/{cid}",
            json={"content": initial_content},
        )
        self.assertEqual(r_put.status_code, 200, r_put.text)
        return cid, {
            "1.1": "node_1_1",
            "1.2": "node_1_2",
            "1.3": "node_1_3",
        }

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

    # ──────────────────────────────────────────────────────────────────────────
    # 1. 单小节并发生成 + 并发手动保存：不持跨 LLM SQLite 锁且绝不发生旧快照覆写丢稿
    # ──────────────────────────────────────────────────────────────────────────
    async def test_concurrent_subsection_ai_and_manual_edit_no_lost_writes(self) -> None:
        pid = await self._create_project("D1-单小节并发防丢稿")
        cid, subs = await self._setup_three_subsection_chapter(pid)

        sub1_entered = asyncio.Event()
        sub1_release = asyncio.Event()
        sub3_entered = asyncio.Event()

        class _FakeGateway:
            default_model = "mock-d1-sub"

            async def stream_chat(self, *, messages, max_tokens=2048, temperature=None):
                joined = "\n".join(str(m.get("content", "")) for m in messages)
                if "补充云原生微服务细节" in joined:
                    sub1_entered.set()
                    await sub1_release.wait()
                    yield "## 1.1 总体架构设计\n"
                    yield "【AI并发更新1.1】采用云原生分层微服务架构，全面覆盖服务治理、容器编排与弹性伸缩能力，满足高并发高可用要求。"
                    return
                if "强化双活容灾指标" in joined:
                    sub3_entered.set()
                    yield "## 1.3 性能与高可用保障\n"
                    yield "【AI并发更新1.3】双活多副本容灾与秒级故障切换方案，确保核心业务 RTO 小于 30 秒、RPO 等于 0。"
                    return
                yield "## 未知小节\n默认输出内容用于兜底校验。"

        with patch.object(
            generate_router,
            "get_agent_llm",
            new=AsyncMock(return_value=_FakeGateway()),
        ):
            # 启动 1.1 同步 AI 生成并阻塞在 LLM 等待中
            task_sub1 = asyncio.create_task(
                self.client.post(
                    f"/api/generate/{pid}/content/{cid}/subsection/{subs['1.1']}/generate",
                    json={"revision_instruction": "补充云原生微服务细节"},
                )
            )
            await asyncio.wait_for(sub1_entered.wait(), timeout=5.0)

            # 在 1.1 正在等 LLM 期间，同时：
            # (a) 手动保存 1.2（验证 SQLite 写锁未跨 LLM 持有）
            r_save_1_2 = await self.client.put(
                f"/api/generate/{pid}/content/{cid}/subsection/{subs['1.2']}",
                json={"content": "## 1.2 核心算法实现\n【人工并发编辑1.2】自研图神经网络调度核心。"},
            )
            self.assertEqual(r_save_1_2.status_code, 200, r_save_1_2.text)

            # (b) 并发触发同章另一小节 1.3 的 AI 生成（验证不同小节允许并发生成且按章锁安全串行合入）
            r_gen_1_3 = await self.client.post(
                f"/api/generate/{pid}/content/{cid}/subsection/{subs['1.3']}/generate",
                json={"revision_instruction": "强化双活容灾指标"},
            )
            self.assertEqual(r_gen_1_3.status_code, 200, r_gen_1_3.text)
            self.assertTrue(sub3_entered.is_set())

            # 放行 1.1 LLM 完成提交（若仍基于旧快照写入，1.2 与 1.3 会被覆写丢稿！）
            sub1_release.set()
            r_gen_1_1 = await asyncio.wait_for(task_sub1, timeout=5.0)
            self.assertEqual(r_gen_1_1.status_code, 200, r_gen_1_1.text)

        # 验证数据库最新章节正文完整保留了 1.1、1.2、1.3 三处并发写入成果
        r_final = await self.client.get(f"/api/generate/{pid}/content/{cid}")
        self.assertEqual(r_final.status_code, 200, r_final.text)
        ch = r_final.json()["chapter"]
        final_content = ch["content"]
        self.assertIn("【AI并发更新1.1】采用云原生分层微服务架构", final_content)
        self.assertIn("【人工并发编辑1.2】自研图神经网络调度核心。", final_content)
        self.assertIn("【AI并发更新1.3】双活多副本容灾与秒级故障切换方案", final_content)
        self.assertNotIn("初始1.1内容", final_content)
        self.assertNotIn("初始1.2内容", final_content)
        self.assertNotIn("初始1.3内容", final_content)
        # 历史版本有完整备份记录
        self.assertGreaterEqual(len(ch.get("versions") or []), 3)

    async def test_async_subsection_concurrent_generation_preserves_siblings(self) -> None:
        """async_mode=true 并发触发同章 1.1 与 1.3 两个不同小节生成，按 chapter_id 写锁安全串行合入且不互相覆盖。"""
        pid = await self._create_project("D1-异步单小节并发合入")
        cid, subs = await self._setup_three_subsection_chapter(pid)

        sub1_entered = asyncio.Event()
        sub3_entered = asyncio.Event()
        release_both = asyncio.Event()

        class _AsyncDualGateway:
            default_model = "mock-d1-async-dual"

            async def stream_chat(self, *, messages, max_tokens=2048, temperature=None):
                joined = "\n".join(str(m.get("content", "")) for m in messages)
                if "异步并发指令A" in joined:
                    sub1_entered.set()
                    await release_both.wait()
                    yield "## 1.1 总体架构设计\n"
                    yield "【异步1.1成果】基于多云多活集群构建弹性业务底座，全面支持灰度发布与流量调度。"
                    return
                if "异步并发指令C" in joined:
                    sub3_entered.set()
                    await release_both.wait()
                    yield "## 1.3 性能与高可用保障\n"
                    yield "【异步1.3成果】通过全链路压测、混沌演练与自动熔断限流机制确保服务高可用。"
                    return
                yield "## 兜底小节\n用于兜底测试的完整正文内容。"

        with patch.object(
            generate_router,
            "get_agent_llm",
            new=AsyncMock(return_value=_AsyncDualGateway()),
        ):
            r_a = await self.client.post(
                f"/api/generate/{pid}/content/{cid}/subsection/{subs['1.1']}/generate?async_mode=true",
                json={"revision_instruction": "异步并发指令A"},
            )
            self.assertEqual(r_a.status_code, 200, r_a.text)
            r_c = await self.client.post(
                f"/api/generate/{pid}/content/{cid}/subsection/{subs['1.3']}/generate?async_mode=true",
                json={"revision_instruction": "异步并发指令C"},
            )
            self.assertEqual(r_c.status_code, 200, r_c.text)
            self.assertNotEqual(r_a.json()["task_id"], r_c.json()["task_id"])

            try:
                await asyncio.wait_for(
                    asyncio.gather(sub1_entered.wait(), sub3_entered.wait()),
                    timeout=5.0,
                )
                # 同一小节 1.1 再次异步提交返回 409 防重保护
                r_a_dup = await self.client.post(
                    f"/api/generate/{pid}/content/{cid}/subsection/{subs['1.1']}/generate?async_mode=true",
                    json={"revision_instruction": "异步并发指令A"},
                )
                self.assertEqual(r_a_dup.status_code, 409, r_a_dup.text)
            finally:
                release_both.set()

            res_a = await self._poll_task(r_a.json()["task_id"])
            res_c = await self._poll_task(r_c.json()["task_id"])
            self.assertEqual(res_a["status"], "completed")
            self.assertEqual(res_c["status"], "completed")

        r_final = await self.client.get(f"/api/generate/{pid}/content/{cid}")
        self.assertEqual(r_final.status_code, 200, r_final.text)
        final_content = r_final.json()["chapter"]["content"]
        self.assertIn("【异步1.1成果】", final_content)
        self.assertIn("初始1.2内容", final_content)
        self.assertIn("【异步1.3成果】", final_content)

    # ──────────────────────────────────────────────────────────────────────────
    # 2. 同章整章任务运行中 / 同一小节重复并发 -> 返回 409 互斥保护
    # ──────────────────────────────────────────────────────────────────────────
    async def test_subsection_mutex_409_for_duplicate_sub_and_active_whole_chapter(self) -> None:
        pid = await self._create_project("D1-单小节互斥校验")
        cid, subs = await self._setup_three_subsection_chapter(pid)

        entered = asyncio.Event()
        release = asyncio.Event()

        class _SlowGateway:
            default_model = "mock-d1-slow"

            async def stream_chat(self, *, messages, max_tokens=2048, temperature=None):
                entered.set()
                await release.wait()
                yield "## 1.1 总体架构设计\n"
                yield "更新完成：本小节采用高内聚低耦合的模块化架构，具备完善的监控告警、灰度发布与容灾演练能力。"

        # 场景 A：同一 chapter_id + sub_node_id 重复触发 -> 409
        with patch.object(
            generate_router,
            "get_agent_llm",
            new=AsyncMock(return_value=_SlowGateway()),
        ):
            t1 = asyncio.create_task(
                self.client.post(
                    f"/api/generate/{pid}/content/{cid}/subsection/{subs['1.1']}/generate",
                    json={},
                )
            )
            await asyncio.wait_for(entered.wait(), timeout=5.0)

            r_dup = await self.client.post(
                f"/api/generate/{pid}/content/{cid}/subsection/{subs['1.1']}/generate",
                json={},
            )
            self.assertEqual(r_dup.status_code, 409, r_dup.text)

            release.set()
            r_ok = await asyncio.wait_for(t1, timeout=5.0)
            self.assertEqual(r_ok.status_code, 200, r_ok.text)

        # 场景 B：同章整章 chapter_gen 后台任务运行中 -> 拒绝小节生成返回 409
        tm = TaskManager.instance()
        blocker = asyncio.Event()

        async def _dummy_chapter_gen(_task):
            await blocker.wait()
            return {"success": True}

        bg_task = await tm.submit(
            "chapter_gen",
            _dummy_chapter_gen,
            pass_task=True,
            project_id=pid,
            meta={"chapter_id": cid},
        )
        try:
            await asyncio.sleep(0.05)
            r_conflict = await self.client.post(
                f"/api/generate/{pid}/content/{cid}/subsection/{subs['1.2']}/generate",
                json={},
            )
            self.assertEqual(r_conflict.status_code, 409, r_conflict.text)
            self.assertIn("整章生成", r_conflict.text)
        finally:
            blocker.set()
            await asyncio.sleep(0.05)
            tm.cancel_task(bg_task.task_id)

    # ──────────────────────────────────────────────────────────────────────────
    # 3. 同步 generate_chapter 不跨 LLM 持 SQLite 写锁，且正确落盘 supplement 与正文
    # ──────────────────────────────────────────────────────────────────────────
    async def test_sync_generate_chapter_releases_lock_during_llm_and_commits_cleanly(self) -> None:
        pid = await self._create_project("D1-同步章生成无锁测试")
        cid, subs = await self._setup_three_subsection_chapter(pid)

        llm_entered = asyncio.Event()
        llm_release = asyncio.Event()

        async def _fake_skill_execute(self_skill, ctx):
            self.assertIsNone(ctx.db)
            llm_entered.set()
            await llm_release.wait()
            return SkillResult(
                success=True,
                data={
                    "content": (
                        "## 1.1 总体架构设计\n整章重生成1.1\n\n"
                        "## 1.2 核心算法实现\n整章重生成1.2\n\n"
                        "## 1.3 性能与高可用保障\n整章重生成1.3"
                    )
                },
            )

        with patch(
            "services.generate.skills.content_gen_skill.ContentGenSkill.safe_execute",
            new=_fake_skill_execute,
        ):
            t_sync = asyncio.create_task(
                self.client.post(
                    f"/api/generate/{pid}/content/{cid}",
                    params={"supplement": "评审重点补充：需写明 SLA 99.99%"},
                )
            )
            await asyncio.wait_for(llm_entered.wait(), timeout=5.0)

            # 同步整章生成期间：同章小节请求应返回 409
            r_sub_409 = await self.client.post(
                f"/api/generate/{pid}/content/{cid}/subsection/{subs['1.1']}/generate",
                json={},
            )
            self.assertEqual(r_sub_409.status_code, 409, r_sub_409.text)

            # 同时对 SQLite 执行其他写事务（如修改项目名）不应出现 database is locked
            async with async_session()() as other_db:
                proj = (
                    await other_db.execute(select(Project).where(Project.id == pid))
                ).scalar_one()
                proj.name = "D1-同步章生成期间并发写成功"
                await other_db.commit()

            llm_release.set()
            r_sync = await asyncio.wait_for(t_sync, timeout=5.0)
            self.assertEqual(r_sync.status_code, 200, r_sync.text)

        r_check = await self.client.get(f"/api/generate/{pid}/content/{cid}")
        self.assertEqual(r_check.status_code, 200, r_check.text)
        ch = r_check.json()["chapter"]
        self.assertIn("整章重生成1.1", ch["content"])
        self.assertEqual(ch["supplement"], "评审重点补充：需写明 SLA 99.99%")

    # ──────────────────────────────────────────────────────────────────────────
    # 4. 章节 AI 配图持久多版本（上限 5 版）、原子替换、回退、删除解绑与微调重绘
    # ──────────────────────────────────────────────────────────────────────────
    async def test_chapter_illustration_versions_restore_delete_and_refinement(self) -> None:
        pid = await self._create_project("D1-章节配图多版本生命周期")
        cid, _ = await self._setup_three_subsection_chapter(pid)

        colors = [
            (220, 40, 40),
            (40, 180, 40),
            (40, 80, 220),
            (220, 180, 30),
            (180, 40, 200),
            (30, 190, 190),
        ]
        raw_by_idx: dict[int, bytes] = {}
        for idx, color in enumerate(colors, start=1):
            raw = _make_png_bytes(color)
            raw_by_idx[idx] = raw
            b64 = base64.b64encode(raw).decode("ascii")
            r_put = await self.client.put(
                f"/api/generate/{pid}/content/{cid}/illustration",
                json={"base64": b64, "prompt": f"第{idx}版架构图提示词"},
            )
            self.assertEqual(r_put.status_code, 200, r_put.text)

        # 验证活跃文件为第 6 版，版本目录严格保留最近 5 版（第 1 版被磁盘清理）
        ill_path = get_settings().get_projects_dir() / pid / "illustrations" / f"{cid}.png"
        ver_dir = get_settings().get_projects_dir() / pid / "illustrations" / f"{cid}_versions"
        self.assertTrue(ill_path.is_file())
        self.assertEqual(ill_path.read_bytes(), raw_by_idx[6])
        self.assertEqual(len(list(ver_dir.glob("*.png"))), 5)

        r_vers = await self.client.get(f"/api/generate/{pid}/content/{cid}/illustration/versions")
        self.assertEqual(r_vers.status_code, 200, r_vers.text)
        vers_body = r_vers.json()
        self.assertTrue(vers_body["has_illustration"])
        versions = vers_body["versions"]
        self.assertEqual(len(versions), 5)
        self.assertEqual(versions[0]["prompt"], "第6版架构图提示词")
        self.assertTrue(versions[0]["is_current"])
        self.assertTrue(str(versions[0]["data_url"]).startswith("data:image/png;base64,"))
        self.assertEqual(versions[-1]["prompt"], "第2版架构图提示词")

        # 回退到第 3 版（最新列表倒数第 2 个，index=3）
        v3 = next(v for v in versions if v["prompt"] == "第3版架构图提示词")
        r_restore = await self.client.post(
            f"/api/generate/{pid}/content/{cid}/illustration/versions/{v3['version_id']}/restore"
        )
        self.assertEqual(r_restore.status_code, 200, r_restore.text)
        self.assertEqual(ill_path.read_bytes(), raw_by_idx[3])
        restored_vers = r_restore.json()["versions"]
        self.assertTrue(
            next(v for v in restored_vers if v["version_id"] == v3["version_id"])["is_current"]
        )

        # 一键移除当前章配图：活跃图片文件被删除，但历史版本保留可供误删找回
        r_del = await self.client.delete(f"/api/generate/{pid}/content/{cid}/illustration")
        self.assertEqual(r_del.status_code, 200, r_del.text)
        self.assertFalse(ill_path.is_file())
        self.assertEqual(len(r_del.json()["versions"]), 5)

        r_after_del = await self.client.get(f"/api/generate/{pid}/content/{cid}")
        self.assertEqual(r_after_del.status_code, 200, r_after_del.text)
        self.assertFalse(r_after_del.json()["chapter"]["has_illustration"])
        self.assertEqual(r_after_del.json()["chapter"]["illustration_version_count"], 5)

        # 误删后通过历史版本一键找回第 6 版
        v6 = next(v for v in versions if v["prompt"] == "第6版架构图提示词")
        r_recover = await self.client.post(
            f"/api/generate/{pid}/content/{cid}/illustration/versions/{v6['version_id']}/restore"
        )
        self.assertEqual(r_recover.status_code, 200, r_recover.text)
        self.assertTrue(ill_path.is_file())
        self.assertEqual(ill_path.read_bytes(), raw_by_idx[6])

        # 验证 /api/ai-image/generate 支持 previous_prompt + refinement_instruction 微调重绘
        composed = AiImageSkill.compose_iterated_prompt(
            "",
            "第6版架构图提示词",
            "把底部数据层改为深蓝色扁平图标并增加负载均衡节点",
        )
        self.assertIn("第6版架构图提示词", composed)
        self.assertIn("把底部数据层改为深蓝色扁平图标并增加负载均衡节点", composed)

        captured_prompts: list[str] = []
        refined_png_b64 = _make_png_b64((10, 90, 160))

        async def _fake_dispatch(self_skill, **kwargs):
            captured_prompts.append(str(kwargs.get("prompt") or ""))
            return SkillResult(
                success=True,
                data={
                    "image_url": "",
                    "base64": refined_png_b64,
                    "provider": "openai",
                    "provider_id": "openai",
                    "provider_name": "OpenAI",
                    "model": "dall-e-3",
                    "image_protocol": "openai_image",
                    "prompt": str(kwargs.get("prompt") or ""),
                    "image_size": "landscape_16_9",
                },
            )

        fake_cfg = _FallbackResolvedConfig(
            provider_id="openai",
            provider_name="OpenAI",
            api_base="https://api.openai.com/v1",
            api_key="sk-test-fake",
            image_protocol="openai_image",
            model="dall-e-3",
        )
        with (
            patch.object(AiImageSkill, "_resolve_provider_config", return_value=fake_cfg),
            patch.object(AiImageSkill, "_dispatch_protocol", new=_fake_dispatch),
        ):
            r_refine = await self.client.post(
                "/api/ai-image/generate",
                json={
                    "prompt": "",
                    "previous_prompt": "第6版架构图提示词",
                    "refinement_instruction": "增加安全审计网关并去除底部阴影",
                    "project_id": pid,
                    "chapter_id": cid,
                    "remove_watermark": False,
                },
            )
            self.assertEqual(r_refine.status_code, 200, r_refine.text)
            body = r_refine.json()
            self.assertTrue(body["success"])
            self.assertTrue(body["saved_illustration"])
            self.assertEqual(len(captured_prompts), 1)
            self.assertIn("第6版架构图提示词", captured_prompts[0])
            self.assertIn("增加安全审计网关并去除底部阴影", captured_prompts[0])

        # 验证微调后的新版配图与融合提示词均落盘记录在历史版本首位
        r_vers_after = await self.client.get(
            f"/api/generate/{pid}/content/{cid}/illustration/versions"
        )
        self.assertEqual(r_vers_after.status_code, 200, r_vers_after.text)
        top_ver = r_vers_after.json()["versions"][0]
        self.assertIn("第6版架构图提示词", top_ver["prompt"])
        self.assertIn("增加安全审计网关并去除底部阴影", top_ver["prompt"])
        self.assertTrue(top_ver["is_current"])

    # ──────────────────────────────────────────────────────────────────────────
    # 5. mandatory_extract 同步与异步：删换招标书后 verify_tender_version 阻断过期写回
    # ──────────────────────────────────────────────────────────────────────────
    async def test_mandatory_extract_sync_and_async_block_stale_tender_version_writeback(self) -> None:
        pid = await self._create_project("D1-实质性要求防串版")

        async with async_session()() as db:
            proj = (await db.execute(select(Project).where(Project.id == pid))).scalar_one()
            doc1 = Document(
                project_id=pid,
                original_name="招标文件_v1.docx",
                file_path="/tmp/tender_v1.docx",
                type="tender",
                parsed_content="★ 投标人须具备信息安全二级资质；▲ 质保期不少于 3 年。",
            )
            db.add(doc1)
            cfg = dict(proj.config or {})
            cfg[TENDER_VERSION_SEQ_CONFIG_KEY] = 1
            proj.config = cfg
            db.add(
                Analysis(
                    project_id=pid,
                    dimensions={"existing_scoring": {"total": 100}},
                )
            )
            await db.commit()

        # (a) 正常未变更版本：同步提取应成功合并写入并保留既有 Analysis 维度
        async def _ok_extract(self_skill, ctx):
            self.assertIsNone(ctx.db)
            return SkillResult(
                success=True,
                data={"items": [{"symbol": "★", "text": "信息安全二级资质"}], "version": "v1"},
            )

        with patch(
            "services.generate.skills.mandatory_req_extract_skill.MandatoryReqExtractSkill.safe_execute",
            new=_ok_extract,
        ):
            r_ok = await self.client.post(f"/api/generate/{pid}/mandatory-extract")
            self.assertEqual(r_ok.status_code, 200, r_ok.text)
            self.assertTrue(r_ok.json()["success"])

        async with async_session()() as db:
            ana = (await db.execute(select(Analysis).where(Analysis.project_id == pid))).scalar_one()
            self.assertEqual(ana.dimensions["existing_scoring"], {"total": 100})
            self.assertEqual(ana.dimensions["_mandatory_extract"]["version"], "v1")

        # (b) 同步提取途中更换招标书 -> 应返回 HTTP 409 且绝不覆写 Analysis
        sync_entered = asyncio.Event()
        sync_release = asyncio.Event()

        async def _slow_sync_extract(self_skill, _ctx):
            sync_entered.set()
            await sync_release.wait()
            return SkillResult(
                success=True,
                data={"items": [{"symbol": "★", "text": "过期同步脏数据"}], "version": "stale_sync"},
            )

        with patch(
            "services.generate.skills.mandatory_req_extract_skill.MandatoryReqExtractSkill.safe_execute",
            new=_slow_sync_extract,
        ):
            t_sync = asyncio.create_task(
                self.client.post(f"/api/generate/{pid}/mandatory-extract")
            )
            await asyncio.wait_for(sync_entered.wait(), timeout=5.0)

            # LLM 运行期间模拟删除旧招标书并上传新版招标书
            async with async_session()() as db:
                await db.execute(delete(Document).where(Document.project_id == pid))
                doc2 = Document(
                    project_id=pid,
                    original_name="招标文件_v2.docx",
                    file_path="/tmp/tender_v2.docx",
                    type="tender",
                    parsed_content="★ 投标人须具备三级等保测评能力。",
                )
                db.add(doc2)
                proj = (await db.execute(select(Project).where(Project.id == pid))).scalar_one()
                cfg = dict(proj.config or {})
                cfg[TENDER_VERSION_SEQ_CONFIG_KEY] = 2
                proj.config = cfg
                await db.commit()

            sync_release.set()
            r_stale_sync = await asyncio.wait_for(t_sync, timeout=5.0)
            self.assertEqual(r_stale_sync.status_code, 409, r_stale_sync.text)

        async with async_session()() as db:
            ana = (await db.execute(select(Analysis).where(Analysis.project_id == pid))).scalar_one()
            self.assertEqual(ana.dimensions["_mandatory_extract"]["version"], "v1")

        # (c) 异步提取途中删除招标书 -> 后台任务标记 stale=True, discarded=True 且不污染 Analysis
        async_entered = asyncio.Event()
        async_release = asyncio.Event()

        async def _slow_async_extract(self_skill, _ctx):
            async_entered.set()
            await async_release.wait()
            return SkillResult(
                success=True,
                data={"items": [{"symbol": "★", "text": "过期异步脏数据"}], "version": "stale_async"},
            )

        with patch(
            "services.generate.skills.mandatory_req_extract_skill.MandatoryReqExtractSkill.safe_execute",
            new=_slow_async_extract,
        ):
            r_submit = await self.client.post(
                f"/api/generate/{pid}/mandatory-extract?async_mode=true"
            )
            self.assertEqual(r_submit.status_code, 200, r_submit.text)
            task_id = r_submit.json()["task_id"]
            await asyncio.wait_for(async_entered.wait(), timeout=5.0)

            # LLM 运行期间删除所有招标附件并递增版本
            async with async_session()() as db:
                await db.execute(delete(Document).where(Document.project_id == pid))
                proj = (await db.execute(select(Project).where(Project.id == pid))).scalar_one()
                cfg = dict(proj.config or {})
                cfg[TENDER_VERSION_SEQ_CONFIG_KEY] = 3
                proj.config = cfg
                await db.commit()

            async_release.set()
            task_info = await self._poll_task(task_id)
            res = task_info.get("result") or {}
            self.assertFalse(res.get("success"))
            self.assertTrue(res.get("stale"))
            self.assertTrue(res.get("discarded"))

        async with async_session()() as db:
            ana = (await db.execute(select(Analysis).where(Analysis.project_id == pid))).scalar_one()
            self.assertEqual(ana.dimensions["_mandatory_extract"]["version"], "v1")

    # ──────────────────────────────────────────────────────────────────────────
    # 6. restore_chapter_version：恢复仅含部分小节快照时重算为 partial 并同步回退项目状态
    # ──────────────────────────────────────────────────────────────────────────
    async def test_restore_chapter_version_marks_partial_and_reconciles_project_status(self) -> None:
        pid = await self._create_project("D1-版本恢复重算partial")
        nodes = [
            {
                "id": "node_ch1",
                "title": "第一章 技术方案设计",
                "level": 1,
                "children": [
                    {"id": "node_1_1", "title": "1.1 总体架构设计", "level": 2, "children": []},
                    {"id": "node_1_2", "title": "1.2 核心算法实现", "level": 2, "children": []},
                    {"id": "node_1_3", "title": "1.3 性能与高可用保障", "level": 2, "children": []},
                ],
            }
        ]
        r_out = await self.client.put(f"/api/generate/{pid}/outline", json={"nodes": nodes})
        self.assertEqual(r_out.status_code, 200, r_out.text)
        r_get = await self.client.get(f"/api/generate/{pid}/outline")
        ch_meta = (r_get.json().get("score_mapping") or {}).get("chapters") or {}
        cid = next(
            str(k) for k, v in ch_meta.items() if isinstance(v, dict) and v.get("node_id") == "node_ch1"
        )

        # 第一版：仅填写 1.1 小节（1.2、1.3 缺失 -> partial）
        r_part = await self.client.put(
            f"/api/generate/{pid}/content/{cid}",
            json={"content": "## 1.1 总体架构设计\n仅有第一小节的初稿内容。"},
        )
        self.assertEqual(r_part.status_code, 200, r_part.text)

        # 第二版：补齐全部 3 个小节（旧版部分稿被自动推入 chapter_versions，且章节变 generated、项目变 completed）
        r_full = await self.client.put(
            f"/api/generate/{pid}/content/{cid}",
            json={
                "content": (
                    "## 1.1 总体架构设计\n完整1.1内容。\n\n"
                    "## 1.2 核心算法实现\n完整1.2内容。\n\n"
                    "## 1.3 性能与高可用保障\n完整1.3内容。"
                )
            },
        )
        self.assertEqual(r_full.status_code, 200, r_full.text)

        async with async_session()() as db:
            ch_before = (await db.execute(select(Chapter).where(Chapter.id == cid))).scalar_one()
            proj_before = (await db.execute(select(Project).where(Project.id == pid))).scalar_one()
            self.assertEqual(ch_before.status, "generated")
            # 模拟全章完成后项目已处于 completed 终态
            proj_before.status = ProjectStatus.COMPLETED.value
            await db.commit()

        r_content = await self.client.get(f"/api/generate/{pid}/content/{cid}")
        versions = r_content.json()["chapter"]["versions"]
        partial_ver = next(v for v in versions if "仅有第一小节的初稿内容" in (v.get("content") or ""))

        # 一键回退到仅含 1.1 的历史版本 -> 状态必须重算为 partial（而非错误洗白为 generated）
        # 且项目状态由 completed 同步回退
        r_restore = await self.client.post(
            f"/api/generate/{pid}/content/{cid}/versions/{partial_ver['id']}/restore"
        )
        self.assertEqual(r_restore.status_code, 200, r_restore.text)
        restored_ch = r_restore.json()["chapter"]
        self.assertEqual(restored_ch["status"], "partial")

        async with async_session()() as db:
            ch_after = (await db.execute(select(Chapter).where(Chapter.id == cid))).scalar_one()
            proj_after = (await db.execute(select(Project).where(Project.id == pid))).scalar_one()
            self.assertEqual(ch_after.status, "partial")
            self.assertNotEqual(proj_after.status, ProjectStatus.COMPLETED.value)


if __name__ == "__main__":
    unittest.main()
