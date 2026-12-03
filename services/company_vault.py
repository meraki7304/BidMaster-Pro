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


# ── 标书正文待人工补充项精准扫描与智能去噪 ────────────────────────────

_MD_BOLD_RE = re.compile(r"\*\*([^*]+)\*\*")
_MD_HEADING_RE = re.compile(r"^#{1,6}\s+(.+?)\s*#*$")
_MD_TABLE_SEP_RE = re.compile(r"^\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?$")
_MD_CODE_FENCE_RE = re.compile(r"^\s*```")

_SUBSECTION_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"^(?:附件|格式|附表)\s*(?:\d+(?:[-—.]\d+)?|[一二三四五六七八九十百零]+)(?:[：:、.\s]+.*)?$"),
    re.compile(r"^[一二三四五六七八九十百]+、\s*\S.*$"),
    re.compile(r"^第[一二三四五六七八九十百零\d]+[章节部分篇]\s*\S.*$"),
    re.compile(r"^\d+(?:\.\d+){1,3}\s+\S.*$"),
    re.compile(r"^[（(][一二三四五六七八九十\d]+[）)]\s*\S.*$"),
)

_TABLE_CAPTION_PREFIX_RE = re.compile(
    r"^(?:表|附表)\s*(?:\d+(?:[-—.]\d+)?|[一二三四五六七八九十]+)(?:[：:、.\s]+.*)?$"
)
_TABLE_CAPTION_SUFFIX_RE = re.compile(
    r"(?:一览表|汇总表|明细表|清单表|响应表|偏离表|评分表|索引表|报价表|构成表|简历表|情况表|登记表|结构表|对照表|清单|明细|表)$"
)

# 匹配中文括号/方括号中的待补/待填标记（支持有无冒号，如【待补：甲方名称】、【待填写页码】、[待填写]）
_BRACKET_TODO_RE = re.compile(
    r"(?:"
    r"【\s*(?P<pre_cn>[^】]{0,6}?)(?:待补充|待补|待填写|待填|请补充|请填写|请提供|请核实)(?:\s*[:：]\s*|\s*)(?P<inner_cn>[^】]*?)】"
    r"|\[\s*(?P<pre_en>[^\]]{0,6}?)(?:待补充|待补|待填写|待填|请补充|请填写|请提供|请核实)(?:\s*[:：]\s*|\s*)(?P<inner_en>[^\]]*?)\]"
    r")"
)
_TODO_NEGATION_PREFIX_RE = re.compile(r"(?:无|非|不|零|已|免|未有|没有)")

# 表格单元格纯占位文本（整格仅为待填写/待补充等）
_BARE_CELL_TODO_RE = re.compile(
    r"^(?:待填写|待补充|待填|待补|请填写|请补充|待核实|待确认|待完善|暂缺|暂无数据)$"
)

# 正文行尾“字段名：待填写”形式
_PROSE_KV_TODO_RE = re.compile(
    r"^(?:[-*•·]\s*)?(?:\*\*)?(?P<key>[^：:\n|]{1,28}?)(?:\*\*)?\s*[：:]\s*(?:\*\*)?(?P<marker>待填写|待补充|待填|待补|请填写|请补充)(?:\*\*)?[。；;，,\s]*$"
)

# 正文前缀“字段名：...”抽取（用于给行内裸【待填写】推断标签）
_PROSE_KV_PREFIX_RE = re.compile(
    r"^(?:[-*•·]\s*)?(?:\*\*)?([^：:\n|]{1,26}?)(?:\*\*)?\s*[：:]\s*"
)
# 正文行内“，字段名：【待填写】”局部前缀抽取（支持同一行含多个字段占位）
_PROSE_LOCAL_KV_RE = re.compile(
    r"(?:^|[，,；;。、\s])(?:[-*•·]\s*)?(?:\*\*)?([^，,；;。、：:\n|【】\[\]]{1,26}?)(?:\*\*)?\s*[：:]\s*$"
)

# ── 过滤①：索引/交叉引用页码与章节占位（导出时由索引引擎 100% 自动回填） ──
_INDEX_LABEL_EXACT: frozenset[str] = frozenset({
    "页",
    "页码",
    "页次",
    "页数",
    "所在页",
    "所在页码",
    "对应页",
    "对应页码",
    "起止页",
    "起止页码",
    "响应页",
    "响应页码",
    "投标页",
    "投标页码",
    "文件页",
    "文件页码",
    "具体页码",
    "填写页码",
    "页码范围",
    "自动生成页码",
    "自动回填页码",
    "详见页码",
    "章节",
    "所在章节",
    "对应章节",
    "响应章节",
    "章节号",
    "章节名称",
    "章节标题",
    "章节位置",
    "响应位置",
    "对应位置",
    "所在位置",
    "位置",
    "具体位置",
    "索引",
    "章节索引",
    "响应索引",
    "索引位置",
    "内容索引",
    "所在章节及页码",
    "所在章节与页码",
    "所在章节和页码",
    "章节及页码",
    "章节与页码",
    "章节和页码",
    "章节及对应页码",
    "对应章节及页码",
    "对应章节与页码",
    "对应章节和页码",
    "位置及页码",
    "对应位置及页码",
    "参见章节",
    "引用位置",
    "投标文件对应",
    "对应文件",
    "对应文件及页码",
})

_INDEX_LABEL_CUE_RE = re.compile(
    r"(?:页码|所在页|对应页|起止页|页次|响应页|投标页|所在章节|对应章节|响应章节|章节号|章节位置|"
    r"响应位置|对应位置|所在位置|章节索引|响应索引|索引位置|内容索引|参见章节|引用位置|"
    r"第\s*[XxNn？?_\s]*\s*[页章节])"
)
_INDEX_LABEL_EXCLUDE_RE = re.compile(
    r"(?:网页|首页|主页|分页|页眉|页脚|报价|金额|单价|总价|姓名|电话|身份证|编号|证书|甲方|业绩|合同)"
)

