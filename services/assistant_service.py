"""BidMaster-Pro 通用智能问答助手服务（确定性 9 模块知识引擎 + 规则文件归类 + 可选脱敏 LLM 增强）。

核心设计约束：
1. 纯文本 + 页面上下文（current_route / current_tab / history），绝不接收文件字节流或本地文件探针参数。
2. 离线确定性规则引擎覆盖全部 9 大模块与文件归类问答（<5ms），以简洁清晰的中文纯文本/轻量分点作答，不返回专用卡片结构。
3. 文件归类类问题内部复用 `advise_placement_rules(query=message)`，并严格保留 `forbidden_or_redact` 不可降级安全红线（严禁为底价表、透明公章、CA 私钥、全员身份证/薪资花名册生成任何上传路由）。
4. 可选 LLM 模式在调用外部模型前强制经 `redact_pii_for_llm()` 脱敏 `message`、`history` 与规则草稿；严格白名单校验所有返回 `actions[].route`；超时或失败自动静默回退规则引擎。
"""
from __future__ import annotations

import asyncio
import json
import logging
import re
from typing import Any, Literal
from urllib.parse import parse_qsl, quote, unquote, urlencode, urlsplit

from pydantic import BaseModel, Field

from services.company_vault import is_valid_slot_key
from services.placement_advisor import advise_placement_rules, redact_pii_for_llm

logger = logging.getLogger(__name__)

# ── 输入裁切与安全限制 ────────────────────────────────────────────────
MAX_MESSAGE_CHARS = 2000
MAX_HISTORY_TURNS = 8
MAX_HISTORY_ITEM_CHARS = 1200
MAX_ACTIONS = 4
MAX_SUGGESTIONS = 3
DEFAULT_LLM_TIMEOUT = 10.0

# ── 严格前端路由白名单 ────────────────────────────────────────────────
ALLOWED_ASSISTANT_PATHS: frozenset[str] = frozenset({
    "/dashboard",
    "/news",
    "/interpret",
    "/generate",
    "/export",
    "/check",
    "/format",
    "/template-filler",
    "/knowledge",
    "/settings",
    "/admin",
})

ALLOWED_QUERY_KEYS_BY_PATH: dict[str, frozenset[str]] = {
    "/dashboard": frozenset(),
    "/news": frozenset({"tab", "view"}),
    "/interpret": frozenset({"tab", "view"}),
    "/generate": frozenset({"tab", "drawer", "view"}),
    "/export": frozenset({"tab", "view"}),
    "/check": frozenset({"mode", "tab", "view"}),
    "/format": frozenset({"tab", "mode", "view"}),
    "/template-filler": frozenset({"tab", "view"}),
    "/knowledge": frozenset({"tab", "section", "slot", "suggest_kb"}),
    "/settings": frozenset({"tab", "view", "section"}),
    "/admin": frozenset({"tab", "sub"}),
}

_ALLOWED_QUERY_VALUES: dict[tuple[str, str], frozenset[str]] = {
    ("/knowledge", "tab"): frozenset({"kb", "profile", "assets"}),
    ("/knowledge", "section"): frozenset({"sensitive", "basic", "bank", "reps"}),
    ("/generate", "tab"): frozenset({"outline", "generate"}),
    ("/generate", "drawer"): frozenset({"supplement"}),
    ("/check", "mode"): frozenset({"project", "upload"}),
    ("/format", "tab"): frozenset({"format", "check", "diff", "revision"}),
    ("/format", "mode"): frozenset({"format", "pdf", "check", "diff", "beautify"}),
    ("/settings", "tab"): frozenset({
        "llm", "agents", "skills", "templates", "preferences",
        "rbac", "users", "usage", "connection",
    }),
    ("/settings", "view"): frozenset({"agents", "skills"}),
    ("/admin", "tab"): frozenset({"overview", "projects", "usage", "members"}),
}

_SAFE_SLUG_RE = re.compile(r"^[a-zA-Z0-9_-]{1,32}$")
_FORBIDDEN_URL_TOKENS: tuple[str, ...] = (
    "http:",
    "https:",
    "javascript:",
    "data:",
    "vbscript:",
    "file:",
    "//",
    "\\",
    "..",
    "<",
    ">",
)

# ── Pydantic 请求模型（纯文本 + 路由上下文，严禁含文件上传/探针参数） ──

class AssistantHistoryItem(BaseModel):
    role: Literal["user", "assistant"]
    content: str = ""


class AssistantChatRequest(BaseModel):
    message: str
    history: list[AssistantHistoryItem] = Field(default_factory=list)
    current_route: str = ""
    current_tab: str = ""
    use_llm: bool = True


# ── 路由白名单校验与净化 ──────────────────────────────────────────────

def _contains_control_chars(text: str) -> bool:
    return any(ord(ch) < 32 or ord(ch) == 127 for ch in text)


def _has_forbidden_url_token(raw: str) -> bool:
    if not raw or _contains_control_chars(raw):
        return True
    low = raw.lower()
    if any(tok in low for tok in _FORBIDDEN_URL_TOKENS):
        return True
    # 同时检查 URL 解码后的内容，防止 %2e%2e / %5c / javascript%3a 等绕过
    decoded = unquote(raw)
    if _contains_control_chars(decoded):
        return True
    decoded_low = decoded.lower()
    return any(tok in decoded_low for tok in _FORBIDDEN_URL_TOKENS)


def sanitize_assistant_route(route: str | None) -> str:
    """严格按前端路由白名单净化跳转路径；非法/外链/越权路径返回空串。"""
    if not isinstance(route, str):
        return ""
    raw = route.strip()
    if not raw or not raw.startswith("/"):
        return ""
    if _has_forbidden_url_token(raw):
        return ""

    parsed = urlsplit(raw)
    if parsed.scheme or parsed.netloc or parsed.fragment:
        return ""

    raw_path = parsed.path
    if ":" in raw_path:
        return ""
    if raw_path == "/":
        pathname = "/dashboard"
    else:
        pathname = raw_path.rstrip("/")
        if not pathname:
            pathname = "/dashboard"

    if pathname not in ALLOWED_ASSISTANT_PATHS:
        return ""

    if not parsed.query:
        return pathname

    allowed_keys = ALLOWED_QUERY_KEYS_BY_PATH.get(pathname, frozenset())
    if not allowed_keys:
        return pathname

    clean_pairs: list[tuple[str, str]] = []
    seen_keys: set[str] = set()
    for key, val in parse_qsl(parsed.query, keep_blank_values=False):
        k = key.strip()
        v = val.strip()
        if not k or not v or k not in allowed_keys or k in seen_keys:
            continue
        if len(v) > 120 or _has_forbidden_url_token(v):
            continue

        enum_allowed = _ALLOWED_QUERY_VALUES.get((pathname, k))
        if enum_allowed is not None:
            v_norm = v.lower()
            if v_norm not in enum_allowed:
                continue
            v = v_norm
        elif pathname == "/knowledge" and k == "slot":
            v_norm = v.lower()
            if not is_valid_slot_key(v_norm):
                continue
            v = v_norm
        elif pathname == "/knowledge" and k == "suggest_kb":
            if len(v) > 64 or "/" in v or "\\" in v:
                continue
        else:
            if not _SAFE_SLUG_RE.match(v):
                continue

        seen_keys.add(k)
        clean_pairs.append((k, v))

    if not clean_pairs:
        return pathname
    return f"{pathname}?{urlencode(clean_pairs, quote_via=quote)}"


def _sanitize_actions(
    raw_actions: Any,
    *,
    allowed_routes_subset: set[str] | None = None,
    max_items: int = MAX_ACTIONS,
) -> list[dict[str, str]]:
    """校验、净化并去重助手返回的快捷跳转动作。"""
    if not isinstance(raw_actions, list):
        return []
    result: list[dict[str, str]] = []
    seen_routes: set[str] = set()
    for entry in raw_actions:
        if not isinstance(entry, dict):
            continue
        safe_route = sanitize_assistant_route(entry.get("route"))
        if not safe_route or safe_route in seen_routes:
            continue
        if allowed_routes_subset is not None and safe_route not in allowed_routes_subset:
            continue
        label = str(entry.get("label") or "").strip()
        if not label:
            label = _default_action_label(safe_route)
        label = label[:40]
        seen_routes.add(safe_route)
        result.append({"label": label, "route": safe_route})
        if len(result) >= max_items:
            break
    return result


def _default_action_label(route: str) -> str:
    path = route.split("?", 1)[0]
    labels = {
        "/dashboard": "返回工作台",
        "/news": "前往标讯中心",
        "/interpret": "前往招标解读",
        "/generate": "前往投标生成",
        "/export": "前往标书导出",
        "/check": "前往标书合规审查",
        "/format": "前往 Word 排版",
        "/template-filler": "前往需求书填充",
        "/knowledge": "前往知识库",
        "/settings": "前往平台设置",
        "/admin": "前往管理中心",
    }
    return labels.get(path, "前往对应页面")


def _sanitize_suggestions(raw_suggestions: Any, fallback: list[str]) -> list[str]:
    if not isinstance(raw_suggestions, list):
        return list(fallback[:MAX_SUGGESTIONS])
    cleaned: list[str] = []
    seen: set[str] = set()
    for item in raw_suggestions:
        if not isinstance(item, str):
            continue
        s = item.strip()
        if len(s) < 3 or len(s) > 64 or s in seen:
            continue
        seen.add(s)
        cleaned.append(s)
        if len(cleaned) >= MAX_SUGGESTIONS:
            break
    return cleaned or list(fallback[:MAX_SUGGESTIONS])


# ── 页面上下文与历史裁切 ──────────────────────────────────────────────

def _normalize_context(current_route: str, current_tab: str) -> tuple[str, str]:
    raw_route = (current_route or "").strip()
    raw_tab = (current_tab or "").strip().lower()
    if not raw_route:
        return ("", raw_tab)

    parsed = urlsplit(raw_route)
    path = parsed.path.strip()
    if path == "/":
        path = "/dashboard"
    else:
        path = path.rstrip("/")
        if not path:
            path = "/dashboard"
    if path not in ALLOWED_ASSISTANT_PATHS:
        path = ""

    if not raw_tab and parsed.query:
        q = dict(parse_qsl(parsed.query, keep_blank_values=False))
        raw_tab = (q.get("tab") or q.get("mode") or q.get("view") or "").strip().lower()
    if raw_tab and not _SAFE_SLUG_RE.match(raw_tab):
        raw_tab = ""
    return (path, raw_tab)


def _normalize_history(history: list[Any] | None) -> list[dict[str, str]]:
    if not history:
        return []
    deduped: list[dict[str, str]] = []
    for entry in history:
        if isinstance(entry, AssistantHistoryItem):
            role = entry.role
            content = entry.content
        elif isinstance(entry, dict):
            role = str(entry.get("role") or "").strip()
            content = str(entry.get("content") or "")
        else:
            continue
        if role not in ("user", "assistant"):
            continue
        trimmed = content.strip()[:MAX_HISTORY_ITEM_CHARS]
        if not trimmed:
            continue
        # 清洗连续同角色项（如失败请求残留的孤立 user），确保严格角色交替
        if deduped and deduped[-1]["role"] == role:
            deduped[-1] = {"role": role, "content": trimmed}
        else:
            deduped.append({"role": role, "content": trimmed})

    # 清洗末尾孤立 user 项：调用模型网关时会在 history 后追加本次 user 消息，防止尾部连续 user 报 400
    while deduped and deduped[-1]["role"] == "user":
        deduped.pop()

    cleaned = deduped[-MAX_HISTORY_TURNS:]
    while cleaned and cleaned[0]["role"] == "assistant":
        cleaned.pop(0)
    return cleaned


# ── 文件归类意图识别（与操作/教程类问题严格区分） ───────────────────────

_FORBIDDEN_STRICT_KEYWORDS: tuple[str, ...] = (
    "底价", "成本价", "成本核算", "毛利", "利润率", "折扣底线", "内部核价", "采购底价", "报价底价",
    "电子公章", "透明底公章", "透明底章", "公章原图", "签名透明", "私章", "法人章", "财务章",
    "私钥", "ca密码", "ca 密码", "ca密钥", "ca 密钥", "u盾", "u 盾", "密钥文件", ".pfx", ".p12", ".key",
    "工资表", "薪资", "薪酬", "全员花名册", "员工花名册", "人员花名册",
)

_FORBIDDEN_CONTEXTUAL_KEYWORDS: tuple[str, ...] = (
    "公章", "电子章", "印章", "口令", "账号密码", "登录密码",
)

_PLACEMENT_LOCATION_PHRASES: tuple[str, ...] = (
    "放哪", "放在哪", "放到哪", "放什么地方", "放哪个",
    "传哪", "传到哪", "传哪个", "上传到哪", "上传哪", "传到哪里",
    "存哪", "存在哪", "存到哪", "存哪个", "保存在哪", "保存到哪",
    "填在哪", "填到哪", "填哪", "填哪里",
    "导入到哪", "导入哪", "归类到哪", "归类", "属于哪个",
    "应该放", "该放哪", "文件放哪", "资料放哪", "应该传到", "适合放",
    "放知识库还是", "传知识库还是", "放证照库还是", "传证照库还是", "放档案还是", "传档案还是",
    "放企业档案还是", "传证照原件库还是",
)

_PLACEMENT_UPLOAD_PERMISSION_PHRASES: tuple[str, ...] = (
    "能传知识库", "可以传知识库", "能不能传知识库", "能传到知识库", "可以传到知识库",
    "能放知识库", "可以放知识库", "能上传到知识库", "可以上传到知识库",
    "能上传吗", "可以上传吗", "能不能上传", "能不能传", "能传吗", "可以传吗",
    "能入库吗", "可以入库吗", "能不能入库", "能存吗", "可以存吗", "能放吗", "可以放吗",
    "要不要传", "需要上传到", "该传知识库", "该传证照",
)

_HOWTO_NON_PLACEMENT_PHRASES: tuple[str, ...] = (
    "水印", "暗标", "盲评", "防泄密", "防泄露",
    "过期", "临期", "拦截",
    "目录没页码", "没有页码", "更新目录", "f9", "页码没变", "导出pdf", "导出失败", "一正多副",
    "怎么贴", "自动贴图", "怎么插", "占位符", "[[证照", "{{", "插图位置", "原位配图",
    "能检索吗", "能搜索吗", "检索不到", "搜不到", "没引用", "查不到",
    "向量模型", "embedding", "换向量",
    "company.sensitive", "company.write", "project.delete", "news.manage",
    "角色权限", "权限管理", "双角色", "普通成员", "打码", "脱敏显示", "看不到身份证",
    "不能删除项目", "删不了项目", "删除不了项目", "没有删除按钮",
    "不能删标讯", "删不了标讯", "删除标讯", "删除监控任务",
    "不能编辑企业", "编辑不了企业", "不能修改企业", "全部项目", "我的项目", "资讯共享", "标讯共享", "全员共享",
    "清空上次", "重新提取评分表", "防编造", "严格仅用",
    "双重编号", "深度美化", "修订对比", "双版本", ".wps",
    "源头直采", "采集关键词", "智能挑标", "访问受限",
    "小锁", "点不开", "解锁", "并发", "限速", "批准通过",
    "废标自查", "骑缝章", "漏盖", "双文件对比", "站内项目体检", "外部标书",
)

_THREE_ZONE_GROUPS: tuple[tuple[str, ...], ...] = (
    ("参考文档", "文档知识库", "知识库"),
    ("企业档案", "基础档案", "基础资料"),
    ("资质证照", "证照原件库", "证照库"),
)
_DIFF_KEYWORDS: tuple[str, ...] = ("区别", "不同", "对比", "啥区别", "有什么用", "干什么用", "分不清", "各自")


def _is_three_zone_comparison(text_low: str) -> bool:
    if not any(k in text_low for k in _DIFF_KEYWORDS):
        return False
    hits = sum(1 for group in _THREE_ZONE_GROUPS if any(name in text_low for name in group))
    return hits >= 2


def _is_file_placement_question(message: str) -> bool:
    """区分「这个文件/信息放哪儿 / 能不能上传」与操作/原理问答，避免误判。"""
    low = message.strip().lower()
    if not low:
        return False

    # 1. 红牌禁传物料最高优先级保护（排除线下盖章/骑缝章自查问法）
    if any(kw in low for kw in _FORBIDDEN_STRICT_KEYWORDS):
        if not any(k in low for k in ("骑缝章", "漏盖", "废标自查")):
            return True
    if any(kw in low for kw in ("花名册", "员工表", "人员表")) and any(
        kw in low for kw in ("身份证", "手机号", "银行卡", "薪资", "工资")
    ):
        return True
    if any(kw in low for kw in _FORBIDDEN_CONTEXTUAL_KEYWORDS):
        if any(k in low for k in ("放", "传", "存", "入库", "上传", "png", "原图", "扫描", "能吗", "可以吗", "能不能")):
            if not any(k in low for k in ("骑缝章", "漏盖", "废标自查")):
                return True

    # 2. 明确的三库区别问答或操作/排障教程问答 -> 交由 9 模块知识引擎
    if _is_three_zone_comparison(low):
        return False
    if any(phrase in low for phrase in _HOWTO_NON_PLACEMENT_PHRASES):
        return False
    if re.search(r"(?:怎么|如何|怎样).*(?:插入|贴入|贴图|加水印|防泄密|引用|防止|编造|更新|排查|处理)", low):
        return False

    # 3. 明确的「放哪儿 / 传哪儿 / 填在哪儿 / 能不能上传」归类问法
    if any(phrase in low for phrase in _PLACEMENT_LOCATION_PHRASES):
        return True
    if any(phrase in low for phrase in _PLACEMENT_UPLOAD_PERMISSION_PHRASES):
        # 排除「老 .doc 能上传排版吗」这类格式页问题
        if any(k in low for k in ("排版", "格式检查", "修订对比", "word 排版", "word排版")):
            return False
        return True

    return False


# ── 将 advise_placement_rules 转为轻量自然语言对话答复 ────────────────

