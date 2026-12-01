"""「文件放哪儿？」智能归类问答 AI 助手（确定性规则引擎 + 可选脱敏 LLM 增强）。

五大去向分区（target_zone）：
1. company_profile     -> 企业基础档案 / 本地敏感身份信息区 (/knowledge?tab=profile[&section=sensitive])
2. company_assets      -> 企业证照原件库精确槽位 (/knowledge?tab=assets&slot=<slot_key>)
3. knowledge_base      -> 企业知识库 RAG 文档库 (/knowledge?tab=kb&suggest_kb=<encoded>)
4. project_supplement  -> 仅单项目招标文件解读 (/interpret) 或章节补充素材 (/generate?tab=generate&drawer=supplement)
5. forbidden_or_redact -> 严禁入库或必须先脱敏处理（红牌告警，不提供直传入口）

隐私红线：
- 接口永不接收文件字节流，仅分析用户的自然语言描述与本地文件元信息（filename/file_ext/file_size）。
- 调用外部 LLM 前强制经 `redact_pii_for_llm()` 脱敏身份证号、手机号、统一社会信用代码、银行卡号与邮箱。
- 所有 `action_route` 均在后端按白名单确定性生成，杜绝 LLM 幻觉出无效路由。
"""
from __future__ import annotations

import asyncio
import json
import logging
import re
from pathlib import Path
from typing import Any
from urllib.parse import quote

from services.company_vault import (
    STANDARD_SLOT_MAP,
    get_slot_label,
    is_valid_slot_key,
)

logger = logging.getLogger(__name__)

VALID_TARGET_ZONES: frozenset[str] = frozenset({
    "company_profile",
    "company_assets",
    "knowledge_base",
    "project_supplement",
    "forbidden_or_redact",
})

TARGET_ZONE_LABELS: dict[str, str] = {
    "company_profile": "企业基础档案",
    "company_assets": "企业证照原件库",
    "knowledge_base": "企业知识库（RAG）",
    "project_supplement": "单项目专属素材",
    "forbidden_or_redact": "严禁入库 / 需先脱敏",
}

VALID_RISK_LEVELS: frozenset[str] = frozenset({
    "safe",
    "sensitive_local",
    "warning",
    "forbidden",
})

ADVISOR_EXAMPLES: list[dict[str, str]] = [
    {"label": "股东身份证扫描件", "query": "股东身份证扫描件 PDF 应该放到哪里？"},
    {"label": "营业执照副本", "query": "营业执照副本彩色扫描件放哪里？"},
    {"label": "ISO9001证书", "query": "ISO9001 质量管理体系认证证书扫描件放哪儿？"},
    {"label": "历史中标技术标Word", "query": "历史中标技术标 Word 文档应该传到哪里？"},
    {"label": "产品技术白皮书", "query": "公司核心产品技术白皮书和架构说明放哪儿？"},
    {"label": "内部报价底价表", "query": "内部成本核算与报价底价表 Excel 能传到知识库吗？"},
    {"label": "本次招标文件补遗", "query": "这个项目的招标文件和补遗答疑通知放哪里？"},
    {"label": "法人身份证号与基本户", "query": "公司统一社会信用代码、法人身份证号和股东出资比例填在哪里？"},
]

# ── 外发 LLM 前的 PII 脱敏正则 ────────────────────────────────────────
_RE_CN_ID_18 = re.compile(r"(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)")
_RE_CREDIT_CODE = re.compile(r"(?<![A-Za-z0-9])9[1239][0-9A-HJ-NPQRTUWXY]{16}(?![A-Za-z0-9])")
_RE_BANK_ACCOUNT = re.compile(r"(?<!\d)\d{16,19}(?!\d)")
_RE_CN_MOBILE = re.compile(r"(?<!\d)1[3-9]\d{9}(?!\d)")
_RE_EMAIL = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")


def redact_pii_for_llm(text: str) -> str:
    """在发送给外部 LLM 之前强制脱敏身份证号、信用代码、银行账号、手机号和邮箱。"""
    s = str(text or "")
    if not s:
        return ""
    s = _RE_CN_ID_18.sub("[已脱敏身份证号]", s)
    s = _RE_CREDIT_CODE.sub("[已脱敏信用代码]", s)
    s = _RE_BANK_ACCOUNT.sub("[已脱敏银行账号]", s)
    s = _RE_CN_MOBILE.sub("[已脱敏手机号]", s)
    s = _RE_EMAIL.sub("[已脱敏邮箱]", s)
    return s


def compute_action_route(
    *,
    target_zone: str,
    slot_key: str | None = None,
    recommended_kb_name: str | None = None,
    sensitive_profile: bool = False,
    is_tender_doc: bool = False,
) -> tuple[str, str]:
    """后端确定性计算一键跳转路由与按钮文案，杜绝前端跳转到不存在的路径。"""
    if target_zone == "company_profile":
        if sensitive_profile:
            return ("前往填写本地敏感档案", "/knowledge?tab=profile&section=sensitive")
        return ("前往填写企业基础档案", "/knowledge?tab=profile")

    if target_zone == "company_assets":
        clean_slot = (slot_key or "other_cert").strip().lower()
        if not is_valid_slot_key(clean_slot):
            clean_slot = "other_cert"
        label = get_slot_label(clean_slot)
        return (f"前往证照库上传「{label}」", f"/knowledge?tab=assets&slot={quote(clean_slot)}")

    if target_zone == "knowledge_base":
        kb_name = (recommended_kb_name or "企业综合文档知识库").strip()
        return (f"前往知识库「{kb_name}」", f"/knowledge?tab=kb&suggest_kb={quote(kb_name)}")

    if target_zone == "project_supplement":
        if is_tender_doc:
            return ("前往「招标解读」上传解析", "/interpret")
        return ("前往「正文生成」补充素材抽屉", "/generate?tab=generate&drawer=supplement")

    # forbidden_or_redact
    return ("严禁直接上传原件（请按建议脱敏）", "")


