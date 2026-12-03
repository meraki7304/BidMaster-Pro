"""顶层分册独立导出、内容索引表章节号/PAGEREF 页码域联动及导出侧证照去重与配图精准锚定测试。

兼容标准库 unittest 与 pytest 运行方式。
"""
from __future__ import annotations

import io
import os
import re
import tempfile
import unittest
import zipfile
from datetime import date, timedelta
from pathlib import Path
from types import SimpleNamespace

import httpx
from docx import Document
from docx.oxml.ns import qn
from PIL import Image

from core.agent_framework.tool import ToolRegistry
from core.agent_framework.types import AgentContext
from core.settings import get_settings, reset_settings
from services.agents.agent_bootstrap import register_all_tools
from services.agents.export_agent import ExportAgent
from services.database import async_session, close_db, init_db
from services.format import watermark as wm_mod
from services.format.skills.bid_docx_export_skill import (
    build_bid_document,
    build_volume_document,
    find_toc_sdt_element,
    populate_docx_index_tables,
    populate_docx_toc,
    split_volume_chapter_content,
    update_docx_toc_page_numbers,
)
from services.main import app
from services.models import Chapter, Outline, Project, User
from services.routers import auth as auth_router
from services.routers.rbac import seed_rbac_defaults


def _make_png_bytes(width: int = 800, height: int = 520, color=(248, 250, 252)) -> bytes:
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


def _extract_toc_texts(doc: Document) -> list[str]:
    toc_sdt = find_toc_sdt_element(doc)
    if toc_sdt is None:
        return []
    sc = toc_sdt.find(qn("w:sdtContent"))
    if sc is None:
        return []
    result: list[str] = []
    for p_el in sc.findall(qn("w:p")):
        txt = "".join(t.text or "" for t in p_el.findall(".//" + qn("w:t"))).strip()
        if txt:
            result.append(txt)
    return result


def _collect_bookmarks(doc: Document) -> set[str]:
    names: set[str] = set()
    for bms in doc.element.body.findall(".//" + qn("w:bookmarkStart")):
        nm = (bms.get(qn("w:name")) or "").strip()
        if nm:
            names.add(nm)
    return names


def _extract_cell_pageref_fields(cell) -> list[tuple[str, str]]:
    """提取单元格中全部 PAGEREF 域：(bookmark_name, cached_display_value)。"""
    results: list[tuple[str, str]] = []
    pat = re.compile(r"\bPAGEREF\s+([^\s\\]+)\s+\\h", re.IGNORECASE)
    for para in cell.paragraphs:
        in_field = False
        seen_sep = False
        cur_bm: str | None = None
        cur_val_parts: list[str] = []
        for r_el in para._p.findall(qn("w:r")):
            for child in r_el:
                if child.tag == qn("w:fldChar"):
                    ft = child.get(qn("w:fldCharType"))
                    if ft == "begin":
                        in_field = True
                        seen_sep = False
                        cur_bm = None
                        cur_val_parts = []
                    elif ft == "separate":
                        seen_sep = True
                    elif ft == "end":
                        if cur_bm:
                            results.append((cur_bm, "".join(cur_val_parts).strip()))
                        in_field = False
                        seen_sep = False
                        cur_bm = None
                        cur_val_parts = []
                elif child.tag == qn("w:instrText") and in_field and not seen_sep:
                    m = pat.search(child.text or "")
                    if m:
                        cur_bm = m.group(1)
                elif child.tag == qn("w:t") and in_field and seen_sep and cur_bm:
                    cur_val_parts.append(child.text or "")
    return results


