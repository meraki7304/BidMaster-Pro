"""标书正文占位符生成、证照自动贴图/配对/动态水印、过期拦截与暗标防废标保护测试。"""
from __future__ import annotations

import asyncio
import hashlib
import io
import os
import tempfile
import unittest
import zipfile
from datetime import date, timedelta
from pathlib import Path
from unittest.mock import patch

import httpx
from docx import Document
from PIL import Image

from core.settings import get_settings, reset_settings
from core.task_manager import TaskManager, TaskStatus
from services.database import async_session, close_db, init_db
from services.format import watermark as wm_mod
from services.format.skills.docx_format_skill import RE_FIG_CAPTION, RE_FIGURE_PLACEHOLDER
from services.generate.skills.content_gen_skill import ContentGenSkill, lint_bid_text
from services.main import app
from services.models import Chapter, Project, User
from services.routers import auth as auth_router
from services.routers.rbac import seed_rbac_defaults


def _make_png_bytes(width: int = 900, height: int = 600, color=(255, 255, 255)) -> bytes:
    buf = io.BytesIO()
    img = Image.new("RGB", (width, height), color)
    img.save(buf, format="PNG")
    return buf.getvalue()


def _extract_all_docx_text(doc: Document) -> str:
    parts = [p.text for p in doc.paragraphs]
    for tbl in doc.tables:
        for row in tbl.rows:
            for cell in row.cells:
                parts.append(cell.text)
    return "\n".join(parts)


class BidExportAssemblyAndDarkBidTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self._orig_env = os.environ.copy()
        self._tmp_dir = tempfile.TemporaryDirectory()
        self._root = Path(self._tmp_dir.name)

        os.environ["BMP_DEBUG"] = "false"
        os.environ["BMP_DB_TYPE"] = "sqlite"
        os.environ["BMP_DATA_DIR"] = str(self._root)
        os.environ["BMP_SQLITE_PATH"] = str(self._root / "test_export.db")
        os.environ["BMP_AUTH_ENABLED"] = "false"
        os.environ["BMP_ADMIN_EMAIL"] = "admin@export.test"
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
        wm_mod.clear_watermark_font_cache()
        self._tmp_dir.cleanup()

    async def _create_project_with_chapter(
        self,
        name: str,
        chapter_title: str,
        chapter_content: str,
        *,
        export_template: str | None = None,
    ) -> str:
        async with async_session()() as db:
            from sqlalchemy import select

            user = (await db.execute(select(User).limit(1))).scalar_one()
            cfg = {"export_template": export_template} if export_template else {}
            proj = Project(user_id=user.id, name=name, status="generating", config=cfg)
            db.add(proj)
            await db.flush()
            ch = Chapter(
                project_id=proj.id,
                title=chapter_title,
                content=chapter_content,
                mode="A",
                status="generated",
                word_count=len(chapter_content),
                sort_order=0,
            )
            db.add(ch)
            await db.commit()
            return str(proj.id)

    async def test_content_gen_skill_placeholder_rules_dark_bid_and_lint(self) -> None:
        # 1. 明标商务章应注入占位符规则与公开企业摘要
        msgs = ContentGenSkill.build_messages(
            mode="A",
            title="第一章 商务资信与资格证明文件",
            chapter_outline='{"title":"商务资信与资格证明文件"}',
            company_context="企业全称：测试科技（推荐写占位符 {{company.name}}）",
            is_dark_bid=False,
        )
        self.assertIn("{{legal_rep.id_no}}", msgs[0]["content"])
        self.assertIn("{{shareholders.table}}", msgs[0]["content"])
        self.assertIn("[[证照:", msgs[0]["content"])
        self.assertIn("测试科技", msgs[1]["content"])

        # 2. 暗标模式严禁注入 company_context，且必须注入盲评禁令
        dark_msgs = ContentGenSkill.build_messages(
            mode="A",
            title="第二章 技术方案",
            chapter_outline='{"title":"技术方案"}',
            company_context="绝不能出现的企业名称：机密公司XYZ",
            is_dark_bid=True,
        )
        self.assertIn("技术标暗标", dark_msgs[0]["content"])
        self.assertNotIn("机密公司XYZ", dark_msgs[0]["content"])
        self.assertNotIn("机密公司XYZ", dark_msgs[1]["content"])

        # 3. lint_bid_text 返回 company_placeholders 与 cert_placeholders
        sample = (
            "投标人：{{company.name}}，代码 {{company.credit_code}}，法人身份证号 {{legal_rep.id_no}}。\n"
            "[[证照:business_license]]\n"
            "[[证照：legal_rep_id_front]]\n"
            "响应时间 15ms，符合 GB/T 22239 标准。"
        )
        lint = lint_bid_text(sample)
        self.assertEqual(
            lint["company_placeholders"],
            ["{{company.name}}", "{{company.credit_code}}", "{{legal_rep.id_no}}"],
        )
        self.assertEqual(
            lint["cert_placeholders"],
            ["[[证照:business_license]]", "[[证照:legal_rep_id_front]]"],
        )
        # 空文本也包含这两个键
        empty_lint = lint_bid_text("")
        self.assertEqual(empty_lint["company_placeholders"], [])
        self.assertEqual(empty_lint["cert_placeholders"], [])

    async def test_watermark_cjk_rendering_and_pymupdf_china_ss_fallback(self) -> None:
        src_path = self._root / "cert_orig.png"
        src_bytes = _make_png_bytes(1000, 700, color=(255, 255, 255))
        src_path.write_bytes(src_bytes)
        orig_sha = hashlib.sha256(src_bytes).hexdigest()

        # 1. 默认字体路径渲染水印且不修改原图
        out1 = self._root / "wm_default.png"
        wm_mod.clear_watermark_font_cache()
        wm_mod.apply_diagonal_watermark(src_path, out1, "仅供《智慧政务平台》投标使用，他用无效")
        self.assertTrue(out1.is_file())
        self.assertEqual(hashlib.sha256(src_path.read_bytes()).hexdigest(), orig_sha)
        with Image.open(out1) as im1:
            # 确认纯白底图上确实绘制了非纯白（红色半透明）水印像素
            non_white = sum(1 for px in im1.getdata() if px != (255, 255, 255))
            self.assertGreater(non_white, 500)

        # 2. 模拟无任何系统字体，强制走 pymupdf.Font("china-ss").buffer 兜底
        out2 = self._root / "wm_china_ss.png"
        wm_mod.clear_watermark_font_cache()
        with patch.object(wm_mod, "_discover_system_cjk_font_path", return_value=None):
            kind, ref = wm_mod.resolve_watermark_font_source()
            self.assertEqual((kind, ref), ("pymupdf_china_ss", "china-ss"))
            wm_mod.apply_diagonal_watermark(src_path, out2, "仅供《零字体容器测试》投标使用，他用无效")
            self.assertTrue(out2.is_file())
            with Image.open(out2) as im2:
                non_white2 = sum(1 for px in im2.getdata() if px != (255, 255, 255))
                self.assertGreater(non_white2, 500)
        wm_mod.clear_watermark_font_cache()

    async def test_cover_autofill_binding_and_full_docx_assembly_with_id_pairing_and_watermark(self) -> None:
        soon_date = (date.today() + timedelta(days=10)).strftime("%Y-%m-%d")
        valid_date = (date.today() + timedelta(days=365)).strftime("%Y-%m-%d")

        # 创建完整企业档案（authorized_rep_phone 故意留空，测试【待补】回填）
        r_prof = await self.client.post(
            "/api/company/profiles",
            json={
                "name": "星河智能科技有限公司",
                "short_name": "星河智能",
                "credit_code": "91110108MA01999888",
                "registered_capital": "5000万元人民币",
                "registered_address": "北京市海淀区中关村软件园1号楼",
                "bank_name": "中国建设银行海淀支行",
                "bank_account": "1100101234567890001",
                "legal_rep_name": "张建国",
                "legal_rep_id_no": "110108197808081234",
                "authorized_rep_name": "李明华",
                "authorized_rep_id_no": "110108199006065678",
                "authorized_rep_phone": "",
                "shareholders": [
                    {
                        "name": "张建国",
                        "shareholder_type": "自然人",
                        "id_no": "110108197808081234",
                        "ratio": "65%",
                        "capital": "3250万元",
                    },
                    {
                        "name": "北京星河投资合伙企业",
                        "shareholder_type": "法人/机构",
                        "id_no": "91110108MA02777666",
                        "ratio": "35%",
                        "capital": "1750万元",
                    },
                ],
            },
        )
        self.assertEqual(r_prof.status_code, 200, r_prof.text)
        pid = r_prof.json()["profile"]["id"]

        # 上传营业执照、法人身份证正反面、临期完税证明
        for slot, title, exp, color in (
            ("business_license", "营业执照副本", valid_date, (250, 250, 250)),
            ("legal_rep_id_front", "法人身份证人像面", valid_date, (245, 250, 255)),
            ("legal_rep_id_back", "法人身份证国徽面", valid_date, (255, 250, 245)),
            ("tax_social_proof", "2026年完税证明", soon_date, (248, 255, 248)),
        ):
            up = await self.client.post(
                f"/api/company/profiles/{pid}/assets",
                files={"file": (f"{slot}.png", _make_png_bytes(1000, 640, color=color), "image/png")},
                data={"slot_key": slot, "title": title, "expires_at": exp},
            )
            self.assertEqual(up.status_code, 200, up.text)

        # 记录营业执照原始磁盘 PNG 哈希，确保导出加水印绝不污染原图
        bl_files = list((get_settings().get_company_assets_dir() / pid).glob("*/page_1.png"))
        orig_hashes = {p: hashlib.sha256(p.read_bytes()).hexdigest() for p in bl_files}

        chapter_md = "\n".join([
            "一、投标人基本情况",
            "本投标人全称为{{company.name}}，统一社会信用代码为{{company.credit_code}}，注册地址位于{{company.address}}，基本户账号为{{company.bank_account}}。",
            "法定代表人{{legal_rep.name}}（身份证号：{{legal_rep.id_no}}），授权代表{{authorized_rep.name}}（联系电话：{{authorized_rep.phone}}）。",
            "",
            "| 项目 | 内容 |",
            "| --- | --- |",
            "| 投标人名称 | {{company.name}} |",
            "| 开户银行 | {{company.bank_name}} |",
            "",
            "二、股东出资结构",
            "{{shareholders.table}}",
            "",
            "三、企业证照与身份证明原件",
            "[[证照:business_license]]",
            "[[证照:legal_rep_id_front]]",
            "[[证照:legal_rep_id_back]]",
            "[[证照:cmmi]]",
        ])
        project_id = await self._create_project_with_chapter(
            "智慧园区信息化项目",
            "第一章 资格审查与商务响应",
            chapter_md,
        )

        # 1. 封面自动填充验证
        cov_r = await self.client.get(f"/api/format/project/{project_id}/cover")
        self.assertEqual(cov_r.status_code, 200, cov_r.text)
        cov_data = cov_r.json()
        self.assertEqual(cov_data["company_profile_id"], pid)
        self.assertEqual(cov_data["cover"]["bidder_name"], "星河智能科技有限公司")
        self.assertEqual(cov_data["cover"]["legal_rep"], "张建国")
        self.assertEqual(cov_data["cover"]["authorized_rep"], "李明华")

        # 2. 项目绑定与自定义水印持久化
        bind_put = await self.client.put(
            f"/api/company/projects/{project_id}/binding",
            json={
                "company_profile_id": pid,
                "export_watermark": {
                    "enabled": True,
                    "text": "仅供《智慧园区信息化项目》投标使用，他用无效",
                },
            },
        )
        self.assertEqual(bind_put.status_code, 200, bind_put.text)
        bind_get = await self.client.get(f"/api/company/projects/{project_id}/binding")
        self.assertEqual(bind_get.json()["company_profile_id"], pid)
        self.assertTrue(bind_get.json()["export_watermark"]["enabled"])

        # 3. 导出前体检接口验证
        chk_r = await self.client.post(f"/api/company/projects/{project_id}/export-check", json={})
        self.assertEqual(chk_r.status_code, 200, chk_r.text)
        report = chk_r.json()
        self.assertFalse(report["is_dark_bid"])
        self.assertFalse(report["has_blocking_expired_certs"])
        self.assertFalse(report["can_export_cleanly"])  # 缺 authorized_rep.phone 与 cmmi
        self.assertEqual([x["placeholder"] for x in report["missing_profile_fields"]], ["{{authorized_rep.phone}}"])
        self.assertEqual([x["slot_key"] for x in report["missing_certificates"]], ["cmmi"])
        self.assertEqual(len(report["expiring_soon_certificates"]), 1)
        self.assertEqual(report["expiring_soon_certificates"][0]["slot_key"], "tax_social_proof")

        # 4. 导出 Word 并深度校验组装结果
        exp_r = await self.client.get(
            f"/api/generate/{project_id}/export/docx",
            params={"template": "通用标准标书"},
        )
        self.assertEqual(exp_r.status_code, 200, exp_r.text)
        doc = Document(io.BytesIO(exp_r.content))
        full_text = _extract_all_docx_text(doc)

        # 所有已填占位符均已精准替换（含敏感身份证号、银行账号、表格内占位符）
        self.assertIn("星河智能科技有限公司", full_text)
        self.assertIn("91110108MA01999888", full_text)
        self.assertIn("1100101234567890001", full_text)
        self.assertIn("110108197808081234", full_text)
        self.assertIn("中国建设银行海淀支行", full_text)
        # 缺失字段替换成【待补：...】，无残留原始占位符
        self.assertIn("【待补：授权代表电话】", full_text)
        self.assertNotIn("{{company.", full_text)
        self.assertNotIn("{{legal_rep.", full_text)
        self.assertNotIn("{{authorized_rep.", full_text)
        self.assertNotIn("{{shareholders.table}}", full_text)
        self.assertNotIn("[[证照:", full_text)

        # 股东名单渲染成 6 列标准 Word 表格
        sh_tables = [
            t for t in doc.tables
            if len(t.rows) == 3 and len(t.columns) == 6 and "股东名称/姓名" in t.cell(0, 1).text
        ]
        self.assertEqual(len(sh_tables), 1)
        self.assertIn("北京星河投资合伙企业", sh_tables[0].cell(2, 1).text)
        self.assertIn("91110108MA02777666", sh_tables[0].cell(2, 3).text)

        # 证照原件嵌入：营业执照(1) + 法人身份证正反面(2) = 3 张图片
        self.assertEqual(len(doc.inline_shapes), 3)

        # 校验图题注满足 RE_FIG_CAPTION 且缺失证照占位满足 RE_FIGURE_PLACEHOLDER
        caption_paras = [p.text.strip() for p in doc.paragraphs if "法定代表人身份证（正反面）" in p.text]
        self.assertEqual(len(caption_paras), 1)
        self.assertRegex(caption_paras[0], RE_FIG_CAPTION)

        miss_paras = [p.text.strip() for p in doc.paragraphs if "缺少证照原件" in p.text and "cmmi" in p.text]
        self.assertEqual(len(miss_paras), 1)
        self.assertRegex(miss_paras[0], RE_FIGURE_PLACEHOLDER)

        # 校验原盘证照原图字节哈希完全未被水印改动
        for p_file, expected_sha in orig_hashes.items():
            self.assertEqual(hashlib.sha256(p_file.read_bytes()).hexdigest(), expected_sha)

        # 5. 打包接口（仅 Word，验证参数透传）
        pkg_r = await self.client.get(
            f"/api/generate/{project_id}/export/package",
            params={"template": "通用标准标书", "include_pdf": "false", "enable_watermark": "true"},
        )
        self.assertEqual(pkg_r.status_code, 200, pkg_r.text)
        with zipfile.ZipFile(io.BytesIO(pkg_r.content), "r") as zf:
            names = zf.namelist()
            self.assertTrue(any(n.endswith(".docx") for n in names))

    async def test_expired_certificate_blocking_gate_and_draft_override(self) -> None:
        r_prof = await self.client.post("/api/company/profiles", json={"name": "晨光网络科技有限公司"})
        pid = r_prof.json()["profile"]["id"]

        # 上传一份已过期 ISO9001 证照
        up = await self.client.post(
            f"/api/company/profiles/{pid}/assets",
            files={"file": ("iso9001.png", _make_png_bytes(800, 1100), "image/png")},
            data={
                "slot_key": "iso_9001",
                "title": "ISO9001质量管理体系认证",
                "expires_at": "2020-01-01",
            },
        )
        self.assertEqual(up.status_code, 200)
        self.assertEqual(up.json()["asset"]["expiry_status"], "expired")

        project_id = await self._create_project_with_chapter(
            "政务云运维项目",
            "第一章 质量保障体系",
            "我公司通过质量体系认证，证书原件如下：\n[[证照:iso_9001]]",
        )

        # 1. export-check 必须标红阻塞
        chk = await self.client.post(f"/api/company/projects/{project_id}/export-check", json={})
        self.assertEqual(chk.status_code, 200)
        rep = chk.json()
        self.assertTrue(rep["has_blocking_expired_certs"])
        self.assertFalse(rep["can_export_cleanly"])
        self.assertTrue(rep["expired_certificates"][0]["referenced"])

        # 2. 同步导出 Word 默认返回 400 拦截
        blocked_docx = await self.client.get(f"/api/generate/{project_id}/export/docx")
        self.assertEqual(blocked_docx.status_code, 400)
        self.assertIn("导出已拦截", blocked_docx.json()["detail"])

        # 3. 异步导出任务默认返回 400 拦截
        blocked_task = await self.client.post(
            f"/api/generate/{project_id}/export-task/docx",
            json={"template": "通用标准标书"},
        )
        self.assertEqual(blocked_task.status_code, 400)
        self.assertIn("导出已拦截", blocked_task.json()["detail"])

        # 4. 显式传入 allow_expired_certs=true 允许导出草稿
        ok_docx = await self.client.get(
            f"/api/generate/{project_id}/export/docx",
            params={"allow_expired_certs": "true"},
        )
        self.assertEqual(ok_docx.status_code, 200, ok_docx.text)

        # 5. 异步导出任务带 allow_expired_certs=true 成功完成
        ok_task = await self.client.post(
            f"/api/generate/{project_id}/export-task/docx",
            json={"template": "通用标准标书", "allow_expired_certs": True},
        )
        self.assertEqual(ok_task.status_code, 200, ok_task.text)
        task_id = ok_task.json()["task_id"]
        tm = TaskManager.instance()
        for _ in range(100):
            t = tm.get_task(task_id)
            if t and t.status in (TaskStatus.COMPLETED, TaskStatus.FAILED, TaskStatus.CANCELLED):
                break
            await asyncio.sleep(0.05)
        final_t = tm.get_task(task_id)
        self.assertIsNotNone(final_t)
        self.assertEqual(final_t.status, TaskStatus.COMPLETED, final_t.error)

    async def test_dark_bid_strict_guard_blocks_cover_profile_and_certs_and_detects_leaks(self) -> None:
        r_prof = await self.client.post(
            "/api/company/profiles",
            json={
                "name": "星河智能科技有限公司",
                "short_name": "星河智能",
                "credit_code": "91110108MA01999888",
                "legal_rep_name": "张建国",
                "legal_rep_id_no": "110108197808081234",
                "shareholders": [
                    {"name": "张建国", "shareholder_type": "自然人", "id_no": "110108197808081234", "ratio": "100%", "capital": "5000万元"}
                ],
            },
        )
        pid = r_prof.json()["profile"]["id"]

        # 上传营业执照与已过期 ISO9001（暗标不嵌证照，因此过期证照不应阻断暗标导出）
        await self.client.post(
            f"/api/company/profiles/{pid}/assets",
            files={"file": ("bl.png", _make_png_bytes(800, 600), "image/png")},
            data={"slot_key": "business_license", "title": "营业执照", "expires_at": "2035-01-01"},
        )
        await self.client.post(
            f"/api/company/profiles/{pid}/assets",
            files={"file": ("iso.png", _make_png_bytes(800, 600), "image/png")},
            data={"slot_key": "iso_9001", "title": "过期ISO9001", "expires_at": "2019-01-01"},
        )

        # 正文同时包含企业占位符、证照占位符、以及一处明文公司名泄露
        chapter_md = "\n".join([
            "一、总体方案概述",
            "{{company.name}}将为本项目提供高可用架构。法人证件号：{{legal_rep.id_no}}。",
            "{{shareholders.table}}",
            "[[证照:business_license]]",
            "[[证照:iso_9001]]",
            "特别说明：此前星河智能科技有限公司已实施类似架构。",
        ])
        project_id = await self._create_project_with_chapter(
            "暗标技术方案评审项目",
            "第一章 总体技术方案",
            chapter_md,
            export_template="技术标暗标",
        )

        # 1. export-check 激活暗标守卫并检出明文泄露
        chk = await self.client.post(
            f"/api/company/projects/{project_id}/export-check",
            json={"template": "技术标暗标"},
        )
        self.assertEqual(chk.status_code, 200, chk.text)
        rep = chk.json()
        self.assertTrue(rep["is_dark_bid"])
        self.assertFalse(rep["has_blocking_expired_certs"])
        self.assertTrue(rep["dark_bid_guard"]["active"])
        self.assertGreaterEqual(rep["dark_bid_guard"]["blocked_placeholder_count"], 3)
        self.assertGreaterEqual(rep["dark_bid_guard"]["blocked_cert_count"], 2)
        leak_labels = {x["field_label"] for x in rep["dark_bid_guard"]["literal_leaks"]}
        self.assertIn("企业全称", leak_labels)
        self.assertFalse(rep["can_export_cleanly"])

        # 2. 正文含明文企业全称时，正式暗标 Word 导出必须被 400 精准拦截（含企业全称定位）
        blocked_exp = await self.client.get(
            f"/api/generate/{project_id}/export/docx",
            params={"template": "技术标暗标"},
        )
        self.assertEqual(blocked_exp.status_code, 400, blocked_exp.text)
        blocked_body = blocked_exp.json()
        self.assertEqual(blocked_body.get("code"), "DARK_BID_IDENTITY_LEAK")
        self.assertIn("星河智能科技有限公司", blocked_body.get("detail", ""))
        self.assertIn("第一章 总体技术方案", blocked_body.get("detail", ""))
        blocked_leaks = blocked_body.get("dark_bid_leaks") or blocked_body.get("leaks") or []
        self.assertTrue(
            any(
                x.get("field_label") == "企业全称"
                and x.get("matched_text") == "星河智能科技有限公司"
                for x in blocked_leaks
            ),
            blocked_body,
        )

        # 3. 去掉明文企业全称（保留 {{company.name}} 等占位符与证照标记）后，重新导出技术标暗标 Word：
        #    无封面、0 张证照图片、占位符已脱敏清除、{{company.name}} 变为「投标人」
        ch_list_resp = await self.client.get(f"/api/generate/{project_id}/chapters")
        self.assertEqual(ch_list_resp.status_code, 200, ch_list_resp.text)
        chapter_id = ch_list_resp.json()["chapters"][0]["id"]
        clean_chapter_md = "\n".join([
            "一、总体方案概述",
            "{{company.name}}将为本项目提供高可用架构。法人证件号：{{legal_rep.id_no}}。",
            "{{shareholders.table}}",
            "[[证照:business_license]]",
            "[[证照:iso_9001]]",
            "特别说明：此前投标人已实施类似架构。",
        ])
        upd_resp = await self.client.put(
            f"/api/generate/{project_id}/content/{chapter_id}",
            json={"content": clean_chapter_md},
        )
        self.assertEqual(upd_resp.status_code, 200, upd_resp.text)

        exp = await self.client.get(
            f"/api/generate/{project_id}/export/docx",
            params={"template": "技术标暗标"},
        )
        self.assertEqual(exp.status_code, 200, exp.text)
        doc = Document(io.BytesIO(exp.content))
        full_text = _extract_all_docx_text(doc)

        # 0 张证照图片嵌入
        self.assertEqual(len(doc.inline_shapes), 0)
        # 强制无正式封面（无 BidCover 段落，无“投 标 文 件”封面字样）
        cover_paras = [p for p in doc.paragraphs if p.style and p.style.name == "BidCover"]
        self.assertEqual(len(cover_paras), 0)
        # {{company.name}} -> 投标人，其余占位符与敏感值不出现
        self.assertIn("投标人将为本项目提供高可用架构", full_text)
        self.assertNotIn("星河智能科技有限公司", full_text)
        self.assertNotIn("110108197808081234", full_text)
        self.assertNotIn("91110108MA01999888", full_text)
        self.assertNotIn("{{", full_text)
        self.assertNotIn("[[证照:", full_text)
        self.assertEqual(len(doc.tables), 0)


if __name__ == "__main__":
    unittest.main()