def _enforce_extra_forbidden_guards(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """对存在空格、拆句或变体写法的禁传高敏资料（如「全员身份证」「工资花名册」「CA 密码」）补齐红牌兜底。"""
    guarded: list[dict[str, Any]] = []
    for item in items:
        it = dict(item)
        if it.get("target_zone") != "forbidden_or_redact":
            subj_low = str(it.get("subject") or "").lower()
            is_staff_pii = (
                (
                    any(k in subj_low for k in ("花名册", "员工表", "人员表", "全员", "员工", "人员"))
                    and any(k in subj_low for k in ("身份证", "手机号", "银行卡", "薪资", "工资"))
                )
                or any(k in subj_low for k in ("工资", "薪资", "薪酬"))
            )
            is_ca_secret = bool(re.search(r"(?:ca\s*(?:密码|密钥|口令)|u\s*盾)", subj_low))
            if is_staff_pii:
                it["target_zone"] = "forbidden_or_redact"
                it["target_label"] = "严禁入库 / 需先脱敏"
                it["risk_level"] = "forbidden"
                it["action_route"] = ""
                it["reasons"] = {
                    "ocr_embedding": "含大量员工个人敏感 PII，绝不可切块写入向量库。",
                    "privacy": "严禁将含全员身份证号、手机号或薪资的原始花名册上传至知识库或发往外部 LLM。",
                    "dark_bid": "技术标暗标禁止出现真实姓名与个人敏感信息，请仅用岗位角色+资历年限表述。",
                }
                it["dual_track_tip"] = "脱敏替代方案：剔除身份证号、手机号与薪资，仅保留核心项目人员的「岗位、职称、证书等级与脱敏项目经历」文字台账后再入知识库。"
            elif is_ca_secret:
                it["target_zone"] = "forbidden_or_redact"
                it["target_label"] = "严禁入库 / 需先脱敏"
                it["risk_level"] = "forbidden"
                it["action_route"] = ""
                it["reasons"] = {
                    "ocr_embedding": "CA 密码、密钥与 U 盾凭证严禁做任何索引或存储。",
                    "privacy": "属于高危认证凭证，绝对禁止上传到平台任何模块或发往 AI 模型。",
                    "dark_bid": "与标书内容无关，严禁出现在任何投标文件中。",
                }
                it["dual_track_tip"] = "请使用企业级密码管理器或硬件 CA 介质离线保管。"
        guarded.append(it)
    return guarded


def _format_placement_reply(
    placement: dict[str, Any],
) -> tuple[dict[str, Any], dict[str, Any]]:
    items: list[dict[str, Any]] = _enforce_extra_forbidden_guards(placement.get("items") or [])
    forbidden_items = [it for it in items if it.get("target_zone") == "forbidden_or_redact"]
    safe_items = [it for it in items if it.get("target_zone") != "forbidden_or_redact"]
    has_forbidden = len(forbidden_items) > 0
    all_forbidden = len(items) > 0 and len(safe_items) == 0

    lines: list[str] = []
    raw_actions: list[dict[str, str]] = []

    if len(items) == 1:
        it = items[0]
        subj = str(it.get("subject") or "该资料").strip()
        zone = str(it.get("target_zone") or "")
        reasons = it.get("reasons") if isinstance(it.get("reasons"), dict) else {}
        ocr_r = str(reasons.get("ocr_embedding") or "").strip()
        priv_r = str(reasons.get("privacy") or "").strip()
        dark_r = str(reasons.get("dark_bid") or "").strip()
        dual_tip = str(it.get("dual_track_tip") or "").strip()

        if zone == "forbidden_or_redact":
            lines.append(f"**严禁直接上传「{subj}」**（属于高敏机密或高危凭证，请勿入知识库、证照库或发往外部模型）：")
            if priv_r:
                lines.append(f"- **合规风险**：{priv_r}")
            if ocr_r:
                lines.append(f"- **入库后果**：{ocr_r}")
            if dark_r:
                lines.append(f"- **暗标提醒**：{dark_r}")
            if dual_tip:
                lines.append(f"- **安全替代做法**：{dual_tip}")
        elif zone == "company_assets":
            slot_key = str(it.get("slot_key") or "other_cert")
            slot_label = str(it.get("slot_label") or slot_key)
            tag_hint = f"`[[证照:{slot_key}]]`"
            if slot_key in ("legal_rep_id_front", "legal_rep_id_back"):
                tag_hint = "`[[证照:legal_rep_id_card]]`（自动正反面同页配对）或分别使用 `[[证照:legal_rep_id_front]]` / `[[证照:legal_rep_id_back]]`"
            elif slot_key in ("authorized_rep_id_front", "authorized_rep_id_back"):
                tag_hint = "`[[证照:authorized_rep_id_card]]`（自动正反面同页配对）"
            lines.append(f"建议将「{subj}」上传到 **资质证照库 → {slot_label}**（槽位 `{slot_key}`）：")
            lines.append(f"- **存储与引用**：纯本地保存、不走向量化；正文写 {tag_hint} 即可在导出 Word 时原样高清贴图，并自动叠加防盗水印。")
            if priv_r:
                lines.append(f"- **隐私与暗标**：{priv_r}；选「技术标暗标」导出时会自动屏蔽全部证照图片。")
            if dual_tip:
                lines.append(f"- **补充建议**：{dual_tip}")
            raw_actions.append({"label": str(it.get("action_label") or f"前往证照库（{slot_label}）"), "route": str(it.get("action_route") or "")})
        elif zone == "company_profile":
            target_label = str(it.get("target_label") or "企业基础档案")
            lines.append(f"建议将「{subj}」维护在 **{target_label}**：")
            if ocr_r:
                lines.append(f"- **原因与用法**：{ocr_r}")
            if priv_r:
                lines.append(f"- **隐私与暗标**：{priv_r}；暗标导出会自动替换/剥离企业与个人标识占位符。")
            if dual_tip:
                lines.append(f"- **补充建议**：{dual_tip}")
            raw_actions.append({"label": str(it.get("action_label") or "前往企业基础档案"), "route": str(it.get("action_route") or "")})
        elif zone == "knowledge_base":
            kb_name = str(it.get("recommended_kb_name") or "企业综合文档知识库")
            lines.append(f"建议将「{subj}」上传到 **参考文档库（RAG）**（推荐分库：**{kb_name}**）：")
            if ocr_r:
                lines.append(f"- **原因与效果**：{ocr_r}")
            if priv_r:
                lines.append(f"- **脱敏提醒**：{priv_r}")
            if dual_tip:
                lines.append(f"- **补充建议**：{dual_tip}")
            raw_actions.append({"label": str(it.get("action_label") or f"前往知识库「{kb_name}」"), "route": str(it.get("action_route") or "")})
        else:
            target_label = str(it.get("target_label") or "单项目专属素材")
            lines.append(f"建议将「{subj}」放在 **{target_label}**：")
            if ocr_r:
                lines.append(f"- **原因**：{ocr_r}")
            if dual_tip:
                lines.append(f"- **补充建议**：{dual_tip}")
            raw_actions.append({"label": str(it.get("action_label") or "前往对应页面"), "route": str(it.get("action_route") or "")})
    else:
        lines.append(f"这 {len(items)} 项资料性质不同，建议按以下位置分别存放：")
        for idx, it in enumerate(items, start=1):
            subj = str(it.get("subject") or f"资料{idx}").strip()
            zone = str(it.get("target_zone") or "")
            reasons = it.get("reasons") if isinstance(it.get("reasons"), dict) else {}
            priv_r = str(reasons.get("privacy") or "").strip()
            dual_tip = str(it.get("dual_track_tip") or "").strip()

            if zone == "forbidden_or_redact":
                tip_part = f" {dual_tip}" if dual_tip else ""
                lines.append(f"{idx}. **「{subj}」→ 严禁直接上传（{it.get('target_label') or '高敏禁传'}）**：{priv_r}{tip_part}")
            elif zone == "company_assets":
                slot_key = str(it.get("slot_key") or "other_cert")
                slot_label = str(it.get("slot_label") or slot_key)
                sens_note = "（严格本地保存，不入向量库/LLM）" if it.get("risk_level") == "sensitive_local" else "（本地保存不入向量库）"
                lines.append(
                    f"{idx}. **「{subj}」→ 资质证照库 · {slot_label}**{sens_note}：正文用 `[[证照:{slot_key}]]` 贴图，导出自动加水印，暗标自动屏蔽。"
                )
                raw_actions.append({"label": str(it.get("action_label") or f"上传「{slot_label}」"), "route": str(it.get("action_route") or "")})
            elif zone == "company_profile":
                target_label = str(it.get("target_label") or "企业基础档案")
                lines.append(
                    f"{idx}. **「{subj}」→ {target_label}**：结构化精确维护，正文用 `{{{{company.*}}}}` / `{{{{legal_rep.id_no}}}}` / `{{{{shareholders.table}}}}` 本地精准回填，敏感项绝不发外部模型。"
                )
                raw_actions.append({"label": str(it.get("action_label") or "前往企业基础档案"), "route": str(it.get("action_route") or "")})
            elif zone == "knowledge_base":
                kb_name = str(it.get("recommended_kb_name") or "企业综合文档知识库")
                lines.append(
                    f"{idx}. **「{subj}」→ 参考文档库（推荐「{kb_name}」）**：供 AI 写标书按章节语义召回；请使用可提取文字的 Word/文字 PDF 且先剔除敏感 PII。"
                )
                raw_actions.append({"label": str(it.get("action_label") or f"前往「{kb_name}」"), "route": str(it.get("action_route") or "")})
            else:
                target_label = str(it.get("target_label") or "单项目专属素材")
                lines.append(f"{idx}. **「{subj}」→ {target_label}**：仅用于当前单项目，不混入全局知识库污染其他项目。")
                raw_actions.append({"label": str(it.get("action_label") or "前往对应页面"), "route": str(it.get("action_route") or "")})

    # 绝不为 forbidden_or_redact 项生成任何上传动作
    safe_actions = [] if all_forbidden else _sanitize_actions(raw_actions)

    if all_forbidden:
        suggestions = [
            "参考文档库、企业档案、资质证照库有啥区别？",
            "技术标暗标怎么防泄密？",
            "资质业绩章怎么防止 AI 编造假数据？",
        ]
    elif any(it.get("target_zone") == "company_assets" for it in items):
        suggestions = [
            "上传证照后怎么在正文里自动贴图？",
            "怎么给证照自动加投标水印？",
            "技术标暗标怎么防泄密？",
        ]
    elif any(it.get("target_zone") == "company_profile" for it in items):
        suggestions = [
            "怎么引用知识库和企业占位符？",
            "团队模式下为什么看不到身份证号或不能编辑企业资料？",
            "技术标暗标怎么防泄密？",
        ]
    else:
        suggestions = [
            "参考文档库、企业档案、资质证照库有啥区别？",
            "纯图片扫描件 PDF 传知识库能检索吗？",
            "资质业绩章怎么防止 AI 编造假数据？",
        ]

    resp = {
        "success": True,
        "reply": "\n".join(lines).strip(),
        "engine_mode": "rule",
        "llm_used": False,
        "actions": safe_actions,
        "suggested_questions": suggestions[:MAX_SUGGESTIONS],
    }
    meta = {
        "has_forbidden": has_forbidden,
        "all_forbidden": all_forbidden,
        "forbidden_subjects": [str(it.get("subject") or "") for it in forbidden_items],
        "safe_routes": {a["route"] for a in safe_actions},
        "topic": "file_placement",
    }
    return resp, meta


# ── 9 大模块确定性产品与招投标知识库（<5ms 离线） ──────────────────────

def _build_rule_response(
    reply: str,
    actions: list[dict[str, str]],
    suggestions: list[str],
    *,
    topic: str = "general",
) -> tuple[dict[str, Any], dict[str, Any]]:
    safe_actions = _sanitize_actions(actions)
    resp = {
        "success": True,
        "reply": reply.strip(),
        "engine_mode": "rule",
        "llm_used": False,
        "actions": safe_actions,
        "suggested_questions": list(suggestions[:MAX_SUGGESTIONS]),
    }
    meta = {
        "has_forbidden": False,
        "all_forbidden": False,
        "forbidden_subjects": [],
        "safe_routes": {a["route"] for a in safe_actions},
        "topic": topic,
    }
    return resp, meta


def _answer_module_overview(path: str, tab: str = "") -> tuple[dict[str, Any], dict[str, Any]]:
    """按当前页面路径与页签生成精准的模块操作指引。"""
    if path == "/news":
        return _build_rule_response(
            reply=(
                "**标讯中心**用于抓取、筛选与跟踪招采商机，推荐操作流程：\n"
                "1. **源头直采**：选好地区范围与时间段，**采集关键词只填 2～4 字核心短词**（如“算力”“弱电”“安防”），填太长容易漏标；广泛浏览可直接留空。\n"
                "2. **AI 智能挑标**：先维护企业主营画像（主营产品、核心资质、意向地区及明确不做的业务），挑标打分会更准。\n"
                "3. **自动化监控 & 一键立项**：为长期关注方向配置巡检周期；看中项目点「一键立项解读」直接建项到自己名下，若正式招标书需 CA 锁下载，下载后拖入「招标解读」即可。\n"
                "4. **全团队共享池**：团队模式下，标讯池与监控任务全员共享且自动去重，普通成员与管理员均可浏览、采集、新建/启停监控任务并一键立项到个人名下；删除过期或无效标讯与监控任务仅限管理员操作。\n"
                "- 提示：官网提示“访问受限冷却”时，可把采集节奏调为「稳健」稍后再试，或直接用「粘贴网页公告导入」。"
            ),
            actions=[
                {"label": "前往标讯中心", "route": "/news"},
                {"label": "前往招标解读", "route": "/interpret"},
            ],
            suggestions=[
                "采集关键词为什么填太长容易漏标？",
                "官网提示访问受限冷却怎么办？",
                "为什么普通成员不能删除标讯或监控任务？",
            ],
            topic="news",
        )

    if path == "/interpret":
        return _build_rule_response(
            reply=(
                "**招标解读**负责把招标书与补遗拆解为结构化评分标准与废标红线：\n"
                "1. **上传并一键 AI 解读**：上传招标书及全部补遗/答疑/更正文件，直接点击 **「上传并一键 AI 解读」** 自动串联上传、解析与全量解读；多文件分批上传时也可按需分步解析核对提取字数。\n"
                "2. **全量 AI 解读**：自动提取核心要点、★/▲ 实质性条款、废标红线与评分细则表。\n"
                "3. **重点复核**：切到「废标红线核验」核查合同条款与参数注脚中的隐蔽废标项；若仅评分表总分不对，可在「评分细则表」单独点 **「重新提取评分表」**。\n"
                "- **补遗重跑注意**：增补上传补遗后务必勾选 **「清空上次解读记录并重新分析」**，避免沿用旧限价或旧评分项。"
            ),
            actions=[
                {"label": "前往招标解读", "route": "/interpret"},
                {"label": "下一步：投标生成", "route": "/generate"},
            ],
            suggestions=[
                "中途收到补遗或答疑怎么重跑招标解读？",
                "评分细则表总分不对或扫描件字数很少怎么办？",
                "★ 和 ▲ 实质性红线怎么重点核验？",
            ],
            topic="interpret",
        )

    if path == "/generate":
        if tab == "outline":
            return _build_rule_response(
                reply=(
                    "**投标生成 · 编排标书目录**核心用法：\n"
                    "1. 推荐选 **「按招标评分项生成目录」**，确保每一条评分点都有章节承接。\n"
                    "2. 支持拖拽调序、用「常用章节模板」补全商务/资格分册、对照「评分项漏项核对」一键补章，或点「按意见重写」定向调整大纲。\n"
                    "3. **务必点击「保存目录修改」** 锁定结构并同步到正文撰写页。\n"
                    "- 保护说明：重命名、调序、补章**不会丢失已写正文**；但删除章节并保存会清除该章正文。"
                ),
                actions=[
                    {"label": "编排标书目录", "route": "/generate?tab=outline"},
                    {"label": "前往撰写章节正文", "route": "/generate?tab=generate"},
                ],
                suggestions=[
                    "改章节标题或拖动顺序，已写好的正文会丢吗？",
                    "资质业绩章怎么防止 AI 编造假数据？",
                    "怎么引用知识库和企业占位符？",
                ],
                topic="generate_outline",
            )
        return _build_rule_response(
            reply=(
                "**投标生成**分「编排目录」和「撰写正文」两步：\n"
                "1. **防编造写作设置**：撰写资质、业绩、财务、人员证书章节时，选 **「严格仅用企业知识库」**，缺省事实会标为 `【待补：...】` 绝不虚构。\n"
                "2. **补充素材抽屉**：重点技术章先点开顶部 **「补充素材」** 填入产品型号、工期与承诺指标，再生成或「按意见重写」可显著减少套话。\n"
                "3. **企业占位符与证照贴图**：正文支持 `{{company.name}}`、`{{legal_rep.id_no}}`、`{{shareholders.table}}` 等精准占位符，以及 `[[证照:business_license]]`、`[[证照:legal_rep_id_card]]` 等原件贴图。\n"
                "- 提示：批量生成遇限速超时时，已写完章节会自动保留，去「平台设置 → 运行参数设置」把并发调低为 `1～2` 继续即可。"
            ),
            actions=[
                {"label": "打开章节补充素材", "route": "/generate?tab=generate&drawer=supplement"},
                {"label": "管理企业档案", "route": "/knowledge?tab=profile"},
                {"label": "管理资质证照库", "route": "/knowledge?tab=assets"},
            ],
            suggestions=[
                "怎么引用知识库和企业占位符？",
                "资质业绩章怎么防止 AI 编造假数据？",
                "正文怎么插入营业执照和法人身份证贴图？",
            ],
            topic="generate",
        )

    if path == "/export":
        return _build_rule_response(
            reply=(
                "**标书导出**用于组装交付级 Word / PDF / 完整投标包：\n"
                "1. **核对章节与封面**：确认全书章节均为「已生成」，填写封面投标人全称、项目编号、标段与「正本 / 副本」（印制一正多副可先后切换导出）。\n"
                "2. **企业档案绑定与防盗水印**：导出时本地自动填充 `{{company.*}}` / `{{legal_rep.id_no}}` / `{{shareholders.table}}` 并贴入 `[[证照:*]]`，默认叠加 `仅供《项目名》投标使用，他用无效` 斜向水印（不改原图）。\n"
                "3. **导出前检与暗标保护**：导出前自动校验过期证照（已过期将强制拦截）与 `【待补】` 残留；选 **「技术标暗标」** 自动去封面页眉元数据、屏蔽全部企业占位符且 **0 张证照入文档**。\n"
                "- 提示：导出 `.docx` 后在 Word/WPS 中全选按 **`F9`**（或右键目录「更新域」）即可刷新准确页码。"
            ),
            actions=[
                {"label": "前往标书导出", "route": "/export"},
                {"label": "维护企业档案", "route": "/knowledge?tab=profile"},
                {"label": "管理资质证照库", "route": "/knowledge?tab=assets"},
            ],
            suggestions=[
                "怎么给证照自动加投标水印？",
                "技术标暗标怎么防泄密？",
                "证照过期被拦截怎么办？",
            ],
            topic="export",
        )

    if path == "/check":
        return _build_rule_response(
            reply=(
                "**标书合规审查**提供两种审查模式，交标前必跑：\n"
                "1. **站内项目体检**：自动读取当前项目的招标解读与全书正文，一键执行全面检查或专项核查。\n"
                "2. **外部标书对比**：线下写好的 Word/PDF 无需新建项目直接上传审查；**要查废标红线、★/▲ 偏离与评分漏项，请务必同时上传招标文件与投标文件（双文件对比）**。\n"
                "3. **废标自查线下核销**：公章、骑缝章、亲笔签字、密封包装与保证金基本户到账等实物项，切到 **「废标自查」** 逐条打勾核销。\n"
                "- 提示：标书里以图片形式贴入的证书与检测报告，高风险提示请翻页人工核对原图有效期与印章。"
            ),
            actions=[
                {"label": "站内项目体检", "route": "/check?mode=project"},
                {"label": "外部标书对比", "route": "/check?mode=upload"},
            ],
            suggestions=[
                "外部标书对比只传投标文件为什么查不出废标红线？",
                "盖章、骑缝章和保证金怎么用废标自查核销？",
                "标书里的扫描图片证书自动检查能识别吗？",
            ],
            topic="check",
        )

    if path == "/format":
        if tab == "revision":
            return _build_rule_response(
                reply=(
                    "**Word 排版 · 双版本修订对比**用法：\n"
                    "1. 固定 **左侧上传旧稿 `.docx`，右侧上传新稿 `.docx`**，一键生成带红蓝增删批注的修订对比稿。\n"
                    "2. 如果生成的红蓝增删方向反了，把左右两份文件互换位置重跑即可。\n"
                    "- 提示：仅支持未加密的标准 `.docx`，老 `.doc` 或 `.wps` 请先在 Word/WPS 中另存为 `.docx`。"
                ),
                actions=[
                    {"label": "前往双版本修订对比", "route": "/format?tab=revision"},
                    {"label": "前往一键排版", "route": "/format"},
                ],
                suggestions=[
                    "老 .doc 或 .wps 文档提示无法处理怎么办？",
                    "排版后出现双重编号怎么办？",
                    "招标书有特殊行距和装订线要求怎么设？",
                ],
                topic="format_revision",
            )
        return _build_rule_response(
            reply=(
                "**Word 排版**可独立处理任意线下标准 `.docx` 标书（无需新建项目，输出独立新稿不改原件）：\n"
                "1. **一键排版 / 深度美化**：按所选模板统一字体字号、行距边距与多级标题；若原稿带手打序号导致 **双重编号**，勾选 **「深度美化」** 即可自动清理。\n"
                "2. **格式检查 / 前后对比**：逐条定位字体、行距、缩进与标题层级偏差。\n"
                "3. **双版本修订对比**：左侧传旧稿、右侧传新稿，生成红蓝增删修订稿。\n"
                "- 注意：仅支持未加密的标准 `.docx`，老 `.doc`、`.wps` 或带密码保护文档请先另存为 `.docx`。"
            ),
            actions=[
                {"label": "前往 Word 排版", "route": "/format"},
                {"label": "双版本修订对比", "route": "/format?tab=revision"},
                {"label": "管理样式模板", "route": "/settings?tab=templates"},
            ],
            suggestions=[
                "老 .doc 或 .wps 文档提示无法处理怎么办？",
                "排版后出现双重编号怎么处理？",
                "双版本修订对比增删方向反了怎么办？",
            ],
            topic="format",
        )

    if path == "/template-filler":
        return _build_rule_response(
            reply=(
                "**需求书填充**用于按招标需求书或指定 Word 模板原位自动填充企业资料与技术响应：\n"
                "1. **原位保真排版**：在原 `.docx` 表格与段落位置直接回填，**不破坏原有表格边框、列宽、字体样式与合并单元格**。\n"
                "2. **企业隐私本地隔离**：企业档案中的法人/授权代表身份证号、银行账号、股东表均严格在本地回填，**绝不外发给外部大模型**。\n"
                "3. **防编造与多轮微调**：知识库与档案里没有的数据会标注 `【待补：...】` 绝不编造；支持勾选指定字段按意见定向重填，并可随时回退历史版本。"
            ),
            actions=[
                {"label": "前往需求书填充", "route": "/template-filler"},
                {"label": "维护企业基础档案", "route": "/knowledge?tab=profile"},
                {"label": "管理参考文档库", "route": "/knowledge?tab=kb"},
            ],
            suggestions=[
                "需求书填充会修改原模板的表格边框和合并单元格吗？",
                "企业档案里的身份证号和银行账号会外发给大模型吗？",
                "知识库里没有数据的字段会被 AI 编造吗？",
            ],
            topic="template_filler",
        )

    if path == "/admin":
        if tab == "projects":
            return _build_rule_response(
                reply=(
                    "**管理中心 · 全部项目**用于统筹全团队标书进度与截标提醒：\n"
                    "1. 支持按负责人与状态筛选团队全部项目，集中查看进度与临近截标提醒。\n"
                    "2. 管理员可直接审阅或修改任意成员的项目，也可转交项目负责人或清理作废项目。\n"
                    "- 提示：普通成员各自独立管理自己的项目；管理员也可在工作台一键切换「我的项目 / 全部项目」。"
                ),
                actions=[
                    {"label": "管理中心 · 全部项目", "route": "/admin?tab=projects"},
                    {"label": "管理中心 · 数据总览", "route": "/admin?tab=overview"},
                    {"label": "返回工作台", "route": "/dashboard"},
                ],
                suggestions=[
                    "费用账单里的模型单价在哪里配置？",
                    "普通成员和管理员的权限有什么区别？",
                    "管理员怎么查看和修改团队全部项目？",
                ],
                topic="admin_projects",
            )
        if tab == "usage":
            return _build_rule_response(
                reply=(
                    "**管理中心 · 用量与费用**用于统计团队 Token 消耗并核算费用账单：\n"
                    "1. 支持按时间范围、模型与成员维度查看调用次数、Token 用量与费用汇总。\n"
                    "2. 点击页内 **「模型单价配置」** 即可为各供应商与模型维护输入/输出单价，费用账单自动按最新单价核算。\n"
                    "- 提示：如需新增或切换模型供应商，请前往「平台设置 → 模型配置」。"
                ),
                actions=[
                    {"label": "管理中心 · 用量与费用", "route": "/admin?tab=usage"},
                    {"label": "前往模型配置", "route": "/settings?tab=llm"},
                ],
                suggestions=[
                    "如何查看全团队项目进度与截标提醒？",
                    "普通成员和管理员的权限有什么区别？",
                    "怎么配置对话 LLM、向量和 AI 配图模型？",
                ],
                topic="admin_usage",
            )
        if tab == "members":
            return _build_rule_response(
                reply=(
                    "**管理中心 · 成员与日志**集中查看团队成员活跃状态、在线会话与操作审计日志：\n"
                    "1. 支持按分类与时间检索关键操作审计轨迹，并可强制下线异常在线会话。\n"
                    "2. 如需新增成员账号或调整角色权限，请前往「平台设置 → 用户管理 / 权限管理」。"
                ),
                actions=[
                    {"label": "管理中心 · 成员与日志", "route": "/admin?tab=members"},
                    {"label": "前往用户管理", "route": "/settings?tab=users"},
                    {"label": "前往权限管理", "route": "/settings?tab=rbac"},
                ],
                suggestions=[
                    "普通成员和管理员的权限有什么区别？",
                    "如何查看全团队项目进度与截标提醒？",
                    "费用账单里的模型单价在哪里配置？",
                ],
                topic="admin_members",
            )
        return _build_rule_response(
            reply=(
                "**管理中心**供管理员统筹团队编标进度、模型成本与安全审计，包含四个页签：\n"
                "1. **数据总览**：查看团队项目总数、截标提醒与近期调用趋势。\n"
                "2. **全部项目**：筛选查看并管理全团队项目进度，支持审阅、转交负责人与删除。\n"
                "3. **用量与费用**：统计成员与模型 Token 消耗与费用账单，并可直接维护模型单价。\n"
                "4. **成员与日志**：管理在线会话并检索系统操作审计日志。"
            ),
            actions=[
                {"label": "管理中心 · 数据总览", "route": "/admin?tab=overview"},
                {"label": "管理中心 · 全部项目", "route": "/admin?tab=projects"},
                {"label": "管理中心 · 用量与费用", "route": "/admin?tab=usage"},
                {"label": "管理中心 · 成员与日志", "route": "/admin?tab=members"},
            ],
            suggestions=[
                "如何查看全团队项目进度与截标提醒？",
                "费用账单里的模型单价在哪里配置？",
                "普通成员和管理员的权限有什么区别？",
            ],
            topic="admin",
        )

    if path == "/knowledge":
        if tab == "profile":
            return _build_rule_response(
                reply=(
                    "**企业基础档案**用于维护高频复用的精准结构化企业字段（无需向量检索）：\n"
                    "1. **公开基础信息**：企业全称、统一社会信用代码、注册资本、地址、开户行、法人/授权代表姓名与职务，正文用 `{{company.name}}`、`{{company.credit_code}}` 等占位符 100% 精准回填。\n"
                    "2. **本地敏感身份信息区**：法人/授权代表身份证号、股东名单与持股比例严格留存本地，**永不入 ChromaDB、永不发往外部 LLM**，导出时通过 `{{legal_rep.id_no}}`、`{{shareholders.table}}` 本地回填。\n"
                    "3. **暗标与团队协作**：选「技术标暗标」会自动剥离企业标识占位符；团队模式下普通成员默认只读引用企业档案，敏感身份证号与股东信息受隐私保护显示为 `****`（导出标书时服务端仍会自动完成本地回填），如需更新维护请联系管理员，或由管理员在「平台设置 → 权限管理」按需授权。"
                ),
                actions=[
                    {"label": "维护企业基础档案", "route": "/knowledge?tab=profile"},
                    {"label": "前往敏感身份信息区", "route": "/knowledge?tab=profile&section=sensitive"},
                    {"label": "管理资质证照库", "route": "/knowledge?tab=assets"},
                ],
                suggestions=[
                    "参考文档库、企业档案、资质证照库有啥区别？",
                    "怎么引用知识库和企业占位符？",
                    "团队模式下为什么看不到身份证号或不能编辑企业资料？",
                ],
                topic="knowledge_profile",
            )
        if tab == "assets":
            return _build_rule_response(
                reply=(
                    "**资质证照库**用于本地保存营业执照、身份证扫描件、ISO/CMMI/行业资质、财务审计报告（单份最高 80 页，支持按页码范围截取关键页）与信用/完税截图等证照原件：\n"
                    "1. **不走 OCR 与向量化**：纯本地落盘保存高清页图，支持自动 EXIF 纠偏，敏感证件绝不入 ChromaDB 或外发 LLM。\n"
                    "2. **正文一键贴图**：在标书正文写 `[[证照:slot_key]]`（如 `[[证照:business_license]]`、`[[证照:legal_rep_id_card]]`），导出 Word 时自动原样贴图并叠加项目专用防盗水印。\n"
                    "3. **有效期门禁与暗标隔离**：填写有效期后到期前 30 天预警、已过期导出拦截；暗标导出自动屏蔽全部证照（0 张贴图）。\n"
                    "4. **团队共享与隐私保护**：团队模式下普通成员可直接引用知识库中的公共证照，敏感身份证件受隐私保护仅脱敏展示，导出标书时服务端会自动完成本地贴图；如需新增或替换证照请联系管理员。"
                ),
                actions=[
                    {"label": "管理资质证照库", "route": "/knowledge?tab=assets"},
                    {"label": "前往标书导出", "route": "/export"},
                ],
                suggestions=[
                    "营业执照和股东身份证放哪儿？",
                    "上传证照后怎么在正文里自动贴图？",
                    "怎么给证照自动加投标水印？",
                ],
                topic="knowledge_assets",
            )
        return _build_rule_response(
            reply=(
                "**知识库**（含参考文档、企业档案与资质证照）包含三大专区，各司其职：\n"
                "1. **参考文档库（RAG）**：上传可提取文字的历史标书、产品白皮书、技术方案与脱敏业绩/人员台账，供 AI 写标书按语义召回。\n"
                "2. **企业基础档案**：维护公司全称、信用代码、开户行及本地敏感身份区（法人身份证号、股东表），用 `{{company.*}}` / `{{shareholders.table}}` 精准填充。\n"
                "3. **资质证照库**：本地存放营业执照、身份证与资质扫描原件，用 `[[证照:slot_key]]` 原样贴图并自动加水印。\n"
                "- **团队协作说明**：三大专区属于企业共享知识库，普通成员可随时只读检索与引用（敏感身份证受隐私保护显示 `****`，导出标书时服务端自动完成本地贴图）；资料的新增、编辑与删除由管理员统一维护。\n"
                "- 提示：纯图片扫描 PDF 传参考文档库检索不到文字；严禁把内部底价表、透明公章或全员工资花名册传入知识库。"
            ),
            actions=[
                {"label": "参考文档库", "route": "/knowledge?tab=kb"},
                {"label": "企业基础档案", "route": "/knowledge?tab=profile"},
                {"label": "资质证照库", "route": "/knowledge?tab=assets"},
            ],
            suggestions=[
                "营业执照和股东身份证放哪儿？",
                "参考文档库、企业档案、资质证照库有啥区别？",
                "纯图片扫描件 PDF 传知识库能检索吗？",
            ],
            topic="knowledge",
        )

    if path == "/settings":
        if tab in ("rbac", "users"):
            return _build_rule_response(
                reply=(
                    "**平台设置 · 成员与权限管理（双角色极简体系）**：\n"
                    "1. **两种内置角色**：单机免登录模式默认拥有全部能力；团队服务端模式下系统内置 **「管理员」** 与 **「普通成员」** 两个角色，规则清晰、开箱即用：\n"
                    "   - **普通成员**：独立创建、编写、审查、导出和归档自己的标书项目（不可删除项目）；共享全团队资讯中心（可浏览、采集、建监控任务、一键立项到个人名下，不可删除标讯/任务）；只读检索企业知识库、引用企业档案与证照，敏感身份证受隐私保护显示为 `****`，导出标书时服务端会自动完成本地贴图。\n"
                    "   - **管理员**：工作台默认查看「我的项目」，可一键切换「全部项目」（显示项目归属成员）并查看、修改、转交或删除任意项目；负责维护企业公共资料库、删除过期/无效资讯以及配置平台模型与成员账号。\n"
                    "2. **按需调整权限**：管理员可在「平台设置 → 权限管理」为普通成员按需开启或调整细分权限（例如开启敏感身份查看/维护权限后可查看完整身份证号与股东信息；未开启时敏感项显示为 `****` 打码，且保存其他字段不会覆盖真实值）。"
                ),
                actions=[
                    {"label": "前往权限管理", "route": "/settings?tab=rbac"},
                    {"label": "前往用户管理", "route": "/settings?tab=users"},
                ],
                suggestions=[
                    "普通成员和管理员分别能做什么？",
                    "团队模式下为什么看不到身份证号或不能编辑企业资料？",
                    "管理员怎么查看和修改团队全部项目？",
                ],
                topic="settings_rbac",
            )
        if tab == "templates":
            return _build_rule_response(
                reply=(
                    "**平台设置 · 样式模板**用于统一管理标书装帧规范：\n"
                    "1. 内置通用标准标书、政府采购标书、工程建设标书、信息化现代标书与技术标暗标 5 套模板。\n"
                    "2. 招标书对字号、固定磅值行距、页边距或装订线有特殊要求时，点 **「复制为自定义模板」** 修改保存，即可在「标书导出」与「Word 排版」直接选用。\n"
                    "- 提示：团队模式下自定义样式模板由管理员统一维护，普通成员可随时查看并在导出或排版时直接选用。"
                ),
                actions=[
                    {"label": "管理样式模板", "route": "/settings?tab=templates"},
                    {"label": "前往标书导出", "route": "/export"},
                ],
                suggestions=[
                    "技术标暗标怎么防泄密？",
                    "导出的 Word 目录没页码怎么更新？",
                    "排版后出现双重编号怎么处理？",
                ],
                topic="settings_templates",
            )
        return _build_rule_response(
            reply=(
                "**平台设置**集中管理模型能力、样式模板、并发参数与团队权限：\n"
                "1. **模型配置**：添加供应商 API 后，分别绑定 **对话（LLM）**、**向量（Embedding）** 与 **AI 配图（文生图）** 三项能力。\n"
                "2. **样式模板**：复制并自定义字体、行距、页边距与装订线，供导出和排版复用。\n"
                "3. **运行参数设置**：批量生成遇模型限速时，可把并发数调低到 `1～2`。\n"
                "4. **成员与权限管理**：团队模式采用「管理员 + 普通成员」双角色体系，管理员可管理成员账号并在「平台设置 → 权限管理」按需调整细分权限。\n"
                "- 注意：中途更换 **向量（Embedding）模型** 会导致旧知识库向量维度不兼容，需新建知识库重传文档或切回原模型。"
            ),
            actions=[
                {"label": "前往模型配置", "route": "/settings?tab=llm"},
                {"label": "管理样式模板", "route": "/settings?tab=templates"},
                {"label": "调整运行参数", "route": "/settings?tab=preferences"},
                {"label": "前往权限管理", "route": "/settings?tab=rbac"},
            ],
            suggestions=[
                "更换向量模型后知识库报错怎么办？",
                "批量生成报错限速或超时怎么调并发？",
                "普通成员和管理员分别能做什么？",
            ],
            topic="settings",
        )

    # 默认：/dashboard 工作台与全流程
    return _build_rule_response(
        reply=(
            "**工作台（BidMaster-Pro 全流程导航）**：\n"
            "1. **新建与归档项目**：点右上角「新建项目」，或从「标讯中心」一键立项到自己名下；完结或暂不使用的项目可在工作台点 **「归档」** 收纳整理（支持随时恢复）。\n"
            "2. **流程逐步解锁**：完成「招标解读」（支持上传并一键 AI 解读）→ 自动解锁「投标生成」；至少写完 1 章正文 → 自动解锁「标书导出」。\n"
            "3. **独立快用工具**：手头已有线下标书想查废标项或调版式，无需新建项目，直接打开 **「标书合规审查（外部标书对比）」** 或 **「Word 排版」** 即可处理。\n"
            "4. **多项目并行**：切换工作项目不会打断后台正在运行的解读或写标任务。\n"
            "5. **团队项目视角**：普通成员独立管理与归档自己的项目（不可删除）；管理员默认查看「我的项目」，可一键切换「全部项目」（显示项目归属成员）并查看、修改、转交或删除任意项目。"
        ),
        actions=[
            {"label": "返回工作台", "route": "/dashboard"},
            {"label": "前往招标解读", "route": "/interpret"},
            {"label": "外部标书对比", "route": "/check?mode=upload"},
            {"label": "前往 Word 排版", "route": "/format"},
        ],
        suggestions=[
            "为什么投标生成或标书导出带小锁点不开？",
            "管理员怎么查看和修改团队全部项目？",
            "普通成员和管理员分别能做什么？",
        ],
        topic="dashboard",
    )


def _match_specific_topic(
    text_low: str,
    current_path: str,
    current_tab: str,
) -> tuple[dict[str, Any], dict[str, Any]] | None:
    """高精准匹配 9 大模块的具体高频问答。"""

    # ── 1. 三库区别（参考文档库 vs 企业基础档案 vs 资质证照库） ─────────
    if _is_three_zone_comparison(text_low):
        return _build_rule_response(
            reply=(
                "知识库内的这三个专区定位完全不同，按资料形态分工最省心、最安全：\n"
                "1. **参考文档库（RAG）**：放**可提取文字的长文档**（历史优秀标书、产品白皮书、技术方案、脱敏业绩/人员台账），经切块向量化后供 AI 写标书按章节语义检索；片段会发给模型，**切勿上传底价或敏感 PII**。\n"
                "2. **企业基础档案**：存**高频精准结构化字段**（公司全称、信用代码、开户行、法人/授权代表等）及**本地敏感身份信息区**（法人/授权代表身份证号、股东名单与持股比例）；敏感区永不入向量库、永不发外部模型，正文用 `{{company.*}}` / `{{legal_rep.id_no}}` / `{{shareholders.table}}` 导出时 100% 精准回填。\n"
                "3. **资质证照库**：存**盖章原件图片或扫描 PDF**（营业执照、身份证扫描件、ISO/CMMI/行业资质、财务审计报告、信用/完税证明；常规证照 ≤20 页、多页资质 ≤40 页、审计报告 ≤80 页且支持按页码范围截取），不走向量化、纯本地保密保存，支持有效期预警与过期拦截，正文写 `[[证照:slot_key]]` 自动高清贴图并加投标防盗水印。"
            ),
            actions=[
                {"label": "参考文档库", "route": "/knowledge?tab=kb"},
                {"label": "企业基础档案", "route": "/knowledge?tab=profile"},
                {"label": "资质证照库", "route": "/knowledge?tab=assets"},
            ],
            suggestions=[
                "营业执照和股东身份证放哪儿？",
                "纯图片扫描件 PDF 传知识库能检索吗？",
                "怎么引用知识库和企业占位符？",
            ],
            topic="knowledge_3zones",
        )

    # ── 2. 标书导出：证照动态防盗水印 ───────────────────────────────────
    if "水印" in text_low:
        return _build_rule_response(
            reply=(
                "给证照原件自动加投标防盗水印只需两步：\n"
                "1. **上传原件到资质证照库**：在「知识库 → 资质证照库」上传营业执照、身份证、资质证书等原件，正文用 `[[证照:slot_key]]`（如 `[[证照:business_license]]`）引用。\n"
                "2. **导出时自动合成水印**：在「标书导出」的企业档案绑定区保持「证照动态水印」为开启状态（默认开启），默认文案为 `仅供《项目名》投标使用，他用无效`，也可按项目自定义。\n"
                "- **安全保障**：水印在本地使用 Pillow 实时斜向平铺合成，**绝不修改原始证照文件**；若选择「技术标暗标」模板，全部证照图片会被直接拦截屏蔽。"
            ),
            actions=[
                {"label": "前往标书导出", "route": "/export"},
                {"label": "管理资质证照库", "route": "/knowledge?tab=assets"},
            ],
            suggestions=[
                "上传证照后怎么在正文里自动贴图？",
                "技术标暗标怎么防泄密？",
                "证照过期被拦截怎么办？",
            ],
            topic="export_watermark",
        )

    # ── 3. 标书导出：技术标暗标防泄密 ───────────────────────────────────
    if any(k in text_low for k in ("暗标", "盲评", "防泄密", "防泄露")):
        return _build_rule_response(
            reply=(
                "导出 **「技术标暗标」** 时，系统会自动做四重防泄密保护，同时需配合一项人工复核：\n"
                "1. **版面与元数据剥离**：自动去掉封面、页眉页脚、页码以及 Word 文档作者等属性信息。\n"
                "2. **企业占位符自动脱敏**：`{{company.name}}` 自动替换为「投标人」，其余企业信用代码、地址、开户行、`{{legal_rep.id_no}}`、`{{shareholders.table}}` 全部剥离清空。\n"
                "3. **0 张证照贴图**：强制拦截所有 `[[证照:*]]` 标签，营业执照、身份证与资质扫描件绝不会被写入暗标文档。\n"
                "4. **导出前防泄露体检**：自动扫描正文是否残留公司全称/简称。\n"
                "- **人工必查提醒**：系统不会改写你在普通段落、表格或配图画面里手写的文字。定稿前请务必在 Word 里全文搜索 **公司全称/简称、商标品牌、专利软著号与人员真实姓名**，确认零残留。"
            ),
            actions=[
                {"label": "前往标书导出", "route": "/export"},
                {"label": "查看企业基础档案", "route": "/knowledge?tab=profile"},
            ],
            suggestions=[
                "怎么给证照自动加投标水印？",
                "导出的 Word 目录没页码怎么更新？",
                "导出前证照过期被拦截怎么办？",
            ],
            topic="export_darkbid",
        )

    # ── 4. 标书导出：证照过期拦截与导出前检 ──────────────────────────────
    if any(k in text_low for k in ("过期", "临期")) or ("拦截" in text_low and any(k in text_low for k in ("证照", "证书", "导出", "体检"))):
        return _build_rule_response(
            reply=(
                "导出前检触发 **过期证照拦截** 是为了防止提交失效证书导致废标，处理步骤如下：\n"
                "1. **查看拦截明细**：在「标书导出」前检报告中定位标记为「已过期」的具体证照槽位（临期 ≤30 天会给出黄色预警，已过期会强制拦截）。\n"
                "2. **更新有效原件**：前往「知识库 → 资质证照库」，点击对应槽位上传最新有效扫描件并更新「有效期截止日」（单实例槽位如营业执照、ISO 证书上传后会自动替换旧版）。\n"
                "3. **重新预检导出**：返回「标书导出」刷新体检，确认无过期项与残留 `【待补】` 后即可顺利导出。"
            ),
            actions=[
                {"label": "前往资质证照库更新", "route": "/knowledge?tab=assets"},
                {"label": "返回标书导出", "route": "/export"},
            ],
            suggestions=[
                "怎么给证照自动加投标水印？",
                "导出的 Word 目录没页码怎么更新？",
                "营业执照和股东身份证放哪儿？",
            ],
            topic="export_expiry",
        )

    # ── 5. 标书导出：Word 目录更新(F9) / PDF 导出失败 / 一正多副 ─────────
    if any(k in text_low for k in ("目录没页码", "没有页码", "更新目录", "f9", "页码没变", "导出pdf", "导出 pdf", "跑版", "一正多副", "正本", "副本", "封面信息")):
        return _build_rule_response(
            reply=(
                "标书导出高频排版与交付问题处理方式：\n"
                "1. **Word 目录没页码 / 改完内容页码没变**：用 Microsoft Word 或 WPS 打开导出的 `.docx`，右键目录选 **「更新域 → 更新整个目录」**（Windows 按 `Ctrl + A` 再按 `F9`；macOS 全选后右键目录更新域）即可立即生成准确页码。\n"
                "2. **直出 PDF 失败或跨页表跑版**：直出 PDF 依赖本机安装的 Word 或 LibreOffice（及仿宋等字体）。若报错或跑版，建议先 **「导出 Word (.docx)」**，在本地打开按 `F9` 核对无误后再「另存为 PDF」。\n"
                "3. **制作纸质“一正多副”**：在「二、投标封面信息配置」先选 **「正本」** 保存导出，再切为 **「副本」** 重新导出一份即可。"
            ),
            actions=[
                {"label": "前往标书导出", "route": "/export"},
                {"label": "管理样式模板", "route": "/settings?tab=templates"},
            ],
            suggestions=[
                "技术标暗标怎么防泄密？",
                "怎么给证照自动加投标水印？",
                "招标书有特殊行距和装订线要求怎么设？",
            ],
            topic="export_toc_pdf",
        )

    # ── 6. 投标生成：知识库引用、占位符语法 & 正文自动贴证照 ────────────
    if (
        any(k in text_low for k in ("占位符", "[[证照", "{{", "自动贴图", "怎么贴"))
        or (
            any(k in text_low for k in ("贴图", "插入", "附上", "引用"))
            and any(k in text_low for k in ("证照", "营业执照", "身份证", "证书", "股东表", "企业信息", "企业档案"))
        )
    ):
        mentions_kb = "知识库" in text_low
        if mentions_kb:
            reply_text = (
                "撰写正文时同时联动 **参考文档库（RAG）**、**企业结构化占位符** 与 **证照原件贴图** 的标准做法：\n"
                "1. **参考文档库（RAG）引用**：在「投标生成 → ② 撰写章节正文」左侧展开 **「写作设置」**，选择 **「结合企业知识库 + 大纲编写（推荐）」** 或 **「严格仅用企业知识库」**（防编造，缺项标 `【待补：...】`），生成时自动按章节语义召回历史标书、产品方案与脱敏台账。\n"
                "2. **企业公开字段占位符**：写入 `{{company.name}}`（企业全称）、`{{company.credit_code}}`（统一社会信用代码）、`{{company.registered_capital}}`、`{{company.address}}`、`{{company.bank_name}}`、`{{company.bank_account}}`、`{{legal_rep.name}}`、`{{authorized_rep.name}}` 等。\n"
                "3. **本地敏感专属占位符（永不发外部模型）**：`{{legal_rep.id_no}}`（法人身份证号）、`{{authorized_rep.id_no}}`（授权代表身份证号）、`{{shareholders.table}}`（自动生成标准 Word 股东及出资结构表）。\n"
                "4. **证照原件贴图标签**：独立成行写 `[[证照:business_license]]`、`[[证照:iso_9001]]`、`[[证照:legal_rep_id_card]]`（法人身份证正反面自动同页配对）、`[[证照:shareholder_id]]` 等，导出 Word 时本地高清贴图并自动加水印。"
            )
            placeholder_actions = [
                {"label": "前往投标生成", "route": "/generate"},
                {"label": "管理参考文档库", "route": "/knowledge?tab=kb"},
                {"label": "维护企业基础档案", "route": "/knowledge?tab=profile"},
                {"label": "管理资质证照库", "route": "/knowledge?tab=assets"},
            ]
        else:
            reply_text = (
                "正文引用企业档案字段与自动贴证照图的标准语法如下（仅需先维护档案/上传原件，导出 Word 时本地自动替换）：\n"
                "1. **企业公开字段占位符**：`{{company.name}}`（企业全称）、`{{company.credit_code}}`（统一社会信用代码）、`{{company.registered_capital}}`、`{{company.address}}`、`{{company.bank_name}}`、`{{company.bank_account}}`、`{{legal_rep.name}}`、`{{authorized_rep.name}}` 等。\n"
                "2. **本地敏感专属占位符（永不发外部模型）**：`{{legal_rep.id_no}}`（法人身份证号）、`{{authorized_rep.id_no}}`（授权代表身份证号）、`{{shareholders.table}}`（自动生成标准 Word 股东及出资结构表）。\n"
                "3. **证照原件贴图标签**：独立成行写入 `[[证照:business_license]]`（营业执照）、`[[证照:iso_9001]]`、`[[证照:legal_rep_id_card]]`（法人身份证正反面自动同页配对）、`[[证照:authorized_rep_id_card]]`、`[[证照:shareholder_id]]`、`[[证照:qualification_cert]]`；也可带图题如 `[[证照:business_license|营业执照副本]]`。\n"
                "- 提示：正文中的 `[插图位置：图名]` 用于 AI 章节配图，若某章不配图无需手删，导出会自动清理。"
            )
            placeholder_actions = [
                {"label": "前往投标生成", "route": "/generate"},
                {"label": "维护企业基础档案", "route": "/knowledge?tab=profile"},
                {"label": "管理资质证照库", "route": "/knowledge?tab=assets"},
            ]
        return _build_rule_response(
            reply=reply_text,
            actions=placeholder_actions,
            suggestions=[
                "怎么给证照自动加投标水印？",
                "技术标暗标怎么防泄密？",
                "资质业绩章怎么防止 AI 编造假数据？",
            ],
            topic="generate_placeholders",
        )

    # ── 7. 投标生成：防编造（严格仅用企业知识库）& 补充素材 & 【待补】 ───
    if any(k in text_low for k in ("防编造", "防止编造", "编造假", "虚构", "严格仅用", "待补", "补充素材", "套话多", "怎么引用知识库", "引用知识库")):
        return _build_rule_response(
            reply=(
                "防止 AI 编造资质/业绩并把正文写实，建议配合使用三招：\n"
                "1. **商务/资质/业绩/人员章选「严格仅用企业知识库」**：在「投标生成 → ② 撰写章节正文」左侧展开「写作设置」，勾选该模式；知识库未查到的证书编号、合同金额或人员信息会自动标为 `【待补：...】` 提醒人工核填，绝不编造。\n"
                "2. **重点技术章先填「补充素材」抽屉**：点开顶部「补充素材」录入我方产品型号、核心参数、工期节点、驻场名单与 SLA 承诺并保存，再生成正文即可大幅减少泛泛套话。\n"
                "3. **按意见重写与终稿核清**：对不满意的章节用「按意见重写」或「扩写/润色」微调；导出前务必跑一次版式预检，确认所有 `【待补】` 已替换为真实数据。"
            ),
            actions=[
                {"label": "打开章节补充素材", "route": "/generate?tab=generate&drawer=supplement"},
                {"label": "管理参考文档库", "route": "/knowledge?tab=kb"},
            ],
            suggestions=[
                "正文怎么插入营业执照和法人身份证贴图？",
                "纯图片扫描件 PDF 传知识库能检索吗？",
                "批量生成报错限速或超时怎么调并发？",
            ],
            topic="generate_strict_kb",
        )

    # ── 8. 投标生成：目录编排与调序（会不会丢正文） ─────────────────────
    if any(k in text_low for k in ("编排目录", "目录编排", "标书目录", "投标目录", "生成目录", "目录调序", "拖动顺序", "改章节标题", "正文会丢", "漏项核对", "保存目录", "重写大纲", "修改大纲")):
        return _build_rule_response(
            reply=(
                "在「投标生成 → ① 编排标书目录」调整目录时的关键规则：\n"
                "1. **优先按评分项建目录**：选「按招标评分项生成目录（推荐）」，并用顶部「评分项漏项核对」一键补齐缺漏章节，也可从「常用章节模板」快速补册。\n"
                "2. **哪些操作不会丢正文**：重命名章节标题、按手柄上下拖动调序、一键新增缺漏章节，**已写正文、配图与历史版本都会完整保留**。\n"
                "3. **注意风险与保存**：**删除目录章节并保存**会同步清除该章正文；每次改完目录务必点右上角 **「保存目录修改」**，正文撰写页才会同步最新目录。"
            ),
            actions=[
                {"label": "前往编排标书目录", "route": "/generate?tab=outline"},
                {"label": "前往撰写章节正文", "route": "/generate?tab=generate"},
            ],
            suggestions=[
                "资质业绩章怎么防止 AI 编造假数据？",
                "怎么引用知识库和企业占位符？",
                "批量生成报错限速或超时怎么调并发？",
            ],
            topic="generate_outline",
        )

    # ── 8.5 平台设置：样式模板 + 默认生成并发数合并咨询 ─────────────────
    if any(k in text_low for k in ("样式模板", "自定义模板")) and any(
        k in text_low for k in ("并发", "运行参数", "偏好设置")
    ):
        return _build_rule_response(
            reply=(
                "这两项都在 **「平台设置」** 的对应页签中统一调整：\n"
                "1. **样式模板（字体/行距/页边距/装订线）**：前往 **「平台设置 → 样式模板」**，可基于通用标准标书、政府采购、工程建设等内置模板点 **「复制为自定义模板」** 修改保存，保存后在「标书导出」和「Word 排版」均可直接选用。\n"
                "2. **默认生成并发数与运行参数**：前往 **「平台设置 → 运行参数设置」**，可调整默认生成方式与章节批量生成并发数；如果批量写标书遇到模型平台限速或超时，建议将并发数调低到 **`1～2`**。"
            ),
            actions=[
                {"label": "管理样式模板", "route": "/settings?tab=templates"},
                {"label": "调整运行参数与并发", "route": "/settings?tab=preferences"},
                {"label": "前往投标生成", "route": "/generate"},
            ],
            suggestions=[
                "批量生成报错限速或超时怎么处理？",
                "导出的 Word 目录没页码怎么更新？",
                "技术标暗标怎么防泄密？",
            ],
            topic="settings_templates_and_preferences",
        )

    # ── 9. 投标生成 & 平台设置：并发限速调优 / 全流程自动生成暂停 ────────
    if any(k in text_low for k in ("并发", "限速", "请求频繁", "全流程自动生成", "批准通过", "阶段暂停")) or (
        "超时" in text_low and any(k in text_low for k in ("批量", "生成", "写标", "章节"))
    ):
        return _build_rule_response(
            reply=(
                "批量写标书遇到限速/超时或全流程任务暂停的处理办法：\n"
                "1. **调低并发数防限速**：批量生成中断时，**已写完的章节会自动保留**不会白跑。前往「平台设置 → 运行参数设置」把章节生成并发数调低到 **`1～2`**，再回来点「一键生成未完成章节」继续补写剩余章节即可。\n"
                "2. **「全流程自动生成」停在待审核**：如果勾选了阶段暂停，每跑完一个阶段（解读/大纲/正文）需在进度面板内点击 **「批准通过」** 才会继续执行下一步。"
            ),
            actions=[
                {"label": "前往运行参数设置", "route": "/settings?tab=preferences"},
                {"label": "返回投标生成", "route": "/generate"},
            ],
            suggestions=[
                "资质业绩章怎么防止 AI 编造假数据？",
                "怎么配置对话 LLM 和向量 Embedding 模型？",
                "改章节标题或拖动顺序，已写好的正文会丢吗？",
            ],
            topic="generate_concurrency",
        )

    # ── 10. 知识库：纯图片扫描件 PDF 检索问题 ───────────────────────────
    if (
        (
            any(k in text_low for k in ("能检索吗", "能搜索吗", "检索不到", "搜不到", "没引用到", "查不到"))
            and not any(k in text_low for k in ("源头直采", "标讯", "商机", "招标公告"))
        )
        or (any(k in text_low for k in ("扫描件", "纯图片", "扫描版")) and "知识库" in text_low)
    ):
        return _build_rule_response(
            reply=(
                "**纯图片扫描件 PDF 传到「参考文档库」无法有效检索**（打开后鼠标选不中文字的扫描件提取不到证号、金额与日期，即使显示入库完成，AI 写标书时也召回不到内容）。\n"
                "推荐采用 **「双轨存放」**：\n"
                "1. **需要原样贴图**：营业执照、身份证、ISO/资质证书、财务审计报告（支持完整上传 ≤80 页或按页码范围截取关键页）等扫描件，上传到 **「资质证照库」**，仅本地保密保存、不入向量库，正文用 `[[证照:slot_key]]` 原样高清贴图并自动加水印。\n"
                "2. **需要 AI 检索引用**：将资质清单、同类业绩合同要点、核心团队简历与产品参数整理成可编辑的 **Word / 文字版 PDF 台账** 后上传到 **「参考文档库」**，并用页面下方「资料检索效果测试」确认能精准命中。"
            ),
            actions=[
                {"label": "前往资质证照库", "route": "/knowledge?tab=assets"},
                {"label": "前往参考文档库", "route": "/knowledge?tab=kb"},
            ],
            suggestions=[
                "参考文档库、企业档案、资质证照库有啥区别？",
                "营业执照和股东身份证放哪儿？",
                "更换向量模型后知识库报错怎么办？",
            ],
            topic="knowledge_scanned_pdf",
        )

    # ── 11. 平台设置：更换向量模型（Embedding）后知识库报错 ──────────────
    if (
        any(k in text_low for k in ("向量模型", "embedding", "向量"))
        and any(k in text_low for k in ("更换", "换", "切换", "报错", "出错", "失败", "维度", "不兼容"))
    ) or (
        "知识库" in text_low and any(k in text_low for k in ("报错", "维度", "出错", "失败"))
    ):
        return _build_rule_response(
            reply=(
                "更换 **向量（Embedding）模型** 后旧知识库报错的原因与解决方法：\n"
                "1. **原因**：不同向量模型生成的向量维度与语义空间互不兼容，旧 ChromaDB 索引无法用新模型直接检索或追加切块。\n"
                "2. **解决方式（二选一）**：\n"
                "   - **使用新模型（推荐）**：在「参考文档库」新建知识库，重新上传文字版企业资料以按新模型重建索引。\n"
                "   - **继续沿用旧库**：回到「平台设置 → 模型配置」将向量（Embedding）绑定切回原模型。\n"
                "- 提示：知识库入库与检索必须先配置可用的 Embedding API Key；企业基础档案与资质证照库不走向量化，不受更换向量模型影响。"
            ),
            actions=[
                {"label": "前往模型配置", "route": "/settings?tab=llm"},
                {"label": "前往参考文档库", "route": "/knowledge?tab=kb"},
            ],
            suggestions=[
                "怎么配置对话 LLM、向量和 AI 配图模型？",
                "纯图片扫描件 PDF 传知识库能检索吗？",
                "参考文档库、企业档案、资质证照库有啥区别？",
            ],
            topic="settings_embedding",
        )

    # ── 12. 工作台：管理员「我的项目 / 全部项目」视角切换与项目归属 ─────
    if any(k in text_low for k in ("全部项目", "我的项目", "别人的项目", "他人项目", "成员的项目", "成员项目", "项目归属", "转交项目", "切换视角")):
        return _build_rule_response(
            reply=(
                "团队模式下的 **项目隔离与管理员视角切换** 说明：\n"
                "1. **管理员默认看「我的项目」，可一键切「全部项目」**：在工作台与顶部项目下拉菜单中，管理员默认展示自己的项目以保持界面清爽；需要协同检查或介入处理时，一键切换到 **「全部项目」**（卡片与顶栏会清晰标注项目归属成员），即可查看、修改、转交负责人或删除任意成员的项目。\n"
                "2. **普通成员项目独立隔离**：普通成员各自独立创建、编写、审查、导出和**归档/恢复**自己的标书项目，互不干扰；为防止误删重要标书，普通成员账号默认不可删除项目。\n"
                "3. **跨项目操作防打断**：管理员从「全部项目」或管理中心进入他人项目进行审阅、编辑时，刷新列表不会丢失当前跨用户项目上下文。"
            ),
            actions=[
                {"label": "返回工作台", "route": "/dashboard"},
                {"label": "前往权限管理", "route": "/settings?tab=rbac"},
            ],
            suggestions=[
                "普通成员和管理员分别能做什么？",
                "为什么普通成员不能删除项目或标讯？",
                "团队模式下为什么看不到身份证号或不能编辑企业资料？",
            ],
            topic="dashboard_team_scope",
        )

    # ── 12.5 平台设置：双角色极简体系、敏感证件脱敏与权限边界 ───────────
    is_news_sharing_focus = (
        any(k in text_low for k in ("资讯中心", "标讯中心", "资讯共享", "标讯共享", "全员共享", "监控任务"))
        and any(k in text_low for k in ("共享", "采集", "一键立项", "去重"))
        and not any(k in text_low for k in ("删除项目", "删不了项目", "身份证", "企业资料", "企业档案", "知识库", "分别能做什么", "有什么区别", "角色区别", "权限管理"))
    )
    if not is_news_sharing_focus and (
        any(k in text_low for k in (
            "company.sensitive", "company.write", "project.delete", "news.manage",
            "敏感权限", "角色权限", "权限管理", "双角色", "普通成员", "有哪些角色", "角色区别",
            "管理员和成员", "成员和管理员", "撰写员", "审核员", "项目经理", "四种角色",
            "看不到身份证", "打码", "脱敏显示", "显示星号", "****", "rbac", "团队权限", "团队角色",
            "不能删除项目", "删不了项目", "删除不了项目", "没有删除按钮", "为什么不能删",
            "不能删标讯", "删不了标讯", "删除标讯", "删除监控任务",
            "不能编辑企业", "编辑不了企业", "不能修改企业", "改不了企业", "只读",
        ))
        or ("团队模式" in text_low and any(k in text_low for k in ("敏感", "身份证", "股东", "权限", "角色", "谁能查看", "删除", "编辑")))
        or ("管理员" in text_low and any(k in text_low for k in ("普通成员", "成员", "区别", "权限", "职责", "分工", "能做什么")))
    ):
        return _build_rule_response(
            reply=(
                "团队模式采用清晰的 **「管理员 + 普通成员」双角色体系**：\n"
                "1. **为什么看不到身份证号或不能编辑企业资料？**\n"
                "   - 当前若为 **普通成员** 账号，知识库（含参考文档库、企业基础档案与资质证照库）及样式模板默认支持只读检索与引用；法人/授权代表身份证号、股东名单及敏感证件受隐私保护显示为 `****`（打码保护），**导出标书时服务端仍会自动完成本地回填与贴图**，不影响正常编标。\n"
                "   - 如需新增或更新企业资料、证照或样式模板，请联系管理员统一维护。\n"
                "2. **普通成员与管理员的职责边界**：\n"
                "   - **普通成员**：各自独立创建、编写、审查、导出和归档自己的标书项目（不可删除项目）；全员共享资讯中心（可浏览、采集、建监控任务、一键立项到个人名下，不可删除标讯/任务）；只读检索与引用企业公开资料库。\n"
                "   - **管理员**：工作台默认查看「我的项目」，可一键切换「全部项目」（显示项目归属成员）并查看、修改、转交或删除任意项目；负责维护企业公共资料库、删除过期/无效资讯以及配置平台模型与成员账号。\n"
                "3. **管理员按需调整权限**：单机免登录模式默认拥有全部能力；团队模式下如需调整普通成员的细分能力（例如开启敏感身份查看/维护权限），请由管理员前往 **「平台设置 → 权限管理」** 按需勾选（未开启时保存公开字段会自动保留真实身份证号，不会被 `****` 覆盖）。"
            ),
            actions=[
                {"label": "前往权限管理", "route": "/settings?tab=rbac"},
                {"label": "查看企业敏感档案区", "route": "/knowledge?tab=profile&section=sensitive"},
            ],
            suggestions=[
                "管理员怎么查看和修改团队全部项目？",
                "企业基础档案里的敏感信息会发给外部 AI 吗？",
                "参考文档库、企业档案、资质证照库有啥区别？",
            ],
            topic="settings_rbac",
        )

    # ── 12.8 管理中心：模型单价/费用账单 & 全团队项目进度/截标提醒 ───────
    if any(k in text_low for k in ("模型单价", "费用账单", "用量与费用", "单价在哪里", "单价怎么配")):
        return _build_rule_response(
            reply=(
                "费用账单中的 **模型单价** 在 **「管理中心 → 用量与费用」** 中直接配置：\n"
                "1. 进入「管理中心 → 用量与费用」，点击 **「模型单价配置」** 即可为各供应商与模型维护输入/输出单价。\n"
                "2. 保存后，团队账单会自动按所配单价实时核算各成员与各项目的模型费用。\n"
                "- 提示：如需新增或切换模型供应商与 API Key，请前往「平台设置 → 模型配置」。"
            ),
            actions=[
                {"label": "管理中心 · 用量与费用", "route": "/admin?tab=usage"},
                {"label": "前往模型配置", "route": "/settings?tab=llm"},
            ],
            suggestions=[
                "如何查看全团队项目进度与截标提醒？",
                "普通成员和管理员的权限有什么区别？",
                "怎么配置对话 LLM、向量和 AI 配图模型？",
            ],
            topic="admin_usage_pricing",
        )

    if any(k in text_low for k in ("截标提醒", "全团队项目进度", "团队项目进度")):
        return _build_rule_response(
            reply=(
                "管理员可通过 **「管理中心」** 全局掌握团队项目进度与截标提醒：\n"
                "1. **数据总览**：进入「管理中心 → 数据总览」一眼查看活跃项目分布与临近截标提醒。\n"
                "2. **全部项目**：进入「管理中心 → 全部项目」按负责人或阶段筛选查看全团队标书进度，并可审阅或转交负责人。\n"
                "- 提示：在工作台顶栏也可一键切换「我的项目 / 全部项目」。"
            ),
            actions=[
                {"label": "管理中心 · 数据总览", "route": "/admin?tab=overview"},
                {"label": "管理中心 · 全部项目", "route": "/admin?tab=projects"},
                {"label": "返回工作台", "route": "/dashboard"},
            ],
            suggestions=[
                "费用账单里的模型单价在哪里配置？",
                "普通成员和管理员的权限有什么区别？",
                "管理员怎么查看和修改团队全部项目？",
            ],
            topic="admin_projects_overview",
        )

    # ── 13. 平台设置：模型配置（LLM / Embedding / AI 配图） ─────────────
    if any(k in text_low for k in ("模型配置", "api key", "apikey", "配图模型", "文生图", "配置模型", "哪些模型", "供应商", "对话模型")) or (
        ("llm" in text_low or "模型" in text_low) and any(k in text_low for k in ("配置", "设置", "绑定"))
    ):
        return _build_rule_response(
            reply=(
                "在「平台设置 → 模型配置」中，**首次使用只需先填 1 个对话（LLM）模型的 API Key 即可立刻开始解读与写标书**；如需知识库检索与自动生图，再按需补充其余两项：\n"
                "1. **添加供应商**：选择内置供应商（硅基流动、DeepSeek、阿里百炼、火山方舟、OpenAI）或自定义端点，填好 API Key 并保存。\n"
                "2. **按需绑定三项能力**：\n"
                "   - **对话（LLM，必配）**：驱动招标解读、大纲与正文生成、合规审查及 AI 助手增强。\n"
                "   - **向量（Embedding，按需）**：驱动「参考文档库」切片入库与语义召回。\n"
                "   - **AI 配图（文生图，按需）**：驱动正文 `[插图位置]` 一键生成架构图/流程图。\n"
                "- 提示：未配置外部 LLM 时，AI 助手的本地规则问答、企业档案占位符填充、证照贴图水印与 Word 排版仍可离线使用。"
            ),
            actions=[
                {"label": "前往模型配置", "route": "/settings?tab=llm"},
            ],
            suggestions=[
                "更换向量模型后知识库报错怎么办？",
                "批量生成报错限速或超时怎么调并发？",
                "普通成员和管理员分别能做什么？",
            ],
            topic="settings_llm",
        )

    # ── 14. 平台设置：样式模板自定义 ────────────────────────────────────
    if any(k in text_low for k in ("样式模板", "自定义模板", "装订线", "页边距", "固定磅值", "行距")) and "暗标" not in text_low:
        return _build_rule_response(
            reply=(
                "招标书对字体、字号、固定磅值行距、页边距或装订线有特殊要求时：\n"
                "1. 前往 **「平台设置 → 样式模板」**，在最接近的内置模板（通用标准标书、政府采购、工程建设等）上点 **「复制为自定义模板」**。\n"
                "2. 按招标文件装帧条款修改各级标题、正文字体字号、行距、页边距与页眉页脚后保存。\n"
                "3. 保存后在 **「标书导出」** 和 **「Word 排版」** 的模板下拉框中均可直接选用。"
            ),
            actions=[
                {"label": "管理样式模板", "route": "/settings?tab=templates"},
                {"label": "前往 Word 排版", "route": "/format"},
                {"label": "前往标书导出", "route": "/export"},
            ],
            suggestions=[
                "导出的 Word 目录没页码怎么更新？",
                "排版后出现双重编号怎么处理？",
                "技术标暗标怎么防泄密？",
            ],
            topic="settings_templates",
        )

    # ── 15. 招标解读：补遗 / 答疑 / 更正清空重跑 ────────────────────────
    if any(k in text_low for k in ("补遗", "答疑", "更正公告", "澄清文件", "清空上次", "重跑解读", "重新解读")):
        return _build_rule_response(
            reply=(
                "中途收到 **补遗通知、答疑纪要或更正公告** 时，请按以下顺序重跑解读以防沿用旧口径：\n"
                "1. 在「招标解读」增补上传最新补遗/更正文件，重新点击 **「开始解析」**。\n"
                "2. 启动解读前，**务必勾选「清空上次解读记录并重新分析」**；否则默认保留合并旧记录，变更后的最高限价、开标时间或评分权重可能无法替换旧要求。\n"
                "3. 解读完成后复核「废标红线核验」与「评分细则表」，再同步调整目录或正文。"
            ),
            actions=[
                {"label": "前往招标解读", "route": "/interpret"},
            ],
            suggestions=[
                "评分细则表总分不对或扫描件字数很少怎么办？",
                "★ 和 ▲ 实质性红线怎么重点核验？",
                "为什么重传招标书后投标生成被重新锁上了？",
            ],
            topic="interpret_addendum",
        )

    # ── 16. 标书合规审查：站内体检 vs 外部双文件对比 & 废标自查 ──────────
    if any(k in text_low for k in ("外部标书", "双文件", "站内项目体检", "站内体检", "废标自查", "骑缝章", "漏盖", "保证金", "合规审查", "合规检查", "标书查重", "只传了投标文件", "漏分项", "自动检查")):
        return _build_rule_response(
            reply=(
                "**标书合规审查**使用要点：\n"
                "1. **站内项目体检 vs 外部标书对比**：\n"
                "   - 系统内在编项目选 **「站内项目体检」**，自动关联招标解读与全书正文。\n"
                "   - 线下写好的 Word/PDF 选 **「外部标书对比」**（免新建项目）；注意**只传投标文件只能查错别字、前后金额矛盾与查重**，要查废标红线、★/▲ 偏离和评分漏项，必须**同时上传招标文件 + 投标文件**。\n"
                "2. **全面检查与原图核对**：初次交标先跑「全面检查（推荐）」；标书里以图片形式贴入的营业执照/检测报告，自动审查可能读不出有效期，高风险条目请翻页对照原图。\n"
                "3. **线下实物核销**：公章、骑缝章、法定代表人/授权代表签字、密封封装及保证金从基本户按时转出，请切到 **「废标自查」** 逐条打勾核销。"
            ),
            actions=[
                {"label": "外部标书对比", "route": "/check?mode=upload"},
                {"label": "站内项目体检", "route": "/check?mode=project"},
            ],
            suggestions=[
                "老 .doc 或 .wps 文档怎么转成标准 .docx 排版？",
                "技术标暗标怎么防泄密？",
                "导出的 Word 目录没页码怎么更新？",
            ],
            topic="check_modes",
        )

    # ── 17. 招标解读：扫描件字数少 / 重新提取评分表 / ★▲ 红线 ──────────
    if any(k in text_low for k in ("重新提取评分表", "评分细则", "评分表", "总分不对", "废标红线", "实质性条款", "★", "▲", "控标")) or (
        any(k in text_low for k in ("解析", "解读")) and any(k in text_low for k in ("扫描件", "字数少", "漏字", "错行", "红线"))
    ):
        return _build_rule_response(
            reply=(
                "招标解读遇到解析漏字、评分表缺漏或核查 ★/▲ 红线的实用技巧：\n"
                "1. **扫描件字数偏少 / 跨页表错行**：纯图片扫描 PDF 容易漏字，建议优先换传招采平台下载的 **Word 原稿或可复制文字版 PDF** 重新解析。\n"
                "2. **评分细则表总分不对**：无需全量重跑，切到 **「评分细则表」** 页签单独点击 **「重新提取评分表」** 即可定向修复。\n"
                "3. **★/▲ 实质性条款与隐蔽废标点**：切到 **「废标红线核验」** 跑专项深度扫描，并对照原文出处二次复核合同专用条款/参数注脚中的原厂授权、检测报告、负偏离上限、最高限价与保证金到账时间。"
            ),
            actions=[
                {"label": "前往招标解读", "route": "/interpret"},
                {"label": "下一步：投标生成", "route": "/generate"},
            ],
            suggestions=[
                "中途收到补遗或答疑怎么重跑招标解读？",
                "怎么按招标评分项编排标书目录？",
                "交标前怎么做全面合规审查？",
            ],
            topic="interpret_scoring_redline",
        )

    # ── 18. Word 排版：.doc/.wps 转换、深度美化去双重编号、双版本修订 ────
    if any(k in text_low for k in ("双重编号", "深度美化", "修订对比", "双版本", ".wps", "老 .doc", "老.doc", "格式检查", "前后对比", "word排版", "word 排版")) or (
        ".doc" in text_low and any(k in text_low for k in ("无法处理", "不支持", "排版", "转换", "另存"))
    ):
        return _build_rule_response(
            reply=(
                "**Word 排版**常见操作与排障指南（均生成独立新稿，不修改原文件）：\n"
                "1. **老 `.doc` / `.wps` / 加密文档无法处理**：本页仅支持未加密的标准 `.docx`。请先在本地 Word 或 WPS 打开解除编辑保护，执行 **「另存为 .docx」** 后再上传。\n"
                "2. **排版后出现“双重编号”或普通句误判为标题**：原稿段首含手打序号/多余空格时，勾选 **「深度美化」** 重新排版即可自动清理；若含十几列超宽表，下载后请抽查换行效果。\n"
                "3. **双版本修订对比方向反了**：切到「双版本修订对比」，固定 **左侧传旧稿、右侧传新稿**；若红蓝增删方向相反，互换左右文档重跑即可。"
            ),
            actions=[
                {"label": "前往 Word 排版", "route": "/format"},
                {"label": "双版本修订对比", "route": "/format?tab=revision"},
                {"label": "管理样式模板", "route": "/settings?tab=templates"},
            ],
            suggestions=[
                "招标书有特殊行距和装订线要求怎么设？",
                "导出的 Word 目录没页码怎么更新？",
                "线下现成标书怎么直接做合规审查？",
            ],
            topic="format_tips",
        )

    # ── 19. 标讯中心：源头直采短词技巧 / AI 挑标 / 监控 / 一键立项 / 共享 ─
    if any(k in text_low for k in ("源头直采", "采集关键词", "短词", "智能挑标", "挑标", "标讯", "自动化监控", "访问受限", "一键立项", "粘贴网页公告", "漏标", "资讯共享", "标讯共享", "全员共享", "资讯中心")) or (
        "招标公告" in text_low and any(k in text_low for k in ("采集", "转成", "立项", "项目"))
    ):
        return _build_rule_response(
            reply=(
                "**标讯中心**高效找标与避坑技巧：\n"
                "1. **源头直采短词技巧**：「采集关键词（必含过滤）」默认严格过滤，填太长太细的项目名容易把目标标讯全滤掉；建议只填 **2～4 字核心词**（如“算力”“弱电”“医疗”），想广泛浏览则留空关键词。\n"
                "2. **AI 智能挑标更准的方法**：在企业画像里写清主营产品、核心资质、意向地区以及**明确不做的业务**（如“做软件平台，有 CMMI5，不做土建和纯硬件”）。\n"
                "3. **访问受限冷却 & 一键立项**：触发官网防刷时把采集节奏切为 **「稳健」** 稍后再试，或用 **「粘贴网页公告导入」**；锁定项目点 **「一键立项解读」** 建项到个人名下，若正式招标书需 CA 锁报名下载，下载后拖入「招标解读」即可。\n"
                "4. **全团队共享池（团队模式）**：采集到的标讯与监控任务全员共享且自动去重，普通成员与管理员均可浏览、采集、新建/启停监控任务并一键立项到自己名下；删除过期或无效标讯与监控任务仅限管理员操作。\n"
                "- 提示：单机版「自动化监控」在软件开启（含最小化）期间自动巡检，关闭软件后暂停，下次打开采集会自动去重补齐。"
            ),
            actions=[
                {"label": "前往标讯中心", "route": "/news"},
                {"label": "前往招标解读", "route": "/interpret"},
            ],
            suggestions=[
                "中途收到补遗或答疑怎么重跑招标解读？",
                "为什么普通成员不能删除标讯或监控任务？",
                "营业执照和股东身份证放哪儿？",
            ],
            topic="news_tips",
        )

    # ── 20. 工作台：流程解锁门禁（小锁点不开）与多项目并行 ──────────────
    if any(k in text_low for k in ("小锁", "点不开", "解锁", "门禁", "锁住", "锁上", "锁定", "切换项目", "打断", "先新建项目", "标准流程", "从新建项目")):
        return _build_rule_response(
            reply=(
                "工作台项目流程门禁与并行机制说明：\n"
                "1. **为什么「投标生成」或「标书导出」带小锁点不开？** 项目按产出逐步开放：完成 **「招标解读」** → 解锁「投标生成」；至少写完 **1 章正文** → 解锁「标书导出」。如果中途清空重传了招标书，或把目录删空保存，后续步骤会自动重新上锁，防止误拿旧版内容编标。\n"
                "2. **线下现成标书无需新建项目**：想直接查废标项或调版式，点左侧「标书合规审查（外部标书对比）」或「Word 排版」上传即可。\n"
                "3. **切换项目不打断后台任务**：同时跟进多个项目时切换当前工作项目，原项目运行中的解析、解读或批量写标会在后台继续执行。"
            ),
            actions=[
                {"label": "返回工作台", "route": "/dashboard"},
                {"label": "前往招标解读", "route": "/interpret"},
                {"label": "外部标书对比", "route": "/check?mode=upload"},
            ],
            suggestions=[
                "中途收到补遗或答疑怎么重跑招标解读？",
                "线下现成标书怎么直接做合规审查？",
                "营业执照和股东身份证放哪儿？",
            ],
            topic="dashboard_gates",
        )

    # ── 21. 隐私边界专项问答（企业档案/身份证会不会发给外部 AI） ─────────
    if any(k in text_low for k in ("会发给", "外发", "泄露给", "传给外部", "发给外部", "隐私")) and any(
        k in text_low for k in ("身份证", "股东", "银行账号", "企业档案", "证照", "敏感", "大模型", "ai", "llm")
    ):
        return _build_rule_response(
            reply=(
                "BidMaster-Pro 对企业敏感信息执行严格的 **本地隔离边界**：\n"
                "1. **永不入向量库、永不发外部 LLM**：企业基础档案中的法人/授权代表身份证号、股东名单、银行账号，以及资质证照库中的全部图片/敏感证件备注，绝不写入 ChromaDB，也不会出现在发送给外部大模型的上下文中。\n"
                "2. **本地导出回填**：正文里仅写占位符（如 `{{legal_rep.id_no}}`、`{{shareholders.table}}`、`[[证照:shareholder_id]]`），直到本机导出 Word 时才由本地引擎填入真实内容并叠加防盗水印。\n"
                "3. **对话脱敏保护**：在 AI 助手中提问时，若误输入身份证号、手机号、统一社会信用代码、银行账号或邮箱，发往外部模型前系统会自动脱敏替换。"
            ),
            actions=[
                {"label": "查看本地敏感档案区", "route": "/knowledge?tab=profile&section=sensitive"},
                {"label": "管理资质证照库", "route": "/knowledge?tab=assets"},
            ],
            suggestions=[
                "团队模式下为什么看不到身份证号或不能编辑企业资料？",
                "技术标暗标怎么防泄密？",
                "内部底价表能传知识库吗？",
            ],
            topic="privacy_boundary",
        )

    # ── 22. 需求书填充：保真表格边框/合并单元格与缺失字段防编造 ──────────
    if any(k in text_low for k in ("需求书填充", "模板填充", "合并单元格", "表格边框")) or (
        current_path == "/template-filler"
        and any(k in text_low for k in ("没有数据", "编造", "边框", "重填", "版本"))
    ):
        return _build_rule_response(
            reply=(
                "**需求书填充**采用原位精准写入策略，确保版式不乱、数据不编造：\n"
                "1. **保留原模板格式**：仅在目标单元格/段落内写入内容，**不会破坏原 Word 模板的表格边框、列宽、字体样式与合并单元格结构**。\n"
                "2. **缺省不编造**：企业档案与知识库中查不到的数据会自动标为 `【待补：...】` 等待人工核实，绝不虚构。\n"
                "3. **本地隐私隔离 & 多轮微调**：身份证号、银行账号与股东信息仅在本地回填、永不外发外部模型；填充后支持勾选字段定向重填并回退任意历史版本。"
            ),
            actions=[
                {"label": "前往需求书填充", "route": "/template-filler"},
                {"label": "维护企业基础档案", "route": "/knowledge?tab=profile"},
                {"label": "管理参考文档库", "route": "/knowledge?tab=kb"},
            ],
            suggestions=[
                "企业档案里的身份证号和银行账号会外发给大模型吗？",
                "参考文档库、企业档案、资质证照库有啥区别？",
                "导出的 Word 目录没页码怎么更新？",
            ],
            topic="template_filler_tips",
        )

    return None


# ── 上下文指代与历史延续解析 ──────────────────────────────────────────

_DEICTIC_PHRASES: tuple[str, ...] = (
    "当前页", "这页", "这一页", "这个页面", "本页", "当前模块", "这个模块",
    "这一步", "这步", "下一步", "这里怎么", "这里注意", "怎么用", "怎么操作",
    "操作步骤", "注意事项", "注意什么", "有什么注意", "新手", "教我用", "怎么上手",
)

_FOLLOWUP_SHORT_PHRASES: tuple[str, ...] = (
    "怎么设", "在哪改", "去哪", "具体怎么", "详细说说", "还有吗", "还有什么", "有快捷入口", "怎么解决", "怎么办",
)

_MODULE_NAME_MATCHERS: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("/news", ("标讯中心", "资讯中心", "找标", "招采公告")),
    ("/interpret", ("招标解读", "解读招标", "解析招标")),
    ("/generate", ("投标生成", "写标书", "编写标书", "正文生成")),
    ("/export", ("标书导出", "导出标书", "导出word")),
    ("/check", ("合规审查", "标书检查", "标书审查", "查废标")),
    ("/format", ("word排版", "word 排版", "文档排版", "排版工具")),
    ("/template-filler", ("需求书填充", "模板填充", "需求书模板")),
    ("/knowledge", ("企业知识库", "参考文档库", "参考文档", "文档知识库", "企业档案", "资质证照库", "证照原件库", "证照库", "知识库")),
    ("/admin", ("管理中心", "数据总览", "费用账单", "用量与费用")),
    ("/settings", ("平台设置", "系统设置", "设置页")),
    ("/dashboard", ("工作台", "首页", "全流程")),
)


