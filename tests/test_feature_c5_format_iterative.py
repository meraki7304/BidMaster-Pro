"""C5 回归测试：独立 Word 排版多轮连续接力编辑、版式微调覆盖参数（style_overrides）与安全防越权。

覆盖范围：
1. 上传合成 .docx 执行第 1 轮默认模板排版 -> 免重传调用 POST /api/format/iterate 传入 style_overrides
   （小四 12pt、1.5 倍行距、左边距 2.8cm、首行缩进 0 字符、正文字体宋体、标题字体楷体、自定义页眉）
   执行第 2 轮微调重排 -> 真实解析第 2 轮 .docx 断言字体/字号/行距/缩进/页边距/页眉精确生效，
   且第 1 轮与第 2 轮产物均可独立下载、互不覆盖；并验证第 3 轮改回 2 字符缩进的往返一致性。
2. 基于第 2 轮产物免重传连续接力执行 check 格式复检（带匹配覆盖参数合规率 100%，带偏差参数精准检出页边距与页眉差异）、
   diff 前后对照、beautify 深度美化（支持 style_overrides）、pdf 转换及 revision 与最初原稿修订对比（同步 + async_mode）。
3. 路径穿越（../、绝对路径、反斜杠、非 .docx）、符号链接逃逸与多用户跨账号 source_file_name / original_file_name
   越权访问严格返回 400 / 403 / 404，绝不读取他人文件。
4. B1 去重键隔离：相同文件不同 style_overrides 异步提交产生不同 dedup_key 与 task_id 不串单，
   键序/浮点等价的相同 style_overrides 准确幂等复用；非法或越界 style_overrides 严格返回 400。
"""
from __future__ import annotations

import asyncio
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import httpx
from docx import Document
from docx.enum.text import WD_LINE_SPACING
from docx.oxml.ns import qn
from docx.shared import Cm, Pt

from core.settings import get_settings, reset_settings
from core.task_manager import TaskManager, TaskStatus
from services.database import async_session, close_db, init_db
from services.main import app
from services.routers import auth as auth_router
from services.routers import format_doc as format_doc_router
from services.routers.rbac import seed_rbac_defaults

DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"


def _make_sample_docx_bytes(
    *,
    heading: str = "一、项目总体技术方案",
    body_paragraphs: list[str] | None = None,
    margin_cm: float = 3.2,
    body_font: str = "Arial",
    body_size_pt: float = 9.0,
) -> bytes:
    """生成故意带有非常规字号、字体和页边距的合法 .docx 文档，用于验证排版与微调精确生效。"""
    doc = Document()
    sec = doc.sections[0]
    sec.top_margin = Cm(margin_cm)
    sec.bottom_margin = Cm(margin_cm)
    sec.left_margin = Cm(margin_cm)
    sec.right_margin = Cm(margin_cm)

    p_h = doc.add_paragraph()
    r_h = p_h.add_run(heading)
    r_h.font.name = body_font
    r_h.font.size = Pt(11)

    for text in (
        body_paragraphs
        or [
            "本投标方案严格响应招标文件各项技术指标与交付周期要求，确保系统高可用运行。",
            "项目实施分为需求确认、架构部署、联调测试与正式验收四个阶段，提供全周期驻场运维。",
        ]
    ):
        p = doc.add_paragraph()
        r = p.add_run(text)
        r.font.name = body_font
        r.font.size = Pt(body_size_pt)

    tbl = doc.add_table(rows=2, cols=2)
    tbl.cell(0, 0).text = "阶段"
    tbl.cell(0, 1).text = "交付物"
    tbl.cell(1, 0).text = "第一阶段"
    tbl.cell(1, 1).text = "总体设计说明书"

    buf = io.BytesIO()
    doc.save(buf)
    return buf.getvalue()


def _get_run_east_asia_font(run) -> str:
    rPr = run._element.rPr
    if rPr is None:
        return ""
    rFonts = rPr.find(qn("w:rFonts"))
    if rFonts is None:
        return ""
    return rFonts.get(qn("w:eastAsia"), "") or ""