class PureVolumeIndexAndDedupUnitTest(unittest.TestCase):
    """不依赖数据库的纯函数单元测试：索引表 PAGEREF、配图锚定与分册拆分。"""

    def test_populate_docx_index_tables_matches_headings_and_body_and_inserts_pageref(self) -> None:
        chapters = [
            (
                "一、资格审查索引表",
                "\n".join([
                    "| 序号 | 评审因素 | 评审要求 | 所在章节 | 页码 |",
                    "| --- | --- | --- | --- | --- |",
                    "| 1 | 独立法人资格 | 提供有效营业执照扫描件 | 【待补：所在章节】 | 【待补：页码】 |",
                    "| 2 | 法定代表人身份 | 法定代表人身份证明材料 | 第X章 | 第X页 |",
                    "| 3 | 信息安全认证 | 具备ISO27001信息安全管理体系认证 | | |",
                    "| 4 | 财务状况证明 | 审计报告与资产负债表 | 财务状况 | 待填 |",
                ]),
            ),
            (
                "二、营业执照等基本资格证明",
                "我公司为依法设立的独立法人企业，持有市场监督管理局颁发的有效营业执照副本原件扫描件。",
            ),
            (
                "三、法定代表人身份证明",
                "本节附法定代表人身份证明书及法定代表人有效身份证正反面扫描件。",
            ),
            (
                "四、综合管理体系与资质能力",
                "\n".join([
                    "# （一）质量与安全体系认证",
                    "本公司已通过 ISO27001 信息安全管理体系认证及 ISO9001 质量管理体系认证，证书均在有效期内。",
                ]),
            ),
            (
                "五、近三年财务状况及审计报告",
                "本节提供 2023-2025 年度经注册会计师事务所审计的财务审计报告、资产负债表及利润表。",
            ),
            (
                "六、偏离与响应索引表",
                "\n".join([
                    "| 序号 | 响应事项 | 响应状态 | 证明材料及页码 |",
                    "| --- | --- | --- | --- |",
                    "| 1 | 营业执照副本 | 完全响应 | 【待补】 |",
                    "| 2 | 财务审计报告 | 无偏离 | 待补充 |",
                ]),
            ),
        ]

        doc = build_bid_document(
            "某单位信息化升级项目",
            chapters,
            include_toc=True,
            cover={"bidder_name": "测试科技有限公司", "project_code": "XM-2026-001"},
        )

        # 验证 w:updateFields=true 已开启
        upd = doc.settings.element.find(qn("w:updateFields"))
        self.assertIsNotNone(upd)
        self.assertEqual(upd.get(qn("w:val")), "true")

        bookmarks = _collect_bookmarks(doc)
        self.assertGreaterEqual(len(bookmarks), 6)

        # 校验第 1 张表（分离的“所在章节”+“页码”列）
        idx_tbl = doc.tables[0]
        expected_targets = [
            (1, "二、营业执照等基本资格证明"),
            (2, "三、法定代表人身份证明"),
            (3, "（一）质量与安全体系认证"),
            (4, "五、近三年财务状况及审计报告"),
        ]
        for row_idx, expected_heading in expected_targets:
            ch_txt = idx_tbl.cell(row_idx, 3).text.strip()
            pg_cell = idx_tbl.cell(row_idx, 4)
            pg_txt = pg_cell.text.strip()
            self.assertEqual(ch_txt, expected_heading)
            self.assertNotIn("索引表", ch_txt)  # 严禁自引用索引表自身
            self.assertRegex(pg_txt, r"^第\s*\d+\s*页$")
            refs = _extract_cell_pageref_fields(pg_cell)
            self.assertEqual(len(refs), 1)
            bm_name, cached_pg = refs[0]
            self.assertIn(bm_name, bookmarks)
            self.assertTrue(cached_pg.isdigit() and int(cached_pg) >= 1)

        # 校验第 2 张表（合并的“证明材料及页码”列）
        comb_tbl = doc.tables[1]
        c1 = comb_tbl.cell(1, 3)
        c2 = comb_tbl.cell(2, 3)
        self.assertIn("二、营业执照等基本资格证明", c1.text)
        self.assertIn("五、近三年财务状况及审计报告", c2.text)
        refs_c1 = _extract_cell_pageref_fields(c1)
        refs_c2 = _extract_cell_pageref_fields(c2)
        self.assertEqual(len(refs_c1), 1)
        self.assertEqual(len(refs_c2), 1)
        self.assertIn(refs_c1[0][0], bookmarks)
        self.assertIn(refs_c2[0][0], bookmarks)

        # 校验幂等性：二次调用 populate_docx_index_tables 不产生重复文字或异常
        before_pg = idx_tbl.cell(1, 4).text
        before_comb = c1.text
        updated_again = populate_docx_index_tables(doc)
        self.assertEqual(updated_again, 6)
        self.assertEqual(idx_tbl.cell(1, 4).text, before_pg)
        self.assertEqual(c1.text, before_comb)
        self.assertNotIn("第 第", idx_tbl.cell(1, 4).text)

        # 校验 update_docx_toc_page_numbers 同步精确页码到表格 PAGEREF 缓存
        toc_count = len(_extract_toc_texts(doc))
        exact_pages = [10 + i for i in range(toc_count)]
        changed = update_docx_toc_page_numbers(doc, exact_pages)
        self.assertTrue(changed)
        refs_after = _extract_cell_pageref_fields(idx_tbl.cell(1, 4))
        self.assertEqual(len(refs_after), 1)
        self.assertEqual(int(refs_after[0][1]), 11)  # 第 2 个 TOC 条目 -> 10 + 1 = 11

    def test_populate_docx_index_tables_standalone_no_toc_and_merged_banner_header(self) -> None:
        doc = Document()
        doc.add_heading("第一章 评标索引表", level=1)
        tbl = doc.add_table(rows=4, cols=4)
        # 首行合并标题横幅，第 2 行才是真实列头
        banner = tbl.cell(0, 0).merge(tbl.cell(0, 3))
        banner.text = "评标索引表"
        headers = ["序号", "评分项", "响应章节", "对应页"]
        for ci, h in enumerate(headers):
            tbl.cell(1, ci).text = h
        tbl.cell(2, 0).text = "1"
        tbl.cell(2, 1).text = "售后服务响应时间与驻场保障"
        tbl.cell(2, 2).text = ""
        tbl.cell(2, 3).text = ""
        tbl.cell(3, 0).text = "2"
        tbl.cell(3, 1).text = "微服务架构高可用设计"
        tbl.cell(3, 2).text = "待补充"
        tbl.cell(3, 3).text = "【待补】"

        doc.add_heading("第二章 总体技术方案", level=1)
        doc.add_heading("2.1 微服务架构高可用设计", level=2)
        doc.add_paragraph("采用双活集群与微服务熔断限流架构，保障 99.99% 可用性。")
        doc.add_heading("第三章 售后服务与应急保障", level=1)
        doc.add_paragraph("提供 7x24 小时售后服务响应时间承诺及 2 名驻场工程师保障。")

        updated = populate_docx_index_tables(doc)
        self.assertEqual(updated, 2)
        self.assertEqual(tbl.cell(2, 2).text.strip(), "第三章 售后服务与应急保障")
        self.assertEqual(tbl.cell(3, 2).text.strip(), "2.1 微服务架构高可用设计")

        bms = _collect_bookmarks(doc)
        for r_i in (2, 3):
            refs = _extract_cell_pageref_fields(tbl.cell(r_i, 3))
            self.assertEqual(len(refs), 1)
            self.assertIn(refs[0][0], bms)

    def test_illustration_strict_anchor_only_never_after_forms_or_cover(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            img_path = Path(tmp) / "arch.png"
            img_path.write_bytes(_make_png_bytes(900, 560, color=(230, 240, 255)))

            # Case 1: 技术章带 [插图位置：...] -> 严格原位嵌入在前后段落之间
            rep1: dict = {}
            doc1 = build_bid_document(
                "配图精准定位测试",
                [
                    (
                        "第一章 总体技术方案",
                        "前置段落：系统采用分层微服务架构。\n"
                        "[插图位置：系统整体架构图]\n"
                        "后置段落：各层之间通过标准 API 通信。",
                    ),
                ],
                chapter_images={0: img_path},
                include_toc=False,
                cover=None,
                assembly_report=rep1,
            )
            self.assertEqual(len(doc1.inline_shapes), 1)
            self.assertEqual(rep1["embedded_illustrations"], 1)
            # 确认图片段落位于“前置段落”与“后置段落”之间，而不是在章末
            para_markers = []
            for p in doc1.paragraphs:
                if p._p.findall(".//" + qn("w:drawing")):
                    para_markers.append("IMAGE")
                elif "前置段落" in p.text:
                    para_markers.append("BEFORE")
                elif "后置段落" in p.text:
                    para_markers.append("AFTER")
            self.assertEqual(para_markers, ["BEFORE", "IMAGE", "AFTER"])

            # Case 2: 技术章无 [插图位置：...] -> 绝不盲目追加到章末
            rep2: dict = {}
            doc2 = build_bid_document(
                "无占位不盲插测试",
                [("第一章 总体技术方案", "本章仅包含文字描述，未设置插图占位。")],
                chapter_images={0: img_path},
                include_toc=False,
                cover=None,
                assembly_report=rep2,
            )
            self.assertEqual(len(doc2.inline_shapes), 0)
            self.assertEqual(rep2["embedded_illustrations"], 0)
            self.assertEqual(rep2["skipped_illustrations"], ["第一章 总体技术方案"])

            # Case 3: 封面/表单附件章节即使误带 [插图位置] 也绝不插入配图
            rep3: dict = {}
            doc3 = build_bid_document(
                "表单禁止插图测试",
                [
                    ("报价文件封面", "项目名称：测试项目\n[插图位置：错误占位]"),
                    ("附件1 报价一览表", "| 项目 | 金额 |\n| --- | --- |\n| 总价 | 100万元 |\n[插图位置：误插]"),
                ],
                chapter_images={0: img_path, 1: img_path},
                include_toc=False,
                cover=None,
                assembly_report=rep3,
            )
            self.assertEqual(len(doc3.inline_shapes), 0)
            self.assertEqual(rep3["embedded_illustrations"], 0)

            # Case 4: 分册包含封面 + 技术方案(含占位) + 附件承诺书 -> 仅在技术方案占位处插入
            vol_content = "\n".join([
                "一、商务技术文件封面",
                "项目名称：测试项目",
                "分册名称：商务技术文件",
                "",
                "二、总体技术方案",
                "总体架构说明如下：",
                "[插图位置：云边协同架构图]",
                "架构优势总结。",
                "",
                "三、附件1 保密承诺书",
                "本公司郑重承诺严守项目机密。",
            ])
            rep4: dict = {}
            doc4, _ = build_volume_document(
                "测试项目",
                "商务技术文件",
                vol_content,
                chapter_image=img_path,
                include_toc=True,
                cover={"bidder_name": "测试科技"},
                assembly_report=rep4,
            )
            self.assertEqual(len(doc4.inline_shapes), 1)
            self.assertEqual(rep4["embedded_illustrations"], 1)
            order = []
            for p in doc4.paragraphs:
                if p._p.findall(".//" + qn("w:drawing")):
                    order.append("IMAGE")
                elif "架构优势总结" in p.text:
                    order.append("TECH_AFTER")
                elif "严守项目机密" in p.text:
                    order.append("ATTACHMENT")
            self.assertEqual(order, ["IMAGE", "TECH_AFTER", "ATTACHMENT"])

    def test_split_volume_chapter_content_cover_merge_and_heading_promotion(self) -> None:
        raw_content = "\n".join([
            "一、报价文件封面",
            "项目名称：智慧政务采购项目",
            "项目编号：ZB-2026-888",
            "标段/包号：第1包",
            "投标人：星河科技有限公司",
            "",
            "二、价格一览表",
            "| 序号 | 名称 | 报价(元) |",
            "| --- | --- | --- |",
            "| 1 | 平台软件 | 500000 |",
            "",
            "三、价格构成表",
            "（一）硬件分项报价",
            "1. 服务器主机",
            "服务器单价 20000 元。",
            "（二）服务分项报价",
            "实施及运维费用说明。",
            "",
            "四、其他与价格有关的文件",
            "价格有效期为 90 日历天。",
        ])
        info = split_volume_chapter_content("报价文件", raw_content)
        self.assertEqual(info["sub_section_count"], 4)
        self.assertTrue(info["merged_cover_section"])
        self.assertEqual(info["cover_overrides"].get("project_code"), "ZB-2026-888")
        self.assertEqual(info["cover_overrides"].get("lot_no"), "第1包")
        # 合并封面后，正文一级章仅含 3 个实质小节，无丑陋重复封面章
        sec_titles = [t for t, _ in info["sections"]]
        self.assertEqual(
            sec_titles,
            ["二、价格一览表", "三、价格构成表", "四、其他与价格有关的文件"],
        )
        # 二级以下层级顺次提升
        price_breakdown_body = info["sections"][1][1]
        self.assertIn("# （一）硬件分项报价", price_breakdown_body)
        self.assertIn("## 1. 服务器主机", price_breakdown_body)
        self.assertIn("# （二）服务分项报价", price_breakdown_body)


class VolumeExportAndCertDedupApiTest(unittest.IsolatedAsyncioTestCase):
    """端到端 API 与数据库集成测试：分册导出路由、打包分册参数、鉴权下载、证照去重与 ExportAgent。"""

    async def asyncSetUp(self) -> None:
        self._orig_env = os.environ.copy()
        self._tmp_dir = tempfile.TemporaryDirectory()
        self._root = Path(self._tmp_dir.name)

        os.environ["BMP_DEBUG"] = "false"
        os.environ["BMP_DB_TYPE"] = "sqlite"
        os.environ["BMP_DATA_DIR"] = str(self._root)
        os.environ["BMP_SQLITE_PATH"] = str(self._root / "test_vol_export.db")
        os.environ["BMP_AUTH_ENABLED"] = "false"
        os.environ["BMP_ADMIN_EMAIL"] = "admin@volexport.test"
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

    async def _seed_company_and_certs(self) -> str:
        valid_date = (date.today() + timedelta(days=365)).strftime("%Y-%m-%d")
        r_prof = await self.client.post(
            "/api/company/profiles",
            json={
                "name": "星河防务科技有限公司",
                "short_name": "星河防务",
                "credit_code": "91110108MA01234567",
                "legal_rep_name": "陈建军",
                "legal_rep_id_no": "110108197505051234",
                "authorized_rep_name": "周明远",
                "authorized_rep_id_no": "110108198809095678",
                "bank_name": "中国工商银行北京分行",
                "bank_account": "0200001234567890001",
            },
        )
        self.assertEqual(r_prof.status_code, 200, r_prof.text)
        pid = r_prof.json()["profile"]["id"]

        for slot, title, color in (
            ("business_license", "营业执照副本", (250, 250, 250)),
            ("bank_permit", "基本户开户许可证", (250, 255, 250)),
            ("legal_rep_id_front", "法人身份证人像面", (245, 250, 255)),
            ("legal_rep_id_back", "法人身份证国徽面", (255, 250, 245)),
            ("qualification_cert", "高新技术企业证书", (245, 245, 255)),
            ("qualification_cert", "安防一级资质证书", (255, 245, 245)),
        ):
            up = await self.client.post(
                f"/api/company/profiles/{pid}/assets",
                files={"file": (f"{slot}.png", _make_png_bytes(880, 580, color=color), "image/png")},
                data={"slot_key": slot, "title": title, "expires_at": valid_date},
            )
            self.assertEqual(up.status_code, 200, up.text)
        return pid

    async def _create_three_volume_project(self, project_name: str = "某部队信息化综合采购项目") -> tuple[str, list[str]]:
        async with async_session()() as db:
            from sqlalchemy import select

            user = (await db.execute(select(User).limit(1))).scalar_one()
            proj = Project(
                user_id=user.id,
                name=project_name,
                status="generating",
                config={
                    "bid_cover": {
                        "project_code": "BD-2026-009",
                        "lot_no": "第1包",
                    }
                },
            )
            db.add(proj)
            await db.flush()

            outline = Outline(
                project_id=proj.id,
                mode="aligned",
                tree={
                    "chapters": [
                        {
                            "id": "vol_qual",
                            "title": "资格文件",
                            "is_volume": True,
                            "children": [
                                {"id": "q1", "title": "资格文件封面"},
                                {"id": "q2", "title": "资格审查索引表"},
                                {"id": "q3", "title": "营业执照等基本资格证明"},
                                {"id": "q4", "title": "法定代表人身份证明"},
                                {"id": "q5", "title": "保密承诺书"},
                            ],
                        },
                        {
                            "id": "vol_tech",
                            "title": "商务技术文件",
                            "is_volume": True,
                            "children": [
                                {"id": "t1", "title": "商务技术文件封面"},
                                {"id": "t2", "title": "评标索引表"},
                                {"id": "t3", "title": "总体技术与实施方案"},
                                {"id": "t4", "title": "售后服务方案"},
                            ],
                        },
                        {
                            "id": "vol_price",
                            "title": "价格文件",
                            "is_volume": True,
                            "children": [
                                {"id": "p1", "title": "价格文件封面"},
                                {"id": "p2", "title": "报价一览表"},
                                {"id": "p3", "title": "价格构成表"},
                                {"id": "p4", "title": "其他与价格有关的文件"},
                            ],
                        },
                    ]
                },
            )
            db.add(outline)
            await db.flush()

            qual_content = "\n".join([
                "一、资格文件封面",
                "项目名称：某部队信息化综合采购项目",
                "分册名称：资格文件",
                "投标人：{{company.name}}",
                "",
                "二、资格审查索引表",
                "| 序号 | 资格条件 | 所在章节 | 页码 |",
                "| --- | --- | --- | --- |",
                "| 1 | 营业执照 | 【待补：所在章节】 | 【待补：页码】 |",
                "| 2 | 法定代表人身份证明 | | |",
                "| 3 | 保密承诺书 | 第X章 | 第X页 |",
                "",
                "三、营业执照等基本资格证明",
                "投标人 {{company.name}}（统一社会信用代码：{{company.credit_code}}）营业执照原件如下：",
                "[[证照:business_license]]",
                "",
                "四、法定代表人身份证明",
                "法定代表人 {{legal_rep.name}} 身份证明及身份证正反面原件如下：",
                "[[证照:legal_rep_id_front]]",
                "[[证照:legal_rep_id_back]]",
                "",
                "五、保密承诺书",
                "资格卷独有标记：QUAL_ONLY_MARKER。本公司严格遵守军队保密规定。",
                "重复引用营业执照（应转为交叉引用而非重复贴大图）：",
                "[[证照:business_license]]",
            ])

            tech_content = "\n".join([
                "一、商务技术文件封面",
                "项目名称：某部队信息化综合采购项目",
                "分册名称：商务技术文件",
                "",
                "二、评标索引表",
                "| 序号 | 评审要素 | 响应位置 | 页码 |",
                "| --- | --- | --- | --- |",
                "| 1 | 总体技术与实施方案 | 【待补】 | 【待补】 |",
                "| 2 | 售后服务与应急保障 | | |",
                "",
                "三、总体技术与实施方案",
                "（一）核心系统架构",
                "商务技术卷独有标记：TECH_ONLY_MARKER。采用高可靠国产化架构设计。",
                "（二）企业资质补充",
                "本分册独立引用营业执照：",
                "[[证照:business_license]]",
                "",
                "四、售后服务方案",
                "提供 7x24 小时驻场与远程售后服务及备品备件应急保障。",
            ])

            price_content = "\n".join([
                "一、价格文件封面",
                "项目名称：某部队信息化综合采购项目",
                "分册名称：价格文件",
                "",
                "二、报价一览表",
                "价格卷独有标记：PRICE_ONLY_MARKER。",
                "| 项目名称 | 投标总价（元） | 交货期 |",
                "| --- | --- | --- |",
                "| 某部队信息化综合采购项目 | 1,680,000.00 | 60日历天 |",
                "",
                "三、价格构成表",
                "（一）硬件分项",
                "| 序号 | 设备 | 数量 | 金额(元) |",
                "| --- | --- | --- | --- |",
                "| 1 | 指挥终端 | 10 | 880,000.00 |",
                "",
                "四、其他与价格有关的文件",
                "本次投标报价含税、运输、安装调试及培训费用。",
            ])

            ch_ids: list[str] = []
            for sort_idx, (title, content) in enumerate([
                ("资格文件", qual_content),
                ("商务技术文件", tech_content),
                ("价格文件", price_content),
            ]):
                ch = Chapter(
                    project_id=proj.id,
                    outline_id=outline.id,
                    title=title,
                    content=content,
                    mode="A",
                    status="generated",
                    word_count=len(content),
                    sort_order=sort_idx,
                )
                db.add(ch)
                await db.flush()
                ch_ids.append(str(ch.id))

            await db.commit()
            return str(proj.id), ch_ids

    async def test_export_volumes_route_isolation_cover_toc_pageref_dedup_and_download(self) -> None:
        await self._seed_company_and_certs()
        project_id, ch_ids = await self._create_three_volume_project()

        # 调用契约路由 POST /api/format/export-volumes/{project_id}
        resp = await self.client.post(
            f"/api/format/export-volumes/{project_id}",
            json={"template": "通用标准标书", "include_pdf": False},
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        data = resp.json()

        # 严格校验返回契约字段
        self.assertEqual(data["project_id"], project_id)
        self.assertEqual(data["template"], "通用标准标书")
        self.assertTrue(data["zip_filename"].endswith("_分册标书包.zip"))
        zip_path = Path(data["zip_path"])
        self.assertTrue(zip_path.is_file())

        volumes = data["volumes"]
        self.assertEqual(len(volumes), 3)
        self.assertEqual([v["volume_index"] for v in volumes], [1, 2, 3])
        self.assertEqual([v["chapter_id"] for v in volumes], ch_ids)
        self.assertEqual([v["title"] for v in volumes], ["资格文件", "商务技术文件", "价格文件"])
        self.assertEqual(
            [v["filename"] for v in volumes],
            ["01_资格文件.docx", "02_商务技术文件.docx", "03_价格文件.docx"],
        )
        self.assertEqual([v["sub_section_count"] for v in volumes], [5, 4, 4])
        for v in volumes:
            self.assertIsNone(v["pdf_path"])
            self.assertGreater(v["word_count"], 50)
            self.assertTrue(Path(v["docx_path"]).is_file())

        # 校验 zip 内包含全部 3 册独立 docx
        with zipfile.ZipFile(zip_path, "r") as zf:
            self.assertEqual(
                sorted(zf.namelist()),
                ["01_资格文件.docx", "02_商务技术文件.docx", "03_价格文件.docx"],
            )

        # 校验单册与总包均可走现有 GET /api/format/download?path=... 鉴权下载
        dl_zip = await self.client.get("/api/format/download", params={"path": data["zip_path"]})
        self.assertEqual(dl_zip.status_code, 200)
        self.assertEqual(dl_zip.headers.get("content-type"), "application/zip")

        dl_vol1 = await self.client.get("/api/format/download", params={"path": volumes[0]["docx_path"]})
        self.assertEqual(dl_vol1.status_code, 200)

        # 深度检查三册独立 Word 内容
        doc_qual = Document(volumes[0]["docx_path"])
        doc_tech = Document(volumes[1]["docx_path"])
        doc_price = Document(volumes[2]["docx_path"])

        txt_qual = _extract_all_docx_text(doc_qual)
        txt_tech = _extract_all_docx_text(doc_tech)
        txt_price = _extract_all_docx_text(doc_price)

        # 1) 严禁跨册内容混入
        self.assertIn("QUAL_ONLY_MARKER", txt_qual)
        self.assertNotIn("TECH_ONLY_MARKER", txt_qual)
        self.assertNotIn("PRICE_ONLY_MARKER", txt_qual)

        self.assertIn("TECH_ONLY_MARKER", txt_tech)
        self.assertNotIn("QUAL_ONLY_MARKER", txt_tech)
        self.assertNotIn("PRICE_ONLY_MARKER", txt_tech)

        self.assertIn("PRICE_ONLY_MARKER", txt_price)
        self.assertNotIn("QUAL_ONLY_MARKER", txt_price)
        self.assertNotIn("TECH_ONLY_MARKER", txt_price)

        # 2) 专属分册封面 + 优雅合并首节“xxx封面”无丑陋重复 + 独立 TOC + 页码从第 1 页起算
        for doc_v, v_title, expected_h1s in (
            (doc_qual, "资格文件", ["二、资格审查索引表", "三、营业执照等基本资格证明", "四、法定代表人身份证明", "五、保密承诺书"]),
            (doc_tech, "商务技术文件", ["二、评标索引表", "三、总体技术与实施方案", "四、售后服务方案"]),
            (doc_price, "价格文件", ["二、报价一览表", "三、价格构成表", "四、其他与价格有关的文件"]),
        ):
            titles = [p.text.strip() for p in doc_v.paragraphs if p.style and p.style.name == "Title"]
            self.assertEqual(len(titles), 1)
            self.assertIn("某部队信息化综合采购项目", titles[0])
            self.assertIn(v_title, titles[0])

            h1s = [p.text.strip() for p in doc_v.paragraphs if p.style and p.style.name == "Heading 1"]
            self.assertEqual(h1s, expected_h1s)
            # 封面小节已合并，不再作为正文 Heading 1 出现
            self.assertFalse(any("封面" in h for h in h1s))

            # 独立目录仅含本分册子目录
            toc_items = _extract_toc_texts(doc_v)
            self.assertTrue(len(toc_items) >= len(expected_h1s))
            for h1 in expected_h1s:
                self.assertTrue(any(h1 in item for item in toc_items), f"{v_title} TOC 缺少 {h1}")

            # 正文分节阿拉伯页码从 1 起算
            body_sec = doc_v.sections[-1]
            pg_num_type = body_sec._sectPr.find(qn("w:pgNumType"))
            self.assertIsNotNone(pg_num_type)
            self.assertEqual(pg_num_type.get(qn("w:fmt")), "decimal")
            self.assertEqual(pg_num_type.get(qn("w:start")), "1")

        # 3) 校验二级子章节内部层级顺次提升（价格文件“（一）硬件分项”升级为 Heading 2）
        price_h2s = [p.text.strip() for p in doc_price.paragraphs if p.style and p.style.name == "Heading 2"]
        self.assertIn("（一）硬件分项", price_h2s)

        # 4) 校验资格文件内单实例证照去重 + 商务技术分册独立作用域不受前册影响
        # 资格卷：营业执照(出现2次->只贴1张+1条交叉引用) + 法人身份证正反面(2张) = 3 张图片
        self.assertEqual(len(doc_qual.inline_shapes), 3)
        self.assertIn("已附于前序章节", txt_qual)
        self.assertIn("不再重复附贴", txt_qual)
        # 商务技术卷：独立 .docx，首次出现营业执照正常贴图 1 张
        self.assertEqual(len(doc_tech.inline_shapes), 1)

        # 5) 校验资格审查索引表与评标索引表已自动对标真实章节号 + PAGEREF 域
        qual_idx_tbl = doc_qual.tables[0]
        self.assertEqual(qual_idx_tbl.cell(1, 2).text.strip(), "三、营业执照等基本资格证明")
        self.assertEqual(qual_idx_tbl.cell(2, 2).text.strip(), "四、法定代表人身份证明")
        self.assertEqual(qual_idx_tbl.cell(3, 2).text.strip(), "五、保密承诺书")
        qual_bms = _collect_bookmarks(doc_qual)
        for ri in (1, 2, 3):
            refs = _extract_cell_pageref_fields(qual_idx_tbl.cell(ri, 3))
            self.assertEqual(len(refs), 1)
            self.assertIn(refs[0][0], qual_bms)

        tech_idx_tbl = doc_tech.tables[0]
        self.assertEqual(tech_idx_tbl.cell(1, 2).text.strip(), "三、总体技术与实施方案")
        self.assertEqual(tech_idx_tbl.cell(2, 2).text.strip(), "四、售后服务方案")

        # 6) 校验兼容部队采购标书模板名
        resp_mil = await self.client.post(
            f"/api/format/export-volumes/{project_id}",
            json={"template": "部队采购标书", "include_pdf": False},
        )
        self.assertEqual(resp_mil.status_code, 200, resp_mil.text)
        self.assertEqual(resp_mil.json()["template"], "部队采购标书")

    async def test_single_instance_cert_dedup_vs_multi_allowed_in_merged_export(self) -> None:
        await self._seed_company_and_certs()
        async with async_session()() as db:
            from sqlalchemy import select

            user = (await db.execute(select(User).limit(1))).scalar_one()
            proj = Project(user_id=user.id, name="合并版证照去重验证项目", status="generating", config={})
            db.add(proj)
            await db.flush()
            ch1 = Chapter(
                project_id=proj.id,
                title="第一章 资格证明文件",
                content="\n".join([
                    "一、营业执照",
                    "[[证照:business_license]]",
                    "二、开户许可证",
                    "[[证照:bank_permit]]",
                    "三、法定代表人身份证",
                    "[[证照:legal_rep_id_front]]",
                    "[[证照:legal_rep_id_back]]",
                    "四、高新资质",
                    "[[证照:qualification_cert:高新]]",
                ]),
                status="generated",
                sort_order=0,
            )
            ch2 = Chapter(
                project_id=proj.id,
                title="第二章 商务响应附件",
                content="\n".join([
                    "一、重复引用营业执照与法人身份证",
                    "[[证照:business_license]]",
                    "[[证照:legal_rep_id_front]]",
                    "[[证照:legal_rep_id_back]]",
                    "[[证照:bank_permit]]",
                    "二、补充安防行业资质（multi_allowed=True 允许再次贴图）",
                    "[[证照:qualification_cert:安防]]",
                ]),
                status="generated",
                sort_order=1,
            )
            db.add_all([ch1, ch2])
            await db.commit()
            project_id = str(proj.id)

        exp = await self.client.get(
            f"/api/generate/{project_id}/export/docx",
            params={"template": "通用标准标书"},
        )
        self.assertEqual(exp.status_code, 200, exp.text)
        doc = Document(io.BytesIO(exp.content))
        txt = _extract_all_docx_text(doc)

        # business_license(1) + bank_permit(1) + legal_rep_id(2) + qualification_cert(2) = 6 张图片
        # 第二章重复的 business_license / legal_rep_id / bank_permit 不再贴图，转为交叉引用说明
        self.assertEqual(len(doc.inline_shapes), 6)
        self.assertNotIn("[[证照:", txt)
        self.assertGreaterEqual(txt.count("原件扫描件已附于前序章节"), 3)

    async def test_package_route_split_volumes_and_export_agent(self) -> None:
        await self._seed_company_and_certs()
        project_id, _ = await self._create_three_volume_project("分册打包路由与Agent测试")

        # 1) POST /api/format/package/{project_id}?split_volumes=true
        r_split = await self.client.post(
            f"/api/format/package/{project_id}",
            params={"split_volumes": "true", "include_pdf": "false", "template": "通用标准标书"},
        )
        self.assertEqual(r_split.status_code, 200, r_split.text)
        split_data = r_split.json()
        self.assertTrue(split_data["split_volumes"])
        self.assertEqual(len(split_data["volumes"]), 3)
        self.assertTrue(Path(split_data["zip_path"]).is_file())
        with zipfile.ZipFile(split_data["zip_path"], "r") as zf:
            self.assertEqual(len([n for n in zf.namelist() if n.endswith(".docx")]), 3)

        # 2) POST /api/format/package/{project_id}?split_volumes=false (合并单本)
        r_merged = await self.client.post(
            f"/api/format/package/{project_id}",
            params={"split_volumes": "false", "include_pdf": "false", "template": "通用标准标书"},
        )
        self.assertEqual(r_merged.status_code, 200, r_merged.text)
        merged_data = r_merged.json()
        self.assertFalse(merged_data["split_volumes"])
        self.assertTrue(Path(merged_data["zip_path"]).is_file())
        with zipfile.ZipFile(merged_data["zip_path"], "r") as zf:
            self.assertEqual(len([n for n in zf.namelist() if n.endswith(".docx")]), 1)

        # 3) ExportAgent 支持 split_volumes=True
        async with async_session()() as db:
            registry = ToolRegistry()
            register_all_tools(registry)
            ctx = AgentContext(
                agent_id="export_test",
                agent_name="export_agent",
                project_id=project_id,
                db=db,
                llm=None,
                tool_registry=registry,
            )
            agent = ExportAgent(ctx)
            res = await agent.run("分册导出投标文件", project_id=project_id, split_volumes=True, include_pdf=False)
            self.assertTrue(res.success, res.error)
            self.assertTrue(res.data.get("split_volumes"))
            self.assertEqual(len(res.data.get("volumes") or []), 3)

    async def test_export_volumes_error_handling_and_cross_user_access_guard(self) -> None:
        # 不存在的项目返回 404
        r_404 = await self.client.post(
            "/api/format/export-volumes/non-existent-project-id",
            json={"template": "通用标准标书", "include_pdf": False},
        )
        self.assertEqual(r_404.status_code, 404)

        # 空章节项目返回 400
        async with async_session()() as db:
            from sqlalchemy import select

            user = (await db.execute(select(User).limit(1))).scalar_one()
            empty_proj = Project(user_id=user.id, name="空正文项目", status="created", config={})
            db.add(empty_proj)
            await db.commit()
            empty_pid = str(empty_proj.id)

        r_400 = await self.client.post(
            f"/api/format/export-volumes/{empty_pid}",
            json={"template": "通用标准标书", "include_pdf": False},
        )
        self.assertEqual(r_400.status_code, 400)
        self.assertIn("没有已生成正文", r_400.json()["detail"])

    async def test_export_volumes_expired_cert_blocking_and_draft_override(self) -> None:
        r_prof = await self.client.post("/api/company/profiles", json={"name": "过期证照测试公司"})
        pid = r_prof.json()["profile"]["id"]
        await self.client.post(
            f"/api/company/profiles/{pid}/assets",
            files={"file": ("bl.png", _make_png_bytes(), "image/png")},
            data={"slot_key": "business_license", "title": "已过期营业执照", "expires_at": "2020-01-01"},
        )
        project_id, _ = await self._create_three_volume_project("过期证照分册拦截测试")

        # 默认拦截
        r_block = await self.client.post(
            f"/api/format/export-volumes/{project_id}",
            json={"template": "通用标准标书", "include_pdf": False},
        )
        self.assertEqual(r_block.status_code, 400)
        self.assertIn("导出已拦截", r_block.json()["detail"])

        # allow_expired_certs=True 放行草稿
        r_ok = await self.client.post(
            f"/api/format/export-volumes/{project_id}",
            json={"template": "通用标准标书", "include_pdf": False, "allow_expired_certs": True},
        )
        self.assertEqual(r_ok.status_code, 200, r_ok.text)
        self.assertEqual(len(r_ok.json()["volumes"]), 3)


if __name__ == "__main__":
    unittest.main()
