"""多源检索“有啥补充啥”模板字段匹配引擎（本地企业库优先 + 隐私护栏 + RAG & LLM 零幻觉抽取）。

安全与隐私铁律：
1. 第一优先级：本地确定性匹配 `CompanyProfile` 与 `CompanyAsset`。
   敏感字段（`legal_rep_id_no`、`authorized_rep_id_no`、`bank_account`、`shareholders`
   以及 `is_sensitive=True` 的证照 `cert_no` / `notes`）仅在本地匹配填入，
   **绝不**外发给外部 LLM，也绝不交给 LLM 猜测。
2. 第二优先级：仅对非敏感未命中字段执行知识库（RAG）检索 + 脱敏企业上下文
   （`build_llm_safe_company_context`）+ LLM 严格事实抽取；若 LLM 未配置或不可用，
   自动优雅降级为基于知识库原文的确定性关键词/表格事实抽取，绝不崩溃。
3. 零幻觉原则：资料中没有明确依据的字段一律保持空白（`status="unfilled"`）。
"""
from __future__ import annotations

import json
import logging
import re
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from core.settings import get_settings, normalize_embedding_protocol
from services.company_vault import (
    COMPANY_PLACEHOLDER_RE,
    build_llm_safe_company_context,
    get_slot_label,
    load_profile_assets,
    normalize_shareholders,
    resolve_profile_field_map,
)
from services.llm_factory import get_llm_gateway
from services.models import CompanyAsset, CompanyProfile, KnowledgeBase
from services.template_filler.models import FilledField, TemplateSlot

logger = logging.getLogger(__name__)

# ── 常量定义 ──────────────────────────────────────────────────────────

_SENSITIVE_PLACEHOLDER_KEYS: frozenset[str] = frozenset({
    "company.bank_account",
    "legal_rep.id_no",
    "authorized_rep.id_no",
    "shareholders.table",
})

# 明确指向他方或本项目招标元信息，绝不能误填我方企业档案的排除词
_NON_BIDDER_EXCLUSION_TERMS: tuple[str, ...] = (
    "招标人",
    "采购人",
    "采购单位",
    "招标代理",
    "代理机构",
    "甲方",
    "业主单位",
    "客户名称",
    "买方",
    "需方",
    "发包人",
    "项目名称",
    "工程名称",
    "标段名称",
    "项目编号",
    "招标编号",
    "采购编号",
    "交货地址",
    "收货地址",
    "送货地址",
    "项目地址",
    "实施地点",
    "开标时间",
    "投标截止",
    "合同名称",
)

# 明确属于敏感 PII/财务账号/股东的关键词（此类槽位永远不交给外部 LLM）
_SENSITIVE_LABEL_MARKERS: tuple[str, ...] = (
    "身份证",
    "证件号",
    "证件码",
    "银行账号",
    "开户账号",
    "基本户账号",
    "基本账户账号",
    "对公账号",
    "股东",
    "出资人",
    "持股比例",
    "认缴出资",
)

# LLM 反幻觉过滤：模型若输出以下无效占位/推辞文本，一律视作未命中
_INVALID_EXTRACTED_VALUES: frozenset[str] = frozenset({
    "",
    "无",
    "暂无",
    "未知",
    "未提供",
    "未提及",
    "资料未提及",
    "无相关资料",
    "未找到",
    "不详",
    "待补",
    "待补充",
    "待填",
    "待填写",
    "请填写",
    "n/a",
    "na",
    "none",
    "null",
    "unknown",
    "-",
    "--",
    "/",
    "\\",
})

_INVALID_VALUE_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"^[【\[\(（]\s*(?:待补|待填|请填|暂无|未知)"),
    re.compile(r"^(?:资料|文档|知识库|档案)中?(?:未提及|未提供|无相关|没有|暂无)"),
    re.compile(r"^_{2,}$"),
)

