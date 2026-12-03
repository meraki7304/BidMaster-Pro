"""跨模块全链路端到端闭环回归测试（标准库 unittest）。

串联验证 5 个模块协同工作与接口契约对齐：
1. outline-tpl：招标文件含三部分分册与 12+ 标准附件时，OutlineGenSkill 严格锁定原名与顺序；
   部队采购三部分模板（templates/部队采购标书.yaml + StructureTemplateSkill["military"]）加载与 chapter_type 完整对齐。
2. leaf-content：ContentGenSkill 对《价格文件》4 子目录严格边界生成零技术套话与零插图污染；
   对 12+ 附件按叶子小节逐节生成并在单节瞬态失败时自动重试补齐至 100% 齐全；
   同册跨章节单实例证照去重且三册间独立保留。
3. volume-export：通过 POST /api/format/export-volumes/{project_id}（export_project_volumes）
   以「部队采购标书」模板导出 3 个独立 .docx 分册 + .zip 总包；验证每册独立封面/目录/无跨册串文、
   《资格审查索引表》与《评标索引表》自动填充真实章节号与原生 Word PAGEREF 书签域，及导出侧证照去重。
4. doc-filler：通过 /api/template-filler 闭环上传含合并单元格与多表格的真实 .docx 需求书模板，
   验证企业档案本地直填 + 知识库 RAG 补充（“有啥补充啥”）+ 敏感字段零外发 LLM + 原格式无损回写与 apply-edits 重导出。
"""
from __future__ import annotations

import io
import json
import os
import re
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

import httpx
from docx import Document as DocxDocument
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from PIL import Image

from core.rag_engine.vector_store import VectorStore
from core.settings import get_settings, reset_settings
from core.skill_engine.base import SkillContext
from services.company_vault import build_export_readiness_report, extract_project_known_meta
from services.database import async_session, close_db, init_db
from services.format.skills.bid_docx_export_skill import BidDocxExportSkill, find_toc_sdt_element
from services.format.skills.docx_format_skill import DocxFormatSkill
from services.generate.skills.content_gen_skill import (
    SECTION_SKELETONS,
    ContentGenSkill,
    deduplicate_volume_chapters,
    plan_cert_ownership,
    resolve_volume_scopes,
)
from services.generate.skills.outline_gen_skill import (
    OutlineGenSkill,
    _LOCKED_NON_NARRATIVE_TYPES,
    _VALID_CHAPTER_TYPES,
    _validate_outline,
)
from services.generate.skills.structure_template_skill import (
    StructureTemplateSkill,
)
from services.main import app
from services.models import Analysis, Chapter, CompanyAsset, CompanyProfile, KnowledgeBase, Outline, Project, User
from services.routers import auth as auth_router
from services.routers import knowledge as knowledge_router
from services.routers.rbac import seed_rbac_defaults
from sqlalchemy import select


def _make_png_bytes(width: int = 640, height: int = 420, color=(235, 244, 255)) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (width, height), color).save(buf, format="PNG")
    return buf.getvalue()


def _set_cell_shading(cell, fill_hex: str) -> None:
    tc_pr = cell._tc.get_or_add_tcPr()
    shd = OxmlElement("w:shd")
    shd.set(qn("w:val"), "clear")
    shd.set(qn("w:color"), "auto")
    shd.set(qn("w:fill"), fill_hex)
    tc_pr.append(shd)


def _get_cell_shading_fill(cell) -> str | None:
    tc_pr = cell._tc.find(qn("w:tcPr"))
    if tc_pr is None:
        return None
    shd = tc_pr.find(qn("w:shd"))
    return shd.get(qn("w:fill")) if shd is not None else None


def _get_cell_grid_span(cell) -> int:
    tc_pr = cell._tc.find(qn("w:tcPr"))
    if tc_pr is None:
        return 1
    gs = tc_pr.find(qn("w:gridSpan"))
    return int(gs.get(qn("w:val"), "1")) if gs is not None else 1


def _extract_all_docx_text(doc: DocxDocument) -> str:
    parts = [p.text for p in doc.paragraphs]
    for tbl in doc.tables:
        for row in tbl.rows:
            for cell in row.cells:
                parts.append(cell.text)
    return "\n".join(parts)


def _collect_bookmarks(doc: DocxDocument) -> set[str]:
    names: set[str] = set()
    for bm in doc.element.body.findall(".//" + qn("w:bookmarkStart")):
        nm = (bm.get(qn("w:name")) or "").strip()
        if nm:
            names.add(nm)
    return names


def _extract_cell_pageref_fields(cell) -> list[tuple[str, str]]:
    """提取单元格内所有原生 Word PAGEREF 域：(bookmark_name, cached_display_value)。"""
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


def _count_inline_images(doc: DocxDocument) -> int:
    """统计 Word 正文中实际嵌入的图片数量（w:drawing / a:blip）。"""
    return len(doc.element.body.findall(".//" + qn("w:drawing")))


def _build_military_three_volume_tender_text() -> str:
    """构造含三部分分册与 15 个标准附件（含原表格式）的部队采购招标文件。"""
    return "\n".join(
        [
            "第一章 招标公告",
            "项目名称：某部智能后勤保障平台建设项目（项目编号：2026-JQ09-F0088）",
            "采购预算：人民币 560 万元。响应文件必须按资格文件、商务技术文件、价格文件三部分独立成册。",
            "",
            "第五章 投标文件格式与组成",
            "说明：投标人必须严格按以下分册与全部 15 个标准附件名称及顺序编制，不得缺漏、改名或调序。",
            "",
            "第一部分 资格文件",
            "附件1 资格文件封面",
            "项目名称：________  项目编号：________",
            "附件2 资格审查索引表",
            "| 序号 | 资格审查项 | 招标要求 | 响应章节 | 页码 |",
            "| --- | --- | --- | --- | --- |",
            "| 1 | 营业执照副本 | 有效三证合一营业执照 | | |",
            "| 2 | 法定代表人身份证明 | 含身份证正反面 | | |",
            "| 3 | 保密承诺书 | 加盖公章原件 | | |",
            "附件3 营业执照等基本资格证明",
            "附件4 法定代表人身份证明",
            "附件5 法定代表人授权书",
            "附件6 保密承诺书",
            "附件7 廉洁承诺书",
            "",
            "第二部分 商务技术文件",
            "附件8 商务技术文件封面",
            "附件9 评标索引表",
            "| 序号 | 评分项 | 评分要求 | 响应章节 | 页码 |",
            "| --- | --- | --- | --- | --- |",
            "| 1 | 商务条款响应 | 交货期30天、质保3年 | | |",
            "| 2 | 总体技术与实施方案 | 架构先进性与实施里程碑 | | |",
            "附件10 商务条款响应偏离表",
            "| 条款号 | 招标商务要求 | 投标响应 | 偏离情况 | 说明 |",
            "| --- | --- | --- | --- | --- |",
            "| B-01 | 交货期30日历天 | 无偏离 | 无偏离 | |",
            "附件11 总体技术与实施方案",
            "",
            "第三部分 价格文件",
            "附件12 价格文件封面",
            "附件13 报价一览表",
            "| 序号 | 项目名称 | 含税总报价(元) | 交货期 | 质保期 | 备注 |",
            "| --- | --- | --- | --- | --- |",
            "| 1 | 智能后勤保障平台 | | 30日历天 | 3年 | |",
            "附件14 价格构成表（分项报价明细）",
            "| 序号 | 费用分项 | 规格型号 | 数量 | 含税单价(元) | 含税合价(元) |",
            "| --- | --- | --- | --- | --- | --- |",
            "| 1 | 核心应用软件 | BM-MIL-V2 | 1套 | | |",
            "附件15 其他与价格有关的文件",
            "",
            "第六章 合同条款",
            "一、合同价款与支付方式。",
        ]
    )


