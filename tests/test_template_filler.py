"""需求书 / 标准 Word 模板智能填充模块完整测试（兼容 unittest 与 pytest）。

覆盖：
1. 真实 .docx 解析与无损回写（合并单元格键值表、纵向分组列、多行参数响应表、段落横线/占位符）
2. 本地企业档案 + 证照直填与敏感字段（身份证号/银行账号/股东）严禁外发 LLM 隐私红线验证
3. 知识库（RAG）片段补充、kb_names 过滤、LLM 未配置时优雅回退与反幻觉留空验证
4. apply-edits 人工补填/修改/清空还原重导出及 summary 重新统计
5. 跨用户会话隔离鉴权、非法 session_id 路径穿越拦截、非 .docx / 假 ZIP 魔数校验
"""
from __future__ import annotations

import io
import json
import os
import tempfile
import unittest
import zipfile
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import patch

import httpx
from docx import Document
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Pt, RGBColor

from core.rag_engine.vector_store import VectorStore
from core.settings import get_settings, reset_settings
from services.database import async_session, close_db, init_db
from services.main import app
from services.models import CompanyAsset, CompanyProfile, KnowledgeBase, User, UserSession
from services.routers import auth as auth_router
from services.routers import knowledge as knowledge_router
from services.routers.rbac import seed_rbac_defaults
from services.template_filler.parser import parse_docx_template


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
    if shd is None:
        return None
    return shd.get(qn("w:fill"))


def _get_cell_grid_span(cell) -> int:
    tc_pr = cell._tc.find(qn("w:tcPr"))
    if tc_pr is None:
        return 1
    gs = tc_pr.find(qn("w:gridSpan"))
    if gs is None:
        return 1
    return int(gs.get(qn("w:val"), "1"))


def _build_realistic_template_docx() -> bytes:
    """构建包含合并单元格键值表、多行参数响应表、同类业绩表和段落横线占位的真实 .docx 模板。"""
    doc = Document()

    title_p = doc.add_paragraph()
    title_run = title_p.add_run("附件1：供应商需求响应与资格信息表")
    title_run.bold = True
    title_run.font.size = Pt(14)

    # 段落 1：末尾冒号留空
    p_proj = doc.add_paragraph("项目名称：   ")
    p_proj.runs[0].font.size = Pt(11)

    # 段落 2：前缀加粗标签 + 下划线填空（多 run，验证样式无损）
    p_bidder = doc.add_paragraph()
    r_prefix = p_bidder.add_run("投标人（盖章）：")
    r_prefix.bold = True
    r_prefix.font.name = "黑体"
    r_prefix.font.size = Pt(11)
    r_blank = p_bidder.add_run("________")
    r_blank.font.size = Pt(11)

    # 段落 3：同一段落多个内联占位符（Mustache + 方括号）
    doc.add_paragraph("统一社会信用代码：{{company.credit_code}}，注册地址：【请填写注册地址】")

    # 段落 4：无资料支撑的未知金额字段（必须保持 unfilled 且原下划线不被破坏）
    doc.add_paragraph("投标报价总金额：________元")

    # ── 表格 1：含整行合并表头、横向合并值格、一行多组键值、纵向合并分组列的企业基本情况表 ──
    doc.add_paragraph("表1 供应商基本情况表")
    t1 = doc.add_table(rows=8, cols=4)
    t1.style = "Table Grid"

    # Row 0：整行合并 4 列标题（加底纹），绝不能被误识别为键值格覆盖
    hdr_cell = t1.cell(0, 0).merge(t1.cell(0, 3))
    hdr_cell.text = "供应商基本情况表"
    _set_cell_shading(hdr_cell, "D9E2F3")

    # Row 1：左侧标签，右侧横向合并 3 列空白值格（加底纹）
    t1.cell(1, 0).text = "供应商全称"
    _set_cell_shading(t1.cell(1, 0), "F2F2F2")
    merged_val = t1.cell(1, 1).merge(t1.cell(1, 3))
    merged_val.text = ""
    _set_cell_shading(merged_val, "FFFDF0")

    # Row 2：一行 2 组键值（4 列）
    t1.cell(2, 0).text = "统一社会信用代码"
    t1.cell(2, 1).text = ""
    t1.cell(2, 2).text = "注册资本"
    t1.cell(2, 3).text = ""

    # Row 3：含敏感字段（法定代表人身份证号）
    t1.cell(3, 0).text = "法定代表人姓名"
    t1.cell(3, 1).text = ""
    t1.cell(3, 2).text = "法定代表人身份证号"
    t1.cell(3, 3).text = ""

    # Row 4：含敏感字段（银行账号）
    t1.cell(4, 0).text = "开户银行"
    t1.cell(4, 1).text = ""
    t1.cell(4, 2).text = "银行账号"
    t1.cell(4, 3).text = ""

    # Row 5~6：第 0 列纵向合并分组标签 "授权代表"，右侧横向合并值格
    auth_grp = t1.cell(5, 0).merge(t1.cell(6, 0))
    auth_grp.text = "授权代表"
    t1.cell(5, 1).text = "姓名"
    t1.cell(5, 2).merge(t1.cell(5, 3)).text = ""
    t1.cell(6, 1).text = "身份证号"
    t1.cell(6, 2).merge(t1.cell(6, 3)).text = ""

    # Row 7：资质证书编号 + 邮箱
    t1.cell(7, 0).text = "ISO9001证书编号"
    t1.cell(7, 1).text = ""
    t1.cell(7, 2).text = "电子邮箱"
    t1.cell(7, 3).text = ""

    # ── 表格 2：技术参数响应表（table_row） ──
    doc.add_paragraph("表2 核心技术参数响应表")
    t2 = doc.add_table(rows=4, cols=5)
    t2.style = "Table Grid"
    headers_t2 = ["序号", "指标名称", "招标参数要求", "我方响应", "偏离情况"]
    for ci, h in enumerate(headers_t2):
        t2.cell(0, ci).text = h
    rows_t2 = [
        ["1", "并发处理能力", "支持不少于10000并发连接", "", ""],
        ["2", "售后服务响应时间", "7×24小时，2小时内响应", "", ""],
        ["3", "抗量子加密芯片主频", "不低于5GHz", "", ""],
    ]
    for ri, row_vals in enumerate(rows_t2, start=1):
        for ci, val in enumerate(row_vals):
            t2.cell(ri, ci).text = val

    # ── 表格 3：空白同类项目业绩表（table_row） ──
    doc.add_paragraph("表3 同类项目业绩表")
    t3 = doc.add_table(rows=3, cols=4)
    t3.style = "Table Grid"
    for ci, h in enumerate(["序号", "项目名称", "客户名称", "合同金额"]):
        t3.cell(0, ci).text = h
    t3.cell(1, 0).text = "1"
    t3.cell(2, 0).text = "2"

    buf = io.BytesIO()
    doc.save(buf)
    return buf.getvalue()