# 常见资质关键词 -> slot_key 提示
_CERT_SLOT_KEYWORDS: tuple[tuple[tuple[str, ...], str], ...] = (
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

_LLM_BATCH_SIZE = 25


# ── 工具与清洗函数 ────────────────────────────────────────────────────

def _norm_label(text: str) -> str:
    """去除空白、括号说明（如 '（盖章）'）和标点，保留核心中英文语义。"""
    s = (text or "").strip().lower()
    s = re.sub(r"[（(][^）)]{0,16}[）)]", "", s)
    s = re.sub(r"[\s\u3000\xa0：:·•*※★☆\-—_/\\|]+", "", s)
    return s


def _norm_text_keep_space(text: str) -> str:
    return re.sub(r"[\s\u3000\xa0]+", " ", (text or "")).strip()


def _is_sensitive_slot(slot: TemplateSlot) -> bool:
    """判断该槽位是否属于敏感 PII/银行账号/股东信息（严禁发给外部 LLM）。"""
    # Mustache 敏感占位符
    m = COMPANY_PLACEHOLDER_RE.search(slot.current_value or "")
    if m and m.group(1).strip() in _SENSITIVE_PLACEHOLDER_KEYS:
        return True

    combined = f"{slot.label} {slot.context_hint}"
    norm = _norm_label(combined)
    if any(marker in norm for marker in _SENSITIVE_LABEL_MARKERS):
        return True
    # 独立标签 "账号" 在银行/开户上下文中属于敏感字段
    label_norm = _norm_label(slot.label)
    if label_norm in ("账号", "银行账户", "收款账号") and not any(
        w in norm for w in ("登录", "系统账号", "平台账号", "用户名")
    ):
        return True
    return False


def _is_clean_extracted_value(val: str) -> bool:
    s = (val or "").strip()
    if not s:
        return False
    if s.lower() in _INVALID_EXTRACTED_VALUES:
        return False
    for pat in _INVALID_VALUE_PATTERNS:
        if pat.search(s):
            return False
    return True


def _collect_sensitive_secrets(
    profile: CompanyProfile | None,
    assets: list[CompanyAsset],
) -> list[str]:
    """收集本地敏感明文串，用于在调用外部 LLM 前做最终深度防泄露检查。"""
    secrets: list[str] = []
    if profile is not None:
        for attr in ("legal_rep_id_no", "authorized_rep_id_no", "bank_account"):
            val = str(getattr(profile, attr, "") or "").strip()
            if len(val) >= 6:
                secrets.append(val)
        for sh in normalize_shareholders(getattr(profile, "shareholders", None) or []):
            id_no = str(sh.get("id_no") or "").strip()
            if len(id_no) >= 6:
                secrets.append(id_no)
    for asset in assets:
        if bool(getattr(asset, "is_sensitive", False)):
            cno = str(getattr(asset, "cert_no", "") or "").strip()
            if len(cno) >= 6:
                secrets.append(cno)
    return secrets


def _sanitize_text_for_llm(text: str, secrets: list[str]) -> str:
    """防御性脱敏：绝不允许任何敏感明文串出现在发往外部 LLM 的文本中。"""
    if not text or not secrets:
        return text
    cleaned = text
    for sec in secrets:
        if sec in cleaned:
            cleaned = cleaned.replace(sec, "[已脱敏]")
    return cleaned


# ── 第一优先级：本地企业档案与证照确定性直填 ──────────────────────────

async def load_default_company_vault(
    db: AsyncSession | None,
) -> tuple[CompanyProfile | None, list[CompanyAsset]]:
    """加载默认企业档案及关联证照（优先 is_default=True，无默认时回退最早创建的档案）。"""
    if db is None:
        return None, []
    profile = (
        await db.execute(
            select(CompanyProfile)
            .where(CompanyProfile.is_default.is_(True))
            .order_by(CompanyProfile.created_at.asc())
            .limit(1)
        )
    ).scalars().first()
    if profile is None:
        profile = (
            await db.execute(
                select(CompanyProfile)
                .order_by(CompanyProfile.created_at.asc())
                .limit(1)
            )
        ).scalars().first()
    if profile is None:
        return None, []
    assets = await load_profile_assets(db, str(profile.id))
    return profile, assets


def _match_shareholders_table_slot(
    slot: TemplateSlot,
    profile: CompanyProfile | None,
    *,
    allow_sensitive: bool,
) -> tuple[str, str, str] | None:
    """本地直填《股东名册/股权结构表》多行单元格（敏感数据，永不外发 LLM）。"""
    if profile is None or slot.section_type != "table_row":
        return None
    table_title = str(slot.anchor.get("table_title") or "")
    col_header = str(slot.anchor.get("col_header") or "")
    combined = f"{table_title} {slot.context_hint}"
    if not any(k in combined for k in ("股东", "股权", "出资人", "持股比例")):
        return None
    if not allow_sensitive:
        return None

    shareholders = normalize_shareholders(getattr(profile, "shareholders", None) or [])
    row_idx = int(slot.anchor.get("row_data_index") or 0)
    if row_idx < 1 or row_idx > len(shareholders):
        return None

    sh = shareholders[row_idx - 1]
    ch = _norm_label(col_header)
    if any(k in ch for k in ("证件", "身份证", "信用代码", "证号")):
        val = sh.get("id_no", "")
        ev = f"企业档案 - 股东第{row_idx}行证件号"
    elif any(k in ch for k in ("类型", "性质", "类别")):
        val = sh.get("shareholder_type", "")
        ev = f"企业档案 - 股东第{row_idx}行类型"
    elif any(k in ch for k in ("比例", "占比", "持股")):
        val = sh.get("ratio", "")
        ev = f"企业档案 - 股东第{row_idx}行持股比例"
    elif any(k in ch for k in ("出资", "金额", "资本", "认缴")):
        val = sh.get("capital", "")
        ev = f"企业档案 - 股东第{row_idx}行出资额"
    elif any(k in ch for k in ("股东", "姓名", "名称")):
        val = sh.get("name", "")
        ev = f"企业档案 - 股东第{row_idx}行名称"
    else:
        return None

    if val:
        return val, "企业档案", ev
    return None


def _format_asset_summary(asset: CompanyAsset, *, allow_sensitive: bool) -> str:
    title = str(asset.title or get_slot_label(asset.slot_key)).strip()
    parts: list[str] = []
    if not (asset.is_sensitive and not allow_sensitive):
        cno = str(asset.cert_no or "").strip()
        if cno:
            parts.append(f"编号：{cno}")
    exp = str(asset.expires_at or "").strip()
    if exp:
        parts.append(f"有效期至：{exp}")
    if parts:
        return f"{title}（{'，'.join(parts)}）"
    return title


def _find_matching_asset(
    query_text: str,
    assets: list[CompanyAsset],
) -> CompanyAsset | None:
    if not assets or not query_text:
        return None
    q_low = _norm_label(query_text)
    if not q_low:
        return None

    # 1. 按标准槽位关键词匹配
    for keywords, slot_key in _CERT_SLOT_KEYWORDS:
        if any(kw.replace(" ", "") in q_low for kw in keywords):
            for asset in assets:
                if str(asset.slot_key or "").strip().lower() == slot_key:
                    return asset

    # 2. 按证照标题或槽位中文名子串匹配
    best_asset: CompanyAsset | None = None
    best_score = 0
    for asset in assets:
        title_norm = _norm_label(str(asset.title or ""))
        slot_lbl_norm = _norm_label(get_slot_label(str(asset.slot_key or "")))
        score = 0
        if title_norm and (title_norm in q_low or q_low in title_norm):
            score = max(score, min(len(title_norm), len(q_low)) + 10)
        if slot_lbl_norm and (slot_lbl_norm in q_low or q_low in slot_lbl_norm):
            score = max(score, min(len(slot_lbl_norm), len(q_low)) + 6)
        # 检查数字型号如 9001 / 27001 / 14001 / 45001 / 20000 / cmmi
        for token in re.findall(r"(?:iso\d{4,5}|cmmi\d?|高新|安防|涉密|软著|等保)", q_low):
            if token in title_norm or token in slot_lbl_norm:
                score += 12
        if score > best_score:
            best_score = score
            best_asset = asset

    return best_asset if best_score >= 6 else None


def _match_company_asset_slot(
    slot: TemplateSlot,
    assets: list[CompanyAsset],
    *,
    allow_sensitive: bool,
) -> tuple[str, str, str] | None:
    """从企业证照库匹配资质证书名称、编号、发证机关、有效期等信息。"""
    if not assets:
        return None

    label_norm = _norm_label(slot.label)
    ctx_norm = _norm_label(slot.context_hint)
    col_header = str(slot.anchor.get("col_header") or "")
    col_norm = _norm_label(col_header)
    table_title = str(slot.anchor.get("table_title") or "")

    # 场景 A：资质证书清单表（table_row）
    if slot.section_type == "table_row" and any(
        k in f"{table_title} {slot.context_hint}"
        for k in ("资质", "证书", "认证", "体系")
    ):
        # 过滤非身份证类的资质证书资产
        cert_assets = [
            a
            for a in assets
            if str(a.slot_key or "").lower()
            not in (
                "legal_rep_id_front",
                "legal_rep_id_back",
                "authorized_rep_id_front",
                "authorized_rep_id_back",
                "shareholder_id",
            )
            and (allow_sensitive or not bool(a.is_sensitive))
        ]
        # 优先按同行已有信息匹配具体证照（如左列写了 "ISO9001质量管理体系认证"）
        peer_matched = _find_matching_asset(f"{slot.label} {slot.context_hint}", cert_assets)
        target_asset = peer_matched
        if target_asset is None and not bool(slot.anchor.get("has_row_subject")):
            # 空白资质清单表按行序号顺序填充
            row_idx = int(slot.anchor.get("row_data_index") or 0)
            if 1 <= row_idx <= len(cert_assets):
                target_asset = cert_assets[row_idx - 1]

        if target_asset is not None:
            is_sens_blocked = bool(target_asset.is_sensitive) and not allow_sensitive
            title = str(target_asset.title or get_slot_label(target_asset.slot_key)).strip()
            if any(k in col_norm for k in ("编号", "证号", "号码")):
                val = "" if is_sens_blocked else str(target_asset.cert_no or "").strip()
                if val:
                    return val, "企业证照", f"企业证照 - {title}（证书编号）"
            elif any(k in col_norm for k in ("有效期", "截止", "到期")):
                val = str(target_asset.expires_at or "").strip()
                if val:
                    return val, "企业证照", f"企业证照 - {title}（有效期）"
            elif any(k in col_norm for k in ("发证机关", "颁发", "发证单位", "认证机构", "机构")):
                val = str(target_asset.issued_by or "").strip()
                if val:
                    return val, "企业证照", f"企业证照 - {title}（发证机关）"
            elif any(k in col_norm for k in ("发证日期", "颁证日期", "取证日期", "获证日期")):
                val = str(target_asset.issue_date or "").strip()
                if val:
                    return val, "企业证照", f"企业证照 - {title}（发证日期）"
            elif any(k in col_norm for k in ("名称", "资质", "证书", "体系", "认证", "项目")):
                if title:
                    return title, "企业证照", f"企业证照 - {title}"
            elif any(k in col_norm for k in ("响应", "情况", "是否具备", "是否拥有", "说明")):
                summary = _format_asset_summary(target_asset, allow_sensitive=allow_sensitive)
                if summary:
                    return f"具备，{summary}", "企业证照", f"企业证照 - {title}"

    # 场景 B：键值表或段落直接询问特定资质证书属性
    if any(
        k in f"{label_norm} {ctx_norm}"
        for k in (
            "iso",
            "cmmi",
            "资质",
            "证书",
            "体系认证",
            "质量管理体系",
            "环境管理体系",
            "信息安全管理",
            "高新技术",
        )
    ):
        # 避免把响应表里的 "偏离情况" 错填成证书摘要
        if any(k in col_norm for k in ("偏离", "备注")):
            return None
        asset = _find_matching_asset(f"{slot.label} {slot.context_hint}", assets)
        if asset is not None:
            is_sens_blocked = bool(asset.is_sensitive) and not allow_sensitive
            title = str(asset.title or get_slot_label(asset.slot_key)).strip()
            if any(k in label_norm for k in ("编号", "证号", "号码")):
                val = "" if is_sens_blocked else str(asset.cert_no or "").strip()
                if val:
                    return val, "企业证照", f"企业证照 - {title}（证书编号）"
            elif any(k in label_norm for k in ("有效期", "截止", "到期")):
                val = str(asset.expires_at or "").strip()
                if val:
                    return val, "企业证照", f"企业证照 - {title}（有效期）"
            elif any(k in label_norm for k in ("发证机关", "颁发", "认证机构")):
                val = str(asset.issued_by or "").strip()
                if val:
                    return val, "企业证照", f"企业证照 - {title}（发证机关）"
            elif any(k in label_norm for k in ("发证日期", "颁证日期", "获证日期")):
                val = str(asset.issue_date or "").strip()
                if val:
                    return val, "企业证照", f"企业证照 - {title}（发证日期）"
            else:
                summary = _format_asset_summary(asset, allow_sensitive=allow_sensitive)
                if summary:
                    return summary, "企业证照", f"企业证照 - {title}"

    return None


def _match_company_profile_slot(
    slot: TemplateSlot,
    profile: CompanyProfile | None,
    assets: list[CompanyAsset],
    *,
    allow_sensitive: bool,
) -> tuple[str, str, str] | None:
    """第一优先级：严格本地确定性匹配企业档案与证照。

    返回 `(filled_value, source, evidence)` 或 `None`。
    """
    # 1. Mustache 明确企业占位符 {{company.*}} / {{legal_rep.*}} / {{authorized_rep.*}}
    m_ph = COMPANY_PLACEHOLDER_RE.search(slot.current_value or "")
    if m_ph and profile is not None:
        key = m_ph.group(1).strip()
        if key in _SENSITIVE_PLACEHOLDER_KEYS and not allow_sensitive:
            return None
        field_map = resolve_profile_field_map(profile)
        entry = field_map.get(key)
        if entry is not None:
            val, zh_label = entry
            if val and val != "__TABLE__":
                return val, "企业档案", f"企业基础档案 - {zh_label}"
        return None

    # 2. 股东名册多行表
    sh_hit = _match_shareholders_table_slot(slot, profile, allow_sensitive=allow_sensitive)
    if sh_hit is not None:
        return sh_hit

    # 3. 企业资质证照库匹配（含证书表和单个证书字段）
    asset_hit = _match_company_asset_slot(slot, assets, allow_sensitive=allow_sensitive)
    if asset_hit is not None:
        return asset_hit

    if profile is None:
        return None

    # 4. 避免把多行清单表（如业绩表、主要人员表、参数响应表）中的非企业基础列误填为企业档案
    if slot.section_type == "table_row":
        table_ctx = f"{slot.anchor.get('table_title') or ''} {slot.context_hint}"
        if any(
            k in table_ctx
            for k in (
                "业绩",
                "案例",
                "人员",
                "团队",
                "技术参数",
                "参数响应",
                "偏离",
                "报价",
                "分项",
                "清单",
                "设备",
                "需求",
            )
        ):
            # 仅当列名显式写 "供应商名称"/"投标人名称" 等才允许匹配企业名
            col_norm = _norm_label(str(slot.anchor.get("col_header") or ""))
            if col_norm not in ("供应商名称", "供应商全称", "投标人名称", "投标人全称", "响应人名称"):
                return None

    raw_label = slot.label or ""
    norm = _norm_label(raw_label)
    if not norm:
        return None

    # 排除明确指向招标人/采购人/项目名称/交货地址等非投标企业档案的标签
    if any(excl in norm for excl in _NON_BIDDER_EXCLUSION_TERMS):
        return None

    ctx_norm = _norm_label(slot.context_hint)

    def _get(attr: str) -> str:
        return str(getattr(profile, attr, "") or "").strip()

    # 上下文角色识别：是否处于法定代表人 / 授权代表分组中
    is_legal_ctx = any(k in norm for k in ("法定代表人", "法人代表")) or (
        ("法定代表人" in ctx_norm or "法人代表" in ctx_norm)
        and not any(k in norm for k in ("授权", "委托", "代理", "公司", "企业", "供应商", "投标人", "开户"))
    )
    is_auth_ctx = any(
        k in norm for k in ("授权代表", "授权委托人", "委托代理人", "被授权人", "投标代表", "代理人")
    ) or (
        any(k in ctx_norm for k in ("授权代表", "委托代理人", "被授权人"))
        and not any(k in norm for k in ("法定代表人", "法人代表", "公司", "企业", "供应商", "投标人", "开户"))
    )

    # ── 敏感字段本地确定性直填（永不外发 LLM） ──
    # 法定代表人身份证号
    if is_legal_ctx and any(k in norm for k in ("身份证", "证件号", "证件码")):
        if allow_sensitive and _get("legal_rep_id_no"):
            return _get("legal_rep_id_no"), "企业档案", "企业基础档案 - 法定代表人身份证号（本地直填）"
        return None

    # 授权代表身份证号
    if is_auth_ctx and any(k in norm for k in ("身份证", "证件号", "证件码")):
        if allow_sensitive and _get("authorized_rep_id_no"):
            return _get("authorized_rep_id_no"), "企业档案", "企业基础档案 - 授权代表身份证号（本地直填）"
        return None

    # 基本户银行账号
    if (
        any(k in norm for k in ("银行账号", "开户账号", "基本户账号", "基本账户账号", "对公账号", "银行账户"))
        or (norm in ("账号", "账户号") and not any(k in ctx_norm for k in ("登录", "系统", "平台")))
    ):
        if allow_sensitive and _get("bank_account"):
            return _get("bank_account"), "企业档案", "企业基础档案 - 基本户银行账号（本地直填）"
        return None

    # ── 法定代表人公开字段 ──
    if is_legal_ctx:
        if any(k in norm for k in ("职务", "职位", "头衔")):
            if _get("legal_rep_title"):
                return _get("legal_rep_title"), "企业档案", "企业基础档案 - 法定代表人职务"
            return None
        if any(k in norm for k in ("电话", "手机", "联系方式")):
            if _get("legal_rep_phone"):
                return _get("legal_rep_phone"), "企业档案", "企业基础档案 - 法定代表人电话"
            return None
        if norm in ("法定代表人", "法人代表", "法定代表人姓名", "法人代表姓名", "法人姓名", "姓名") or (
            any(k in norm for k in ("法定代表人", "法人代表"))
            and not any(k in norm for k in ("地址", "电话", "手机", "职务", "身份证", "证件", "邮箱", "日期", "授权"))
        ):
            if _get("legal_rep_name"):
                return _get("legal_rep_name"), "企业档案", "企业基础档案 - 法定代表人姓名"
            return None

    # ── 授权代表 / 委托代理人公开字段 ──
    if is_auth_ctx:
        if any(k in norm for k in ("职务", "职位", "头衔")):
            if _get("authorized_rep_title"):
                return _get("authorized_rep_title"), "企业档案", "企业基础档案 - 授权代表职务"
            return None
        if any(k in norm for k in ("电话", "手机", "联系方式")):
            val = _get("authorized_rep_phone") or _get("phone")
            if val:
                ev = "企业基础档案 - 授权代表电话" if _get("authorized_rep_phone") else "企业基础档案 - 企业联系电话"
                return val, "企业档案", ev
            return None
        if (
            norm in ("授权代表", "授权代表姓名", "委托代理人", "委托代理人姓名", "被授权人", "被授权人姓名", "授权委托人", "投标代表", "代理人", "姓名")
            or (
                any(k in norm for k in ("授权代表", "委托代理人", "被授权人", "授权委托人"))
                and not any(k in norm for k in ("地址", "电话", "手机", "职务", "身份证", "证件", "邮箱", "日期"))
            )
        ):
            if _get("authorized_rep_name"):
                return _get("authorized_rep_name"), "企业档案", "企业基础档案 - 授权代表姓名"
            return None

    # ── 通用企业基础字段 ──
    # 统一社会信用代码
    if any(k in norm for k in ("统一社会信用代码", "社会信用代码", "信用代码", "纳税人识别号", "税号", "营业执照号", "营业执照注册号", "组织机构代码")):
        if _get("credit_code"):
            return _get("credit_code"), "企业档案", "企业基础档案 - 统一社会信用代码"
        return None

    # 开户银行
    if any(k in norm for k in ("开户银行", "开户行", "基本户开户行", "基本存款账户开户行", "银行名称")):
        if _get("bank_name"):
            return _get("bank_name"), "企业档案", "企业基础档案 - 开户银行"
        return None

    # 企业简称（必须在企业名称之前检查）
    if any(k in norm for k in ("企业简称", "公司简称", "单位简称", "供应商简称", "投标人简称")):
        if _get("short_name"):
            return _get("short_name"), "企业档案", "企业基础档案 - 企业简称"
        return None

    # 企业全称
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
        "响应人",
        "响应供应商",
        "响应供应商名称",
        "报价人名称",
        "报价人",
        "竞标人名称",
        "竞标人",
        "乙方",
        "乙方名称",
        "申请单位",
        "申报单位",
        "填报单位",
        "承建单位",
        "投标企业名称",
    ) or (
        any(k in norm for k in ("供应商名称", "供应商全称", "投标人名称", "投标人全称", "企业名称", "企业全称", "公司名称", "单位名称", "响应人名称"))
    ):
        if _get("name"):
            return _get("name"), "企业档案", "企业基础档案 - 企业全称"
        return None

    # 注册资本
    if any(k in norm for k in ("注册资本", "注册资金")):
        if _get("registered_capital"):
            return _get("registered_capital"), "企业档案", "企业基础档案 - 注册资本"
        return None

    # 成立日期
    if any(k in norm for k in ("成立日期", "成立时间", "注册日期", "注册时间", "设立日期")):
        if _get("established_date"):
            return _get("established_date"), "企业档案", "企业基础档案 - 成立日期"
        return None

    # 企业类型
    if any(k in norm for k in ("企业类型", "公司类型", "单位性质", "企业性质", "经济性质", "主体类型")):
        if _get("company_type"):
            return _get("company_type"), "企业档案", "企业基础档案 - 企业类型"
        return None

    # 经营范围
    if any(k in norm for k in ("经营范围", "业务范围", "主营业务范围")):
        if _get("business_scope"):
            return _get("business_scope"), "企业档案", "企业基础档案 - 经营范围"
        return None

    # 电子邮箱
    if any(k in norm for k in ("电子邮箱", "企业邮箱", "公司邮箱", "联系邮箱", "邮箱", "email", "mail")):
        if _get("email"):
            return _get("email"), "企业档案", "企业基础档案 - 企业电子邮箱"
        return None

    # 企业官网
    if any(k in norm for k in ("企业官网", "公司官网", "官网", "网址", "网站", "website")):
        if _get("website"):
            return _get("website"), "企业档案", "企业基础档案 - 企业官网"
        return None

    # 邮政编码
    if any(k in norm for k in ("邮政编码", "邮编", "zipcode", "postcode")):
        if _get("postal_code"):
            return _get("postal_code"), "企业档案", "企业基础档案 - 邮政编码"
        return None

    # 注册地址 / 联系地址
    if (
        any(k in norm for k in ("注册地址", "企业地址", "公司地址", "单位地址", "办公地址", "通讯地址", "联系地址", "详细地址", "住所"))
        or norm == "地址"
    ):
        if _get("registered_address"):
            return _get("registered_address"), "企业档案", "企业基础档案 - 注册地址"
        return None

    # 联系人 / 联系人电话
    if norm in ("联系人", "联系人姓名", "项目联系人", "业务联系人", "投标联系人"):
        if _get("authorized_rep_name"):
            return _get("authorized_rep_name"), "企业档案", "企业基础档案 - 授权代表/联系人姓名"
        return None

    if any(k in norm for k in ("联系人电话", "联系人手机", "联系手机")):
        val = _get("authorized_rep_phone") or _get("phone")
        if val:
            ev = "企业基础档案 - 授权代表电话" if _get("authorized_rep_phone") else "企业基础档案 - 企业联系电话"
            return val, "企业档案", ev
        return None

    # 通用联系电话
    if (
        any(k in norm for k in ("企业电话", "公司电话", "单位电话", "联系电话", "固定电话", "办公电话", "座机", "联系方式"))
        or norm in ("电话", "手机", "手机号码", "联系电话号码")
    ):
        val = _get("phone") or _get("authorized_rep_phone")
        if val:
            ev = "企业基础档案 - 企业联系电话" if _get("phone") else "企业基础档案 - 授权代表电话"
            return val, "企业档案", ev
        return None

    # 5. 企业自定义扩展字段 extra_fields
    extra = profile.extra_fields if isinstance(profile.extra_fields, dict) else {}
    for ek, ev_raw in extra.items():
        ek_norm = _norm_label(str(ek))
        val = str(ev_raw or "").strip()
        if not ek_norm or not val:
            continue
        if ek_norm == norm or (len(ek_norm) >= 3 and (ek_norm in norm or norm in ek_norm)):
            return val, "企业档案", f"企业扩展字段 - {ek}"

    return None