async def _wait_for_task_terminal(task_id: str, *, timeout: float = 15.0):
    tm = TaskManager.instance()
    deadline = asyncio.get_running_loop().time() + timeout
    while asyncio.get_running_loop().time() < deadline:
        t = tm.get_task(task_id)
        if t and t.status in (TaskStatus.COMPLETED, TaskStatus.FAILED, TaskStatus.CANCELLED):
            return t
        await asyncio.sleep(0.02)
    raise TimeoutError(f"等待任务 {task_id} 终态超时")


async def _reset_task_manager() -> None:
    tm = TaskManager.instance()
    for tid in list(tm._tasks.keys()):
        tm.cancel_task(tid)
    pending_bgs = [bg for bg in list(tm._background_tasks) if not bg.done()]
    if pending_bgs:
        await asyncio.gather(*pending_bgs, return_exceptions=True)
    if tm._cleanup_runner is not None and not tm._cleanup_runner.done():
        tm._cleanup_runner.cancel()
        await asyncio.gather(tm._cleanup_runner, return_exceptions=True)
    tm._cleanup_runner = None
    tm._tasks.clear()
    tm._bg_tasks.clear()
    tm._background_tasks.clear()
    tm._submit_lock = None
    tm._submit_lock_loop = None


class FeatureC5FormatIterativeTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self._orig_env = os.environ.copy()
        self._tmp_dir = tempfile.TemporaryDirectory()
        self._root = Path(self._tmp_dir.name)

        os.environ["BMP_DEBUG"] = "false"
        os.environ["BMP_DB_TYPE"] = "sqlite"
        os.environ["BMP_DATA_DIR"] = str(self._root)
        os.environ["BMP_SQLITE_PATH"] = str(self._root / "test_feature_c5.db")
        os.environ["BMP_AUTH_ENABLED"] = "false"
        os.environ["BMP_ADMIN_EMAIL"] = "admin@c5-format.test"
        os.environ["BMP_ADMIN_PASSWORD"] = "AdminStrong#2026"
        os.environ["BMP_DISABLE_NEWS_SCHEDULER"] = "1"
        os.environ.pop("BMP_WORD_TASK_MAX_CONCURRENT", None)

        await _reset_task_manager()
        await close_db()
        reset_settings()
        auth_router.reset_login_rate_limits()
        await init_db()
        async with async_session()() as db:
            await seed_rbac_defaults(db)

        transport = httpx.ASGITransport(app=app)
        self.client = httpx.AsyncClient(transport=transport, base_url="http://testserver")

    async def asyncTearDown(self) -> None:
        await _reset_task_manager()
        await self.client.aclose()
        await close_db()
        os.environ.clear()
        os.environ.update(self._orig_env)
        reset_settings()
        auth_router.reset_login_rate_limits()
        self._tmp_dir.cleanup()

    # ── 1. 第 1 轮默认排版 -> 第 2 轮免重传微调重排 -> 解析验证 + 独立下载 ──

    async def test_round1_default_format_then_iterate_style_overrides_and_independent_download(self) -> None:
        sample_bytes = _make_sample_docx_bytes()

        # 第 1 轮：上传合成 .docx 执行默认模板「通用标准标书」排版
        r1 = await self.client.post(
            "/api/format/format",
            params={"template": "通用标准标书", "mode": "format"},
            files={"file": ("bid_draft.docx", sample_bytes, DOCX_MIME)},
        )
        self.assertEqual(r1.status_code, 200, r1.text)
        b1 = r1.json()
        self.assertTrue(b1["success"], b1)
        d1 = b1["data"]
        r1_out_path = Path(d1["output_path"])
        r1_out_name = d1["output_file_name"]
        r1_orig_name = d1["uploaded_file_name"]
        self.assertTrue(r1_out_path.is_file())
        self.assertEqual(d1["file_name"], r1_out_name)
        self.assertEqual(d1["applied_overrides"], {})

        # 第 2 轮：免重传调用 /api/format/iterate 传入 style_overrides 微调重排
        r2_overrides = {
            "body_font": "宋体",
            "heading_font": "楷体",
            "body_size_pt": 12,
            "line_spacing": 1.5,
            "first_line_indent_chars": 0,
            "margin_top_cm": 2.5,
            "margin_bottom_cm": 2.4,
            "margin_left_cm": 2.8,
            "margin_right_cm": 2.3,
            "header_text": "XX市政智慧工程投标文件（技术标）",
        }
        r2 = await self.client.post(
            "/api/format/iterate",
            json={
                "source_file_name": r1_out_name,
                "original_file_name": r1_orig_name,
                "action": "format",
                "template": "通用标准标书",
                "style_overrides": r2_overrides,
            },
        )
        self.assertEqual(r2.status_code, 200, r2.text)
        b2 = r2.json()
        self.assertTrue(b2["success"], b2)
        d2 = b2["data"]
        r2_out_path = Path(d2["output_path"])
        self.assertTrue(r2_out_path.is_file())
        self.assertNotEqual(r2_out_path, r1_out_path, "第 2 轮产物不得覆盖第 1 轮产物")
        self.assertEqual(d2["applied_overrides"]["body_size_pt"], 12.0)
        self.assertEqual(d2["applied_overrides"]["margin_left_cm"], 2.8)
        self.assertEqual(d2["applied_overrides"]["header_text"], "XX市政智慧工程投标文件（技术标）")

        # 真实解析第 2 轮生成的 .docx，逐项断言字体/字号/行距/缩进/页边距/页眉精确生效
        doc2 = Document(str(r2_out_path))
        sec2 = doc2.sections[0]
        self.assertAlmostEqual(sec2.top_margin.cm, 2.5, delta=0.05)
        self.assertAlmostEqual(sec2.bottom_margin.cm, 2.4, delta=0.05)
        self.assertAlmostEqual(sec2.left_margin.cm, 2.8, delta=0.05)
        self.assertAlmostEqual(sec2.right_margin.cm, 2.3, delta=0.05)
        self.assertFalse(sec2.header.is_linked_to_previous)
        hdr2_text = " ".join(p.text.strip() for p in sec2.header.paragraphs if p.text.strip())
        self.assertEqual(hdr2_text, "XX市政智慧工程投标文件（技术标）")

        heading_para = next(p for p in doc2.paragraphs if "一、项目总体技术方案" in p.text)
        self.assertEqual(_get_run_east_asia_font(heading_para.runs[0]), "楷体")

        body_para = next(p for p in doc2.paragraphs if "本投标方案严格响应" in p.text)
        self.assertEqual(_get_run_east_asia_font(body_para.runs[0]), "宋体")
        self.assertIsNotNone(body_para.runs[0].font.size)
        self.assertAlmostEqual(body_para.runs[0].font.size.pt, 12.0, delta=0.05)
        self.assertEqual(body_para.paragraph_format.line_spacing_rule, WD_LINE_SPACING.ONE_POINT_FIVE)
        self.assertAlmostEqual(float(body_para.paragraph_format.line_spacing), 1.5, delta=0.02)
        indent_pt = (
            body_para.paragraph_format.first_line_indent.pt
            if body_para.paragraph_format.first_line_indent is not None
            else 0.0
        )
        self.assertAlmostEqual(indent_pt, 0.0, delta=0.05)

        # 验证第 1 轮文件与第 2 轮文件均可独立下载，且第 1 轮仍保持默认模板版式未被篡改
        dl1 = await self.client.get("/api/format/download", params={"path": str(r1_out_path)})
        dl2 = await self.client.get("/api/format/download", params={"path": str(r2_out_path)})
        self.assertEqual(dl1.status_code, 200)
        self.assertEqual(dl2.status_code, 200)

        doc1_dl = Document(io.BytesIO(dl1.content))
        self.assertAlmostEqual(doc1_dl.sections[0].left_margin.cm, 2.5, delta=0.05)
        body1_para = next(p for p in doc1_dl.paragraphs if "本投标方案严格响应" in p.text)
        self.assertEqual(_get_run_east_asia_font(body1_para.runs[0]), "仿宋")
        hdr1_text = " ".join(p.text.strip() for p in doc1_dl.sections[0].header.paragraphs if p.text.strip())
        self.assertEqual(hdr1_text, "")

        # 第 3 轮：基于第 2 轮改回首行缩进 2 字符 + 五号字 10.5pt，验证多轮往返无残留属性
        r3 = await self.client.post(
            "/api/format/iterate",
            json={
                "source_file_name": d2["output_file_name"],
                "original_file_name": r1_orig_name,
                "action": "format",
                "template": "通用标准标书",
                "style_overrides": {
                    "body_size_pt": 10.5,
                    "first_line_indent_chars": 2,
                    "margin_left_cm": 2.6,
                },
            },
        )
        self.assertEqual(r3.status_code, 200, r3.text)
        doc3 = Document(r3.json()["data"]["output_path"])
        body3_para = next(p for p in doc3.paragraphs if "本投标方案严格响应" in p.text)
        self.assertAlmostEqual(body3_para.runs[0].font.size.pt, 10.5, delta=0.05)
        self.assertAlmostEqual(body3_para.paragraph_format.first_line_indent.pt, 21.0, delta=0.1)
        self.assertAlmostEqual(doc3.sections[0].left_margin.cm, 2.6, delta=0.05)

    # ── 2. 基于第 2 轮产物连续接力：check 复检 / diff / beautify / pdf / revision ──

    async def test_iterate_chain_check_diff_beautify_pdf_and_revision_against_original(self) -> None:
        sample_bytes = _make_sample_docx_bytes(
            body_paragraphs=[
                "本方案响应招标文件核心要求,确保工期按时交付.",
                "所有核心设备均提供3年原厂质保与7x24小时响应服务.",
            ]
        )
        r1 = await self.client.post(
            "/api/format/format",
            params={"template": "通用标准标书", "mode": "format"},
            files={"file": ("chain_test.docx", sample_bytes, DOCX_MIME)},
        )
        self.assertEqual(r1.status_code, 200, r1.text)
        d1 = r1.json()["data"]
        orig_name = d1["uploaded_file_name"]

        overrides_r2 = {
            "body_font": "宋体",
            "body_size_pt": 12,
            "line_spacing": 1.5,
            "margin_left_cm": 2.8,
            "header_text": "接力复检标准页眉",
        }
        r2 = await self.client.post(
            "/api/format/iterate",
            json={
                "source_file_name": d1["output_file_name"],
                "original_file_name": orig_name,
                "action": "format",
                "template": "通用标准标书",
                "style_overrides": overrides_r2,
            },
        )
        self.assertEqual(r2.status_code, 200, r2.text)
        r2_file = r2.json()["data"]["output_file_name"]

        # 2a) 基于第 2 轮产物执行 check 格式复检（带一致微调参数）-> 问题清零、合规率 100%
        r_chk_ok = await self.client.post(
            "/api/format/iterate",
            json={
                "source_file_name": r2_file,
                "original_file_name": orig_name,
                "action": "check",
                "template": "通用标准标书",
                "style_overrides": overrides_r2,
            },
        )
        self.assertEqual(r_chk_ok.status_code, 200, r_chk_ok.text)
        chk_ok_data = r_chk_ok.json()["data"]
        self.assertEqual(chk_ok_data["total_issues"], 0, chk_ok_data)
        self.assertEqual(chk_ok_data["compliance_rate"], 100.0)

        # 2b) 使用不同微调期望执行 check & diff -> 精准检出页边距与页眉差异
        r_diff = await self.client.post(
            "/api/format/iterate",
            json={
                "source_file_name": r2_file,
                "action": "diff",
                "template": "通用标准标书",
                "style_overrides": {"margin_left_cm": 3.5, "header_text": "变更后页眉"},
            },
        )
        self.assertEqual(r_diff.status_code, 200, r_diff.text)
        diff_props = {item["property"] for item in r_diff.json()["data"]["diffs"]}
        self.assertIn("margin_mismatch", diff_props)
        self.assertIn("header_mismatch", diff_props)

        # 2c) 基于第 2 轮产物执行 beautify + style_overrides
        r_bty = await self.client.post(
            "/api/format/iterate",
            json={
                "source_file_name": r2_file,
                "original_file_name": orig_name,
                "action": "beautify",
                "style_overrides": {"margin_left_cm": 3.0},
            },
        )
        self.assertEqual(r_bty.status_code, 200, r_bty.text)
        bty_path = Path(r_bty.json()["data"]["output_path"])
        self.assertTrue(bty_path.is_file())
        self.assertAlmostEqual(Document(str(bty_path)).sections[0].left_margin.cm, 3.0, delta=0.05)

        # 2d) 基于第 2 轮产物与最初原稿执行 revision 修订对比（同步 + 异步双验证）
        r_rev_sync = await self.client.post(
            "/api/format/iterate",
            json={
                "source_file_name": r2_file,
                "original_file_name": orig_name,
                "action": "revision",
                "author": "质控复核人",
            },
        )
        self.assertEqual(r_rev_sync.status_code, 200, r_rev_sync.text)
        rev_sync_data = r_rev_sync.json()["data"]
        rev_sync_path = Path(rev_sync_data["output_path"])
        self.assertTrue(rev_sync_path.is_file())
        self.assertGreaterEqual(rev_sync_data["original_paragraphs"], 2)

        dl_rev = await self.client.get("/api/format/download", params={"path": str(rev_sync_path)})
        self.assertEqual(dl_rev.status_code, 200)
        self.assertEqual(dl_rev.content[:2], b"PK")

        # 异步接力执行 revision -> 产生独立新文件不覆盖同步修订文件
        r_rev_async = await self.client.post(
            "/api/format/iterate",
            params={"async_mode": "true"},
            json={
                "source_file_name": r2_file,
                "original_file_name": orig_name,
                "action": "revision",
                "author": "异步复核人",
            },
        )
        self.assertEqual(r_rev_async.status_code, 200, r_rev_async.text)
        done_rev = await _wait_for_task_terminal(r_rev_async.json()["task_id"])
        self.assertEqual(done_rev.status, TaskStatus.COMPLETED, done_rev.error)
        self.assertTrue(done_rev.result["success"])
        rev_async_path = Path(done_rev.result["data"]["output_path"])
        self.assertTrue(rev_async_path.is_file())
        self.assertNotEqual(rev_async_path, rev_sync_path)

        # 2e) 基于第 2 轮产物直接转 PDF
        r_pdf = await self.client.post(
            "/api/format/iterate",
            json={
                "source_file_name": r2_file,
                "original_file_name": orig_name,
                "action": "pdf",
                "template": "none",
                "apply_format_before_pdf": False,
            },
        )
        self.assertEqual(r_pdf.status_code, 200, r_pdf.text)
        pdf_body = r_pdf.json()
        self.assertTrue(pdf_body["success"], pdf_body)
        pdf_path = Path(pdf_body["data"]["output_path"])
        self.assertTrue(pdf_path.is_file())
        self.assertTrue(pdf_path.read_bytes().startswith(b"%PDF"))

    # ── 3. 安全边界：路径穿越、符号链接逃逸与跨用户越权访问 ──────────────────

    async def test_iterate_blocks_path_traversal_symlink_escape_and_cross_user_access(self) -> None:
        await _reset_task_manager()
        await close_db()
        os.environ["BMP_AUTH_ENABLED"] = "true"
        reset_settings()
        auth_router.reset_login_rate_limits()
        await init_db()
        async with async_session()() as db:
            await seed_rbac_defaults(db)

        r_admin = await self.client.post(
            "/api/auth/login",
            json={"email": "admin@c5-format.test", "password": "AdminStrong#2026"},
        )
        self.assertEqual(r_admin.status_code, 200, r_admin.text)
        admin_headers = {"Authorization": f"Bearer {r_admin.json()['token']}"}

        roles_resp = await self.client.get("/api/rbac/roles", headers=admin_headers)
        roles = roles_resp.json().get("roles") or roles_resp.json()
        member_role = next(r for r in roles if r.get("name") == "member")

        tokens: list[str] = []
        uids: list[str] = []
        for idx in (1, 2):
            email = f"c5user{idx}@c5-format.test"
            pwd = f"UserStrong#{idx}2026"
            rc = await self.client.post(
                "/api/rbac/users",
                headers=admin_headers,
                json={
                    "email": email,
                    "name": f"测试用户{idx}",
                    "password": pwd,
                    "role_ids": [member_role["id"]],
                },
            )
            self.assertIn(rc.status_code, (200, 201), rc.text)
            rl = await self.client.post("/api/auth/login", json={"email": email, "password": pwd})
            self.assertEqual(rl.status_code, 200, rl.text)
            tokens.append(rl.json()["token"])
            uids.append(str(rl.json()["user"]["id"]))

        h_u1 = {"Authorization": f"Bearer {tokens[0]}"}
        h_u2 = {"Authorization": f"Bearer {tokens[1]}"}

        # User1 与 User2 各自上传并排版一份文档
        u1_res = await self.client.post(
            "/api/format/format",
            headers=h_u1,
            params={"template": "通用标准标书"},
            files={"file": ("u1_secret.docx", _make_sample_docx_bytes(heading="一、用户1机密方案"), DOCX_MIME)},
        )
        self.assertEqual(u1_res.status_code, 200, u1_res.text)
        u1_data = u1_res.json()["data"]
        u1_file = u1_data["output_file_name"]
        u1_orig = u1_data["uploaded_file_name"]
        u1_full_path = u1_data["output_path"]

        u2_res = await self.client.post(
            "/api/format/format",
            headers=h_u2,
            params={"template": "通用标准标书"},
            files={"file": ("u2_own.docx", _make_sample_docx_bytes(heading="一、用户2自有方案"), DOCX_MIME)},
        )
        self.assertEqual(u2_res.status_code, 200, u2_res.text)
        u2_file = u2_res.json()["data"]["output_file_name"]

        # 3a) 各类路径穿越 / 绝对路径 / 非法扩展名 -> 严格 400
        bad_refs = [
            f"../{uids[0]}/{u1_file}",
            "../../etc/passwd",
            f"..\\{uids[0]}\\{u1_file}",
            f"{uids[0]}/{u1_file}",
            u1_full_path,
            "not_a_word.txt",
            "   ",
        ]
        for bad in bad_refs:
            resp = await self.client.post(
                "/api/format/iterate",
                headers=h_u2,
                json={"source_file_name": bad, "action": "format"},
            )
            self.assertIn(resp.status_code, (400, 403, 404), f"路径穿越载荷 {bad!r} 应被拒绝: {resp.text}")
            self.assertEqual(resp.status_code, 400, f"非法文件名 {bad!r} 应直接返回 400")

        # 3b) User2 直接传 User1 的真实 source_file_name -> 严格 404（按当前用户目录隔离，无法访问他人产物）
        cross_src = await self.client.post(
            "/api/format/iterate",
            headers=h_u2,
            json={"source_file_name": u1_file, "action": "format"},
        )
        self.assertIn(cross_src.status_code, (403, 404), cross_src.text)

        # 3c) User2 在 revision 动作中把 User1 的原稿塞入 original_file_name -> 严格 404/403
        cross_orig = await self.client.post(
            "/api/format/iterate",
            headers=h_u2,
            json={
                "source_file_name": u2_file,
                "original_file_name": u1_orig,
                "action": "revision",
            },
        )
        self.assertIn(cross_orig.status_code, (403, 404), cross_orig.text)

        # 3d) 符号链接逃逸：即使 User2 目录内存在指向 User1 文件的符号链接 -> 严格 403
        u2_dir = get_settings().get_uploads_dir() / "formatted" / uids[1]
        symlink_name = "escape_link.docx"
        (u2_dir / symlink_name).symlink_to(Path(u1_full_path))
        symlink_resp = await self.client.post(
            "/api/format/iterate",
            headers=h_u2,
            json={"source_file_name": symlink_name, "action": "check"},
        )
        self.assertEqual(symlink_resp.status_code, 403, symlink_resp.text)

        # 3e) User1 访问自己受控目录内的产物正常放行
        own_ok = await self.client.post(
            "/api/format/iterate",
            headers=h_u1,
            json={"source_file_name": u1_file, "action": "check"},
        )
        self.assertEqual(own_ok.status_code, 200, own_ok.text)
        self.assertTrue(own_ok.json()["success"])

    # ── 4. B1 去重键隔离：同文件不同 style_overrides 产生不同 dedup_key 不串单 ──

    async def test_async_dedup_key_isolates_distinct_style_overrides_and_reuses_equivalent_ones(self) -> None:
        os.environ["BMP_WORD_TASK_MAX_CONCURRENT"] = "10"
        doc_bytes = _make_sample_docx_bytes(heading="一、去重键隔离验证")
        release_all = asyncio.Event()

        async def _hold_doc(task, *, temp_path, template, mode, orig_filename, **kwargs):
            await release_all.wait()
            return {
                "success": True,
                "data": {
                    "temp_path": str(temp_path),
                    "applied_overrides": kwargs.get("style_overrides") or {},
                },
                "tool": mode,
                "filename": orig_filename,
            }

        with patch.object(format_doc_router, "_do_doc_format_task", side_effect=_hold_doc):
            r_default = await self.client.post(
                "/api/format/format",
                params={"template": "通用标准标书", "mode": "format", "async_mode": "true"},
                files={"file": ("same.docx", doc_bytes, DOCX_MIME)},
            )
            r_ov1 = await self.client.post(
                "/api/format/format",
                params={
                    "template": "通用标准标书",
                    "mode": "format",
                    "async_mode": "true",
                    "style_overrides": json.dumps({"body_size_pt": 12, "margin_left_cm": 2.8}),
                },
                files={"file": ("same.docx", doc_bytes, DOCX_MIME)},
            )
            r_ov2 = await self.client.post(
                "/api/format/format",
                params={
                    "template": "通用标准标书",
                    "mode": "format",
                    "async_mode": "true",
                    "style_overrides": json.dumps({"body_size_pt": 10.5, "margin_left_cm": 2.8}),
                },
                files={"file": ("same.docx", doc_bytes, DOCX_MIME)},
            )
            # 与 r_ov1 参数语义完全等价（仅键顺序与 12 / 12.0 表示不同）-> 应准确幂等复用 r_ov1
            r_ov1_dup = await self.client.post(
                "/api/format/format",
                params={
                    "template": "通用标准标书",
                    "mode": "format",
                    "async_mode": "true",
                    "style_overrides": json.dumps({"margin_left_cm": 2.8, "body_size_pt": 12.0}),
                },
                files={"file": ("same.docx", doc_bytes, DOCX_MIME)},
            )

            for r in (r_default, r_ov1, r_ov2):
                self.assertEqual(r.status_code, 200, r.text)
                self.assertFalse(r.json()["already_running"])

            tid_def = r_default.json()["task_id"]
            tid_ov1 = r_ov1.json()["task_id"]
            tid_ov2 = r_ov2.json()["task_id"]
            self.assertEqual(len({tid_def, tid_ov1, tid_ov2}), 3, "不同 style_overrides 绝不能串单复用")

            self.assertEqual(r_ov1_dup.status_code, 200, r_ov1_dup.text)
            self.assertTrue(r_ov1_dup.json()["already_running"])
            self.assertEqual(r_ov1_dup.json()["task_id"], tid_ov1)

            tm = TaskManager.instance()
            keys = {
                tm.get_task(tid_def).meta["dedup_key"],
                tm.get_task(tid_ov1).meta["dedup_key"],
                tm.get_task(tid_ov2).meta["dedup_key"],
            }
            self.assertEqual(len(keys), 3, "相同文件不同 style_overrides 必须生成不同 dedup_key")

            release_all.set()
            for tid in (tid_def, tid_ov1, tid_ov2):
                done = await _wait_for_task_terminal(tid)
                self.assertEqual(done.status, TaskStatus.COMPLETED)

        # 同样验证 /api/format/iterate 异步模式对不同 style_overrides 生成不同 dedup_key
        seed_res = await self.client.post(
            "/api/format/format",
            params={"template": "通用标准标书"},
            files={"file": ("iter_dedup.docx", doc_bytes, DOCX_MIME)},
        )
        src_name = seed_res.json()["data"]["output_file_name"]
        release_iter = asyncio.Event()

        async def _hold_iter(task, *, temp_path, template, mode, orig_filename, **kwargs):
            await release_iter.wait()
            return {"success": True, "data": {"output_path": str(temp_path)}, "tool": mode, "filename": orig_filename}

        with patch.object(format_doc_router, "_do_doc_format_task", side_effect=_hold_iter):
            ri1 = await self.client.post(
                "/api/format/iterate",
                params={"async_mode": "true"},
                json={"source_file_name": src_name, "action": "format", "style_overrides": {"line_spacing": 1.25}},
            )
            ri2 = await self.client.post(
                "/api/format/iterate",
                params={"async_mode": "true"},
                json={"source_file_name": src_name, "action": "format", "style_overrides": {"line_spacing": 1.5}},
            )
            self.assertEqual(ri1.status_code, 200, ri1.text)
            self.assertEqual(ri2.status_code, 200, ri2.text)
            self.assertNotEqual(ri1.json()["task_id"], ri2.json()["task_id"])
            tm = TaskManager.instance()
            self.assertNotEqual(
                tm.get_task(ri1.json()["task_id"]).meta["dedup_key"],
                tm.get_task(ri2.json()["task_id"]).meta["dedup_key"],
            )
            release_iter.set()
            await _wait_for_task_terminal(ri1.json()["task_id"])
            await _wait_for_task_terminal(ri2.json()["task_id"])

    # ── 5. 越界与非法 style_overrides 数值范围校验 ────────────────────────────

    async def test_invalid_or_out_of_bounds_style_overrides_return_400(self) -> None:
        doc_bytes = _make_sample_docx_bytes()
        invalid_payloads = [
            "{not-valid-json",
            json.dumps({"body_size_pt": 2.0}),
            json.dumps({"body_size_pt": 99.0}),
            json.dumps({"margin_left_cm": 0.1}),
            json.dumps({"margin_top_cm": 12.0}),
            json.dumps({"line_spacing": 0.3}),
            json.dumps({"line_spacing": 7.5}),
            json.dumps({"line_spacing": 150}),
            json.dumps({"first_line_indent_chars": -1}),
            json.dumps({"first_line_indent_chars": 12}),
            json.dumps({"unknown_param": 123}),
            json.dumps({"header_text": "非法\n换行页眉"}),
        ]
        for raw_ov in invalid_payloads:
            r = await self.client.post(
                "/api/format/format",
                params={"template": "通用标准标书", "style_overrides": raw_ov},
                files={"file": ("bad_ov.docx", doc_bytes, DOCX_MIME)},
            )
            self.assertEqual(r.status_code, 400, f"非法覆盖参数 {raw_ov!r} 必须返回 400，实际: {r.status_code} {r.text}")


if __name__ == "__main__":
    unittest.main()
