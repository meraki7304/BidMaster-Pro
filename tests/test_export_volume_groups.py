"""自定义分册分组（volume_groups）多章合并独立导出单元测试与 API 集成测试。

覆盖范围：
1. 默认无 volume_groups / 空列表 [] 100% 向后兼容，且响应补充 chapter_ids / chapter_titles / chapter_count；
2. 自定义 2 册 / 3 册合并导出（含空白分册标题兜底“第N分册”、单章分册沿用 build_volume_document、
   多章分册标题层级 Heading 1/2/3 不吞标题不错降级、大纲子节点、章节配图、企业档案占位符与分册作用域证照去重、严禁串册）；
3. POST /api/format/package/{project_id} 在 split_volumes=True 时透传 volume_groups 并正确返回 400 错误；
4. 错误输入拦截（无效/跨项目 chapter_id、跨分册/分册内重复 chapter_id、全空分组）；
5. 正式导出未就绪章节阻断、草稿导出过滤空章节/跳过空分册/全空阻断；
6. 暗标模式防泄密阻断（正文泄密与自定义分册标题泄密均阻断）；
7. 过期证照拦截与 expected_export_version 版本一致性校验。

兼容 standard unittest 与 pytest 运行方式。
"""
from __future__ import annotations

import io
import os
import tempfile
import unittest
import zipfile
from datetime import date, timedelta
from pathlib import Path

import httpx
from docx import Document
from docx.oxml.ns import qn
from PIL import Image

from core.settings import get_settings, reset_settings
from services.database import async_session, close_db, init_db
from services.format import watermark as wm_mod
from services.format.skills.bid_docx_export_skill import (
    _normalize_chapter_body_for_merged_volume,
    build_merged_volume_document,
    find_toc_sdt_element,
)
from services.main import app
from services.models import Chapter, Outline, Project, User
from services.routers import auth as auth_router
from services.routers.rbac import seed_rbac_defaults


def _make_png_bytes(width: int = 800, height: int = 520, color=(240, 246, 255)) -> bytes:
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