# ── 第二优先级：知识库（RAG）检索 ─────────────────────────────────────

def _tokenize_zh_en(text: str) -> set[str]:
    """轻量中英文分词（单字 + 中文双字词组 + 英文数字词），用于本地切片兜底打分。"""
    raw = (text or "").lower()
    tokens: set[str] = set()
    for m in re.finditer(r"[a-z0-9]+(?:[._/-][a-z0-9]+)*", raw):
        tok = m.group(0)
        if len(tok) >= 2:
            tokens.add(tok)
    for seg in re.findall(r"[\u4e00-\u9fff]+", raw):
        if len(seg) == 1:
            tokens.add(seg)
        else:
            for i in range(len(seg) - 1):
                tokens.add(seg[i : i + 2])
            if len(seg) <= 8:
                tokens.add(seg)
    return tokens


async def _local_chunk_keyword_search(
    vector_store: Any,
    kb_items: list[tuple[str, str]],
    queries: list[str],
    top_k: int = 8,
    max_chunks_per_kb: int = 400,
) -> list[dict[str, Any]]:
    """无外部 Embedding 或向量检索未命中时，直接扫描 Chroma 原文切片做关键词打分召回。"""
    if not kb_items or not queries:
        return []

    query_token_sets = [_tokenize_zh_en(q) for q in queries if q and q.strip()]
    query_token_sets = [ts for ts in query_token_sets if ts]
    if not query_token_sets:
        return []

    scored_map: dict[str, dict[str, Any]] = {}
    for kb_name, collection_name in kb_items:
        try:
            total = await vector_store.count(collection_name)
        except Exception:
            continue
        if total <= 0:
            continue

        offset = 0
        page_size = 100
        scanned = 0
        while offset < total and scanned < max_chunks_per_kb:
            try:
                ids, texts, metas = await vector_store.read_chunks_page(
                    collection_name, limit=min(page_size, max_chunks_per_kb - scanned), offset=offset
                )
            except Exception:
                break
            if not ids:
                break
            offset += len(ids)
            scanned += len(ids)

            for idx, doc_text in enumerate(texts):
                if not doc_text or not doc_text.strip():
                    continue
                doc_tokens = _tokenize_zh_en(doc_text)
                if not doc_tokens:
                    continue
                best_q_score = 0.0
                for q_tokens in query_token_sets:
                    overlap = len(q_tokens & doc_tokens)
                    if overlap > 0:
                        score = overlap / max(1.0, len(q_tokens) ** 0.6)
                        if score > best_q_score:
                            best_q_score = score
                if best_q_score <= 0:
                    continue

                meta = (
                    dict(metas[idx])
                    if (idx < len(metas) and isinstance(metas[idx], dict))
                    else {}
                )
                source = str(meta.get("source") or meta.get("filename") or kb_name).strip() or kb_name
                dedup_key = f"{collection_name}:{doc_text[:120]}"
                prev = scored_map.get(dedup_key)
                if prev is None or best_q_score > prev["score"]:
                    scored_map[dedup_key] = {
                        "text": doc_text,
                        "score": best_q_score,
                        "kb_name": kb_name,
                        "source": source,
                        "metadata": {**meta, "kb_name": kb_name, "source": source},
                    }

    ranked = sorted(scored_map.values(), key=lambda x: x["score"], reverse=True)
    return ranked[:top_k]


