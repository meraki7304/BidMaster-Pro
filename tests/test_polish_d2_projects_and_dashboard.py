"""D2 回归测试：工作台项目重命名、一键克隆复用及 project_ops 分块聚合与章节完成口径统一。"""
from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path

import httpx
from sqlalchemy import select

from core.settings import get_settings, reset_settings
from services.audit import clear_audit_dedupe_cache
from services.company_vault import COMPLETED_CHAPTER_STATUSES, evaluate_chapters_export_readiness
from services.database import async_session, close_db, init_db
from services.format.watermark import default_watermark_text
from services.main import app
from services.models import (
    Analysis,
    AuditLog,
    Chapter,
    CheckReport,
    CheckType,
    Document,
    DocumentType,
    Outline,
    Project,
    ProjectStatus,
    RBACRole,
    RBACUserRole,
    User,
)
from services.project_ops import build_projects_workflow
from services.routers import auth as auth_router
from services.routers.rbac import seed_rbac_defaults


def _collect_all_tree_node_ids(nodes: list) -> set[str]:
    out: set[str] = set()
    for node in nodes:
        if not isinstance(node, dict):
            continue
        nid = str(node.get("id") or "").strip()
        if nid:
            out.add(nid)
        children = node.get("children")
        if isinstance(children, list):
            out.update(_collect_all_tree_node_ids(children))
    return out


def _collect_all_tree_keys(nodes: list) -> set[str]:
    out: set[str] = set()
    for node in nodes:
        if not isinstance(node, dict):
            continue
        out.update(node.keys())
        children = node.get("children")
        if isinstance(children, list):
            out.update(_collect_all_tree_keys(children))
    return out


