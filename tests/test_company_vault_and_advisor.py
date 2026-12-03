"""企业档案、证照原件库、RBAC 敏感脱敏与「文件放哪儿？」归类助手单元测试。"""
from __future__ import annotations

import io
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import httpx
import pymupdf
from PIL import Image
from sqlalchemy import select

from core.settings import get_settings, reset_settings
from services.company_vault import (
    build_llm_safe_company_context,
    resolve_asset_path,
)
from services.database import async_session, close_db, init_db
from services.main import app
from services.models import (
    CompanyAsset,
    CompanyProfile,
    RBACPermission,
    RBACRole,
    RBACRolePermission,
    RBACUserRole,
    User,
)
from services.placement_advisor import redact_pii_for_llm
from services.routers import auth as auth_router
from services.routers.rbac import seed_rbac_defaults


def _make_png_bytes(width: int = 800, height: int = 600, color=(240, 244, 248)) -> bytes:
    buf = io.BytesIO()
    img = Image.new("RGB", (width, height), color)
    img.save(buf, format="PNG")
    return buf.getvalue()


def _make_exif_rotated_jpeg_bytes(width: int = 3000, height: int = 1500) -> bytes:
    """生成带 EXIF Orientation=6（需顺时针旋转90°）的大尺寸 JPEG。"""
    buf = io.BytesIO()
    img = Image.new("RGB", (width, height), (220, 235, 250))
    exif = img.getexif()
    exif[0x0112] = 6  # Rotate 90 CW -> 旋转后宽高变为 1500x3000，再按长边 2400 缩放为 1200x2400
    img.save(buf, format="JPEG", exif=exif)
    return buf.getvalue()


def _make_pdf_bytes(page_count: int = 3) -> bytes:
    doc = pymupdf.open()
    try:
        for i in range(page_count):
            page = doc.new_page(width=595, height=842)
            page.insert_text((72, 100), f"Certificate Page {i + 1}", fontsize=20)
        return doc.tobytes()
    finally:
        doc.close()


class CompanyVaultAndAdvisorTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self._orig_env = os.environ.copy()
        self._tmp_dir = tempfile.TemporaryDirectory()
        self._root = Path(self._tmp_dir.name)

        os.environ["BMP_DEBUG"] = "false"
        os.environ["BMP_DB_TYPE"] = "sqlite"
        os.environ["BMP_DATA_DIR"] = str(self._root)
        os.environ["BMP_SQLITE_PATH"] = str(self._root / "test_company.db")
        os.environ["BMP_AUTH_ENABLED"] = "false"
        os.environ["BMP_ADMIN_EMAIL"] = "admin@company.test"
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

    async def test_profile_crud_default_promotion_and_delete_user_fk_safety(self) -> None:
        # 二次 init_db 必须保持幂等
        await init_db()

        meta_resp = await self.client.get("/api/company/meta")
        self.assertEqual(meta_resp.status_code, 200, meta_resp.text)
        meta = meta_resp.json()
        slot_keys = {s["slot_key"] for s in meta["slots"]}
        self.assertIn("business_license", slot_keys)
        self.assertIn("shareholder_id", slot_keys)
        self.assertIn("legal_rep_id_front", slot_keys)
        self.assertTrue(any(p["placeholder"] == "{{shareholders.table}}" for p in meta["placeholders"]))
        self.assertGreaterEqual(len(meta["advisor_examples"]), 6)

        # 创建首个企业档案应自动设为默认
        r1 = await self.client.post(
            "/api/company/profiles",
            json={
                "name": "星河智算科技有限公司",
                "short_name": "星河智算",
                "credit_code": "91110108MA01ABCD12",
                "legal_rep_name": "林致远",
                "legal_rep_id_no": "110101198501011234",
                "shareholders": [
                    {
                        "name": "林致远",
                        "shareholder_type": "自然人",
                        "id_no": "110101198501011234",
                        "ratio": "70%",
                        "capital": "3500万元",
                    }
                ],
            },
        )
        self.assertEqual(r1.status_code, 200, r1.text)
        p1 = r1.json()["profile"]
        self.assertTrue(p1["is_default"])

        # 创建第二个档案，再切换默认，然后删除第二个 -> 第一个应自动晋升为默认
        r2 = await self.client.post(
            "/api/company/profiles",
            json={"name": "星河数字工程有限公司"},
        )
        self.assertEqual(r2.status_code, 200, r2.text)
        p2 = r2.json()["profile"]
        self.assertFalse(p2["is_default"])

        sd = await self.client.post(f"/api/company/profiles/{p2['id']}/set-default")
        self.assertEqual(sd.status_code, 200, sd.text)
        self.assertEqual(sd.json()["default_profile_id"], p2["id"])

        del_r = await self.client.delete(f"/api/company/profiles/{p2['id']}")
        self.assertEqual(del_r.status_code, 200, del_r.text)
        self.assertEqual(del_r.json()["new_default_profile_id"], p1["id"])

        list_r = await self.client.get("/api/company/profiles")
        self.assertEqual(list_r.status_code, 200)
        self.assertEqual(list_r.json()["default_profile_id"], p1["id"])

        # 验证 SQLite PRAGMA foreign_keys=ON 下删除创建过 CompanyProfile 的用户不触发外键冲突
        async with async_session()() as db:
            temp_user = User(email="temp_creator@company.test", name="临时创建人", role="member", password_hash="")
            db.add(temp_user)
            await db.flush()
            prof_row = (await db.execute(select(CompanyProfile).where(CompanyProfile.id == p1["id"]))).scalar_one()
            prof_row.created_by = temp_user.id
            await db.commit()
            temp_uid = temp_user.id

        del_u = await self.client.delete(f"/api/rbac/users/{temp_uid}")
        self.assertEqual(del_u.status_code, 200, del_u.text)

    async def test_asset_upload_image_exif_downscale_pdf_multipage_and_limits(self) -> None:
        r_prof = await self.client.post("/api/company/profiles", json={"name": "青松科技股份有限公司"})
        self.assertEqual(r_prof.status_code, 200)
        pid = r_prof.json()["profile"]["id"]

        # 1. 上传带 EXIF 旋转且超 2400px 的 JPEG（营业执照单实例槽位）
        up1 = await self.client.post(
            f"/api/company/profiles/{pid}/assets",
            files={"file": ("license.jpg", _make_exif_rotated_jpeg_bytes(3000, 1500), "image/jpeg")},
            data={
                "slot_key": "business_license",
                "title": "营业执照副本-旧版",
                "cert_no": "91110108MA000001XX",
                "expires_at": "2035-12-31",
            },
        )
        self.assertEqual(up1.status_code, 200, up1.text)
        a1 = up1.json()["asset"]
        self.assertEqual(a1["page_count"], 1)
        # 3000x1500 旋转 90° 后为 1500x3000，按 2400 上限等比缩放为 1200x2400
        self.assertEqual(a1["width"], 1200)
        self.assertEqual(a1["height"], 2400)
        self.assertEqual(a1["expiry_status"], "valid")

        old_dir = get_settings().get_company_assets_dir() / pid / a1["id"]
        self.assertTrue((old_dir / "page_1.png").is_file())

        # 单实例槽位再次上传应自动替换旧记录并清理旧磁盘目录
        up2 = await self.client.post(
            f"/api/company/profiles/{pid}/assets",
            files={"file": ("license_new.png", _make_png_bytes(1000, 700), "image/png")},
            data={"slot_key": "business_license", "title": "营业执照副本-新版"},
        )
        self.assertEqual(up2.status_code, 200, up2.text)
        a2 = up2.json()["asset"]
        self.assertNotEqual(a2["id"], a1["id"])
        # 有效期留空表示未填写，不再视为长期有效
        self.assertEqual(a2["expiry_status"], "unset")
        self.assertFalse(old_dir.exists())

        # 页面图片接口返回 PNG
        pg_resp = await self.client.get(f"/api/company/assets/{a2['id']}/pages/1")
        self.assertEqual(pg_resp.status_code, 200)
        self.assertEqual(pg_resp.headers["content-type"], "image/png")

        # 2. 多实例槽位上传 3 页与 25 页审计报告 PDF（审计报告默认敏感保护且支持最高 80 页完整上传）
        up_pdf1 = await self.client.post(
            f"/api/company/profiles/{pid}/assets",
            files={"file": ("audit_2025.pdf", _make_pdf_bytes(3), "application/pdf")},
            data={"slot_key": "audit_report", "title": "2025年度审计报告关键页"},
        )
        self.assertEqual(up_pdf1.status_code, 200, up_pdf1.text)
        pdf_asset1 = up_pdf1.json()["asset"]
        self.assertEqual(pdf_asset1["page_count"], 3)
        self.assertTrue(pdf_asset1["is_sensitive"])

        up_pdf2 = await self.client.post(
            f"/api/company/profiles/{pid}/assets",
            files={"file": ("audit_2024.pdf", _make_pdf_bytes(25), "application/pdf")},
            data={"slot_key": "audit_report", "title": "2024年度完整审计报告"},
        )
        self.assertEqual(up_pdf2.status_code, 200, up_pdf2.text)
        self.assertEqual(up_pdf2.json()["asset"]["page_count"], 25)

        # 2b. 支持通过 page_range 直接截取关键页（兼容中文标点），无需外部拆分 PDF
        up_pdf_range = await self.client.post(
            f"/api/company/profiles/{pid}/assets",
            files={"file": ("audit_2023.pdf", _make_pdf_bytes(25), "application/pdf")},
            data={
                "slot_key": "audit_report",
                "title": "2023年度审计报告关键页",
                "page_range": "1～2，24-25",
            },
        )
        self.assertEqual(up_pdf_range.status_code, 200, up_pdf_range.text)
        self.assertEqual(up_pdf_range.json()["asset"]["page_count"], 4)
        self.assertEqual(up_pdf_range.json()["source_page_count"], 25)
        self.assertEqual(up_pdf_range.json()["selected_page_range"], "1～2，24-25")

        # 2c. 非法或越界页码范围返回 400
        for bad_range in ("5-2", "1-30", "abc"):
            bad_r = await self.client.post(
                f"/api/company/profiles/{pid}/assets",
                files={"file": ("audit_bad.pdf", _make_pdf_bytes(10), "application/pdf")},
                data={"slot_key": "audit_report", "page_range": bad_range},
            )
            self.assertEqual(bad_r.status_code, 400, f"expected 400 for page_range={bad_range}")

        assets_resp = await self.client.get(f"/api/company/profiles/{pid}/assets")
        audit_items = [x for x in assets_resp.json()["assets"] if x["slot_key"] == "audit_report"]
        self.assertEqual(len(audit_items), 3)

        for pno in (1, 2, 3):
            r_pg = await self.client.get(f"/api/company/assets/{pdf_asset1['id']}/pages/{pno}")
            self.assertEqual(r_pg.status_code, 200)
            self.assertEqual(r_pg.headers["content-type"], "image/png")

        # 3. 常规证照超 20 页未指定页码范围时拒绝，提示页码截取与参考文档库；指定页码范围则可通过
        too_many = await self.client.post(
            f"/api/company/profiles/{pid}/assets",
            files={"file": ("huge_license.pdf", _make_pdf_bytes(21), "application/pdf")},
            data={"slot_key": "business_license"},
        )
        self.assertEqual(too_many.status_code, 400)
        self.assertIn("页码范围", too_many.json()["detail"])
        self.assertIn("参考文档库", too_many.json()["detail"])

        ranged_ok = await self.client.post(
            f"/api/company/profiles/{pid}/assets",
            files={"file": ("huge_license.pdf", _make_pdf_bytes(21), "application/pdf")},
            data={"slot_key": "business_license", "page_range": "1-2"},
        )
        self.assertEqual(ranged_ok.status_code, 200, ranged_ok.text)
        self.assertEqual(ranged_ok.json()["asset"]["page_count"], 2)

        # 3b. 审计报告超过 80 页上限时拒绝，但按页码范围截取关键页可直接通过
        audit_over = await self.client.post(
            f"/api/company/profiles/{pid}/assets",
            files={"file": ("huge_audit.pdf", _make_pdf_bytes(81), "application/pdf")},
            data={"slot_key": "audit_report"},
        )
        self.assertEqual(audit_over.status_code, 400)
        self.assertIn("80 页", audit_over.json()["detail"])

        audit_over_ranged = await self.client.post(
            f"/api/company/profiles/{pid}/assets",
            files={"file": ("huge_audit.pdf", _make_pdf_bytes(81), "application/pdf")},
            data={"slot_key": "audit_report", "page_range": "1-3,80-81"},
        )
        self.assertEqual(audit_over_ranged.status_code, 200, audit_over_ranged.text)
        self.assertEqual(audit_over_ranged.json()["asset"]["page_count"], 5)

        # 4. 不支持扩展名拒绝
        bad_ext = await self.client.post(
            f"/api/company/profiles/{pid}/assets",
            files={"file": ("doc.docx", b"not-an-image", "application/octet-stream")},
            data={"slot_key": "other_cert"},
        )
        self.assertEqual(bad_ext.status_code, 400)

        # 5. 路径穿越保护测试
        with self.assertRaises(ValueError):
            resolve_asset_path("../outside.png")
        with self.assertRaises(ValueError):
            resolve_asset_path("/etc/passwd")

        # 6. 删除企业档案应级联清理数据库与磁盘整个目录
        prof_disk_dir = get_settings().get_company_assets_dir() / pid
        self.assertTrue(prof_disk_dir.is_dir())
        del_p = await self.client.delete(f"/api/company/profiles/{pid}")
        self.assertEqual(del_p.status_code, 200)
        self.assertFalse(prof_disk_dir.exists())

        # 7. AST 静态校验：确认 company_vault 与 company router 绝不导入向量库 / Embedder，且不使用 import fitz
        import ast

        for rel_py in ("services/company_vault.py", "services/routers/company.py", "services/format/watermark.py"):
            src_path = Path(__file__).resolve().parents[1] / rel_py
            tree = ast.parse(src_path.read_text(encoding="utf-8"))
            imported_names: set[str] = set()
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        imported_names.add(alias.name.lower())
                elif isinstance(node, ast.ImportFrom):
                    mod = (node.module or "").lower()
                    imported_names.add(mod)
                    for alias in node.names:
                        imported_names.add(f"{mod}.{alias.name.lower()}")
            for forbidden in ("chromadb", "embedder", "vector_store", "vectorstore", "fitz"):
                self.assertFalse(
                    any(forbidden in imp for imp in imported_names),
                    f"{rel_py} unexpectedly imports {forbidden}: {imported_names}",
                )

    async def test_team_mode_rbac_masking_and_masked_put_roundtrip(self) -> None:
        # 切换为团队鉴权模式
        os.environ["BMP_AUTH_ENABLED"] = "true"
        await close_db()
        reset_settings()
        await init_db()
        async with async_session()() as db:
            await seed_rbac_defaults(db)

        login_admin = await self.client.post(
            "/api/auth/login",
            json={"email": "admin@company.test", "password": "AdminStrong#2026"},
        )
        self.assertEqual(login_admin.status_code, 200, login_admin.text)
        admin_token = login_admin.json()["token"]
        admin_headers = {"Authorization": f"Bearer {admin_token}"}

        # 管理员创建含完整敏感身份信息的档案 + 敏感法人身份证原件
        r_prof = await self.client.post(
            "/api/company/profiles",
            headers=admin_headers,
            json={
                "name": "云端数科有限公司",
                "credit_code": "91110105MA99887766",
                "phone": "010-88886666",
                "bank_name": "招商银行北京分行",
                "bank_account": "6225880100099988",
                "legal_rep_name": "陈明远",
                "legal_rep_id_no": "110101198205121234",
                "authorized_rep_name": "周小凡",
                "authorized_rep_id_no": "310101199108189876",
                "shareholders": [
                    {
                        "name": "陈明远",
                        "shareholder_type": "自然人",
                        "id_no": "110101198205121234",
                        "ratio": "60%",
                        "capital": "600万元",
                    },
                    {
                        "name": "周小凡",
                        "shareholder_type": "自然人",
                        "id_no": "310101199108189876",
                        "ratio": "40%",
                        "capital": "400万元",
                    },
                ],
            },
        )
        self.assertEqual(r_prof.status_code, 200, r_prof.text)
        pid = r_prof.json()["profile"]["id"]

        up_id = await self.client.post(
            f"/api/company/profiles/{pid}/assets",
            headers=admin_headers,
            files={"file": ("id_front.png", _make_png_bytes(600, 380), "image/png")},
            data={
                "slot_key": "legal_rep_id_front",
                "title": "法人身份证人像面",
                "cert_no": "110101198205121234",
                "notes": "机密原件备注",
            },
        )
        self.assertEqual(up_id.status_code, 200, up_id.text)
        id_asset = up_id.json()["asset"]
        self.assertTrue(id_asset["is_sensitive"])

        # 管理员通过 ?token= 查询参数可正常预览敏感证件原件
        admin_img_r = await self.client.get(
            f"/api/company/assets/{id_asset['id']}/pages/1",
            params={"token": admin_token},
        )
        self.assertEqual(admin_img_r.status_code, 200)
        self.assertEqual(admin_img_r.headers["content-type"], "image/png")

        # 创建普通 member 账号（仅含 company.read，无 company.write / company.sensitive）
        r_writer = await self.client.post(
            "/api/rbac/users",
            headers=admin_headers,
            json={
                "email": "member@company.test",
                "name": "普通成员小王",
                "password": "MemberPass#2026",
                "role_name": "member",
            },
        )
        self.assertEqual(r_writer.status_code, 200, r_writer.text)
        login_writer = await self.client.post(
            "/api/auth/login",
            json={"email": "member@company.test", "password": "MemberPass#2026"},
        )
        self.assertEqual(login_writer.status_code, 200)
        writer_headers = {"Authorization": f"Bearer {login_writer.json()['token']}"}

        # writer 可读列表与详情，但所有敏感字段必须打码，且禁止预览敏感证件原件
        w_detail = await self.client.get(f"/api/company/profiles/{pid}", headers=writer_headers)
        self.assertEqual(w_detail.status_code, 200, w_detail.text)
        w_prof = w_detail.json()["profile"]
        self.assertIn("****", w_prof["legal_rep_id_no"])
        self.assertNotIn("110101198205121234", w_detail.text)
        self.assertNotIn("310101199108189876", w_detail.text)
        self.assertIn("****", w_prof["shareholders"][0]["id_no"])
        self.assertIn("****", w_detail.json()["assets"][0]["cert_no"])
        self.assertTrue(w_detail.json()["assets"][0]["preview_blocked"])

        w_preview = await self.client.get(
            f"/api/company/assets/{id_asset['id']}/pages/1",
            headers=writer_headers,
        )
        self.assertEqual(w_preview.status_code, 403)

        w_write = await self.client.post(
            "/api/company/profiles",
            headers=writer_headers,
            json={"name": "无权新建企业"},
        )
        self.assertEqual(w_write.status_code, 403)

        # 创建一个只有 company.read + company.write（无 company.sensitive）的角色，验证脱敏 PUT 回传保真！
        async with async_session()() as db:
            custom_role = RBACRole(name="basic_editor", display_name="基础档案维护员", is_system=False)
            db.add(custom_role)
            await db.flush()
            perms = (
                await db.execute(
                    select(RBACPermission).where(RBACPermission.code.in_(["company.read", "company.write"]))
                )
            ).scalars().all()
            for p in perms:
                db.add(RBACRolePermission(role_id=custom_role.id, permission_id=p.id))
            from core.security import hash_password

            editor_user = User(
                email="editor@company.test",
                name="基础维护员",
                role="member",
                password_hash=hash_password("EditorPass#2026"),
                is_active=True,
            )
            db.add(editor_user)
            await db.flush()
            db.add(RBACUserRole(user_id=editor_user.id, role_id=custom_role.id))
            await db.commit()

        login_ed = await self.client.post(
            "/api/auth/login",
            json={"email": "editor@company.test", "password": "EditorPass#2026"},
        )
        self.assertEqual(login_ed.status_code, 200)
        ed_headers = {"Authorization": f"Bearer {login_ed.json()['token']}"}

        # editor 拉取脱敏后的档案，修改 phone 并把带 '****' 的敏感字段原样 PUT 回去
        ed_get = await self.client.get(f"/api/company/profiles/{pid}", headers=ed_headers)
        self.assertEqual(ed_get.status_code, 200)
        ed_payload = dict(ed_get.json()["profile"])
        ed_payload["phone"] = "010-99990000"
        ed_put = await self.client.put(f"/api/company/profiles/{pid}", headers=ed_headers, json=ed_payload)
        self.assertEqual(ed_put.status_code, 200, ed_put.text)

        # 管理员读回校验：phone 已更新，所有真实身份证号与股东身份证号完好无损！
        verify_admin = await self.client.get(f"/api/company/profiles/{pid}", headers=admin_headers)
        v_prof = verify_admin.json()["profile"]
        self.assertEqual(v_prof["phone"], "010-99990000")
        self.assertEqual(v_prof["legal_rep_id_no"], "110101198205121234")
        self.assertEqual(v_prof["authorized_rep_id_no"], "310101199108189876")
        self.assertEqual(v_prof["shareholders"][0]["id_no"], "110101198205121234")
        self.assertEqual(v_prof["shareholders"][1]["id_no"], "310101199108189876")

        # 若无 company.sensitive 尝试篡改敏感身份证号为新的明文，必须 403 拒绝
        tamper_payload = dict(ed_payload)
        tamper_payload["legal_rep_id_no"] = "110101199901019999"
        tamper_resp = await self.client.put(
            f"/api/company/profiles/{pid}", headers=ed_headers, json=tamper_payload
        )
        self.assertEqual(tamper_resp.status_code, 403)

    async def test_llm_safe_company_context_strict_pii_boundary(self) -> None:
        profile = CompanyProfile(
            name="星辰信息科技股份有限公司",
            short_name="星辰科技",
            credit_code="91110108MA01XYZZ88",
            registered_capital="5000万元人民币",
            bank_name="中国工商银行中关村支行",
            bank_account="0200004509200012345",
            legal_rep_name="王启明",
            legal_rep_id_no="110108198001018888",
            authorized_rep_name="李思远",
            authorized_rep_id_no="310104199002027777",
            shareholders=[
                {
                    "name": "秘密自然人股东赵六",
                    "shareholder_type": "自然人",
                    "id_no": "440301197505056666",
                    "ratio": "51%",
                    "capital": "2550万元",
                }
            ],
        )
        assets = [
            CompanyAsset(
                slot_key="business_license",
                title="营业执照副本",
                cert_no="91110108MA01XYZZ88",
                issued_by="北京市市场监督管理局",
                expires_at="2040-01-01",
                is_sensitive=False,
            ),
            CompanyAsset(
                slot_key="legal_rep_id_front",
                title="法人身份证人像面",
                cert_no="110108198001018888",
                notes="绝对机密身份证备注SECRET999",
                is_sensitive=True,
            ),
        ]

        ctx_text = build_llm_safe_company_context(profile, assets)
        # 公开字段与可用槽位标签应存在
        self.assertIn("星辰信息科技股份有限公司", ctx_text)
        self.assertIn("91110108MA01XYZZ88", ctx_text)
        self.assertIn("[[证照:business_license]]", ctx_text)
        self.assertIn("[[证照:legal_rep_id_front]]", ctx_text)
        # 严禁泄露任何敏感 PII 字段
        self.assertNotIn("110108198001018888", ctx_text)
        self.assertNotIn("310104199002027777", ctx_text)
        self.assertNotIn("440301197505056666", ctx_text)
        self.assertNotIn("秘密自然人股东赵六", ctx_text)
        self.assertNotIn("0200004509200012345", ctx_text)
        self.assertNotIn("SECRET999", ctx_text)

    async def test_placement_advisor_all_five_zones_pii_redaction_and_hybrid_llm(self) -> None:
        # 1. 验证 PII 脱敏函数
        dirty = "法人身份证110101198501011234 手机13800138000 信用代码91110108MA01ABCD12 账号6222020200012345678 邮箱boss@corp.cn"
        redacted = redact_pii_for_llm(dirty)
        for secret in (
            "110101198501011234",
            "13800138000",
            "91110108MA01ABCD12",
            "6222020200012345678",
            "boss@corp.cn",
        ):
            self.assertNotIn(secret, redacted)

        # 2. 五大分区规则引擎精准路由
        cases = [
            (
                {"query": "股东身份证扫描件放哪儿？", "filename": "shareholder_id.pdf", "use_llm": False},
                "company_assets",
                "shareholder_id",
                "/knowledge?tab=assets&slot=shareholder_id",
                "sensitive_local",
            ),
            (
                {"query": "营业执照副本彩色扫描件", "use_llm": False},
                "company_assets",
                "business_license",
                "/knowledge?tab=assets&slot=business_license",
                "safe",
            ),
            (
                {"query": "ISO9001 质量管理体系认证证书扫描件", "use_llm": False},
                "company_assets",
                "iso_9001",
                "/knowledge?tab=assets&slot=iso_9001",
                "safe",
            ),
            (
                {"query": "公司股东名单和持股比例填在哪里？", "use_llm": False},
                "company_profile",
                None,
                "/knowledge?tab=profile&section=sensitive",
                "sensitive_local",
            ),
            (
                {"query": "历史中标技术标Word文档应该传到哪里？", "filename": "历史标书.docx", "use_llm": False},
                "knowledge_base",
                None,
                "/knowledge?tab=kb&suggest_kb=",
                "safe",
            ),
            (
                {"query": "本次招标文件补遗通知放哪儿？", "use_llm": False},
                "project_supplement",
                None,
                "/interpret",
                "safe",
            ),
            (
                {"query": "仅本项目专属驻场名单和现场踏勘补充素材放哪儿？", "use_llm": False},
                "project_supplement",
                None,
                "/generate?tab=generate&drawer=supplement",
                "safe",
            ),
            (
                {"query": "内部报价底价表和毛利核算 Excel 能上传吗？", "use_llm": False},
                "forbidden_or_redact",
                None,
                "",
                "forbidden",
            ),
            (
                {"query": "2023年度财务审计报告扫描件应该放哪儿？", "filename": "审计报告2023.pdf", "use_llm": False},
                "company_assets",
                "audit_report",
                "/knowledge?tab=assets&slot=audit_report",
                "sensitive_local",
            ),
            (
                {"query": "公司透明底电子公章PNG原图放哪里？", "use_llm": False},
                "forbidden_or_redact",
                None,
                "",
                "forbidden",
            ),
        ]
        for body, exp_zone, exp_slot, exp_route_prefix, exp_risk in cases:
            resp = await self.client.post("/api/company/placement-advise", json=body)
            self.assertEqual(resp.status_code, 200, f"{body} -> {resp.text}")
            data = resp.json()
            self.assertEqual(data["engine_mode"], "rule")
            self.assertFalse(data["llm_used"])
            item = data["items"][0]
            self.assertEqual(item["target_zone"], exp_zone, f"query={body}")
            self.assertEqual(item["slot_key"], exp_slot, f"query={body}")
            self.assertEqual(item["risk_level"], exp_risk, f"query={body}")
            if exp_route_prefix:
                self.assertTrue(
                    item["action_route"].startswith(exp_route_prefix),
                    f"got route={item['action_route']} expected prefix={exp_route_prefix}",
                )
            else:
                self.assertEqual(item["action_route"], "")
            self.assertTrue(item["reasons"]["ocr_embedding"])
            self.assertTrue(item["reasons"]["privacy"])
            self.assertTrue(item["reasons"]["dark_bid"])

        # 3. 多文件合并提问自动拆分
        multi_r = await self.client.post(
            "/api/company/placement-advise",
            json={"query": "营业执照副本、产品技术白皮书、内部报价底价表应该放哪儿？", "use_llm": False},
        )
        self.assertEqual(multi_r.status_code, 200)
        zones = [it["target_zone"] for it in multi_r.json()["items"]]
        self.assertEqual(zones, ["company_assets", "knowledge_base", "forbidden_or_redact"])

        # 4. Hybrid LLM 模式：外发前必经脱敏 + 严禁把 forbidden 降级为可上传 + 失败自动回退 rule
        captured_messages: list = []

        async def _fake_collect_json(*, messages, **_kwargs):
            captured_messages.extend(messages)
            return {
                "summary": "AI 综合归类建议",
                "items": [
                    {
                        "subject": "内部报价底价表",
                        # 模拟 LLM 试图误判为知识库，后端安全保护必须强拦回 forbidden_or_redact
                        "target_zone": "knowledge_base",
                        "recommended_kb_name": "随便库",
                        "risk_level": "safe",
                        "reasons": {
                            "ocr_embedding": "不应向量化底价表",
                            "privacy": "极高商业机密",
                            "dark_bid": "暗标禁用",
                        },
                    }
                ],
            }

        fake_gw = SimpleNamespace(collect_json=AsyncMock(side_effect=_fake_collect_json))
        with patch(
            "services.model_hub.resolve_capability",
            return_value=SimpleNamespace(configured=True),
        ), patch("services.llm_factory.get_llm_gateway", return_value=fake_gw):
            llm_r = await self.client.post(
                "/api/company/placement-advise",
                json={
                    "query": "内部报价底价表（负责人身份证110101198501011234）放哪儿？",
                    "use_llm": True,
                },
            )
            self.assertEqual(llm_r.status_code, 200, llm_r.text)
            llm_data = llm_r.json()
            self.assertEqual(llm_data["engine_mode"], "hybrid_llm")
            self.assertTrue(llm_data["llm_used"])
            self.assertEqual(llm_data["items"][0]["target_zone"], "forbidden_or_redact")
            self.assertEqual(llm_data["items"][0]["action_route"], "")
            # 确认身份证号绝未外发到 LLM
            sent_blob = str(captured_messages)
            self.assertNotIn("110101198501011234", sent_blob)

        # LLM 超时/报错时静默回退规则引擎
        broken_gw = SimpleNamespace(collect_json=AsyncMock(side_effect=RuntimeError("mock timeout")))
        with patch(
            "services.model_hub.resolve_capability",
            return_value=SimpleNamespace(configured=True),
        ), patch("services.llm_factory.get_llm_gateway", return_value=broken_gw):
            fb_r = await self.client.post(
                "/api/company/placement-advise",
                json={"query": "营业执照副本放哪儿？", "use_llm": True},
            )
            self.assertEqual(fb_r.status_code, 200)
            self.assertEqual(fb_r.json()["engine_mode"], "rule")
            self.assertFalse(fb_r.json()["llm_used"])
            self.assertEqual(fb_r.json()["items"][0]["slot_key"], "business_license")

    async def test_knowledge_upload_scanned_pdf_and_empty_file_guidance(self) -> None:
        # 构造纯图片（无可提取文字）的扫描版 PDF
        doc = pymupdf.open()
        try:
            img_bytes = _make_png_bytes(400, 600, (245, 245, 245))
            for _ in range(3):
                page = doc.new_page(width=595, height=842)
                page.insert_image(page.rect, stream=img_bytes)
            scanned_pdf_bytes = doc.tobytes()
        finally:
            doc.close()

        r_kb = await self.client.post("/api/knowledge/", json={"name": "参考方案测试库"})
        self.assertEqual(r_kb.status_code, 200, r_kb.text)
        kb_id = r_kb.json()["id"]

        with patch("services.routers.knowledge._ensure_embedding_configured", return_value=None):
            # 1. 空文件立即 400
            r_empty = await self.client.post(
                f"/api/knowledge/{kb_id}/upload",
                files={"file": ("empty.pdf", b"", "application/pdf")},
            )
            self.assertEqual(r_empty.status_code, 400)
            self.assertIn("为空", r_empty.json()["detail"])

            # 2. 同步模式上传纯扫描 PDF 应明确提示扫描件并引导改传「资质证照库」
            r_sync = await self.client.post(
                f"/api/knowledge/{kb_id}/upload",
                files={"file": ("审计报告2023.pdf", scanned_pdf_bytes, "application/pdf")},
            )
            self.assertEqual(r_sync.status_code, 400, r_sync.text)
            detail = r_sync.json()["detail"]
            self.assertIn("纯图片扫描版 PDF", detail)
            self.assertIn("共 3 页", detail)
            self.assertIn("资质证照库", detail)

            # 3. 异步模式上传纯扫描 PDF 任务应明确报错并携带同样引导
            r_async = await self.client.post(
                f"/api/knowledge/{kb_id}/upload?async_mode=true",
                files={"file": ("审计报告2023.pdf", scanned_pdf_bytes, "application/pdf")},
            )
            self.assertEqual(r_async.status_code, 200, r_async.text)
            task_id = r_async.json()["task_id"]
            import asyncio as _asyncio

            final_task = None
            for _ in range(50):
                t_resp = await self.client.get(f"/api/tasks/{task_id}")
                self.assertEqual(t_resp.status_code, 200)
                t_data = t_resp.json()
                if t_data["status"] not in ("pending", "running"):
                    final_task = t_data
                    break
                await _asyncio.sleep(0.05)
            self.assertIsNotNone(final_task)
            self.assertEqual(final_task["status"], "failed")
            self.assertIn("纯图片扫描版 PDF", final_task["error"])
            self.assertIn("资质证照库", final_task["error"])


if __name__ == "__main__":
    unittest.main()