async def retrieve_knowledge_snippets(
    db: AsyncSession | None,
    queries: list[str],
    *,
    kb_names: list[str] | None = None,
    top_k: int = 12,
) -> list[dict[str, Any]]:
    """按 `kb_names` 过滤（留空查全部）从知识库召回最相关文档切片。

    - 若 Embedding 已配置，优先走项目 `HybridRetriever` 向量+BM25 检索；
    - 若 Embedding 未配置、向量维度待重建或向量召回为空，自动回退至 Chroma 原文切片关键词检索；
    - 任何底层异常均优雅降级，绝不中断主流程。
    """
    clean_queries = list(dict.fromkeys(_norm_text_keep_space(q) for q in queries if q and q.strip()))
    if not clean_queries or db is None:
        return []
    # 用户显式传入空列表 [] 表示不关联任何知识库
    if kb_names is not None and len(kb_names) == 0:
        return []

    try:
        rows = (await db.execute(select(KnowledgeBase))).scalars().all()
    except Exception as exc:
        logger.warning("读取知识库列表失败: %s", exc)
        return []

    if not rows:
        return []

    if kb_names is not None:
        wanted = {str(n).strip() for n in kb_names if str(n).strip()}
        selected_kbs = [
            kb
            for kb in rows
            if (kb.name and kb.name.strip() in wanted) or (str(kb.id) in wanted)
        ]
    else:
        selected_kbs = list(rows)

    kb_items = [
        (str(kb.name or "知识库").strip(), str(kb.collection_name or "").strip())
        for kb in selected_kbs
        if kb.collection_name
    ]
    if not kb_items:
        return []

    try:
        from core.rag_engine.vector_store import VectorStore

        vector_store = VectorStore(persist_dir=str(get_settings().get_chroma_dir()))
    except Exception as exc:
        logger.warning("初始化 VectorStore 失败: %s", exc)
        return []

    # 1. 尝试向量检索（当 Embedding 已配置时）
    snippets_by_key: dict[str, dict[str, Any]] = {}
    try:
        from chromadb.errors import InvalidArgumentError
        from core.rag_engine.embedder import Embedder
        from core.rag_engine.retriever import HybridRetriever
        from services.model_hub import (
            DEFAULT_EMBEDDING_API_BASE,
            DEFAULT_EMBEDDING_MODEL,
            resolve_capability,
        )

        emb_cfg = resolve_capability("embedding")
        if emb_cfg.configured:
            protocol = normalize_embedding_protocol(
                emb_cfg.binding_config.get("protocol")
                if isinstance(emb_cfg.binding_config, dict)
                else "openai"
            )
            embedder = Embedder({
                "protocol": protocol,
                "model": (emb_cfg.model or "").strip() or DEFAULT_EMBEDDING_MODEL,
                "api_key": (emb_cfg.api_key or "").strip(),
                "api_base": (emb_cfg.api_base or "").strip() or DEFAULT_EMBEDDING_API_BASE,
                "custom_headers": emb_cfg.custom_headers,
            })
            retriever = HybridRetriever(vector_store=vector_store, embedder=embedder)

            # 控制查询总数，避免超大模板触发过多 embedding API 请求
            batched_queries = clean_queries[:12]
            per_query_k = max(3, min(6, top_k))
            for q in batched_queries:
                for kb_name, col_name in kb_items:
                    try:
                        hits = await retriever.retrieve(q, col_name, top_k=per_query_k)
                    except InvalidArgumentError as exc:
                        logger.warning("知识库 %s 向量维度不匹配，跳过向量查询: %s", kb_name, exc)
                        continue
                    except Exception as exc:
                        logger.warning("知识库 %s 向量查询失败: %s", kb_name, exc)
                        continue
                    for h in hits:
                        text = str(h.get("text") or h.get("content") or "").strip()
                        if not text:
                            continue
                        meta = h.get("metadata") if isinstance(h.get("metadata"), dict) else {}
                        source = str(meta.get("source") or meta.get("filename") or kb_name).strip() or kb_name
                        score = float(h.get("score") or 0.0)
                        dedup_key = f"{col_name}:{text[:120]}"
                        prev = snippets_by_key.get(dedup_key)
                        if prev is None or score > prev["score"]:
                            snippets_by_key[dedup_key] = {
                                "text": text,
                                "score": score,
                                "kb_name": kb_name,
                                "source": source,
                                "metadata": {**meta, "kb_name": kb_name, "source": source},
                            }
    except Exception as exc:
        logger.warning("知识库向量检索异常，切换本地切片关键词召回: %s", exc)

    # 2. 若向量检索无结果（如 Embedding 未配置或本地离线模式），回退至 Chroma 原文切片关键词检索
    if not snippets_by_key:
        return await _local_chunk_keyword_search(
            vector_store,
            kb_items,
            clean_queries,
            top_k=top_k,
        )

    ranked = sorted(snippets_by_key.values(), key=lambda x: x["score"], reverse=True)
    return ranked[:top_k]