def _normalize_ext(filename: str, file_ext: str) -> str:
    ext = (file_ext or "").strip().lower()
    if not ext and filename:
        ext = Path(filename).suffix.lower()
    if ext and not ext.startswith("."):
        ext = "." + ext
    return ext


def _is_image_or_scan_hint(ext: str, probe_low: str, is_scanned_hint: bool | None) -> bool:
    if is_scanned_hint is True:
        return True
    if ext in (".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tif", ".tiff"):
        return True
    return any(
        kw in probe_low
        for kw in ("扫描件", "扫描版", "扫描页", "照片", "拍照", "截图", "影印件", "原件", "复印件", "彩色扫描", "盖章扫描")
    )


def _split_multi_subjects(query: str) -> list[str]:
    """将用户一句中包含多个文件的自然语言问题切分为独立条目。"""
    cleaned = (query or "").strip()
    if not cleaned:
        return []

    # 去掉常见问答前缀/后缀，只保留核心文件对象描述
    stripped = re.sub(
        r"^(?:请问|想问下|帮我看看|麻烦看看|我想上传|我有|手里有|公司有|这些文件|以下文件)\s*[:：]?\s*",
        "",
        cleaned,
    )
    stripped = re.sub(
        r"(?:应该|要|需要|该)?(?:放|传|上传|存|填|导入)(?:在|到)?(?:哪儿|哪里|什么地方|哪个库|知识库吗|哪)[？?。!！]*$",
        "",
        stripped,
    ).strip()
    if not stripped:
        stripped = cleaned

    # 按常见中文枚举分隔符切分（注意不破坏单个复合短语如"营业执照副本"）
    raw_parts = re.split(r"[、，,;；\n]+|(?:\s*(?:以及|还有|外加)\s*)", stripped)
    # 若只切出 1 段但含"和"且两侧都像文件/证照名，则按"和"再拆
    expanded: list[str] = []
    file_hint_tokens = (
        "执照", "身份证", "证书", "ISO", "iso", "CMMI", "cmmi", "标书", "白皮书",
        "方案", "台账", "报告", "证明", "截图", "底价", "花名册", "公章", "招标文件",
        "补遗", "清单", "Word", "word", "PDF", "pdf", "Excel", "excel", "表", "手册",
        "开户", "股东", "资质", "简历", "业绩",
    )
    for part in raw_parts:
        p = part.strip(" ：:。.?？!！")
        if not p:
            continue
        if "和" in p and len(p) >= 8:
            sub = [x.strip() for x in p.split("和") if x.strip()]
            if len(sub) >= 2 and all(any(tok in s for tok in file_hint_tokens) for s in sub):
                # 避免把"法人身份证正反面"误拆，也避免把"开户行和账号"拆成两份独立文件
                if not any(pair in p for pair in ("开户行和账号", "名称和信用代码", "姓名和身份证", "正反面")):
                    expanded.extend(sub)
                    continue
        expanded.append(p)

    # 过滤掉纯语气词片段
    result = [p for p in expanded if len(p) >= 2]
    return result or [cleaned]