class _SpyLLMGateway:
    """记录所有发往 LLM 的 messages，用于严格校验隐私红线与零幻觉过滤。"""

    def __init__(self, responses: list[dict] | None = None, configured: bool = True):
        self.configured = configured
        self.responses = list(responses or [])
        self.captured_messages: list[list[dict]] = []

    def has_valid_credentials(self) -> bool:
        return self.configured

    async def collect_json(self, messages: list[dict], **kwargs) -> dict:
        self.captured_messages.append(messages)
        if not self.configured:
            raise RuntimeError("LLM 未配置")
        if self.responses:
            return self.responses.pop(0)
        return {"results": []}


class TemplateFillerTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self._orig_env = os.environ.copy()
        self._tmp_dir = tempfile.TemporaryDirectory()
        root = Path(self._tmp_dir.name)

        os.environ["BMP_DEBUG"] = "false"
        os.environ["BMP_DB_TYPE"] = "sqlite"
        os.environ["BMP_DATA_DIR"] = str(root)
        os.environ["BMP_SQLITE_PATH"] = str(root / "test_template_filler.db")
        os.environ["BMP_AUTH_ENABLED"] = "false"
        os.environ["BMP_DISABLE_NEWS_SCHEDULER"] = "1"

        await close_db()
        reset_settings()
        knowledge_router.reset_vector_store()
        auth_router.reset_login_rate_limits()
        await init_db()
        async with async_session()() as db:
            await seed_rbac_defaults(db)

        self.client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://testserver",
        )

    async def asyncTearDown(self) -> None:
        await self.client.aclose()
        await close_db()
        knowledge_router.reset_vector_store()
        os.environ.clear()
        os.environ.update(self._orig_env)
        reset_settings()
        auth_router.reset_login_rate_limits()
        self._tmp_dir.cleanup()

    async def _seed_company_vault(self) -> CompanyProfile:
        async with async_session()() as db:
            profile = CompanyProfile(
                name="星辰智联科技有限公司",
                short_name="星辰智联",
                credit_code="91110108MA01ABCD99",
                registered_capital="5000万元人民币",
                established_date="2018-06-15",
                company_type="有限责任公司",
                registered_address="北京市海淀区中关村软件园二期18号楼",
                phone="010-88886666",
                email="bid@starlink-tech.cn",
                bank_name="中国工商银行北京海淀支行",
                bank_account="6222020200012345678",
                legal_rep_name="张明远",
                legal_rep_title="董事长兼总经理",
                legal_rep_phone="13800001111",
                legal_rep_id_no="110101198001011234",
                authorized_rep_name="李思涵",
                authorized_rep_title="政企事业部总监",
                authorized_rep_phone="13900002222",
                authorized_rep_id_no="310101199002025678",
                shareholders=[
                    {
                        "name": "张明远",
                        "shareholder_type": "自然人",
                        "id_no": "110101198001011234",
                        "ratio": "70%",
                        "capital": "3500万元",
                    }
                ],
                is_default=True,
            )
            db.add(profile)
            await db.flush()

            asset_iso = CompanyAsset(
                profile_id=profile.id,
                slot_key="iso_9001",
                title="ISO9001质量管理体系认证证书",
                cert_no="ISO9001-2025-CN8899",
                issued_by="中国质量认证中心",
                issue_date="2024-01-10",
                expires_at="2027-01-09",
                is_sensitive=False,
            )
            db.add(asset_iso)
            await db.commit()
            await db.refresh(profile)
            return profile

    async def _seed_knowledge_bases(self) -> None:
        vs = VectorStore(persist_dir=str(get_settings().get_chroma_dir()))
        async with async_session()() as db:
            kb_prod = KnowledgeBase(
                name="产品库",
                doc_count=2,
                embedding_model="fake-emb",
                collection_name="kb_test_prod",
            )
            kb_case = KnowledgeBase(
                name="业绩库",
                doc_count=1,
                embedding_model="fake-emb",
                collection_name="kb_test_case",
            )
            db.add_all([kb_prod, kb_case])
            await db.commit()

        await vs.add_documents(
            collection_name="kb_test_prod",
            ids=["p1", "p2"],
            texts=[
                (
                    "星辰数据中台 V5.0 核心技术参数白皮书：\n"
                    "- 并发处理能力：支持50000并发连接，平均响应延迟小于15ms。\n"
                    "- 售后服务响应时间：提供7×24小时技术支持，30分钟内远程响应，4小时内到达现场。"
                ),
                "质保与交付说明：质保期为3年免费原厂质保。",
            ],
            embeddings=[[1.0, 0.0, 0.0], [0.0, 1.0, 0.0]],
            metadatas=[
                {"source": "产品白皮书.docx", "kb_id": "prod"},
                {"source": "售后服务承诺.docx", "kb_id": "prod"},
            ],
        )
        await vs.add_documents(
            collection_name="kb_test_case",
            ids=["c1"],
            texts=[
                (
                    "近年同类项目业绩汇总：\n"
                    "| 序号 | 项目名称 | 客户名称 | 合同金额 |\n"
                    "| --- | --- | --- | --- |\n"
                    "| 1 | 某市智慧政务数据中台项目 | 某市政务服务管理局 | 680万元 |\n"
                    "| 2 | 省交通大脑云平台建设项目 | 某省交通运输厅 | 920万元 |"
                )
            ],
            embeddings=[[0.0, 0.0, 1.0]],
            metadatas=[{"source": "公司业绩汇总.md", "kb_id": "case"}],
        )

    def test_parser_handles_merged_cells_tables_and_inline_blanks(self) -> None:
        docx_bytes = _build_realistic_template_docx()
        with tempfile.NamedTemporaryFile(suffix=".docx", delete=False) as tf:
            tf.write(docx_bytes)
            tmp_path = Path(tf.name)
        try:
            slots = parse_docx_template(tmp_path)
        finally:
            tmp_path.unlink(missing_ok=True)

        # 验证整行合并的表头 "供应商基本情况表" 绝未被识别为待填槽位
        self.assertFalse(any("供应商基本情况表" == s.label for s in slots))
        self.assertFalse(
            any(
                s.anchor.get("kind") == "table_cell"
                and s.anchor.get("table_index") == 0
                and s.anchor.get("row_index") == 0
                for s in slots
            ),
            "合并标题行绝对不能被识别成待填单元格",
        )

        # 验证横向合并值格（表1第2行第2~4列）只生成 1 个槽位
        row1_slots = [
            s
            for s in slots
            if s.anchor.get("table_index") == 0 and s.anchor.get("row_index") == 1
        ]
        self.assertEqual(len(row1_slots), 1)
        self.assertEqual(row1_slots[0].label, "供应商全称")
        self.assertEqual(row1_slots[0].section_type, "table_kv")

        # 验证一行 2 组键值（4列）均被识别
        row2_labels = [
            s.label
            for s in slots
            if s.anchor.get("table_index") == 0 and s.anchor.get("row_index") == 2
        ]
        self.assertEqual(row2_labels, ["统一社会信用代码", "注册资本"])

        # 验证纵向合并分组列（授权代表 -> 姓名 / 身份证号）
        auth_labels = [
            s.label
            for s in slots
            if s.anchor.get("table_index") == 0 and s.anchor.get("row_index") in (5, 6)
        ]
        self.assertEqual(auth_labels, ["授权代表 - 姓名", "授权代表 - 身份证号"])

        # 验证表2（参数响应表）被识别为 table_row，且跳过非空前3列
        t2_slots = [s for s in slots if s.anchor.get("table_index") == 1]
        self.assertEqual(len(t2_slots), 6)  # 3 行 × (我方响应, 偏离情况)
        self.assertTrue(all(s.section_type == "table_row" for s in t2_slots))
        self.assertIn("并发处理能力 - 我方响应", [s.label for s in t2_slots])

        # 验证段落填空与内联占位符均已提取
        para_labels = [s.label for s in slots if s.section_type in ("paragraph_blank", "inline_placeholder")]
        self.assertIn("项目名称", para_labels)
        self.assertIn("投标人（盖章）", para_labels)
        self.assertIn("统一社会信用代码", para_labels)
        self.assertIn("注册地址", para_labels)
        self.assertIn("投标报价总金额", para_labels)

    async def test_analyze_fill_company_vault_privacy_and_llm_extraction(self) -> None:
        await self._seed_company_vault()
        await self._seed_knowledge_bases()
        docx_bytes = _build_realistic_template_docx()

        # 构造 Spy LLM：返回知识库明确参数 + 刻意混入一条反幻觉应拦截的 "资料未提及"
        def _build_spy_response(captured_user_prompt: str) -> dict:
            # 动态读取待填列表中对应的 field_id
            m_json_start = captured_user_prompt.find("[")
            payload = []
            if m_json_start != -1:
                # 取最后一个 JSON 数组（待填字段列表）
                marker = "【待填字段列表（JSON）】\n"
                idx = captured_user_prompt.rfind(marker)
                if idx != -1:
                    tail = captured_user_prompt[idx + len(marker) :]
                    end_idx = tail.rfind("]")
                    payload = json.loads(tail[: end_idx + 1])

            out = []
            for item in payload:
                fid = item["field_id"]
                lbl = item["label"]
                if "并发处理能力 - 我方响应" in lbl:
                    out.append({
                        "field_id": fid,
                        "found": True,
                        "value": "支持50000并发连接，平均响应延迟小于15ms",
                        "source": "知识库",
                        "evidence": "产品白皮书.docx",
                    })
                elif "售后服务响应时间 - 我方响应" in lbl:
                    out.append({
                        "field_id": fid,
                        "found": True,
                        "value": "7×24小时技术支持，30分钟内远程响应",
                        "source": "知识库",
                        "evidence": "产品白皮书.docx",
                    })
                elif "抗量子加密芯片主频" in lbl:
                    # 模拟 LLM 误返回推辞句，必须被反幻觉防线过滤为 unfilled
                    out.append({
                        "field_id": fid,
                        "found": True,
                        "value": "资料未提及",
                        "source": "知识库",
                        "evidence": "",
                    })
                else:
                    out.append({"field_id": fid, "found": False, "value": ""})
            return {"results": out}

        spy = _SpyLLMGateway(configured=True)
        original_collect = spy.collect_json

        async def _dynamic_collect(messages: list[dict], **kwargs) -> dict:
            spy.captured_messages.append(messages)
            return _build_spy_response(messages[-1]["content"])

        spy.collect_json = _dynamic_collect  # type: ignore[assignment]

        with patch("services.template_filler.matcher.get_llm_gateway", return_value=spy):
            resp = await self.client.post(
                "/api/template-filler/analyze-and-fill",
                files={
                    "file": (
                        "需求书模板.docx",
                        docx_bytes,
                        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                    )
                },
                data={"kb_names": json.dumps(["产品库"], ensure_ascii=False)},
            )

        self.assertEqual(resp.status_code, 200, resp.text)
        data = resp.json()
        self.assertTrue(data["session_id"].startswith("tf_"))
        self.assertEqual(data["original_filename"], "需求书模板.docx")
        self.assertEqual(data["output_filename"], "需求书模板_已填充.docx")

        fields_by_label: dict[str, list[dict]] = {}
        for f in data["fields"]:
            fields_by_label.setdefault(f["label"], []).append(f)

        # 1. 企业档案公开与敏感字段均在本地精准直填
        self.assertEqual(fields_by_label["供应商全称"][0]["filled_value"], "星辰智联科技有限公司")
        self.assertEqual(fields_by_label["供应商全称"][0]["source"], "企业档案")
        self.assertEqual(fields_by_label["注册资本"][0]["filled_value"], "5000万元人民币")
        self.assertEqual(fields_by_label["法定代表人姓名"][0]["filled_value"], "张明远")
        self.assertEqual(fields_by_label["法定代表人身份证号"][0]["filled_value"], "110101198001011234")
        self.assertEqual(fields_by_label["开户银行"][0]["filled_value"], "中国工商银行北京海淀支行")
        self.assertEqual(fields_by_label["银行账号"][0]["filled_value"], "6222020200012345678")
        self.assertEqual(fields_by_label["授权代表 - 姓名"][0]["filled_value"], "李思涵")
        self.assertEqual(fields_by_label["授权代表 - 身份证号"][0]["filled_value"], "310101199002025678")
        self.assertEqual(fields_by_label["ISO9001证书编号"][0]["filled_value"], "ISO9001-2025-CN8899")
        self.assertEqual(fields_by_label["ISO9001证书编号"][0]["source"], "企业证照")
        self.assertEqual(fields_by_label["电子邮箱"][0]["filled_value"], "bid@starlink-tech.cn")
        self.assertEqual(fields_by_label["投标人（盖章）"][0]["filled_value"], "星辰智联科技有限公司")
        self.assertEqual(fields_by_label["注册地址"][0]["filled_value"], "北京市海淀区中关村软件园二期18号楼")

        # 2. 隐私红线断言：发往外部 LLM 的任何消息中绝不包含敏感明文或敏感字段列表
        self.assertTrue(spy.captured_messages, "应已对剩余非敏感字段调用 LLM")
        all_sent_text = json.dumps(spy.captured_messages, ensure_ascii=False)
        self.assertNotIn("110101198001011234", all_sent_text)
        self.assertNotIn("310101199002025678", all_sent_text)
        self.assertNotIn("6222020200012345678", all_sent_text)
        # 严格校验发往 LLM 的待填字段 JSON 中不包含任何敏感字段
        user_msg_content = spy.captured_messages[0][-1]["content"]
        marker = "【待填字段列表（JSON）】\n"
        sent_fields_block = user_msg_content[user_msg_content.rfind(marker) + len(marker) :]
        sent_fields = json.loads(sent_fields_block[: sent_fields_block.rfind("]") + 1])
        sent_labels = {item["label"] for item in sent_fields}
        self.assertNotIn("法定代表人身份证号", sent_labels)
        self.assertNotIn("银行账号", sent_labels)
        self.assertNotIn("授权代表 - 身份证号", sent_labels)
        # 并且 kb_names=["产品库"] 不应混入 "业绩库" 内容
        self.assertIn("产品白皮书.docx", all_sent_text)
        self.assertNotIn("某市智慧政务数据中台项目", all_sent_text)

        # 3. 知识库片段补充成功
        self.assertEqual(
            fields_by_label["并发处理能力 - 我方响应"][0]["filled_value"],
            "支持50000并发连接，平均响应延迟小于15ms",
        )
        self.assertEqual(fields_by_label["并发处理能力 - 我方响应"][0]["status"], "filled")

        # 4. 未知项保持 unfilled，绝不编造（反幻觉防线生效）
        self.assertEqual(fields_by_label["抗量子加密芯片主频 - 我方响应"][0]["status"], "unfilled")
        self.assertEqual(fields_by_label["抗量子加密芯片主频 - 我方响应"][0]["filled_value"], "")
        self.assertEqual(fields_by_label["投标报价总金额"][0]["status"], "unfilled")
        self.assertEqual(fields_by_label["投标报价总金额"][0]["filled_value"], "")

        # 5. summary 统计一致
        summary = data["summary"]
        self.assertEqual(summary["total_fields"], len(data["fields"]))
        self.assertEqual(summary["filled_count"] + summary["unfilled_count"], summary["total_fields"])
        self.assertGreater(summary["filled_count"], 10)
        self.assertGreater(summary["unfilled_count"], 0)

        # 6. 下载填充后的 .docx 并核验无损格式与内容
        dl = await self.client.get(
            "/api/template-filler/download",
            params={"session_id": data["session_id"]},
        )
        self.assertEqual(dl.status_code, 200)
        filled_doc = Document(io.BytesIO(dl.content))

        # 原合并表头、底纹、列合并跨度 100% 完整保留
        t1 = filled_doc.tables[0]
        self.assertEqual(t1.cell(0, 0).text.strip(), "供应商基本情况表")
        self.assertEqual(_get_cell_grid_span(t1.cell(0, 0)), 4)
        self.assertEqual(_get_cell_shading_fill(t1.cell(0, 0)), "D9E2F3")
        self.assertEqual(t1.cell(1, 1).text.strip(), "星辰智联科技有限公司")
        self.assertEqual(_get_cell_grid_span(t1.cell(1, 1)), 3)
        self.assertEqual(_get_cell_shading_fill(t1.cell(1, 1)), "FFFDF0")
        self.assertEqual(t1.cell(3, 3).text.strip(), "110101198001011234")
        self.assertEqual(t1.cell(4, 3).text.strip(), "6222020200012345678")
        self.assertEqual(t1.cell(5, 2).text.strip(), "李思涵")
        self.assertEqual(t1.cell(6, 2).text.strip(), "310101199002025678")

        # 段落内联替换不破坏前缀标签及加粗格式；未填金额保持原样下划线
        p_bidder = filled_doc.paragraphs[2]
        self.assertEqual(p_bidder.text, "投标人（盖章）：星辰智联科技有限公司")
        self.assertTrue(p_bidder.runs[0].bold)
        self.assertEqual(p_bidder.runs[0].text, "投标人（盖章）：")

        p_multi = filled_doc.paragraphs[3]
        self.assertEqual(
            p_multi.text,
            "统一社会信用代码：91110108MA01ABCD99，注册地址：北京市海淀区中关村软件园二期18号楼",
        )

        p_unknown_money = filled_doc.paragraphs[4]
        self.assertEqual(p_unknown_money.text, "投标报价总金额：________元")

        # 7. 测试 apply-edits：人工补填未知项 + 修改已填项 + 清空某已填项还原模板
        fid_money = fields_by_label["投标报价总金额"][0]["field_id"]
        fid_proj = fields_by_label["项目名称"][0]["field_id"]
        fid_email = fields_by_label["电子邮箱"][0]["field_id"]
        fid_name = fields_by_label["供应商全称"][0]["field_id"]

        edit_resp = await self.client.post(
            "/api/template-filler/apply-edits",
            json={
                "session_id": data["session_id"],
                "updates": {
                    fid_money: "人民币叁佰捌拾万元整",
                    fid_proj: "2026年智慧政务云安全升级项目",
                    fid_email: "",  # 清空还原
                    fid_name: "星辰智联科技有限公司",  # 未变更，保留原 source
                },
            },
        )
        self.assertEqual(edit_resp.status_code, 200, edit_resp.text)
        edited_data = edit_resp.json()
        edited_map = {f["field_id"]: f for f in edited_data["fields"]}

        self.assertEqual(edited_map[fid_money]["status"], "filled")
        self.assertEqual(edited_map[fid_money]["source"], "人工编辑")
        self.assertEqual(edited_map[fid_proj]["filled_value"], "2026年智慧政务云安全升级项目")
        self.assertEqual(edited_map[fid_email]["status"], "unfilled")
        self.assertEqual(edited_map[fid_name]["source"], "企业档案")
        # 新增 2 个已填 - 清空 1 个已填 = +1
        self.assertEqual(
            edited_data["summary"]["filled_count"],
            summary["filled_count"] + 1,
        )

        dl2 = await self.client.get(
            "/api/template-filler/download",
            params={"session_id": data["session_id"]},
        )
        self.assertEqual(dl2.status_code, 200)
        doc2 = Document(io.BytesIO(dl2.content))
        self.assertIn("2026年智慧政务云安全升级项目", doc2.paragraphs[1].text)
        self.assertEqual(doc2.paragraphs[4].text, "投标报价总金额：人民币叁佰捌拾万元整元")
        # 清空后的邮箱单元格基于 original.docx 恢复为空白，且表头合并格仍然完好
        self.assertEqual(doc2.tables[0].cell(7, 3).text.strip(), "")
        self.assertEqual(_get_cell_grid_span(doc2.tables[0].cell(0, 0)), 4)

    async def test_unconfigured_llm_graceful_fallback_and_kb_extraction(self) -> None:
        """LLM 未配置时优雅回退至本地知识库原文关键词/表格抽取，不崩溃且未知项保持空白。"""
        await self._seed_company_vault()
        await self._seed_knowledge_bases()
        docx_bytes = _build_realistic_template_docx()

        unconfigured_spy = _SpyLLMGateway(configured=False)
        with patch("services.template_filler.matcher.get_llm_gateway", return_value=unconfigured_spy):
            resp = await self.client.post(
                "/api/template-filler/analyze-and-fill",
                files={
                    "file": (
                        "无模型回退测试.docx",
                        docx_bytes,
                        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                    )
                },
                # 留空 kb_names -> 检索全部知识库（产品库 + 业绩库），附带 extra_instruction
                data={"extra_instruction": "项目名称：国家气象局算力中心扩容项目"},
            )

        self.assertEqual(resp.status_code, 200, resp.text)
        data = resp.json()
        by_label = {f["label"]: f for f in data["fields"]}

        # 补充说明中的项目名称被提取
        self.assertEqual(by_label["项目名称"]["filled_value"], "国家气象局算力中心扩容项目")
        self.assertEqual(by_label["项目名称"]["source"], "补充说明")

        # 知识库产品白皮书的参数通过回退规则精准抽取
        self.assertIn("50000并发连接", by_label["并发处理能力 - 我方响应"]["filled_value"])
        self.assertEqual(by_label["并发处理能力 - 我方响应"]["source"], "知识库")
        self.assertIn("30分钟内远程响应", by_label["售后服务响应时间 - 我方响应"]["filled_value"])

        # 业绩库 Markdown 表格自动对位填入空白同类业绩表
        self.assertEqual(
            by_label["表3 同类项目业绩表 第1行 · 项目名称"]["filled_value"],
            "某市智慧政务数据中台项目",
        )
        self.assertEqual(
            by_label["表3 同类项目业绩表 第1行 · 合同金额"]["filled_value"],
            "680万元",
        )
        self.assertEqual(
            by_label["表3 同类项目业绩表 第2行 · 客户名称"]["filled_value"],
            "某省交通运输厅",
        )

        # 未知项坚决留空不编造（抗量子加密芯片主频、偏离情况、投标报价总金额）
        self.assertEqual(by_label["抗量子加密芯片主频 - 我方响应"]["status"], "unfilled")
        self.assertEqual(by_label["抗量子加密芯片主频 - 偏离情况"]["status"], "unfilled")
        self.assertEqual(by_label["投标报价总金额"]["status"], "unfilled")

    async def test_cross_user_isolation_and_upload_validation(self) -> None:
        """团队鉴权模式下严格校验登录态、跨用户隔离（403）、路径穿越与非法文件拦截（400）。"""
        os.environ["BMP_AUTH_ENABLED"] = "true"
        reset_settings()

        await self._seed_company_vault()

        # 创建两名独立普通用户及其有效会话 Token
        token_a = "tok_user_a_secret_value_0001"
        token_b = "tok_user_b_secret_value_0002"
        async with async_session()() as db:
            user_a = User(email="alice@example.com", name="Alice", role="member", is_active=True)
            user_b = User(email="bob@example.com", name="Bob", role="member", is_active=True)
            db.add_all([user_a, user_b])
            await db.flush()
            expires = datetime.now() + timedelta(hours=2)
            db.add_all([
                UserSession(
                    token_hash=auth_router.hash_secret_token(token_a),
                    user_id=user_a.id,
                    auth_method="password",
                    expires_at=expires,
                ),
                UserSession(
                    token_hash=auth_router.hash_secret_token(token_b),
                    user_id=user_b.id,
                    auth_method="password",
                    expires_at=expires,
                ),
            ])
            await db.commit()

        docx_bytes = _build_realistic_template_docx()
        headers_a = {"Authorization": f"Bearer {token_a}"}
        headers_b = {"Authorization": f"Bearer {token_b}"}

        # 1. 未登录请求被 401 拒绝
        r_unauth = await self.client.post(
            "/api/template-filler/analyze-and-fill",
            files={"file": ("tpl.docx", docx_bytes, "application/octet-stream")},
        )
        self.assertEqual(r_unauth.status_code, 401)

        # 2. 非法扩展名、假 ZIP 魔数、缺 word/document.xml 的伪造 ZIP 均返回 400
        r_bad_ext = await self.client.post(
            "/api/template-filler/analyze-and-fill",
            headers=headers_a,
            files={"file": ("bad.pdf", b"%PDF-1.4 fake", "application/pdf")},
        )
        self.assertEqual(r_bad_ext.status_code, 400)

        r_bad_magic = await self.client.post(
            "/api/template-filler/analyze-and-fill",
            headers=headers_a,
            files={"file": ("fake.docx", b"not a zip file content", "application/octet-stream")},
        )
        self.assertEqual(r_bad_magic.status_code, 400)

        fake_zip_buf = io.BytesIO()
        with zipfile.ZipFile(fake_zip_buf, "w") as zf:
            zf.writestr("hello.txt", "not a docx")
        r_missing_xml = await self.client.post(
            "/api/template-filler/analyze-and-fill",
            headers=headers_a,
            files={"file": ("fake_zip.docx", fake_zip_buf.getvalue(), "application/octet-stream")},
        )
        self.assertEqual(r_missing_xml.status_code, 400)

        # 3. 用户 A 正常上传并填充；无 company.sensitive 权限时敏感身份证/银行账号不泄露明文
        unconfigured_spy = _SpyLLMGateway(configured=False)
        with patch("services.template_filler.matcher.get_llm_gateway", return_value=unconfigured_spy):
            r_ok = await self.client.post(
                "/api/template-filler/analyze-and-fill",
                headers=headers_a,
                files={"file": ("tpl.docx", docx_bytes, "application/octet-stream")},
            )
        self.assertEqual(r_ok.status_code, 200, r_ok.text)
        res_a = r_ok.json()
        sid_a = res_a["session_id"]

        by_label_a = {f["label"]: f for f in res_a["fields"]}
        self.assertEqual(by_label_a["供应商全称"]["filled_value"], "星辰智联科技有限公司")
        self.assertEqual(by_label_a["法定代表人身份证号"]["status"], "unfilled")
        self.assertEqual(by_label_a["银行账号"]["status"], "unfilled")

        # 4. 用户 A 自己可正常编辑与下载
        r_a_dl = await self.client.get(
            "/api/template-filler/download",
            headers=headers_a,
            params={"session_id": sid_a},
        )
        self.assertEqual(r_a_dl.status_code, 200)

        # 5. 用户 B 跨用户访问用户 A 的 session_id（download 与 apply-edits）均返回 403
        r_b_dl = await self.client.get(
            "/api/template-filler/download",
            headers=headers_b,
            params={"session_id": sid_a},
        )
        self.assertEqual(r_b_dl.status_code, 403)

        r_b_edit = await self.client.post(
            "/api/template-filler/apply-edits",
            headers=headers_b,
            json={"session_id": sid_a, "updates": {"f_001": "越权修改"}},
        )
        self.assertEqual(r_b_edit.status_code, 403)

        # 6. 路径穿越 session_id 返回 400
        r_traversal = await self.client.get(
            "/api/template-filler/download",
            headers=headers_a,
            params={"session_id": "../other/tf_0000000000000000"},
        )
        self.assertEqual(r_traversal.status_code, 400)

    async def test_shareholders_cert_table_and_missing_sensitive_blocked_from_llm(self) -> None:
        """股东表/资质表本地直填，缺失敏感字段绝不外发 LLM，单元格内联签名精确替换。"""
        async with async_session()() as db:
            profile = CompanyProfile(
                name="青云数据股份有限公司",
                credit_code="91310000MA1K998877",
                legal_rep_name="周志远",
                legal_rep_id_no="310104197905051122",
                authorized_rep_name="陈晓",
                authorized_rep_id_no="",  # 故意留空，验证也不发给 LLM
                shareholders=[
                    {
                        "name": "周志远",
                        "shareholder_type": "自然人",
                        "id_no": "310104197905051122",
                        "ratio": "65%",
                        "capital": "6500万元",
                    }
                ],
                is_default=True,
            )
            db.add(profile)
            await db.flush()
            db.add(
                CompanyAsset(
                    profile_id=profile.id,
                    slot_key="iso_27001",
                    title="ISO27001信息安全管理体系认证",
                    cert_no="IS27001-2025-0088",
                    issued_by="北京赛西认证",
                    expires_at="2028-06-30",
                    is_sensitive=False,
                )
            )
            await db.commit()

        doc = Document()
        # 页眉占位
        doc.sections[0].header.paragraphs[0].text = "投标人名称：________"

        doc.add_paragraph("表1 股东出资情况表")
        t_sh = doc.add_table(rows=2, cols=5)
        for ci, h in enumerate(["序号", "股东名称", "证件号码", "持股比例", "认缴出资额"]):
            t_sh.cell(0, ci).text = h
        t_sh.cell(1, 0).text = "1"

        doc.add_paragraph("表2 企业资质证书清单")
        t_cert = doc.add_table(rows=2, cols=4)
        for ci, h in enumerate(["序号", "证书名称", "证书编号", "有效期"]):
            t_cert.cell(0, ci).text = h
        t_cert.cell(1, 0).text = "1"

        # 键值表包含：缺失敏感字段 + 单元格内联多占位签名栏 + 未知字段
        t_sign = doc.add_table(rows=3, cols=2)
        t_sign.cell(0, 0).text = "授权代表身份证号"
        t_sign.cell(0, 1).text = ""
        t_sign.cell(1, 0).text = "特殊定制说明"
        t_sign.cell(1, 1).text = ""
        sign_cell = t_sign.cell(2, 0).merge(t_sign.cell(2, 1))
        sign_cell.text = "法定代表人（签字）：________   日期：____年__月__日"

        buf = io.BytesIO()
        doc.save(buf)

        spy = _SpyLLMGateway(responses=[{"results": []}], configured=True)
        with patch("services.template_filler.matcher.get_llm_gateway", return_value=spy):
            resp = await self.client.post(
                "/api/template-filler/analyze-and-fill",
                files={"file": ("股东与资质模板.docx", buf.getvalue(), "application/octet-stream")},
                data={"kb_names": "产品库,业绩库"},
            )
        self.assertEqual(resp.status_code, 200, resp.text)
        data = resp.json()
        by_label = {f["label"]: f for f in data["fields"]}

        # 页眉与股东表、资质表本地直填
        self.assertEqual(by_label["投标人名称"]["filled_value"], "青云数据股份有限公司")
        self.assertEqual(by_label["表1 股东出资情况表 第1行 · 股东名称"]["filled_value"], "周志远")
        self.assertEqual(
            by_label["表1 股东出资情况表 第1行 · 证件号码"]["filled_value"],
            "310104197905051122",
        )
        self.assertEqual(by_label["表1 股东出资情况表 第1行 · 持股比例"]["filled_value"], "65%")
        self.assertEqual(
            by_label["表2 企业资质证书清单 第1行 · 证书名称"]["filled_value"],
            "ISO27001信息安全管理体系认证",
        )
        self.assertEqual(
            by_label["表2 企业资质证书清单 第1行 · 证书编号"]["filled_value"],
            "IS27001-2025-0088",
        )
        self.assertEqual(
            by_label["表2 企业资质证书清单 第1行 · 有效期"]["filled_value"],
            "2028-06-30",
        )

        # 缺失敏感字段必须为 unfilled，且绝不出现在发往 LLM 的待填字段列表中
        self.assertEqual(by_label["授权代表身份证号"]["status"], "unfilled")
        self.assertTrue(spy.captured_messages)
        sent_text = json.dumps(spy.captured_messages, ensure_ascii=False)
        self.assertNotIn("310104197905051122", sent_text)
        self.assertNotIn("授权代表身份证号", sent_text)

        # 下载校验页眉与单元格内联签名无损回写（日期无依据保持原横线）
        dl = await self.client.get(
            "/api/template-filler/download",
            params={"session_id": data["session_id"]},
        )
        self.assertEqual(dl.status_code, 200)
        out_doc = Document(io.BytesIO(dl.content))
        self.assertEqual(out_doc.sections[0].header.paragraphs[0].text, "投标人名称：青云数据股份有限公司")
        self.assertEqual(out_doc.tables[0].cell(1, 2).text.strip(), "310104197905051122")
        self.assertEqual(out_doc.tables[1].cell(1, 2).text.strip(), "IS27001-2025-0088")
        self.assertEqual(
            out_doc.tables[2].cell(2, 0).text.strip(),
            "法定代表人（签字）：周志远   日期：____年__月__日",
        )


if __name__ == "__main__":
    unittest.main()