# ── LLM 严格事实抽取 + 启发式兜底抽取 ─────────────────────────────────

def _build_queries_for_slots(slots: list[TemplateSlot]) -> list[str]:
    """为待填槽位构造简洁去重的 RAG 检索查询词。"""
    queries: list[str] = []
    seen: set[str] = set()
    for slot in slots:
        parts: list[str] = []
        table_title = str(slot.anchor.get("table_title") or "").strip()
        if table_title:
            parts.append(table_title)
        if slot.label:
            parts.append(slot.label)
        # 提取同行核心指标（若有）
        m_peer = re.search(r"同行信息:\s*([^|]+)", slot.context_hint or "")
        if m_peer:
            parts.append(m_peer.group(1)[:80])
        q = _norm_text_keep_space(" ".join(parts))[:120]
        if q and q not in seen:
            seen.add(q)
            queries.append(q)
    return queries


def _format_snippets_for_prompt(snippets: list[dict[str, Any]], max_chars: int = 8000) -> str:
    if not snippets:
        return ""
    blocks: list[str] = []
    total = 0
    for idx, item in enumerate(snippets, start=1):
        kb_name = str(item.get("kb_name") or "知识库")
        source = str(item.get("source") or "参考文档")
        text = str(item.get("text") or "").strip()
        if not text:
            continue
        block = f"[资料{idx}]（知识库：{kb_name}，文档：{source}）\n{text}"
        if total + len(block) > max_chars:
            remain = max_chars - total
            if remain > 120:
                blocks.append(block[:remain] + "...")
            break
        blocks.append(block)
        total += len(block)
    return "\n\n".join(blocks)


async def _extract_with_llm(
    slots: list[TemplateSlot],
    *,
    kb_snippets: list[dict[str, Any]],
    safe_company_context: str,
    extra_instruction: str,
    sensitive_secrets: list[str],
) -> dict[str, tuple[str, str, str]] | None:
    """调用 LLM 执行严格事实抽取（返回 None 表示 LLM 未配置或失败，触发启发式回退）。"""
    try:
        gateway = get_llm_gateway()
    except Exception as exc:
        logger.info("获取 LLMGateway 失败，回退至本地知识库事实抽取: %s", exc)
        return None

    has_creds_fn = getattr(gateway, "has_valid_credentials", None)
    if callable(has_creds_fn) and not has_creds_fn():
        logger.info("LLM 未配置有效 API Key，回退至本地知识库事实抽取")
        return None

    kb_text = _sanitize_text_for_llm(_format_snippets_for_prompt(kb_snippets), sensitive_secrets)
    company_text = _sanitize_text_for_llm(safe_company_context, sensitive_secrets)
    extra_text = _sanitize_text_for_llm((extra_instruction or "").strip(), sensitive_secrets)

    if not kb_text and not company_text and not extra_text:
        return {}

    system_prompt = (
        "你是严谨的企业需求书与标书模板事实填充专家，必须严格遵守“有啥补充啥、绝不胡编乱造”原则：\n"
        "1. 只能从给定的【知识库参考资料】、【企业公开档案摘要】和【用户补充说明】中提取明确、真实存在的事实数据。\n"
        "2. 资料中没有明确依据的字段，必须将 found 设为 false、value 设为空字符串 \"\"。\n"
        "3. 严禁推测、编造、估算任何技术参数、金额、日期、合同业绩、人员姓名、证书编号或“无偏离/完全满足”承诺。\n"
        "4. 返回的字段值必须简洁规范，适合直接写入 Word 表格单元格或段落填空处，不要输出多余解释或 Markdown 符号。\n"
        "5. 严格输出 JSON 对象，格式为：\n"
        '{"results": [{"field_id": "f_001", "found": true, "value": "真实值", "source": "知识库", "evidence": "来源文档名及简短依据"}]}'
    )

    extracted: dict[str, tuple[str, str, str]] = {}
    for start in range(0, len(slots), _LLM_BATCH_SIZE):
        batch = slots[start : start + _LLM_BATCH_SIZE]
        fields_payload = [
            {
                "field_id": s.field_id,
                "label": _sanitize_text_for_llm(s.label, sensitive_secrets),
                "section_type": s.section_type,
                "location": s.location,
                "context": _sanitize_text_for_llm(s.context_hint, sensitive_secrets),
            }
            for s in batch
        ]
        user_parts: list[str] = []
        if company_text:
            user_parts.append(f"【企业公开档案摘要】\n{company_text}")
        if kb_text:
            user_parts.append(f"【知识库参考资料】\n{kb_text}")
        if extra_text:
            user_parts.append(f"【用户补充说明】\n{extra_text}")
        user_parts.append(
            "【待填字段列表（JSON）】\n"
            + json.dumps(fields_payload, ensure_ascii=False, indent=2)
        )
        user_parts.append(
            "请逐项核对以上待填字段：仅对资料中有明确事实依据的字段返回 found=true 及真实 value；无依据一律 found=false, value=\"\"。"
        )
        messages = [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": "\n\n".join(user_parts)},
        ]

        try:
            resp = await gateway.collect_json(messages=messages, temperature=0.1)
        except Exception as exc:
            logger.warning("LLM 模板填充事实抽取失败，回退至本地抽取器: %s", exc)
            return None

        items = resp.get("results") if isinstance(resp, dict) else None
        if not isinstance(items, list):
            continue

        valid_ids = {s.field_id for s in batch}
        for item in items:
            if not isinstance(item, dict):
                continue
            fid = str(item.get("field_id") or "").strip()
            if fid not in valid_ids:
                continue
            found = bool(item.get("found"))
            val = str(item.get("value") or "").strip()
            if not found or not _is_clean_extracted_value(val):
                continue
            # 安全防线：若返回意外包含本地敏感明文，拒绝采用
            if any(sec in val for sec in sensitive_secrets):
                continue
            src = str(item.get("source") or "知识库").strip() or "知识库"
            ev = str(item.get("evidence") or "").strip()
            extracted[fid] = (val, src, ev or f"{src}事实抽取")

    return extracted


# ── 本地确定性知识库关键词/表格事实抽取器（LLM 未配置时的零幻觉降级） ──