def _classify_single_subject(
    subject: str,
    *,
    filename: str = "",
    file_ext: str = "",
    file_size: int | None = None,
    is_scanned_hint: bool | None = None,
) -> dict[str, Any]:
    """对单个文件/资料对象执行确定性规则归类。"""
    ext = _normalize_ext(filename, file_ext)
    probe = f"{subject} {filename}".strip()
    probe_low = probe.lower()
    is_scan_or_img = _is_image_or_scan_hint(ext, probe_low, is_scanned_hint)
    size_mb = (file_size / (1024 * 1024)) if (isinstance(file_size, int) and file_size > 0) else None

    def _build_item(
        *,
        target_zone: str,
        slot_key: str | None = None,
        recommended_kb_name: str | None = None,
        risk_level: str = "safe",
        ocr_embedding: str,
        privacy: str,
        dark_bid: str,
        dual_track_tip: str | None = None,
        sensitive_profile: bool = False,
        is_tender_doc: bool = False,
    ) -> dict[str, Any]:
        action_label, action_route = compute_action_route(
            target_zone=target_zone,
            slot_key=slot_key,
            recommended_kb_name=recommended_kb_name,
            sensitive_profile=sensitive_profile,
            is_tender_doc=is_tender_doc,
        )
        slot_label = get_slot_label(slot_key) if slot_key else None
        target_label = TARGET_ZONE_LABELS[target_zone]
        if target_zone == "company_profile" and sensitive_profile:
            target_label = "企业基础档案（本地敏感专区）"
        elif target_zone == "project_supplement" and is_tender_doc:
            target_label = "单项目招标文件解读"
        return {
            "subject": subject or filename or "待归类文件",
            "target_zone": target_zone,
            "target_label": target_label,
            "slot_key": slot_key,
            "slot_label": slot_label,
            "recommended_kb_name": recommended_kb_name,
            "risk_level": risk_level,
            "reasons": {
                "ocr_embedding": ocr_embedding,
                "privacy": privacy,
                "dark_bid": dark_bid,
            },
            "dual_track_tip": dual_track_tip,
            "action_label": action_label,
            "action_route": action_route,
        }

    # ── 1. 红牌严禁入库 / 必须先脱敏 ───────────────────────────────────
    if any(kw in probe_low for kw in ("底价", "成本价", "成本核算", "毛利", "利润率", "折扣底线", "内部核价", "采购底价", "报价底价")):
        return _build_item(
            target_zone="forbidden_or_redact",
            risk_level="forbidden",
            ocr_embedding="内部成本与报价底价表包含极高商业机密，绝不可切块进入 ChromaDB 向量库，否则 AI 写标书时可能误把底价或毛利结构检索并写入投标正文。",
            privacy="严禁上传到企业知识库或发送给外部大模型 API；仅在本地离线测算最终对外报价，最终对外报价单单独在项目报价章填写。",
            dark_bid="暗标严禁出现任何报价、成本或企业商业信息，此类文件绝对不能参与技术标暗标生成。",
            dual_track_tip="脱敏替代方案：如需复用报价结构，仅保留不含真实单价与成本的「空模板/分项报价结构说明」后再放入知识库。",
        )

    if any(kw in probe_low for kw in ("公章", "电子章", "印章", "私章", "法人章", "财务章", "签名透明", "透明底章")):
        return _build_item(
            target_zone="forbidden_or_redact",
            risk_level="forbidden",
            ocr_embedding="电子公章/私章原图不属于文本知识，也不应长期存放在业务文档库中，避免被无意拼接或滥用。",
            privacy="透明底公章/签名原图风险极高，严禁上传至知识库或证照原件库；正式投标请通过正规电子签章/CA 系统在定稿 PDF 上签章。",
            dark_bid="技术标暗标严禁任何公章、签字或单位标识，出现即废标。",
            dual_track_tip="合规流程：标书导出后，在本地使用法定 CA 签章软件或线下打印盖章。",
        )

    if any(kw in probe_low for kw in ("私钥", "ca密码", "u盾", "口令", "账号密码", "登录密码", "密钥文件", ".pfx", ".p12", ".key")):
        return _build_item(
            target_zone="forbidden_or_redact",
            risk_level="forbidden",
            ocr_embedding="证书私钥、密码本与系统口令严禁做任何索引或向量化存储。",
            privacy="属于高危认证凭证，绝对禁止上传到平台的任何模块或发送给 AI 模型。",
            dark_bid="与标书内容无关，严禁出现在任何投标文件中。",
            dual_track_tip="请使用企业级密码管理器或硬件 CA 介质离线保管。",
        )

    if any(kw in probe_low for kw in ("工资表", "薪资", "薪酬", "全员花名册", "员工花名册", "人员花名册")) and (
        any(kw in probe_low for kw in ("身份证", "工资", "薪资", "手机号", "银行卡", "全员", "花名册"))
    ):
        return _build_item(
            target_zone="forbidden_or_redact",
            risk_level="forbidden",
            ocr_embedding="全员花名册/工资表含大量无关员工敏感 PII，若直接向量化会造成严重隐私合规风险且污染检索结果。",
            privacy="严禁将含全员身份证号、手机号、薪资的原始表格上传至知识库或发送给外部 LLM。",
            dark_bid="技术标暗标禁止出现真实姓名与个人敏感信息，请仅用岗位角色+资历年限表述。",
            dual_track_tip="脱敏替代方案：剔除薪资、身份证号与手机号，仅保留项目核心人员的「岗位、职称、证书等级、年限、脱敏项目经历」文字台账后，再上传至企业知识库。",
        )

    # ── 2. 敏感个人证件原件 -> company_assets 精确敏感槽位 ──────────────
    if "股东" in probe_low and any(kw in probe_low for kw in ("身份证", "扫描", "证件", "主体资格", "护照", "复印件", "照片")) or (
        "股东" in probe_low and is_scan_or_img
    ):
        return _build_item(
            target_zone="company_assets",
            slot_key="shareholder_id",
            risk_level="sensitive_local",
            ocr_embedding="身份证扫描件/图片无需也不应走 OCR 或 Embedding 向量化；放入证照原件库后仅本地保存高清页面图，导出 Word 时按 [[证照:shareholder_id]] 原样清晰贴图。",
            privacy="属于高敏感个人身份原件，系统严格本地落盘、永不入 ChromaDB、永不发送给外部 LLM；导出时自动叠加「仅供本项目投标使用」防盗水印。",
            dark_bid="选择「技术标暗标」模板导出时，系统自动拦截所有 [[证照:*]] 标签，0 张证件图会被写入暗标文档。",
            dual_track_tip="若标书同时需要「股东名单及持股比例表」，请在「企业基础档案 → 本地敏感身份信息区」维护结构化股东列表，正文写 {{shareholders.table}} 即可本地自动建表。",
        )

    if any(kw in probe_low for kw in ("法人", "法定代表人")) and any(kw in probe_low for kw in ("身份证", "证件", "护照")):
        if not is_scan_or_img and any(kw in probe_low for kw in ("身份证号", "号码", "证件号", "填写", "信息")) and not any(
            kw in probe_low for kw in ("扫描", "图片", "正反", "人像", "国徽", "正面", "反面", "背面", "pdf", "jpg", "png")
        ):
            return _build_item(
                target_zone="company_profile",
                risk_level="sensitive_local",
                sensitive_profile=True,
                ocr_embedding="法定代表人身份证号属于结构化精准字段，无需进入知识库向量检索，导出时通过 {{legal_rep.id_no}} 100% 精准本地回填，杜绝 AI 错填一位数字。",
                privacy="保存在「企业基础档案 → 本地敏感身份信息区」，永不入 ChromaDB，永不发送给外部大模型 API；团队模式下无敏感权限成员仅见打码值。",
                dark_bid="技术标暗标导出时系统自动剥离 {{legal_rep.id_no}}，绝不泄露个人身份信息。",
                dual_track_tip="若同时持有法人身份证正反面扫描件，请上传至「企业证照原件库」的法人身份证人像面/国徽面槽位，导出时自动同页配对贴图。",
            )
        is_back = any(kw in probe_low for kw in ("国徽", "反面", "背面", "back"))
        slot = "legal_rep_id_back" if is_back else "legal_rep_id_front"
        return _build_item(
            target_zone="company_assets",
            slot_key=slot,
            risk_level="sensitive_local",
            ocr_embedding="身份证扫描件无需 OCR 或向量化，存入本地证照原件库即可在导出 Word 时通过 [[证照:legal_rep_id_front]] + [[证照:legal_rep_id_back]]（或 [[证照:legal_rep_id_card]]）自动居中配对同页贴图。",
            privacy="严格本地加密/受控目录存储，永不入 ChromaDB、永不发送给外部 LLM，导出自动加项目专用防盗水印。",
            dark_bid="技术标暗标模式下强制阻断所有证照贴图，防止泄露人员信息废标。",
            dual_track_tip="建议同时在「企业基础档案 → 本地敏感身份信息区」录入法人身份证号文本，方便授权委托书正文自动填充 {{legal_rep.id_no}}。",
        )

    if any(kw in probe_low for kw in ("授权代表", "委托代理人", "被授权人", "代理人")) and any(
        kw in probe_low for kw in ("身份证", "证件", "护照")
    ):
        if not is_scan_or_img and any(kw in probe_low for kw in ("身份证号", "号码", "证件号", "填写", "信息")) and not any(
            kw in probe_low for kw in ("扫描", "图片", "正反", "人像", "国徽", "正面", "反面", "背面", "pdf", "jpg", "png")
        ):
            return _build_item(
                target_zone="company_profile",
                risk_level="sensitive_local",
                sensitive_profile=True,
                ocr_embedding="授权代表身份证号属于确定性精确字段，录入本地敏感档案后通过 {{authorized_rep.id_no}} 精确填充，避免向量检索误差或 AI 幻觉。",
                privacy="严格保存在本地数据库敏感区，永不入 ChromaDB、永不发往外部 LLM。",
                dark_bid="技术标暗标导出时自动剥离该占位符，确保零泄露。",
                dual_track_tip="若同时持有授权代表身份证扫描件，请上传至证照原件库对应的人像面/国徽面槽位。",
            )
        is_back = any(kw in probe_low for kw in ("国徽", "反面", "背面", "back"))
        slot = "authorized_rep_id_back" if is_back else "authorized_rep_id_front"
        return _build_item(
            target_zone="company_assets",
            slot_key=slot,
            risk_level="sensitive_local",
            ocr_embedding="授权代表身份证图片存入本地证照原件库后不走 Embedding，导出时按 [[证照:authorized_rep_id_card]] 自动正反面同页清晰贴图。",
            privacy="标记为敏感证件原件，永不入向量库或外发 LLM，团队模式受 company.sensitive 权限保护。",
            dark_bid="暗标导出自动阻断所有证照图片嵌入。",
            dual_track_tip="建议同步在企业基础档案中填写授权代表姓名与身份证号，实现封面与授权委托书一键自动填充。",
        )

    # ── 3. 企业结构化敏感/基础档案文本字段 -> company_profile ──────────
    if any(kw in probe_low for kw in ("股东名单", "股东结构", "持股比例", "股权结构", "出资额", "出资比例")) and not is_scan_or_img:
        return _build_item(
            target_zone="company_profile",
            risk_level="sensitive_local",
            sensitive_profile=True,
            ocr_embedding="股东出资结构属于确定性表格数据，录入结构化档案后在标书正文写 {{shareholders.table}} 即可导出标准 Word 表格，比放入知识库检索更精准。",
            privacy="含股东证件号码，保存在本地敏感身份信息区，永不入 ChromaDB、永不发往外部 LLM。",
            dark_bid="技术标暗标导出自动清空 {{shareholders.table}}，防止暴露企业股东与背景信息。",
            dual_track_tip="若同时需要附股东身份证扫描件，可前往证照库 `shareholder_id` 槽位上传多份原件。",
        )

    if any(
        kw in probe_low
        for kw in ("统一社会信用代码", "注册资本", "注册地址", "开户行", "基本户账号", "银行账号", "企业基础信息", "公司基本信息", "基础档案")
    ) and not is_scan_or_img and "许可证" not in probe_low and "营业执照" not in probe_low:
        is_sens = any(kw in probe_low for kw in ("身份证", "股东", "银行账号", "基本户账号"))
        return _build_item(
            target_zone="company_profile",
            risk_level="sensitive_local" if is_sens else "safe",
            sensitive_profile=is_sens,
            ocr_embedding="企业工商与联系信息属于高频复用精确字段，录入结构化企业档案后可通过 {{company.name}}、{{company.credit_code}} 等占位符全篇 100% 确定性填充，无需向量检索。",
            privacy="银行账号、身份证号与股东信息严格留存本地，绝不发送给外部大模型或写入向量库。",
            dark_bid="暗标导出时自动将 {{company.name}} 替换为「投标人」并剥离其余企业标识占位符。",
            dual_track_tip="如持有营业执照/开户许可证原件扫描件，请同步上传至「企业证照原件库」供正文贴图。",
        )

    # ── 4. 标准企业证照原件 -> company_assets 精确槽位 ─────────────────
    cert_rules: list[tuple[str, tuple[str, ...], str | None]] = [
        ("business_license", ("营业执照", "三证合一", "工商执照"), "营业执照上的文字信息（企业全称、信用代码、注册资本、地址）建议同时填入「企业基础档案」，这样正文填表和附原件扫描图双管齐下。"),
        ("bank_permit", ("开户许可证", "基本户信息", "基本存款账户", "银行开户"), "开户行名称与基本户账号建议同步录入「企业基础档案」，方便退还保证金说明等表单自动填充。"),
        ("iso_9001", ("iso9001", "iso 9001", "质量管理体系"), "建议同步填写证书编号与有效期截止日，导出前系统会自动校验是否过期，并在商务资信表汇总引用。"),
        ("iso_14001", ("iso14001", "iso 14001", "环境管理体系"), "填写有效期截止日后，系统可在到期前 30 天预警，已过期则在导出时强制拦截防废标。"),
        ("iso_45001", ("iso45001", "iso 45001", "职业健康安全", "ohsas"), "填写有效期截止日后，导出前可自动体检有效期状态。"),
        ("iso_27001", ("iso27001", "iso 27001", "信息安全管理体系"), "填写有效期截止日后，导出前可自动体检有效期状态。"),
        ("iso_20000", ("iso20000", "iso 20000", "it服务管理", "信息技术服务管理"), "填写有效期截止日后，导出前可自动体检有效期状态。"),
        ("cmmi", ("cmmi", "软件能力成熟度"), "可填写认证等级与有效期，正文通过 [[证照:cmmi]] 自动贴入证书原件。"),
        ("credit_report", ("信用中国", "信用记录", "无重大违法", "失信被执行人", "政府采购网截图", "信用查询"), "信用截图具有强时效性（通常要求投标前近 30 天内查询），建议设置合理有效期截止日以防误用过期截图。"),
        ("audit_report", ("审计报告", "财务审计", "资产负债表", "利润表", "现金流量表", "财务报表"), "双轨建议：财务审计报告原件请勿传「参考文档库」（既有财务隐私风险且扫描件无法提取文字）；请上传至「资质证照库 → 财务审计报告 / 关键页」（单份最高 80 页，也支持上传时按页码范围如 1-8,38-40 截取关键页），仅本地保密保存、不入向量库、导出自动加防盗水印。如需 AI 写商务响应，可另整理脱敏后的近三年营收/净资产汇总文字台账放入参考文档库。"),
        ("tax_social_proof", ("完税证明", "纳税证明", "税收证明", "社保证明", "社保缴纳", "社会保障资金"), "建议填好有效期并按季度更新，导出前系统自动提示是否过期。"),
        ("qualification_cert", ("资质证书", "高新技术企业", "高企证书", "软件著作权", "软著", "专利证书", "安防资质", "施工资质", "涉密", "等级保护", "cs1", "cs2", "cs3", "cs4", "itss", "体系认证", "iso证书", "iso认证", "检测报告"), "双轨建议：证照扫描件上传证照原件库用于正文高清贴图；若有多项资质需要 AI 在写标书时自动检索匹配，可额外维护一份纯文字《企业资质清单台账》放入知识库。"),
    ]
    for slot_key, keywords, dual_tip in cert_rules:
        if any(kw in probe_low for kw in keywords):
            # 针对超大文件给予特别提醒，同时按槽位默认敏感级别区分隐私提示
            size_note = ""
            if size_mb is not None and size_mb > 50:
                size_note = f"（检测到文件约 {size_mb:.1f}MB，超过单份证照 50MB 上限，请先压缩或拆分后再上传）"
            is_slot_sensitive = bool(STANDARD_SLOT_MAP.get(slot_key, {}).get("is_sensitive"))
            risk_lv = "warning" if size_note else ("sensitive_local" if is_slot_sensitive else "safe")
            privacy_desc = (
                "属于企业敏感财务/身份原件，系统严格本地隔离保存、永不入 ChromaDB、永不发往外部 LLM，团队模式下默认限制无权成员预览，导出自动叠加「仅供本项目投标使用，他用无效」动态水印。"
                if is_slot_sensitive
                else "仅存储于本地证照库目录，支持设置有效期防过期废标，并可在导出时自动叠加「仅供本项目投标使用，他用无效」动态水印。"
            )
            return _build_item(
                target_zone="company_assets",
                slot_key=slot_key,
                risk_level=risk_lv,
                ocr_embedding=f"证书/证明扫描件属于图片或影像 PDF，直接向量化检索效果差且浪费 Token；存入「资质证照库」不走 Embedding，支持按页码范围截取关键页，导出 Word 时通过 [[证照:{slot_key}]] 高清原样嵌入。{size_note}",
                privacy=privacy_desc,
                dark_bid="选择「技术标暗标」导出时系统自动屏蔽所有企业证照原件，0 张图片写入暗标。",
                dual_track_tip=dual_tip,
            )

    # ── 5. 单项目专属文件 -> project_supplement ────────────────────────
    if any(kw in probe_low for kw in ("招标文件", "采购文件", "磋商文件", "询价文件", "比选文件", "补遗", "答疑", "澄清文件", "更正公告", "招标公告")):
        return _build_item(
            target_zone="project_supplement",
            risk_level="safe",
            is_tender_doc=True,
            ocr_embedding="本次项目的招标文件/补遗通知属于单项目输入源，应直接上传至当前项目的「招标解读」进行结构化解析（提取评分矩阵、★/▲ 实质性条款与废标项），切勿混入全局企业知识库污染其他项目。",
            privacy="按项目隔离归档，仅服务于当前投标项目解读、大纲与正文对齐。",
            dark_bid="招标解读会自动识别暗标格式要求，在导出阶段联动暗标防废标保护。",
            dual_track_tip="若为招标补遗/澄清通知，可一并在「招标解读」或对应章节补充素材中体现变更条款。",
        )

    if any(kw in probe_low for kw in ("单项目", "本项目专属", "驻场名单", "临时补充", "项目定制", "特定参数", "补充素材", "勘察记录", "现场踏勘", "定制承诺")):
        return _build_item(
            target_zone="project_supplement",
            risk_level="safe",
            is_tender_doc=False,
            ocr_embedding="仅适用于当前单个项目的临时参数、踏勘记录或驻场人员安排，无需写入全局知识库（避免污染后续其他项目的 RAG 检索），直接在正文生成页的「章节补充素材」抽屉输入即可。",
            privacy="仅保存在当前项目配置中，不会跨项目扩散；若含人员身份证号，请勿输入到补充素材，改用脱敏岗位资历描述。",
            dark_bid="如本项目为技术标暗标，补充素材中也请避免出现公司名称与真实人名。",
            dual_track_tip="若该材料后续会在多个项目中反复使用（如通用产品方案），请改存入「企业知识库」。",
        )

    # ── 6. 企业知识库 RAG 文档 -> knowledge_base ───────────────────────
    kb_rules: list[tuple[str, tuple[str, ...], str | None]] = [
        ("历史中标标书库", ("历史标书", "过往标书", "中标标书", "历史技术标", "优秀标书", "投标范本", "历史方案"), "建议先删除历史标书中的敏感报价底价与无关甲方机密后再入库；高价值技术架构与实施方案段落能显著提升 AI 写作质量。"),
        ("产品与技术方案库", ("白皮书", "产品手册", "技术方案", "架构文档", "产品介绍", "规格书", "技术说明书", "功能清单", "产品资料", "用户手册", "方案ppt"), "纯文字/可编辑 Word、Markdown 或文字版 PDF 切块与向量化效果最佳；如产品手册是纯扫描图片 PDF，建议先导出文字版再入库。"),
        ("企业业绩与团队台账库", ("业绩台账", "业绩表", "合同台账", "同类业绩", "案例库", "成功案例", "人员简历", "项目经理简历", "团队简介", "人员台账", "资质清单", "资质台账"), "请确保入库的业绩/人员台账已剔除员工身份证号、手机号与薪资等敏感 PII；合同原件/中标通知书扫描页若需贴图，可另存证照原件库 `other_cert` 或 `qualification_cert`。"),
        ("运维与标准规范库", ("运维方案", "售后方案", "sla", "应急预案", "培训方案", "质量管理制度", "安全规范", "行业标准", "实施方法论", "sop"), None),
    ]
    for kb_name, keywords, dual_tip in kb_rules:
        if any(kw in probe_low for kw in keywords):
            scan_warn = (
                "注意：检测到该文件可能是扫描件或图片格式，知识库 RAG 仅擅长检索可提取文本；建议优先上传 Word/文字版 PDF。"
                if is_scan_or_img and ext in (".png", ".jpg", ".jpeg", ".webp")
                else "适合上传至企业知识库进行分段切块与 Embedding 向量化，撰写标书正文时系统会自动按章节语义召回参考。"
            )
            return _build_item(
                target_zone="knowledge_base",
                recommended_kb_name=kb_name,
                risk_level="warning" if (is_scan_or_img and ext in (".png", ".jpg", ".jpeg", ".webp")) else "safe",
                ocr_embedding=scan_warn,
                privacy="知识库片段会在生成正文时发送给 LLM 作为参考上下文，入库前请确认不含身份证号、底价成本或未脱敏敏感个人数据。",
                dark_bid="撰写技术标暗标时，系统会在提示词中要求 AI 隐去公司名称并仅复用通用技术方案与指标。",
                dual_track_tip=dual_tip,
            )

    # ── 7. 兜底按扩展名与是否扫描件智能推断 ─────────────────────────────
    if is_scan_or_img or ext in (".png", ".jpg", ".jpeg", ".webp"):
        return _build_item(
            target_zone="company_assets",
            slot_key="other_cert",
            risk_level="safe",
            ocr_embedding="图片或扫描件不适合直接做向量化检索；建议上传至「企业证照原件库（其他证照原件）」或具体对应的标准证照槽位，导出 Word 时按 [[证照:<slot_key>]] 清晰贴图。",
            privacy="仅保存在本地证照库目录，不入 ChromaDB、不外发 LLM，并支持导出时动态添加防盗水印。",
            dark_bid="技术标暗标导出会自动屏蔽所有证照原件贴图。",
            dual_track_tip="若该图片其实是产品架构图/业务流程图，建议在「正文生成」对应章节绑定章节配图；若是文字型资料，请转存 Word/文字 PDF 后上传「企业知识库」。",
        )

    if ext in (".docx", ".doc", ".md", ".txt", ".pptx", ".xlsx", ".csv", ".pdf"):
        return _build_item(
            target_zone="knowledge_base",
            recommended_kb_name="企业综合文档知识库",
            risk_level="safe",
            ocr_embedding="可解析的办公文档/文字 PDF 适合上传至「企业知识库」进行文本切块与向量索引，供多项目标书撰写时自动语义召回。",
            privacy="入库前请核查文档内是否包含员工身份证号、内部底价或未脱敏敏感数据；如有请先脱敏。",
            dark_bid="暗标项目中系统将自动禁止注入企业名称与证照，但仍建议知识库文档尽量聚焦通用技术与履约能力。",
            dual_track_tip="若该 PDF 是纯扫描证照或财务审计报告，请改传「资质证照库」（支持按页码范围截取关键页，审计报告单份最高 80 页），以获得高清原件贴图、本地隐私隔离与防盗水印。",
        )

    # 默认兜底建议
    return _build_item(
        target_zone="knowledge_base",
        recommended_kb_name="企业综合文档知识库",
        risk_level="safe",
        ocr_embedding="若为可复用的文字型方案/产品资料/脱敏台账，请上传至「企业知识库」参与 RAG 语义检索；若为盖章证照扫描件，请改放「企业证照原件库」。",
        privacy="凡涉及法人/股东身份证号、银行账号、底价成本的资料，严禁上传知识库，请分别存入「企业基础档案本地敏感区」或离线保管。",
        dark_bid="暗标项目自动阻断企业档案与证照贴图，知识库召回时亦需避免暴露企业标识。",
        dual_track_tip="你也可以补充具体文件名或材质类型（例如「XX证书扫描件」「XX产品白皮书 Word」），我会给出更精确的槽位与跳转入口。",
    )


