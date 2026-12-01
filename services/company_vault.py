"""企业档案、证照原件库、占位符解析、脱敏边界与导出前检核心服务。

隐私与安全铁律：
1. 任何企业档案或证照图片绝不写入 ChromaDB / Embedding 向量库。
2. `build_llm_safe_company_context` 采用严格白名单：绝不读取或输出
   `legal_rep_id_no`、`authorized_rep_id_no`、`shareholders`、`bank_account`
   及任何 `is_sensitive=True` 证照的 `cert_no` / `notes`。
3. 磁盘读写与删除强制校验 `resolved.relative_to(assets_root)`，杜绝路径穿越。
4. PDF 转页面图片严格使用 `import pymupdf`（绝不使用 `import fitz`）。
"""
from __future__ import annotations

import io
import logging
import re
import shutil
from datetime import date, datetime
from pathlib import Path
from typing import Any

from PIL import Image, ImageOps
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from core.settings import get_settings
from services.models import CompanyAsset, CompanyProfile

logger = logging.getLogger(__name__)

# ── 文件上传与渲染硬限制 ──────────────────────────────────────────────
MAX_ASSET_FILE_BYTES = 50 * 1024 * 1024  # 50MB
MAX_ASSET_IMAGE_SIDE = 2400
MAX_ASSET_PDF_PAGES = 20
MAX_MULTI_PAGE_ASSET_PDF_PAGES = 40
MAX_AUDIT_ASSET_PDF_PAGES = 80
PDF_RENDER_DPI = 200
LONG_PDF_RENDER_DPI = 150
LONG_PDF_MAX_IMAGE_SIDE = 1800
ALLOWED_ASSET_EXTENSIONS: frozenset[str] = frozenset({".png", ".jpg", ".jpeg", ".webp", ".pdf"})
CUSTOM_SLOT_KEY_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{1,63}$")

SLOT_PDF_PAGE_LIMITS: dict[str, int] = {
    "audit_report": MAX_AUDIT_ASSET_PDF_PAGES,
    "qualification_cert": MAX_MULTI_PAGE_ASSET_PDF_PAGES,
    "tax_social_proof": MAX_MULTI_PAGE_ASSET_PDF_PAGES,
    "other_cert": MAX_MULTI_PAGE_ASSET_PDF_PAGES,
}


def get_max_pdf_pages_for_slot(slot_key: str | None) -> int:
    """按证照槽位返回单份 PDF 最大允许渲染页数（审计报告最高 80 页，常规证照 20 页）。"""
    key = (slot_key or "").strip().lower()
    return SLOT_PDF_PAGE_LIMITS.get(key, MAX_ASSET_PDF_PAGES)


def parse_pdf_page_range(page_range: str | None, total_pages: int) -> list[int]:
    """解析用户输入的 1-based PDF 页码范围（如 '1-8,38-40'），返回去重保序的页码列表。

    - 留空时默认返回全部页面 `[1..total_pages]`；
    - 兼容中文逗号/顿号/分号与波浪号/长短横线；
    - 非法语法、倒序区间或超出总页数时抛出友好中文 ValueError。
    """
    if total_pages <= 0:
        raise ValueError("PDF 文件不包含有效页面，请检查后重新上传")

    raw = (page_range or "").strip()
    if not raw:
        return list(range(1, total_pages + 1))

    normalized = (
        raw.replace("，", ",")
        .replace("、", ",")
        .replace("；", ",")
        .replace(";", ",")
        .replace("～", "-")
        .replace("~", "-")
        .replace("—", "-")
        .replace("–", "-")
        .replace("至", "-")
    )
    tokens = [tok.strip() for tok in normalized.split(",") if tok.strip()]
    if not tokens:
        return list(range(1, total_pages + 1))

    selected: list[int] = []
    seen: set[int] = set()
    for tok in tokens:
        if "-" in tok:
            parts = [p.strip() for p in tok.split("-")]
            if len(parts) != 2 or not parts[0].isdigit() or not parts[1].isdigit():
                raise ValueError(
                    f"页码范围格式无效（「{tok}」），请按如 1-8 或 1-6,38-40 的格式填写"
                )
            start, end = int(parts[0]), int(parts[1])
            if start < 1 or end < 1:
                raise ValueError(f"页码必须从 1 开始（「{tok}」无效）")
            if start > end:
                raise ValueError(f"页码区间起始页不能大于结束页（「{tok}」无效）")
            if end > total_pages:
                raise ValueError(
                    f"页码范围「{tok}」超出该 PDF 总页数（共 {total_pages} 页），请核对后重试"
                )
            for pno in range(start, end + 1):
                if pno not in seen:
                    seen.add(pno)
                    selected.append(pno)
        else:
            if not tok.isdigit():
                raise ValueError(
                    f"页码格式无效（「{tok}」），请按如 1-8 或 1-6,38-40 的格式填写"
                )
            pno = int(tok)
            if pno < 1 or pno > total_pages:
                raise ValueError(
                    f"页码 {pno} 超出该 PDF 总页数（共 {total_pages} 页），请核对后重试"
                )
            if pno not in seen:
                seen.add(pno)
                selected.append(pno)

    if not selected:
        raise ValueError("未解析到有效页码，请留空上传全本或填写如 1-8,38-40")
    return selected