def _parse_markdown_tables(text: str) -> list[tuple[list[str], list[list[str]]]]:
    """从知识库文本中解析 Markdown 表格，返回 `[(headers, data_rows), ...]`。"""
    tables: list[tuple[list[str], list[list[str]]]] = []
    lines = (text or "").splitlines()
    i = 0
    while i < len(lines):
        line = lines[i].strip()
        if line.startswith("|") and line.endswith("|") and i + 1 < len(lines):
            sep = lines[i + 1].strip()
            if re.match(r"^\|[\s:\-|]+\|$", sep):
                headers = [c.strip() for c in line.strip("|").split("|")]
                rows: list[list[str]] = []
                j = i + 2
                while j < len(lines):
                    rline = lines[j].strip()
                    if not (rline.startswith("|") and rline.endswith("|")):
                        break
                    cells = [c.strip() for c in rline.strip("|").split("|")]
                    if len(cells) < len(headers):
                        cells.extend([""] * (len(headers) - len(cells)))
                    rows.append(cells[: len(headers)])
                    j += 1
                if headers and rows:
                    tables.append((headers, rows))
                i = j
                continue
        i += 1
    return tables


def _extract_kv_pairs_from_text(text: str) -> list[tuple[str, str]]:
    """从文本中提取 `键：值` / `键为值` 事实对（按行和分号/句号切分）。"""
    pairs: list[tuple[str, str]] = []
    for raw_line in (text or "").splitlines():
        line = raw_line.strip().lstrip("-•*·0123456789.、)） ")
        if not line or line.startswith("|"):
            continue
        # 按分号/句号切分同行多组事实
        for seg in re.split(r"[；;。]", line):
            seg = seg.strip()
            if not seg:
                continue
            m = re.match(r"^([^\n：:，,。]{2,26}?)\s*[：:]\s*(.+)$", seg)
            if m:
                k = m.group(1).strip()
                v = m.group(2).strip().rstrip("。；;")
                if k and v and len(v) <= 200:
                    pairs.append((k, v))
                continue
            # 兼容自然句式如 "质保期为3年免费质保" / "系统可用性达到99.99%"
            m_nat = re.match(
                r"^([\u4e00-\u9fffA-Za-z0-9（）()]{3,20}?)(?:为|达到|不低于|不少于|支持)(.{2,120})$",
                seg,
            )
            if m_nat:
                k = m_nat.group(1).strip()
                verb_start = m_nat.start(2)
                # 保留 "支持/不低于/不少于/达到" 语义前缀，仅去掉连接词 "为"
                raw_mid = seg[m_nat.end(1) : verb_start]
                v_body = m_nat.group(2).strip().rstrip("。；;")
                v = v_body if raw_mid == "为" else f"{raw_mid}{v_body}"
                if k and v and len(v) <= 200:
                    pairs.append((k, v))
    return pairs


def _match_kv_in_pairs(
    target_keys: list[str],
    kv_pairs: list[tuple[str, str]],
) -> str | None:
    """在提取出的 `键：值` 对中按高置信度匹配目标标签。"""
    norm_targets = [_norm_label(k) for k in target_keys if _norm_label(k)]
    if not norm_targets:
        return None

    best_val: str | None = None
    best_score = 0
    for raw_k, raw_v in kv_pairs:
        nk = _norm_label(raw_k)
        if not nk:
            continue
        for nt in norm_targets:
            score = 0
            if nk == nt:
                score = 100 + len(nt)
            elif len(nt) >= 3 and len(nk) >= 3 and (nt in nk or nk in nt):
                # 防止短公共词误匹配（如 "名称" 匹配 "产品名称"），要求覆盖率 >= 0.55
                ratio = min(len(nt), len(nk)) / max(len(nt), len(nk))
                if ratio >= 0.55:
                    score = int(60 * ratio) + min(len(nt), len(nk))
            if score > best_score and _is_clean_extracted_value(raw_v):
                best_score = score
                best_val = raw_v
    return best_val if best_score >= 38 else None


def _heuristic_extract_from_snippets(
    slots: list[TemplateSlot],
    *,
    kb_snippets: list[dict[str, Any]],
    extra_instruction: str,
) -> dict[str, tuple[str, str, str]]:
    """无 LLM 时的确定性事实抽取器：仅从知识库切片与补充说明提取明确匹配事实，绝不编造。"""
    sources_corpus: list[tuple[str, str, str]] = []
    # (text, source_label, evidence_name)
    if extra_instruction and extra_instruction.strip():
        sources_corpus.append((extra_instruction.strip(), "补充说明", "用户补充说明"))
    for snip in kb_snippets:
        txt = str(snip.get("text") or "").strip()
        if txt:
            src_name = str(snip.get("source") or snip.get("kb_name") or "知识库文档")
            kb_name = str(snip.get("kb_name") or "知识库")
            sources_corpus.append((txt, "知识库", f"{kb_name} - {src_name}"))

    if not sources_corpus:
        return {}

    parsed_corpus: list[dict[str, Any]] = []
    for txt, src_label, ev_name in sources_corpus:
        parsed_corpus.append({
            "text": txt,
            "source": src_label,
            "evidence": ev_name,
            "kv_pairs": _extract_kv_pairs_from_text(txt),
            "tables": _parse_markdown_tables(txt),
        })

    results: dict[str, tuple[str, str, str]] = {}

    for slot in slots:
        col_header = str(slot.anchor.get("col_header") or "").strip()
        col_norm = _norm_label(col_header)
        row_data_idx = int(slot.anchor.get("row_data_index") or 0)
        table_title = str(slot.anchor.get("table_title") or "").strip()

        # 偏离情况/备注列在纯启发式下不轻易猜测“无偏离”，防止幻觉
        if slot.section_type == "table_row" and any(k in col_norm for k in ("偏离", "备注")):
            continue

        # 提取目标语义键（对于响应表，主指标通常是 label 中 ' - ' 左侧的指标名）
        target_keys: list[str] = []
        if slot.section_type == "table_row" and " - " in slot.label:
            subject_part, col_part = slot.label.split(" - ", 1)
            subject_clean = subject_part.strip()
            col_clean = col_part.strip()
            if any(k in _norm_label(col_clean) for k in ("响应", "参数", "实测", "指标值", "内容", "应答", "情况")):
                target_keys.append(subject_clean)
            else:
                target_keys.extend([f"{subject_clean}{col_clean}", col_clean, subject_clean])
        else:
            target_keys.append(slot.label)

        matched: tuple[str, str, str] | None = None

        # 1. 先尝试从文档中 Markdown 表格对位提取（特别适合业绩表、人员表、参数表）
        if slot.section_type == "table_row" and col_norm:
            for item in parsed_corpus:
                for headers, rows in item["tables"]:
                    norm_headers = [_norm_label(h) for h in headers]
                    # 匹配目标列
                    target_col_i: int | None = None
                    for hi, nh in enumerate(norm_headers):
                        if nh and (nh == col_norm or col_norm in nh or nh in col_norm):
                            target_col_i = hi
                            break
                    if target_col_i is None and any(
                        k in col_norm for k in ("响应", "参数值", "实际参数", "实测")
                    ):
                        for hi, nh in enumerate(norm_headers):
                            if any(k in nh for k in ("参数", "指标值", "响应", "配置", "规格")):
                                target_col_i = hi
                                break
                    if target_col_i is None:
                        continue

                    # 若同行已有主题指标（如 "并发处理能力"），按行文本匹配
                    has_subject = bool(slot.anchor.get("has_row_subject"))
                    if has_subject and target_keys:
                        subj_norm = _norm_label(target_keys[0])
                        for r in rows:
                            row_joined = _norm_label(" ".join(r))
                            if subj_norm and subj_norm in row_joined:
                                cand = r[target_col_i].strip()
                                if _is_clean_extracted_value(cand):
                                    matched = (cand, item["source"], item["evidence"])
                                    break
                    elif not has_subject and row_data_idx >= 1 and row_data_idx <= len(rows):
                        # 空白多行清单表（如业绩表）：需至少有 2 个业务表头重合才按行对位
                        slot_headers = slot.anchor.get("table_headers") or []
                        slot_ctx_norm = _norm_label(
                            f"{table_title} {' '.join(str(h) for h in slot_headers)} {slot.context_hint}"
                        )
                        header_overlap = sum(
                            1
                            for nh in norm_headers
                            if nh and nh not in ("序号", "编号", "no") and nh in slot_ctx_norm
                        )
                        if header_overlap >= 2:
                            cand = rows[row_data_idx - 1][target_col_i].strip()
                            if _is_clean_extracted_value(cand):
                                matched = (cand, item["source"], item["evidence"])
                    if matched:
                        break
                if matched:
                    break

        # 2. 再尝试按 `键：值` 事实对精准匹配
        if matched is None:
            for item in parsed_corpus:
                val = _match_kv_in_pairs(target_keys, item["kv_pairs"])
                if val:
                    matched = (val, item["source"], item["evidence"])
                    break

        if matched is not None:
            results[slot.field_id] = matched

    return results


# ── 统一调度入口 ──────────────────────────────────────────────────────

