"""标书正文待人工补充项精准扫描、智能去噪与 export-check 集成测试。"""
from __future__ import annotations

import io
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

import httpx
from PIL import Image
from sqlalchemy import select

from core.settings import reset_settings
from services.company_vault import (
    build_export_readiness_report,
    scan_pending_manual_items,
)
from services.database import async_session, close_db, init_db
from services.main import app
from services.models import Analysis, Chapter, Project, User
from services.routers import auth as auth_router
from services.routers.rbac import seed_rbac_defaults


def _make_png_bytes(width: int = 400, height: int = 300) -> bytes:
    buf = io.BytesIO()
    img = Image.new("RGB", (width, height), (235, 242, 248))
    img.save(buf, format="PNG")
    return buf.getvalue()


class ScanPendingManualItemsUnitTest(unittest.TestCase):
    def test_table_kv_and_prose_exact_location_tracking(self) -> None:
        md = "\n".join([
            "## 四、同类项目业绩及证明",
            "",
            "表4-1 同类项目业绩一览表",
            "| 序号 | 项目名称 | 甲方名称 | 合同金额 | 验收状态 |",
            "| --- | --- | --- | --- | --- |",
            "| 1 | 某信息化项目 | 【待补：甲方名称】 | [待补：合同金额] | 已验收 |",
            "| 2 | 智慧园区二期 | 某省政务中心 | 待填写 | 待补充 |",
            "",
            "附件2 拟派项目团队人员表",
            "| 项目 | 内容 |",
            "| --- | --- |",
            "| 拟派项目经理姓名 | [待填写] |",
            "| 项目经理PMP证书编号 | 待填写 |",
            "",
            "五、报价与核心实测指标",
            "投标总报价（小写）：【待填写：投标总报价】元。",
            "核心实测吞吐量：待补充",
        ])

        items = scan_pending_manual_items(
            [("ch-biz-01", "商务技术文件", md)],
            profile=None,
            assets=[],
            project_meta={},
        )

        self.assertEqual(len(items), 8)
        by_label_loc = [(it["label"], it["location"], it["sub_section"], it["raw_marker"]) for it in items]

        # 1. 业绩表第1行 · 甲方名称
        self.assertEqual(items[0]["chapter_id"], "ch-biz-01")
        self.assertEqual(items[0]["chapter_title"], "商务技术文件")
        self.assertEqual(items[0]["sub_section"], "四、同类项目业绩及证明")
        self.assertEqual(items[0]["location"], "表格「表4-1 同类项目业绩一览表」第1行 · 甲方名称")
        self.assertEqual(items[0]["label"], "甲方名称")
        self.assertEqual(items[0]["raw_marker"], "【待补：甲方名称】")
        self.assertIn("某信息化项目", items[0]["snippet"])

        # 2. 业绩表第1行 · 合同金额
        self.assertEqual(
            by_label_loc[1],
            ("合同金额", "表格「表4-1 同类项目业绩一览表」第1行 · 合同金额", "四、同类项目业绩及证明", "[待补：合同金额]"),
        )
        # 3 & 4. 业绩表第2行裸“待填写 / 待补充”自动按表头列名识别
        self.assertEqual(
            by_label_loc[2],
            ("合同金额", "表格「表4-1 同类项目业绩一览表」第2行 · 合同金额", "四、同类项目业绩及证明", "待填写"),
        )
        self.assertEqual(
            by_label_loc[3],
            ("验收状态", "表格「表4-1 同类项目业绩一览表」第2行 · 验收状态", "四、同类项目业绩及证明", "待补充"),
        )
        # 5 & 6. KV 两列表自动取左侧键名
        self.assertEqual(
            by_label_loc[4],
            ("拟派项目经理姓名", "表格「附件2 拟派项目团队人员表」第1行 · 拟派项目经理姓名", "附件2 拟派项目团队人员表", "[待填写]"),
        )
        self.assertEqual(
            by_label_loc[5],
            ("项目经理PMP证书编号", "表格「附件2 拟派项目团队人员表」第2行 · 项目经理PMP证书编号", "附件2 拟派项目团队人员表", "待填写"),
        )
        # 7 & 8. 正文段落
        self.assertEqual(items[6]["sub_section"], "五、报价与核心实测指标")
        self.assertEqual(items[6]["label"], "投标总报价")
        self.assertIn("正文第1段", items[6]["location"])
        self.assertEqual(items[7]["label"], "核心实测吞吐量")
        self.assertEqual(items[7]["raw_marker"], "待补充")
        self.assertIn("正文第2段", items[7]["location"])

    def test_filters_index_and_crossref_placeholders_without_hiding_real_missing(self) -> None:
        md = "\n".join([
            "一、评标索引表",
            "| 序号 | 评审因素 | 所在章节 | 对应页码 | 我方响应情况 |",
            "| --- | --- | --- | --- | --- |",
            "| 1 | 营业执照副本 | 【待补：所在章节】 | 【待补：页码】 | 待填写 |",
            "| 2 | 财务审计报告 | 待填写 | 【待填写页码】 | 【待补】 |",
            "| 3 | 第三方检测报告 | 第四章 技术方案 | 【待补：对应页码】 | 【待补：检测报告编号】 |",
            "",
            "二、技术参数说明",
            "详见第【待补】页，以及相关说明（详见【待补：对应页码】）。",
            "实测并发连接数需提供真实报告编号：【待补：第三方性能检测报告编号】。",
        ])

        items = scan_pending_manual_items([("ch-idx", "索引与技术响应", md)])
        labels = [it["label"] for it in items]
        self.assertEqual(labels, ["检测报告编号", "第三方性能检测报告编号"])

    def test_filters_known_project_meta_profile_and_assets_with_third_party_guard(self) -> None:
        profile = SimpleNamespace(
            name="星河智算科技有限公司",
            short_name="星河智算",
            credit_code="91110108MA01999888",
            registered_capital="5000万元",
            established_date="2018-05-10",
            company_type="有限责任公司",
            registered_address="北京市海淀区中关村大街1号",
            business_scope="软件开发与信息系统集成",
            phone="010-88886666",
            email="",  # 故意留空，验证未填字段仍被检出
            website="https://xinghe.example.com",
            postal_code="100080",
            bank_name="中国建设银行海淀支行",
            bank_account="1100101234567890001",
            legal_rep_name="张建国",
            legal_rep_title="董事长",
            legal_rep_phone="13900001111",
            legal_rep_id_no="110108197808081234",
            authorized_rep_name="李敏",
            authorized_rep_title="投标总监",
            authorized_rep_phone="",
            authorized_rep_id_no="",
            extra_fields={"安全生产许可证号": "京JZ-2025-0088"},
            shareholders=[{"name": "张建国", "shareholder_type": "自然人", "id_no": "110108197808081234", "ratio": "100%", "capital": "5000万元"}],
        )
        assets = [
            SimpleNamespace(
                id="a-iso9001",
                slot_key="iso_9001",
                title="ISO9001质量管理体系认证",
                cert_no="00123Q30001R0M",
                issued_by="中国质量认证中心",
                issue_date="2024-01-01",
                expires_at="2028-12-31",
                page_images=["p1/a1/page_1.png"],
                is_sensitive=False,
            ),
            SimpleNamespace(
                id="a-iso27001",
                slot_key="iso_27001",
                title="ISO27001信息安全管理体系认证",
                cert_no="",  # 故意留空，验证空编号不会被错误过滤
                issued_by="",
                issue_date="",
                expires_at="2029-06-30",
                page_images=["p1/a2/page_1.png"],
                is_sensitive=False,
            ),
        ]
        project_meta = {
            "project_name": "智慧政务云平台升级项目",
            "project_code": "ZB-2026-088",
            "procurement_unit": "某市大数据管理局",
            "bid_validity": "90日历天",
            "delivery_period": "180日历天",
            "bid_date": "2026年12月03日",
        }

        md = "\n".join([
            "一、投标函及企业基本信息",
            "项目名称：【待补：项目名称】，项目编号：【待补：项目编号】，采购人：【待补：采购人】。",
            "投标有效期：【待补：投标有效期】，工期：【待补：工期】，投标日期：【待补：投标日期】。",
            "投标人名称：【待补：企业全称】，统一社会信用代码：【待补：统一社会信用代码】。",
            "法定代表人：【待补：法定代表人】，基本户银行账号：【待补：银行账号】，安全生产许可证号：【待补：安全生产许可证号】。",
            "企业电子邮箱：【待补：企业电子邮箱】，授权代表身份证号：【待补：授权代表身份证号】。",
            "投标总报价：【待补：投标总报价】。",
            "",
            "二、企业资质一览表",
            "| 资质名称 | 证书编号 | 发证机构 | 有效期 |",
            "| --- | --- | --- | --- |",
            "| ISO9001质量管理体系认证 | 【待补：证书编号】 | 【待补：发证机构】 | 【待补：有效期】 |",
            "| ISO27001信息安全管理体系认证 | 【待补：证书编号】 | 【待补：发证机构】 | 【待补：有效期】 |",
            "",
            "三、同类项目业绩一览表",
            "| 序号 | 项目名称 | 甲方名称 | 合同金额 | 联系电话 |",
            "| --- | --- | --- | --- | --- |",
            "| 1 | 【待补：项目名称】 | 【待补：甲方名称】 | 【待补：合同金额】 | 【待补：联系电话】 |",
            "",
            "四、拟派项目团队",
            "| 角色 | 姓名 | 联系电话 |",
            "| --- | --- | --- |",
            "| 项目经理 | 【待补：姓名】 | 【待补：联系电话】 |",
        ])

        items = scan_pending_manual_items(
            [("ch-1", "商务资格文件", md)],
            profile=profile,
            assets=assets,
            project_meta=project_meta,
            is_dark_bid=False,
        )
        got = [(it["sub_section"], it["label"]) for it in items]

        # 应仅保留：空档案字段(邮箱/授权代表身份证号)、投标总报价、ISO27001空编号/空发证机构、
        # 业绩表4项(绝不误用本项目名/我方企业电话)、拟派团队2项(绝不误用法人或企业电话)
        self.assertEqual(
            got,
            [
                ("一、投标函及企业基本信息", "企业电子邮箱"),
                ("一、投标函及企业基本信息", "授权代表身份证号"),
                ("一、投标函及企业基本信息", "投标总报价"),
                ("二、企业资质一览表", "证书编号"),
                ("二、企业资质一览表", "发证机构"),
                ("三、同类项目业绩一览表", "项目名称"),
                ("三、同类项目业绩一览表", "甲方名称"),
                ("三、同类项目业绩一览表", "合同金额"),
                ("三、同类项目业绩一览表", "联系电话"),
                ("四、拟派项目团队", "姓名"),
                ("四、拟派项目团队", "联系电话"),
            ],
        )

    def test_dark_bid_and_code_fence_behavior(self) -> None:
        profile = SimpleNamespace(
            id="prof-dark",
            name="星河智算科技有限公司",
            credit_code="91110108MA01999888",
            extra_fields={},
            shareholders=[],
        )
        md = "\n".join([
            "```mermaid",
            "graph TD",
            "  A[【待补：架构图内部说明】] --> B[节点]",
            "```",
            "正文段落：【待补：企业全称】与【待补：实测延迟指标】。",
        ])
        dark_items = scan_pending_manual_items(
            [("ch-d", "技术方案", md)],
            profile=profile,
            assets=[],
            project_meta={},
            is_dark_bid=True,
        )
        # 代码块内被忽略；暗标不自动填企业档案，因此两项都保留
        self.assertEqual([it["label"] for it in dark_items], ["企业全称", "实测延迟指标"])

        # build_export_readiness_report 兼容二元组与三元组并输出 pending_manual_items/count
        report = build_export_readiness_report(
            project_id="p-demo",
            template="通用标准标书",
            is_dark_bid=False,
            chapters=[("技术方案", md)],
            profile=profile,
            assets=[],
            project_meta={},
        )
        self.assertEqual(report["pending_manual_count"], 1)
        self.assertEqual(report["pending_manual_items"][0]["label"], "实测延迟指标")


class ExportCheckPendingManualApiTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self._orig_env = os.environ.copy()
        self._tmp_dir = tempfile.TemporaryDirectory()
        self._root = Path(self._tmp_dir.name)

        os.environ["BMP_DEBUG"] = "false"
        os.environ["BMP_DB_TYPE"] = "sqlite"
        os.environ["BMP_DATA_DIR"] = str(self._root)
        os.environ["BMP_SQLITE_PATH"] = str(self._root / "test_missing_tracker.db")
        os.environ["BMP_AUTH_ENABLED"] = "false"
        os.environ["BMP_ADMIN_EMAIL"] = "admin@tracker.test"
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

    async def test_export_check_returns_structured_pending_manual_items(self) -> None:
        # 1. 创建企业档案并上传 ISO9001 证照
        r_prof = await self.client.post(
            "/api/company/profiles",
            json={
                "name": "启明数科有限公司",
                "credit_code": "91310000MA1K888888",
                "legal_rep_name": "周明",
                "bank_name": "招商银行上海分行",
            },
        )
        self.assertEqual(r_prof.status_code, 200, r_prof.text)
        pid = r_prof.json()["profile"]["id"]

        r_up = await self.client.post(
            f"/api/company/profiles/{pid}/assets",
            files={"file": ("iso9001.png", _make_png_bytes(), "image/png")},
            data={
                "slot_key": "iso_9001",
                "title": "ISO9001质量管理体系认证",
                "cert_no": "CQC-9001-2026",
                "expires_at": "2030-12-31",
            },
        )
        self.assertEqual(r_up.status_code, 200, r_up.text)

        # 2. 创建项目 + Analysis + 带混合占位符的章节
        async with async_session()() as db:
            user = (await db.execute(select(User).limit(1))).scalars().first()
            if user is None:
                user = User(email="owner@tracker.test", name="测试用户", role="admin", password_hash="")
                db.add(user)
                await db.flush()

            project = Project(
                user_id=user.id,
                name="智慧医疗影像平台采购项目",
                config={"company_profile_id": pid, "export_template": "通用标准标书"},
            )
            db.add(project)
            await db.flush()

            analysis = Analysis(
                project_id=project.id,
                dimensions={
                    "project_info": {
                        "project_name": "智慧医疗影像平台采购项目",
                        "project_code": "YL-2026-099",
                        "procurement_unit": "某省人民医院",
                    },
                    "timeline": {
                        "bid_validity": "90天",
                    },
                },
            )
            db.add(analysis)

            ch_biz = Chapter(
                project_id=project.id,
                title="商务技术文件",
                content="\n".join([
                    "一、评标索引表",
                    "| 评审项 | 所在章节 | 页码 |",
                    "| --- | --- | --- |",
                    "| 营业执照 | 【待补：所在章节】 | 【待补：页码】 |",
                    "",
                    "二、基础响应信息",
                    "项目编号：【待补：项目编号】，采购人：【待补：采购人】，投标有效期：【待补：投标有效期】。",
                    "投标人名称：【待补：企业全称】，统一社会信用代码：【待补：统一社会信用代码】。",
                    "ISO9001质量管理体系认证编号：【待补：证书编号】。",
                    "",
                    "四、同类项目业绩及证明",
                    "表4-1 同类项目业绩一览表",
                    "| 序号 | 项目名称 | 甲方名称 | 合同金额 |",
                    "| --- | --- | --- | --- |",
                    "| 1 | 某三甲医院影像云项目 | 【待补：甲方名称】 | 【待补：合同金额】 |",
                ]),
                status="done",
                word_count=260,
                sort_order=1,
            )
            ch_price = Chapter(
                project_id=project.id,
                title="价格文件",
                content="一、开标一览表\n投标总报价（大写）：【待补：投标总报价大写】。",
                status="done",
                word_count=60,
                sort_order=2,
            )
            db.add_all([ch_biz, ch_price])
            await db.commit()
            project_id = str(project.id)
            ch_biz_id = str(ch_biz.id)
            ch_price_id = str(ch_price.id)

        # 3. 调用 export-check 校验智能过滤与精准定位
        res = await self.client.post(f"/api/company/projects/{project_id}/export-check", json={})
        self.assertEqual(res.status_code, 200, res.text)
        body = res.json()

        self.assertEqual(body["pending_manual_count"], 3)
        items = body["pending_manual_items"]
        self.assertEqual(len(items), 3)

        # 索引页码/章节、项目编号/采购人/有效期、企业全称/信用代码、ISO9001 证书编号均已过滤
        self.assertEqual(items[0]["chapter_id"], ch_biz_id)
        self.assertEqual(items[0]["chapter_title"], "商务技术文件")
        self.assertEqual(items[0]["sub_section"], "四、同类项目业绩及证明")
        self.assertEqual(items[0]["location"], "表格「表4-1 同类项目业绩一览表」第1行 · 甲方名称")
        self.assertEqual(items[0]["label"], "甲方名称")
        self.assertEqual(items[0]["raw_marker"], "【待补：甲方名称】")
        self.assertIn("某三甲医院影像云项目", items[0]["snippet"])

        self.assertEqual(items[1]["chapter_id"], ch_biz_id)
        self.assertEqual(items[1]["label"], "合同金额")

        self.assertEqual(items[2]["chapter_id"], ch_price_id)
        self.assertEqual(items[2]["chapter_title"], "价格文件")
        self.assertEqual(items[2]["sub_section"], "一、开标一览表")
        self.assertEqual(items[2]["label"], "投标总报价大写")


if __name__ == "__main__":
    unittest.main()