# ── 标准证照槽位定义（前后端共用元数据） ───────────────────────────────
STANDARD_ASSET_SLOTS: list[dict[str, Any]] = [
    {
        "slot_key": "business_license",
        "label": "营业执照",
        "category": "basic",
        "is_sensitive": False,
        "multi_allowed": False,
        "description": "企业法人营业执照（副本）原件彩色扫描件或高清照片",
        "placeholder": "[[证照:business_license]]",
    },
    {
        "slot_key": "bank_permit",
        "label": "开户许可证/基本户信息",
        "category": "basic",
        "is_sensitive": False,
        "multi_allowed": False,
        "description": "银行开户许可证或基本存款账户信息表原件扫描件",
        "placeholder": "[[证照:bank_permit]]",
    },
    {
        "slot_key": "legal_rep_id_front",
        "label": "法人身份证人像面",
        "category": "identity",
        "is_sensitive": True,
        "multi_allowed": False,
        "description": "法定代表人身份证人像面（严格本地保存，不入向量库/LLM）",
        "placeholder": "[[证照:legal_rep_id_front]]",
    },
    {
        "slot_key": "legal_rep_id_back",
        "label": "法人身份证国徽面",
        "category": "identity",
        "is_sensitive": True,
        "multi_allowed": False,
        "description": "法定代表人身份证国徽面（严格本地保存，导出可与人像面自动同页配对）",
        "placeholder": "[[证照:legal_rep_id_back]]",
    },
    {
        "slot_key": "authorized_rep_id_front",
        "label": "授权代表身份证人像面",
        "category": "identity",
        "is_sensitive": True,
        "multi_allowed": False,
        "description": "常用委托代理人/授权代表身份证人像面（严格本地保存）",
        "placeholder": "[[证照:authorized_rep_id_front]]",
    },
    {
        "slot_key": "authorized_rep_id_back",
        "label": "授权代表身份证国徽面",
        "category": "identity",
        "is_sensitive": True,
        "multi_allowed": False,
        "description": "常用委托代理人/授权代表身份证国徽面（严格本地保存）",
        "placeholder": "[[证照:authorized_rep_id_back]]",
    },
    {
        "slot_key": "shareholder_id",
        "label": "股东身份证/主体资格证明",
        "category": "identity",
        "is_sensitive": True,
        "multi_allowed": True,
        "description": "股东身份证正反面或法人股东营业执照扫描件（支持多份上传，严格本地保存）",
        "placeholder": "[[证照:shareholder_id]]",
    },
    {
        "slot_key": "iso_9001",
        "label": "ISO9001 质量管理体系认证",
        "category": "cert",
        "is_sensitive": False,
        "multi_allowed": False,
        "description": "ISO 9001 质量管理体系认证证书原件",
        "placeholder": "[[证照:iso_9001]]",
    },
    {
        "slot_key": "iso_14001",
        "label": "ISO14001 环境管理体系认证",
        "category": "cert",
        "is_sensitive": False,
        "multi_allowed": False,
        "description": "ISO 14001 环境管理体系认证证书原件",
        "placeholder": "[[证照:iso_14001]]",
    },
    {
        "slot_key": "iso_45001",
        "label": "ISO45001 职业健康安全认证",
        "category": "cert",
        "is_sensitive": False,
        "multi_allowed": False,
        "description": "ISO 45001 职业健康安全管理体系认证证书原件",
        "placeholder": "[[证照:iso_45001]]",
    },
    {
        "slot_key": "iso_27001",
        "label": "ISO27001 信息安全管理认证",
        "category": "cert",
        "is_sensitive": False,
        "multi_allowed": False,
        "description": "ISO/IEC 27001 信息安全管理体系认证证书原件",
        "placeholder": "[[证照:iso_27001]]",
    },
    {
        "slot_key": "iso_20000",
        "label": "ISO20000 IT服务管理认证",
        "category": "cert",
        "is_sensitive": False,
        "multi_allowed": False,
        "description": "ISO/IEC 20000 信息技术服务管理体系认证证书原件",
        "placeholder": "[[证照:iso_20000]]",
    },
    {
        "slot_key": "cmmi",
        "label": "CMMI 能力成熟度认证",
        "category": "cert",
        "is_sensitive": False,
        "multi_allowed": False,
        "description": "CMMI 3/5 级软件能力成熟度认证证书原件",
        "placeholder": "[[证照:cmmi]]",
    },
    {
        "slot_key": "qualification_cert",
        "label": "行业资质证书",
        "category": "cert",
        "is_sensitive": False,
        "multi_allowed": True,
        "description": "高新技术企业、信息系统建设和服务能力(CS)、安防/施工/涉密/软件著作权等资质原件",
        "placeholder": "[[证照:qualification_cert]]",
    },
    {
        "slot_key": "credit_report",
        "label": "信用记录截图",
        "category": "finance",
        "is_sensitive": False,
        "multi_allowed": True,
        "description": "信用中国、中国政府采购网无重大违法失信记录查询截图",
        "placeholder": "[[证照:credit_report]]",
    },
    {
        "slot_key": "audit_report",
        "label": "财务审计报告 / 关键页",
        "category": "finance",
        "is_sensitive": True,
        "multi_allowed": True,
        "description": "近三年财务审计报告完整版或关键盖章页（审计意见、三表、注会证；单份最高 80 页，支持按页码范围截取，严格本地保密保存）",
        "placeholder": "[[证照:audit_report]]",
    },
    {
        "slot_key": "tax_social_proof",
        "label": "完税社保证明",
        "category": "finance",
        "is_sensitive": False,
        "multi_allowed": True,
        "description": "近半年依法缴纳税收和社会保障资金的证明材料",
        "placeholder": "[[证照:tax_social_proof]]",
    },
    {
        "slot_key": "other_cert",
        "label": "其他证照原件",
        "category": "cert",
        "is_sensitive": False,
        "multi_allowed": True,
        "description": "其他需在标书中原样贴图的企业证照或证明扫描件",
        "placeholder": "[[证照:other_cert]]",
    },
]

for _slot_item in STANDARD_ASSET_SLOTS:
    _slot_item["max_pdf_pages"] = get_max_pdf_pages_for_slot(_slot_item["slot_key"])

STANDARD_SLOT_MAP: dict[str, dict[str, Any]] = {
    s["slot_key"]: s for s in STANDARD_ASSET_SLOTS
}

COMPOSITE_CERT_ALIASES: dict[str, tuple[tuple[str, str], str]] = {
    "legal_rep_id_card": (
        ("legal_rep_id_front", "legal_rep_id_back"),
        "法定代表人身份证（正反面）",
    ),
    "authorized_rep_id_card": (
        ("authorized_rep_id_front", "authorized_rep_id_back"),
        "授权代表身份证（正反面）",
    ),
}

# ── 确定性文本/表格占位符定义 ─────────────────────────────────────────
PLACEHOLDER_SPECS: list[dict[str, Any]] = [
    {"placeholder": "{{company.name}}", "key": "company.name", "field": "name", "label": "企业全称", "category": "basic", "is_sensitive": False},
    {"placeholder": "{{company.short_name}}", "key": "company.short_name", "field": "short_name", "label": "企业简称", "category": "basic", "is_sensitive": False},
    {"placeholder": "{{company.credit_code}}", "key": "company.credit_code", "field": "credit_code", "label": "统一社会信用代码", "category": "basic", "is_sensitive": False},
    {"placeholder": "{{company.registered_capital}}", "key": "company.registered_capital", "field": "registered_capital", "label": "注册资本", "category": "basic", "is_sensitive": False},
    {"placeholder": "{{company.established_date}}", "key": "company.established_date", "field": "established_date", "label": "成立日期", "category": "basic", "is_sensitive": False},
    {"placeholder": "{{company.company_type}}", "key": "company.company_type", "field": "company_type", "label": "企业类型", "category": "basic", "is_sensitive": False},
    {"placeholder": "{{company.address}}", "key": "company.address", "field": "registered_address", "label": "注册地址", "category": "basic", "is_sensitive": False, "aliases": ["{{company.registered_address}}"]},
    {"placeholder": "{{company.business_scope}}", "key": "company.business_scope", "field": "business_scope", "label": "经营范围", "category": "basic", "is_sensitive": False},
    {"placeholder": "{{company.phone}}", "key": "company.phone", "field": "phone", "label": "企业联系电话", "category": "contact", "is_sensitive": False},
    {"placeholder": "{{company.email}}", "key": "company.email", "field": "email", "label": "企业电子邮箱", "category": "contact", "is_sensitive": False},
    {"placeholder": "{{company.website}}", "key": "company.website", "field": "website", "label": "企业官网", "category": "contact", "is_sensitive": False},
    {"placeholder": "{{company.postal_code}}", "key": "company.postal_code", "field": "postal_code", "label": "邮政编码", "category": "contact", "is_sensitive": False},
    {"placeholder": "{{company.bank_name}}", "key": "company.bank_name", "field": "bank_name", "label": "开户银行", "category": "bank", "is_sensitive": False},
    {"placeholder": "{{company.bank_account}}", "key": "company.bank_account", "field": "bank_account", "label": "基本户银行账号", "category": "bank", "is_sensitive": True},
    {"placeholder": "{{legal_rep.name}}", "key": "legal_rep.name", "field": "legal_rep_name", "label": "法定代表人姓名", "category": "rep", "is_sensitive": False},
    {"placeholder": "{{legal_rep.title}}", "key": "legal_rep.title", "field": "legal_rep_title", "label": "法定代表人职务", "category": "rep", "is_sensitive": False},
    {"placeholder": "{{legal_rep.phone}}", "key": "legal_rep.phone", "field": "legal_rep_phone", "label": "法定代表人电话", "category": "rep", "is_sensitive": False},
    {"placeholder": "{{authorized_rep.name}}", "key": "authorized_rep.name", "field": "authorized_rep_name", "label": "授权代表姓名", "category": "rep", "is_sensitive": False},
    {"placeholder": "{{authorized_rep.title}}", "key": "authorized_rep.title", "field": "authorized_rep_title", "label": "授权代表职务", "category": "rep", "is_sensitive": False},
    {"placeholder": "{{authorized_rep.phone}}", "key": "authorized_rep.phone", "field": "authorized_rep_phone", "label": "授权代表电话", "category": "rep", "is_sensitive": False},
    # 本地敏感专用占位符（永不发给外部 LLM，导出时本地替换）
    {"placeholder": "{{legal_rep.id_no}}", "key": "legal_rep.id_no", "field": "legal_rep_id_no", "label": "法定代表人身份证号", "category": "sensitive", "is_sensitive": True},
    {"placeholder": "{{authorized_rep.id_no}}", "key": "authorized_rep.id_no", "field": "authorized_rep_id_no", "label": "授权代表身份证号", "category": "sensitive", "is_sensitive": True},
    {"placeholder": "{{shareholders.table}}", "key": "shareholders.table", "field": "shareholders", "label": "股东名单及出资结构表", "category": "table", "is_sensitive": True},
]