async def match_template_slots(
    slots: list[TemplateSlot],
    *,
    db: AsyncSession | None,
    kb_names: list[str] | None = None,
    extra_instruction: str | None = None,
    allow_sensitive: bool = True,
) -> list[FilledField]:
    """执行两级“有啥补充啥”匹配：
    1. 本地企业档案 + 证照库确定性直填（敏感字段严格本地处理，绝不外发 LLM）；
    2. 剩余非敏感槽位经知识库（RAG）检索 + 脱敏企业上下文 + LLM 严格事实抽取（或无 LLM 时本地抽取回退）。
    """
    profile, assets = await load_default_company_vault(db)
    sensitive_secrets = _collect_sensitive_secrets(profile, assets)

    filled_map: dict[str, FilledField] = {}
    remaining_for_rag: list[TemplateSlot] = []

    # 第一优先级：本地确定性企业档案与证照库直填
    for slot in slots:
        hit = _match_company_profile_slot(
            slot,
            profile,
            assets,
            allow_sensitive=allow_sensitive,
        )
        if hit is not None:
            val, src, ev = hit
            filled_map[slot.field_id] = FilledField(
                field_id=slot.field_id,
                location=slot.location,
                section_type=slot.section_type,
                label=slot.label,
                filled_value=val,
                status="filled",
                source=src,
                evidence=ev,
                current_value=slot.current_value,
                context_hint=slot.context_hint,
                anchor=slot.anchor,
            )
            continue

        # 敏感槽位即使本地企业档案未填，也绝不发往外部 LLM 或 RAG
        if _is_sensitive_slot(slot):
            filled_map[slot.field_id] = FilledField(
                field_id=slot.field_id,
                location=slot.location,
                section_type=slot.section_type,
                label=slot.label,
                filled_value="",
                status="unfilled",
                source="",
                evidence="",
                current_value=slot.current_value,
                context_hint=slot.context_hint,
                anchor=slot.anchor,
            )
            continue

        remaining_for_rag.append(slot)

    # 第二优先级：知识库检索 + LLM 严格事实抽取（有啥补充啥，优雅回退）
    rag_hits: dict[str, tuple[str, str, str]] = {}
    if remaining_for_rag:
        queries = _build_queries_for_slots(remaining_for_rag)
        kb_snippets = await retrieve_knowledge_snippets(
            db,
            queries,
            kb_names=kb_names,
            top_k=14,
        )
        safe_company_ctx = build_llm_safe_company_context(profile, assets)
        clean_extra = (extra_instruction or "").strip()

        if kb_snippets or safe_company_ctx or clean_extra:
            llm_out = await _extract_with_llm(
                remaining_for_rag,
                kb_snippets=kb_snippets,
                safe_company_context=safe_company_ctx,
                extra_instruction=clean_extra,
                sensitive_secrets=sensitive_secrets,
            )
            if llm_out is not None:
                rag_hits.update(llm_out)
            else:
                # LLM 未配置或不可用时，回退至基于知识库原文的确定性关键词/表格抽取
                rag_hits.update(
                    _heuristic_extract_from_snippets(
                        remaining_for_rag,
                        kb_snippets=kb_snippets,
                        extra_instruction=clean_extra,
                    )
                )

    for slot in remaining_for_rag:
        hit = rag_hits.get(slot.field_id)
        if hit is not None and _is_clean_extracted_value(hit[0]):
            val, src, ev = hit
            filled_map[slot.field_id] = FilledField(
                field_id=slot.field_id,
                location=slot.location,
                section_type=slot.section_type,
                label=slot.label,
                filled_value=val,
                status="filled",
                source=src,
                evidence=ev,
                current_value=slot.current_value,
                context_hint=slot.context_hint,
                anchor=slot.anchor,
            )
        else:
            filled_map[slot.field_id] = FilledField(
                field_id=slot.field_id,
                location=slot.location,
                section_type=slot.section_type,
                label=slot.label,
                filled_value="",
                status="unfilled",
                source="",
                evidence="",
                current_value=slot.current_value,
                context_hint=slot.context_hint,
                anchor=slot.anchor,
            )

    # 严格按原槽位顺序返回
    return [filled_map[s.field_id] for s in slots]


# ── 定向单字段 / 勾选多字段 AI 优化重填（其余字段 100% 锁定） ────────────

def _build_queries_for_refill(
    slots: list[TemplateSlot],
    instruction: str,
) -> list[str]:
    """为定向重填字段构造 RAG 检索词：结合槽位语义与用户定向优化指令。"""
    queries = _build_queries_for_slots(slots)
    clean_instr = _norm_text_keep_space(instruction)
    if clean_instr:
        seen = set(queries)
        instr_q = clean_instr[:120]
        if instr_q and instr_q not in seen:
            queries.append(instr_q)
            seen.add(instr_q)
        for slot in slots[:6]:
            combo = _norm_text_keep_space(f"{slot.label} {clean_instr}")[:120]
            if combo and combo not in seen:
                queries.append(combo)
                seen.add(combo)
    return queries


def _apply_local_instruction_fallback(
    existing_value: str,
    instruction: str,
) -> tuple[str, str] | None:
    """无 LLM 时的确定性定向改写降级（字数精简 / 要点化整理），绝不编造新事实。"""
    val = (existing_value or "").strip()
    instr = (instruction or "").strip()
    if not val or not instr:
        return None

    # 1. 字数上限约束（如 "精简至80字以内" / "控制在50字内"）
    m_len = re.search(r"(\d{1,4})\s*字(?:以内|以下|内|左右)?", instr)
    if m_len:
        limit = int(m_len.group(1))
        if 8 <= limit < len(val):
            candidate = val[:limit]
            # 优先在句末/分号/逗号边界截断，保持语意完整
            min_cut = max(4, int(limit * 0.6))
            cut_pos = -1
            for sep in ("。", "；", ";", "，", ",", "、", " "):
                pos = candidate.rfind(sep)
                if pos >= min_cut:
                    cut_pos = max(cut_pos, pos + (1 if sep == "。" else 0))
            trimmed = (candidate[:cut_pos] if cut_pos > 0 else candidate).rstrip("，,、；; ")
            if trimmed and trimmed != val:
                return trimmed, f"本地规则精简（≤{limit}字）"

    # 2. 要点化 / 分条 / 表格化要点表述
    if any(k in instr for k in ("要点", "分条", "分点", "清单", "条目", "列表", "表格化")):
        parts = [p.strip() for p in re.split(r"[；;。\n]+", val) if p.strip()]
        if len(parts) >= 2:
            formatted = "\n".join(f"{idx}. {part}" for idx, part in enumerate(parts, start=1))
            if formatted != val:
                return formatted, "本地规则要点化整理"

    return None