class PolishD2ProjectsAndDashboardTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self._orig_env = os.environ.copy()
        self._tmp_dir = tempfile.TemporaryDirectory()
        root = Path(self._tmp_dir.name)

        os.environ["BMP_DEBUG"] = "false"
        os.environ["BMP_DB_TYPE"] = "sqlite"
        os.environ["BMP_DATA_DIR"] = str(root / "data")
        os.environ["BMP_SQLITE_PATH"] = str(root / "test_d2_projects.db")
        os.environ["BMP_AUTH_ENABLED"] = "true"
        os.environ["BMP_ADMIN_EMAIL"] = "admin@d2test.local"
        os.environ["BMP_ADMIN_PASSWORD"] = "AdminPass#2026"
        os.environ["BMP_ADMIN_NAME"] = "测试管理员"
        os.environ["BMP_SESSION_TTL_SECONDS"] = "3600"
        os.environ["BMP_PASSWORD_LOGIN_ENABLED"] = "true"
        os.environ["BMP_FEISHU_ENABLED"] = "false"
        os.environ["BMP_DISABLE_NEWS_SCHEDULER"] = "1"

        await close_db()
        reset_settings()
        auth_router.reset_login_rate_limits()
        clear_audit_dedupe_cache()
        await init_db()

        settings = get_settings()
        for d in (
            settings.get_projects_dir(),
            settings.get_exports_dir(),
            settings.get_checkpoints_dir(),
            settings.get_uploads_dir(),
        ):
            d.mkdir(parents=True, exist_ok=True)

        async with async_session()() as db:
            await seed_rbac_defaults(db)

        self.client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app, raise_app_exceptions=False),
            base_url="http://testserver",
            headers={"User-Agent": "D2-Regression-Client/1.0"},
        )

        self.admin_token, self.admin_user = await self._login(
            "admin@d2test.local",
            "AdminPass#2026",
        )
        self.alice_id, self.alice_token = await self._create_member(
            "alice@d2test.local",
            "成员甲",
            "AlicePass#2026",
        )
        self.bob_id, self.bob_token = await self._create_member(
            "bob@d2test.local",
            "成员乙",
            "BobPass#2026",
        )

    async def asyncTearDown(self) -> None:
        await self.client.aclose()
        clear_audit_dedupe_cache()
        await close_db()
        os.environ.clear()
        os.environ.update(self._orig_env)
        reset_settings()
        auth_router.reset_login_rate_limits()
        self._tmp_dir.cleanup()

    def _headers(self, token: str) -> dict[str, str]:
        return {"Authorization": f"Bearer {token}"}

    async def _login(self, email: str, password: str) -> tuple[str, dict]:
        resp = await self.client.post(
            "/api/auth/login",
            json={"email": email, "password": password},
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        data = resp.json()
        return data["token"], data["user"]

    async def _create_member(
        self,
        email: str,
        name: str,
        password: str,
    ) -> tuple[str, str]:
        resp = await self.client.post(
            "/api/rbac/users",
            headers=self._headers(self.admin_token),
            json={
                "email": email,
                "name": name,
                "password": password,
                "role_name": "member",
            },
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        uid = resp.json()["id"]
        token, _ = await self._login(email, password)
        return uid, token

    async def _seed_rich_project(
        self,
        owner_id: str,
        name: str = "智慧政务一期项目",
        *,
        custom_cover_project_name: str | None = None,
        custom_watermark_text: str | None = None,
    ) -> dict[str, object]:
        """创建带完整招标文档、解读评分矩阵、大纲树、多状态章节、补充素材与审查报告的项目。"""
        settings = get_settings()
        async with async_session()() as db:
            cover_cfg: dict[str, str] = {
                "bidder_name": "星河数智有限公司",
                "legal_rep": "张伟",
                "authorized_rep": "李敏",
                "copy_type": "正本",
                "project_code": "ZB-2026-001",
                "project_name": custom_cover_project_name if custom_cover_project_name is not None else name,
            }
            wm_text = (
                custom_watermark_text
                if custom_watermark_text is not None
                else default_watermark_text(name)
            )
            project = Project(
                name=name,
                status=ProjectStatus.GENERATING.value,
                user_id=owner_id,
                config={
                    "company_profile_id": "profile-star-001",
                    "export_template": "政府采购通用模板",
                    "bid_cover": cover_cfg,
                    "export_watermark": {"enabled": True, "text": wm_text},
                    "tender_version": "v3",
                    "tender_version_seq": 3,
                    "analysis_history": [{"version": "v1", "summary": "旧历史解读"}],
                    "tender_qa_history": [{"q": "旧问答", "a": "旧回答"}],
                    "selfcheck_manual_confirmed": ["RULE-OLD-1"],
                    "status_before_archive": "generating",
                },
            )
            db.add(project)
            await db.flush()
            pid = str(project.id)

            proj_dir = settings.get_projects_dir() / pid
            proj_dir.mkdir(parents=True, exist_ok=True)
            tender_file = proj_dir / "tender.txt"
            tender_file.write_text("旧项目招标文件原文", encoding="utf-8")

            doc = Document(
                project_id=pid,
                type=DocumentType.TENDER.value,
                file_path=str(tender_file),
                original_name="旧招标文件.txt",
                file_size=tender_file.stat().st_size,
                parsed_content="旧招标文件解析正文内容",
            )
            db.add(doc)
            await db.flush()
            project.tender_doc_id = doc.id

            analysis = Analysis(
                project_id=pid,
                dimensions={
                    "project_info": {
                        "project_name": name,
                        "procurement_unit": "市大数据局",
                        "budget_amount": "800万元",
                    }
                },
                scoring_matrix={
                    "rows": [
                        {"seq": 1, "category": "技术分", "item": "核心架构设计", "score": 35.0},
                        {"seq": 2, "category": "商务分", "item": "同类业绩", "score": 20.0},
                    ],
                    "total_score": 55.0,
                },
                risk_flags={"high": ["旧废标条款A"]},
                sections=[{"title": "旧章节要求"}],
            )
            db.add(analysis)

            report = CheckReport(
                project_id=pid,
                type=CheckType.COMPLIANCE.value,
                results={"issues": [{"title": "旧合规问题"}]},
                risk_level="medium",
                summary={"score": 88},
            )
            db.add(report)

            old_tree = {
                "chapters": [
                    {
                        "id": "node_src_ch1",
                        "title": "第一章 技术方案",
                        "level": 1,
                        "chapter_type": "technical",
                        "target_words": 3000,
                        "score_mapping": [{"sp_id": "SP-001", "score": 35}],
                        "req_mapping": [{"req_id": "TP-001", "marker": "★"}],
                        "children": [
                            {
                                "id": "node_src_ch1_1",
                                "title": "1.1 总体架构",
                                "level": 2,
                                "score_mapping": [{"sp_id": "SP-001", "score": 20}],
                                "children": [],
                            },
                            {
                                "id": "node_src_ch1_2",
                                "title": "1.2 安全保障",
                                "level": 2,
                                "req_mapping": [{"req_id": "TP-002", "marker": "▲"}],
                                "children": [],
                            },
                        ],
                    },
                    {
                        "id": "node_src_ch2",
                        "title": "第二章 实施与售后",
                        "level": 1,
                        "chapter_type": "service",
                        "target_words": 2000,
                        "score_mapping": [{"sp_id": "SP-002", "score": 20}],
                        "children": [],
                    },
                    {
                        "id": "node_src_ch3",
                        "title": "第三章 商务响应",
                        "level": 1,
                        "chapter_type": "commercial",
                        "children": [],
                    },
                ],
                "score_mapping": {"SP-001": "node_src_ch1", "SP-002": "node_src_ch2"},
                "coverage": {"covered_score": 55, "total_score": 55},
            }

            outline = Outline(
                project_id=pid,
                mode="aligned",
                tree=old_tree,
                score_mapping={},
                reviewed=True,
            )
            db.add(outline)
            await db.flush()

            ch1 = Chapter(
                project_id=pid,
                outline_id=outline.id,
                title="第一章 技术方案",
                content="这是第一章已完成的详细技术方案正文，包含架构与部署细节。",
                mode="A",
                status="generated",
                word_count=28,
                sort_order=0,
            )
            ch2 = Chapter(
                project_id=pid,
                outline_id=outline.id,
                title="第二章 实施与售后",
                content="这是第二章生成中的半成品内容，尚未收尾。",
                mode="B",
                status="generating",
                word_count=19,
                sort_order=1,
            )
            ch3 = Chapter(
                project_id=pid,
                outline_id=outline.id,
                title="第三章 商务响应",
                content=None,
                mode="A",
                status="pending",
                word_count=0,
                sort_order=2,
            )
            db.add_all([ch1, ch2, ch3])
            await db.flush()

            outline.score_mapping = {
                "SP-001": "node_src_ch1",
                "SP-002": "node_src_ch2",
                "chapters": {
                    str(ch1.id): {
                        "node_id": "node_src_ch1",
                        "title": ch1.title,
                        "chapter_type": "technical",
                        "score_mapping": [{"sp_id": "SP-001", "score": 35}],
                        "target_words": 3000,
                    },
                    str(ch2.id): {
                        "node_id": "node_src_ch2",
                        "title": ch2.title,
                        "chapter_type": "service",
                        "target_words": 2000,
                    },
                    str(ch3.id): {
                        "node_id": "node_src_ch3",
                        "title": ch3.title,
                        "chapter_type": "commercial",
                    },
                },
            }

            cfg = dict(project.config or {})
            cfg["chapter_supplements"] = {
                str(ch1.id): "技术方案补充素材：采用国产化信创底座与双活容灾",
                str(ch3.id): "商务响应补充素材：承诺 7x24 小时驻场响应",
            }
            project.config = cfg
            await db.commit()

            return {
                "project_id": pid,
                "outline_id": str(outline.id),
                "chapter_ids": [str(ch1.id), str(ch2.id), str(ch3.id)],
                "old_node_ids": {"node_src_ch1", "node_src_ch1_1", "node_src_ch1_2", "node_src_ch2", "node_src_ch3"},
            }

    # ── 1. 项目重命名测试 ───────────────────────────────────────────────

    async def test_rename_project_success_config_sync_and_audit(self) -> None:
        seeded = await self._seed_rich_project(self.alice_id, name="旧标段项目A")
        pid = str(seeded["project_id"])

        resp = await self.client.patch(
            f"/api/projects/{pid}",
            headers=self._headers(self.alice_token),
            json={"name": "  智慧城市二期标段B  "},
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        body = resp.json()
        self.assertEqual(body["id"], pid)
        self.assertEqual(body["project_id"], pid)
        self.assertEqual(body["name"], "智慧城市二期标段B")
        self.assertEqual(body["config"]["bid_cover"]["project_name"], "智慧城市二期标段B")
        self.assertEqual(
            body["config"]["export_watermark"]["text"],
            default_watermark_text("智慧城市二期标段B"),
        )

        # 验证数据库已持久化且记录了 project.rename 审计日志
        async with async_session()() as db:
            proj = (await db.execute(select(Project).where(Project.id == pid))).scalar_one()
            self.assertEqual(proj.name, "智慧城市二期标段B")
            audit = (
                await db.execute(
                    select(AuditLog)
                    .where(AuditLog.action == "project.rename", AuditLog.target_id == pid)
                    .order_by(AuditLog.created_at.desc())
                )
            ).scalar_one_or_none()
            self.assertIsNotNone(audit)
            assert audit is not None
            self.assertEqual(audit.category, "project")
            self.assertEqual(audit.target_name, "智慧城市二期标段B")
            self.assertEqual(audit.actor_id, self.alice_id)
            self.assertEqual(audit.detail.get("old_name"), "旧标段项目A")
            self.assertEqual(audit.detail.get("new_name"), "智慧城市二期标段B")

        # 若封面项目名与水印文案已被用户独立自定义，重命名不应覆盖自定义值
        custom_seeded = await self._seed_rich_project(
            self.alice_id,
            name="原项目名C",
            custom_cover_project_name="独立自定义封面名称",
            custom_watermark_text="内部机密禁止外传",
        )
        cpid = str(custom_seeded["project_id"])
        resp2 = await self.client.patch(
            f"/api/projects/{cpid}",
            headers=self._headers(self.alice_token),
            json={"name": "重命名后的项目C"},
        )
        self.assertEqual(resp2.status_code, 200, resp2.text)
        cfg2 = resp2.json()["config"]
        self.assertEqual(cfg2["bid_cover"]["project_name"], "独立自定义封面名称")
        self.assertEqual(cfg2["export_watermark"]["text"], "内部机密禁止外传")

    async def test_rename_project_validation_and_cross_user_permissions(self) -> None:
        seeded = await self._seed_rich_project(self.alice_id, name="权限测试项目")
        pid = str(seeded["project_id"])

        # 空白名 / 缺失名 / 超长名均返回 400
        for bad_payload in ({"name": ""}, {"name": "   \n\t  "}, {}, {"name": "名" * 201}):
            resp = await self.client.patch(
                f"/api/projects/{pid}",
                headers=self._headers(self.alice_token),
                json=bad_payload,
            )
            self.assertEqual(resp.status_code, 400, f"payload={bad_payload} resp={resp.text}")

        # 跨用户无写权限 -> 403
        cross_resp = await self.client.patch(
            f"/api/projects/{pid}",
            headers=self._headers(self.bob_token),
            json={"name": "越权改名"},
        )
        self.assertEqual(cross_resp.status_code, 403, cross_resp.text)

        # 不存在的项目 -> 404
        missing_resp = await self.client.patch(
            "/api/projects/non-existent-project-id",
            headers=self._headers(self.bob_token),
            json={"name": "改名不存在"},
        )
        self.assertEqual(missing_resp.status_code, 404, missing_resp.text)

        # 无项目写/建权限的角色（仅空角色）-> 403
        async with async_session()() as db:
            readonly_role = RBACRole(
                name="viewer_no_write",
                display_name="只读观察者",
                description="无项目写权限",
                is_system=False,
            )
            db.add(readonly_role)
            await db.flush()
            viewer = User(
                email="viewer@d2test.local",
                name="只读成员",
                role="member",
                password_hash=auth_router.hash_password("ViewerPass#2026"),
            )
            db.add(viewer)
            await db.flush()
            db.add(RBACUserRole(user_id=viewer.id, role_id=readonly_role.id))
            viewer_proj = Project(
                name="只读成员名下项目",
                status=ProjectStatus.CREATED.value,
                user_id=viewer.id,
            )
            db.add(viewer_proj)
            await db.commit()
            viewer_pid = str(viewer_proj.id)

        viewer_token, _ = await self._login("viewer@d2test.local", "ViewerPass#2026")
        denied_resp = await self.client.patch(
            f"/api/projects/{viewer_pid}",
            headers=self._headers(viewer_token),
            json={"name": "尝试改名"},
        )
        self.assertEqual(denied_resp.status_code, 403, denied_resp.text)

        # 管理员具备 admin.projects.manage，可合法跨用户重命名
        admin_resp = await self.client.patch(
            f"/api/projects/{pid}",
            headers=self._headers(self.admin_token),
            json={"name": "管理员协助规范命名"},
        )
        self.assertEqual(admin_resp.status_code, 200, admin_resp.text)
        self.assertEqual(admin_resp.json()["name"], "管理员协助规范命名")

    # ── 2. 历史项目一键克隆复用测试 ─────────────────────────────────────

    async def test_clone_project_outline_skeleton_only_without_tender_leak(self) -> None:
        seeded = await self._seed_rich_project(self.alice_id, name="智慧政务一期项目")
        src_pid = str(seeded["project_id"])
        old_chapter_ids = set(seeded["chapter_ids"])  # type: ignore[arg-type]
        old_node_ids = set(seeded["old_node_ids"])  # type: ignore[arg-type]

        # 默认仅克隆大纲与空白 pending 章节骨架，默认名 `{原名} - 副本`
        resp = await self.client.post(
            f"/api/projects/{src_pid}/clone",
            headers=self._headers(self.alice_token),
            json={},
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        data = resp.json()
        new_pid = data["id"]
        self.assertNotEqual(new_pid, src_pid)
        self.assertEqual(data["project_id"], new_pid)
        self.assertEqual(data["name"], "智慧政务一期项目 - 副本")
        self.assertEqual(data["status"], ProjectStatus.OUTLINING.value)
        self.assertEqual(data["cloned_chapters_count"], 3)
        self.assertEqual(data["cloned_content_chapters_count"], 0)
        self.assertEqual(data["cloned_supplements_count"], 0)

        # workflow 校验：有大纲与 3 个空白章节、无招标文件/无解读、不可导出
        wf = data["workflow"]
        self.assertFalse(wf["has_tender_doc"])
        self.assertFalse(wf["has_parsed_doc"])
        self.assertFalse(wf["interpret_completed"])
        self.assertTrue(wf["has_outline"])
        self.assertEqual(wf["total_chapters"], 3)
        self.assertEqual(wf["generated_chapters"], 0)
        self.assertTrue(wf["can_enter_generate"])
        self.assertFalse(wf["can_enter_export"])

        async with async_session()() as db:
            new_proj = (await db.execute(select(Project).where(Project.id == new_pid))).scalar_one()
            self.assertIsNone(new_proj.tender_doc_id)

            # 复用配置齐全，旧招标与审查痕迹及 chapter_supplements 未串入
            cfg = new_proj.config
            self.assertEqual(cfg.get("company_profile_id"), "profile-star-001")
            self.assertEqual(cfg.get("export_template"), "政府采购通用模板")
            self.assertEqual(cfg.get("bid_cover", {}).get("bidder_name"), "星河数智有限公司")
            self.assertEqual(cfg.get("bid_cover", {}).get("project_name"), "智慧政务一期项目 - 副本")
            self.assertEqual(
                cfg.get("export_watermark", {}).get("text"),
                default_watermark_text("智慧政务一期项目 - 副本"),
            )
            for forbidden_key in (
                "tender_version",
                "tender_version_seq",
                "analysis_history",
                "tender_qa_history",
                "selfcheck_manual_confirmed",
                "status_before_archive",
                "chapter_supplements",
            ):
                self.assertNotIn(forbidden_key, cfg)

            # 绝不复制 Document / Analysis / CheckReport
            docs = (await db.execute(select(Document).where(Document.project_id == new_pid))).scalars().all()
            analyses = (await db.execute(select(Analysis).where(Analysis.project_id == new_pid))).scalars().all()
            reports = (await db.execute(select(CheckReport).where(CheckReport.project_id == new_pid))).scalars().all()
            self.assertEqual(len(docs), 0)
            self.assertEqual(len(analyses), 0)
            self.assertEqual(len(reports), 0)

            # 大纲节点全量全新生成 ID，无旧评分矩阵/条款映射串入
            new_outline = (await db.execute(select(Outline).where(Outline.project_id == new_pid))).scalar_one()
            self.assertFalse(new_outline.reviewed)
            self.assertNotIn("score_mapping", new_outline.tree)
            self.assertNotIn("coverage", new_outline.tree)
            tree_chapters = new_outline.tree["chapters"]
            self.assertEqual(len(tree_chapters), 3)
            self.assertEqual(len(tree_chapters[0]["children"]), 2)
            new_node_ids = _collect_all_tree_node_ids(tree_chapters)
            self.assertEqual(len(new_node_ids), 5)
            self.assertTrue(new_node_ids.isdisjoint(old_node_ids))

            tree_keys = _collect_all_tree_keys(tree_chapters)
            self.assertNotIn("score_mapping", tree_keys)
            self.assertNotIn("req_mapping", tree_keys)

            # 章节全为全新 chapter_id 与空白 pending 状态，score_mapping 仅含全新 chapters 映射
            new_chapters = list(
                (
                    await db.execute(
                        select(Chapter)
                        .where(Chapter.project_id == new_pid)
                        .order_by(Chapter.sort_order.asc())
                    )
                )
                .scalars()
                .all()
            )
            self.assertEqual(len(new_chapters), 3)
            new_chapter_ids = {str(ch.id) for ch in new_chapters}
            self.assertTrue(new_chapter_ids.isdisjoint(old_chapter_ids))
            for ch in new_chapters:
                self.assertEqual(ch.status, "pending")
                self.assertIsNone(ch.content)
                self.assertEqual(ch.word_count, 0)

            self.assertEqual(set(new_outline.score_mapping.keys()), {"chapters"})
            ch_map = new_outline.score_mapping["chapters"]
            self.assertEqual(set(ch_map.keys()), new_chapter_ids)
            for idx, ch in enumerate(new_chapters):
                meta = ch_map[str(ch.id)]
                self.assertEqual(meta["node_id"], tree_chapters[idx]["id"])
                self.assertNotIn("score_mapping", meta)
                self.assertNotIn("req_mapping", meta)

            # 审计日志记录 project.clone
            audit = (
                await db.execute(
                    select(AuditLog).where(
                        AuditLog.action == "project.clone",
                        AuditLog.target_id == new_pid,
                    )
                )
            ).scalar_one_or_none()
            self.assertIsNotNone(audit)
            assert audit is not None
            self.assertEqual(audit.detail.get("source_project_id"), src_pid)
            self.assertFalse(audit.detail.get("include_chapter_content"))

    async def test_clone_with_content_supplements_and_source_mutation_delete_isolation(self) -> None:
        seeded = await self._seed_rich_project(self.alice_id, name="高速公路机电一标")
        src_pid = str(seeded["project_id"])
        old_ch1_id, old_ch2_id, old_ch3_id = seeded["chapter_ids"]  # type: ignore[misc]
        old_chapter_ids = {old_ch1_id, old_ch2_id, old_ch3_id}

        resp = await self.client.post(
            f"/api/projects/{src_pid}/clone",
            headers=self._headers(self.alice_token),
            json={
                "name": "高速公路机电二标",
                "include_outline": True,
                "include_chapter_content": True,
            },
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        data = resp.json()
        new_pid = data["id"]
        self.assertEqual(data["name"], "高速公路机电二标")
        self.assertEqual(data["status"], ProjectStatus.GENERATING.value)
        self.assertEqual(data["cloned_chapters_count"], 3)
        self.assertEqual(data["cloned_content_chapters_count"], 2)
        self.assertEqual(data["cloned_supplements_count"], 2)
        self.assertEqual(data["workflow"]["generated_chapters"], 1)
        self.assertEqual(data["workflow"]["partial_chapters"], 1)
        self.assertTrue(data["workflow"]["can_enter_export"])

        async with async_session()() as db:
            new_proj = (await db.execute(select(Project).where(Project.id == new_pid))).scalar_one()
            new_chapters = list(
                (
                    await db.execute(
                        select(Chapter)
                        .where(Chapter.project_id == new_pid)
                        .order_by(Chapter.sort_order.asc())
                    )
                )
                .scalars()
                .all()
            )
            new_ch1, new_ch2, new_ch3 = new_chapters
            self.assertEqual(new_ch1.status, "generated")
            self.assertIn("详细技术方案正文", new_ch1.content or "")
            # 原项目处于 generating 的章节在克隆体降级为 partial，避免假装运行中
            self.assertEqual(new_ch2.status, "partial")
            self.assertIn("半成品内容", new_ch2.content or "")
            self.assertEqual(new_ch3.status, "pending")
            self.assertIsNone(new_ch3.content)

            # chapter_supplements 已完整重映射至新 chapter_id，绝不残留旧 chapter_id
            sups = new_proj.config.get("chapter_supplements") or {}
            self.assertEqual(set(sups.keys()), {str(new_ch1.id), str(new_ch3.id)})
            self.assertTrue(set(sups.keys()).isdisjoint(old_chapter_ids))
            self.assertIn("国产化信创底座", sups[str(new_ch1.id)])
            self.assertIn("7x24 小时驻场响应", sups[str(new_ch3.id)])

            # 原项目修改正文、补充素材与配置，验证对克隆项目零影响
            src_proj = (await db.execute(select(Project).where(Project.id == src_pid))).scalar_one()
            src_ch1 = (await db.execute(select(Chapter).where(Chapter.id == old_ch1_id))).scalar_one()
            src_ch1.content = "原项目已被彻底改写"
            src_cfg = dict(src_proj.config or {})
            src_cfg["export_template"] = "被改掉的模板"
            src_cfg["chapter_supplements"] = {old_ch1_id: "被改掉的旧补充素材"}
            src_proj.config = src_cfg
            await db.commit()

        # 删除原项目（用管理员删或给删权限），验证克隆项目全部记录完好无损
        del_resp = await self.client.delete(
            f"/api/projects/{src_pid}",
            headers=self._headers(self.admin_token),
        )
        self.assertEqual(del_resp.status_code, 200, del_resp.text)

        get_clone_resp = await self.client.get(
            f"/api/projects/{new_pid}",
            headers=self._headers(self.alice_token),
        )
        self.assertEqual(get_clone_resp.status_code, 200, get_clone_resp.text)
        clone_detail = get_clone_resp.json()
        self.assertEqual(clone_detail["name"], "高速公路机电二标")
        self.assertEqual(clone_detail["config"]["export_template"], "政府采购通用模板")
        self.assertEqual(clone_detail["workflow"]["generated_chapters"], 1)

        async with async_session()() as db:
            surviving_chapters = list(
                (
                    await db.execute(
                        select(Chapter)
                        .where(Chapter.project_id == new_pid)
                        .order_by(Chapter.sort_order.asc())
                    )
                )
                .scalars()
                .all()
            )
            self.assertEqual(len(surviving_chapters), 3)
            self.assertIn("详细技术方案正文", surviving_chapters[0].content or "")
            surviving_proj = (await db.execute(select(Project).where(Project.id == new_pid))).scalar_one()
            surviving_sups = surviving_proj.config.get("chapter_supplements") or {}
            self.assertIn("国产化信创底座", surviving_sups[str(surviving_chapters[0].id)])

    async def test_clone_without_outline_and_cross_user_denied(self) -> None:
        seeded = await self._seed_rich_project(self.alice_id, name="仅复用配置源项目")
        src_pid = str(seeded["project_id"])

        # 跨用户无读权限 -> 403；不存在项目 -> 404
        forbidden = await self.client.post(
            f"/api/projects/{src_pid}/clone",
            headers=self._headers(self.bob_token),
            json={"name": "越权克隆"},
        )
        self.assertEqual(forbidden.status_code, 403, forbidden.text)

        not_found = await self.client.post(
            "/api/projects/not-exists-id/clone",
            headers=self._headers(self.alice_token),
            json={"name": "克隆不存在"},
        )
        self.assertEqual(not_found.status_code, 404, not_found.text)

        # include_outline=False 时仅复用项目级配置，不复制大纲与章节
        resp = await self.client.post(
            f"/api/projects/{src_pid}/clone",
            headers=self._headers(self.alice_token),
            json={
                "name": "全新空壳复用项目",
                "include_outline": False,
                "include_chapter_content": True,
            },
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        body = resp.json()
        new_pid = body["id"]
        self.assertEqual(body["status"], ProjectStatus.CREATED.value)
        self.assertEqual(body["cloned_chapters_count"], 0)
        self.assertEqual(body["config"]["company_profile_id"], "profile-star-001")
        self.assertEqual(body["config"]["export_template"], "政府采购通用模板")
        self.assertNotIn("chapter_supplements", body["config"])

        async with async_session()() as db:
            outline = (await db.execute(select(Outline).where(Outline.project_id == new_pid))).scalar_one_or_none()
            chapters = (await db.execute(select(Chapter).where(Chapter.project_id == new_pid))).scalars().all()
            self.assertIsNone(outline)
            self.assertEqual(len(chapters), 0)

    # ── 3. project_ops.build_projects_workflow 分块查询与章节完成口径 ────

    async def test_build_projects_workflow_chunks_over_1000_ids_on_sqlite(self) -> None:
        total_projects = 1105
        project_ids: list[str] = []

        async with async_session()() as db:
            batch = [
                Project(
                    name=f"分块压测项目-{i:04d}",
                    status=ProjectStatus.CREATED.value,
                    user_id=self.alice_id,
                )
                for i in range(total_projects)
            ]
            db.add_all(batch)
            await db.flush()
            project_ids = [str(p.id) for p in batch]

            # 在第 1 批（0）、第 2 批（550）、第 3 批（1104）各挂真实业务数据，验证每个分块都被准确聚合
            probe_first = project_ids[0]
            probe_mid = project_ids[550]
            probe_last = project_ids[-1]

            db.add(
                Document(
                    project_id=probe_first,
                    type=DocumentType.TENDER.value,
                    file_path="/tmp/chunk1.txt",
                    original_name="chunk1.txt",
                    parsed_content="已解析招标文本",
                )
            )
            db.add(
                Outline(
                    project_id=probe_mid,
                    mode="aligned",
                    tree={"chapters": [{"id": "n_mid", "title": "中段章节", "level": 1}]},
                )
            )
            db.add(
                Chapter(
                    project_id=probe_mid,
                    title="中段章节",
                    content="中段已完成正文",
                    status="generated",
                    word_count=7,
                    sort_order=0,
                )
            )
            db.add(
                Chapter(
                    project_id=probe_last,
                    title="末段已完成章节",
                    content="末段正文内容",
                    status="completed",
                    word_count=6,
                    sort_order=0,
                )
            )
            await db.commit()

            # 一次性传入 1105 个 project_id（超过 SQLite 999 变量上限），必须稳定分块不报错
            wf_map = await build_projects_workflow(db, project_ids)
            self.assertEqual(len(wf_map), total_projects)

            self.assertTrue(wf_map[probe_first]["has_tender_doc"])
            self.assertTrue(wf_map[probe_first]["has_parsed_doc"])
            self.assertFalse(wf_map[probe_first]["can_enter_export"])

            self.assertTrue(wf_map[probe_mid]["has_outline"])
            self.assertEqual(wf_map[probe_mid]["generated_chapters"], 1)
            self.assertTrue(wf_map[probe_mid]["can_enter_export"])

            self.assertEqual(wf_map[probe_last]["generated_chapters"], 1)
            self.assertTrue(wf_map[probe_last]["can_enter_export"])

    async def test_build_projects_workflow_aligns_generated_chapters_with_completed_statuses(self) -> None:
        self.assertEqual(COMPLETED_CHAPTER_STATUSES, frozenset({"generated", "done", "completed"}))

        async with async_session()() as db:
            proj_unready = Project(
                name="仅残留失败与半章项目",
                status=ProjectStatus.GENERATING.value,
                user_id=self.alice_id,
            )
            proj_ready = Project(
                name="含三种完成态章节项目",
                status=ProjectStatus.GENERATING.value,
                user_id=self.alice_id,
            )
            db.add_all([proj_unready, proj_ready])
            await db.flush()

            unready_chapters = [
                Chapter(
                    project_id=proj_unready.id,
                    title="失败残留正文",
                    content="上一次生成失败但仍残留在库中的旧文本",
                    status="failed",
                    sort_order=0,
                ),
                Chapter(
                    project_id=proj_unready.id,
                    title="生成中残留正文",
                    content="正在重新生成中的旧正文",
                    status="generating",
                    sort_order=1,
                ),
                Chapter(
                    project_id=proj_unready.id,
                    title="半章草稿",
                    content="中断保存的半章草稿内容",
                    status="partial",
                    sort_order=2,
                ),
                Chapter(
                    project_id=proj_unready.id,
                    title="待生成脏正文",
                    content="pending 状态残留文本",
                    status="pending",
                    sort_order=3,
                ),
                Chapter(
                    project_id=proj_unready.id,
                    title="已完成但全空白",
                    content="   \r\n\t\u3000  ",
                    status="generated",
                    sort_order=4,
                ),
            ]
            ready_chapters = [
                Chapter(
                    project_id=proj_ready.id,
                    title="generated 章节",
                    content="有效正文1",
                    status="generated",
                    sort_order=0,
                ),
                Chapter(
                    project_id=proj_ready.id,
                    title="done 章节",
                    content="有效正文2",
                    status="done",
                    sort_order=1,
                ),
                Chapter(
                    project_id=proj_ready.id,
                    title="completed 章节",
                    content="有效正文3",
                    status="completed",
                    sort_order=2,
                ),
                Chapter(
                    project_id=proj_ready.id,
                    title="failed 章节",
                    content="失败旧正文不应计入已完成",
                    status="failed",
                    sort_order=3,
                ),
            ]
            db.add_all(unready_chapters + ready_chapters)
            await db.commit()

            wf_map = await build_projects_workflow(db, [str(proj_unready.id), str(proj_ready.id)])

            wf_unready = wf_map[str(proj_unready.id)]
            readiness_unready = evaluate_chapters_export_readiness(unready_chapters)
            self.assertEqual(wf_unready["total_chapters"], 5)
            self.assertEqual(wf_unready["generated_chapters"], 0)
            self.assertEqual(wf_unready["generated_chapters"], readiness_unready["completed_chapters"])
            self.assertEqual(wf_unready["partial_chapters"], 1)
            self.assertFalse(wf_unready["can_enter_export"])

            wf_ready = wf_map[str(proj_ready.id)]
            readiness_ready = evaluate_chapters_export_readiness(ready_chapters)
            self.assertEqual(wf_ready["total_chapters"], 4)
            self.assertEqual(wf_ready["generated_chapters"], 3)
            self.assertEqual(wf_ready["generated_chapters"], readiness_ready["completed_chapters"])
            self.assertEqual(wf_ready["partial_chapters"], 0)
            self.assertTrue(wf_ready["can_enter_export"])


if __name__ == "__main__":
    unittest.main()