_PLACEHOLDER_KEY_TO_SPEC: dict[str, dict[str, Any]] = {}
for _spec in PLACEHOLDER_SPECS:
    _PLACEHOLDER_KEY_TO_SPEC[_spec["key"]] = _spec
    for _alias in _spec.get("aliases") or []:
        _akey = _alias.strip("{}").strip()
        if _akey:
            _PLACEHOLDER_KEY_TO_SPEC[_akey] = _spec

# 匹配 {{company.xxx}} / {{legal_rep.xxx}} / {{authorized_rep.xxx}} / {{shareholders.table}}
COMPANY_PLACEHOLDER_RE = re.compile(
    r"\{\{\s*((?:company|legal_rep|authorized_rep|shareholders)\.[a-zA-Z0-9_.-]+)\s*\}\}"
)
# 匹配 [[证照:slot_key]] / [[证照:slot_key|图题注]] / [[证照:slot_key:关键词|图题注]]（兼容全角冒号/竖线）
CERT_PLACEHOLDER_RE = re.compile(
    r"\[\[证照\s*[:：]\s*([a-zA-Z0-9_-]+)(?:\s*[:：]\s*([^\]|｜]+?))?(?:\s*[|｜]\s*([^\]]+?))?\s*\]\]"
)

_EXPIRY_DATE_RE = re.compile(r"^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?$")
_PERMANENT_KEYWORDS = frozenset({"长期", "永久", "无固定期限", "长期有效", "permanent"})


def get_slot_spec(slot_key: str) -> dict[str, Any] | None:
    return STANDARD_SLOT_MAP.get((slot_key or "").strip().lower())


def get_slot_label(slot_key: str) -> str:
    key = (slot_key or "").strip().lower()
    if key in COMPOSITE_CERT_ALIASES:
        return COMPOSITE_CERT_ALIASES[key][1]
    spec = STANDARD_SLOT_MAP.get(key)
    if spec:
        return str(spec["label"])
    return key or "企业证照"


def is_valid_slot_key(slot_key: str) -> bool:
    key = (slot_key or "").strip().lower()
    if not key:
        return False
    if key in STANDARD_SLOT_MAP:
        return True
    return bool(CUSTOM_SLOT_KEY_RE.match(key))


def default_slot_is_sensitive(slot_key: str) -> bool:
    spec = get_slot_spec(slot_key)
    return bool(spec and spec.get("is_sensitive"))


def default_slot_multi_allowed(slot_key: str) -> bool:
    spec = get_slot_spec(slot_key)
    if spec:
        return bool(spec.get("multi_allowed"))
    return True


def normalize_expiry_str(
    raw: str | None,
    *,
    strict: bool = False,
    field_label: str = "有效期",
) -> str:
    """将日期字符串规范化为 YYYY-MM-DD 或空/长期。strict=True 时对非法格式或非法日期抛 ValueError。"""
    s = (raw or "").strip()
    if not s:
        return ""
    if s.lower() in _PERMANENT_KEYWORDS:
        return "长期"
    m = _EXPIRY_DATE_RE.match(s)
    if m:
        y, mo, d = int(m.group(1)), int(m.group(2)), int(m.group(3))
        try:
            return date(y, mo, d).strftime("%Y-%m-%d")
        except ValueError as exc:
            if strict:
                raise ValueError(
                    f"{field_label}日期无效（{s}），请输入有效的 YYYY-MM-DD 日期（如 2027-12-31）或留空/填写“长期”"
                ) from exc
            return s
    if strict:
        raise ValueError(
            f"{field_label}格式无效（{s}），请输入 YYYY-MM-DD（如 2027-12-31）或留空/填写“长期”"
        )
    return s


def compute_expiry_status(
    expires_at: str | None,
    *,
    today: date | None = None,
    soon_days: int = 30,
) -> tuple[str, int | None]:
    """计算证照有效期状态。

    Returns:
        (expiry_status, days_remaining)
        expiry_status: 'unset' | 'permanent' | 'valid' | 'expiring_soon' | 'expired'
        留空表示未填写有效期（'unset'），不等同于长期有效；长期需显式填写「长期」。
    """
    raw = (expires_at or "").strip()
    if not raw:
        return ("unset", None)
    if raw.lower() in _PERMANENT_KEYWORDS:
        return ("permanent", None)
    m = _EXPIRY_DATE_RE.match(raw)
    if not m:
        return ("permanent", None)
    try:
        exp_date = date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
    except ValueError:
        return ("permanent", None)
    ref_day = today or date.today()
    diff = (exp_date - ref_day).days
    if diff < 0:
        return ("expired", diff)
    if diff <= soon_days:
        return ("expiring_soon", diff)
    return ("valid", diff)


def mask_sensitive_value(val: str | None) -> str:
    """对身份证号、敏感证书号做局部打码（必定包含 '****' 供 PUT 回传保真识别）。"""
    s = str(val or "").strip()
    if not s:
        return ""
    if "****" in s:
        return s
    n = len(s)
    if n >= 10:
        return f"{s[:4]}{'*' * max(4, n - 8)}{s[-4:]}"
    if n >= 6:
        return f"{s[:2]}****{s[-2:]}"
    return "****"


def is_masked_placeholder(val: str | None) -> bool:
    return "****" in str(val or "")


def normalize_shareholders(raw: Any) -> list[dict[str, str]]:
    """规范化股东名单列表结构。"""
    if not isinstance(raw, list):
        return []
    cleaned: list[dict[str, str]] = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        name = str(item.get("name") or "").strip()
        if not name and not str(item.get("id_no") or "").strip():
            continue
        cleaned.append({
            "name": name,
            "shareholder_type": str(item.get("shareholder_type") or "自然人").strip() or "自然人",
            "id_no": str(item.get("id_no") or "").strip(),
            "ratio": str(item.get("ratio") or "").strip(),
            "capital": str(item.get("capital") or "").strip(),
        })
    return cleaned


def preserve_masked_shareholders(
    incoming: list[dict[str, str]],
    existing: list[dict[str, Any]] | None,
) -> list[dict[str, str]]:
    """当 PUT 提交的股东列表中 id_no 含有 '****' 打码串时，按名称或序号还原数据库真实值。"""
    old_list = normalize_shareholders(existing or [])
    old_by_name = {item["name"]: item["id_no"] for item in old_list if item["name"]}
    result: list[dict[str, str]] = []
    for idx, item in enumerate(incoming):
        row = dict(item)
        if is_masked_placeholder(row.get("id_no")):
            restored = ""
            if row["name"] and row["name"] in old_by_name:
                restored = old_by_name[row["name"]]
            elif idx < len(old_list):
                restored = old_list[idx]["id_no"]
            row["id_no"] = restored
        result.append(row)
    return result