def advise_placement_rules(
    *,
    query: str = "",
    filename: str = "",
    file_ext: str = "",
    file_size: int | None = None,
    is_scanned_hint: bool | None = None,
) -> dict[str, Any]:
    """纯本地确定性规则归类（零网络延迟，未配置 LLM 时开箱即用）。"""
    q = (query or "").strip()
    fname = (filename or "").strip()
    ext = _normalize_ext(fname, file_ext)

    if not q and not fname:
        raise ValueError("请输入你想归类的文件描述，或选择一个本地文件进行检测")

    subjects = _split_multi_subjects(q) if q else [fname]
    items: list[dict[str, Any]] = []
    for idx, subj in enumerate(subjects):
        # 单文件场景透传完整文件元信息；多条目问答仅首个或命中文件名的条目带入文件扩展名
        use_fname = fname if (len(subjects) == 1 or (fname and fname in subj)) else ""
        use_ext = ext if len(subjects) == 1 else (ext if use_fname else "")
        use_size = file_size if len(subjects) == 1 else (file_size if use_fname else None)
        item = _classify_single_subject(
            subj,
            filename=use_fname,
            file_ext=use_ext,
            file_size=use_size,
            is_scanned_hint=is_scanned_hint if len(subjects) == 1 else None,
        )
        items.append(item)

    if len(items) == 1:
        it = items[0]
        if it["target_zone"] == "forbidden_or_redact":
            summary = f"「{it['subject']}」属于高敏禁传资料，建议：{it['target_label']}。"
        elif it["target_zone"] == "company_assets" and it["slot_label"]:
            summary = f"建议将「{it['subject']}」上传至「{it['target_label']} → {it['slot_label']}（{it['slot_key']}）」。"
        elif it["target_zone"] == "knowledge_base" and it["recommended_kb_name"]:
            summary = f"建议将「{it['subject']}」上传至「{it['target_label']} → {it['recommended_kb_name']}」。"
        else:
            summary = f"建议将「{it['subject']}」归类至「{it['target_label']}」。"
    else:
        zone_counts: dict[str, int] = {}
        for it in items:
            lbl = it["target_label"]
            zone_counts[lbl] = zone_counts.get(lbl, 0) + 1
        dist_text = "、".join(f"{lbl} {cnt} 项" for lbl, cnt in zone_counts.items())
        summary = f"已为你拆解 {len(items)} 项资料的归类建议：{dist_text}。"

    return {
        "success": True,
        "engine_mode": "rule",
        "llm_used": False,
        "summary": summary,
        "items": items,
    }