_HDR_PAGE_CUE_RE = re.compile(r"(?:页码|所在页|对应页|起止页|页次|页数|响应页|投标页|文件页|^页$)")
_HDR_PAGE_EXCLUDE_RE = re.compile(r"(?:网页|首页|主页|分页)")
_HDR_CHAPTER_CUE_RE = re.compile(
    r"(?:所在章节|对应章节|响应章节|章节号|章节名称|章节位置|响应位置|对应位置|所在位置|"
    r"章节索引|响应索引|索引位置|内容索引|投标文件对应|参见章节|引用位置|^位置$|^索引$|^章节$)"
)
_HDR_CHAPTER_EXCLUDE_RE = re.compile(r"(?:^序号$|^编号$|^索引号$|^项目编号$|^条款号$|^条款编号$)")
_HDR_INDEX_RESPONSE_CUE_RE = re.compile(r"(?:我方响应|响应情况|响应结论|是否满足|响应状态|是否响应|满足情况)")
_HDR_INDEX_EVIDENCE_CUE_RE = re.compile(r"(?:佐证材料|证明材料|证明文件|偏离说明及佐证|对应文件|备注)")
_INDEX_TABLE_CUE_RE = re.compile(
    r"(?:索引表|索引目录|评审索引|评标索引|资格审查索引|内容索引|响应索引|评分索引|偏离索引)"
)

_GENERIC_KV_VALUE_HEADERS: frozenset[str] = frozenset({
    "内容",
    "填写内容",
    "响应内容",
    "具体内容",
    "信息",
    "基本信息",
    "数值",
    "值",
    "详情",
    "情况",
    "基本情况",
    "投标人填写",
    "供应商填写",
    "响应人填写",
    "说明",
})

_NON_BIDDER_THIRD_PARTY_TERMS: tuple[str, ...] = (
    "甲方",
    "客户",
    "业主",
    "发包人",
    "使用单位",
    "建设单位",
    "第三方",
    "制造商",
    "原厂",
    "分包",
    "合作方",
    "监理",
    "设计院",
    "合同名称",
    "历史项目",
)

_BID_PRICE_TERMS: tuple[str, ...] = (
    "投标报价",
    "投标总价",
    "投标总报价",
    "报价金额",
    "总报价",
    "分项报价",
    "单价",
    "合价",
    "总价",
    "折扣",
    "优惠率",
    "合同金额",
    "成交金额",
    "中标金额",
    "含税价",
    "不含税价",
)

_PERF_CTX_TERMS: tuple[str, ...] = ("业绩", "案例", "同类项目", "历史合同", "过往项目", "成功案例")
_TEAM_CTX_TERMS: tuple[str, ...] = (
    "拟派",
    "项目经理",
    "技术负责人",
    "团队",
    "人员",
    "工程师",
    "成员",
    "实施人员",
    "运维人员",
    "驻场",
    "简历",
    "架构师",
    "顾问",
)

_PROJECT_META_ALIASES: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("project_name", ("项目名称", "采购项目名称", "招标项目名称", "工程名称", "本项目名称")),
    ("project_code", ("项目编号", "招标编号", "采购编号", "文件编号", "招标文件编号", "采购文件编号", "计划编号")),
    ("lot_no", ("标段", "标段号", "标段编号", "包号", "分包号", "包件号", "分包名称", "标段名称")),
    ("procurement_unit", ("采购人", "采购人名称", "招标人", "招标人名称", "采购单位", "采购单位名称", "招标单位", "招标单位名称", "采购方", "招标方")),
    ("procurement_agency", ("招标代理", "招标代理机构", "采购代理", "采购代理机构", "代理机构", "代理机构名称")),
    ("procurement_method", ("采购方式", "招标方式")),
    ("budget_amount", ("预算金额", "采购预算", "项目预算", "最高限价", "控制价", "最高投标限价")),
    ("bid_deadline", ("投标截止时间", "投标截止日期", "开标时间", "递交截止时间", "响应文件递交截止时间")),
    ("bid_validity", ("投标有效期", "响应有效期", "报价有效期")),
    ("delivery_period", ("工期", "交货期", "交货时间", "服务期", "服务期限", "履约期限", "建设周期", "项目周期", "供货期")),
    ("delivery_location", ("交货地点", "交货地址", "实施地点", "项目地点", "服务地点", "履约地点", "送货地址")),
    ("warranty_period", ("质保期", "质量保证期", "免费质保期", "维保期", "免费维保期", "保修期")),
    ("bid_date", ("投标日期", "编制日期", "递交日期", "填报日期", "落款日期", "签署日期")),
)

_CERT_KEYWORD_TO_SLOT: tuple[tuple[tuple[str, ...], str], ...] = (
    (("iso9001", "iso 9001", "质量管理体系"), "iso_9001"),
    (("iso14001", "iso 14001", "环境管理体系"), "iso_14001"),
    (("iso45001", "iso 45001", "职业健康安全"), "iso_45001"),
    (("iso27001", "iso 27001", "信息安全管理"), "iso_27001"),
    (("iso20000", "iso 20000", "it服务管理", "信息技术服务管理"), "iso_20000"),
    (("cmmi", "能力成熟度"), "cmmi"),
    (("营业执照",), "business_license"),
    (("开户许可证", "基本存款账户"), "bank_permit"),
    (("完税", "社保"), "tax_social_proof"),
    (("信用中国", "信用记录"), "credit_report"),
    (("审计报告",), "audit_report"),
)


def _strip_md_inline(text: str) -> str:
    s = _MD_BOLD_RE.sub(r"\1", text or "")
    return s.replace("`", "").strip()


def _norm_manual_label(text: str) -> str:
    s = _strip_md_inline(text).lower()
    s = re.sub(r"[（(][^）)]{0,16}[）)]", "", s)
    s = re.sub(r"[\s\u3000\xa0：:·•*※★☆\-—_/\\|]+", "", s)
    return s


def _looks_like_subsection_heading(raw_line: str) -> str:
    """识别正文中的子章节/附件标题，返回清洗后的标题文本，非标题返回空串。"""
    stripped = raw_line.strip()
    if not stripped or "|" in stripped:
        return ""
    if _BRACKET_TODO_RE.search(stripped):
        return ""

    m_md = _MD_HEADING_RE.match(stripped)
    if m_md:
        title = _strip_md_inline(m_md.group(1)).strip()
        if title and len(title) <= 80:
            return title
        return ""

    cleaned = _strip_md_inline(stripped)
    if not cleaned or len(cleaned) > 65:
        return ""
    if cleaned[-1] in "。！？；":
        return ""
    # 排除纯表题注“表1-1 xxx表”（表题注不应覆盖子标题）
    if re.match(r"^表\s*(?:\d+|[一二三四五六七八九十]+)", cleaned):
        return ""

    for idx, pat in enumerate(_SUBSECTION_PATTERNS):
        if pat.match(cleaned):
            # （一）xxx 形式避免误匹配普通括注长句
            if idx == 4 and (len(cleaned) > 40 or any(ch in cleaned for ch in "，,。！？；：:")):
                return ""
            return cleaned
    return ""