# ── 磁盘路径安全与图片/PDF 摄入（严禁调用 Embedder/VectorStore） ───────

def get_assets_root(*, ensure: bool = False) -> Path:
    root = get_settings().get_company_assets_dir().resolve()
    if ensure:
        root.mkdir(parents=True, exist_ok=True)
    return root


def resolve_asset_path(rel_path: str) -> Path:
    """将相对路径解析为受控目录内的绝对路径，校验 relative_to 防路径穿越。"""
    raw = str(rel_path or "").strip()
    if not raw or "\x00" in raw:
        raise ValueError("非法证照文件路径")
    p = Path(raw)
    if p.is_absolute():
        raise ValueError("证照文件路径禁止使用绝对路径")
    root = get_assets_root(ensure=False)
    resolved = (root / p).resolve()
    try:
        resolved.relative_to(root)
    except ValueError as exc:
        raise ValueError("证照文件路径越界，已拒绝访问") from exc
    return resolved


def _safe_id_segment(val: str, label: str = "id") -> str:
    s = str(val or "").strip()
    if not s or "/" in s or "\\" in s or ".." in s or "\x00" in s or s in (".", ".."):
        raise ValueError(f"非法 {label}")
    return s


def delete_asset_files(profile_id: str, asset_id: str) -> None:
    """安全删除单个证照目录（严格校验位于 company_assets_dir 内部）。"""
    root = get_assets_root(ensure=False)
    pid = _safe_id_segment(profile_id, "profile_id")
    aid = _safe_id_segment(asset_id, "asset_id")
    target = (root / pid / aid).resolve()
    try:
        target.relative_to(root)
    except ValueError:
        logger.warning("拒绝越界删除证照目录: %s", target)
        return
    if target.exists() and target.is_dir():
        shutil.rmtree(target, ignore_errors=True)


def delete_profile_files(profile_id: str) -> None:
    """安全删除整套企业档案下的证照目录。"""
    root = get_assets_root(ensure=False)
    pid = _safe_id_segment(profile_id, "profile_id")
    target = (root / pid).resolve()
    try:
        target.relative_to(root)
    except ValueError:
        logger.warning("拒绝越界删除企业档案目录: %s", target)
        return
    if target.exists() and target.is_dir():
        shutil.rmtree(target, ignore_errors=True)


def ingest_asset_file_sync(
    raw_bytes: bytes,
    original_filename: str,
    profile_id: str,
    asset_id: str,
    assets_root: Path | None = None,
    *,
    slot_key: str = "",
    page_range: str | None = None,
) -> dict[str, Any]:
    """本地同步处理证照图片或扫描件 PDF，落盘原件与高清 PNG 页面图（永不向量化）。

    - 允许扩展名：.png / .jpg / .jpeg / .webp / .pdf，最大 50MB
    - 图片：EXIF 自动纠偏，仅在 max(w, h) > 2400 时等比缩放为 LANCZOS，保存 page_1.png
    - PDF：使用 `import pymupdf` 渲染所选页面（支持 `page_range` 如 `1-8,38-40` 直接截取关键页）；
      常规证照上限 20 页，多页资质/完税 40 页，财务审计报告支持最高 80 页；超过 20 页时自动采用
      150 DPI / 1800px 平衡清晰度与体积。
    """
    if not raw_bytes:
        raise ValueError("上传文件内容为空")
    if len(raw_bytes) > MAX_ASSET_FILE_BYTES:
        raise ValueError(f"证照文件超过大小限制（最大 {MAX_ASSET_FILE_BYTES // 1024 // 1024}MB）")

    safe_name = Path(original_filename or "certificate.png").name
    ext = Path(safe_name).suffix.lower()
    if ext not in ALLOWED_ASSET_EXTENSIONS:
        raise ValueError(
            f"不支持的证照文件格式 '{ext or '未知'}'，仅支持 PNG/JPG/JPEG/WEBP/PDF 原件"
        )

    root = (assets_root or get_assets_root(ensure=True)).resolve()
    root.mkdir(parents=True, exist_ok=True)
    pid = _safe_id_segment(profile_id, "profile_id")
    aid = _safe_id_segment(asset_id, "asset_id")
    asset_dir = (root / pid / aid).resolve()
    try:
        asset_dir.relative_to(root)
    except ValueError as exc:
        raise ValueError("非法证照落盘目录") from exc
    asset_dir.mkdir(parents=True, exist_ok=True)

    original_rel = f"{pid}/{aid}/original{ext}"
    original_abs = asset_dir / f"original{ext}"
    page_images: list[str] = []
    first_w = 0
    first_h = 0
    source_page_count = 1
    clean_page_range = (page_range or "").strip()

    try:
        original_abs.write_bytes(raw_bytes)

        if ext == ".pdf":
            import pymupdf

            try:
                doc = pymupdf.open(stream=raw_bytes, filetype="pdf")
            except Exception as exc:
                raise ValueError("无法解析 PDF 文件，文件可能已损坏或格式无效，请检查后重新上传") from exc
            try:
                if getattr(doc, "needs_pass", False):
                    raise ValueError("该 PDF 文件已加密，无法自动解析，请先解除密码保护后重新上传")
                page_count = len(doc)
                source_page_count = page_count
                if page_count <= 0:
                    raise ValueError("PDF 文件不包含有效页面，请检查后重新上传")

                max_pages = get_max_pdf_pages_for_slot(slot_key)
                selected_pages = parse_pdf_page_range(clean_page_range, page_count)
                if len(selected_pages) > max_pages:
                    if clean_page_range:
                        raise ValueError(
                            f"所选页码共 {len(selected_pages)} 页，超过当前分类单份 {max_pages} 页上限；"
                            "请缩减「页码范围」（如 1-10,38-40）后重试。"
                        )
                    raise ValueError(
                        f"该 PDF 共 {page_count} 页，超过当前分类单份 {max_pages} 页上限；"
                        "请在上传区填写「页码范围」（如 1-10,38-40）直接截取关键盖章页上传，无需额外拆分 PDF。"
                        "若为可复制文字的非涉密技术方案/白皮书，请改传至「知识库 → 参考文档库」。"
                    )

                is_long_pdf = len(selected_pages) > MAX_ASSET_PDF_PAGES
                target_dpi = LONG_PDF_RENDER_DPI if is_long_pdf else PDF_RENDER_DPI
                max_side = LONG_PDF_MAX_IMAGE_SIDE if is_long_pdf else MAX_ASSET_IMAGE_SIDE

                for out_idx, pno in enumerate(selected_pages):
                    page = doc[pno - 1]
                    rect = page.rect
                    zoom = target_dpi / 72.0
                    est_max = max(rect.width, rect.height) * zoom
                    if est_max > max_side and est_max > 0:
                        zoom = zoom * (max_side / est_max)
                    pix = page.get_pixmap(matrix=pymupdf.Matrix(zoom, zoom), alpha=False)
                    # 二次保护像素上限
                    if max(pix.width, pix.height) > max_side:
                        img = Image.frombytes("RGB", (pix.width, pix.height), pix.samples)
                        scale = max_side / float(max(img.width, img.height))
                        new_size = (max(1, int(round(img.width * scale))), max(1, int(round(img.height * scale))))
                        img = img.resize(new_size, Image.Resampling.LANCZOS)
                        page_abs = asset_dir / f"page_{out_idx + 1}.png"
                        img.save(str(page_abs), format="PNG", optimize=True)
                        pw, ph = img.size
                    else:
                        page_abs = asset_dir / f"page_{out_idx + 1}.png"
                        pix.save(str(page_abs))
                        pw, ph = pix.width, pix.height
                    if out_idx == 0:
                        first_w, first_h = pw, ph
                    page_images.append(f"{pid}/{aid}/page_{out_idx + 1}.png")
            except ValueError:
                raise
            except Exception as exc:
                raise ValueError("PDF 文件渲染失败，文件可能已损坏或包含异常结构，请检查后重新上传") from exc
            finally:
                doc.close()
            mime_type = "application/pdf"
        else:
            try:
                with Image.open(io.BytesIO(raw_bytes)) as opened:
                    img = ImageOps.exif_transpose(opened)
                    if img.mode in ("RGBA", "LA") or (img.mode == "P" and "transparency" in img.info):
                        rgba = img.convert("RGBA")
                        white_bg = Image.new("RGBA", rgba.size, (255, 255, 255, 255))
                        img = Image.alpha_composite(white_bg, rgba).convert("RGB")
                    elif img.mode != "RGB":
                        img = img.convert("RGB")

                    if max(img.width, img.height) > MAX_ASSET_IMAGE_SIDE:
                        scale = MAX_ASSET_IMAGE_SIDE / float(max(img.width, img.height))
                        new_size = (
                            max(1, int(round(img.width * scale))),
                            max(1, int(round(img.height * scale))),
                        )
                        img = img.resize(new_size, Image.Resampling.LANCZOS)

                    page_abs = asset_dir / "page_1.png"
                    img.save(str(page_abs), format="PNG", optimize=True)
                    first_w, first_h = img.size
                    page_images.append(f"{pid}/{aid}/page_1.png")
            except ValueError:
                raise
            except Exception as exc:
                raise ValueError(f"无法解析图片文件，请确认图片未损坏: {exc}") from exc

            mime_map = {
                ".png": "image/png",
                ".jpg": "image/jpeg",
                ".jpeg": "image/jpeg",
                ".webp": "image/webp",
            }
            mime_type = mime_map.get(ext, "image/png")

        return {
            "original_filename": safe_name,
            "mime_type": mime_type,
            "file_size": len(raw_bytes),
            "original_file": original_rel,
            "page_images": page_images,
            "page_count": len(page_images),
            "source_page_count": source_page_count,
            "selected_page_range": clean_page_range,
            "width": first_w,
            "height": first_h,
        }
    except Exception:
        shutil.rmtree(asset_dir, ignore_errors=True)
        raise