def _merge_llm_verdict(
    llm_raw: dict[str, Any],
    rule_result: dict[str, Any],
) -> dict[str, Any] | None:
    """严格校验 LLM 返回的 JSON 结构，并强制在后端确定性重算所有 action_route。"""
    if not isinstance(llm_raw, dict):
        return None
    raw_items = llm_raw.get("items")
    if not isinstance(raw_items, list) or not raw_items:
        return None

    rule_items = rule_result.get("items") or []
    validated_items: list[dict[str, Any]] = []

    for idx, raw_item in enumerate(raw_items[:12]):
        if not isinstance(raw_item, dict):
            continue
        fallback = rule_items[idx] if idx < len(rule_items) else (rule_items[0] if rule_items else None)
        zone = str(raw_item.get("target_zone") or "").strip()
        if zone not in VALID_TARGET_ZONES:
            if fallback:
                validated_items.append(fallback)
            continue

        # 安全保护：如果规则引擎已经判为 forbidden_or_redact，绝不允许 LLM 降级为可上传区域
        if fallback and fallback.get("target_zone") == "forbidden_or_redact" and zone != "forbidden_or_redact":
            zone = "forbidden_or_redact"

        slot_key: str | None = None
        if zone == "company_assets":
            cand_slot = str(raw_item.get("slot_key") or "").strip().lower()
            if cand_slot and is_valid_slot_key(cand_slot):
                slot_key = cand_slot
            elif fallback and fallback.get("slot_key"):
                slot_key = str(fallback["slot_key"])
            else:
                slot_key = "other_cert"

        kb_name: str | None = None
        if zone == "knowledge_base":
            cand_kb = str(raw_item.get("recommended_kb_name") or "").strip()
            kb_name = cand_kb or (fallback.get("recommended_kb_name") if fallback else None) or "企业综合文档知识库"

        risk = str(raw_item.get("risk_level") or "").strip()
        if risk not in VALID_RISK_LEVELS:
            risk = fallback["risk_level"] if fallback else ("forbidden" if zone == "forbidden_or_redact" else "safe")
        if zone == "forbidden_or_redact":
            risk = "forbidden"
        elif zone == "company_assets" and slot_key and STANDARD_SLOT_MAP.get(slot_key, {}).get("is_sensitive"):
            risk = "sensitive_local"

        sens_profile = bool(raw_item.get("sensitive_profile")) or (
            zone == "company_profile" and risk == "sensitive_local"
        )
        is_tender = bool(raw_item.get("is_tender_doc")) or (
            fallback is not None and fallback.get("action_route") == "/interpret"
        )
        action_label, action_route = compute_action_route(
            target_zone=zone,
            slot_key=slot_key,
            recommended_kb_name=kb_name,
            sensitive_profile=sens_profile,
            is_tender_doc=is_tender,
        )

        raw_reasons = raw_item.get("reasons") if isinstance(raw_item.get("reasons"), dict) else {}
        fb_reasons = fallback.get("reasons", {}) if fallback else {}
        reasons = {
            "ocr_embedding": str(raw_reasons.get("ocr_embedding") or fb_reasons.get("ocr_embedding") or "").strip(),
            "privacy": str(raw_reasons.get("privacy") or fb_reasons.get("privacy") or "").strip(),
            "dark_bid": str(raw_reasons.get("dark_bid") or fb_reasons.get("dark_bid") or "").strip(),
        }

        target_label = TARGET_ZONE_LABELS[zone]
        if zone == "company_profile" and sens_profile:
            target_label = "企业基础档案（本地敏感专区）"
        elif zone == "project_supplement" and is_tender:
            target_label = "单项目招标文件解读"

        subject = str(raw_item.get("subject") or (fallback["subject"] if fallback else "待归类文件")).strip()
        dual_tip = raw_item.get("dual_track_tip")
        dual_tip_str = str(dual_tip).strip() if dual_tip else (fallback.get("dual_track_tip") if fallback else None)

        validated_items.append({
            "subject": subject,
            "target_zone": zone,
            "target_label": target_label,
            "slot_key": slot_key,
            "slot_label": get_slot_label(slot_key) if slot_key else None,
            "recommended_kb_name": kb_name,
            "risk_level": risk,
            "reasons": reasons,
            "dual_track_tip": dual_tip_str,
            "action_label": action_label,
            "action_route": action_route,
        })

    if not validated_items:
        return None

    summary = str(llm_raw.get("summary") or rule_result.get("summary") or "").strip()
    return {
        "success": True,
        "engine_mode": "hybrid_llm",
        "llm_used": True,
        "summary": summary,
        "items": validated_items,
    }


