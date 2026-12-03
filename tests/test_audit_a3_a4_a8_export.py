"""A3、A4、A8 审计修复回归测试（导出完整性与草稿隔离、暗标产物防泄密门禁、分册缺件与批次隔离）。

覆盖范围：
- A3：完整/半章 partial/空白 pending 三章场景 -> 预检返回 1/3 与 2 处未就绪明细；DOCX/PDF/分册/ZIP/异步任务正式导出全拦截；
      显式 is_draft=true 草稿导出成功且文件名/元数据/文档内容均带草稿标识，项目 status 绝不推进为 completed；
      _reconcile_project_status_strict 在章节回退为 partial 或清空时同步回退 completed 状态。
- A4：暗标正文中含合成企业全称（“星瀚智联科技股份有限公司”）-> 预检定位命中且 export_version 在预检与导出间一致；
      DOCX/PDF/分册/ZIP/异步任务正式暗标导出全阻断并销毁未放行文件；同时验证底层 docx 嵌套表/页眉/属性/XML 与 PDF 产物扫描器；
      清除企业全称后 export_version 更新、旧版本被 409 拒绝、重新导出 4 种产物并逐一解析文件断言零残留。
- A8：2 册中第 2 册 PDF 转换失败 -> API 返回 all_completed=False、status="partial"、每册 actual_formats/missing_formats/pdf_status/pdf_error、
      顶层 missing_items 与 warnings、独立 export_id 与 download_url；验证 ExportPage.tsx 部分完成渲染逻辑；
      修改正文并恢复 PDF 后二次导出 -> 新旧 export_id 不同，且请求首次 download_url 仍原样返回首次 ZIP 内容。
"""
from __future__ import annotations

import asyncio
import io
import os
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch
from urllib.parse import unquote

import httpx
import pymupdf
from docx import Document

from core.settings import get_settings, reset_settings
from core.skill_engine.base import SkillResult
from core.task_manager import TaskManager, TaskStatus
from services.company_vault import (
    scan_docx_file_for_dark_bid_leaks,
    scan_pdf_file_for_dark_bid_leaks,
    scan_zip_file_for_dark_bid_leaks,
)
from services.database import async_session, close_db, init_db
from services.format.skills.pdf_export_skill import PdfExportSkill
from services.main import app
from services.models import Chapter, Project, User
from services.routers import auth as auth_router
from services.routers.generate import (
    _mark_project_completed_on_export,
    _reconcile_project_status_strict,
)
from services.routers.rbac import seed_rbac_defaults


def _extract_docx_all_visible_and_xml_text(docx_bytes: bytes) -> str:
    """提取 .docx 段落、表格（含嵌套表）、页眉页脚、core_properties 与全部 XML 文本。"""
    doc = Document(io.BytesIO(docx_bytes))
    parts: list[str] = [p.text for p in doc.paragraphs]

    def _walk_table(tbl) -> None:
        for row in tbl.rows:
            for cell in row.cells:
                parts.append(cell.text)
                for nested in cell.tables:
                    _walk_table(nested)

    for tbl in doc.tables:
        _walk_table(tbl)

    for sec in doc.sections:
        for hf in (
            sec.header,
            sec.first_page_header,
            sec.even_page_header,
            sec.footer,
            sec.first_page_footer,
            sec.even_page_footer,
        ):
            if hf is None:
                continue
            for p in hf.paragraphs:
                parts.append(p.text)
            for t in hf.tables:
                _walk_table(t)

    cp = doc.core_properties
    for attr in ("author", "last_modified_by", "title", "subject", "keywords", "comments", "category"):
        val = getattr(cp, attr, "")
        if val:
            parts.append(str(val))

    with zipfile.ZipFile(io.BytesIO(docx_bytes), "r") as zf:
        for name in zf.namelist():
            if name.lower().endswith(".xml"):
                parts.append(zf.read(name).decode("utf-8", errors="ignore"))

    return "\n".join(parts)


def _extract_pdf_all_text_and_meta(pdf_bytes: bytes) -> str:
    """提取 PDF 每页正文、书签与全部元数据文本。"""
    doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    try:
        parts: list[str] = []
        for k, v in (doc.metadata or {}).items():
            if v:
                parts.append(f"{k}:{v}")
        for item in doc.get_toc() or []:
            if len(item) > 1 and item[1]:
                parts.append(str(item[1]))
        for idx in range(doc.page_count):
            parts.append(doc[idx].get_text("text") or "")
        return "\n".join(parts)
    finally:
        doc.close()