# ── DB 查询与序列化辅助 ───────────────────────────────────────────────

async def resolve_company_profile_for_project(
    db: AsyncSession | None,
    project: Any | None,
    *,
    explicit_profile_id: str | None = None,
) -> CompanyProfile | None:
    """解析项目关联的企业档案：显式参数 > Project.config['company_profile_id'] > 默认企业档案。"""
    if db is None:
        return None

    exp_id = (explicit_profile_id or "").strip()
    if exp_id:
        if exp_id.lower() == "none":
            return None
        row = (
            await db.execute(select(CompanyProfile).where(CompanyProfile.id == exp_id))
        ).scalar_one_or_none()
        if row is not None:
            return row

    cfg = getattr(project, "config", None) if project is not None else None
    if isinstance(cfg, dict):
        bound_id = str(cfg.get("company_profile_id") or "").strip()
        if bound_id:
            row = (
                await db.execute(select(CompanyProfile).where(CompanyProfile.id == bound_id))
            ).scalar_one_or_none()
            if row is not None:
                return row

    default_row = (
        await db.execute(
            select(CompanyProfile)
            .where(CompanyProfile.is_default.is_(True))
            .order_by(CompanyProfile.created_at.asc())
            .limit(1)
        )
    ).scalars().first()
    if default_row is not None:
        return default_row

    return None


async def load_profile_assets(
    db: AsyncSession | None,
    profile_id: str | None,
) -> list[CompanyAsset]:
    if db is None or not profile_id:
        return []
    rows = (
        await db.execute(
            select(CompanyAsset)
            .where(CompanyAsset.profile_id == profile_id)
            .order_by(CompanyAsset.sort_order.asc(), CompanyAsset.created_at.asc())
        )
    ).scalars().all()
    return list(rows)


def serialize_asset(
    asset: CompanyAsset,
    *,
    include_sensitive: bool = True,
    today: date | None = None,
) -> dict[str, Any]:
    expiry_status, days_remaining = compute_expiry_status(asset.expires_at, today=today)
    is_sens = bool(asset.is_sensitive)
    cert_no = str(asset.cert_no or "")
    if is_sens and not include_sensitive and cert_no:
        cert_no = mask_sensitive_value(cert_no)

    page_images = list(asset.page_images or []) if isinstance(asset.page_images, list) else []
    page_count = int(asset.page_count or len(page_images) or 1)
    return {
        "id": str(asset.id),
        "profile_id": str(asset.profile_id),
        "slot_key": str(asset.slot_key or ""),
        "slot_label": get_slot_label(asset.slot_key),
        "title": str(asset.title or ""),
        "cert_no": cert_no,
        "issued_by": str(asset.issued_by or ""),
        "issue_date": str(asset.issue_date or ""),
        "expires_at": str(asset.expires_at or ""),
        "expiry_status": expiry_status,
        "days_remaining": days_remaining,
        "is_sensitive": is_sens,
        "notes": str(asset.notes or "") if (include_sensitive or not is_sens) else "",
        "original_filename": str(asset.original_filename or ""),
        "mime_type": str(asset.mime_type or ""),
        "file_size": int(asset.file_size or 0),
        "page_count": page_count,
        "width": int(asset.width or 0),
        "height": int(asset.height or 0),
        "sort_order": int(asset.sort_order or 0),
        "placeholder": f"[[证照:{asset.slot_key}]]",
        "preview_blocked": bool(is_sens and not include_sensitive),
        "created_at": asset.created_at.isoformat() if asset.created_at else None,
        "updated_at": asset.updated_at.isoformat() if asset.updated_at else None,
    }