def _infer_route_from_history(history: list[dict[str, str]]) -> str:
    """从最近 2 轮对话中推断延续讨论的模块路由。"""
    recent_blob = " ".join(item["content"] for item in history[-4:]).lower()
    if not recent_blob:
        return ""
    for path, keywords in _MODULE_NAME_MATCHERS:
        if any(kw in recent_blob for kw in keywords):
            return path
    return ""


def _answer_rule_engine(
    message: str,
    *,
    history: list[dict[str, str]],
    current_path: str,
    current_tab: str,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """离线确定性规则引擎（<5ms）：文件归类 + 9 模块精准 FAQ + 上下文指代解析。"""
    # 1. 文件归类类问题（内部复用 advise_placement_rules，转自然语言且保留红牌安全）
    if _is_file_placement_question(message):
        placement = advise_placement_rules(query=message)
        return _format_placement_reply(placement)

    text_low = message.lower()

    # 2. 高精准 9 模块专题 FAQ
    specific = _match_specific_topic(text_low, current_path, current_tab)
    if specific is not None:
        return specific

    # 3. 明确提到某个模块名称的概览问法
    for mod_path, keywords in _MODULE_NAME_MATCHERS:
        if any(kw in text_low for kw in keywords):
            use_tab = current_tab if mod_path == current_path else ""
            if mod_path == "/knowledge":
                if "企业档案" in text_low or "基础档案" in text_low:
                    use_tab = "profile"
                elif "证照" in text_low:
                    use_tab = "assets"
                elif "参考文档" in text_low or "文档知识库" in text_low:
                    use_tab = "kb"
            return _answer_module_overview(mod_path, use_tab)

    # 4. 指代性/上下文问法（如「当前页怎么用？」「这一步注意什么？」）
    explicit_here = any(k in text_low for k in ("当前页", "这页", "这一页", "这个页面", "本页", "当前模块", "这一步", "这步", "这里"))
    if explicit_here and current_path:
        return _answer_module_overview(current_path, current_tab)

    if any(k in text_low for k in _FOLLOWUP_SHORT_PHRASES) and len(message) <= 30 and history:
        inferred = _infer_route_from_history(history)
        if inferred:
            return _answer_module_overview(inferred, current_tab if inferred == current_path else "")

    if any(k in text_low for k in _DEICTIC_PHRASES):
        target_path = current_path or _infer_route_from_history(history) or "/dashboard"
        return _answer_module_overview(target_path, current_tab if target_path == current_path else "")

    # 5. 通用问候或宽泛咨询兜底（带当前页面快捷入口）
    ctx_path = current_path or "/dashboard"
    ctx_actions = [
        {"label": _default_action_label(ctx_path), "route": ctx_path},
        {"label": "前往知识库", "route": "/knowledge?tab=kb"},
        {"label": "前往标书导出", "route": "/export"},
    ]
    return _build_rule_response(
        reply=(
            "我是 **BidMaster-Pro AI 助手**，可以随时帮你解答全流程操作与招投标资料整理问题：\n"
            "- **资料归类与隐私**：营业执照、身份证扫描件、历史标书、白皮书、底价表分别放哪儿，以及参考文档库 / 企业档案 / 资质证照库的区别。\n"
            "- **写标与占位符**：如何防 AI 编造假资质、`{{company.*}}` / `{{shareholders.table}}` 与 `[[证照:slot_key]]` 贴图语法、补充素材与并发限速调优。\n"
            "- **导出与暗标防废标**：证照动态防盗水印、技术标暗标防泄密、过期证照拦截与 Word 按 `F9` 更新目录。\n"
            "- **解读 / 审查 / 排版 / 标讯 / 设置**：补遗清空重跑、外部双文件对比、Word 深度美化去双重编号、标讯短词直采及模型/权限配置。\n"
            "你可以直接说具体场景，或点击下方推荐问题开始。"
        ),
        actions=ctx_actions,
        suggestions=[
            "营业执照和股东身份证放哪儿？",
            "怎么引用知识库和企业占位符？",
            "技术标暗标怎么防泄密？",
        ],
        topic="welcome_fallback",
    )


# ── 可选脱敏 LLM 增强层 ───────────────────────────────────────────────

_REFUSAL_SAFETY_TOKENS: tuple[str, ...] = (
    "严禁", "禁止", "不要", "不可", "不能", "切勿", "切忌", "请勿", "脱敏", "离线", "机密", "高危", "不建议上传", "不宜上传",
)

_CONCISE_PRODUCT_MANUAL = """你是 BidMaster-Pro（全流程智能招投标平台）内置的「AI 助手」。
请用简洁、自然、准确的简体中文分点解答（仅用纯文本、轻量列表、**加粗**与行内 `代码`，不要返回特殊卡片结构）。

【BidMaster-Pro 9 大模块核心事实】
1. 工作台(/dashboard): 建项→招标解读(解锁投标生成)→至少写完1章(解锁标书导出)；支持项目归档与恢复；线下现成标书可直接去合规审查或Word排版，无需新建项目；切换项目不打断后台任务。团队模式下个人项目隔离（普通成员独立编写与归档自己的项目，不可删除）；管理员默认查看「我的项目」，可一键切换「全部项目」（显示项目归属成员）并查看、修改、转交或删除任意项目。
2. 标讯中心(/news): 源头直采关键词建议2~4字核心短词(填太长易漏标)；AI智能挑标需完善企业主营与不做业务画像；防刷冷却可切稳健节奏或粘贴网页公告导入；一键立项后如正式招标书需CA锁，官网下载再拖入招标解读。团队模式下资讯池与监控任务全员共享且全局去重，普通成员与管理员均可浏览/采集/新建和启停监控任务/一键立项到个人名下，仅管理员可删除标讯或监控任务。
3. 招标解读(/interpret): 支持「上传并一键 AI 解读」串联上传解析与解读；收到补遗/答疑/更正文件重解析后，务必勾选「清空上次解读记录并重新分析」；扫描PDF漏字建议换Word或可复制文字PDF；评分表总分不对可在评分细则表单独点「重新提取评分表」；废标红线核验重点查★/▲实质性条款与隐蔽注脚。
4. 投标生成(/generate): ①编排目录(/generate?tab=outline)按评分项生成，调序/改名/补章不丢已写正文，删章并保存会清正文，改完务必点「保存目录修改」；②写正文防编造选「严格仅用企业知识库」(缺项标【待补】)；重点技术章先填「补充素材」(/generate?tab=generate&drawer=supplement)；占位符支持 `{{company.*}}`、本地敏感 `{{legal_rep.id_no}}`/`{{authorized_rep.id_no}}`/`{{shareholders.table}}` 及证照贴图 `[[证照:slot_key]]`/`[[证照:legal_rep_id_card]]`；批量限速去运行参数调并发为1~2。
5. 标书导出(/export): 封面正/副本(一正多副先后切换导)；导出自动本地填充占位符与贴图，并本地Pillow合成斜向防盗水印(不改原图)；「技术标暗标」自动去封面页眉元数据、替换/剥离企业占位符且0张证照贴图，但仍需Word全文手查自由段落/图片中的公司名与人名；过期证照强制拦截；导出.docx后在Word按Ctrl+A再F9(或右键更新域)更新目录页码；直出PDF失败可先导.docx再另存PDF。
6. 标书合规审查(/check): 站内项目体检(/check?mode=project) vs 外部标书对比(/check?mode=upload，查废标红线与漏分须同时上传招标+投标双文件)；盖章/骑缝章/签字/密封/保证金用「废标自查」线下核销。
7. Word排版(/format): 仅支持未加密标准.docx(老.doc/.wps需先另存.docx)；双重编号勾选「深度美化」；双版本修订对比(/format?tab=revision)固定左旧右新。
8. 知识库（含参考文档、企业档案与资质证照）(/knowledge): 三者分工——参考文档库(/knowledge?tab=kb，RAG检索可提取文字的方案/历史标书/脱敏台账，纯图片扫描PDF无法检索且严禁上传敏感原件)、企业基础档案(/knowledge?tab=profile，结构化字段+本地敏感区section=sensitive永不入向量库/LLM)、资质证照库(/knowledge?tab=assets，高清图片/扫描PDF证照原件本地保存供[[证照:*]]贴图与有效期预警，常规<=20页、审计报告<=80页且支持按页码范围截取，身份证与审计报告默认敏感隔离)。团队模式下均属企业共享知识库，普通成员只读检索与引用（敏感证件受隐私保护显示****，导出标书时服务端自动完成本地贴图），维护更新由管理员负责。
9. 平台设置(/settings): 模型配置(/settings?tab=llm，首次使用只需先填1个对话LLM的API Key即可开写，向量Embedding与AI配图可按需后续补充，换向量模型需新建知识库重传或切回原模型)、样式模板(/settings?tab=templates，内置5套模板，管理员维护，成员可查看选用)、运行参数(/settings?tab=preferences)、成员与权限管理(/settings?tab=rbac与/settings?tab=users，仅内置「管理员+普通成员」双角色极简体系；管理员可在「平台设置 → 权限管理」按需为普通成员调整细分权限；回答业务用户时使用自然清晰的中文表述，避免向普通用户暴露生硬的英文权限码)。
10. 需求书填充(/template-filler): 原位回填指定 Word 模板，保留原表格边框与合并单元格；企业敏感字段本地回填绝不外发 LLM，知识库无数据标【待补】绝不编造，支持勾选字段定向重填与版本历史回退。
11. 管理中心(/admin): 管理员全局统筹入口，含数据总览(/admin?tab=overview，看项目进度与截标提醒)、全部项目(/admin?tab=projects)、用量与费用(/admin?tab=usage，查 Token 消耗并配置模型单价)、成员与日志(/admin?tab=members，在线会话与操作审计日志)。

【隐私与红牌禁传铁律】
- 严禁上传内部报价底价表/成本毛利核算表、透明底电子公章/私章原图、CA私钥/U盾密码、含全员身份证/薪资花名册到任何库；若用户询问此类资料，必须明确拒绝并给脱敏替代建议，且绝不提供上传跳转路由。

【严格输出格式（仅返回 JSON）】
{"reply":"简洁清晰的中文解答","actions":[{"label":"按钮文案","route":"/allowed_path"}],"suggested_questions":["追问1","追问2"]}
- `actions[].route` 仅允许白名单站内路径：/dashboard, /news, /interpret, /generate, /export, /check, /format, /template-filler, /knowledge, /settings, /admin（可带合法 tab/sub/section/slot/suggest_kb/drawer/mode/view 参数），严禁输出外部 URL。"""


def _merge_llm_response(
    llm_raw: Any,
    rule_response: dict[str, Any],
    rule_meta: dict[str, Any],
) -> dict[str, Any] | None:
    """校验 LLM JSON 输出，强制执行路由白名单与 forbidden_or_redact 不可降级保护。"""
    if not isinstance(llm_raw, dict):
        return None
    reply = str(llm_raw.get("reply") or "").strip()
    if len(reply) < 4:
        return None

    has_forbidden = bool(rule_meta.get("has_forbidden"))
    all_forbidden = bool(rule_meta.get("all_forbidden"))
    safe_rule_routes: set[str] = set(rule_meta.get("safe_routes") or set())

    # 安全铁律：规则判定含禁传高敏物料时，LLM 答复必须保留明确拒绝/脱敏提醒，绝不允许降级放行
    if has_forbidden and not any(tok in reply for tok in _REFUSAL_SAFETY_TOKENS):
        logger.warning("[Assistant] LLM 回复未包含禁传安全提醒，自动回退确定性规则答复")
        return None

    if all_forbidden:
        # 全禁传问题：无论 LLM 返回什么 actions，强制清空，绝不给上传入口
        final_actions: list[dict[str, str]] = []
    else:
        allowed_subset = safe_rule_routes if has_forbidden else None
        raw_actions = llm_raw.get("actions")
        sanitized = _sanitize_actions(raw_actions, allowed_routes_subset=allowed_subset)
        if sanitized:
            final_actions = sanitized
        else:
            # LLM 未提供合法路由或全部路由被白名单剔除时，安全回退到规则引擎动作
            final_actions = list(rule_response.get("actions") or [])

    final_suggestions = _sanitize_suggestions(
        llm_raw.get("suggested_questions"),
        rule_response.get("suggested_questions") or [],
    )

    return {
        "success": True,
        "reply": reply,
        "engine_mode": "llm",
        "llm_used": True,
        "actions": final_actions,
        "suggested_questions": final_suggestions,
    }


async def chat_with_assistant(
    *,
    message: str,
    history: list[Any] | None = None,
    current_route: str = "",
    current_tab: str = "",
    use_llm: bool = True,
    llm_timeout: float = DEFAULT_LLM_TIMEOUT,
) -> dict[str, Any]:
    """BidMaster-Pro 通用 AI 助手主入口（规则引擎优先 + 可选脱敏 LLM 增强 + 无缝回退）。"""
    clean_message = (message or "").strip()
    if not clean_message:
        raise ValueError("请输入您想咨询的问题")
    clean_message = clean_message[:MAX_MESSAGE_CHARS]

    clean_history = _normalize_history(history)
    norm_path, norm_tab = _normalize_context(current_route, current_tab)

    rule_response, rule_meta = _answer_rule_engine(
        clean_message,
        history=clean_history,
        current_path=norm_path,
        current_tab=norm_tab,
    )

    if not use_llm:
        return rule_response

    try:
        from services.model_hub import resolve_capability

        llm_cfg = resolve_capability("llm")
        if not getattr(llm_cfg, "configured", False):
            return rule_response
    except Exception:
        return rule_response

    # 外发 LLM 前强制对 message、全部 history 轮次及规则草稿执行 PII 脱敏
    safe_message = redact_pii_for_llm(clean_message)
    safe_history = [
        {"role": h["role"], "content": redact_pii_for_llm(h["content"])}
        for h in clean_history
    ]
    safe_rule_draft = redact_pii_for_llm(rule_response["reply"])

    user_context_payload = {
        "question": safe_message,
        "current_route": norm_path or "/dashboard",
        "current_tab": norm_tab,
        "forbidden_redline_triggered": bool(rule_meta.get("has_forbidden")),
        "rule_draft": safe_rule_draft,
        "rule_actions": rule_response.get("actions") or [],
    }
    safe_user_content = redact_pii_for_llm(json.dumps(user_context_payload, ensure_ascii=False))

    llm_messages: list[dict[str, str]] = [
        {"role": "system", "content": _CONCISE_PRODUCT_MANUAL},
        *safe_history,
        {"role": "user", "content": safe_user_content},
    ]

    try:
        from services.llm_factory import get_llm_gateway

        gateway = get_llm_gateway()
        llm_raw = await asyncio.wait_for(
            gateway.collect_json(
                messages=llm_messages,
                temperature=0.2,
                max_tokens=1000,
            ),
            timeout=llm_timeout,
        )
        merged = _merge_llm_response(llm_raw, rule_response, rule_meta)
        if merged is not None:
            return merged
    except Exception as exc:
        logger.warning("[Assistant] LLM 增强调用失败或超时，自动回退本地规则引擎: %s", exc)

    return rule_response


# ── 跨阶段项目智能小助手（招标解读 / 大纲诊断 / 正文对标 / 合规复核） ──

class ProjectAssistantChatRequest(BaseModel):
    """项目级跨阶段 AI 小助手请求模型（独立于通用 AssistantChatRequest，保障存量接口 100% 兼容）。"""

    message: str
    history: list[AssistantHistoryItem] = Field(default_factory=list)
    current_route: str = ""
    current_tab: str = ""
    active_chapter_id: str = ""
    active_chapter_title: str = ""
    current_outline: Any = None
    current_chapter_content: str = ""
    save_history: bool = True


_PROJECT_STAGE_LABELS: dict[str, str] = {
    "interpret": "招标文件问答",
    "outline": "大纲对标诊断",
    "content": "正文对标诊断",
    "check": "合规与导出问答",
}

_PROJECT_TENDER_REF_PREFIX_RE = re.compile(
    r"(?:招标文件|招标书|采购文件|原文件|评标文件|招标公告|《[^》]{1,120}》)\s*的?\s*"
)
_PROJECT_OUTLINE_STRONG_RE = re.compile(
    r"(?:当前|这套|目前|现有|生成的|投标|标书|整体|全书)?\s*(?:大纲|目录结构|目录树|投标目录|章节目录|编排目录)"
    r"|(?:漏章|缺漏章节|目录漏项|大纲漏项|目录是否满足|大纲是否满足|大纲有没有漏|目录有没有漏)"
)
_PROJECT_TENDER_TOC_RE = re.compile(
    r"(?:招标文件|招标书|采购文件|原文件|《[^》]{1,120}》)\s*的?\s*(?:目录|大纲)"
)
_PROJECT_CONTENT_STRONG_RE = re.compile(
    r"(?:当前章节|这一?章(?:正文|内容)?|本章(?:正文|内容)?|该章(?:正文|内容)?|本小节|这一?小节|这节|章节正文|正文内容|正文是否|写得怎么样|写得满足|写得符不符合|写得全不全|还差什么|改写建议)"
)
_PROJECT_CHAPTER_ORD_DIAG_RE = re.compile(
    r"(?:第\s*[一二三四五六七八九十百零\d]+\s*章|(?<![\d.])\d+(?:\.\d+){1,3}\s*小?节)"
    r".{0,24}(?:正文|内容|写得|满足|符合|评分|得分|还差|漏|缺|偏离|修改|完善|补充|怎么改|质量|如何|怎么样|达标|覆盖)"
)
_PROJECT_CHECK_INTENT_RE = re.compile(
    r"(?:合规检查|合规审查|审查报告|检查报告|体检报告|高风险|中风险|偏离整改|整改建议|废标风险|导前检|导出检查)"
)
_PROJECT_TENDER_CONTENT_RE = re.compile(
    r"(?:本项目|这个项目|该招标|招标文件里|招标文件中|招标书里|招标书中|标书里|标书中|标书要求|标书规定|标书对|"
    r"采购需求|评标办法|评分标准|评分细则是什么|评分细则有哪些|第\s*\d+\s*页|第\s*[一二三四五六七八九十百零\d]+\s*[章节条]|"
    r"《[^》]{1,120}》|保证金|最高限价|控制价|拦标价|预算金额|交货期|质保期|保修期|服务期|工期|"
    r"付款方式|付款比例|联合体|分包|开标时间|截止时间|资格要求|资质要求|业绩加分|业绩要求|验收标准|违约金|"
    r"当前大纲|这套大纲|当前章节|这一?章|本章|正文|小节|还差什么|是否满足|有没有漏项|漏项|偏离整改|检查报告里|★条款有哪些|废标条款有哪些)"
)
_PLATFORM_HOWTO_RE = re.compile(
    r"(?:怎么用|怎么操作|如何使用|怎么设置|在哪设置|在哪改|在哪里配置|怎么加水印|投标水印|"
    r"暗标怎么|盲评怎么|目录没页码|更新目录|\bf9\b|占位符|\[\[证照|\{\{|向量模型|embedding|"
    r"权限管理|普通成员|管理员怎么|小锁|点不开|解锁|源头直采|标讯中心|资讯中心|智能挑标|一键立项|"
    r"深度美化|双重编号|双版本修订|需求书填充|模板填充|管理中心|模型单价|配置模型|api\s*key|"
    r"并发|限速|重新提取评分表|清空上次解读|怎么重跑|如何重跑|参考文档库|企业基础档案|资质证照库|三库|"
    r"当前页怎么|这一步注意|怎么防止|编造假数据|怎么贴图|怎么导出|导出失败|外部标书对比|废标自查)",
    re.IGNORECASE,
)

_CN_DIGIT_MAP: dict[str, int] = {
    "零": 0, "〇": 0, "一": 1, "二": 2, "两": 2, "三": 3, "四": 4,
    "五": 5, "六": 6, "七": 7, "八": 8, "九": 9,
}
_CHAPTER_MENTION_ORD_RE = re.compile(r"第\s*([一二三四五六七八九十百零\d]+)\s*章")
_CHAPTER_TITLE_PREFIX_RE = re.compile(
    r"^\s*(?:#{1,6}\s*)?(?:第\s*[一二三四五六七八九十百零\d]+\s*[章篇部分节]\s*|[一二三四五六七八九十百零]+[、.．]\s*|\d+(?:\.\d+)*[、.．\s]+)"
)
_DOTTED_SUB_NUM_RE = re.compile(r"(?<![\d.])(\d+(?:\.\d+){1,3})(?![\d.])")
_DOTTED_NUM_PREV_EXCLUDE_RE = re.compile(
    r"(?:<=|>=|≤|≥|<|>|=|≈|±|(?:GB/T|GB|ISO|IEC|IEEE|HTTP/|TLS|SSL|version|ver|v)\s*|(?:第|页|版|版本|条款|￥|¥|\$|预算|限价|金额)\s*)$",
    re.IGNORECASE,
)
_DOTTED_NUM_NEXT_EXCLUDE_RE = re.compile(
    r"^\s*(?:%|％|‰|万元|亿元|万|亿|元|页|日历天|工作日|天|日|小时|分钟|毫秒|秒|个月|年|月|周|倍|版|版本|章|条|款|℃|㎡|m2|ms|gb|mb|kb|tb|gbps|mbps|tps|qps)",
    re.IGNORECASE,
)
_MD_HEADING_LINE_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*#*$")
_NUM_HEADING_LINE_RE = re.compile(r"^\s*(\d+(?:\.\d+){1,3})(?:[\s、.．]+(.+))?$")


def _parse_cn_or_arabic_int(token: str) -> int | None:
    s = (token or "").strip()
    if not s:
        return None
    if s.isdigit():
        val = int(s)
        return val if val > 0 else None
    total = 0
    current = 0
    for ch in s:
        if ch in _CN_DIGIT_MAP:
            current = _CN_DIGIT_MAP[ch]
        elif ch == "十":
            total += (current if current > 0 else 1) * 10
            current = 0
        elif ch == "百":
            total += (current if current > 0 else 1) * 100
            current = 0
        else:
            return None
    total += current
    return total if total > 0 else None


def _strip_chapter_ordinal_prefix(title: str) -> str:
    cleaned = _CHAPTER_TITLE_PREFIX_RE.sub("", (title or "").strip()).strip()
    return cleaned or (title or "").strip()


def _has_outline_question_intent(message: str) -> bool:
    text = (message or "").strip()
    if not text:
        return False
    masked = _PROJECT_TENDER_TOC_RE.sub(" ", text)
    if _PROJECT_OUTLINE_STRONG_RE.search(masked):
        return True
    if "目录" in masked and any(
        kw in masked for kw in ("是否满足", "漏项", "漏掉", "覆盖", "完整", "合理", "调整", "补齐", "增补", "标书要求", "评分项")
    ):
        return True
    return False


def _has_content_question_intent(message: str) -> bool:
    text = (message or "").strip()
    if not text:
        return False
    if _PROJECT_CONTENT_STRONG_RE.search(text):
        return True
    masked = _PROJECT_TENDER_REF_PREFIX_RE.sub(" ", text)
    if _PROJECT_CHAPTER_ORD_DIAG_RE.search(masked):
        return True
    return False


def _has_check_question_intent(message: str) -> bool:
    return bool(_PROJECT_CHECK_INTENT_RE.search(message or ""))


def _resolve_project_stage(
    norm_path: str,
    norm_tab: str,
    message: str,
    *,
    active_chapter_id: str = "",
    active_chapter_title: str = "",
    current_outline: Any = None,
    current_chapter_content: str = "",
) -> tuple[str, str]:
    """根据当前页面路由、页签与提问语义自动识别所处业务阶段。"""
    asks_outline = _has_outline_question_intent(message)
    asks_content = _has_content_question_intent(message)
    asks_check = _has_check_question_intent(message)

    if norm_path == "/interpret":
        stage = "interpret"
    elif norm_path in ("/check", "/export", "/format"):
        stage = "check"
    elif norm_path == "/generate":
        if asks_outline and not asks_content:
            stage = "outline"
        elif asks_content and not asks_outline:
            stage = "content"
        elif norm_tab == "outline":
            stage = "outline"
        elif (
            norm_tab in ("generate", "content")
            or bool(active_chapter_id.strip())
            or bool(active_chapter_title.strip())
            or bool(current_chapter_content.strip())
        ):
            stage = "content"
        elif current_outline:
            stage = "outline"
        else:
            stage = "content"
    else:
        if asks_outline and not asks_content:
            stage = "outline"
        elif (
            asks_content
            or bool(active_chapter_id.strip())
            or bool(current_chapter_content.strip())
        ):
            stage = "content"
        elif asks_check:
            stage = "check"
        else:
            stage = "interpret"

    return stage, _PROJECT_STAGE_LABELS[stage]


def _is_pure_software_operation_question(
    message: str,
    *,
    current_path: str,
    current_tab: str,
) -> bool:
    """判断提问是否属于纯平台操作/文件归类红线问题（而非当前项目标书内容或大纲/正文诊断）。"""
    text = (message or "").strip()
    if not text:
        return False
    low = text.lower()

    # 1. 红牌禁传物料（底价表/透明公章/CA私钥/全员花名册）始终走平台安全红线拦截
    if any(kw in low for kw in _FORBIDDEN_STRICT_KEYWORDS):
        if not any(k in low for k in ("骑缝章", "漏盖", "废标自查")):
            return True

    if _is_file_placement_question(text):
        if not re.search(r"招标文件|招标书|标书(?:里|中|要求|规定)|本项目", text):
            return True

    # 2. 若明确涉及本项目标书条款、页码、大纲或章节正文，绝不误判为通用软件教程
    if _PROJECT_TENDER_CONTENT_RE.search(text):
        return False

    # 3. 明确命中平台操作/排障关键词且离线规则库有非兜底专题命中
    if _PLATFORM_HOWTO_RE.search(text):
        _, meta = _answer_rule_engine(
            text,
            history=[],
            current_path=current_path,
            current_tab=current_tab,
        )
        if meta.get("topic") != "welcome_fallback":
            return True

    return False


def _infer_doc_page_count_for_assistant(
    parsed_content: str | None,
    doc_metadata: dict[str, Any] | None,
) -> int | None:
    if isinstance(doc_metadata, dict):
        for key in ("page_count", "pages"):
            raw_val = doc_metadata.get(key)
            try:
                num = int(raw_val)
                if num > 0:
                    return num
            except (TypeError, ValueError):
                continue
    if parsed_content:
        from core.doc_engine.parsers.pdf_parser import PAGE_ANCHOR_RE

        max_page = 0
        for line in parsed_content.splitlines():
            m = PAGE_ANCHOR_RE.match(line.strip())
            if m:
                pno = int(m.group(1))
                if pno > max_page:
                    max_page = pno
        if max_page > 0:
            return max_page
    return None


async def _load_project_assistant_docs(
    db: Any,
    project: Any,
) -> tuple[list[Any], list[Any], list[Any], list[Any], str]:
    """查询项目全部非 bid 文档，返回 (all_non_bid, tender_docs, version_docs, parsed_docs, tender_version)。"""
    from sqlalchemy import select
    from services.interpret.persistence import resolve_current_tender_version
    from services.models import Document, DocumentType

    stmt = (
        select(Document)
        .where(
            Document.project_id == project.id,
            Document.type != DocumentType.BID.value,
        )
        .order_by(Document.created_at.asc())
        .execution_options(populate_existing=True)
    )
    all_non_bid = list((await db.execute(stmt)).scalars().all())
    tender_docs = [
        d for d in all_non_bid
        if str(d.type or "").strip().lower() == DocumentType.TENDER.value
    ]
    version_docs = tender_docs if tender_docs else all_non_bid
    parsed_docs = [d for d in all_non_bid if (d.parsed_content or "").strip()]
    current_version = resolve_current_tender_version(project, version_docs)
    return all_non_bid, tender_docs, version_docs, parsed_docs, current_version


def _build_assistant_doc_payloads(parsed_docs: list[Any]) -> list[dict[str, Any]]:
    payloads: list[dict[str, Any]] = []
    for d in parsed_docs:
        content = str(d.parsed_content or "")
        if not content.strip():
            continue
        meta = d.doc_metadata if isinstance(d.doc_metadata, dict) else {}
        name = str(d.original_name or d.id)
        payloads.append({
            "doc_id": str(d.id),
            "doc_name": name,
            "file_name": name,
            "content": content,
            "page_count": _infer_doc_page_count_for_assistant(content, meta),
        })
    return payloads


def _default_project_suggestions(stage: str, *, active_chapter_title: str = "") -> list[str]:
    if stage == "outline":
        return [
            "当前大纲有没有遗漏评分项或 ★ 条款？",
            "标书格式组成要求是否都体现到目录了？",
            "哪些高分章节建议进一步细化子节？",
        ]
    if stage == "content":
        short_ch = _strip_chapter_ordinal_prefix(active_chapter_title)[:14] if active_chapter_title else "本章"
        return [
            f"「{short_ch}」还缺少哪些量化指标或佐证材料？",
            "当前正文是否存在与 ★ 条款偏离的风险？",
            "怎么修改才能拿满对应评分细则？",
        ]
    if stage == "check":
        return [
            "高风险偏离项应该优先怎么整改？",
            "招标文件里有哪些最容易触发废标的红线？",
            "导出标书前还要核对哪些格式与密封要求？",
        ]
    return [
        "本项目的评分标准和权重分布是什么？",
        "有哪些 ★ 实质性要求和废标红线？",
        "投标保证金、工期和质保期怎么要求？",
    ]


def _format_analysis_summary_for_assistant(
    analysis: Any,
    *,
    stage: str,
    max_chars: int = 8500,
) -> str:
    """从 Analysis 提取结构化招标解读摘要（概况、评分细则、★/▲条款、废标红线、格式与文档结构）。"""
    if analysis is None:
        return ""

    raw_dims = analysis.dimensions if isinstance(analysis.dimensions, dict) else {}
    key_points = raw_dims.get("_key_points") if isinstance(raw_dims.get("_key_points"), dict) else {}
    format_spec = raw_dims.get("_format_spec") if isinstance(raw_dims.get("_format_spec"), dict) else {}
    doc_struct = raw_dims.get("_document_structure") if isinstance(raw_dims.get("_document_structure"), dict) else {}
    scoring_matrix = analysis.scoring_matrix if isinstance(analysis.scoring_matrix, dict) else {}
    risk_flags = analysis.risk_flags if isinstance(analysis.risk_flags, dict) else {}

    blocks: list[str] = []

    # 1. 项目基础概况与商务关键字段
    overview_lines: list[str] = []
    for dim_key, dim_label in (
        ("project_info", "项目概况"),
        ("deposit", "保证金"),
        ("qualification", "资格条件"),
        ("contract", "合同与质保"),
        ("commercial", "商务要点"),
        ("submission", "递交与封装"),
    ):
        val = raw_dims.get(dim_key)
        if not isinstance(val, dict) or "error" in val:
            continue
        kv_parts: list[str] = []
        for fk, fv in val.items():
            if str(fk).startswith("_") or fv in (None, "", [], {}):
                continue
            if isinstance(fv, (dict, list)):
                s = json.dumps(fv, ensure_ascii=False)[:180]
            else:
                s = str(fv).strip()[:180]
            if s:
                kv_parts.append(f"{fk}={s}")
            if len(kv_parts) >= 8:
                break
        if kv_parts:
            overview_lines.append(f"- {dim_label}：{'；'.join(kv_parts)}")
    if overview_lines:
        blocks.append("### 项目概况与核心商务条款\n" + "\n".join(overview_lines))

    # 2. 评分细则（合并 scoring_matrix.rows 与 _key_points.scoring_points）
    scoring_lines: list[str] = []
    seen_scoring: set[str] = set()
    rows = scoring_matrix.get("rows") if isinstance(scoring_matrix.get("rows"), list) else []
    for r in rows[:40]:
        if not isinstance(r, dict):
            continue
        item_name = str(r.get("item") or "").strip()
        if not item_name:
            continue
        clause = str(r.get("clause_no") or "").strip()
        dedupe_k = f"{clause}|{item_name}"
        if dedupe_k in seen_scoring:
            continue
        seen_scoring.add(dedupe_k)
        cat = str(r.get("category") or "").strip()
        score = r.get("score") if r.get("score") is not None else r.get("max_score")
        criteria = str(r.get("criteria") or r.get("full_score_criteria") or "").strip()[:200]
        sec = str(r.get("response_section") or r.get("suggested_section") or "").strip()
        ev = str(r.get("evidence_or_focus") or "").strip()[:120]
        head = f"{f'[{cat}]' if cat else ''}{f'{clause} ' if clause else ''}{item_name}".strip()
        if score is not None and str(score) != "":
            head += f"（{score}分）"
        detail_bits = [b for b in (f"标准:{criteria}" if criteria else "", f"建议章节:{sec}" if sec else "", f"佐证:{ev}" if ev else "") if b]
        scoring_lines.append(f"- {head}" + (f" | {'；'.join(detail_bits)}" if detail_bits else ""))

    kp_scores = key_points.get("scoring_points") if isinstance(key_points.get("scoring_points"), list) else []
    for sp in kp_scores[:40]:
        if not isinstance(sp, dict):
            continue
        item_name = str(sp.get("item") or "").strip()
        if not item_name:
            continue
        clause = str(sp.get("clause_no") or "").strip()
        dedupe_k = f"{clause}|{item_name}"
        if dedupe_k in seen_scoring:
            continue
        seen_scoring.add(dedupe_k)
        cat = str(sp.get("category") or "").strip()
        score = sp.get("score")
        criteria = str(sp.get("full_score_criteria") or sp.get("criteria") or "").strip()[:200]
        sec = str(sp.get("suggested_section") or "").strip()
        ev = str(sp.get("evidence_or_focus") or "").strip()[:120]
        head = f"{f'[{cat}]' if cat else ''}{f'{clause} ' if clause else ''}{item_name}".strip()
        if score is not None and str(score) != "":
            head += f"（{score}分）"
        detail_bits = [b for b in (f"满分标准:{criteria}" if criteria else "", f"建议章节:{sec}" if sec else "", f"佐证:{ev}" if ev else "") if b]
        scoring_lines.append(f"- {head}" + (f" | {'；'.join(detail_bits)}" if detail_bits else ""))

    if scoring_lines:
        total_score = scoring_matrix.get("total_score")
        header = f"### 评分细则（总分：{total_score}）" if total_score else "### 评分细则"
        blocks.append(header + "\n" + "\n".join(scoring_lines))

    # 3. ★ / ▲ 实质性技术要求
    mand_items = key_points.get("mandatory_technical") if isinstance(key_points.get("mandatory_technical"), list) else []
    if mand_items:
        mand_lines: list[str] = []
        for item in mand_items[:35]:
            if not isinstance(item, dict):
                continue
            marker = str(item.get("marker") or ("★" if item.get("level") == "star" else "▲")).strip()
            clause = str(item.get("clause_no") or "").strip()
            module = str(item.get("module") or "").strip()
            req = str(item.get("requirement") or "").strip()[:220]
            ev = str(item.get("evidence_required") or "").strip()[:100]
            if not req:
                continue
            prefix = f"{marker}{clause}" if clause else marker
            mod_tag = f"[{module}] " if module else ""
            ev_tag = f"（需佐证：{ev}）" if ev else ""
            mand_lines.append(f"- {prefix} {mod_tag}{req}{ev_tag}")
        if mand_lines:
            blocks.append("### ★/▲ 实质性技术要求\n" + "\n".join(mand_lines))

    # 4. 资格审查与废标红线
    qual_lines: list[str] = []
    qual_items = key_points.get("qualification_redlines") if isinstance(key_points.get("qualification_redlines"), list) else []
    for item in qual_items[:25]:
        if not isinstance(item, dict):
            continue
        req = str(item.get("requirement") or "").strip()[:200]
        if not req:
            continue
        clause = str(item.get("clause_no") or "").strip()
        cat = str(item.get("category") or "").strip()
        disq = "【废标项】" if item.get("is_disqualification") else ""
        ev = str(item.get("evidence_required") or "").strip()[:80]
        qual_lines.append(
            f"- {disq}{f'{clause} ' if clause else ''}{f'[{cat}] ' if cat else ''}{req}{f'（材料：{ev}）' if ev else ''}"
        )
    risks = risk_flags.get("risks") if isinstance(risk_flags.get("risks"), list) else []
    for r in risks[:15]:
        if not isinstance(r, dict):
            continue
        desc = str(r.get("description") or r.get("clause_content") or r.get("title") or "").strip()[:180]
        if desc:
            sev = str(r.get("severity") or r.get("level") or "").strip()
            qual_lines.append(f"- [风险/{sev or '关注'}] {desc}")
    if qual_lines:
        blocks.append("### 资格条件与废标红线\n" + "\n".join(qual_lines))

    # 5. 投标文件格式与组成要求 + 文档目录结构
    fmt_lines: list[str] = []
    if format_spec:
        for fk, fv in format_spec.items():
            if str(fk).startswith("_") or fv in (None, "", [], {}):
                continue
            s = json.dumps(fv, ensure_ascii=False)[:260] if isinstance(fv, (dict, list)) else str(fv).strip()[:260]
            if s:
                fmt_lines.append(f"- {fk}：{s}")
    sub_fmt = key_points.get("submission_format") if isinstance(key_points.get("submission_format"), list) else []
    for item in sub_fmt[:15]:
        if isinstance(item, dict):
            req = str(item.get("requirement") or item.get("detail") or item.get("content") or "").strip()[:200]
            if req:
                fmt_lines.append(f"- {req}")
        elif isinstance(item, str) and item.strip():
            fmt_lines.append(f"- {item.strip()[:200]}")
    struct_files = doc_struct.get("files") if isinstance(doc_struct.get("files"), list) else []
    if struct_files:
        for fobj in struct_files[:10]:
            if not isinstance(fobj, dict):
                continue
            fname = str(fobj.get("file_name") or "").strip()
            pcount = fobj.get("page_count")
            secs = fobj.get("sections") if isinstance(fobj.get("sections"), list) else []
            sec_titles = [
                str(s.get("title") or "").strip()
                for s in secs[:10]
                if isinstance(s, dict) and str(s.get("title") or "").strip()
            ]
            if fname:
                page_note = f"（约{pcount}页）" if pcount else ""
                sec_note = f"：{' / '.join(sec_titles)}" if sec_titles else ""
                fmt_lines.append(f"- 招标附件《{fname}》{page_note}{sec_note}")
    if fmt_lines:
        blocks.append("### 投标文件格式组成与招标附件结构\n" + "\n".join(fmt_lines))

    # 6. 商务与合同补充要点（非 outline 阶段若还有空间）
    comm_items = key_points.get("commercial_contract") if isinstance(key_points.get("commercial_contract"), list) else []
    if comm_items and stage != "outline":
        comm_lines = []
        for item in comm_items[:12]:
            if isinstance(item, dict):
                txt = str(item.get("requirement") or item.get("detail") or item.get("clause_content") or "").strip()[:180]
                if txt:
                    comm_lines.append(f"- {txt}")
        if comm_lines:
            blocks.append("### 商务与合同要点\n" + "\n".join(comm_lines))

    combined = "\n\n".join(blocks).strip()
    if len(combined) > max_chars:
        combined = combined[:max_chars] + "\n...（结构化摘要已按长度上限截断）"
    return combined


def _extract_outline_root_nodes(raw_outline: Any) -> list[dict[str, Any]]:
    if isinstance(raw_outline, dict):
        chapters = raw_outline.get("chapters")
        if isinstance(chapters, list):
            return [c for c in chapters if isinstance(c, dict)]
    elif isinstance(raw_outline, list):
        return [c for c in raw_outline if isinstance(c, dict)]
    return []


def _format_outline_tree_for_assistant(
    raw_outline: Any,
    db_chapters: list[Any] | None = None,
    *,
    max_chars: int = 6500,
) -> str:
    """将 1~4 级投标大纲目录树格式化为清晰带缩进的层级视图。"""
    root_nodes = _extract_outline_root_nodes(raw_outline)
    if not root_nodes and db_chapters:
        root_nodes = [
            {"id": str(ch.id), "title": str(ch.title or ""), "level": 1, "children": []}
            for ch in db_chapters
            if str(ch.title or "").strip()
        ]
    if not root_nodes:
        return ""

    lines: list[str] = []

    def _walk(nodes: list[Any], level: int) -> None:
        if level > 4:
            return
        indent = "  " * (level - 1)
        for idx, node in enumerate(nodes, 1):
            if not isinstance(node, dict):
                continue
            title = str(node.get("title") or f"未命名章节{idx}").strip()
            tags: list[str] = []
            if node.get("chapter_type"):
                tags.append(str(node["chapter_type"]))
            if node.get("target_words"):
                tags.append(f"目标约{node['target_words']}字")
            if node.get("format_locked"):
                tags.append("格式锁定")
            smap = node.get("score_mapping")
            if isinstance(smap, list) and smap:
                tags.append("对应评分:" + "、".join(str(x) for x in smap[:4]))
            elif isinstance(smap, str) and smap.strip():
                tags.append(f"对应评分:{smap.strip()}")
            rmap = node.get("req_mapping")
            if isinstance(rmap, list) and rmap:
                tags.append("对应条款:" + "、".join(str(x) for x in rmap[:4]))
            elif isinstance(rmap, str) and rmap.strip():
                tags.append(f"对应条款:{rmap.strip()}")
            suffix = f"（{'；'.join(tags)}）" if tags else ""
            lines.append(f"{indent}- [{level}级] {title}{suffix}")
            children = node.get("children")
            if isinstance(children, list) and children:
                _walk(children, level + 1)

    _walk(root_nodes, 1)

    if db_chapters:
        total_ch = len(db_chapters)
        written_ch = sum(1 for ch in db_chapters if str(ch.content or "").strip())
        lines.append(f"\n（章节撰写进度：共 {total_ch} 章，已有正文 {written_ch} 章，待撰写 {max(0, total_ch - written_ch)} 章）")

    text = "\n".join(lines).strip()
    if len(text) > max_chars:
        text = text[:max_chars] + "\n...（大纲目录树已截断）"
    return text


def _find_outline_node_for_chapter(
    root_nodes: list[dict[str, Any]],
    *,
    chapter_id: str = "",
    chapter_title: str = "",
    score_mapping: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    if not root_nodes:
        return None
    target_node_id = ""
    if chapter_id and isinstance(score_mapping, dict):
        ch_map = score_mapping.get("chapters")
        if isinstance(ch_map, dict):
            meta = ch_map.get(str(chapter_id))
            if isinstance(meta, dict):
                target_node_id = str(meta.get("node_id") or "").strip()

    if target_node_id:
        for node in root_nodes:
            if str(node.get("id") or "").strip() == target_node_id:
                return node
    if chapter_id:
        for node in root_nodes:
            if str(node.get("id") or "").strip() == str(chapter_id).strip():
                return node

    norm_target = _strip_chapter_ordinal_prefix(chapter_title).lower()
    if chapter_title:
        for node in root_nodes:
            nt = str(node.get("title") or "").strip()
            if nt == chapter_title.strip() or (
                norm_target and _strip_chapter_ordinal_prefix(nt).lower() == norm_target
            ):
                return node
    return None


def _extract_focused_subsection(
    chapter_content: str,
    message: str,
    outline_node: dict[str, Any] | None = None,
) -> tuple[str, str]:
    """当用户提问点名某小节（如 `3.2.1` 或小节标题）时，从章节正文中精准提取该小节及子内容。"""
    text = str(chapter_content or "")
    query = str(message or "").strip()
    if not text.strip() or not query:
        return "", ""

    masked_q = re.sub(r"《[^》]{1,120}》", " ", query)
    masked_q = re.sub(r"[A-Za-z0-9_\-\u4e00-\u9fff.]+\.(?:pdf|docx?|xlsx?|txt)", " ", masked_q, flags=re.IGNORECASE)

    dotted_nums: list[str] = []
    for m in _DOTTED_SUB_NUM_RE.finditer(masked_q):
        num_str = m.group(1)
        if len(num_str.split(".", 1)[0]) >= 4:
            continue
        if _DOTTED_NUM_PREV_EXCLUDE_RE.search(masked_q[: m.start()]):
            continue
        if _DOTTED_NUM_NEXT_EXCLUDE_RE.search(masked_q[m.end() :]):
            continue
        if num_str not in dotted_nums:
            dotted_nums.append(num_str)

    # 扫描正文全部 Markdown 标题与多级编号标题，定位目标小节边界
    lines = text.splitlines()
    headings: list[tuple[int, int, str, str]] = []  # (line_idx, level, raw_heading, dotted_num)
    in_fence = False
    for idx, raw_ln in enumerate(lines):
        stripped = raw_ln.strip()
        if stripped.startswith(("```", "~~~")):
            in_fence = not in_fence
            continue
        if in_fence or not stripped:
            continue
        m_md = _MD_HEADING_LINE_RE.match(stripped)
        if m_md:
            lvl = len(m_md.group(1))
            htext = m_md.group(2).strip()
            m_num = re.match(r"^(\d+(?:\.\d+){1,3})(?=[\s、.．]|$)", htext)
            headings.append((idx, lvl, htext, m_num.group(1) if m_num else ""))
            continue
        m_nh = _NUM_HEADING_LINE_RE.match(stripped)
        if m_nh and len(stripped) <= 90 and not stripped.endswith(("。", "；", ";")):
            num_tok = m_nh.group(1)
            lvl = min(6, num_tok.count(".") + 1)
            headings.append((idx, lvl, stripped, num_tok))

    matched_pos: int | None = None
    if dotted_nums:
        for h_pos, (_li, _lvl, htext, hnum) in enumerate(headings):
            if hnum and hnum in dotted_nums:
                matched_pos = h_pos
                break
            if any(re.search(rf"(?<![\d.]){re.escape(dn)}(?![\d.])", htext) for dn in dotted_nums):
                matched_pos = h_pos
                break

    if matched_pos is None:
        masked_low = masked_q.lower()
        best_len = 0
        for h_pos, (_li, _lvl, htext, _hnum) in enumerate(headings):
            core = _strip_chapter_ordinal_prefix(htext).lower()
            if len(core) >= 3 and core in masked_low and len(core) > best_len:
                best_len = len(core)
                matched_pos = h_pos

    if matched_pos is not None:
        start_li, target_lvl, heading_text, _ = headings[matched_pos]
        end_li = len(lines)
        for nxt_li, nxt_lvl, _, _ in headings[matched_pos + 1 :]:
            if nxt_lvl <= target_lvl:
                end_li = nxt_li
                break
        excerpt = "\n".join(lines[start_li:end_li]).strip()
        if excerpt:
            return heading_text, excerpt

    # 兜底：若提供了 outline_node，尝试复用 subsection_ops 的小节解析器
    if outline_node is not None:
        try:
            from services.generate.subsection_ops import (
                parse_chapter_subsections,
                resolve_target_subsection_units,
            )

            resolved = resolve_target_subsection_units(outline_node, revision_instruction=query)
            if resolved.get("is_targeted"):
                target_ids = set(resolved.get("target_sub_node_ids") or [])
                parsed = parse_chapter_subsections(text, outline_node)
                parts: list[str] = []
                titles: list[str] = []
                for sub in parsed.get("subsections") or []:
                    if str(sub.get("sub_node_id") or "") in target_ids and sub.get("has_content"):
                        h_line = str(sub.get("heading_line") or sub.get("title") or "").strip()
                        body = str(sub.get("content") or "").strip()
                        titles.append(str(sub.get("title") or h_line))
                        parts.append(f"{h_line}\n{body}" if h_line else body)
                if parts:
                    return " / ".join(titles), "\n\n".join(parts)
        except Exception:
            pass

    return "", ""


def _resolve_chapter_context_for_assistant(
    *,
    message: str,
    db_chapters: list[Any],
    outline_root_nodes: list[dict[str, Any]],
    outline_score_mapping: dict[str, Any] | None,
    active_chapter_id: str = "",
    active_chapter_title: str = "",
    current_chapter_content: str = "",
) -> dict[str, Any]:
    """智能解析当前要诊断的目标章节正文与聚焦小节（前端实时快照优先，问题点名他章时查 DB 补齐）。"""
    active_id = (active_chapter_id or "").strip()
    active_title = (active_chapter_title or "").strip()
    live_body = str(current_chapter_content or "")

    # 1. 查找当前活跃章节对应的 DB Chapter
    active_db_ch: Any = None
    if active_id:
        for ch in db_chapters:
            if str(ch.id) == active_id:
                active_db_ch = ch
                break
        if active_db_ch is None and isinstance(outline_score_mapping, dict):
            ch_map = outline_score_mapping.get("chapters")
            if isinstance(ch_map, dict):
                for cid, meta in ch_map.items():
                    if isinstance(meta, dict) and str(meta.get("node_id") or "").strip() == active_id:
                        active_db_ch = next((c for c in db_chapters if str(c.id) == str(cid)), None)
                        break
    if active_db_ch is None and active_title:
        norm_act = _strip_chapter_ordinal_prefix(active_title).lower()
        for ch in db_chapters:
            ct = str(ch.title or "").strip()
            if ct == active_title or (norm_act and _strip_chapter_ordinal_prefix(ct).lower() == norm_act):
                active_db_ch = ch
                break

    # 2. 检查提问中是否显式点名某个投标章节（先剔除“招标文件第X章”避免误匹配）
    masked_for_bid_ch = _PROJECT_TENDER_REF_PREFIX_RE.sub(" ", message or "")
    mentioned_ch: Any = None

    # 2a. 按核心章节标题精确命中（最长匹配优先）
    msg_low = masked_for_bid_ch.lower()
    best_title_len = 0
    for ch in db_chapters:
        core = _strip_chapter_ordinal_prefix(str(ch.title or "")).lower()
        if len(core) >= 3 and core in msg_low and len(core) > best_title_len:
            best_title_len = len(core)
            mentioned_ch = ch

    # 2b. 按“第X章”序号匹配
    if mentioned_ch is None and db_chapters:
        m_ord = _CHAPTER_MENTION_ORD_RE.search(masked_for_bid_ch)
        if m_ord:
            ord_num = _parse_cn_or_arabic_int(m_ord.group(1))
            if ord_num is not None:
                for ch in db_chapters:
                    ch_m = _CHAPTER_MENTION_ORD_RE.match(str(ch.title or "").strip())
                    if ch_m and _parse_cn_or_arabic_int(ch_m.group(1)) == ord_num:
                        mentioned_ch = ch
                        break
                    num_m = re.match(r"^\s*(\d+)(?:[、.．\s]|$)", str(ch.title or ""))
                    if num_m and int(num_m.group(1)) == ord_num:
                        mentioned_ch = ch
                        break
                if mentioned_ch is None and 1 <= ord_num <= len(db_chapters):
                    mentioned_ch = db_chapters[ord_num - 1]

    # 3. 确定最终生效的目标章节与正文（前端 live 快照在同章时优先）
    target_id = active_id
    target_title = active_title
    target_content = ""

    if mentioned_ch is not None:
        same_as_active = (
            (active_db_ch is not None and str(active_db_ch.id) == str(mentioned_ch.id))
            or (
                bool(active_title)
                and _strip_chapter_ordinal_prefix(active_title).lower()
                == _strip_chapter_ordinal_prefix(str(mentioned_ch.title or "")).lower()
            )
        )
        target_id = str(mentioned_ch.id)
        target_title = (
            active_title if (same_as_active and active_title) else str(mentioned_ch.title or "")
        )
        target_content = (
            live_body
            if (same_as_active and live_body.strip())
            else str(mentioned_ch.content or "")
        )
    elif live_body.strip():
        target_id = str(active_db_ch.id) if active_db_ch is not None else active_id
        target_title = active_title or (str(active_db_ch.title or "") if active_db_ch is not None else "")
        target_content = live_body
    elif active_db_ch is not None:
        target_id = str(active_db_ch.id)
        target_title = active_title or str(active_db_ch.title or "")
        target_content = str(active_db_ch.content or "")

    outline_node = _find_outline_node_for_chapter(
        outline_root_nodes,
        chapter_id=target_id,
        chapter_title=target_title,
        score_mapping=outline_score_mapping,
    )
    focused_heading, focused_excerpt = _extract_focused_subsection(
        target_content,
        message,
        outline_node=outline_node,
    )

    # 组装适合送入 LLM 的章节正文视图
    formatted_block = ""
    if target_title or target_content.strip():
        parts: list[str] = []
        if target_title:
            parts.append(f"目标章节：《{target_title}》（共约 {len(target_content.strip())} 字）")
        if outline_node:
            sub_tree = _format_outline_tree_for_assistant([outline_node], max_chars=1500)
            if sub_tree:
                parts.append(f"本章大纲结构：\n{sub_tree}")
        if focused_excerpt:
            parts.append(f"【用户重点指定小节：{focused_heading}】\n{focused_excerpt[:9000]}")
            if len(target_content) <= 10000:
                parts.append(f"【所属章节完整正文参考】\n{target_content[:9000]}")
            else:
                heading_lines = [
                    ln.strip()
                    for ln in target_content.splitlines()
                    if _MD_HEADING_LINE_RE.match(ln.strip()) or _NUM_HEADING_LINE_RE.match(ln.strip())
                ][:40]
                if heading_lines:
                    parts.append("【本章其余小节标题结构】\n" + "\n".join(heading_lines))
        elif target_content.strip():
            body_clean = target_content.strip()
            if len(body_clean) <= 12000:
                parts.append(f"【当前章节正文】\n{body_clean}")
            else:
                parts.append(
                    f"【当前章节正文（节选前6000字与后4000字）】\n"
                    f"{body_clean[:6000]}\n\n...（中间约 {len(body_clean) - 10000} 字略）...\n\n"
                    f"{body_clean[-4000:]}"
                )
        else:
            parts.append("（该章节目前尚未生成正文内容，请结合标书要求给出撰写要点、必响应条款及高分得分策略。）")
        formatted_block = "\n\n".join(parts)
    elif db_chapters:
        overview_lines = []
        for idx, ch in enumerate(db_chapters[:20], 1):
            wc = len(str(ch.content or "").strip())
            st = "已撰写" if wc > 0 else "待撰写"
            overview_lines.append(f"- 第{idx}章《{ch.title}》：{st}（{wc}字）")
        formatted_block = "【项目已建章节概览（未指定单章）】\n" + "\n".join(overview_lines)

    return {
        "chapter_id": target_id,
        "chapter_title": target_title,
        "chapter_content": target_content,
        "focused_heading": focused_heading,
        "focused_excerpt": focused_excerpt,
        "formatted_block": formatted_block,
    }


async def _format_check_reports_for_assistant(
    db: Any,
    project_id: str,
    *,
    max_chars: int = 5000,
) -> tuple[str, list[str]]:
    """加载项目最新合规审查报告，提炼高风险/中风险偏离与整改摘要及检索关键词。"""
    from services.check.persistence import load_latest_reports

    latest = await load_latest_reports(db, str(project_id))
    if not latest:
        return "", []

    risk_order = {"high": 0, "critical": 0, "medium": 1, "unrated": 2, "low": 3, "not_applicable": 4}
    sorted_items = sorted(
        latest.items(),
        key=lambda kv: (risk_order.get(str(kv[1].get("risk_level") or "unrated").lower(), 2), kv[0]),
    )

    lines: list[str] = []
    risk_keywords: list[str] = []

    for check_key, entry in sorted_items:
        risk_level = str(entry.get("risk_level") or "unrated").lower()
        results = entry.get("results") if isinstance(entry.get("results"), dict) else {}
        conclusion = str(results.get("conclusion") or "").strip()[:220]
        section_lines: list[str] = []

        if conclusion:
            section_lines.append(f"结论：{conclusion}")

        for br in (results.get("blocking_reasons") or [])[:6]:
            s = str(br or "").strip()[:180]
            if s:
                section_lines.append(f"[阻断] {s}")
                risk_keywords.append(s[:40])

        for item in (results.get("issues") or [])[:10]:
            if not isinstance(item, dict):
                continue
            sev = str(item.get("severity") or item.get("risk_level") or "").lower()
            if sev in ("low", "info", "pass") and risk_level not in ("high", "medium"):
                continue
            title = str(item.get("title") or item.get("item") or item.get("category") or "").strip()
            desc = str(item.get("description") or item.get("detail") or item.get("issue") or item.get("reason") or "").strip()[:200]
            sug = str(item.get("suggestion") or item.get("remediation") or item.get("fix") or "").strip()[:160]
            line = f"[{sev or risk_level}] {title + '：' if title else ''}{desc}"
            if sug:
                line += f"（建议：{sug}）"
            if line.strip():
                section_lines.append(line)
                if title:
                    risk_keywords.append(title[:30])

        for chk in (results.get("checks") or [])[:12]:
            if not isinstance(chk, dict):
                continue
            st = str(chk.get("status") or "").lower()
            if st not in ("fail", "non_compliant", "inconsistent", "warning", "missing"):
                continue
            item_name = str(chk.get("item") or chk.get("requirement") or chk.get("title") or "").strip()[:120]
            detail = str(chk.get("detail") or chk.get("reason") or chk.get("finding") or "").strip()[:180]
            sug = str(chk.get("suggestion") or "").strip()[:120]
            line = f"[{st}] {item_name}{f'：{detail}' if detail else ''}{f'（建议：{sug}）' if sug else ''}"
            if line.strip():
                section_lines.append(line)
                if item_name:
                    risk_keywords.append(item_name[:30])

        if section_lines:
            lines.append(f"### 检查项 `{check_key}`（风险等级：{risk_level}）")
            lines.extend(f"- {ln}" for ln in section_lines[:10])

    text = "\n".join(lines).strip()
    if len(text) > max_chars:
        text = text[:max_chars] + "\n...（审查报告摘要已截断）"
    return text, risk_keywords[:6]


def _build_project_assistant_system_prompt(stage: str, stage_label: str, project_name: str) -> str:
    stage_guidance_map = {
        "interpret": (
            "【当前阶段使命：招标文件问答】\n"
            "- 精准解答招标文件中的资格条件、★/▲实质性条款、评分细则与权重、保证金、预算限价、工期质保、付款方式，以及用户指定某份附件第 X~Y 页的具体规定。\n"
            "- 若提供了【精准定位原文】，优先逐页核查该范围原文作答；涉及金额、比例、天数、时间节点、条款号必须准确无误。"
        ),
        "outline": (
            "【当前阶段使命：大纲对标诊断】\n"
            "- 请将【当前投标大纲目录树】与【招标解读结构化摘要】及【招标文件原文片段】逐条对标，分点输出：\n"
            "  1. **已覆盖与满足项**：当前大纲已清晰承接的标书组成要求与核心评分项；\n"
            "  2. **缺失项 / 漏项与风险**：指出未覆盖或覆盖薄弱的评分点（标注分值）、★/▲实质性要求、资格证明或格式必备章节；\n"
            "  3. **可落地调整建议**：明确建议新增的章节/小节名称，以及推荐挂入哪个一级章下。"
        ),
        "content": (
            "【当前阶段使命：正文对标诊断】\n"
            "- 请将【当前章节/小节正文】严格对照【招标文件原文片段】+ 对应评分细则 + ★/▲实质性条款，分点输出：\n"
            "  1. **已满足的得分点/要求**：指出正文已有效响应的采购需求、技术指标与评分要点；\n"
            "  2. **未响应、指标偏离或空洞待补之处**：逐条点出遗漏响应的★/▲要求、参数偏离、缺乏量化承诺/佐证材料或空泛套话；\n"
            "  3. **可直接落地的修改建议**：给出具体补写要点、推荐量化参数/响应表/佐证清单或改写方向（若用户指定了如 3.2.1 小节，重点聚焦该小节剖析）。"
        ),
        "check": (
            "【当前阶段使命：合规与导出问答】\n"
            "- 结合【最新合规审查报告摘要】与【招标文件原文片段】，清晰解释高/中风险偏离或废标隐患的标书依据，并给出按优先级排序的具体整改步骤与导出/排版核查要点。"
        ),
    }
    stage_block = stage_guidance_map.get(stage, stage_guidance_map["interpret"])

    return (
        f"你是 BidMaster-Pro 项目级跨阶段智能招投标顾问，当前服务项目：《{project_name or '当前项目'}》，当前模式：【{stage_label}】。\n\n"
        f"{stage_block}\n\n"
        "【严格事实与原文引用铁律】\n"
        "1. 凡涉及招标文件规定，必须严格依据下方【招标文件原文片段】与【招标解读结构化摘要】作答，严禁编造招标文件中不存在的条款、数字、页码或日期。\n"
        "2. 若招标文件原文片段中确实未提及用户询问的某项规定，必须明确说明「招标文件未提及...」，并将 not_mentioned 设为 true（若回答的是大纲/正文诊断，则 not_mentioned 为 false）。\n"
        "3. 每当引用招标文件要求作为依据时，请在 citations 中提供 1~5 条逐字摘录自【招标文件原文片段】的原句（quote 必须逐字复制原文正文，禁止改写、拼接，也不要把 `[第 X 页]` 或 `[[P:X]]` 页码标记抄进 quote）。\n"
        "4. 回答请使用清晰易读的简体中文 Markdown 分点列表与 **加粗**，结构紧凑、直击要点。\n"
        "5. 必须输出严格 JSON 对象，格式如下：\n"
        "{\n"
        '  "answer": "清晰分点的专业回答（Markdown列表/加粗）",\n'
        '  "not_mentioned": false,\n'
        '  "citations": [\n'
        '    {"section_or_doc": "文件名或章节定位", "quote": "逐字复制自招标文件原文的关键原句"}\n'
        "  ],\n"
        '  "suggested_questions": ["紧扣当前阶段与上下文的追问1", "追问2"],\n'
        '  "actions": []\n'
        "}\n"
        "- 可选 actions[].route 仅允许站内白名单路径：/interpret, /generate, /generate?tab=outline, /generate?tab=generate, /check, /export, /format, /knowledge。"
    )


async def _resolve_project_assistant_llm(db: Any):
    from services.llm_factory import get_agent_llm, get_llm_gateway

    return await get_agent_llm("interpret", db, fallback_gateway=get_llm_gateway())


async def _persist_project_qa_entry(
    db: Any,
    project: Any,
    qa_entry: dict[str, Any],
    *,
    expected_version: str,
    expected_doc_ids: list[str],
    require_tender_docs: bool,
) -> dict[str, Any]:
    """将项目问答记录安全持久化至 project.config['tender_qa_history']（兼顾并发版本校验与未提交单测会话）。"""
    from fastapi import HTTPException
    from services.database import async_session, is_db_ready
    from services.interpret.persistence import (
        StaleTenderVersionError,
        append_tender_qa_entry,
        load_project_fresh,
        verify_tender_version,
    )

    pid_str = str(project.id)
    has_local_pending = bool(
        getattr(db, "new", None) or getattr(db, "dirty", None) or getattr(db, "deleted", None)
    )

    if has_local_pending or not is_db_ready():
        if require_tender_docs:
            try:
                fresh_project, _, _ = await verify_tender_version(
                    db,
                    pid_str,
                    expected_version,
                    expected_doc_ids=expected_doc_ids,
                    require_tender_docs=True,
                    check_committed_snapshot=False,
                )
            except StaleTenderVersionError as stale_exc:
                raise HTTPException(
                    status_code=409,
                    detail="招标附件已变更或删除，本次问答结果已过期，请基于最新招标文件重新提问",
                ) from stale_exc
            target_project = fresh_project or project
        else:
            target_project = project
        return await append_tender_qa_entry(
            db,
            target_project,
            qa_entry,
            current_tender_version=expected_version,
        )

    async with async_session()() as write_db:
        try:
            if require_tender_docs:
                fresh_project, _, _ = await verify_tender_version(
                    write_db,
                    pid_str,
                    expected_version,
                    expected_doc_ids=expected_doc_ids,
                    require_tender_docs=True,
                    check_committed_snapshot=False,
                )
            else:
                fresh_project = await load_project_fresh(write_db, pid_str, populate_existing=True)
            if fresh_project is None:
                raise HTTPException(status_code=404, detail="项目不存在")
            saved = await append_tender_qa_entry(
                write_db,
                fresh_project,
                qa_entry,
                current_tender_version=expected_version,
            )
            await write_db.commit()
            return saved
        except StaleTenderVersionError as stale_exc:
            await write_db.rollback()
            raise HTTPException(
                status_code=409,
                detail="招标附件已变更或删除，本次问答结果已过期，请基于最新招标文件重新提问",
            ) from stale_exc
        except HTTPException:
            await write_db.rollback()
            raise
        except Exception:
            await write_db.rollback()
            raise


async def get_project_assistant_history(
    db: Any,
    project: Any,
) -> dict[str, Any]:
    """获取项目当前招标文档版本下的智能小助手问答历史（与 tender_qa_history 同源）。"""
    from services.interpret.persistence import get_tender_qa_history, load_project_fresh

    fresh_project = await load_project_fresh(db, str(project.id), populate_existing=True) or project
    _, _, version_docs, _, current_version = await _load_project_assistant_docs(db, fresh_project)
    items = get_tender_qa_history(fresh_project, current_version, has_documents=len(version_docs) > 0)
    return {
        "project_id": str(fresh_project.id),
        "project_name": fresh_project.name or "",
        "tender_version": current_version,
        "total": len(items),
        "items": items,
    }


async def clear_project_assistant_history(
    db: Any,
    project: Any,
) -> dict[str, Any]:
    """清空项目智能小助手问答历史（只 flush 不 commit，由路由统一提交）。"""
    from services.interpret.persistence import clear_tender_qa_history, load_project_fresh

    fresh_project = await load_project_fresh(db, str(project.id), populate_existing=True) or project
    cleared = await clear_tender_qa_history(db, fresh_project)
    return {
        "success": True,
        "project_id": str(fresh_project.id),
        "cleared_count": cleared,
    }


async def chat_with_project_assistant(
    *,
    db: Any,
    project: Any,
    message: str,
    history: list[Any] | None = None,
    current_route: str = "",
    current_tab: str = "",
    active_chapter_id: str = "",
    active_chapter_title: str = "",
    current_outline: Any = None,
    current_chapter_content: str = "",
    save_history: bool = True,
) -> dict[str, Any]:
    """跨阶段项目智能小助手主入口：整合标书原文检索+核验、结构化解读、大纲目录树、章节正文与合规报告。"""
    import uuid
    from datetime import datetime
    from sqlalchemy import select
    from services.interpret.persistence import (
        get_analysis_tender_version,
        get_tender_qa_history,
        has_valid_interpret_analysis,
    )
    from services.interpret.skills.tender_qa_skill import (
        _NOT_MENTIONED_MARKERS,
        _format_history_messages,
        retrieve_relevant_passages,
        verify_qa_citations,
    )
    from services.models import Analysis, Chapter, Outline

    clean_message = (message or "").strip()
    if not clean_message:
        raise ValueError("请输入您想咨询的问题")
    clean_message = clean_message[:MAX_MESSAGE_CHARS]

    norm_path, norm_tab = _normalize_context(current_route, current_tab)
    stage, stage_label = _resolve_project_stage(
        norm_path,
        norm_tab,
        clean_message,
        active_chapter_id=active_chapter_id,
        active_chapter_title=active_chapter_title,
        current_outline=current_outline,
        current_chapter_content=current_chapter_content,
    )

    project_id_str = str(project.id)
    project_name = str(project.name or "")

    # 1. 查询项目非 bid 文档与 Analysis，用于守卫判断与多源上下文装配
    all_non_bid_docs, tender_docs, version_docs, parsed_docs, current_tender_version = (
        await _load_project_assistant_docs(db, project)
    )
    analysis = (
        await db.execute(
            select(Analysis)
            .where(Analysis.project_id == project.id)
            .execution_options(populate_existing=True)
        )
    ).scalar_one_or_none()

    recorded_ver = get_analysis_tender_version(analysis)
    analysis_version_ok = (recorded_ver is None) or (recorded_ver == current_tender_version)
    has_valid_analysis = bool(
        analysis is not None
        and analysis_version_ok
        and has_valid_interpret_analysis(analysis.dimensions)
    )

    # 2. 纯软件操作/文件归类红线问题（尤其禁传敏感物料）直接复用通用助手安全作答
    if _is_pure_software_operation_question(
        clean_message,
        current_path=norm_path,
        current_tab=norm_tab,
    ):
        gen_resp = await chat_with_assistant(
            message=clean_message,
            history=history,
            current_route=current_route,
            current_tab=current_tab,
            use_llm=True,
        )
        return {
            "success": True,
            "reply": gen_resp["reply"],
            "project_id": project_id_str,
            "project_name": project_name,
            "stage": stage,
            "stage_label": stage_label,
            "citations": [],
            "actions": list(gen_resp.get("actions") or []),
            "suggested_questions": list(gen_resp.get("suggested_questions") or []),
            "tender_version": current_tender_version,
            "not_mentioned": False,
            "engine_mode": gen_resp.get("engine_mode", "rule"),
            "llm_used": bool(gen_resp.get("llm_used", False)),
        }

    # 3. 前置状态智能守卫（无已解析招标文件 / /interpret 尚未完成全量 AI 解读）
    if not parsed_docs:
        if all_non_bid_docs:
            guard_reply = (
                "当前项目已上传招标文件，但尚未完成文本解析，暂时无法检索标书原文或开展对标诊断。\n"
                "- 请先前往 **「招标解读」** 点击 **「解析文件」** 或 **「上传并一键 AI 解读」**，完成后即可随时向我提问任何条款、指定页码或大纲/正文对标问题。"
            )
        else:
            guard_reply = (
                "当前项目尚未上传并解析招标文件，暂时无法核查标书原文或进行大纲/正文对标诊断。\n"
                "- 请先前往 **「招标解读」** 上传招标书（及补遗/答疑附件）并完成解析，随后即可随时向我提问标书要求、指定页码原文或逐章诊断建议。"
            )
        return {
            "success": True,
            "reply": guard_reply,
            "project_id": project_id_str,
            "project_name": project_name,
            "stage": stage,
            "stage_label": stage_label,
            "citations": [],
            "actions": _sanitize_actions([{"label": "前往招标解读", "route": "/interpret"}]),
            "suggested_questions": [
                "从新建项目到导出标书的标准流程是什么？",
                "纯图片扫描件 PDF 传知识库能检索吗？",
                "营业执照和股东身份证放哪儿？",
            ],
            "tender_version": current_tender_version,
            "not_mentioned": False,
            "engine_mode": "guard",
            "llm_used": False,
        }

    if norm_path == "/interpret" and not has_valid_analysis:
        guard_reply = (
            "当前项目已完成招标文件解析，但尚未完成全量 AI 解读。\n"
            "- 请先在 **「招标解读」** 页面点击 **「开始全量 AI 解读」**，自动提取 15 维度要点、★/▲ 实质性条款、废标红线与评分细则表后，即可获得带逐字原文引用与页码核验的精准标书问答。"
        )
        return {
            "success": True,
            "reply": guard_reply,
            "project_id": project_id_str,
            "project_name": project_name,
            "stage": "interpret",
            "stage_label": _PROJECT_STAGE_LABELS["interpret"],
            "citations": [],
            "actions": _sanitize_actions([{"label": "前往招标解读", "route": "/interpret"}]),
            "suggested_questions": [
                "中途收到补遗或答疑怎么重跑招标解读？",
                "招标解读里的 ★ 和 ▲ 红线条款分别怎么处理？",
                "解读完成后怎么进入目录编排与正文生成？",
            ],
            "tender_version": current_tender_version,
            "not_mentioned": False,
            "engine_mode": "guard",
            "llm_used": False,
        }

    # 4. 多源精准上下文装配
    doc_payloads = _build_assistant_doc_payloads(parsed_docs)
    effective_analysis = analysis if (analysis is not None and analysis_version_ok) else None
    analysis_summary = _format_analysis_summary_for_assistant(effective_analysis, stage=stage)
    current_sections = (
        list(effective_analysis.sections)
        if (effective_analysis is not None and isinstance(effective_analysis.sections, list))
        else None
    )

    need_outline = stage == "outline" or _has_outline_question_intent(clean_message)
    need_chapter = (
        stage == "content"
        or _has_content_question_intent(clean_message)
        or bool(active_chapter_id.strip())
        or bool(active_chapter_title.strip())
        or bool(current_chapter_content.strip())
    )
    need_check = stage == "check" or _has_check_question_intent(clean_message)

    outline_row: Any = None
    db_chapters: list[Any] = []
    if need_outline or need_chapter or need_check:
        outline_row = (
            await db.execute(
                select(Outline)
                .where(Outline.project_id == project.id)
                .execution_options(populate_existing=True)
            )
        ).scalar_one_or_none()
        db_chapters = list(
            (
                await db.execute(
                    select(Chapter)
                    .where(Chapter.project_id == project.id)
                    .order_by(Chapter.sort_order.asc(), Chapter.created_at.asc())
                    .execution_options(populate_existing=True)
                )
            )
            .scalars()
            .all()
        )

    effective_outline_source = (
        current_outline
        if _extract_outline_root_nodes(current_outline)
        else (outline_row.tree if outline_row is not None else None)
    )
    outline_root_nodes = _extract_outline_root_nodes(effective_outline_source)
    outline_score_mapping = (
        outline_row.score_mapping
        if (outline_row is not None and isinstance(outline_row.score_mapping, dict))
        else None
    )

    outline_context_text = ""
    if need_outline:
        outline_context_text = _format_outline_tree_for_assistant(
            effective_outline_source,
            db_chapters=db_chapters,
        )

    chapter_ctx: dict[str, Any] = {
        "chapter_id": active_chapter_id.strip(),
        "chapter_title": active_chapter_title.strip(),
        "chapter_content": "",
        "focused_heading": "",
        "focused_excerpt": "",
        "formatted_block": "",
    }
    if need_chapter:
        chapter_ctx = _resolve_chapter_context_for_assistant(
            message=clean_message,
            db_chapters=db_chapters,
            outline_root_nodes=outline_root_nodes,
            outline_score_mapping=outline_score_mapping,
            active_chapter_id=active_chapter_id,
            active_chapter_title=active_chapter_title,
            current_chapter_content=current_chapter_content,
        )

    check_context_text = ""
    check_risk_keywords: list[str] = []
    if need_check:
        check_context_text, check_risk_keywords = await _format_check_reports_for_assistant(
            db,
            project_id_str,
        )

    # 5. 对话历史规整（优先用前端实时 history，否则回填本项目同版本持久化 QA 历史）
    if history:
        llm_history = _normalize_history(history)
    else:
        saved_qa = get_tender_qa_history(
            project,
            current_tender_version,
            has_documents=len(version_docs) > 0,
        )[-6:]
        llm_history = _format_history_messages(saved_qa, max_turns=6)

    # 6. 招标文件原文精准检索（先用原始问题保障 tender_locator 页码/文件定位不被干扰；未命中范围时结合章节/阶段增强召回）
    passages = await asyncio.to_thread(
        retrieve_relevant_passages,
        doc_payloads,
        clean_message,
        history=llm_history,
        sections=current_sections,
        budget=18000,
        max_chunks=10,
    )
    hit_scoped_directive = bool(
        passages and passages[0].get("is_scoped") and passages[0].get("kind") == "scoped"
    )
    if not hit_scoped_directive:
        extra_terms: list[str] = []
        if need_chapter:
            ch_topic = _strip_chapter_ordinal_prefix(chapter_ctx.get("chapter_title") or "")
            if ch_topic and ch_topic not in clean_message:
                extra_terms.append(ch_topic)
            sub_topic = _strip_chapter_ordinal_prefix(chapter_ctx.get("focused_heading") or "")
            if sub_topic and sub_topic not in clean_message and sub_topic != ch_topic:
                extra_terms.append(sub_topic)
            extra_terms.append("采购需求 评分标准 技术要求 ★")
        elif need_outline:
            extra_terms.append("投标文件组成 格式要求 评分标准 评标办法 采购需求 实质性要求 ★")
        elif need_check and check_risk_keywords:
            extra_terms.append(" ".join(check_risk_keywords[:4]))

        if extra_terms:
            enriched_query = f"{clean_message}\n{' '.join(extra_terms)}"
            passages = await asyncio.to_thread(
                retrieve_relevant_passages,
                doc_payloads,
                enriched_query,
                history=llm_history,
                sections=current_sections,
                budget=18000,
                max_chunks=10,
            )

    passage_blocks: list[str] = []
    for idx, p in enumerate(passages, 1):
        if p.get("is_scoped"):
            header = f"【精准定位原文 | {p['section_or_doc']}】"
        else:
            loc_parts = [p["section_or_doc"]]
            if p.get("page") is not None:
                loc_parts.append(f"第{p['page']}页")
            loc_parts.append(f"第{p['start_line']}行起")
            header = f"【片段 {idx} | {' · '.join(loc_parts)}】"
        passage_blocks.append(f"{header}\n{p['text']}")
    passages_text = "\n\n---\n\n".join(passage_blocks) if passage_blocks else "（未检索到相关原文片段）"

    # 7. 组装阶段专属 Prompt 并调用 LLM
    user_sections: list[str] = []
    if analysis_summary:
        user_sections.append(f"【招标解读结构化摘要】\n{analysis_summary}")
    if outline_context_text:
        user_sections.append(f"【当前投标大纲目录树】\n{outline_context_text}")
    if chapter_ctx.get("formatted_block"):
        user_sections.append(f"【当前章节正文与小节内容】\n{chapter_ctx['formatted_block']}")
    if check_context_text:
        user_sections.append(f"【最新合规审查报告摘要】\n{check_context_text}")
    user_sections.append(f"【招标文件原文片段】\n{passages_text}")
    user_sections.append(f"【当前用户问题（阶段：{stage_label}）】\n{clean_message}\n\n请严格依据上述材料专业作答并输出 JSON。")

    system_prompt = _build_project_assistant_system_prompt(stage, stage_label, project_name)
    llm_messages: list[dict[str, str]] = [{"role": "system", "content": system_prompt}]
    llm_messages.extend(llm_history)
    llm_messages.append({"role": "user", "content": "\n\n".join(user_sections)})

    gateway = await _resolve_project_assistant_llm(db)
    raw_res = await gateway.collect_json(messages=llm_messages, temperature=0.1)
    if not isinstance(raw_res, dict):
        raise RuntimeError("模型未返回有效的结构化问答结果")

    answer_text = str(
        raw_res.get("answer") or raw_res.get("reply") or raw_res.get("response") or ""
    ).strip()
    if not answer_text:
        raise RuntimeError("模型返回回答为空，请重试")

    raw_citations = raw_res.get("citations")
    if not isinstance(raw_citations, list):
        raw_citations = []

    verified_citations = await asyncio.to_thread(
        verify_qa_citations,
        raw_citations,
        doc_payloads,
    )

    sanitized_actions = _sanitize_actions(raw_res.get("actions"))
    fallback_suggestions = _default_project_suggestions(
        stage,
        active_chapter_title=chapter_ctx.get("chapter_title") or active_chapter_title,
    )
    suggested_questions = _sanitize_suggestions(
        raw_res.get("suggested_questions"),
        fallback_suggestions,
    )

    raw_not_mentioned = raw_res.get("not_mentioned")
    if isinstance(raw_not_mentioned, bool):
        not_mentioned = raw_not_mentioned
    else:
        not_mentioned = (
            len(verified_citations) == 0
            and any(marker in answer_text for marker in _NOT_MENTIONED_MARKERS)
        )

    # 8. 持久化到项目同版本问答历史（复用 tender_qa_history）
    saved_history_id: str | None = None
    if save_history and version_docs:
        qa_entry: dict[str, Any] = {
            "id": f"qa_{uuid.uuid4().hex[:12]}",
            "question": clean_message,
            "answer": answer_text,
            "citations": verified_citations,
            "not_mentioned": not_mentioned,
            "stage": stage,
            "stage_label": stage_label,
            "actions": sanitized_actions,
            "suggested_questions": suggested_questions,
            "tender_version": current_tender_version,
            "created_at": datetime.now().isoformat(timespec="seconds"),
        }
        saved_record = await _persist_project_qa_entry(
            db,
            project,
            qa_entry,
            expected_version=current_tender_version,
            expected_doc_ids=[str(d.id) for d in version_docs],
            require_tender_docs=bool(tender_docs),
        )
        saved_history_id = str(saved_record.get("id") or "")

    return {
        "success": True,
        "reply": answer_text,
        "project_id": project_id_str,
        "project_name": project_name,
        "stage": stage,
        "stage_label": stage_label,
        "citations": verified_citations,
        "actions": sanitized_actions,
        "suggested_questions": suggested_questions,
        "tender_version": current_tender_version,
        "not_mentioned": not_mentioned,
        "saved_history_id": saved_history_id,
        "engine_mode": "project_llm",
        "llm_used": True,
    }