def _looks_like_table_caption(raw_line: str) -> str:
    """识别紧邻 Markdown 表格上方的表题注，返回清洗后的表名。"""
    stripped = raw_line.strip()
    if not stripped or "|" in stripped:
        return ""
    cleaned = _strip_md_inline(_MD_HEADING_RE.sub(r"\1", stripped)).rstrip("：:").strip()
    if not cleaned or len(cleaned) > 56 or any(ch in cleaned for ch in "。！？；"):
        return ""
    if _TABLE_CAPTION_PREFIX_RE.match(cleaned):
        return cleaned
    if _TABLE_CAPTION_SUFFIX_RE.search(cleaned):
        return cleaned
    return ""


def _split_md_table_row(line: str) -> list[str]:
    s = line.strip()
    if s.startswith("|"):
        s = s[1:]
    if s.endswith("|"):
        s = s[:-1]
    return [cell.strip() for cell in s.split("|")]


def _is_pipe_table_row(line: str) -> bool:
    s = line.strip()
    if not s or "|" not in s:
        return False
    if s.startswith("[[证照") and s.endswith("]]"):
        return False
    return (s.startswith("|") and s.count("|") >= 2) or s.count("|") >= 2


def _make_snippet(line: str, marker: str, max_len: int = 120) -> str:
    compact = re.sub(r"\s+", " ", (line or "").strip())
    if len(compact) <= max_len:
        return compact
    pos = compact.find(marker) if marker else -1
    if pos < 0:
        return compact[: max_len - 1].rstrip() + "…"
    half = max(20, (max_len - len(marker)) // 2)
    start = max(0, pos - half)
    end = min(len(compact), pos + len(marker) + half)
    if start > 0 and end - start < max_len:
        start = max(0, end - max_len)
    if end < len(compact) and end - start < max_len:
        end = min(len(compact), start + max_len)
    prefix = "…" if start > 0 else ""
    suffix = "…" if end < len(compact) else ""
    return f"{prefix}{compact[start:end].strip()}{suffix}"


def _is_index_page_or_section_column(col_header: str) -> bool:
    h = _strip_md_inline(col_header)
    if not h:
        return False
    if _HDR_PAGE_CUE_RE.search(h) and not _HDR_PAGE_EXCLUDE_RE.search(h):
        return True
    if _HDR_CHAPTER_CUE_RE.search(h) and not _HDR_CHAPTER_EXCLUDE_RE.search(h):
        return True
    return False


def _is_index_or_crossref_marker(
    *,
    explicit_inner: str,
    effective_label: str,
    col_header: str,
    is_index_table: bool,
    line_before: str,
    line_after: str,
) -> bool:
    """过滤①：判断该标记是否属于导出时由索引/交叉引用引擎自动回填的页码或章节占位。"""
    norm_inner = _norm_manual_label(explicit_inner)
    norm_eff = _norm_manual_label(effective_label)

    # 1. 显式标记文本本身就是页码/章节/位置占位（如【待补：页码】、【待补：所在章节】、【待填写页码】）
    if norm_inner:
        if norm_inner in _INDEX_LABEL_EXACT:
            return True
        if _INDEX_LABEL_CUE_RE.search(norm_inner) and not _INDEX_LABEL_EXCLUDE_RE.search(norm_inner):
            return True

    # 2. 表格列头本身是页码列或所在章节/位置列（整列均由索引回填器自动写入章节名 + PAGEREF 页码域）
    if col_header and _is_index_page_or_section_column(col_header):
        # 只要未明确指明缺失真实商业/资质内容（如【待补：合同金额】），一律视为索引自动回填
        if not norm_inner or not _INDEX_LABEL_EXCLUDE_RE.search(norm_inner):
            return True

    # 3. 索引表内的「我方响应情况」或「佐证材料」列中的裸占位（无具体缺失事实名）
    if is_index_table and col_header and not norm_inner:
        clean_hdr = _strip_md_inline(col_header)
        if _HDR_INDEX_RESPONSE_CUE_RE.search(clean_hdr) or _HDR_INDEX_EVIDENCE_CUE_RE.search(clean_hdr):
            return True

    # 4. 正文行内交叉引用（如“详见第【待补】页”、“见【待补：对应页码】”、“（详见第[待填写]章）”）
    if re.search(r"(?:详见|参见|见)\s*第?\s*$", line_before):
        if not norm_inner or re.match(r"^\s*[页章节]", line_after) or norm_eff in _INDEX_LABEL_EXACT:
            return True
    if re.search(r"第\s*$", line_before) and re.match(r"^\s*[页章节]", line_after):
        if not norm_inner or norm_inner in {"页", "页码", "章节", "章", "节", "x", "xx", "n"}:
            return True

    return False


def _match_asset_known_field(
    norm_label: str,
    context_text: str,
    assets: list[CompanyAsset],
) -> bool:
    """判断标记是否命中企业已上传证照（CompanyAsset）的非空字段（如证书编号/有效期/发证机关）。"""
    if not assets or not norm_label:
        return False

    ctx_norm = _norm_manual_label(context_text)
    if not ctx_norm:
        return False

    matched_asset: CompanyAsset | None = None
    # 1. 标准证照槽位关键词命中
    for keywords, slot_key in _CERT_KEYWORD_TO_SLOT:
        if any(kw.replace(" ", "") in ctx_norm for kw in keywords):
            for asset in assets:
                if str(getattr(asset, "slot_key", "") or "").strip().lower() == slot_key:
                    matched_asset = asset
                    break
            if matched_asset is not None:
                break

    # 2. 按已上传证照标题或槽位中文名子串匹配
    if matched_asset is None:
        for asset in assets:
            title_norm = _norm_manual_label(str(getattr(asset, "title", "") or ""))
            slot_lbl_norm = _norm_manual_label(get_slot_label(str(getattr(asset, "slot_key", "") or "")))
            if (title_norm and len(title_norm) >= 4 and title_norm in ctx_norm) or (
                slot_lbl_norm and len(slot_lbl_norm) >= 4 and slot_lbl_norm in ctx_norm
            ):
                matched_asset = asset
                break

    if matched_asset is None:
        return False

    if any(k in norm_label for k in ("编号", "证号", "号码")):
        return bool(str(getattr(matched_asset, "cert_no", "") or "").strip())
    if any(k in norm_label for k in ("有效期", "截止", "到期")):
        return bool(str(getattr(matched_asset, "expires_at", "") or "").strip())
    if any(k in norm_label for k in ("发证机关", "发证机构", "颁发机构", "认证机构", "发证单位", "颁发单位")):
        return bool(str(getattr(matched_asset, "issued_by", "") or "").strip())
    if any(k in norm_label for k in ("发证日期", "颁证日期", "获证日期", "取证日期")):
        return bool(str(getattr(matched_asset, "issue_date", "") or "").strip())
    if any(k in norm_label for k in ("扫描件", "原件", "复印件", "证书图", "证照")):
        pages = getattr(matched_asset, "page_images", None)
        return isinstance(pages, list) and len(pages) > 0
    return False


def _is_known_auto_filled_field(
    label: str,
    *,
    context_text: str,
    table_context: str,
    profile: CompanyProfile | None,
    assets: list[CompanyAsset],
    project_meta: dict[str, Any] | None,
    is_dark_bid: bool,
) -> bool:
    """过滤②：判断该标记是否可由项目已知元信息或当前绑定企业档案/证照非空值在导出时自动填入。"""
    norm = _norm_manual_label(label)
    if not norm:
        return False

    # 商业报价/合同金额永远保留给人工核定，绝不误过滤
    if any(k in norm for k in _BID_PRICE_TERMS):
        return False

    ctx_norm = _norm_manual_label(context_text)
    tbl_norm = _norm_manual_label(table_context)

    explicit_bidder_label = any(
        k in norm for k in ("投标人", "供应商", "响应人", "我方", "本公司", "本企业", "投标单位", "企业全称", "公司全称")
    )
    explicit_rep_label = any(
        k in norm for k in ("法定代表人", "法人代表", "授权代表", "委托代理人", "被授权人", "授权委托人")
    )

    is_third_party = any(k in norm for k in _NON_BIDDER_THIRD_PARTY_TERMS)
    is_perf_ctx = (not explicit_bidder_label) and any(k in tbl_norm for k in _PERF_CTX_TERMS)
    is_team_ctx = (not explicit_rep_label) and (not explicit_bidder_label) and (
        any(k in norm for k in _TEAM_CTX_TERMS) or any(k in tbl_norm for k in _TEAM_CTX_TERMS)
    )

    # 1. 项目已知元信息（来自 Project / Analysis / Cover，导出时自动填充）
    if isinstance(project_meta, dict) and project_meta and not is_third_party:
        for meta_key, aliases in _PROJECT_META_ALIASES:
            val = str(project_meta.get(meta_key) or "").strip()
            if not val:
                continue
            # 业绩表/人员表中的“项目名称/工期”指历史业绩项目，不能误当成当前招标项目元信息过滤
            if (is_perf_ctx or is_team_ctx) and meta_key not in ("procurement_unit", "procurement_agency"):
                if not any(tag in norm for tag in ("本招标项目", "本次采购", "本次招标")):
                    continue
            if norm in aliases or any(alias in norm for alias in aliases if len(alias) >= 4):
                return True

    # 暗标模式严禁自动填充企业档案与证照，因此不以企业档案过滤暗标占位
    if is_dark_bid:
        return False

    # 2. 企业档案非空字段匹配（严防把业绩表甲方、团队成员等第三方信息误匹配为我方企业）
    if profile is not None and not is_third_party and not is_perf_ctx and not is_team_ctx:
        def _pget(attr: str) -> str:
            return str(getattr(profile, attr, "") or "").strip()

        is_legal_ctx = any(k in norm for k in ("法定代表人", "法人代表", "法人")) or (
            ("法定代表人" in f"{ctx_norm} {tbl_norm}" or "法人代表" in f"{ctx_norm} {tbl_norm}")
            and not any(k in norm for k in ("授权", "委托", "代理", "企业", "公司", "供应商", "投标人", "开户"))
        )
        is_auth_ctx = any(
            k in norm for k in ("授权代表", "授权委托人", "委托代理人", "被授权人", "投标代表", "代理人")
        ) or (
            any(k in f"{ctx_norm} {tbl_norm}" for k in ("授权代表", "委托代理人", "被授权人", "授权委托人"))
            and not any(k in norm for k in ("法定代表人", "法人代表", "企业", "公司", "供应商", "投标人", "开户"))
        )

        # 法人字段
        if is_legal_ctx:
            if any(k in norm for k in ("身份证", "证件号", "证件码")):
                return bool(_pget("legal_rep_id_no"))
            if any(k in norm for k in ("职务", "职位", "头衔")):
                return bool(_pget("legal_rep_title"))
            if any(k in norm for k in ("电话", "手机", "联系方式")):
                return bool(_pget("legal_rep_phone"))
            if norm in ("法定代表人", "法人代表", "法定代表人姓名", "法人代表姓名", "法人姓名", "姓名") or (
                any(k in norm for k in ("法定代表人", "法人代表"))
                and not any(k in norm for k in ("地址", "电话", "手机", "职务", "身份证", "证件", "邮箱", "日期", "授权"))
            ):
                return bool(_pget("legal_rep_name"))

        # 授权代表字段
        if is_auth_ctx:
            if any(k in norm for k in ("身份证", "证件号", "证件码")):
                return bool(_pget("authorized_rep_id_no"))
            if any(k in norm for k in ("职务", "职位", "头衔")):
                return bool(_pget("authorized_rep_title"))
            if any(k in norm for k in ("电话", "手机", "联系方式")):
                return bool(_pget("authorized_rep_phone") or _pget("phone"))
            if norm in (
                "授权代表",
                "授权代表姓名",
                "委托代理人",
                "委托代理人姓名",
                "被授权人",
                "被授权人姓名",
                "授权委托人",
                "投标代表",
                "代理人",
                "代理人姓名",
                "姓名",
            ) or (
                any(k in norm for k in ("授权代表", "委托代理人", "被授权人", "授权委托人"))
                and not any(k in norm for k in ("地址", "电话", "手机", "职务", "身份证", "证件", "邮箱", "日期"))
            ):
                return bool(_pget("authorized_rep_name"))

        # 通用企业基础字段
        if any(k in norm for k in ("统一社会信用代码", "社会信用代码", "信用代码", "纳税人识别号", "税号", "营业执照号", "营业执照注册号", "组织机构代码")):
            return bool(_pget("credit_code"))
        if any(k in norm for k in ("银行账号", "开户账号", "基本户账号", "基本账户账号", "对公账号", "银行账户")):
            return bool(_pget("bank_account"))
        if any(k in norm for k in ("开户银行", "开户行", "基本户开户行", "基本存款账户开户行", "银行名称")):
            return bool(_pget("bank_name"))
        if any(k in norm for k in ("企业简称", "公司简称", "单位简称", "供应商简称", "投标人简称")):
            return bool(_pget("short_name"))
        if norm in (
            "企业名称",
            "企业全称",
            "公司名称",
            "公司全称",
            "单位名称",
            "单位全称",
            "供应商名称",
            "供应商全称",
            "供应商",
            "投标人名称",
            "投标人全称",
            "投标人",
            "投标单位",
            "投标单位名称",
            "响应人名称",
            "响应人全称",
            "响应供应商",
            "响应供应商名称",
            "报价人名称",
            "投标企业名称",
        ) or any(
            k in norm
            for k in ("供应商名称", "供应商全称", "投标人名称", "投标人全称", "企业名称", "企业全称", "公司名称", "单位名称", "响应人名称")
        ):
            return bool(_pget("name"))
        if any(k in norm for k in ("注册资本", "注册资金")):
            return bool(_pget("registered_capital"))
        if any(k in norm for k in ("成立日期", "成立时间", "注册日期", "设立日期")):
            return bool(_pget("established_date"))
        if any(k in norm for k in ("企业类型", "公司类型", "单位性质", "企业性质", "经济性质", "主体类型")):
            return bool(_pget("company_type"))
        if any(k in norm for k in ("经营范围", "业务范围", "主营业务范围")):
            return bool(_pget("business_scope"))
        if any(k in norm for k in ("电子邮箱", "企业邮箱", "公司邮箱", "联系邮箱", "邮箱", "email")):
            return bool(_pget("email"))
        if any(k in norm for k in ("企业官网", "公司官网", "官网", "网址", "网站")):
            return bool(_pget("website"))
        if any(k in norm for k in ("邮政编码", "邮编")):
            return bool(_pget("postal_code"))
        if any(k in norm for k in ("注册地址", "企业地址", "公司地址", "单位地址", "办公地址", "通讯地址", "联系地址", "住所")):
            return bool(_pget("registered_address"))
        if any(k in norm for k in ("企业电话", "企业联系电话", "公司电话", "单位电话", "办公电话", "固定电话", "座机")) or (
            norm in ("联系电话", "联系方式", "电话")
            and any(k in f"{ctx_norm} {tbl_norm}" for k in ("投标人", "供应商", "企业", "公司", "单位"))
        ):
            return bool(_pget("phone") or _pget("authorized_rep_phone"))
        if any(k in norm for k in ("股东名单", "股东信息", "股权结构", "出资结构")):
            return len(normalize_shareholders(getattr(profile, "shareholders", None) or [])) > 0

        # 企业扩展自定义字段
        extra = getattr(profile, "extra_fields", None)
        if isinstance(extra, dict):
            for ek, ev in extra.items():
                ek_norm = _norm_manual_label(str(ek))
                if ek_norm and ek_norm == norm and str(ev or "").strip():
                    return True

    # 3. 已上传证照元数据匹配（如 ISO9001 证书编号/有效期/发证机构已有真实值）
    if assets and not is_third_party and not is_perf_ctx and not is_team_ctx:
        if _match_asset_known_field(norm, f"{label} {context_text} {table_context}", assets):
            return True

    return False


def extract_project_known_meta(
    project: Any | None,
    analysis: Any | None = None,
) -> dict[str, str]:
    """从 Project（含 config.cover）与最新 Analysis 中提取导出期可自动填入的已知项目元信息。"""
    from services.check.skills._passage_matcher import extract_analysis_context

    meta: dict[str, str] = {}
    cfg = getattr(project, "config", None) if project is not None else None
    cover: dict[str, Any] = {}
    if isinstance(cfg, dict):
        if isinstance(cfg.get("cover"), dict):
            cover.update(cfg["cover"])
        if isinstance(cfg.get("bid_cover"), dict):
            cover.update(cfg["bid_cover"])

    proj_info: dict[str, Any] = {}
    clean_dims: dict[str, Any] = {}
    commercial_contract: list[dict[str, Any]] = []
    ctx_budget = ""
    ctx_deadline = ""

    if analysis is not None:
        ctx = extract_analysis_context(analysis)
        proj_info = ctx.get("project_info") if isinstance(ctx.get("project_info"), dict) else {}
        clean_dims = ctx.get("clean_dims") if isinstance(ctx.get("clean_dims"), dict) else {}
        commercial_contract = (
            ctx.get("commercial_contract") if isinstance(ctx.get("commercial_contract"), list) else []
        )
        ctx_budget = str(ctx.get("budget_display") or "").strip()
        ctx_deadline = str(ctx.get("bid_deadline") or "").strip()

    raw_proj_dim = clean_dims.get("project_info")
    raw_proj_dim = raw_proj_dim if isinstance(raw_proj_dim, dict) else {}
    buyer_dim = clean_dims.get("buyer_info")
    buyer_dim = buyer_dim if isinstance(buyer_dim, dict) else {}
    contacts_dim = clean_dims.get("contacts")
    contacts_dim = contacts_dim if isinstance(contacts_dim, dict) else {}
    opening_dim = clean_dims.get("opening")
    opening_dim = opening_dim if isinstance(opening_dim, dict) else {}
    contract_dim = clean_dims.get("contract")
    contract_dim = contract_dim if isinstance(contract_dim, dict) else {}
    timeline_dim = clean_dims.get("timeline")
    timeline_dim = timeline_dim if isinstance(timeline_dim, dict) else {}
    commercial_dim = clean_dims.get("commercial")
    commercial_dim = commercial_dim if isinstance(commercial_dim, dict) else {}
    delivery_dim = clean_dims.get("delivery")
    delivery_dim = delivery_dim if isinstance(delivery_dim, dict) else {}

    def _pick_from_dicts(dicts: list[dict[str, Any]], *keys: str) -> str:
        for d in dicts:
            for k in keys:
                val = d.get(k)
                if val is not None:
                    s = str(val).strip()
                    if s and s not in ("未提及", "无", "暂无", "-", "/"):
                        return s
        return ""

    def _pick_from_commercial_contract(*topic_keywords: str) -> str:
        for cc in commercial_contract:
            if not isinstance(cc, dict):
                continue
            topic = str(cc.get("topic") or "")
            if any(kw in topic for kw in topic_keywords):
                val = str(cc.get("value") or cc.get("detail") or "").strip()
                if val and val not in ("未提及", "无", "暂无"):
                    return val
        return ""

    project_name = str(
        cover.get("project_name")
        or (getattr(project, "name", "") if project is not None else "")
        or proj_info.get("project_name")
        or ""
    ).strip()
    if project_name:
        meta["project_name"] = project_name

    project_code = str(
        cover.get("project_code")
        or cover.get("tender_no")
        or proj_info.get("project_code")
        or _pick_from_dicts([raw_proj_dim], "project_code", "项目编号", "招标编号", "采购编号", "文件编号")
        or ""
    ).strip()
    if project_code:
        meta["project_code"] = project_code

    lot_no = str(
        cover.get("lot_no")
        or proj_info.get("lot_no")
        or _pick_from_dicts([raw_proj_dim], "lot_no", "标段", "标段号", "包号", "分包号")
        or ""
    ).strip()
    if lot_no:
        meta["lot_no"] = lot_no

    procurement_unit = str(
        proj_info.get("procurement_unit")
        or _pick_from_dicts(
            [raw_proj_dim, buyer_dim],
            "procurement_unit",
            "purchaser",
            "buyer_name",
            "unit_name",
            "采购人",
            "招标人",
            "采购单位",
            "采购单位名称",
            "招标单位",
        )
        or ""
    ).strip()
    if procurement_unit:
        meta["procurement_unit"] = procurement_unit

    procurement_agency = _pick_from_dicts(
        [raw_proj_dim, proj_info, buyer_dim, contacts_dim],
        "procurement_agency",
        "agency",
        "agency_name",
        "招标代理",
        "招标代理机构",
        "采购代理机构",
        "代理机构",
    )
    if procurement_agency:
        meta["procurement_agency"] = procurement_agency

    procurement_method = str(proj_info.get("procurement_method") or "").strip()
    if procurement_method:
        meta["procurement_method"] = procurement_method

    budget_amount = ctx_budget or str(proj_info.get("budget_amount") or "").strip()
    if budget_amount:
        meta["budget_amount"] = budget_amount

    if ctx_deadline:
        meta["bid_deadline"] = ctx_deadline

    bid_validity = _pick_from_commercial_contract("投标有效期", "响应有效期") or _pick_from_dicts(
        [opening_dim, contract_dim, timeline_dim, commercial_dim, raw_proj_dim],
        "bid_validity",
        "validity_period",
        "validity",
        "投标有效期",
        "响应有效期",
        "报价有效期",
    )
    if bid_validity:
        meta["bid_validity"] = bid_validity

    delivery_period = _pick_from_commercial_contract("工期", "交货期", "服务期", "履约期限") or _pick_from_dicts(
        [contract_dim, delivery_dim, timeline_dim, commercial_dim, raw_proj_dim],
        "delivery_period",
        "service_period",
        "construction_period",
        "工期",
        "交货期",
        "服务期",
        "履约期限",
        "项目周期",
    )
    if delivery_period:
        meta["delivery_period"] = delivery_period

    delivery_location = _pick_from_commercial_contract("交货地点", "实施地点", "服务地点", "项目地点") or _pick_from_dicts(
        [contract_dim, delivery_dim, commercial_dim, raw_proj_dim],
        "delivery_location",
        "location",
        "交货地点",
        "实施地点",
        "项目地点",
        "服务地点",
        "履约地点",
    )
    if delivery_location:
        meta["delivery_location"] = delivery_location

    warranty_period = _pick_from_commercial_contract("质保期", "维保期", "免费维护") or _pick_from_dicts(
        [contract_dim, commercial_dim, delivery_dim, raw_proj_dim],
        "warranty_period",
        "质保期",
        "免费质保期",
        "质量保证期",
        "维保期",
        "保修期",
    )
    if warranty_period:
        meta["warranty_period"] = warranty_period

    # 导出封面始终带默认当天投标日期（resolve_project_cover），显式配置时优先取配置值
    bid_date = str(cover.get("bid_date") or "").strip() or datetime.now().strftime("%Y年%m月%d日")
    meta["bid_date"] = bid_date

    return meta


def scan_pending_manual_items(
    chapters: list[tuple[str, str] | tuple[str, str, str] | dict[str, Any]],
    *,
    profile: CompanyProfile | None = None,
    assets: list[CompanyAsset] | None = None,
    project_meta: dict[str, Any] | None = None,
    is_dark_bid: bool = False,
) -> list[dict[str, Any]]:
    """精准扫描各章节正文中“知识库/企业库暂无真实数据、需人工补充”的全部待补位置。

    自动过滤两类假阳性项：
    1. 索引/交叉引用页码与章节占位（如【待补：页码】、【待补：所在章节】、索引表页码/章节列）——导出时由索引引擎自动回填；
    2. 当前项目已知元信息或已绑定 CompanyProfile / CompanyAsset 中已有非空真实值的标准字段——导出时自动消解。
    """
    if not chapters:
        return []

    asset_list = list(assets or [])
    results: list[dict[str, Any]] = []

    for ch in chapters:
        if isinstance(ch, dict):
            ch_id = str(ch.get("chapter_id") or ch.get("id") or "").strip()
            ch_title = str(ch.get("chapter_title") or ch.get("title") or "未命名章节").strip() or "未命名章节"
            content = str(ch.get("content") or "")
        elif isinstance(ch, tuple) and len(ch) >= 3:
            ch_id = str(ch[0] or "").strip()
            ch_title = str(ch[1] or "未命名章节").strip() or "未命名章节"
            content = str(ch[2] or "")
        elif isinstance(ch, tuple) and len(ch) == 2:
            ch_id = ""
            ch_title = str(ch[0] or "未命名章节").strip() or "未命名章节"
            content = str(ch[1] or "")
        else:
            continue

        if not content.strip():
            continue

        lines = content.splitlines()
        n_lines = len(lines)
        i = 0
        in_code_fence = False
        current_sub_section = ""
        pending_table_caption = ""
        caption_blank_gap = 0
        table_idx = 0
        prose_para_idx = 0

        while i < n_lines:
            raw_line = lines[i]
            stripped = raw_line.strip()

            # 跳过围栏代码块（如 mermaid 图表）
            if _MD_CODE_FENCE_RE.match(raw_line):
                in_code_fence = not in_code_fence
                i += 1
                continue
            if in_code_fence:
                i += 1
                continue

            if not stripped:
                if pending_table_caption:
                    caption_blank_gap += 1
                    if caption_blank_gap > 1:
                        pending_table_caption = ""
                        caption_blank_gap = 0
                i += 1
                continue

            # 判断是否进入 Markdown 表格块
            starts_table = False
            if _is_pipe_table_row(stripped):
                if i + 1 < n_lines and _MD_TABLE_SEP_RE.match(lines[i + 1].strip()):
                    starts_table = True
                elif (
                    stripped.startswith("|")
                    and stripped.endswith("|")
                    and i + 1 < n_lines
                    and lines[i + 1].strip().startswith("|")
                    and lines[i + 1].strip().endswith("|")
                ):
                    starts_table = True

            if starts_table:
                table_idx += 1
                table_name = pending_table_caption
                if not table_name and current_sub_section and _TABLE_CAPTION_SUFFIX_RE.search(current_sub_section):
                    table_name = current_sub_section
                pending_table_caption = ""
                caption_blank_gap = 0

                headers = [_strip_md_inline(c) for c in _split_md_table_row(stripped)]
                has_sep = i + 1 < n_lines and bool(_MD_TABLE_SEP_RE.match(lines[i + 1].strip()))
                is_index_table = bool(
                    _INDEX_TABLE_CUE_RE.search(f"{table_name} {current_sub_section}")
                    or any(_is_index_page_or_section_column(h) for h in headers)
                )
                table_context = f"{table_name} {current_sub_section} {' '.join(headers)}"

                i += 2 if has_sep else 1
                data_row_idx = 0

                while i < n_lines:
                    row_line = lines[i]
                    row_stripped = row_line.strip()
                    if not row_stripped or not _is_pipe_table_row(row_stripped):
                        break
                    if _MD_TABLE_SEP_RE.match(row_stripped):
                        i += 1
                        continue

                    data_row_idx += 1
                    cells = _split_md_table_row(row_stripped)
                    row_plain_ctx = " ".join(_strip_md_inline(c) for c in cells)

                    for col_idx, cell_raw in enumerate(cells):
                        col_hdr = headers[col_idx] if col_idx < len(headers) else ""
                        # 识别键值两列/四列表（表头为“内容/填写内容/说明”等通用词时，用左侧键名定位）
                        kv_key = ""
                        if (
                            col_idx > 0
                            and (not col_hdr or _norm_manual_label(col_hdr) in _GENERIC_KV_VALUE_HEADERS)
                        ):
                            left_clean = _strip_md_inline(cells[col_idx - 1]).rstrip("：:").strip()
                            if (
                                left_clean
                                and len(left_clean) <= 28
                                and not left_clean.isdigit()
                                and not _BRACKET_TODO_RE.search(left_clean)
                                and not _BARE_CELL_TODO_RE.match(left_clean)
                            ):
                                kv_key = left_clean

                        col_display = kv_key or col_hdr or f"第{col_idx + 1}列"
                        if table_name:
                            loc_str = f"表格「{table_name}」第{data_row_idx}行 · {col_display}"
                        else:
                            loc_str = f"第{table_idx}张表格第{data_row_idx}行 · {col_display}"

                        cell_matches = list(_BRACKET_TODO_RE.finditer(cell_raw))
                        if cell_matches:
                            for m in cell_matches:
                                pre = (m.group("pre_cn") or m.group("pre_en") or "").strip()
                                if pre and _TODO_NEGATION_PREFIX_RE.search(pre):
                                    continue
                                raw_marker = m.group(0)
                                explicit_inner = (m.group("inner_cn") or m.group("inner_en") or "").strip()
                                eff_label = explicit_inner or kv_key or col_hdr or "待补充内容"

                                before = cell_raw[: m.start()]
                                after = cell_raw[m.end() :]
                                if _is_index_or_crossref_marker(
                                    explicit_inner=explicit_inner,
                                    effective_label=eff_label,
                                    col_header=col_hdr,
                                    is_index_table=is_index_table,
                                    line_before=before,
                                    line_after=after,
                                ):
                                    continue

                                if _is_known_auto_filled_field(
                                    eff_label,
                                    context_text=f"{row_plain_ctx} {kv_key} {col_hdr}",
                                    table_context=table_context,
                                    profile=profile,
                                    assets=asset_list,
                                    project_meta=project_meta,
                                    is_dark_bid=is_dark_bid,
                                ):
                                    continue

                                results.append({
                                    "chapter_id": ch_id,
                                    "chapter_title": ch_title,
                                    "sub_section": current_sub_section,
                                    "location": loc_str,
                                    "label": eff_label,
                                    "raw_marker": raw_marker,
                                    "snippet": _make_snippet(row_stripped, raw_marker),
                                })
                        else:
                            cell_clean = _strip_md_inline(cell_raw).strip()
                            if cell_clean and _BARE_CELL_TODO_RE.match(cell_clean):
                                eff_label = kv_key or col_hdr or "待补充内容"
                                if _is_index_or_crossref_marker(
                                    explicit_inner="",
                                    effective_label=eff_label,
                                    col_header=col_hdr,
                                    is_index_table=is_index_table,
                                    line_before="",
                                    line_after="",
                                ):
                                    continue

                                if _is_known_auto_filled_field(
                                    eff_label,
                                    context_text=f"{row_plain_ctx} {kv_key} {col_hdr}",
                                    table_context=table_context,
                                    profile=profile,
                                    assets=asset_list,
                                    project_meta=project_meta,
                                    is_dark_bid=is_dark_bid,
                                ):
                                    continue

                                results.append({
                                    "chapter_id": ch_id,
                                    "chapter_title": ch_title,
                                    "sub_section": current_sub_section,
                                    "location": loc_str,
                                    "label": eff_label,
                                    "raw_marker": cell_clean,
                                    "snippet": _make_snippet(row_stripped, cell_clean),
                                })

                    i += 1
                continue

            # 非表格行：先检查是否为表题注或子标题
            cap = _looks_like_table_caption(raw_line)
            sub_h = _looks_like_subsection_heading(raw_line)

            if sub_h:
                current_sub_section = sub_h
                prose_para_idx = 0
                pending_table_caption = cap if cap else ""
                caption_blank_gap = 0
                i += 1
                continue

            if cap:
                pending_table_caption = cap
                caption_blank_gap = 0
                # 如果表题注自身不含待补标记则直接推进
                if not _BRACKET_TODO_RE.search(stripped) and not _PROSE_KV_TODO_RE.match(stripped):
                    i += 1
                    continue
            else:
                pending_table_caption = ""
                caption_blank_gap = 0

            # 正文段落行扫描
            prose_para_idx += 1
            kv_prefix = ""
            m_kv_pre = _PROSE_KV_PREFIX_RE.match(stripped)
            if m_kv_pre:
                cand_key = _strip_md_inline(m_kv_pre.group(1)).strip()
                if cand_key and len(cand_key) <= 24 and not _BRACKET_TODO_RE.search(cand_key):
                    kv_prefix = cand_key

            line_matches = list(_BRACKET_TODO_RE.finditer(stripped))
            if line_matches:
                for m in line_matches:
                    pre = (m.group("pre_cn") or m.group("pre_en") or "").strip()
                    if pre and _TODO_NEGATION_PREFIX_RE.search(pre):
                        continue
                    raw_marker = m.group(0)
                    explicit_inner = (m.group("inner_cn") or m.group("inner_en") or "").strip()
                    before = stripped[: m.start()]
                    after = stripped[m.end() :]
                    local_kv_key = ""
                    m_local_kv = _PROSE_LOCAL_KV_RE.search(before)
                    if m_local_kv:
                        cand_local = _strip_md_inline(m_local_kv.group(1)).strip()
                        if cand_local and len(cand_local) <= 24 and not _BRACKET_TODO_RE.search(cand_local):
                            local_kv_key = cand_local
                    active_kv = local_kv_key or kv_prefix
                    eff_label = explicit_inner or active_kv or "待补充内容"

                    if _is_index_or_crossref_marker(
                        explicit_inner=explicit_inner,
                        effective_label=eff_label,
                        col_header="",
                        is_index_table=False,
                        line_before=before,
                        line_after=after,
                    ):
                        continue

                    if _is_known_auto_filled_field(
                        eff_label,
                        context_text=f"{stripped} {current_sub_section}",
                        table_context=current_sub_section,
                        profile=profile,
                        assets=asset_list,
                        project_meta=project_meta,
                        is_dark_bid=is_dark_bid,
                    ):
                        continue

                    loc_str = (
                        f"正文第{prose_para_idx}段 · {active_kv}"
                        if active_kv and active_kv != eff_label
                        else f"正文第{prose_para_idx}段"
                    )
                    results.append({
                        "chapter_id": ch_id,
                        "chapter_title": ch_title,
                        "sub_section": current_sub_section,
                        "location": loc_str,
                        "label": eff_label,
                        "raw_marker": raw_marker,
                        "snippet": _make_snippet(stripped, raw_marker),
                    })
            else:
                m_kv_todo = _PROSE_KV_TODO_RE.match(stripped)
                if m_kv_todo:
                    eff_label = _strip_md_inline(m_kv_todo.group("key")).strip() or "待补充内容"
                    raw_marker = m_kv_todo.group("marker").strip()
                    if not _is_index_or_crossref_marker(
                        explicit_inner="",
                        effective_label=eff_label,
                        col_header="",
                        is_index_table=False,
                        line_before=stripped[: m_kv_todo.start("marker")],
                        line_after="",
                    ) and not _is_known_auto_filled_field(
                        eff_label,
                        context_text=f"{stripped} {current_sub_section}",
                        table_context=current_sub_section,
                        profile=profile,
                        assets=asset_list,
                        project_meta=project_meta,
                        is_dark_bid=is_dark_bid,
                    ):
                        results.append({
                            "chapter_id": ch_id,
                            "chapter_title": ch_title,
                            "sub_section": current_sub_section,
                            "location": f"正文第{prose_para_idx}段",
                            "label": eff_label,
                            "raw_marker": raw_marker,
                            "snippet": _make_snippet(stripped, raw_marker),
                        })

            i += 1

    return results


def build_export_readiness_report(
    *,
    project_id: str,
    template: str,
    is_dark_bid: bool,
    chapters: list[tuple[str, str] | tuple[str, str, str]],
    profile: CompanyProfile | None,
    assets: list[CompanyAsset],
    project_meta: dict[str, Any] | None = None,
    today: date | None = None,
) -> dict[str, Any]:
    """构建导出前就绪度与风险检查报告（POST /api/company/projects/{id}/export-check）。"""
    field_map = resolve_profile_field_map(profile)

    # 统一归一化为 (title, content) 二元组供现有占位符/证照/暗标检查复用，同时保留完整三元组给精准定位扫描
    normalized_title_content: list[tuple[str, str]] = []
    for ch in chapters:
        if len(ch) >= 3:
            normalized_title_content.append((str(ch[1] or ""), str(ch[2] or "")))
        else:
            normalized_title_content.append((str(ch[0] or ""), str(ch[1] or "")))

    referenced_placeholders_order: list[str] = []
    placeholder_chapters: dict[str, list[str]] = {}
    placeholder_raw_hits = 0

    referenced_cert_slots_order: list[str] = []
    cert_slot_chapters: dict[str, list[str]] = {}
    cert_slot_keywords: dict[str, set[str]] = {}
    cert_raw_hits = 0

    for ch_title, ch_content in normalized_title_content:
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
            for item in find_referenced_expired_assets(normalized_title_content, assets, today=today)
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

    literal_leaks = scan_dark_bid_literal_leaks(normalized_title_content, profile) if is_dark_bid else []
    dark_bid_guard = {
        "active": bool(is_dark_bid),
        "blocked_placeholder_count": placeholder_raw_hits if is_dark_bid else 0,
        "blocked_cert_count": cert_raw_hits if is_dark_bid else 0,
        "literal_leaks": literal_leaks,
    }

    pending_manual_items = scan_pending_manual_items(
        chapters,
        profile=profile,
        assets=assets,
        project_meta=project_meta,
        is_dark_bid=is_dark_bid,
    )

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
        "pending_manual_items": pending_manual_items,
        "pending_manual_count": len(pending_manual_items),
    }