def serialize_profile(
    profile: CompanyProfile,
    *,
    include_sensitive: bool = True,
    assets: list[CompanyAsset] | None = None,
    today: date | None = None,
) -> dict[str, Any]:
    legal_id = str(profile.legal_rep_id_no or "")
    auth_id = str(profile.authorized_rep_id_no or "")
    raw_shareholders = normalize_shareholders(profile.shareholders or [])

    if include_sensitive:
        out_legal_id = legal_id
        out_auth_id = auth_id
        out_shareholders = raw_shareholders
    else:
        out_legal_id = mask_sensitive_value(legal_id) if legal_id else ""
        out_auth_id = mask_sensitive_value(auth_id) if auth_id else ""
        out_shareholders = [
            {
                **row,
                "id_no": mask_sensitive_value(row["id_no"]) if row.get("id_no") else "",
            }
            for row in raw_shareholders
        ]

    asset_list = assets if assets is not None else []
    expired_count = 0
    expiring_soon_count = 0
    for a in asset_list:
        st, _ = compute_expiry_status(a.expires_at, today=today)
        if st == "expired":
            expired_count += 1
        elif st == "expiring_soon":
            expiring_soon_count += 1

    return {
        "id": str(profile.id),
        "name": str(profile.name or ""),
        "short_name": str(profile.short_name or ""),
        "credit_code": str(profile.credit_code or ""),
        "registered_capital": str(profile.registered_capital or ""),
        "established_date": str(profile.established_date or ""),
        "company_type": str(profile.company_type or ""),
        "registered_address": str(profile.registered_address or ""),
        "business_scope": str(profile.business_scope or ""),
        "phone": str(profile.phone or ""),
        "email": str(profile.email or ""),
        "website": str(profile.website or ""),
        "postal_code": str(profile.postal_code or ""),
        "bank_name": str(profile.bank_name or ""),
        "bank_account": (
            str(profile.bank_account or "")
            if include_sensitive
            else mask_sensitive_value(profile.bank_account)
        ),
        "legal_rep_name": str(profile.legal_rep_name or ""),
        "legal_rep_title": str(profile.legal_rep_title or "法定代表人"),
        "legal_rep_phone": str(profile.legal_rep_phone or ""),
        "authorized_rep_name": str(profile.authorized_rep_name or ""),
        "authorized_rep_title": str(profile.authorized_rep_title or ""),
        "authorized_rep_phone": str(profile.authorized_rep_phone or ""),
        "extra_fields": dict(profile.extra_fields or {}) if isinstance(profile.extra_fields, dict) else {},
        "legal_rep_id_no": out_legal_id,
        "authorized_rep_id_no": out_auth_id,
        "shareholders": out_shareholders,
        "sensitive_masked": not include_sensitive,
        "is_default": bool(profile.is_default),
        "created_by": profile.created_by,
        "asset_count": len(asset_list),
        "expired_asset_count": expired_count,
        "expiring_soon_count": expiring_soon_count,
        "created_at": profile.created_at.isoformat() if profile.created_at else None,
        "updated_at": profile.updated_at.isoformat() if profile.updated_at else None,
    }


# ── LLM 安全上下文构建（严格白名单，绝不读取/外发任何敏感 PII） ────────

def build_llm_safe_company_context(
    profile: CompanyProfile | None,
    assets: list[CompanyAsset] | None = None,
) -> str:
    """按严格白名单构造可发送给 LLM 的企业公开概要与可用证照槽位列表。

    严禁访问以下字段：
    - `legal_rep_id_no`
    - `authorized_rep_id_no`
    - `shareholders`
    - `bank_account`
    - 任何 `asset.is_sensitive == True` 证照的 `cert_no` 与 `notes`
    """
    if profile is None and not assets:
        return ""

    lines: list[str] = []
    if profile is not None:
        lines.append("【投标企业公开档案摘要（敏感身份证号/银行账号/股东清单均由本地占位符在导出时自动填充）】")
        # 严格白名单字段映射（显式排除任何敏感字段）
        whitelist_pairs: tuple[tuple[str, str, str], ...] = (
            ("企业全称", "name", "{{company.name}}"),
            ("企业简称", "short_name", "{{company.short_name}}"),
            ("统一社会信用代码", "credit_code", "{{company.credit_code}}"),
            ("注册资本", "registered_capital", "{{company.registered_capital}}"),
            ("成立日期", "established_date", "{{company.established_date}}"),
            ("企业类型", "company_type", "{{company.company_type}}"),
            ("注册地址", "registered_address", "{{company.address}}"),
            ("企业电话", "phone", "{{company.phone}}"),
            ("电子邮箱", "email", "{{company.email}}"),
            ("企业官网", "website", "{{company.website}}"),
            ("邮政编码", "postal_code", "{{company.postal_code}}"),
            ("开户银行", "bank_name", "{{company.bank_name}}"),
            ("法定代表人", "legal_rep_name", "{{legal_rep.name}}"),
            ("法定代表人职务", "legal_rep_title", "{{legal_rep.title}}"),
            ("常用授权代表", "authorized_rep_name", "{{authorized_rep.name}}"),
            ("授权代表职务", "authorized_rep_title", "{{authorized_rep.title}}"),
        )
        for label, attr, ph in whitelist_pairs:
            val = str(getattr(profile, attr, "") or "").strip()
            if val:
                lines.append(f"- {label}：{val}（推荐写占位符 {ph}）")
        scope_val = str(getattr(profile, "business_scope", "") or "").strip()
        if scope_val:
            lines.append(f"- 经营范围概要：{scope_val[:260]}（全文请写 {{{{company.business_scope}}}}）")

    asset_list = list(assets or [])
    if asset_list:
        lines.append("【本地企业证照库已就绪槽位（正文中直接独占一行写 [[证照:<slot_key>]]，导出时自动贴原件图）】")
        for asset in asset_list:
            slot_key = str(getattr(asset, "slot_key", "") or "").strip()
            if not slot_key:
                continue
            title = str(getattr(asset, "title", "") or get_slot_label(slot_key)).strip()
            is_sens = bool(getattr(asset, "is_sensitive", False))
            status, _ = compute_expiry_status(getattr(asset, "expires_at", None))
            status_zh = {
                "valid": "有效",
                "permanent": "长期有效",
                "unset": "未填有效期",
                "expiring_soon": "即将到期",
                "expired": "已过期",
            }.get(status, "")
            if is_sens:
                # 敏感证照绝不向 LLM 暴露 cert_no 或 notes
                lines.append(f"- [[证照:{slot_key}]]：{title}（本地敏感原件，状态：{status_zh}）")
            else:
                extra_parts: list[str] = []
                issued_by = str(getattr(asset, "issued_by", "") or "").strip()
                cert_no = str(getattr(asset, "cert_no", "") or "").strip()
                expires_at = str(getattr(asset, "expires_at", "") or "").strip()
                if cert_no:
                    extra_parts.append(f"编号:{cert_no}")
                if issued_by:
                    extra_parts.append(f"发证:{issued_by}")
                if expires_at:
                    extra_parts.append(f"有效期至:{expires_at}")
                extra_parts.append(f"状态:{status_zh}")
                detail = "，".join(extra_parts)
                lines.append(f"- [[证照:{slot_key}]]：{title}（{detail}）")

    return "\n".join(lines)


# ── 占位符提取、本地替换、暗标清理与导出前检 ──────────────────────────

def extract_company_placeholders(text: str) -> list[str]:
    """提取文本中出现的所有企业档案占位符（去重保序，标准化为 {{key}}）。"""
    if not text:
        return []
    seen: set[str] = set()
    found: list[str] = []
    for m in COMPANY_PLACEHOLDER_RE.finditer(text):
        norm = "{{" + m.group(1).strip() + "}}"
        if norm not in seen:
            seen.add(norm)
            found.append(norm)
    return found


def parse_cert_tag_match(match: re.Match[str]) -> dict[str, str]:
    """解析单个 [[证照:...]] 正则匹配对象。"""
    slot_key = (match.group(1) or "").strip().lower()
    keyword = (match.group(2) or "").strip() if match.group(2) else ""
    caption = (match.group(3) or "").strip() if match.group(3) else ""
    return {
        "raw": match.group(0),
        "slot_key": slot_key,
        "keyword": keyword,
        "caption": caption,
    }


def extract_cert_placeholders(text: str) -> list[str]:
    """提取文本中出现的所有证照原件占位符（去重保序，返回原始/规范标签）。"""
    if not text:
        return []
    seen: set[str] = set()
    found: list[str] = []
    for m in CERT_PLACEHOLDER_RE.finditer(text):
        info = parse_cert_tag_match(m)
        canonical = f"[[证照:{info['slot_key']}]]" if not info["keyword"] else f"[[证照:{info['slot_key']}:{info['keyword']}]]"
        if canonical not in seen:
            seen.add(canonical)
            found.append(canonical)
    return found