def _build_demand_template_docx() -> bytes:
    """构建含合并单元格底纹键值表 + 资质表（多表格）+ 段落占位的真实 .docx 需求书模板。"""
    doc = DocxDocument()
    doc.add_paragraph("部队采购需求书响应模板")
    doc.add_paragraph("投标人全称：________")

    # 表 1：含整行合并表头 + 横向合并底纹值格 + 敏感字段 + 知识库字段 + 未知字段
    doc.add_paragraph("表1 供应商及核心响应参数表")
    t1 = doc.add_table(rows=7, cols=4)
    t1.style = "Table Grid"
    hdr = t1.cell(0, 0).merge(t1.cell(0, 3))
    hdr.text = "供应商基本与响应信息"
    _set_cell_shading(hdr, "D9E2F3")

    t1.cell(1, 0).text = "供应商全称"
    v_name = t1.cell(1, 1).merge(t1.cell(1, 3))
    v_name.text = ""
    _set_cell_shading(v_name, "FFFDF0")

    t1.cell(2, 0).text = "统一社会信用代码"
    t1.cell(2, 1).text = ""
    t1.cell(2, 2).text = "法定代表人身份证号"
    t1.cell(2, 3).text = ""

    t1.cell(3, 0).text = "开户银行账号"
    t1.cell(3, 1).text = ""
    t1.cell(3, 2).text = "授权代表身份证号"  # 档案中留空，严禁发给 LLM
    t1.cell(3, 3).text = ""

    t1.cell(4, 0).text = "核心产品型号"  # 来自知识库
    t1.cell(4, 1).text = ""
    t1.cell(4, 2).text = "售后服务响应时限"  # 来自知识库
    t1.cell(4, 3).text = ""

    t1.cell(5, 0).text = "特殊涉密批复号"  # 档案与知识库均无，必须保持 unfilled
    v_unknown = t1.cell(5, 1).merge(t1.cell(5, 3))
    v_unknown.text = ""

    t1.cell(6, 0).text = "联系人电话"
    t1.cell(6, 1).text = ""
    t1.cell(6, 2).text = "注册地址"
    t1.cell(6, 3).text = ""

    # 表 2：资质证书明细表（验证多表格无 lxml 代理回收跳写问题）
    doc.add_paragraph("表2 企业资质证书清单")
    t2 = doc.add_table(rows=2, cols=4)
    t2.style = "Table Grid"
    for ci, col_title in enumerate(["序号", "证书名称", "证书编号", "有效期"]):
        t2.cell(0, ci).text = col_title
    t2.cell(1, 0).text = "1"

    buf = io.BytesIO()
    doc.save(buf)
    return buf.getvalue()


class _ScriptedLLM:
    """支持 collect_json / complete / chat 的全链路可控测试桩。"""

    def __init__(self, *, json_handler=None, text_handler=None, configured: bool = True):
        self._json_handler = json_handler
        self._text_handler = text_handler
        self.configured = configured
        self.json_calls: list[dict] = []
        self.text_calls: list[dict] = []

    def is_configured(self) -> bool:
        return self.configured

    def has_valid_credentials(self) -> bool:
        return self.configured

    async def collect_json(self, messages, **kwargs):
        self.json_calls.append({"messages": messages, "kwargs": kwargs})
        if self._json_handler is not None:
            return self._json_handler(messages, len(self.json_calls), kwargs)
        return {}

    async def complete(self, messages, **kwargs):
        self.text_calls.append({"messages": messages, "kwargs": kwargs})
        if self._text_handler is not None:
            return self._text_handler(messages, len(self.text_calls), kwargs)
        return ""

    async def chat(self, messages, **kwargs):
        return await self.complete(messages, **kwargs)