class PureMergedVolumeUnitTest(unittest.TestCase):
    """不依赖数据库的纯函数测试：多章合并分册标题层级归位、大纲子节点识别、配图与封面页码。"""

    def test_normalize_chapter_body_strips_dup_title_and_shifts_md_headings(self) -> None:
        raw = "\n".join([
            "# 第一章 总体技术方案",
            "",
            "## 1.1 系统总体架构",
            "采用分层微服务架构。",
            "```python",
            "## 代码块内的注释不应被改写",
            "```",
            "### 1.1.1 接入层设计",
            "高并发负载均衡。",
            "| 列1 | 列2 |",
            "| --- | --- |",
            "| ## 表格单元格不变 | 值 |",
        ])
        norm = _normalize_chapter_body_for_merged_volume("第一章 总体技术方案", raw)
        lines = norm.splitlines()
        self.assertNotIn("# 第一章 总体技术方案", lines)
        self.assertIn("# 1.1 系统总体架构", lines)
        self.assertIn("## 1.1.1 接入层设计", lines)
        self.assertIn("## 代码块内的注释不应被改写", lines)
        self.assertIn("| ## 表格单元格不变 | 值 |", lines)

    def test_normalize_chapter_body_promotes_outline_children_and_plain_decimal(self) -> None:
        outline_children = [
            {
                "title": "系统架构设计",
                "children": [{"title": "微服务分层设计"}],
            },
            {"title": "安全防护体系"},
        ]
        raw = "\n".join([
            "总体技术方案",
            "系统架构设计",
            "系统架构设计应当满足高可用要求。",
            "微服务分层设计",
            "各模块解耦部署。",
            "安全防护体系",
            "满足等保三级规范。",
        ])
        norm = _normalize_chapter_body_for_merged_volume(
            "总体技术方案",
            raw,
            outline_children=outline_children,
        )
        lines = norm.splitlines()
        self.assertEqual(lines[0], "# 系统架构设计")
        self.assertIn("系统架构设计应当满足高可用要求。", lines)
        self.assertIn("## 微服务分层设计", lines)
        self.assertIn("# 安全防护体系", lines)

        # 纯小数二级章节（无中文标题）防误降级
        dec_raw = "\n".join([
            "1.1 服务响应机制",
            "1. 30分钟电话响应",
            "1.1.1 应急预案",
            "详细应急步骤。",
        ])
        dec_norm = _normalize_chapter_body_for_merged_volume("售后服务", dec_raw)
        dec_lines = dec_norm.splitlines()
        self.assertIn("# 1.1 服务响应机制", dec_lines)
        self.assertIn("## 1.1.1 应急预案", dec_lines)
        # 1.1 之后的 "1. 30分钟电话响应" 保持为正文/列表，不越级提升为 #
        self.assertIn("1. 30分钟电话响应", dec_lines)
        self.assertNotIn("# 1. 30分钟电话响应", dec_lines)

        # 完整 1. / 1.1 / 1.1.1 / 1.1.1.1 四级小数体系层级顺序不可倒置
        dec_full_raw = "\n".join([
            "1. 实施范围",
            "正文一。",
            "1.1 阶段划分",
            "正文二。",
            "1.1.1 第一阶段",
            "正文三。",
            "1.1.1.1 细化任务",
            "正文四。",
        ])
        dec_full_norm = _normalize_chapter_body_for_merged_volume("第三章 实施方案", dec_full_raw)
        self.assertEqual(
            dec_full_norm.splitlines(),
            [
                "# 1. 实施范围",
                "正文一。",
                "## 1.1 阶段划分",
                "正文二。",
                "### 1.1.1 第一阶段",
                "正文三。",
                "#### 1.1.1.1 细化任务",
                "正文四。",
            ],
        )

        # 1.1.1 不会在首遍扫描中误触发 first_dec1_idx
        dec_3_before_2 = "\n".join([
            "1.1.1 前置说明",
            "正文。",
            "1.1 正式节",
            "正文。",
            "1.1.1.1 子任务",
            "正文。",
        ])
        dec_3_before_2_norm = _normalize_chapter_body_for_merged_volume("第四章 补充", dec_3_before_2)
        self.assertEqual(
            dec_3_before_2_norm.splitlines(),
            [
                "## 1.1.1 前置说明",
                "正文。",
                "# 1.1 正式节",
                "正文。",
                "### 1.1.1.1 子任务",
                "正文。",
            ],
        )

        # 端到端验证 build_merged_volume_document 生成的 Heading 1..5 样式层级完全严格递进
        doc_dec, _ = build_merged_volume_document(
            "多级小数层级测试项目",
            "技术方案分册",
            [("第三章 实施方案", dec_full_raw), ("第四章 质量保障", "一、质量体系\n正文。")],
            include_toc=True,
            cover=None,
        )
        styled_headings = [
            (p.style.name, p.text.strip())
            for p in doc_dec.paragraphs
            if p.style and p.style.name.startswith("Heading ")
        ]
        self.assertEqual(
            styled_headings,
            [
                ("Heading 1", "第三章 实施方案"),
                ("Heading 2", "1. 实施范围"),
                ("Heading 3", "1.1 阶段划分"),
                ("Heading 4", "1.1.1 第一阶段"),
                ("Heading 5", "1.1.1.1 细化任务"),
                ("Heading 1", "第四章 质量保障"),
            ],
        )

    def test_build_merged_volume_document_preserves_h1_order_toc_cover_and_images(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            img1 = Path(tmp) / "ch1.png"
            img2 = Path(tmp) / "ch2.png"
            img1.write_bytes(_make_png_bytes(800, 500, color=(220, 235, 255)))
            img2.write_bytes(_make_png_bytes(800, 500, color=(235, 255, 235)))

            rep: dict = {}
            doc, meta = build_merged_volume_document(
                "智慧城市一网统管项目",
                "商务技术文件",
                [
                    (
                        "第一章 总体技术方案",
                        "# 第一章 总体技术方案\n## 1.1 系统架构设计\n核心架构如下：\n[插图位置：总体架构图]\n### 1.1.1 数据中台\n支持实时分析。",
                    ),
                    (
                        "第二章 项目实施方案",
                        "组织架构说明\n配备专职实施团队。\n实施流程\n[插图位置：实施流程图]\n按里程碑验收。",
                    ),
                ],
                outline_children_by_idx={
                    1: [{"title": "组织架构说明"}, {"title": "实施流程"}],
                },
                chapter_images={0: img1, 1: img2},
                include_toc=True,
                cover={"bidder_name": "星河科技有限公司", "project_code": "ZH-2026-01"},
                assembly_report=rep,
            )

            self.assertEqual(meta["sub_section_count"], 2)
            # 专属封面唯一 Title
            titles = [p.text.strip() for p in doc.paragraphs if p.style and p.style.name == "Title"]
            self.assertEqual(len(titles), 1)
            self.assertIn("智慧城市一网统管项目", titles[0])
            self.assertIn("商务技术文件", titles[0])

            # 顶层章保留为 Heading 1，子节精准落在 Heading 2 / Heading 3
            h1s = [p.text.strip() for p in doc.paragraphs if p.style and p.style.name == "Heading 1"]
            h2s = [p.text.strip() for p in doc.paragraphs if p.style and p.style.name == "Heading 2"]
            h3s = [p.text.strip() for p in doc.paragraphs if p.style and p.style.name == "Heading 3"]
            self.assertEqual(h1s, ["第一章 总体技术方案", "第二章 项目实施方案"])
            self.assertEqual(h2s, ["1.1 系统架构设计", "组织架构说明", "实施流程"])
            self.assertEqual(h3s, ["1.1.1 数据中台"])

            # 自动目录包含本册所有一级/二级/三级标题
            toc_items = _extract_toc_texts(doc)
            for expected in ("第一章 总体技术方案", "1.1 系统架构设计", "1.1.1 数据中台", "第二章 项目实施方案", "组织架构说明"):
                self.assertTrue(any(expected in item for item in toc_items), f"TOC 缺少 {expected}")

            # 独立页码从 1 起算
            body_sec = doc.sections[-1]
            pg_num_type = body_sec._sectPr.find(qn("w:pgNumType"))
            self.assertIsNotNone(pg_num_type)
            self.assertEqual(pg_num_type.get(qn("w:fmt")), "decimal")
            self.assertEqual(pg_num_type.get(qn("w:start")), "1")

            # 两章各自配图均成功嵌入
            self.assertEqual(len(doc.inline_shapes), 2)
            self.assertEqual(rep["embedded_illustrations"], 2)


class ExportVolumeGroupsApiTest(unittest.IsolatedAsyncioTestCase):
    """端到端 API 与数据库集成测试：自定义分册分组导出、打包透传与全套安全闸门。"""

    async def asyncSetUp(self) -> None:
        self._orig_env = os.environ.copy()
        self._tmp_dir = tempfile.TemporaryDirectory()
        self._root = Path(self._tmp_dir.name)

        os.environ["BMP_DEBUG"] = "false"
        os.environ["BMP_DB_TYPE"] = "sqlite"
        os.environ["BMP_DATA_DIR"] = str(self._root)
        os.environ["BMP_SQLITE_PATH"] = str(self._root / "test_vol_groups.db")
        os.environ["BMP_AUTH_ENABLED"] = "false"
        os.environ["BMP_ADMIN_EMAIL"] = "admin@volgroups.test"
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

    async def _seed_company_profile(self, *, name: str = "星河防务科技有限公司", expired: bool = False) -> str:
        exp_date = "2020-01-01" if expired else (date.today() + timedelta(days=365)).strftime("%Y-%m-%d")
        r_prof = await self.client.post(
            "/api/company/profiles",
            json={
                "name": name,
                "short_name": "星河防务",
                "credit_code": "91110108MA01234567",
                "legal_rep_name": "陈建军",
                "authorized_rep_name": "周明远",
                "bank_name": "中国工商银行北京分行",
                "bank_account": "0200001234567890001",
            },
        )
        self.assertEqual(r_prof.status_code, 200, r_prof.text)
        pid = r_prof.json()["profile"]["id"]

        for slot, title in (
            ("business_license", "营业执照副本"),
            ("legal_rep_id_front", "法人身份证人像面"),
            ("legal_rep_id_back", "法人身份证国徽面"),
        ):
            up = await self.client.post(
                f"/api/company/profiles/{pid}/assets",
                files={"file": (f"{slot}.png", _make_png_bytes(880, 560), "image/png")},
                data={"slot_key": slot, "title": title, "expires_at": exp_date},
            )
            self.assertEqual(up.status_code, 200, up.text)
        return pid

    async def _create_six_chapter_project(self, project_name: str = "智慧园区综合建设招标项目") -> tuple[str, list[str]]:
        async with async_session()() as db:
            from sqlalchemy import select

            user = (await db.execute(select(User).limit(1))).scalar_one()
            proj = Project(
                user_id=user.id,
                name=project_name,
                status="generating",
                config={
                    "bid_cover": {
                        "project_code": "YQ-2026-088",
                        "lot_no": "第1标段",
                    }
                },
            )
            db.add(proj)
            await db.flush()

            outline = Outline(
                project_id=proj.id,
                mode="standard",
                tree={
                    "chapters": [
                        {"id": "c1", "title": "第一章 投标函", "children": [{"id": "c1_1", "title": "一、投标承诺"}]},
                        {"id": "c2", "title": "第二章 营业执照与资质", "children": []},
                        {"id": "c3", "title": "第三章 类似项目业绩", "children": []},
                        {
                            "id": "c4",
                            "title": "第四章 总体技术方案",
                            "children": [
                                {"id": "c4_1", "title": "云边协同架构", "children": [{"id": "c4_1_1", "title": "边缘计算节点"}]},
                                {"id": "c4_2", "title": "安全合规设计"},
                            ],
                        },
                        {
                            "id": "c5",
                            "title": "第五章 售后服务方案",
                            "children": [{"id": "c5_1", "title": "驻场保障机制"}],
                        },
                        {
                            "id": "c6",
                            "title": "第六章 报价文件",
                            "children": [
                                {"id": "c6_1", "title": "一、开标一览表"},
                                {"id": "c6_2", "title": "二、分项报价明细"},
                            ],
                        },
                    ]
                },
            )
            db.add(outline)
            await db.flush()

            specs = [
                (
                    "第一章 投标函",
                    "\n".join([
                        "# 第一章 投标函",
                        "一、投标承诺",
                        "CH1_MARKER 投标人 {{company.name}} 郑重提交投标文件，法定代表人 {{legal_rep.name}}。",
                    ]),
                ),
                (
                    "第二章 营业执照与资质",
                    "\n".join([
                        "第二章 营业执照与资质",
                        "CH2_MARKER 本公司统一社会信用代码 {{company.credit_code}}，营业执照原件如下：",
                        "[[证照:business_license]]",
                    ]),
                ),
                (
                    "第三章 类似项目业绩",
                    "\n".join([
                        "## 3.1 重点政府业绩",
                        "CH3_MARKER 近三年完成多个大型园区数字化项目。",
                        "### 3.1.1 案例复核证明",
                        "同分册内再次引用营业执照应自动去重为交叉引用：",
                        "[[证照:business_license]]",
                    ]),
                ),
                (
                    "第四章 总体技术方案",
                    "\n".join([
                        "云边协同架构",
                        "CH4_MARKER 系统采用云边协同架构设计。",
                        "[插图位置：云边协同总体架构图]",
                        "边缘计算节点",
                        "支持断网自治运行。",
                        "安全合规设计",
                        "本分册独立引用营业执照原件：",
                        "[[证照:business_license]]",
                    ]),
                ),
                (
                    "第五章 售后服务方案",
                    "\n".join([
                        "# 第五章 售后服务方案",
                        "## 5.1 驻场保障机制",
                        "CH5_MARKER 提供 7x24 小时应急响应服务。",
                        "[插图位置：售后运维流程图]",
                        "### 5.1.1 备品备件保障",
                        "区域备件库 2 小时可达。",
                    ]),
                ),
                (
                    "第六章 报价文件",
                    "\n".join([
                        "第六章 报价文件",
                        "一、开标一览表",
                        "CH6_MARKER 投标总报价为 2,880,000.00 元。",
                        "| 项目 | 报价(元) |",
                        "| --- | --- |",
                        "| 智慧园区平台 | 2880000 |",
                        "二、分项报价明细",
                        "包含硬件、软件及三年维保费用。",
                    ]),
                ),
            ]

            ch_ids: list[str] = []
            for idx, (title, content) in enumerate(specs):
                ch = Chapter(
                    project_id=proj.id,
                    outline_id=outline.id,
                    title=title,
                    content=content,
                    mode="A",
                    status="generated",
                    word_count=len(content),
                    sort_order=idx,
                )
                db.add(ch)
                await db.flush()
                ch_ids.append(str(ch.id))

            await db.commit()
            return str(proj.id), ch_ids

    async def test_default_backward_compatibility_none_and_empty_list(self) -> None:
        await self._seed_company_profile()
        project_id, ch_ids = await self._create_six_chapter_project("默认向后兼容项目")

        for extra_payload in ({}, {"volume_groups": []}, {"volume_groups": None}):
            resp = await self.client.post(
                f"/api/format/export-volumes/{project_id}",
                json={"template": "通用标准标书", "include_pdf": False, **extra_payload},
            )
            self.assertEqual(resp.status_code, 200, resp.text)
            data = resp.json()
            volumes = data["volumes"]
            self.assertEqual(len(volumes), 6)
            self.assertEqual([v["chapter_id"] for v in volumes], ch_ids)
            for idx, v in enumerate(volumes):
                self.assertEqual(v["chapter_ids"], [ch_ids[idx]])
                self.assertEqual(v["chapter_count"], 1)
                self.assertEqual(len(v["chapter_titles"]), 1)
                self.assertEqual(v["chapter_titles"][0], v["title"])

    async def test_custom_three_volume_groups_merge_isolation_headings_images_and_certs(self) -> None:
        await self._seed_company_profile()
        project_id, ch_ids = await self._create_six_chapter_project()

        # 为第四章、第五章准备专属配图
        ill_dir = get_settings().get_projects_dir() / project_id / "illustrations"
        ill_dir.mkdir(parents=True, exist_ok=True)
        (ill_dir / f"{ch_ids[3]}.png").write_bytes(_make_png_bytes(840, 520, color=(220, 235, 255)))
        (ill_dir / f"{ch_ids[4]}.png").write_bytes(_make_png_bytes(840, 520, color=(230, 255, 235)))

        resp = await self.client.post(
            f"/api/format/export-volumes/{project_id}",
            json={
                "template": "通用标准标书",
                "include_pdf": False,
                "volume_groups": [
                    {"title": "空分组应被过滤", "chapter_ids": []},
                    {"title": "资格文件", "chapter_ids": [ch_ids[0], ch_ids[1], ch_ids[2]]},
                    {"title": "商务技术文件", "chapter_ids": [ch_ids[3], ch_ids[4]]},
                    {"title": "价格文件", "chapter_ids": [ch_ids[5]]},
                ],
            },
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        data = resp.json()

        volumes = data["volumes"]
        self.assertEqual(len(volumes), 3)
        self.assertEqual([v["volume_index"] for v in volumes], [1, 2, 3])
        self.assertEqual([v["title"] for v in volumes], ["资格文件", "商务技术文件", "价格文件"])
        self.assertEqual(
            [v["filename"] for v in volumes],
            ["01_资格文件.docx", "02_商务技术文件.docx", "03_价格文件.docx"],
        )

        # 校验新增响应字段 chapter_ids / chapter_titles / chapter_count
        self.assertEqual(volumes[0]["chapter_ids"], [ch_ids[0], ch_ids[1], ch_ids[2]])
        self.assertEqual(volumes[0]["chapter_titles"], ["第一章 投标函", "第二章 营业执照与资质", "第三章 类似项目业绩"])
        self.assertEqual(volumes[0]["chapter_count"], 3)
        self.assertEqual(volumes[0]["chapter_id"], ch_ids[0])

        self.assertEqual(volumes[1]["chapter_ids"], [ch_ids[3], ch_ids[4]])
        self.assertEqual(volumes[1]["chapter_titles"], ["第四章 总体技术方案", "第五章 售后服务方案"])
        self.assertEqual(volumes[1]["chapter_count"], 2)

        self.assertEqual(volumes[2]["chapter_ids"], [ch_ids[5]])
        self.assertEqual(volumes[2]["chapter_titles"], ["第六章 报价文件"])
        self.assertEqual(volumes[2]["chapter_count"], 1)

        # 校验 ZIP 仅含 3 册 .docx
        zip_path = Path(data["zip_path"])
        self.assertTrue(zip_path.is_file())
        with zipfile.ZipFile(zip_path, "r") as zf:
            self.assertEqual(
                sorted(zf.namelist()),
                ["01_资格文件.docx", "02_商务技术文件.docx", "03_价格文件.docx"],
            )

        # 逐册解析 .docx 验证渲染质量与零串册
        doc1 = Document(volumes[0]["docx_path"])
        doc2 = Document(volumes[1]["docx_path"])
        doc3 = Document(volumes[2]["docx_path"])

        txt1 = _extract_all_docx_text(doc1)
        txt2 = _extract_all_docx_text(doc2)
        txt3 = _extract_all_docx_text(doc3)

        # 1) 内容归属严格匹配、绝不串册
        for m in ("CH1_MARKER", "CH2_MARKER", "CH3_MARKER"):
            self.assertIn(m, txt1)
            self.assertNotIn(m, txt2)
            self.assertNotIn(m, txt3)
        for m in ("CH4_MARKER", "CH5_MARKER"):
            self.assertIn(m, txt2)
            self.assertNotIn(m, txt1)
            self.assertNotIn(m, txt3)
        self.assertIn("CH6_MARKER", txt3)
        self.assertNotIn("CH6_MARKER", txt1)
        self.assertNotIn("CH6_MARKER", txt2)

        # 2) 企业档案占位符已替换
        self.assertIn("星河防务科技有限公司", txt1)
        self.assertIn("陈建军", txt1)
        self.assertNotIn("{{company.name}}", txt1)

        # 3) 分册 1（3 章合并）：封面、TOC、Heading 1/2/3、无重复章标题、页码从 1 起算、分册内证照去重
        t1 = [p.text.strip() for p in doc1.paragraphs if p.style and p.style.name == "Title"]
        self.assertEqual(len(t1), 1)
        self.assertIn("资格文件", t1[0])

        h1_vol1 = [p.text.strip() for p in doc1.paragraphs if p.style and p.style.name == "Heading 1"]
        h2_vol1 = [p.text.strip() for p in doc1.paragraphs if p.style and p.style.name == "Heading 2"]
        h3_vol1 = [p.text.strip() for p in doc1.paragraphs if p.style and p.style.name == "Heading 3"]
        self.assertEqual(h1_vol1, ["第一章 投标函", "第二章 营业执照与资质", "第三章 类似项目业绩"])
        self.assertIn("一、投标承诺", h2_vol1)
        self.assertIn("3.1 重点政府业绩", h2_vol1)
        self.assertIn("3.1.1 案例复核证明", h3_vol1)
        # 检查没有把“第一章 投标函”或“第二章 营业执照与资质”重复输出为正文段落
        body_paras_1 = [p.text.strip() for p in doc1.paragraphs if p.style and p.style.name == "Normal"]
        self.assertNotIn("第一章 投标函", body_paras_1)
        self.assertNotIn("第二章 营业执照与资质", body_paras_1)
        # 证照在分册 1 内出现 2 次 -> 贴图 1 张 + 1 次交叉引用
        self.assertEqual(len(doc1.inline_shapes), 1)
        self.assertIn("原件扫描件已附于前序章节", txt1)

        toc1 = _extract_toc_texts(doc1)
        self.assertTrue(any("第一章 投标函" in x for x in toc1))
        self.assertTrue(any("第三章 类似项目业绩" in x for x in toc1))
        self.assertFalse(any("第四章 总体技术方案" in x for x in toc1))

        # 4) 分册 2（2 章合并）：大纲子节点 + 两章配图 + 独立作用域营业执照贴图（不跨册丢失）
        t2 = [p.text.strip() for p in doc2.paragraphs if p.style and p.style.name == "Title"]
        self.assertEqual(len(t2), 1)
        self.assertIn("商务技术文件", t2[0])

        h1_vol2 = [p.text.strip() for p in doc2.paragraphs if p.style and p.style.name == "Heading 1"]
        h2_vol2 = [p.text.strip() for p in doc2.paragraphs if p.style and p.style.name == "Heading 2"]
        h3_vol2 = [p.text.strip() for p in doc2.paragraphs if p.style and p.style.name == "Heading 3"]
        self.assertEqual(h1_vol2, ["第四章 总体技术方案", "第五章 售后服务方案"])
        self.assertIn("云边协同架构", h2_vol2)
        self.assertIn("安全合规设计", h2_vol2)
        self.assertIn("5.1 驻场保障机制", h2_vol2)
        self.assertIn("边缘计算节点", h3_vol2)
        self.assertIn("5.1.1 备品备件保障", h3_vol2)
        # 分册 2 应包含：第 4 章配图(1) + 第 4 章营业执照(1) + 第 5 章配图(1) = 3 张图片
        self.assertEqual(len(doc2.inline_shapes), 3)

        # 5) 分册 3（单章）：沿用 build_volume_document，剥离源章重复标题并提升一、/二、为 Heading 1
        t3 = [p.text.strip() for p in doc3.paragraphs if p.style and p.style.name == "Title"]
        self.assertEqual(len(t3), 1)
        self.assertIn("价格文件", t3[0])
        h1_vol3 = [p.text.strip() for p in doc3.paragraphs if p.style and p.style.name == "Heading 1"]
        self.assertEqual(h1_vol3, ["一、开标一览表", "二、分项报价明细"])
        self.assertFalse(any("价格文件总述" in h for h in h1_vol3))

        # 6) 所有 3 册正文节页码均从第 1 页独立起算
        for doc_v in (doc1, doc2, doc3):
            pg_num_type = doc_v.sections[-1]._sectPr.find(qn("w:pgNumType"))
            self.assertIsNotNone(pg_num_type)
            self.assertEqual(pg_num_type.get(qn("w:fmt")), "decimal")
            self.assertEqual(pg_num_type.get(qn("w:start")), "1")

    async def test_two_volume_fallback_titles_and_package_route_forwarding(self) -> None:
        await self._seed_company_profile()
        project_id, ch_ids = await self._create_six_chapter_project("两册打包与标题兜底项目")

        # 通过 POST /api/format/package/{project_id}（split_volumes=True）透传两册分组，且测试空标题兜底“第N分册”
        r_pkg = await self.client.post(
            f"/api/format/package/{project_id}",
            json={
                "template": "通用标准标书",
                "include_pdf": False,
                "split_volumes": True,
                "volume_groups": [
                    {"title": "   ", "chapter_ids": [ch_ids[0], ch_ids[1], ch_ids[2], ch_ids[5]]},
                    {"title": "", "chapter_ids": [ch_ids[3], ch_ids[4]]},
                ],
            },
        )
        self.assertEqual(r_pkg.status_code, 200, r_pkg.text)
        data = r_pkg.json()
        self.assertTrue(data["split_volumes"])
        volumes = data["volumes"]
        self.assertEqual(len(volumes), 2)
        self.assertEqual([v["title"] for v in volumes], ["第1分册", "第2分册"])
        self.assertEqual([v["chapter_count"] for v in volumes], [4, 2])
        self.assertEqual(volumes[0]["chapter_ids"], [ch_ids[0], ch_ids[1], ch_ids[2], ch_ids[5]])
        self.assertEqual(volumes[1]["chapter_ids"], [ch_ids[3], ch_ids[4]])
        with zipfile.ZipFile(data["zip_path"], "r") as zf:
            self.assertEqual(sorted(zf.namelist()), ["01_第1分册.docx", "02_第2分册.docx"])

        # package 路由收到非法 volume_groups 时必须返回 400 而非 500
        r_bad_pkg = await self.client.post(
            f"/api/format/package/{project_id}",
            json={
                "template": "通用标准标书",
                "include_pdf": False,
                "split_volumes": True,
                "volume_groups": [{"title": "非法", "chapter_ids": ["non-existent-id"]}],
            },
        )
        self.assertEqual(r_bad_pkg.status_code, 400, r_bad_pkg.text)

    async def test_validation_errors_invalid_duplicate_and_empty_groups(self) -> None:
        project_id, ch_ids = await self._create_six_chapter_project("分组校验项目A")
        other_pid, other_ch_ids = await self._create_six_chapter_project("分组校验项目B")
        self.assertNotEqual(project_id, other_pid)

        # 1) 不存在的 chapter_id -> 400
        r1 = await self.client.post(
            f"/api/format/export-volumes/{project_id}",
            json={
                "volume_groups": [{"title": "资格文件", "chapter_ids": [ch_ids[0], "bad-chapter-id"]}],
            },
        )
        self.assertEqual(r1.status_code, 400, r1.text)

        # 2) 属于其他项目的 chapter_id -> 400
        r2 = await self.client.post(
            f"/api/format/export-volumes/{project_id}",
            json={
                "volume_groups": [{"title": "资格文件", "chapter_ids": [ch_ids[0], other_ch_ids[0]]}],
            },
        )
        self.assertEqual(r2.status_code, 400, r2.text)

        # 3) 同一 chapter_id 重复出现在多个分册 -> 400
        r3 = await self.client.post(
            f"/api/format/export-volumes/{project_id}",
            json={
                "volume_groups": [
                    {"title": "第一册", "chapter_ids": [ch_ids[0], ch_ids[1]]},
                    {"title": "第二册", "chapter_ids": [ch_ids[1], ch_ids[2]]},
                ],
            },
        )
        self.assertEqual(r3.status_code, 400, r3.text)

        # 4) 同一分册内重复 chapter_id -> 400
        r4 = await self.client.post(
            f"/api/format/export-volumes/{project_id}",
            json={
                "volume_groups": [
                    {"title": "第一册", "chapter_ids": [ch_ids[0], ch_ids[0]]},
                ],
            },
        )
        self.assertEqual(r4.status_code, 400, r4.text)

        # 5) 所有分组 chapter_ids 均为空 -> 400
        r5 = await self.client.post(
            f"/api/format/export-volumes/{project_id}",
            json={
                "volume_groups": [
                    {"title": "空分册1", "chapter_ids": []},
                    {"title": "空分册2", "chapter_ids": []},
                ],
            },
        )
        self.assertEqual(r5.status_code, 400, r5.text)

    async def test_formal_unready_blocking_and_draft_export_skip_empty_group(self) -> None:
        async with async_session()() as db:
            from sqlalchemy import select

            user = (await db.execute(select(User).limit(1))).scalar_one()
            proj = Project(user_id=user.id, name="草稿与未就绪阻断项目", status="generating", config={})
            db.add(proj)
            await db.flush()

            ch_ready_1 = Chapter(
                project_id=proj.id,
                title="第一章 投标函",
                content="READY_1 正式正文内容。",
                status="generated",
                sort_order=0,
            )
            ch_ready_2 = Chapter(
                project_id=proj.id,
                title="第二章 技术方案",
                content="READY_2 技术方案正文。",
                status="generated",
                sort_order=1,
            )
            ch_partial = Chapter(
                project_id=proj.id,
                title="第三章 售后服务",
                content="PARTIAL_3 半章草稿内容。",
                status="partial",
                sort_order=2,
            )
            ch_empty = Chapter(
                project_id=proj.id,
                title="第四章 报价清单",
                content="",
                status="pending",
                sort_order=3,
            )
            db.add_all([ch_ready_1, ch_ready_2, ch_partial, ch_empty])
            await db.commit()
            pid = str(proj.id)
            ids = [str(ch_ready_1.id), str(ch_ready_2.id), str(ch_partial.id), str(ch_empty.id)]

        # 1) 正式导出包含未就绪章节（partial / pending）-> 阻断 400
        r_block = await self.client.post(
            f"/api/format/export-volumes/{pid}",
            json={
                "is_draft": False,
                "volume_groups": [
                    {"title": "商务技术册", "chapter_ids": [ids[0], ids[2]]},
                    {"title": "价格册", "chapter_ids": [ids[3]]},
                ],
            },
        )
        self.assertEqual(r_block.status_code, 400, r_block.text)
        self.assertEqual(r_block.json().get("code"), "EXPORT_CHAPTERS_UNREADY")

        # 2) 正式导出仅选择已就绪章节 -> 成功放行
        r_ready_only = await self.client.post(
            f"/api/format/export-volumes/{pid}",
            json={
                "is_draft": False,
                "volume_groups": [
                    {"title": "已就绪合并册", "chapter_ids": [ids[0], ids[1]]},
                ],
            },
        )
        self.assertEqual(r_ready_only.status_code, 200, r_ready_only.text)
        self.assertEqual(r_ready_only.json()["volumes"][0]["chapter_ids"], [ids[0], ids[1]])

        # 3) 草稿导出：第 1 册含 ready+partial，第 2 册全为空 -> 自动跳过第 2 册并成功导出第 1 册草稿
        r_draft = await self.client.post(
            f"/api/format/export-volumes/{pid}",
            json={
                "is_draft": True,
                "volume_groups": [
                    {"title": "商务技术草稿", "chapter_ids": [ids[0], ids[2]]},
                    {"title": "空白价格册", "chapter_ids": [ids[3]]},
                ],
            },
        )
        self.assertEqual(r_draft.status_code, 200, r_draft.text)
        draft_data = r_draft.json()
        self.assertTrue(draft_data["is_draft"])
        self.assertEqual(len(draft_data["volumes"]), 1)
        self.assertEqual(draft_data["volumes"][0]["title"], "商务技术草稿")
        self.assertEqual(draft_data["volumes"][0]["chapter_ids"], [ids[0], ids[2]])
        self.assertEqual(draft_data["volumes"][0]["chapter_count"], 2)
        self.assertTrue(any("空白价格册" in w for w in draft_data.get("warnings", [])))

        # 4) 草稿导出所选全部章节均无内容 -> 阻断 EXPORT_NO_CONTENT
        r_draft_empty = await self.client.post(
            f"/api/format/export-volumes/{pid}",
            json={
                "is_draft": True,
                "volume_groups": [
                    {"title": "全空分册", "chapter_ids": [ids[3]]},
                ],
            },
        )
        self.assertEqual(r_draft_empty.status_code, 400, r_draft_empty.text)
        self.assertEqual(r_draft_empty.json().get("code"), "EXPORT_NO_CONTENT")

    async def test_dark_bid_leak_blocked_for_content_and_custom_volume_title(self) -> None:
        await self._seed_company_profile(name="星河防务科技有限公司")
        async with async_session()() as db:
            from sqlalchemy import select

            user = (await db.execute(select(User).limit(1))).scalar_one()
            proj = Project(user_id=user.id, name="某政务云技术暗标采购", status="generating", config={})
            db.add(proj)
            await db.flush()
            ch1 = Chapter(
                project_id=proj.id,
                title="第一章 总体技术方案",
                content="本方案采用高可用分布式架构，确保业务连续性。",
                status="generated",
                sort_order=0,
            )
            ch2 = Chapter(
                project_id=proj.id,
                title="第二章 运维保障方案",
                content="提供 7x24 小时响应与定期巡检机制。",
                status="generated",
                sort_order=1,
            )
            ch_leak = Chapter(
                project_id=proj.id,
                title="第三章 实施团队说明",
                content="本项目由星河防务科技有限公司核心团队驻场交付。",
                status="generated",
                sort_order=2,
            )
            db.add_all([ch1, ch2, ch_leak])
            await db.commit()
            pid = str(proj.id)
            ids = [str(ch1.id), str(ch2.id), str(ch_leak.id)]

        # 1) 章节正文泄密 -> 阻断
        r_body_leak = await self.client.post(
            f"/api/format/export-volumes/{pid}",
            json={
                "template": "技术标暗标",
                "include_pdf": False,
                "volume_groups": [
                    {"title": "技术方案分册", "chapter_ids": [ids[0], ids[2]]},
                ],
            },
        )
        self.assertEqual(r_body_leak.status_code, 400, r_body_leak.text)
        self.assertEqual(r_body_leak.json().get("code"), "DARK_BID_IDENTITY_LEAK")

        # 2) 正文干净，但自定义分册标题本身含企业名称 -> 同样阻断
        r_title_leak = await self.client.post(
            f"/api/format/export-volumes/{pid}",
            json={
                "template": "技术标暗标",
                "include_pdf": False,
                "volume_groups": [
                    {"title": "星河防务科技有限公司技术方案", "chapter_ids": [ids[0], ids[1]]},
                ],
            },
        )
        self.assertEqual(r_title_leak.status_code, 400, r_title_leak.text)
        self.assertEqual(r_title_leak.json().get("code"), "DARK_BID_IDENTITY_LEAK")

        # 3) 正文与自定义分册标题均干净 -> 正常导出通过且零泄露
        r_clean = await self.client.post(
            f"/api/format/export-volumes/{pid}",
            json={
                "template": "技术标暗标",
                "include_pdf": False,
                "volume_groups": [
                    {"title": "技术方案总册", "chapter_ids": [ids[0], ids[1]]},
                ],
            },
        )
        self.assertEqual(r_clean.status_code, 200, r_clean.text)
        clean_vol = r_clean.json()["volumes"][0]
        self.assertEqual(clean_vol["chapter_count"], 2)
        clean_txt = _extract_all_docx_text(Document(clean_vol["docx_path"]))
        self.assertNotIn("星河防务", clean_txt)

    async def test_expired_certs_blocking_and_export_version_guard(self) -> None:
        await self._seed_company_profile(expired=True)
        project_id, ch_ids = await self._create_six_chapter_project("过期证照与版本校验项目")

        groups = [
            {"title": "资格文件", "chapter_ids": [ch_ids[0], ch_ids[1]]},
            {"title": "技术报价文件", "chapter_ids": [ch_ids[3], ch_ids[5]]},
        ]

        # 1) 过期证照在正式导出中被拦截
        r_exp_block = await self.client.post(
            f"/api/format/export-volumes/{project_id}",
            json={"template": "通用标准标书", "include_pdf": False, "volume_groups": groups},
        )
        self.assertEqual(r_exp_block.status_code, 400, r_exp_block.text)
        self.assertEqual(r_exp_block.json().get("code"), "EXPIRED_CERTIFICATES_BLOCKED")

        # 2) allow_expired_certs=True 放行并获取有效 export_version
        r_ok = await self.client.post(
            f"/api/format/export-volumes/{project_id}",
            json={
                "template": "通用标准标书",
                "include_pdf": False,
                "allow_expired_certs": True,
                "volume_groups": groups,
            },
        )
        self.assertEqual(r_ok.status_code, 200, r_ok.text)
        valid_version = r_ok.json()["export_version"]
        self.assertTrue(valid_version)

        # 3) 传入一致的 export_version 通过；传入过期的 export_version 拦截 409
        r_ver_ok = await self.client.post(
            f"/api/format/export-volumes/{project_id}",
            json={
                "template": "通用标准标书",
                "include_pdf": False,
                "allow_expired_certs": True,
                "export_version": valid_version,
                "volume_groups": groups,
            },
        )
        self.assertEqual(r_ver_ok.status_code, 200, r_ver_ok.text)

        r_ver_mismatch = await self.client.post(
            f"/api/format/export-volumes/{project_id}",
            json={
                "template": "通用标准标书",
                "include_pdf": False,
                "allow_expired_certs": True,
                "export_version": "expv1_stale_version",
                "volume_groups": groups,
            },
        )
        self.assertEqual(r_ver_mismatch.status_code, 409, r_ver_mismatch.text)
        self.assertEqual(r_ver_mismatch.json().get("code"), "EXPORT_VERSION_MISMATCH")


if __name__ == "__main__":
    unittest.main()