async def advise_placement(
    *,
    query: str = "",
    filename: str = "",
    file_ext: str = "",
    file_size: int | None = None,
    is_scanned_hint: bool | None = None,
    use_llm: bool = True,
    llm_timeout: float = 10.0,
) -> dict[str, Any]:
    """混合式文件归类顾问：优先毫秒级规则判定，若已配置 LLM 且 use_llm=True 则脱敏后调用增强解释。"""
    rule_result = advise_placement_rules(
        query=query,
        filename=filename,
        file_ext=file_ext,
        file_size=file_size,
        is_scanned_hint=is_scanned_hint,
    )

    if not use_llm:
        return rule_result

    try:
        from services.model_hub import resolve_capability

        llm_cfg = resolve_capability("llm")
        if not getattr(llm_cfg, "configured", False):
            return rule_result
    except Exception:
        return rule_result

    # 强制脱敏后再发给外部 LLM，绝不外发原始文件字节或任何 PII
    safe_query = redact_pii_for_llm(query)
    safe_filename = redact_pii_for_llm(filename)
    ext = _normalize_ext(safe_filename, file_ext)

    allowed_slots_str = ", ".join(STANDARD_SLOT_MAP.keys())
    system_prompt = (
        "你是 BidMaster-Pro 招投标资料归类顾问。请根据用户问题与文件元信息（不含文件内容）给出精准的归类裁决与专业解释。\n"
        "允许的 target_zone 仅限以下 5 种：\n"
        "1. company_profile：企业结构化档案（如公司名/信用代码/开户行/法人及股东名单等精确文本）\n"
        "2. company_assets：资质证照库（营业执照/身份证扫描件/ISO/资质/审计报告等图片或扫描PDF，常规≤20页、审计报告≤80页且支持按页码范围截取，严格本地保密），slot_key 必须从以下选择："
        f"[{allowed_slots_str}]\n"
        "3. knowledge_base：企业 RAG 知识库（可检索的历史标书/产品白皮书/技术方案/脱敏文字台账）\n"
        "4. project_supplement：单项目招标/补遗文件（is_tender_doc=true）或仅单项目临时补充素材（is_tender_doc=false）\n"
        "5. forbidden_or_redact：严禁入库或必须先脱敏（底价成本表、透明底电子公章、CA私钥、含全员身份证/薪资花名册）\n"
        "严格返回 JSON："
        '{"summary":"一句话总览","items":[{"subject":"对象名","target_zone":"...","slot_key":null,"recommended_kb_name":null,'
        '"risk_level":"safe|sensitive_local|warning|forbidden","sensitive_profile":false,"is_tender_doc":false,'
        '"reasons":{"ocr_embedding":"...","privacy":"...","dark_bid":"..."},"dual_track_tip":null}]}'
    )
    user_payload = {
        "query": safe_query,
        "filename": safe_filename,
        "file_ext": ext,
        "file_size_bytes": file_size,
        "is_scanned_hint": is_scanned_hint,
        "rule_baseline": [
            {
                "subject": redact_pii_for_llm(str(it.get("subject") or "")),
                "target_zone": it["target_zone"],
                "slot_key": it["slot_key"],
                "recommended_kb_name": it["recommended_kb_name"],
                "risk_level": it["risk_level"],
            }
            for it in rule_result["items"]
        ],
    }
    safe_user_content = redact_pii_for_llm(json.dumps(user_payload, ensure_ascii=False))

    try:
        from services.llm_factory import get_llm_gateway

        gateway = get_llm_gateway()
        llm_raw = await asyncio.wait_for(
            gateway.collect_json(
                messages=[
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": safe_user_content},
                ],
                temperature=0.1,
                max_tokens=1500,
            ),
            timeout=llm_timeout,
        )
        merged = _merge_llm_verdict(llm_raw, rule_result)
        if merged is not None:
            return merged
    except Exception as exc:
        logger.warning("[PlacementAdvisor] LLM 增强失败或超时，自动回退本地规则引擎: %s", exc)

    return rule_result