class EndToEndBidPipelineFixesTest(unittest.IsolatedAsyncioTestCase):
    """跨 5 模块全链路端到端闭环验证测试。"""

    async def asyncSetUp(self) -> None:
        self._orig_env = os.environ.copy()
        self._tmpdir = tempfile.TemporaryDirectory()
        root = Path(self._tmpdir.name)

        os.environ["BMP_DEBUG"] = "false"
        os.environ["BMP_DB_TYPE"] = "sqlite"
        os.environ["BMP_DATA_DIR"] = str(root)
        os.environ["BMP_SQLITE_PATH"] = str(root / "e2e_pipeline.db")
        os.environ["BMP_AUTH_ENABLED"] = "false"
        os.environ["BMP_DISABLE_NEWS_SCHEDULER"] = "1"

        await close_db()
        reset_settings()
        knowledge_router.reset_vector_store()
        auth_router.reset_login_rate_limits()
        await init_db()
        async with async_session()() as db:
            await seed_rbac_defaults(db)
            await db.commit()

        self.transport = httpx.ASGITransport(app=app)
        self.client = httpx.AsyncClient(transport=self.transport, base_url="http://testserver")

    async def asyncTearDown(self) -> None:
        await self.client.aclose()
        await close_db()
        knowledge_router.reset_vector_store()
        os.environ.clear()
        os.environ.update(self._orig_env)
        reset_settings()
        auth_router.reset_login_rate_limits()
        self._tmpdir.cleanup()

    async def test_cross_module_chapter_type_contract_alignment(self) -> None:
        """验证 outline_gen_skill、structure_template_skill 与 content_gen_skill 的 9 类骨架契约对齐。"""
        self.assertEqual(_VALID_CHAPTER_TYPES, frozenset(SECTION_SKELETONS.keys()))
        self.assertEqual(
            _VALID_CHAPTER_TYPES,
            frozenset({"cover", "index", "pricing", "business", "tech", "impl", "service", "deviation", "form"}),
        )
        self.assertEqual(_LOCKED_NON_NARRATIVE_TYPES, frozenset({"form", "pricing", "cover", "index"}))

        tpl_res = await StructureTemplateSkill().execute(
            SkillContext(project_id="e2e-check", db=None, llm=None, parameters={"structure_type": "部队采购标书"})
        )
        self.assertTrue(tpl_res.success, tpl_res.error)
        volumes = tpl_res.data["structures"]["military"]["chapters"]
        self.assertEqual([v["title"] for v in volumes], ["资格文件", "商务技术文件", "价格文件"])
        self.assertEqual([v["chapter_type"] for v in volumes], ["business", "tech", "pricing"])
        self.assertEqual(volumes[0]["children"][0]["chapter_type"], "cover")
        self.assertEqual(volumes[0]["children"][1]["chapter_type"], "index")
        self.assertEqual(volumes[1]["children"][0]["chapter_type"], "cover")
        self.assertEqual(volumes[1]["children"][1]["chapter_type"], "index")
        self.assertEqual(volumes[2]["children"][0]["chapter_type"], "cover")
        self.assertEqual(
            [c["chapter_type"] for c in volumes[2]["children"][1:]],
            ["pricing", "pricing", "pricing"],
        )

        # 验证 templates/部队采购标书.yaml 可被 DocxFormatSkill 直接加载
        yaml_cfg = DocxFormatSkill._load_template_config("部队采购标书")
        self.assertIsInstance(yaml_cfg, dict)
        self.assertTrue(yaml_cfg.get("force_a4"))

    async def test_full_e2e_military_three_volume_bid_and_template_filler_pipeline(self) -> None:
        """端到端串联：格式锁定大纲 -> 叶子逐节生成与去重 -> 三册独立导出与PAGEREF索引 -> 需求书模板无损填充。"""
        tender_text = _build_military_three_volume_tender_text()

        # =====================================================================
        # 阶段 1：招标文件三部分 + 15 个标准附件强约束大纲锁定 + 部队模板加载
        # =====================================================================
        step2_targets: list[str] = []

        def outline_llm_handler(messages, _call_no, _kwargs):
            sys_msg = messages[0]["content"]
            if "一级目录" in sys_msg:
                # 故意返回乱序、缺失第一部分、多编无关章节的违规结果
                return {
                    "chapters": [
                        {"title": "第三部分 价格文件", "chapter_type": "pricing"},
                        {"title": "无关企业宣传册", "chapter_type": "business"},
                        {"title": "第二部分 商务技术文件", "chapter_type": "tech"},
                    ]
                }
            step2_targets.append(messages[1]["content"])
            # Step2 为商务技术文件故意返回乱序、给封面塞虚构三级、遗漏评标索引表
            return {
                "children": [
                    {
                        "title": "附件11 总体技术与实施方案",
                        "children": [{"title": "总体架构设计"}, {"title": "实施进度计划"}],
                    },
                    {
                        "title": "附件8 商务技术文件封面",
                        "children": [{"title": "虚构封面子节"}],
                    },
                    {"title": "附件10 商务条款响应偏离表", "children": []},
                ]
            }

        outline_res = await OutlineGenSkill().execute(
            SkillContext(
                project_id="e2e-proj-1",
                db=None,
                llm=_ScriptedLLM(json_handler=outline_llm_handler),
                parameters={"mode": "aligned", "document_text": tender_text},
            )
        )
        self.assertTrue(outline_res.success, outline_res.error)
        outline = outline_res.data["outline"]
        self.assertIsNone(_validate_outline(outline))
        self.assertTrue(outline["has_strict_format"])
        self.assertTrue(outline["format_locked"])
        self.assertEqual(outline["coverage"]["format_missing"], [])

        volumes = outline["chapters"]
        self.assertEqual(
            [v["title"] for v in volumes],
            ["第一部分 资格文件", "第二部分 商务技术文件", "第三部分 价格文件"],
        )
        self.assertTrue(all(v.get("is_volume") and v.get("format_locked") for v in volumes))

        # 全部 15 个标准附件原名、原序 100% 锁定（7 + 4 + 4 = 15 >= 12）
        expected_v1 = [
            "附件1 资格文件封面",
            "附件2 资格审查索引表",
            "附件3 营业执照等基本资格证明",
            "附件4 法定代表人身份证明",
            "附件5 法定代表人授权书",
            "附件6 保密承诺书",
            "附件7 廉洁承诺书",
        ]
        expected_v2 = [
            "附件8 商务技术文件封面",
            "附件9 评标索引表",
            "附件10 商务条款响应偏离表",
            "附件11 总体技术与实施方案",
        ]
        expected_v3 = [
            "附件12 价格文件封面",
            "附件13 报价一览表",
            "附件14 价格构成表（分项报价明细）",
            "附件15 其他与价格有关的文件",
        ]
        self.assertEqual([c["title"] for c in volumes[0]["children"]], expected_v1)
        self.assertEqual([c["title"] for c in volumes[1]["children"]], expected_v2)
        self.assertEqual([c["title"] for c in volumes[2]["children"]], expected_v3)
        # 封面虚构子节已被清除，技术方案合理三级保留；Step2 仅对含叙事子节的第二部分触发
        self.assertEqual(volumes[1]["children"][0]["children"], [])
        self.assertEqual(
            [g["title"] for g in volumes[1]["children"][3]["children"]],
            ["总体架构设计", "实施进度计划"],
        )
        self.assertEqual(len(step2_targets), 1)
        self.assertIn("第二部分 商务技术文件", step2_targets[0])

        # =====================================================================
        # 阶段 2：逐叶子小节生成（含12+附件瞬态失败补齐、报价4子节零技术污染、证照跨章去重+分册隔离）
        # =====================================================================
        # 准备公司档案、营业执照高清图资产与项目数据库记录
        async with async_session()() as db:
            profile = CompanyProfile(
                name="星盾军工信息技术有限公司",
                short_name="星盾信息",
                credit_code="91110108MA01MIL888",
                legal_rep_name="赵铁军",
                legal_rep_title="董事长",
                legal_rep_id_no="110108197808089911",
                authorized_rep_name="孙浩然",
                authorized_rep_title="项目总监",
                authorized_rep_id_no="",  # 故意留空，验证阶段 4 也不外发 LLM
                bank_name="中国建设银行北京军工支行",
                bank_account="11001088990055667788",
                registered_address="北京市海淀区中关村南大街88号",
                phone="010-68889900",
                is_default=True,
            )
            db.add(profile)
            await db.flush()
            profile_id = str(profile.id)

            db.add(
                CompanyAsset(
                    profile_id=profile.id,
                    slot_key="iso_27001",
                    title="ISO27001信息安全管理体系认证",
                    cert_no="MIL-ISO27001-2026",
                    issued_by="赛西认证中心",
                    expires_at="2029-12-31",
                    is_sensitive=False,
                )
            )
            await db.commit()

        # 通过真实公司证照 API 上传高清营业执照 PNG 资产（供分册导出贴图与去重验证）
        upload_asset_resp = await self.client.post(
            f"/api/company/profiles/{profile_id}/assets",
            files={"file": ("business_license.png", _make_png_bytes(), "image/png")},
            data={
                "slot_key": "business_license",
                "title": "企业营业执照副本",
                "cert_no": "91110108MA01MIL888",
                "issued_by": "北京市海淀区市场监管局",
                "expires_at": "2035-12-31",
            },
        )
        self.assertEqual(upload_asset_resp.status_code, 200, upload_asset_resp.text)

        # 先构建一个 12 附件合章，验证单节瞬态失败后 Completeness Guard 100% 自动补齐
        twelve_att_node = {
            "id": "att_all",
            "title": "标准响应附件汇总",
            "chapter_type": "form",
            "format_locked": True,
            "children": [{"id": f"att_all.{i}", "title": f"附件{i} 标准响应表单第{i}项"} for i in range(1, 13)],
        }
        transient_fail_once = {"failed": False}

        def twelve_att_llm_handler(messages, _call_no, _kwargs):
            user_prompt = messages[-1]["content"]
            if "附件7 标准响应表单第7项" in user_prompt and not transient_fail_once["failed"]:
                transient_fail_once["failed"] = True
                raise RuntimeError("模拟第7个附件偶发网络抖动")
            m = re.search(r"附件(\d+)\s+标准响应表单第\1项", user_prompt)
            num = m.group(1) if m else "X"
            return {"content": f"本节按招标文件原格式填写附件{num}内容，投标人：{{{{company.name}}}}。"}

        twelve_res = await ContentGenSkill().execute(
            SkillContext(
                project_id="e2e-proj-1",
                db=None,
                llm=_ScriptedLLM(json_handler=twelve_att_llm_handler),
                parameters={
                    "chapter_title": twelve_att_node["title"],
                    "chapter_outline": twelve_att_node,
                    "tender_raw_text": tender_text,
                    "mode": "C",
                },
            )
        )
        self.assertTrue(twelve_res.success, twelve_res.error)
        self.assertTrue(transient_fail_once["failed"])
        for i in range(1, 13):
            self.assertIn(f"附件{i} 标准响应表单第{i}项", twelve_res.data["content"])

        # 再用 ContentGenSkill 逐分册、逐叶子小节生成 3 个完整分册正文
        pricing_prompts: list[str] = []

        def volume_content_handler(messages, _call_no, _kwargs):
            sys_msg = messages[0]["content"]
            user_msg = messages[-1]["content"]
            head = sys_msg.splitlines()[0] if sys_msg else ""

            if "第三部分 价格文件 -" in head:
                pricing_prompts.append(sys_msg + "\n" + user_msg)

            def _ok(txt: str) -> dict[str, str]:
                return {"content": txt}

            if "附件1 资格文件封面" in head:
                return _ok(
                    "项目名称：某部智能后勤保障平台建设项目\n"
                    "项目编号：2026-JQ09-F0088\n"
                    "分册名称：第一部分 资格文件\n"
                    "投标人名称（盖章）：{{company.name}}\n"
                    "日期：2026年05月18日"
                )
            if "附件2 资格审查索引表" in head:
                return _ok(
                    "| 序号 | 资格审查项 | 招标要求 | 响应章节 | 页码 |\n"
                    "| --- | --- | --- | --- | --- |\n"
                    "| 1 | 营业执照副本 | 有效三证合一营业执照 | | 【待补：页码】 |\n"
                    "| 2 | 法定代表人身份证明 | 含身份证正反面 | | 【待补：页码】 |\n"
                    "| 3 | 保密承诺书 | 加盖公章原件 | | 【待补：页码】 |"
                )
            if "附件3 营业执照等基本资格证明" in head:
                return _ok(
                    "投标人全称：{{company.name}}，统一社会信用代码：{{company.credit_code}}。\n"
                    "以下附企业营业执照原件扫描件：\n"
                    "[[证照:business_license]]"
                )
            if "附件4 法定代表人身份证明" in head:
                return _ok(
                    "法定代表人姓名：{{legal_rep.name}}，职务：{{legal_rep.title}}，"
                    "身份证号：{{legal_rep.id_no}}，兹证明其为本单位合法法定代表人。"
                )
            if "附件5 法定代表人授权书" in head:
                return _ok(
                    "兹授权 {{authorized_rep.name}}（{{authorized_rep.title}}）作为本单位合法委托代理人，"
                    "全权处理本项目（2026-JQ09-F0088）投标及合同签署相关事宜。"
                )
            if "附件6 保密承诺书" in head:
                # 故意在同册另一小节重复引用单实例证照，验证同册跨小节去重 + 非技术节插图剥离！
                return _ok(
                    "{{company.name}} 郑重承诺严格遵守国家及军队保密法规，严禁泄露任何涉密与敏感技术资料。\n"
                    "[[证照:business_license]]\n"
                    "[插图位置：涉密流程示意]"
                )
            if "附件7 廉洁承诺书" in head:
                return _ok(
                    "{{company.name}} 郑重承诺在参与本次军队采购活动期间严守廉洁纪律，反商业贿赂、不围标串标。"
                )

            if "附件8 商务技术文件封面" in head:
                return _ok(
                    "项目名称：某部智能后勤保障平台建设项目\n"
                    "项目编号：2026-JQ09-F0088\n"
                    "分册名称：第二部分 商务技术文件\n"
                    "投标人名称（盖章）：{{company.name}}"
                )
            if "附件9 评标索引表" in head:
                return _ok(
                    "| 序号 | 评分项 | 评分要求 | 响应章节 | 页码 |\n"
                    "| --- | --- | --- | --- | --- |\n"
                    "| 1 | 商务条款响应 | 交货期30天、质保3年 | | 【待补：页码】 |\n"
                    "| 2 | 总体技术与实施方案 | 架构先进性与实施里程碑 | | 【待补：页码】 |"
                )
            if "附件10 商务条款响应偏离表" in head:
                # 在独立第二分册中也附营业执照，验证三册间证照作用域独立不互删！
                return _ok(
                    "| 条款号 | 招标商务要求 | 投标响应 | 偏离情况 | 说明 |\n"
                    "| --- | --- | --- | --- | --- |\n"
                    "| B-01 | 交货期30日历天 | 承诺25日历天交付 | 正偏离 | 详见实施计划 |\n"
                    "商务资质佐证：\n"
                    "[[证照:business_license]]"
                )
            if "总体架构设计" in head:
                return _ok("采用国产化信创微服务架构与双活数据库集群，满足高并发低时延业务响应指标（<=150ms）。")
            if "实施进度计划" in head:
                return _ok("项目分需求确认、系统部署、联调测试与军检交付四阶段，总工期 25 日历天完成验收。")

            if "附件12 价格文件封面" in head:
                return _ok(
                    "项目名称：某部智能后勤保障平台建设项目\n"
                    "项目编号：2026-JQ09-F0088\n"
                    "分册名称：第三部分 价格文件\n"
                    "投标人名称（盖章）：{{company.name}}\n"
                    "[插图位置：错误价格插图]"  # 故意注入以验证剥离
                )
            if "附件13 报价一览表" in head:
                return _ok(
                    "| 序号 | 项目名称 | 含税总报价(元) | 交货期 | 质保期 | 备注 |\n"
                    "| --- | --- | --- | --- | --- | --- |\n"
                    "| 1 | 智能后勤保障平台 | 【待补：含税总报价】 | 30日历天 | 3年 | 含税包干 |"
                )
            if "附件14 价格构成表" in head:
                return _ok(
                    "| 序号 | 费用分项 | 规格型号 | 数量 | 含税单价(元) | 含税合价(元) |\n"
                    "| --- | --- | --- | --- | --- | --- |\n"
                    "| 1 | 核心应用软件 | BM-MIL-V2 | 1套 | 【待补：单价】 | 【待补：合价】 |"
                )
            if "附件15 其他与价格有关的文件" in head:
                return _ok("报价有效期为自开标之日起 90 日历天；易损件及备品备件按成本价优惠 15% 供应。")
            return _ok("标准响应内容详情说明，符合招标文件全部条款要求。")

        cert_plan = plan_cert_ownership(volumes)
        content_llm = _ScriptedLLM(json_handler=volume_content_handler)
        vol_contents: dict[str, str] = {}
        for vol_node in volumes:
            res = await ContentGenSkill().execute(
                SkillContext(
                    project_id="e2e-proj-1",
                    db=None,
                    llm=content_llm,
                    parameters={
                        "chapter_title": vol_node["title"],
                        "chapter_outline": vol_node,
                        "outline_tree": {"chapters": volumes},
                        "cert_plan": cert_plan,
                        "tender_raw_text": tender_text,
                        "mode": "C",
                        "is_dark_bid": False,
                    },
                )
            )
            self.assertTrue(res.success, f"{vol_node['title']} failed: {res.error}")
            vol_contents[vol_node["id"]] = res.data["content"]

        # 校验《价格文件》4 子目录严格边界、零技术套话污染、零插图占位符
        v3_text = vol_contents[volumes[2]["id"]]
        self.assertEqual(len(pricing_prompts), 4)
        for p in pricing_prompts:
            self.assertNotIn("【章节类型骨架：技术方案类】", p)
        for sub_title in expected_v3:
            self.assertIn(sub_title, v3_text)
        self.assertNotIn("[插图位置", v3_text)
        self.assertNotIn("核心技术参数响应表", v3_text)

        # 校验分册作用域证照去重：同册跨小节去重 + 跨独立分册保留 + 单册跨章去重
        is_multi, scope_map = resolve_volume_scopes(volumes)
        self.assertTrue(is_multi)
        self.assertEqual(len(set(scope_map.values())), 3)

        deduped_list = deduplicate_volume_chapters(
            [{"title": v["title"], "content": vol_contents[v["id"]]} for v in volumes],
            outline_tree={"chapters": volumes},
        )
        deduped_contents = {
            volumes[idx]["id"]: deduped_list[idx]["content"]
            for idx in range(len(volumes))
        }

        v1_text = deduped_contents[volumes[0]["id"]]
        v2_text = deduped_contents[volumes[1]["id"]]
        # 第一部分中 附件6 的重复证照已被替换为规范交叉引用，全册仅剩 1 处营业执照占位符且无插图占位
        self.assertEqual(v1_text.count("[[证照:business_license]]"), 1)
        self.assertIn("详见", v1_text)
        self.assertNotIn("[插图位置", v1_text)
        # 第二部分作为独立分册，其 [[证照:business_license]] 必须完整保留，不被第一部分误删！
        self.assertEqual(v2_text.count("[[证照:business_license]]"), 1)

        # 同册（单合并标书模式）跨两章重复引用单实例证照时，后一章必须确定性去重为交叉引用
        single_book_outline = [
            {"id": "1", "title": "营业执照及基本资格证明", "level": 1, "children": []},
            {"id": "2", "title": "保密与廉洁承诺函件", "level": 1, "children": []},
        ]
        single_deduped = deduplicate_volume_chapters(
            [
                {"title": "营业执照及基本资格证明", "content": "主体证明：\n[[证照:business_license]]"},
                {"title": "保密与廉洁承诺函件", "content": "承诺附照：\n[[证照:business_license]]"},
            ],
            outline_tree={"chapters": single_book_outline},
        )
        self.assertEqual(single_deduped[0]["content"].count("[[证照:business_license]]"), 1)
        self.assertEqual(single_deduped[1]["content"].count("[[证照:business_license]]"), 0)
        self.assertIn("详见", single_deduped[1]["content"])

        # =====================================================================
        # 阶段 3：分册独立导出（export_project_volumes + 部队采购标书 + PAGEREF 索引域）
        # =====================================================================
        async with async_session()() as db:
            owner = (await db.execute(select(User))).scalars().first()
            if owner is None:
                owner = User(email="e2e@bidmaster.test", name="E2E User", role="admin")
                db.add(owner)
                await db.flush()

            project = Project(
                user_id=owner.id,
                name="某部智能后勤保障平台建设项目",
                status="writing",
                config={
                    "export_template": "部队采购标书",
                    "company_profile_id": profile_id,
                    "cover": {
                        "project_name": "某部智能后勤保障平台建设项目",
                        "tender_no": "2026-JQ09-F0088",
                        "bidder_name": "星盾军工信息技术有限公司",
                    },
                },
            )
            db.add(project)
            await db.flush()
            project_id = str(project.id)

            outline_row = Outline(project_id=project.id, tree={"chapters": volumes}, mode="aligned")
            db.add(outline_row)
            await db.flush()
            for idx, vol_node in enumerate(volumes, start=1):
                body_text = deduped_contents[vol_node["id"]]
                db.add(
                    Chapter(
                        project_id=project.id,
                        outline_id=outline_row.id,
                        title=vol_node["title"],
                        sort_order=idx,
                        content=body_text,
                        word_count=len(body_text),
                        status="done",
                    )
                )
            await db.commit()

        exp_resp = await self.client.post(
            f"/api/format/export-volumes/{project_id}",
            json={"template": "部队采购标书", "include_pdf": False},
        )
        self.assertEqual(exp_resp.status_code, 200, exp_resp.text)
        exp_data = exp_resp.json()
        self.assertEqual(exp_data["template"], "部队采购标书")
        self.assertEqual(len(exp_data["volumes"]), 3)

        # 验证总包 .zip 存在且可鉴权下载，且包含 3 个独立 .docx
        zip_path = Path(exp_data["zip_path"])
        self.assertTrue(zip_path.is_file())
        dl_zip = await self.client.get("/api/format/download", params={"path": exp_data["zip_path"]})
        self.assertEqual(dl_zip.status_code, 200)
        with zipfile.ZipFile(io.BytesIO(dl_zip.content)) as zf:
            docx_entries = [n for n in zf.namelist() if n.endswith(".docx")]
            self.assertEqual(len(docx_entries), 3)

        # 逐册校验独立封面、独立 TOC、零跨册串文、PAGEREF 索引表与证照渲染隔离
        vol_docs: list[DocxDocument] = []
        for item in exp_data["volumes"]:
            dl_vol = await self.client.get("/api/format/download", params={"path": item["docx_path"]})
            self.assertEqual(dl_vol.status_code, 200)
            vdoc = DocxDocument(io.BytesIO(dl_vol.content))
            self.assertIsNotNone(find_toc_sdt_element(vdoc), f"{item['title']} 缺少独立 TOC")
            vol_docs.append(vdoc)

        v1_doc, v2_doc, v3_doc = vol_docs
        v1_full = _extract_all_docx_text(v1_doc)
        v2_full = _extract_all_docx_text(v2_doc)
        v3_full = _extract_all_docx_text(v3_doc)

        # 严格零跨册串文
        self.assertIn("资格审查索引表", v1_full)
        self.assertIn("星盾军工信息技术有限公司", v1_full)
        self.assertNotIn("价格构成表", v1_full)
        self.assertNotIn("信创微服务架构", v1_full)

        self.assertIn("评标索引表", v2_full)
        self.assertIn("信创微服务架构", v2_full)
        self.assertNotIn("廉洁承诺书", v2_full)
        self.assertNotIn("价格构成表", v2_full)

        self.assertIn("报价一览表", v3_full)
        self.assertIn("价格构成表", v3_full)
        self.assertNotIn("廉洁承诺书", v3_full)
        self.assertNotIn("信创微服务架构", v3_full)

        # 校验分册 1（资格审查索引表）与分册 2（评标索引表）均由 populate_docx_index_tables 写入真实章节号与原生 PAGEREF 书签域
        for label, vdoc in (("第一部分 资格文件", v1_doc), ("第二部分 商务技术文件", v2_doc)):
            bookmarks = _collect_bookmarks(vdoc)
            self.assertTrue(bookmarks, f"{label} 缺少书签")
            matched_pagerefs: list[tuple[str, str]] = []
            matched_section_cells: list[str] = []
            for tbl in vdoc.tables:
                hdr_txt = " ".join(c.text.strip() for c in tbl.rows[0].cells)
                if "响应章节" in hdr_txt and "页码" in hdr_txt:
                    for row in tbl.rows[1:]:
                        sec_txt = row.cells[3].text.strip()
                        if sec_txt:
                            matched_section_cells.append(sec_txt)
                        matched_pagerefs.extend(_extract_cell_pageref_fields(row.cells[4]))
            self.assertGreaterEqual(len(matched_section_cells), 2, f"{label} 索引表未自动填入响应章节号")
            self.assertGreaterEqual(len(matched_pagerefs), 2, f"{label} 索引表未插入原生 PAGEREF 域")
            for bm_name, cached_page in matched_pagerefs:
                self.assertIn(bm_name, bookmarks, f"{label} PAGEREF 指向的书签 {bm_name} 不存在")
                self.assertTrue(cached_page.isdigit(), f"{label} PAGEREF 缓存页码应为正整数，实际={cached_page!r}")

        # 证照高清原件在第一分册渲染 1 次、在第二分册独立渲染 1 次
        self.assertEqual(_count_inline_images(v1_doc), 1)
        self.assertEqual(_count_inline_images(v2_doc), 1)

        # =====================================================================
        # 阶段 4：需求书 Word 模板智能填充（企业档案 + 知识库 RAG + 隐私零外泄 + 无损回写）
        # =====================================================================
        async with async_session()() as db:
            db.add(
                KnowledgeBase(
                    name="产品与服务库",
                    doc_count=2,
                    embedding_model="fake-emb",
                    collection_name="kb_e2e_mil_prod",
                )
            )
            await db.commit()

        vs = VectorStore(persist_dir=str(get_settings().get_chroma_dir()))
        await vs.add_documents(
            collection_name="kb_e2e_mil_prod",
            ids=["e2e_kb_1", "e2e_kb_2"],
            texts=[
                "我公司自主研发的核心产品型号为 XD-MIL-9000 型智能后勤保障平台。",
                "本项目承诺提供 7x24 小时全天候技术支持，售后服务响应时限为 15 分钟内响应、2 小时内到场。",
            ],
            embeddings=[[1.0, 0.0, 0.0], [0.0, 1.0, 0.0]],
            metadatas=[
                {"source": "产品手册.docx", "kb_name": "产品与服务库"},
                {"source": "售后规范.docx", "kb_name": "产品与服务库"},
            ],
        )

        template_bytes = _build_demand_template_docx()
        filler_spy_messages: list = []

        def filler_llm_handler(messages, _call_no, _kwargs):
            filler_spy_messages.append(messages)
            user_text = messages[-1]["content"]
            results = []
            for m in re.finditer(r"\"field_id\"\s*:\s*\"([^\"]+)\"[^}]*\"label\"\s*:\s*\"([^\"]+)\"", user_text):
                fid, flabel = m.group(1), m.group(2)
                if "核心产品型号" in flabel:
                    results.append(
                        {
                            "field_id": fid,
                            "found": True,
                            "value": "XD-MIL-9000",
                            "source": "知识库",
                            "evidence": "产品手册.docx",
                        }
                    )
                elif "售后服务响应时限" in flabel:
                    results.append(
                        {
                            "field_id": fid,
                            "found": True,
                            "value": "15分钟内响应、2小时内到场",
                            "source": "知识库",
                            "evidence": "售后规范.docx",
                        }
                    )
            return {"results": results}

        filler_spy = _ScriptedLLM(json_handler=filler_llm_handler, configured=True)
        with patch("services.template_filler.matcher.get_llm_gateway", return_value=filler_spy):
            fill_resp = await self.client.post(
                "/api/template-filler/analyze-and-fill",
                files={"file": ("部队采购需求书模板.docx", template_bytes, "application/octet-stream")},
                data={"kb_names": json.dumps(["产品与服务库"], ensure_ascii=False)},
            )
        self.assertEqual(fill_resp.status_code, 200, fill_resp.text)
        fill_data = fill_resp.json()
        by_label = {f["label"]: f for f in fill_data["fields"]}

        # 验证本地企业档案直填（含敏感字段本地填、不含外发）+ 知识库补充 + 未知项留空
        self.assertEqual(by_label["供应商全称"]["filled_value"], "星盾军工信息技术有限公司")
        self.assertEqual(by_label["统一社会信用代码"]["filled_value"], "91110108MA01MIL888")
        self.assertEqual(by_label["法定代表人身份证号"]["filled_value"], "110108197808089911")
        self.assertEqual(by_label["开户银行账号"]["filled_value"], "11001088990055667788")
        self.assertEqual(by_label["授权代表身份证号"]["status"], "unfilled")
        self.assertEqual(by_label["核心产品型号"]["filled_value"], "XD-MIL-9000")
        self.assertEqual(by_label["售后服务响应时限"]["filled_value"], "15分钟内响应、2小时内到场")
        self.assertEqual(by_label["特殊涉密批复号"]["status"], "unfilled")
        self.assertEqual(by_label["表2 企业资质证书清单 第1行 · 证书编号"]["filled_value"], "MIL-ISO27001-2026")

        # 隐私红线断言：敏感值与缺失敏感字段标签绝不出现在发往 LLM 的任意消息中！
        self.assertTrue(filler_spy_messages)
        leaked_check = json.dumps(filler_spy_messages, ensure_ascii=False)
        self.assertNotIn("110108197808089911", leaked_check)
        self.assertNotIn("11001088990055667788", leaked_check)
        self.assertNotIn("授权代表身份证号", leaked_check)

        # 下载并验证原格式无损回写（合并单元格 gridSpan、底纹、多表格第二张表均精准无损）
        dl_fill = await self.client.get(
            "/api/template-filler/download",
            params={"session_id": fill_data["session_id"]},
        )
        self.assertEqual(dl_fill.status_code, 200)
        filled_doc = DocxDocument(io.BytesIO(dl_fill.content))
        self.assertEqual(filled_doc.paragraphs[1].text, "投标人全称：星盾军工信息技术有限公司")
        out_t1 = filled_doc.tables[0]
        self.assertEqual(out_t1.cell(0, 0).text.strip(), "供应商基本与响应信息")
        self.assertEqual(_get_cell_shading_fill(out_t1.cell(0, 0)), "D9E2F3")
        self.assertEqual(_get_cell_grid_span(out_t1.cell(1, 1)), 3)
        self.assertEqual(_get_cell_shading_fill(out_t1.cell(1, 1)), "FFFDF0")
        self.assertEqual(out_t1.cell(1, 1).text.strip(), "星盾军工信息技术有限公司")
        self.assertEqual(out_t1.cell(2, 3).text.strip(), "110108197808089911")
        self.assertEqual(out_t1.cell(4, 1).text.strip(), "XD-MIL-9000")
        self.assertEqual(out_t1.cell(5, 1).text.strip(), "")  # 未知项不编造
        # 表 2（多表格场景）精准写入
        out_t2 = filled_doc.tables[1]
        self.assertEqual(out_t2.cell(1, 1).text.strip(), "ISO27001信息安全管理体系认证")
        self.assertEqual(out_t2.cell(1, 2).text.strip(), "MIL-ISO27001-2026")

        # 人工补填未知字段后 apply-edits 无损重导出
        unknown_fid = by_label["特殊涉密批复号"]["field_id"]
        edit_resp = await self.client.post(
            "/api/template-filler/apply-edits",
            json={"session_id": fill_data["session_id"], "updates": {unknown_fid: "JQ-SEC-2026-009"}},
        )
        self.assertEqual(edit_resp.status_code, 200, edit_resp.text)
        edit_data = edit_resp.json()
        self.assertEqual(
            edit_data["summary"]["filled_count"],
            fill_data["summary"]["filled_count"] + 1,
        )
        dl_fill2 = await self.client.get(
            "/api/template-filler/download",
            params={"session_id": fill_data["session_id"]},
        )
        self.assertEqual(dl_fill2.status_code, 200)
        filled_doc2 = DocxDocument(io.BytesIO(dl_fill2.content))
        self.assertEqual(filled_doc2.tables[0].cell(5, 1).text.strip(), "JQ-SEC-2026-009")
        self.assertEqual(_get_cell_grid_span(filled_doc2.tables[0].cell(5, 1)), 3)

    async def test_cross_module_autofill_missing_tracker_and_export_consistency(self) -> None:
        """跨模块一致性联调：missing-tracker 智能去噪精准定位 <-> export-autofill 导出全自动回填与反幻觉闭环。"""
        # 1. 创建企业档案 + ISO9001 证照（带真实编号/发证机构/有效期）
        r_prof = await self.client.post(
            "/api/company/profiles",
            json={
                "name": "星盾智联科技有限公司",
                "credit_code": "91110108MA01QA9999",
                "legal_rep_name": "赵志强",
                "bank_name": "中国工商银行北京海淀支行",
                "bank_account": "0200004509001234567",
            },
        )
        self.assertEqual(r_prof.status_code, 200, r_prof.text)
        profile_id = r_prof.json()["profile"]["id"]

        r_iso = await self.client.post(
            f"/api/company/profiles/{profile_id}/assets",
            files={"file": ("iso9001.png", _make_png_bytes(), "image/png")},
            data={
                "slot_key": "iso_9001",
                "title": "ISO9001质量管理体系认证",
                "cert_no": "CQC-9001-2026-888",
                "issued_by": "中国质量认证中心",
                "expires_at": "2030-12-31",
            },
        )
        self.assertEqual(r_iso.status_code, 200, r_iso.text)

        # 2. 构造项目 + Analysis（含项目编号、投标有效期、预算限价）+ 混合三类占位的章节正文
        biz_content = "\n".join(
            [
                "一、评标索引表",
                "| 序号 | 评审条款 | 所在章节 | 页码 | 佐证材料 |",
                "| --- | --- | --- | --- | --- |",
                "| 1 | 投标函及响应承诺 | 【待补：所在章节】 | 【待补：页码】 | 投标函原件详见第【待补】页 |",
                "| 2 | ISO9001质量管理体系认证 | 【待补：所在章节】 | 【待补：页码】 | 认证清单详见第【待补】页 |",
                "| 3 | 近三年同类项目业绩及证明 | 【待补：所在章节】 | 【待补：页码】 | 业绩表详见第【待补】页 |",
                "",
                "附件1：投标函",
                "项目编号：【待填写】，投标有效期：【待填写】，统一社会信用代码：【待填写】，ISO9001质量管理体系认证编号：【待填写】。",
                "致某部信息化保障中心：我方完全响应招标文件全部要求，按期交付并接受监督。",
                "",
                "附件2：ISO9001质量管理体系认证及企业资质清单",
                "表2-1 企业资质清单表",
                "| 序号 | 证书名称 | 证书编号 | 发证机构 | 有效期 |",
                "| --- | --- | --- | --- | --- |",
                "| 1 | ISO9001质量管理体系认证 | 【待填写】 | 【待填写】 | 【待填写】 |",
                "",
                "附件3：近三年同类项目业绩及证明",
                "表3-1 近三年同类项目业绩一览表",
                "| 序号 | 项目名称 | 甲方名称 | 合同金额 |",
                "| --- | --- | --- | --- |",
                "| 1 | 某市智慧应急指挥平台一期 | 某市应急管理局 | 【待补：近三年同类项目业绩1-合同金额】 |",
            ]
        )
        price_content = "\n".join(
            [
                "一、开标一览表",
                "项目编号：【待填写：项目编号】，投标总报价（小写）：【待补：投标总报价】元。",
            ]
        )

        async with async_session()() as db:
            owner = (await db.execute(select(User).limit(1))).scalars().first()
            if owner is None:
                owner = User(email="qa-e2e@bidmaster.test", name="QA User", role="admin")
                db.add(owner)
                await db.flush()

            project = Project(
                user_id=owner.id,
                name="某部智慧保障平台采购项目",
                status="writing",
                config={
                    "export_template": "通用标准标书",
                    "company_profile_id": profile_id,
                    "bid_cover": {
                        "bidder_name": "星盾智联科技有限公司",
                        "legal_rep": "赵志强",
                        "project_code": "ZB-2026-QA-001",
                    },
                },
            )
            db.add(project)
            await db.flush()
            project_id = str(project.id)

            analysis = Analysis(
                project_id=project.id,
                dimensions={
                    "project_info": {
                        "project_name": "某部智慧保障平台采购项目",
                        "project_code": "ZB-2026-QA-001",
                        "procurement_unit": "某部信息化保障中心",
                        "budget_amount": "560万元",
                    },
                    "opening": {
                        "bid_validity": "90日历天",
                    },
                },
            )
            db.add(analysis)

            outline_tree = {
                "chapters": [
                    {
                        "id": "v_biz",
                        "title": "商务技术文件",
                        "level": 1,
                        "is_volume": True,
                        "chapter_type": "tech",
                        "children": [
                            {"id": "v_biz_1", "title": "一、评标索引表", "level": 2, "chapter_type": "index", "children": []},
                            {"id": "v_biz_2", "title": "附件1：投标函", "level": 2, "chapter_type": "form", "children": []},
                            {"id": "v_biz_3", "title": "附件2：ISO9001质量管理体系认证及企业资质清单", "level": 2, "chapter_type": "business", "children": []},
                            {"id": "v_biz_4", "title": "附件3：近三年同类项目业绩及证明", "level": 2, "chapter_type": "business", "children": []},
                        ],
                    },
                    {
                        "id": "v_price",
                        "title": "价格文件",
                        "level": 1,
                        "is_volume": True,
                        "chapter_type": "pricing",
                        "children": [
                            {"id": "v_price_1", "title": "一、开标一览表", "level": 2, "chapter_type": "pricing", "children": []},
                        ],
                    },
                ]
            }
            outline_row = Outline(project_id=project.id, tree=outline_tree, mode="aligned")
            db.add(outline_row)
            await db.flush()

            ch_biz = Chapter(
                project_id=project.id,
                outline_id=outline_row.id,
                title="商务技术文件",
                sort_order=1,
                content=biz_content,
                word_count=len(biz_content),
                status="done",
            )
            ch_price = Chapter(
                project_id=project.id,
                outline_id=outline_row.id,
                title="价格文件",
                sort_order=2,
                content=price_content,
                word_count=len(price_content),
                status="done",
            )
            db.add_all([ch_biz, ch_price])
            await db.commit()
            ch_biz_id = str(ch_biz.id)
            ch_price_id = str(ch_price.id)

            # 直接调用 build_export_readiness_report（纯函数层）验证与 HTTP 接口 100% 一致
            prof_obj = (
                await db.execute(select(CompanyProfile).where(CompanyProfile.id == profile_id))
            ).scalar_one()
            asset_objs = list(
                (await db.execute(select(CompanyAsset).where(CompanyAsset.profile_id == profile_id))).scalars().all()
            )
            known_meta = extract_project_known_meta(project, analysis)
            direct_report = build_export_readiness_report(
                project_id=project_id,
                template="通用标准标书",
                is_dark_bid=False,
                chapters=[
                    (ch_biz_id, "商务技术文件", biz_content),
                    (ch_price_id, "价格文件", price_content),
                ],
                profile=prof_obj,
                assets=asset_objs,
                project_meta=known_meta,
            )

        # 3. 校验 missing-tracker（直调 build_export_readiness_report + API /export-check）
        #    精准只报出 ③ 的 2 项需人工补充项，完全过滤掉 ①（索引页码/佐证行内）与 ②（已知项目/企业/ISO元数据）
        api_check = await self.client.post(f"/api/company/projects/{project_id}/export-check", json={})
        self.assertEqual(api_check.status_code, 200, api_check.text)
        api_report = api_check.json()

        for report_src, report in (("direct", direct_report), ("api", api_report)):
            self.assertEqual(
                report["pending_manual_count"],
                2,
                f"{report_src} 应精准报出 2 项需人工补充项，实际={report['pending_manual_items']}",
            )
            items = report["pending_manual_items"]
            self.assertEqual(len(items), 2)

            self.assertEqual(items[0]["chapter_id"], ch_biz_id)
            self.assertEqual(items[0]["chapter_title"], "商务技术文件")
            self.assertEqual(items[0]["sub_section"], "附件3：近三年同类项目业绩及证明")
            self.assertEqual(items[0]["location"], "表格「表3-1 近三年同类项目业绩一览表」第1行 · 合同金额")
            self.assertEqual(items[0]["label"], "近三年同类项目业绩1-合同金额")
            self.assertEqual(items[0]["raw_marker"], "【待补：近三年同类项目业绩1-合同金额】")

            self.assertEqual(items[1]["chapter_id"], ch_price_id)
            self.assertEqual(items[1]["chapter_title"], "价格文件")
            self.assertEqual(items[1]["sub_section"], "一、开标一览表")
            self.assertEqual(items[1]["label"], "投标总报价")
            self.assertEqual(items[1]["raw_marker"], "【待补：投标总报价】")
            self.assertIn("正文第1段", items[1]["location"])

        # 4. 执行 BidDocxExportSkill 单本导出，验证 ① ② 100% 自动回填且 ③ 绝不胡编
        async with async_session()() as db:
            skill_res = await BidDocxExportSkill().execute(
                SkillContext(
                    project_id=project_id,
                    db=db,
                    llm=None,
                    parameters={"template": "通用标准标书"},
                )
            )
        self.assertTrue(skill_res.success, skill_res.error)
        single_doc = DocxDocument(skill_res.data["output_path"])
        single_full_text = _extract_all_docx_text(single_doc)
        single_bookmarks = _collect_bookmarks(single_doc)

        # 4a) 校验 ①：评标索引表已 100% 填入真实附件标题 + 原生 PAGEREF 域，且「佐证材料」列行内「详见第【待补】页」已转为原生 PAGEREF 域
        idx_table = next(
            (t for t in single_doc.tables if "评审条款" in " ".join(c.text for c in t.rows[0].cells)),
            None,
        )
        self.assertIsNotNone(idx_table, "导出文档中未找到评标索引表")
        expected_targets = [
            "附件1：投标函",
            "附件2：ISO9001质量管理体系认证及企业资质清单",
            "附件3：近三年同类项目业绩及证明",
        ]
        for row_idx, expected_att in enumerate(expected_targets, start=1):
            ch_cell_txt = idx_table.rows[row_idx].cells[2].text.strip()
            pg_cell = idx_table.rows[row_idx].cells[3]
            ev_cell = idx_table.rows[row_idx].cells[4]

            self.assertEqual(ch_cell_txt, expected_att)
            self.assertRegex(pg_cell.text.strip(), r"^第\s*\d+\s*页$")
            pg_refs = _extract_cell_pageref_fields(pg_cell)
            self.assertEqual(len(pg_refs), 1, f"第{row_idx}行页码列缺少原生 PAGEREF 域")
            self.assertIn(pg_refs[0][0], single_bookmarks)
            self.assertTrue(pg_refs[0][1].isdigit())

            ev_txt = ev_cell.text.strip()
            self.assertNotIn("待补", ev_txt)
            self.assertNotIn("待填", ev_txt)
            ev_refs = _extract_cell_pageref_fields(ev_cell)
            self.assertGreaterEqual(len(ev_refs), 1, f"第{row_idx}行佐证材料列行内引用未转为原生 PAGEREF 域: {ev_txt!r}")
            self.assertIn(ev_refs[0][0], single_bookmarks)

        # 4b) 校验 ②：已知项目编号/投标有效期/统一社会信用代码/ISO证书编号已 100% 自动消解
        self.assertIn("项目编号：ZB-2026-QA-001", single_full_text)
        self.assertIn("投标有效期：90日历天", single_full_text)
        self.assertIn("统一社会信用代码：91110108MA01QA9999", single_full_text)
        self.assertIn("CQC-9001-2026-888", single_full_text)
        self.assertIn("中国质量认证中心", single_full_text)
        self.assertIn("2030-12-31", single_full_text)
        self.assertNotIn("【待填写】", single_full_text)
        self.assertNotIn("【待填写：项目编号】", single_full_text)
        self.assertNotIn("【待补：页码】", single_full_text)
        self.assertNotIn("【待补：所在章节】", single_full_text)

        # 4c) 校验 ③：知识库确实缺失的两项金额保持真实待补占位，绝不以采购预算 560 万元胡编
        self.assertIn("【待补：近三年同类项目业绩1-合同金额】", single_full_text)
        self.assertIn("【待补：投标总报价】", single_full_text)
        self.assertNotIn("投标总报价（小写）：560", single_full_text)

        # 5. 同步验证 export_project_volumes 分册导出保持完全一致的消解与反幻觉行为
        vol_resp = await self.client.post(
            f"/api/format/export-volumes/{project_id}",
            json={"template": "通用标准标书", "include_pdf": False},
        )
        self.assertEqual(vol_resp.status_code, 200, vol_resp.text)
        vol_data = vol_resp.json()
        self.assertEqual(len(vol_data["volumes"]), 2)

        vol_biz_dl = await self.client.get("/api/format/download", params={"path": vol_data["volumes"][0]["docx_path"]})
        vol_price_dl = await self.client.get("/api/format/download", params={"path": vol_data["volumes"][1]["docx_path"]})
        self.assertEqual(vol_biz_dl.status_code, 200)
        self.assertEqual(vol_price_dl.status_code, 200)

        vol_biz_doc = DocxDocument(io.BytesIO(vol_biz_dl.content))
        vol_price_doc = DocxDocument(io.BytesIO(vol_price_dl.content))
        vol_biz_text = _extract_all_docx_text(vol_biz_doc)
        vol_price_text = _extract_all_docx_text(vol_price_doc)
        vol_biz_bms = _collect_bookmarks(vol_biz_doc)

        # 分册 1（商务技术文件）：附件索引 + 行内 PAGEREF + 已知企业/ISO信息全部填好，缺失业绩金额未胡编
        vol_idx_tbl = next(
            (t for t in vol_biz_doc.tables if "评审条款" in " ".join(c.text for c in t.rows[0].cells)),
            None,
        )
        self.assertIsNotNone(vol_idx_tbl)
        for row_idx, expected_att in enumerate(expected_targets, start=1):
            self.assertEqual(vol_idx_tbl.rows[row_idx].cells[2].text.strip(), expected_att)
            pg_refs = _extract_cell_pageref_fields(vol_idx_tbl.rows[row_idx].cells[3])
            ev_refs = _extract_cell_pageref_fields(vol_idx_tbl.rows[row_idx].cells[4])
            self.assertEqual(len(pg_refs), 1)
            self.assertIn(pg_refs[0][0], vol_biz_bms)
            self.assertGreaterEqual(len(ev_refs), 1)
            self.assertIn(ev_refs[0][0], vol_biz_bms)

        self.assertIn("ZB-2026-QA-001", vol_biz_text)
        self.assertIn("90日历天", vol_biz_text)
        self.assertIn("91110108MA01QA9999", vol_biz_text)
        self.assertIn("CQC-9001-2026-888", vol_biz_text)
        self.assertNotIn("【待填写】", vol_biz_text)
        self.assertIn("【待补：近三年同类项目业绩1-合同金额】", vol_biz_text)

        # 分册 2（价格文件）：项目编号已自动填入，未知投标总报价未胡编
        self.assertIn("项目编号：ZB-2026-QA-001", vol_price_text)
        self.assertIn("【待补：投标总报价】", vol_price_text)
        self.assertNotIn("【待填写：项目编号】", vol_price_text)
        self.assertNotIn("投标总报价（小写）：560", vol_price_text)


if __name__ == "__main__":
    unittest.main()