async def _refill_with_llm(
    target_fields: list[FilledField],
    *,
    locked_context_fields: list[FilledField],
    local_vault_hints: dict[str, tuple[str, str, str]],
    kb_snippets: list[dict[str, Any]],
    safe_company_context: str,
    instruction: str,
    sensitive_secrets: list[str],
) -> dict[str, tuple[str, str, str]] | None:
    """调用 LLM 仅针对 `target_fields` 执行带优化指令的定向重填/改写。

    返回 `None` 表示 LLM 未配置或调用异常，触发本地规则回退。
    """
    try:
        gateway = get_llm_gateway()
    except Exception as exc:
        logger.info("定向重填获取 LLMGateway 失败，回退至本地规则: %s", exc)
        return None

    has_creds_fn = getattr(gateway, "has_valid_credentials", None)
    if callable(has_creds_fn) and not has_creds_fn():
        logger.info("LLM 未配置有效 API Key，定向重填回退至本地知识库与规则")
        return None

    kb_text = _sanitize_text_for_llm(_format_snippets_for_prompt(kb_snippets), sensitive_secrets)
    company_text = _sanitize_text_for_llm(safe_company_context, sensitive_secrets)
    clean_instr = _sanitize_text_for_llm((instruction or "").strip(), sensitive_secrets)
    has_existing = any(bool((f.filled_value or "").strip()) for f in target_fields)

    if not kb_text and not company_text and not clean_instr and not has_existing:
        return {}

    # 仅摘取少量非敏感已锁定字段作为只读上下文，帮助理解当前标书/需求书背景
    locked_ctx_lines: list[str] = []
    for lf in locked_context_fields:
        if len(locked_ctx_lines) >= 12:
            break
        val = (lf.filled_value or "").strip()
        if not val or _is_sensitive_slot(lf.to_slot()):
            continue
        safe_lbl = _sanitize_text_for_llm(lf.label or lf.field_id, sensitive_secrets)
        safe_val = _sanitize_text_for_llm(val[:160], sensitive_secrets)
        locked_ctx_lines.append(f"- {safe_lbl}：{safe_val}")
    locked_ctx_text = "\n".join(locked_ctx_lines)

    system_prompt = (
        "你是严谨的企业需求书与标书模板定向字段优化专家，必须严格遵守以下铁律：\n"
        "1. 只允许针对【待定向优化字段列表（JSON）】中的字段生成新值，绝不输出或修改任何其他字段。\n"
        "2. 严格按【用户定向优化指令】改写、精简、结构化或补充字段内容，同时 100% 立足于给定的"
        "【知识库参考资料】、【企业公开档案摘要】、【当前模板已锁定背景字段】及各字段的 current_filled_value。\n"
        "3. 零幻觉红线：严禁编造任何未出现在资料中的技术参数、金额、日期、客户业绩、人员信息或证书编号；"
        "若某空字段在资料中无任何真实依据，必须将 found 设为 false、value 设为空字符串 \"\"。\n"
        "4. 返回的 value 必须简洁规范、可直接写入 Word 表格单元格或段落填空处，不要输出 Markdown 代码块或额外解释。\n"
        "5. 严格输出 JSON 对象，格式为：\n"
        '{"results": [{"field_id": "f_001", "found": true, "value": "优化后的真实值", "source": "AI定向优化", "evidence": "依据文档或优化说明"}]}'
    )

    effective_instr = (
        clean_instr
        if clean_instr
        else "请结合最新知识库参考资料与企业公开档案，重新核对并优化目标字段的填充表述，使其更准确规范。"
    )

    extracted: dict[str, tuple[str, str, str]] = {}
    for start in range(0, len(target_fields), _LLM_BATCH_SIZE):
        batch = target_fields[start : start + _LLM_BATCH_SIZE]
        fields_payload: list[dict[str, Any]] = []
        for fld in batch:
            item: dict[str, Any] = {
                "field_id": fld.field_id,
                "label": _sanitize_text_for_llm(fld.label, sensitive_secrets),
                "section_type": fld.section_type,
                "location": fld.location,
                "context": _sanitize_text_for_llm(fld.context_hint, sensitive_secrets),
                "current_filled_value": _sanitize_text_for_llm(
                    (fld.filled_value or "").strip(), sensitive_secrets
                ),
                "current_source": _sanitize_text_for_llm(
                    (fld.source or "").strip(), sensitive_secrets
                ),
            }
            hint = local_vault_hints.get(fld.field_id)
            if hint is not None:
                item["company_vault_reference"] = _sanitize_text_for_llm(
                    hint[0], sensitive_secrets
                )
            fields_payload.append(item)

        user_parts: list[str] = []
        if company_text:
            user_parts.append(f"【企业公开档案摘要】\n{company_text}")
        if kb_text:
            user_parts.append(f"【知识库参考资料】\n{kb_text}")
        if locked_ctx_text:
            user_parts.append(
                f"【当前模板已锁定背景字段（仅供上下文参考，严禁修改）】\n{locked_ctx_text}"
            )
        user_parts.append(f"【用户定向优化指令】\n{effective_instr}")
        user_parts.append(
            "【待定向优化字段列表（JSON）】\n"
            + json.dumps(fields_payload, ensure_ascii=False, indent=2)
        )
        user_parts.append(
            "请仅针对上述待定向优化字段逐项返回优化后的真实 value；无依据的空字段一律返回 found=false, value=\"\"。"
        )
        messages = [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": "\n\n".join(user_parts)},
        ]

        try:
            resp = await gateway.collect_json(messages=messages, temperature=0.2)
        except Exception as exc:
            logger.warning("LLM 模板定向优化失败，回退至本地规则: %s", exc)
            return None

        items = resp.get("results") if isinstance(resp, dict) else None
        if not isinstance(items, list):
            continue

        valid_ids = {f.field_id for f in batch}
        for item in items:
            if not isinstance(item, dict):
                continue
            fid = str(item.get("field_id") or "").strip()
            if fid not in valid_ids:
                continue
            found = bool(item.get("found"))
            val = str(item.get("value") or "").strip()
            if not found or not _is_clean_extracted_value(val):
                continue
            if any(sec in val for sec in sensitive_secrets):
                continue
            src = str(item.get("source") or "AI定向优化").strip() or "AI定向优化"
            ev = str(item.get("evidence") or "").strip()
            if not ev:
                ev = f"AI 定向优化（{clean_instr[:40]}）" if clean_instr else "AI 定向优化"
            extracted[fid] = (val, src, ev)

    return extracted


async def refill_template_slots(
    target_fields: list[FilledField],
    *,
    locked_fields: list[FilledField] | None = None,
    db: AsyncSession | None,
    kb_names: list[str] | None = None,
    instruction: str = "",
    allow_sensitive: bool = True,
) -> dict[str, tuple[str, str, str]]:
    """仅对指定 `target_fields` 执行定向 AI 优化/重填，返回 `field_id -> (value, source, evidence)`。

    安全与锁定保证：
    1. 敏感字段绝不外发 LLM 或 RAG；仅在 `allow_sensitive=True` 时走本地企业档案/证照库确定性匹配。
    2. 返回结果键集合严格受限于 `target_fields`，其余锁定字段绝对不会被修改。
    """
    if not target_fields:
        return {}

    profile, assets = await load_default_company_vault(db)
    sensitive_secrets = _collect_sensitive_secrets(profile, assets)
    clean_instr = (instruction or "").strip()

    results: dict[str, tuple[str, str, str]] = {}
    non_sensitive_targets: list[FilledField] = []
    non_sensitive_slots: list[TemplateSlot] = []
    local_vault_hints: dict[str, tuple[str, str, str]] = {}

    for fld in target_fields:
        slot = fld.to_slot()
        if _is_sensitive_slot(slot):
            # 敏感字段严格本地直填，永不进入 RAG 或外部 LLM
            if allow_sensitive:
                hit = _match_company_profile_slot(
                    slot,
                    profile,
                    assets,
                    allow_sensitive=True,
                )
                if hit is not None:
                    results[fld.field_id] = hit
            continue

        non_sensitive_targets.append(fld)
        non_sensitive_slots.append(slot)
        safe_hit = _match_company_profile_slot(
            slot,
            profile,
            assets,
            allow_sensitive=False,
        )
        if safe_hit is not None:
            local_vault_hints[fld.field_id] = safe_hit

    if not non_sensitive_targets:
        return results

    queries = _build_queries_for_refill(non_sensitive_slots, clean_instr)
    kb_snippets = await retrieve_knowledge_snippets(
        db,
        queries,
        kb_names=kb_names,
        top_k=14,
    )
    safe_company_ctx = build_llm_safe_company_context(profile, assets)

    llm_out = await _refill_with_llm(
        non_sensitive_targets,
        locked_context_fields=list(locked_fields or []),
        local_vault_hints=local_vault_hints,
        kb_snippets=kb_snippets,
        safe_company_context=safe_company_ctx,
        instruction=clean_instr,
        sensitive_secrets=sensitive_secrets,
    )

    if llm_out is not None:
        for fld in non_sensitive_targets:
            fid = fld.field_id
            if fid in llm_out:
                results[fid] = llm_out[fid]
            elif not (fld.filled_value or "").strip() and not clean_instr and fid in local_vault_hints:
                results[fid] = local_vault_hints[fid]
    else:
        # LLM 未配置或异常：优雅降级至本地知识库关键词/表格抽取 + 确定性格式指令规则
        heuristic_hits = _heuristic_extract_from_snippets(
            non_sensitive_slots,
            kb_snippets=kb_snippets,
            extra_instruction=clean_instr,
        )
        for fld in non_sensitive_targets:
            fid = fld.field_id
            existing_val = (fld.filled_value or "").strip()
            candidate_val = ""
            candidate_src = ""
            candidate_ev = ""
            if fid in heuristic_hits:
                candidate_val, candidate_src, candidate_ev = heuristic_hits[fid]
            elif existing_val:
                candidate_val = existing_val
                candidate_src = fld.source or "本地规则"
                candidate_ev = fld.evidence or ""
            elif fid in local_vault_hints:
                candidate_val, candidate_src, candidate_ev = local_vault_hints[fid]

            if not candidate_val:
                continue

            base_for_rule = (
                candidate_val
                if (fid in heuristic_hits and candidate_src == "补充说明")
                else (existing_val or candidate_val)
            )
            if clean_instr:
                local_rewritten = _apply_local_instruction_fallback(base_for_rule, clean_instr)
                if local_rewritten is not None:
                    new_val, note = local_rewritten
                    ev = f"{candidate_ev} · {note}" if candidate_ev else note
                    results[fid] = (new_val, "AI定向优化（本地规则）", ev)
                    continue

            if fid in heuristic_hits or (not existing_val and fid in local_vault_hints):
                results[fid] = (candidate_val, candidate_src, candidate_ev)

    target_id_set = {f.field_id for f in target_fields}
    return {fid: val for fid, val in results.items() if fid in target_id_set}