def expand_cert_slot_keys(slot_key: str) -> list[str]:
    """将复合别名（如 legal_rep_id_card）展开为底层槽位列表。"""
    key = (slot_key or "").strip().lower()
    if key in COMPOSITE_CERT_ALIASES:
        return list(COMPOSITE_CERT_ALIASES[key][0])
    return [key] if key else []


def match_assets_for_tag(
    assets: list[CompanyAsset],
    slot_key: str,
    keyword: str = "",
) -> list[CompanyAsset]:
    """按 slot_key（及可选标题/备注关键词）匹配对应证照原件列表。"""
    key = (slot_key or "").strip().lower()
    if not key:
        return []
    candidates = [a for a in assets if str(a.slot_key or "").strip().lower() == key]
    if not keyword:
        return candidates
    kw = keyword.strip().lower()
    filtered = [
        a
        for a in candidates
        if kw in str(a.title or "").lower()
        or kw in str(a.cert_no or "").lower()
        or kw in str(a.issued_by or "").lower()
        or kw in str(a.notes or "").lower()
    ]
    return filtered if filtered else candidates


def resolve_profile_field_map(profile: CompanyProfile | None) -> dict[str, tuple[str, str]]:
    """构造 key -> (实际值, 中文名) 映射，供本地导出替换使用（包含本地敏感字段）。"""
    mapping: dict[str, tuple[str, str]] = {}
    extra = (
        dict(profile.extra_fields or {})
        if (profile is not None and isinstance(profile.extra_fields, dict))
        else {}
    )
    for spec in PLACEHOLDER_SPECS:
        key = spec["key"]
        label = spec["label"]
        field_name = spec["field"]
        if key == "shareholders.table":
            sh_list = normalize_shareholders(getattr(profile, "shareholders", None) or []) if profile else []
            mapping[key] = ("__TABLE__" if sh_list else "", label)
        else:
            val = str(getattr(profile, field_name, "") or "").strip() if profile is not None else ""
            mapping[key] = (val, label)
            for alias in spec.get("aliases") or []:
                akey = alias.strip("{}").strip()
                if akey:
                    mapping[akey] = (val, label)

    for ek, ev in extra.items():
        ek_clean = str(ek or "").strip()
        if ek_clean:
            mapping[f"company.extra.{ek_clean}"] = (str(ev or "").strip(), ek_clean)
    return mapping


def build_shareholders_table_rows(profile: CompanyProfile | None) -> list[list[str]]:
    """构造股东名单及出资结构标准表格行（含表头）。"""
    if profile is None:
        return []
    items = normalize_shareholders(getattr(profile, "shareholders", None) or [])
    if not items:
        return []
    rows: list[list[str]] = [
        ["序号", "股东名称/姓名", "股东类型", "证件号码/统一社会信用代码", "持股比例", "认缴出资额"]
    ]
    for idx, sh in enumerate(items, start=1):
        rows.append([
            str(idx),
            sh["name"] or "-",
            sh["shareholder_type"] or "自然人",
            sh["id_no"] or "【待补：证件号码】",
            sh["ratio"] or "-",
            sh["capital"] or "-",
        ])
    return rows


def substitute_text_placeholders(
    text: str,
    field_map: dict[str, tuple[str, str]],
    *,
    unresolved_out: list[str] | None = None,
) -> str:
    """将文本中的 {{...}} 占位符（除 {{shareholders.table}} 外）本地确定性替换。"""
    if not text or "{{" not in text:
        return text

    def _repl(m: re.Match[str]) -> str:
        key = m.group(1).strip()
        if key == "shareholders.table":
            return m.group(0)
        entry = field_map.get(key)
        if entry is None:
            return m.group(0)
        val, label = entry
        if val:
            return val
        marker = f"【待补：{label}】"
        if unresolved_out is not None and f"{{{{{key}}}}}" not in unresolved_out:
            unresolved_out.append(f"{{{{{key}}}}}")
        return marker

    return COMPANY_PLACEHOLDER_RE.sub(_repl, text)


def strip_dark_bid_placeholders(
    text: str,
    *,
    stats: dict[str, int] | None = None,
) -> str:
    """暗标（技术标暗标）防废标清洗：
    - `{{company.name}}` / `{{company.short_name}}` -> `"投标人"`
    - 其余 `{{company.*}}` / `{{legal_rep.*}}` / `{{authorized_rep.*}}` / `{{shareholders.table}}` -> 清空
    - 所有 `[[证照:...]]` -> 清空
    """
    if not text:
        return ""

    def _repl_ph(m: re.Match[str]) -> str:
        key = m.group(1).strip()
        if stats is not None:
            stats["blocked_placeholder_count"] = stats.get("blocked_placeholder_count", 0) + 1
        if key in ("company.name", "company.short_name"):
            return "投标人"
        return ""

    cleaned = COMPANY_PLACEHOLDER_RE.sub(_repl_ph, text)

    def _repl_cert(_m: re.Match[str]) -> str:
        if stats is not None:
            stats["blocked_cert_count"] = stats.get("blocked_cert_count", 0) + 1
        return ""

    cleaned = CERT_PLACEHOLDER_RE.sub(_repl_cert, cleaned)
    return cleaned


def scan_dark_bid_literal_leaks(
    chapters: list[tuple[str, str]],
    profile: CompanyProfile | None,
) -> list[dict[str, Any]]:
    """扫描暗标章节文本中是否明文泄露投标人企业名称、信用代码、人员姓名或敏感证件号。"""
    if profile is None or not chapters:
        return []

    # (中文标签, 待检敏感原文, 最小长度门槛)
    candidates: list[tuple[str, str, int]] = [
        ("企业全称", str(profile.name or "").strip(), 2),
        ("企业简称", str(profile.short_name or "").strip(), 2),
        ("统一社会信用代码", str(profile.credit_code or "").strip(), 8),
        ("法定代表人姓名", str(profile.legal_rep_name or "").strip(), 2),
        ("授权代表姓名", str(profile.authorized_rep_name or "").strip(), 2),
        ("企业联系电话", str(profile.phone or "").strip(), 7),
        ("企业电子邮箱", str(profile.email or "").strip(), 5),
        ("企业官网", str(profile.website or "").strip(), 6),
        ("基本户银行账号", str(profile.bank_account or "").strip(), 8),
        ("注册地址", str(profile.registered_address or "").strip(), 6),
        ("法定代表人身份证号", str(profile.legal_rep_id_no or "").strip(), 10),
        ("授权代表身份证号", str(profile.authorized_rep_id_no or "").strip(), 10),
    ]
    seen_values: set[str] = set()
    active_probes: list[tuple[str, str]] = []
    for label, val, min_len in candidates:
        if len(val) >= min_len and val not in seen_values:
            seen_values.add(val)
            active_probes.append((label, val))

    leaks: list[dict[str, Any]] = []
    for ch_title, ch_content in chapters:
        raw = str(ch_content or "")
        if not raw.strip():
            continue
        # 剔除占位符标签后扫描真实明文泄露
        plain = CERT_PLACEHOLDER_RE.sub("", COMPANY_PLACEHOLDER_RE.sub("", raw))
        for label, needle in active_probes:
            cnt = plain.count(needle)
            if cnt > 0:
                leaks.append({
                    "field_label": label,
                    "chapter_title": str(ch_title or "未命名章节"),
                    "hit_count": cnt,
                })
    return leaks