def _create_fast_pdf_from_docx(docx_path: str, output_dir: str, *, strip_metadata: bool = False) -> Path:
    """将 .docx 段落与表格文本确定性渲染为真实可读 PDF（避免测试依赖 LibreOffice，稳定高速且保留全部正文文本）。"""
    out_dir = Path(output_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    pdf_path = out_dir / (Path(docx_path).stem + ".pdf")

    wdoc = Document(docx_path)
    lines: list[str] = []
    for sec in wdoc.sections:
        for p in sec.header.paragraphs:
            if p.text.strip():
                lines.append(p.text.strip())
    for p in wdoc.paragraphs:
        if p.text.strip():
            lines.append(p.text.strip())
    for tbl in wdoc.tables:
        for row in tbl.rows:
            row_txt = " | ".join(c.text.strip() for c in row.cells if c.text.strip())
            if row_txt:
                lines.append(row_txt)

    pdoc = pymupdf.open()
    page = pdoc.new_page(width=595, height=842)
    font = pymupdf.Font("china-ss")
    y = 48.0
    for ln in lines or ["空文档"]:
        if y > 790.0:
            page = pdoc.new_page(width=595, height=842)
            y = 48.0
        tw = pymupdf.TextWriter(page.rect)
        tw.append((42.0, y), ln[:90], font=font, fontsize=10.5)
        tw.write_text(page, color=(0, 0, 0))
        y += 16.0
    if strip_metadata:
        pdoc.set_metadata({})
    pdoc.save(str(pdf_path))
    pdoc.close()
    return pdf_path


class AuditA3A4A8ExportTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self._orig_env = os.environ.copy()
        self._tmp_dir = tempfile.TemporaryDirectory()
        self._root = Path(self._tmp_dir.name)

        os.environ["BMP_DEBUG"] = "false"
        os.environ["BMP_DB_TYPE"] = "sqlite"
        os.environ["BMP_DATA_DIR"] = str(self._root)
        os.environ["BMP_SQLITE_PATH"] = str(self._root / "test_audit_export.db")
        os.environ["BMP_AUTH_ENABLED"] = "false"
        os.environ["BMP_ADMIN_EMAIL"] = "admin@audit-export.test"
        os.environ["BMP_ADMIN_PASSWORD"] = "AdminStrong#2026"
        os.environ["BMP_DISABLE_NEWS_SCHEDULER"] = "1"

        await close_db()
        reset_settings()
        auth_router.reset_login_rate_limits()
        await init_db()
        async with async_session()() as db:
            await seed_rbac_defaults(db)

        transport = httpx.ASGITransport(app=app)
        self.client = httpx.AsyncClient(transport=transport, base_url="http://testserver")

    async def asyncTearDown(self) -> None:
        await self.client.aclose()
        await close_db()
        os.environ.clear()
        os.environ.update(self._orig_env)
        reset_settings()
        auth_router.reset_login_rate_limits()
        self._tmp_dir.cleanup()

    async def _create_project_with_chapters(
        self,
        name: str,
        chapter_specs: list[dict],
        *,
        project_status: str = "generating",
        config: dict | None = None,
    ) -> tuple[str, list[str]]:
        async with async_session()() as db:
            from sqlalchemy import select

            user = (await db.execute(select(User).limit(1))).scalar_one()
            proj = Project(
                user_id=user.id,
                name=name,
                status=project_status,
                config=dict(config or {}),
            )
            db.add(proj)
            await db.flush()
            ch_ids: list[str] = []
            for idx, spec in enumerate(chapter_specs):
                content = spec.get("content", "")
                ch = Chapter(
                    project_id=proj.id,
                    title=spec["title"],
                    content=content,
                    mode=spec.get("mode", "A"),
                    status=spec.get("status", "generated"),
                    word_count=len((content or "").strip()),
                    sort_order=idx,
                )
                db.add(ch)
                await db.flush()
                ch_ids.append(str(ch.id))
            await db.commit()
            return str(proj.id), ch_ids

    async def _get_project_status(self, project_id: str) -> str:
        async with async_session()() as db:
            from sqlalchemy import select

            proj = (await db.execute(select(Project).where(Project.id == project_id))).scalar_one()
            return str(proj.status)

    def _patch_fast_pdf_conversion(self):
        """将 PdfExportSkill._convert_to_pdf 替换为基于真实 docx 内容的高速 PyMuPDF 渲染，保留真实暗标扫描门禁。"""
        async def _fake_convert(skill_self, input_path, output_dir, template, prefer_engine, docx_bookmarks):
            strip = template == "技术标暗标"
            out_pdf = _create_fast_pdf_from_docx(input_path, output_dir, strip_metadata=strip)
            return {"success": True, "output_path": str(out_pdf), "method": "mock_pymupdf", "warnings": []}

        return patch.object(PdfExportSkill, "_convert_to_pdf", new=_fake_convert)

    # ── A3：缺章或半章能进正式稿，还会把项目标成完成 ───────────────────

    async def test_a3_incomplete_or_partial_chapters_blocked_and_draft_export_isolated(self) -> None:
        project_id, ch_ids = await self._create_project_with_chapters(
            "政务大数据平台投标项目",
            [
                {
                    "title": "第一章 总体架构方案",
                    "content": "一、架构原则\n本项目采用分布式高可用微服务架构，全面满足政务业务连续性要求。",
                    "status": "generated",
                },
                {
                    "title": "第二章 实施部署计划",
                    "content": "一、阶段安排\n本章节在流式输出途中网络中断，仅保存了半截正文内容...",
                    "status": "partial",
                },
                {
                    "title": "第三章 售后服务保障",
                    "content": "",
                    "status": "pending",
                },
            ],
            project_status="generating",
        )

        # 1. 预检接口与章节状态接口准确显示完整度 1/3 并列出 2 处未就绪章节
        r_get = await self.client.get(f"/api/generate/{project_id}/export/readiness")
        self.assertEqual(r_get.status_code, 200, r_get.text)
        rep = r_get.json()
        self.assertEqual(rep["completed_chapters"], 1)
        self.assertEqual(rep["total_chapters"], 3)
        self.assertEqual(rep["progress_ratio"], "1/3")
        self.assertFalse(rep["can_formal_export"])
        self.assertTrue(rep["can_draft_export"])
        self.assertEqual(len(rep["unready_chapters"]), 2)

        unready_by_id = {u["chapter_id"]: u for u in rep["unready_chapters"]}
        self.assertIn(ch_ids[1], unready_by_id)
        self.assertEqual(unready_by_id[ch_ids[1]]["status"], "partial")
        self.assertIn("partial", unready_by_id[ch_ids[1]]["reason"])
        self.assertIn(ch_ids[2], unready_by_id)
        self.assertEqual(unready_by_id[ch_ids[2]]["status"], "pending")
        self.assertFalse(unready_by_id[ch_ids[2]]["has_content"])

        r_ch = await self.client.get(f"/api/generate/{project_id}/chapters")
        self.assertEqual(r_ch.status_code, 200)
        self.assertEqual(r_ch.json()["progress_ratio"], "1/3")
        self.assertFalse(r_ch.json()["can_formal_export"])

        # 2. 默认正式导出（is_draft=False）在 DOCX、PDF、分册、ZIP 及异步任务五个入口全部拒绝
        with self._patch_fast_pdf_conversion():
            r_docx = await self.client.get(
                f"/api/generate/{project_id}/export/docx",
                params={"template": "通用标准标书"},
            )
            self.assertEqual(r_docx.status_code, 400, r_docx.text)
            self.assertEqual(r_docx.json()["code"], "EXPORT_CHAPTERS_UNREADY")
            self.assertEqual(r_docx.json()["progress_ratio"], "1/3")
            self.assertEqual(len(r_docx.json()["unready_chapters"]), 2)

            r_pdf = await self.client.get(
                f"/api/generate/{project_id}/export/pdf",
                params={"template": "通用标准标书"},
            )
            self.assertEqual(r_pdf.status_code, 400, r_pdf.text)
            self.assertEqual(r_pdf.json()["code"], "EXPORT_CHAPTERS_UNREADY")

            r_vol = await self.client.post(
                f"/api/format/export-volumes/{project_id}",
                json={"template": "通用标准标书", "include_pdf": True},
            )
            self.assertEqual(r_vol.status_code, 400, r_vol.text)
            self.assertEqual(r_vol.json()["code"], "EXPORT_CHAPTERS_UNREADY")
            self.assertEqual(len(r_vol.json()["unready_chapters"]), 2)

            r_pkg_get = await self.client.get(
                f"/api/generate/{project_id}/export/package",
                params={"template": "通用标准标书", "include_pdf": "true"},
            )
            self.assertEqual(r_pkg_get.status_code, 400, r_pkg_get.text)
            self.assertEqual(r_pkg_get.json()["code"], "EXPORT_CHAPTERS_UNREADY")

            r_pkg_post = await self.client.post(
                f"/api/format/package/{project_id}",
                json={"template": "通用标准标书", "include_pdf": True, "split_volumes": False},
            )
            self.assertEqual(r_pkg_post.status_code, 400, r_pkg_post.text)
            self.assertEqual(r_pkg_post.json()["code"], "EXPORT_CHAPTERS_UNREADY")

            r_task = await self.client.post(
                f"/api/generate/{project_id}/export-task/docx",
                json={"template": "通用标准标书"},
            )
            self.assertEqual(r_task.status_code, 400, r_task.text)
            self.assertEqual(r_task.json()["code"], "EXPORT_CHAPTERS_UNREADY")

            # 项目状态未被推进成 completed
            self.assertEqual(await self._get_project_status(project_id), "generating")

            # 3. 显式草稿导出（is_draft=True）在 DOCX、PDF、分册、ZIP、异步任务均成功，且带草稿标识且不标成 completed
            d_docx = await self.client.get(
                f"/api/generate/{project_id}/export/docx",
                params={"template": "通用标准标书", "is_draft": "true"},
            )
            self.assertEqual(d_docx.status_code, 200, d_docx.text)
            self.assertEqual(d_docx.headers.get("x-export-is-draft"), "true")
            cd_docx = unquote(d_docx.headers.get("content-disposition", ""))
            self.assertIn("草稿", cd_docx)
            docx_text = _extract_docx_all_visible_and_xml_text(d_docx.content)
            self.assertIn("草稿", docx_text)
            self.assertIn("严禁正式投递", docx_text)
            self.assertEqual(await self._get_project_status(project_id), "generating")

            d_pdf = await self.client.get(
                f"/api/generate/{project_id}/export/pdf",
                params={"template": "通用标准标书", "is_draft": "true"},
            )
            self.assertEqual(d_pdf.status_code, 200, d_pdf.text)
            self.assertEqual(d_pdf.headers.get("x-export-is-draft"), "true")
            self.assertIn("草稿", unquote(d_pdf.headers.get("content-disposition", "")))
            pdf_text = _extract_pdf_all_text_and_meta(d_pdf.content)
            self.assertIn("草稿", pdf_text)
            self.assertEqual(await self._get_project_status(project_id), "generating")

            d_vol = await self.client.post(
                f"/api/format/export-volumes/{project_id}",
                json={"template": "通用标准标书", "include_pdf": True, "is_draft": True},
            )
            self.assertEqual(d_vol.status_code, 200, d_vol.text)
            d_vol_data = d_vol.json()
            self.assertTrue(d_vol_data["is_draft"])
            self.assertIn("草稿", d_vol_data["zip_filename"])
            self.assertEqual(len(d_vol_data["volumes"]), 2)  # 仅包含有正文的 2 章
            for v in d_vol_data["volumes"]:
                self.assertIn("草稿", v["filename"])
            self.assertEqual(await self._get_project_status(project_id), "generating")

            d_pkg = await self.client.get(
                f"/api/generate/{project_id}/export/package",
                params={"template": "通用标准标书", "include_pdf": "true", "is_draft": "true"},
            )
            self.assertEqual(d_pkg.status_code, 200, d_pkg.text)
            self.assertEqual(d_pkg.headers.get("x-export-is-draft"), "true")
            self.assertIn("草稿", unquote(d_pkg.headers.get("content-disposition", "")))
            with zipfile.ZipFile(io.BytesIO(d_pkg.content), "r") as zf:
                names = zf.namelist()
                self.assertTrue(all("草稿" in n for n in names))
            self.assertEqual(await self._get_project_status(project_id), "generating")

            # 异步任务草稿导出亦不推进 completed
            d_task = await self.client.post(
                f"/api/generate/{project_id}/export-task/docx",
                json={"template": "通用标准标书", "is_draft": True},
            )
            self.assertEqual(d_task.status_code, 200, d_task.text)
            task_id = d_task.json()["task_id"]
            tm = TaskManager.instance()
            for _ in range(100):
                t = tm.get_task(task_id)
                if t and t.status in (TaskStatus.COMPLETED, TaskStatus.FAILED, TaskStatus.CANCELLED):
                    break
                await asyncio.sleep(0.05)
            final_t = tm.get_task(task_id)
            self.assertIsNotNone(final_t)
            self.assertEqual(final_t.status, TaskStatus.COMPLETED, final_t.error)
            self.assertTrue(final_t.result["is_draft"])
            self.assertEqual(await self._get_project_status(project_id), "generating")

        # 4. 校验 _mark_project_completed_on_export 与 _reconcile_project_status_strict 防护
        async with async_session()() as db:
            from sqlalchemy import select

            proj = (await db.execute(select(Project).where(Project.id == project_id))).scalar_one()
            marked = await _mark_project_completed_on_export(db, proj, is_draft=False)
            self.assertFalse(marked)
            self.assertEqual(proj.status, "generating")

            # 假设项目原本被标成 completed，但仍有 partial/空章 -> _reconcile_project_status_strict 必须回退
            proj.status = "completed"
            await db.flush()
            await _reconcile_project_status_strict(db, proj)
            await db.commit()
            self.assertEqual(proj.status, "generating")

        # 5. 补全剩余 2 章后正式导出放行且项目状态正确推进为 completed
        for cid, body in (
            (ch_ids[1], "一、实施部署计划\n分三阶段实施，包含环境准备、联调测试与上线切换。"),
            (ch_ids[2], "一、售后服务保障\n提供 7x24 小时响应与 3 年免费维保服务。"),
        ):
            r_save = await self.client.put(
                f"/api/generate/{project_id}/content/{cid}",
                json={"content": body},
            )
            self.assertEqual(r_save.status_code, 200, r_save.text)

        r_ready2 = await self.client.get(f"/api/generate/{project_id}/export/readiness")
        self.assertEqual(r_ready2.json()["progress_ratio"], "3/3")
        self.assertTrue(r_ready2.json()["can_formal_export"])

        ok_docx = await self.client.get(
            f"/api/generate/{project_id}/export/docx",
            params={"template": "通用标准标书"},
        )
        self.assertEqual(ok_docx.status_code, 200, ok_docx.text)
        self.assertEqual(ok_docx.headers.get("x-export-is-draft"), "false")
        self.assertEqual(await self._get_project_status(project_id), "completed")

    async def test_a3_empty_project_and_generating_or_failed_chapters_rejected(self) -> None:
        """空章节项目及含 generating / failed / pending(带正文) 章节的项目均判定为未就绪。"""
        empty_pid, _ = await self._create_project_with_chapters("完全空项目", [], project_status="outlining")
        r_empty = await self.client.get(f"/api/generate/{empty_pid}/export/readiness")
        self.assertEqual(r_empty.status_code, 200)
        self.assertEqual(r_empty.json()["progress_ratio"], "0/0")
        self.assertFalse(r_empty.json()["can_formal_export"])
        self.assertFalse(r_empty.json()["can_draft_export"])

        for is_draft_val in ("false", "true"):
            r_exp = await self.client.get(
                f"/api/generate/{empty_pid}/export/docx",
                params={"is_draft": is_draft_val},
            )
            self.assertEqual(r_exp.status_code, 400)
            self.assertIn("没有已生成正文", r_exp.json()["detail"])

        mixed_pid, _ = await self._create_project_with_chapters(
            "异常状态章节项目",
            [
                {"title": "第一章 已完成", "content": "完整正文内容", "status": "generated"},
                {"title": "第二章 生成中", "content": "正在输出中的正文", "status": "generating"},
                {"title": "第三章 失败章", "content": "失败残留文本", "status": "failed"},
                {"title": "第四章 待生成但有文本", "content": "状态未切换的正文", "status": "pending"},
            ],
        )
        r_mixed = await self.client.get(f"/api/generate/{mixed_pid}/export/readiness")
        self.assertEqual(r_mixed.status_code, 200)
        m_rep = r_mixed.json()
        self.assertEqual(m_rep["progress_ratio"], "1/4")
        self.assertFalse(m_rep["can_formal_export"])
        self.assertEqual(len(m_rep["unready_chapters"]), 3)
        self.assertEqual({u["status"] for u in m_rep["unready_chapters"]}, {"generating", "failed", "pending"})

        r_block = await self.client.get(f"/api/generate/{mixed_pid}/export/docx")
        self.assertEqual(r_block.status_code, 400)
        self.assertEqual(r_block.json()["code"], "EXPORT_CHAPTERS_UNREADY")

    # ── A4：暗标预检能发现企业全称，最终产物强制门禁拦截与零残留验证 ─────

    async def test_a4_dark_bid_identity_leak_blocks_all_exports_and_clean_reexport_verified(self) -> None:
        company_full = "星瀚智联科技股份有限公司"
        company_short = "星瀚智联"
        credit_code = "91110108MA09876543"
        bank_acc = "6222020200012345678"

        r_prof = await self.client.post(
            "/api/company/profiles",
            json={
                "name": company_full,
                "short_name": company_short,
                "credit_code": credit_code,
                "legal_rep_name": "陈志远",
                "authorized_rep_name": "林思雨",
                "phone": "13912345678",
                "bank_account": bank_acc,
            },
        )
        self.assertEqual(r_prof.status_code, 200, r_prof.text)

        project_id, ch_ids = await self._create_project_with_chapters(
            "某市智慧算力中心技术标暗标项目",
            [
                {
                    "title": "第一章 技术架构设计",
                    "content": "{{company.name}}提出分层解耦的云边协同算力调度方案，不涉及任何企业标识。",
                    "status": "generated",
                },
                {
                    "title": "第二章 质量保障措施",
                    "content": f"一、实施经验\n此前{company_full}已在多个省级算力节点落地同类高可用架构。",
                    "status": "generated",
                },
            ],
            config={"export_template": "技术标暗标"},
        )

        # 1. 两个预检接口均精确定位命中，且 export_version 完全一致
        chk_unified = await self.client.post(
            f"/api/generate/{project_id}/export/readiness",
            json={"template": "技术标暗标"},
        )
        self.assertEqual(chk_unified.status_code, 200, chk_unified.text)
        rep1 = chk_unified.json()

        chk_company = await self.client.post(
            f"/api/company/projects/{project_id}/export-check",
            json={"template": "技术标暗标"},
        )
        self.assertEqual(chk_company.status_code, 200, chk_company.text)
        rep2 = chk_company.json()

        self.assertTrue(rep1["is_dark_bid"])
        self.assertFalse(rep1["can_formal_export"])
        self.assertFalse(rep1["can_export_cleanly"])
        self.assertEqual(rep1["export_version"], rep2["export_version"])
        self.assertTrue(rep1["export_version"].startswith("expv1_"))

        leaks = rep1["dark_bid_guard"]["literal_leaks"]
        full_hits = [x for x in leaks if x["matched_text"] == company_full]
        self.assertEqual(len(full_hits), 1)
        self.assertEqual(full_hits[0]["chapter_id"], ch_ids[1])
        self.assertEqual(full_hits[0]["chapter_title"], "第二章 质量保障措施")
        self.assertEqual(full_hits[0]["field_label"], "企业全称")
        self.assertIn("正文第2行", full_hits[0]["location"])

        # 2. DOCX、PDF、分册、ZIP、异步任务正式暗标导出全部被后端阻断并返回精确定位
        with self._patch_fast_pdf_conversion():
            b_docx = await self.client.get(
                f"/api/generate/{project_id}/export/docx",
                params={"template": "技术标暗标"},
            )
            self.assertEqual(b_docx.status_code, 400, b_docx.text)
            self.assertEqual(b_docx.json()["code"], "DARK_BID_IDENTITY_LEAK")
            self.assertEqual(b_docx.json()["export_version"], rep1["export_version"])
            self.assertIn("第二章 质量保障措施", b_docx.json()["detail"])
            self.assertIn(company_full, b_docx.json()["detail"])

            b_pdf = await self.client.get(
                f"/api/generate/{project_id}/export/pdf",
                params={"template": "技术标暗标"},
            )
            self.assertEqual(b_pdf.status_code, 400, b_pdf.text)
            self.assertEqual(b_pdf.json()["code"], "DARK_BID_IDENTITY_LEAK")

            b_vol = await self.client.post(
                f"/api/format/export-volumes/{project_id}",
                json={"template": "技术标暗标", "include_pdf": True},
            )
            self.assertEqual(b_vol.status_code, 400, b_vol.text)
            self.assertEqual(b_vol.json()["code"], "DARK_BID_IDENTITY_LEAK")

            b_pkg_get = await self.client.get(
                f"/api/generate/{project_id}/export/package",
                params={"template": "技术标暗标", "include_pdf": "true"},
            )
            self.assertEqual(b_pkg_get.status_code, 400, b_pkg_get.text)
            self.assertEqual(b_pkg_get.json()["code"], "DARK_BID_IDENTITY_LEAK")

            b_pkg_post = await self.client.post(
                f"/api/format/package/{project_id}",
                json={"template": "技术标暗标", "include_pdf": True, "split_volumes": True},
            )
            self.assertEqual(b_pkg_post.status_code, 400, b_pkg_post.text)
            self.assertEqual(b_pkg_post.json()["code"], "DARK_BID_IDENTITY_LEAK")

            b_task = await self.client.post(
                f"/api/generate/{project_id}/export-task/docx",
                json={"template": "技术标暗标"},
            )
            self.assertEqual(b_task.status_code, 400, b_task.text)
            self.assertEqual(b_task.json()["code"], "DARK_BID_IDENTITY_LEAK")

            # 被阻断后导出目录下严禁残留未放行文件
            proj_exp_dir = get_settings().get_exports_dir() / project_id
            remaining = [p for p in proj_exp_dir.rglob("*") if p.is_file()] if proj_exp_dir.exists() else []
            self.assertEqual(remaining, [])

        # 3. 修正正文去掉企业全称后 -> export_version 变更，旧版本被 409 拒绝，重新导出全部通过且产物逐一验证零泄露
        stale_version = rep1["export_version"]
        r_fix = await self.client.put(
            f"/api/generate/{project_id}/content/{ch_ids[1]}",
            json={"content": "一、实施经验\n此前投标人已在多个省级算力节点落地同类高可用架构。"},
        )
        self.assertEqual(r_fix.status_code, 200, r_fix.text)

        chk_clean = await self.client.post(
            f"/api/generate/{project_id}/export/readiness",
            json={"template": "技术标暗标"},
        )
        clean_rep = chk_clean.json()
        self.assertTrue(clean_rep["can_formal_export"])
        self.assertEqual(clean_rep["dark_bid_guard"]["literal_leaks"], [])
        self.assertNotEqual(clean_rep["export_version"], stale_version)
        clean_version = clean_rep["export_version"]

        with self._patch_fast_pdf_conversion():
            # 携带旧 export_version 必须返回 409 强制重新预检
            r_stale = await self.client.get(
                f"/api/generate/{project_id}/export/docx",
                params={"template": "技术标暗标", "export_version": stale_version},
            )
            self.assertEqual(r_stale.status_code, 409, r_stale.text)
            self.assertEqual(r_stale.json()["code"], "EXPORT_VERSION_MISMATCH")

            # 1) 重新导出 Word 并读取 .docx 全部段落/表格/页眉页脚/属性/XML 断言零泄露
            ok_docx = await self.client.get(
                f"/api/generate/{project_id}/export/docx",
                params={"template": "技术标暗标", "export_version": clean_version},
            )
            self.assertEqual(ok_docx.status_code, 200, ok_docx.text)
            self.assertEqual(ok_docx.headers.get("x-export-version"), clean_version)
            docx_all = _extract_docx_all_visible_and_xml_text(ok_docx.content)
            self.assertIn("投标人提出分层解耦", docx_all)
            for forbidden in (company_full, company_short, credit_code, bank_acc):
                self.assertNotIn(forbidden, docx_all)

            # 2) 重新导出 PDF 并读取每页文本与元数据断言零泄露
            ok_pdf = await self.client.get(
                f"/api/generate/{project_id}/export/pdf",
                params={"template": "技术标暗标", "export_version": clean_version},
            )
            self.assertEqual(ok_pdf.status_code, 200, ok_pdf.text)
            self.assertEqual(ok_pdf.headers.get("x-export-version"), clean_version)
            pdf_all = _extract_pdf_all_text_and_meta(ok_pdf.content)
            self.assertIn("投标人提出分层解耦", pdf_all)
            for forbidden in (company_full, company_short, credit_code, bank_acc):
                self.assertNotIn(forbidden, pdf_all)

            # 3) 重新分册导出（含 PDF）并逐册读取 .docx/.pdf/.zip 断言零泄露
            ok_vol = await self.client.post(
                f"/api/format/export-volumes/{project_id}",
                json={"template": "技术标暗标", "include_pdf": True, "export_version": clean_version},
            )
            self.assertEqual(ok_vol.status_code, 200, ok_vol.text)
            vol_data = ok_vol.json()
            self.assertTrue(vol_data["all_completed"])
            self.assertEqual(len(vol_data["volumes"]), 2)
            with zipfile.ZipFile(vol_data["zip_path"], "r") as zf:
                for entry in zf.namelist():
                    raw = zf.read(entry)
                    if entry.endswith(".docx"):
                        txt = _extract_docx_all_visible_and_xml_text(raw)
                    elif entry.endswith(".pdf"):
                        txt = _extract_pdf_all_text_and_meta(raw)
                    else:
                        continue
                    for forbidden in (company_full, company_short, credit_code, bank_acc):
                        self.assertNotIn(forbidden, txt, f"分册条目 {entry} 不应包含 {forbidden}")

            # 4) 重新打包 ZIP 并逐一检查包内 .docx 与 .pdf 断言零泄露
            ok_pkg = await self.client.get(
                f"/api/generate/{project_id}/export/package",
                params={"template": "技术标暗标", "include_pdf": "true", "export_version": clean_version},
            )
            self.assertEqual(ok_pkg.status_code, 200, ok_pkg.text)
            with zipfile.ZipFile(io.BytesIO(ok_pkg.content), "r") as zf:
                self.assertTrue(any(n.endswith(".docx") for n in zf.namelist()))
                self.assertTrue(any(n.endswith(".pdf") for n in zf.namelist()))
                for entry in zf.namelist():
                    raw = zf.read(entry)
                    txt = (
                        _extract_docx_all_visible_and_xml_text(raw)
                        if entry.endswith(".docx")
                        else _extract_pdf_all_text_and_meta(raw)
                    )
                    for forbidden in (company_full, company_short, credit_code, bank_acc):
                        self.assertNotIn(forbidden, txt, f"ZIP条目 {entry} 不应包含 {forbidden}")

    async def test_a4_final_artifact_scanners_catch_nested_table_header_props_pdf_and_zip(self) -> None:
        """直接验证最终产物扫描器对嵌套表、页眉、文档属性、PDF 与 ZIP 条目的深度检测能力。"""
        probes = [("企业全称", "星瀚智联科技股份有限公司")]

        # 1. Word：嵌套表 + 页眉 + core_properties.author
        docx_path = self._root / "nested_leak.docx"
        doc = Document()
        doc.add_paragraph("正常正文段落")
        outer = doc.add_table(rows=1, cols=1)
        nested = outer.cell(0, 0).add_table(rows=1, cols=1)
        nested.cell(0, 0).text = "嵌套表格暗藏：星瀚智联科技股份有限公司"
        doc.sections[0].header.paragraphs[0].text = "页眉暗藏：星瀚智联科技股份有限公司"
        doc.core_properties.author = "星瀚智联科技股份有限公司"
        doc.save(str(docx_path))

        docx_leaks = scan_docx_file_for_dark_bid_leaks(docx_path, probes)
        locs = " | ".join(x["location"] for x in docx_leaks)
        self.assertIn("嵌套表", locs)
        self.assertIn("页眉", locs)
        self.assertIn("文档属性(author)", locs)

        # 2. PDF：正文跨行折行 + 元数据 author
        pdf_path = self._root / "meta_leak.pdf"
        pdoc = pymupdf.open()
        page = pdoc.new_page()
        font = pymupdf.Font("china-ss")
        tw = pymupdf.TextWriter(page.rect)
        tw.append((40, 60), "星瀚智联", font=font, fontsize=11)
        tw.append((40, 80), "科技股份有限公司", font=font, fontsize=11)
        tw.write_text(page)
        pdoc.set_metadata({"author": "星瀚智联科技股份有限公司"})
        pdoc.save(str(pdf_path))
        pdoc.close()

        pdf_leaks = scan_pdf_file_for_dark_bid_leaks(pdf_path, probes)
        pdf_locs = " | ".join(x["location"] for x in pdf_leaks)
        self.assertIn("PDF元数据(author)", pdf_locs)
        self.assertIn("PDF第1页", pdf_locs)

        # 3. ZIP：打包上述文件扫描
        zip_path = self._root / "bundle_leak.zip"
        with zipfile.ZipFile(zip_path, "w") as zf:
            zf.write(docx_path, "01_技术标.docx")
            zf.write(pdf_path, "01_技术标.pdf")
        zip_leaks = scan_zip_file_for_dark_bid_leaks(zip_path, probes)
        self.assertTrue(any(x["source"] == "docx" for x in zip_leaks))
        self.assertTrue(any(x["source"] == "pdf" for x in zip_leaks))

    async def test_a4_dark_bid_cannot_bypass_with_profile_none_or_cover_only_and_post_pdf_gate(self) -> None:
        """暗标模式下传 company_profile_id=none、仅配置封面投标人名、或 PDF 阶段意外写入身份信息均必须阻断并销毁产物。"""
        cover_company = "天枢云盾信息技术有限公司"
        pid, _ = await self._create_project_with_chapters(
            "仅封面配置暗标测试",
            [
                {
                    "title": "第一章 方案说明",
                    "content": f"本方案由{cover_company}结合行业实践编制。",
                    "status": "generated",
                }
            ],
            config={
                "export_template": "技术标暗标",
                "bid_cover": {"bidder_name": cover_company, "legal_rep": "周明轩"},
            },
        )
        # 即使无企业档案且显式传 company_profile_id=none，仍依据项目封面配置拦截
        r_blk = await self.client.get(
            f"/api/generate/{pid}/export/docx",
            params={"template": "技术标暗标", "company_profile_id": "none"},
        )
        self.assertEqual(r_blk.status_code, 400, r_blk.text)
        self.assertEqual(r_blk.json()["code"], "DARK_BID_IDENTITY_LEAK")
        self.assertIn(cover_company, r_blk.json()["detail"])

        # 模拟正文干净，但 PDF 转换阶段意外在 PDF 页面或元数据写入企业全称 -> 后置 PDF 扫描门禁立即阻断并清理落盘文件
        clean_pid, _ = await self._create_project_with_chapters(
            "暗标后置PDF门禁测试",
            [{"title": "第一章 技术方案", "content": "投标人提供全栈国产化高可用部署方案。", "status": "generated"}],
            config={
                "export_template": "技术标暗标",
                "bid_cover": {"bidder_name": cover_company},
            },
        )

        async def _inject_leaky_pdf(skill_self, input_path, output_dir, template, prefer_engine, docx_bookmarks):
            out_pdf = Path(output_dir) / (Path(input_path).stem + ".pdf")
            pdoc = pymupdf.open()
            page = pdoc.new_page()
            font = pymupdf.Font("china-ss")
            tw = pymupdf.TextWriter(page.rect)
            tw.append((40, 60), f"意外注入页脚：{cover_company}", font=font, fontsize=11)
            tw.write_text(page)
            pdoc.save(str(out_pdf))
            pdoc.close()
            return {"success": True, "output_path": str(out_pdf), "method": "mock_leaky", "warnings": []}

        with patch.object(PdfExportSkill, "_convert_to_pdf", new=_inject_leaky_pdf):
            r_pdf_blk = await self.client.get(
                f"/api/generate/{clean_pid}/export/pdf",
                params={"template": "技术标暗标"},
            )
            self.assertEqual(r_pdf_blk.status_code, 400, r_pdf_blk.text)
            self.assertEqual(r_pdf_blk.json()["code"], "DARK_BID_IDENTITY_LEAK")
            self.assertIn(cover_company, r_pdf_blk.json()["detail"])

        # 确认被拦截后导出目录不残留未放行文件
        clean_exp_dir = get_settings().get_exports_dir() / clean_pid
        leftovers = [p for p in clean_exp_dir.rglob("*") if p.is_file()] if clean_exp_dir.exists() else []
        self.assertEqual(leftovers, [])

        # 真实 PyMuPDF Story 引擎（无 Mock）验证干净暗标 PDF 零残留且元数据已清空
        with patch.object(PdfExportSkill, "_try_libreoffice", return_value={"success": False, "error": "skip_in_test"}):
            r_real_pdf = await self.client.get(
                f"/api/generate/{clean_pid}/export/pdf",
                params={"template": "技术标暗标"},
            )
            self.assertEqual(r_real_pdf.status_code, 200, r_real_pdf.text)
            real_pdf_txt = _extract_pdf_all_text_and_meta(r_real_pdf.content)
            self.assertNotIn(cover_company, real_pdf_txt)

    # ── A8：分册 PDF 转换失败透明上报 & 独立 export_id 隔离防覆盖 ──────────

    async def test_a8_volume_partial_pdf_failure_reporting_and_non_overwriting_export_ids(self) -> None:
        project_id, ch_ids = await self._create_project_with_chapters(
            "智慧城市多册招标项目",
            [
                {
                    "title": "资格文件",
                    "content": "一、资格证明\n本分册包含营业执照与资格声明，版本标记：VOL1_INIT_TOKEN。",
                    "status": "generated",
                },
                {
                    "title": "商务技术文件",
                    "content": "一、总体技术方案\n本分册详细阐述系统架构与实施计划，版本标记：VOL2_FIRST_RUN_ONLY。",
                    "status": "generated",
                },
            ],
        )

        # 1. 模拟第 1 册 PDF 转换成功、第 2 册 PDF 转换失败
        fail_reason = "LibreOffice 渲染第2册超时：复杂表格分页溢出"

        async def _fail_second_volume_pdf(skill_self, ctx):
            input_path = str(ctx.parameters.get("input_path", ""))
            output_dir = str(ctx.parameters.get("output_dir", ""))
            if Path(input_path).name.startswith("02_"):
                return SkillResult(success=False, error=fail_reason)
            pdf_out = _create_fast_pdf_from_docx(input_path, output_dir)
            return SkillResult(
                success=True,
                data={"output_path": str(pdf_out), "page_count": 1, "bookmark_count": 1, "method": "mock"},
            )

        with patch.object(PdfExportSkill, "safe_execute", new=_fail_second_volume_pdf):
            r1 = await self.client.post(
                f"/api/format/export-volumes/{project_id}",
                json={"template": "通用标准标书", "include_pdf": True},
            )
            self.assertEqual(r1.status_code, 200, r1.text)
            d1 = r1.json()

        self.assertFalse(d1["all_completed"])
        self.assertEqual(d1["status"], "partial")
        self.assertTrue(d1["export_id"].startswith("exp_"))
        self.assertIn(d1["export_id"], d1["download_url"])
        self.assertEqual(len(d1["volumes"]), 2)

        v1, v2 = d1["volumes"]
        self.assertEqual(v1["actual_formats"], ["docx", "pdf"])
        self.assertEqual(v1["missing_formats"], [])
        self.assertEqual(v1["pdf_status"], "completed")
        self.assertIsNone(v1["pdf_error"])
        self.assertIn(d1["export_id"], v1["docx_download_url"])
        self.assertIn(d1["export_id"], v1["pdf_download_url"])

        self.assertEqual(v2["actual_formats"], ["docx"])
        self.assertEqual(v2["missing_formats"], ["pdf"])
        self.assertEqual(v2["pdf_status"], "failed")
        self.assertIn(fail_reason, v2["pdf_error"])
        self.assertIsNone(v2["pdf_path"])
        self.assertIsNone(v2["pdf_download_url"])

        self.assertEqual(len(d1["missing_items"]), 1)
        mi = d1["missing_items"][0]
        self.assertEqual(mi["volume_index"], 2)
        self.assertEqual(mi["volume_title"], "商务技术文件")
        self.assertEqual(mi["format"], "pdf")
        self.assertIn(fail_reason, mi["reason"])
        self.assertTrue(any(fail_reason in w for w in d1["warnings"]))

        # 验证 /api/format/package/{id}?split_volumes=true 同步透传相同缺件与批次结构
        with patch.object(PdfExportSkill, "safe_execute", new=_fail_second_volume_pdf):
            r_pkg_split = await self.client.post(
                f"/api/format/package/{project_id}",
                params={"split_volumes": "true", "include_pdf": "true", "template": "通用标准标书"},
            )
            self.assertEqual(r_pkg_split.status_code, 200, r_pkg_split.text)
            ps = r_pkg_split.json()
            self.assertFalse(ps["all_completed"])
            self.assertEqual(ps["status"], "partial")
            self.assertNotEqual(ps["export_id"], d1["export_id"])
            self.assertEqual(len(ps["missing_items"]), 1)
            self.assertIn(fail_reason, ps["missing_items"][0]["reason"])

        # 下载首次分册包并记录字节与内容
        dl1_before = await self.client.get(d1["download_url"])
        self.assertEqual(dl1_before.status_code, 200, dl1_before.text)
        self.assertEqual(dl1_before.headers.get("x-export-id"), d1["export_id"])
        first_zip_bytes = dl1_before.content
        with zipfile.ZipFile(io.BytesIO(first_zip_bytes), "r") as zf1:
            names1 = zf1.namelist()
            self.assertEqual(len([n for n in names1 if n.endswith(".docx")]), 2)
            self.assertEqual(len([n for n in names1 if n.endswith(".pdf")]), 1)
            v2_docx_name1 = next(n for n in names1 if n.startswith("02_") and n.endswith(".docx"))
            self.assertIn("VOL2_FIRST_RUN_ONLY", _extract_docx_all_visible_and_xml_text(zf1.read(v2_docx_name1)))

        # 2. 修改第 2 册内容并恢复 PDF 转换 -> 第二次导出生成全新 export_id 且全部完成
        r_upd = await self.client.put(
            f"/api/generate/{project_id}/content/{ch_ids[1]}",
            json={"content": "一、总体技术方案\n修订版正文内容，版本标记：VOL2_SECOND_RUN_UPDATED。"},
        )
        self.assertEqual(r_upd.status_code, 200, r_upd.text)

        with self._patch_fast_pdf_conversion():
            r2 = await self.client.post(
                f"/api/format/export-volumes/{project_id}",
                json={"template": "通用标准标书", "include_pdf": True},
            )
            self.assertEqual(r2.status_code, 200, r2.text)
            d2 = r2.json()

        self.assertTrue(d2["all_completed"])
        self.assertEqual(d2["status"], "completed")
        self.assertEqual(d2["missing_items"], [])
        self.assertNotEqual(d2["export_id"], d1["export_id"])
        self.assertNotEqual(d2["download_url"], d1["download_url"])
        self.assertNotEqual(d2["zip_path"], d1["zip_path"])
        for v in d2["volumes"]:
            self.assertEqual(v["actual_formats"], ["docx", "pdf"])
            self.assertEqual(v["missing_formats"], [])
            self.assertEqual(v["pdf_status"], "completed")

        # 下载第二次分册包：含 2 个 docx + 2 个 pdf 及新修订标记
        dl2 = await self.client.get(d2["download_url"])
        self.assertEqual(dl2.status_code, 200, dl2.text)
        self.assertEqual(dl2.headers.get("x-export-id"), d2["export_id"])
        with zipfile.ZipFile(io.BytesIO(dl2.content), "r") as zf2:
            names2 = zf2.namelist()
            self.assertEqual(len([n for n in names2 if n.endswith(".docx")]), 2)
            self.assertEqual(len([n for n in names2 if n.endswith(".pdf")]), 2)
            v2_docx_name2 = next(n for n in names2 if n.startswith("02_") and n.endswith(".docx"))
            v2_txt2 = _extract_docx_all_visible_and_xml_text(zf2.read(v2_docx_name2))
            self.assertIn("VOL2_SECOND_RUN_UPDATED", v2_txt2)
            self.assertNotIn("VOL2_FIRST_RUN_ONLY", v2_txt2)

        # 3. 再次请求首次导出的 download_url 及单册下载链接 -> 严禁被覆盖，仍精确返回首次文件内容
        dl1_after = await self.client.get(d1["download_url"])
        self.assertEqual(dl1_after.status_code, 200, dl1_after.text)
        self.assertEqual(dl1_after.content, first_zip_bytes)
        with zipfile.ZipFile(io.BytesIO(dl1_after.content), "r") as zf1_again:
            names1_again = zf1_again.namelist()
            self.assertEqual(len([n for n in names1_again if n.endswith(".pdf")]), 1)
            v2_docx_name1 = next(n for n in names1_again if n.startswith("02_") and n.endswith(".docx"))
            v2_txt1 = _extract_docx_all_visible_and_xml_text(zf1_again.read(v2_docx_name1))
            self.assertIn("VOL2_FIRST_RUN_ONLY", v2_txt1)
            self.assertNotIn("VOL2_SECOND_RUN_UPDATED", v2_txt1)

        # 单册 export_id 下载链接亦互不覆盖，且禁止下载 manifest.json 或路径穿越
        dl_vol2_first = await self.client.get(v2["docx_download_url"])
        self.assertEqual(dl_vol2_first.status_code, 200, dl_vol2_first.text)
        self.assertIn("VOL2_FIRST_RUN_ONLY", _extract_docx_all_visible_and_xml_text(dl_vol2_first.content))

        r_manifest_blk = await self.client.get(f"{d1['download_url']}?filename=manifest.json")
        self.assertEqual(r_manifest_blk.status_code, 400)
        r_trav_blk = await self.client.get(f"{d1['download_url']}?filename=../secret.docx")
        self.assertEqual(r_trav_blk.status_code, 400)

        # 4. 断言 ExportPage.tsx 前端状态/渲染逻辑在部分完成时严禁提示“全部完成”，并使用独立下载链接
        export_page_path = (
            Path(__file__).resolve().parent.parent
            / "packages"
            / "desktop"
            / "renderer"
            / "src"
            / "pages"
            / "ExportPage.tsx"
        )
        export_src = export_page_path.read_text(encoding="utf-8")
        self.assertIn("export function isVolumeExportPartial", export_src)
        self.assertIn("res.all_completed === false || res.status === 'partial'", export_src)
        self.assertIn("isPartialVolumeExport", export_src)
        self.assertIn("分册部分完成", export_src)
        self.assertIn("缺少 PDF", export_src)
        self.assertIn("vol.pdf_error", export_src)
        self.assertIn("volumeExportResult.download_url", export_src)
        self.assertIn("vol.docx_download_url", export_src)
        self.assertIn("vol.pdf_download_url", export_src)
        self.assertIn("草稿导出 Word", export_src)
        self.assertIn("分册草稿导出", export_src)


if __name__ == "__main__":
    unittest.main()