def find_referenced_expired_assets(
    chapters: list[tuple[str, str]],
    assets: list[CompanyAsset],
    *,
    today: date | None = None,
) -> list[dict[str, Any]]:
    """查找章节正文中通过 [[证照:...]] 实际引用且已过期的证照列表。"""
    if not chapters or not assets:
        return []
    expired_by_id: dict[str, dict[str, Any]] = {}
    for ch_title, ch_content in chapters:
        text = str(ch_content or "")
        if not text:
            continue
        for m in CERT_PLACEHOLDER_RE.finditer(text):
            info = parse_cert_tag_match(m)
            expanded_slots = expand_cert_slot_keys(info["slot_key"])
            for slot_k in expanded_slots:
                matched = match_assets_for_tag(assets, slot_k, info["keyword"])
                for asset in matched:
                    st, days_rem = compute_expiry_status(asset.expires_at, today=today)
                    if st == "expired":
                        aid = str(asset.id)
                        entry = expired_by_id.get(aid)
                        if entry is None:
                            entry = {
                                "asset_id": aid,
                                "slot_key": str(asset.slot_key or ""),
                                "title": str(asset.title or get_slot_label(asset.slot_key)),
                                "expires_at": str(asset.expires_at or ""),
                                "days_overdue": abs(days_rem or 0),
                                "referenced": True,
                                "chapters": [],
                            }
                            expired_by_id[aid] = entry
                        ct = str(ch_title or "未命名章节")
                        if ct not in entry["chapters"]:
                            entry["chapters"].append(ct)
    return list(expired_by_id.values())


def build_export_readiness_report(
    *,
    project_id: str,
    template: str,
    is_dark_bid: bool,
    chapters: list[tuple[str, str]],
    profile: CompanyProfile | None,
    assets: list[CompanyAsset],
    today: date | None = None,
) -> dict[str, Any]:
    """构建导出前就绪度与风险检查报告（POST /api/company/projects/{id}/export-check）。"""
    field_map = resolve_profile_field_map(profile)

    referenced_placeholders_order: list[str] = []
    placeholder_chapters: dict[str, list[str]] = {}
    placeholder_raw_hits = 0

    referenced_cert_slots_order: list[str] = []
    cert_slot_chapters: dict[str, list[str]] = {}
    cert_slot_keywords: dict[str, set[str]] = {}
    cert_raw_hits = 0

    for ch_title, ch_content in chapters:
        ct = str(ch_title or "未命名章节")
        text = str(ch_content or "")
        if not text.strip():
            continue

        for m in COMPANY_PLACEHOLDER_RE.finditer(text):
            placeholder_raw_hits += 1
            key = m.group(1).strip()
            ph = "{{" + key + "}}"
            if ph not in placeholder_chapters:
                referenced_placeholders_order.append(ph)
                placeholder_chapters[ph] = []
            if ct not in placeholder_chapters[ph]:
                placeholder_chapters[ph].append(ct)

        for m in CERT_PLACEHOLDER_RE.finditer(text):
            cert_raw_hits += 1
            info = parse_cert_tag_match(m)
            for slot_k in expand_cert_slot_keys(info["slot_key"]):
                if slot_k not in cert_slot_chapters:
                    referenced_cert_slots_order.append(slot_k)
                    cert_slot_chapters[slot_k] = []
                    cert_slot_keywords[slot_k] = set()
                if ct not in cert_slot_chapters[slot_k]:
                    cert_slot_chapters[slot_k].append(ct)
                if info["keyword"]:
                    cert_slot_keywords[slot_k].add(info["keyword"])

    missing_profile_fields: list[dict[str, Any]] = []
    missing_certificates: list[dict[str, Any]] = []
    expired_certificates: list[dict[str, Any]] = []
    expiring_soon_certificates: list[dict[str, Any]] = []

    if not is_dark_bid:
        # 1. 检查正文中引用的文本/表格占位符在企业档案中是否缺失
        for ph in referenced_placeholders_order:
            key = ph.strip("{}").strip()
            entry = field_map.get(key)
            if entry is None:
                continue
            val, label = entry
            if not val:
                missing_profile_fields.append({
                    "placeholder": ph,
                    "label": label,
                    "chapters": placeholder_chapters.get(ph, []),
                })

        # 2. 检查正文中引用的证照槽位是否缺少原件
        for slot_k in referenced_cert_slots_order:
            kws = cert_slot_keywords.get(slot_k) or set()
            if kws:
                matched = []
                for kw in kws:
                    matched.extend(match_assets_for_tag(assets, slot_k, kw))
            else:
                matched = match_assets_for_tag(assets, slot_k, "")
            has_usable_file = False
            for a in matched:
                imgs = a.page_images if isinstance(a.page_images, list) else []
                for rel in imgs:
                    try:
                        if resolve_asset_path(rel).is_file():
                            has_usable_file = True
                            break
                    except ValueError:
                        continue
                if has_usable_file:
                    break
            if not matched or not has_usable_file:
                missing_certificates.append({
                    "slot_key": slot_k,
                    "label": get_slot_label(slot_k),
                    "chapters": cert_slot_chapters.get(slot_k, []),
                })

        # 3. 统计企业档案下所有过期 / 即将到期证照（精确匹配正文引用含关键词过滤）
        referenced_expired_map = {
            item["asset_id"]: item
            for item in find_referenced_expired_assets(chapters, assets, today=today)
        }
        referenced_slot_set = set(referenced_cert_slots_order)
        for asset in assets:
            st, days_rem = compute_expiry_status(asset.expires_at, today=today)
            slot_k = str(asset.slot_key or "").strip().lower()
            aid = str(asset.id)
            if st == "expired":
                ref_entry = referenced_expired_map.get(aid)
                expired_certificates.append({
                    "asset_id": aid,
                    "slot_key": slot_k,
                    "title": str(asset.title or get_slot_label(slot_k)),
                    "expires_at": str(asset.expires_at or ""),
                    "days_overdue": abs(days_rem or 0),
                    "referenced": ref_entry is not None,
                    "chapters": list(ref_entry["chapters"]) if ref_entry else [],
                })
            elif st == "expiring_soon":
                is_ref = slot_k in referenced_slot_set
                expiring_soon_certificates.append({
                    "asset_id": aid,
                    "slot_key": slot_k,
                    "title": str(asset.title or get_slot_label(slot_k)),
                    "expires_at": str(asset.expires_at or ""),
                    "days_remaining": int(days_rem or 0),
                    "referenced": is_ref,
                })

    literal_leaks = scan_dark_bid_literal_leaks(chapters, profile) if is_dark_bid else []
    dark_bid_guard = {
        "active": bool(is_dark_bid),
        "blocked_placeholder_count": placeholder_raw_hits if is_dark_bid else 0,
        "blocked_cert_count": cert_raw_hits if is_dark_bid else 0,
        "literal_leaks": literal_leaks,
    }

    has_blocking_expired = (
        False if is_dark_bid else any(item["referenced"] for item in expired_certificates)
    )
    if is_dark_bid:
        can_export_cleanly = len(literal_leaks) == 0
    else:
        can_export_cleanly = (
            (not has_blocking_expired)
            and len(missing_profile_fields) == 0
            and len(missing_certificates) == 0
        )

    return {
        "project_id": str(project_id),
        "template": template,
        "is_dark_bid": bool(is_dark_bid),
        "profile_id": str(profile.id) if profile is not None else None,
        "profile_name": str(profile.name or "") if profile is not None else "",
        "can_export_cleanly": can_export_cleanly,
        "has_blocking_expired_certs": has_blocking_expired,
        "referenced_placeholders": referenced_placeholders_order,
        "missing_profile_fields": missing_profile_fields,
        "referenced_cert_slots": referenced_cert_slots_order,
        "missing_certificates": missing_certificates,
        "expired_certificates": expired_certificates,
        "expiring_soon_certificates": expiring_soon_certificates,
        "dark_bid_guard": dark_bid_guard,
    }
