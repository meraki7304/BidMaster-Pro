from __future__ import annotations

import json
import logging
import re
from typing import Any

from core.skill_engine.base import Skill, SkillContext, SkillResult

logger = logging.getLogger(__name__)

# 正文排版约束：流式(SSE)与非流式(collect_json)共用，保证两条生成路径产出格式一致
FORMAT_RULES = (
    "不要在正文首行重复输出本章标题（导出时会自动生成章标题）；"
    "子标题层级使用中文序号（一、（一）、1.、（1））独占一行，不得包含句末句号或冒号，不要使用 # 号标题；"
    "正文段落中的并列要点用①②③编号或完整句子表述，不得使用 - 或 * 无序列表符；"
    "涉及技术参数响应、人员配置、实施计划、设备清单、报价明细等结构化数据时，请使用标准 Markdown 表格（| 列1 | 列2 |）呈现，并在表格上方一行标注表题注（如：表1-1 核心技术参数响应表）；"
    "如需配图，全章最多在最核心的架构或流程处独占一行标注 1 处 [插图位置：具体图名]，并在下一行标注图题注（如：图1-1 系统总体架构图），同一章切勿重复标注多处插图位置；"
    "除上述表格线与必要的 **重点加粗** 外，禁止输出代码块反引号等其他 Markdown 标记。"
)

# B模式(纯知识库)在没有任何知识库资料时的显式错误，不再静默降级为 A
NO_KB_ERROR = (
    "当前没有可用的知识库资料，无法使用B模式(纯知识库)。"
    "请先在「知识库」中上传文档，或改用 A/C/D 模式"
)

MODE_TEMPERATURES: dict[str, float] = {
    "A": 0.5,
    "B": 0.4,
    "C": 0.3,
    "D": 0.4,
}

# 反空话禁用短语清单（标书高危套话）
BANNED_PHRASES: tuple[str, ...] = (
    "高度重视",
    "全力以赴",
    "万无一失",
    "行业领先",
    "丰富经验",
    "丰富的经验",
    "严格按照相关规定",
    "有效保障",
    "完善的体系",
    "完善的管理体系",
    "竭诚服务",
    "保质保量",
    "精益求精",
    "一流的团队",
)

SELFCHECK_DELIMITER = "<<<SELFCHECK>>>"
SELFCHECK_MARKER_RE = re.compile(r"<{2,3}\s*SELFCHECK\s*>{2,3}", re.IGNORECASE)

# 企业档案与证照原件确定性占位符写作规范（仅明标模式注入，避免 LLM 编造信用代码/身份证号/股东信息）
PLACEHOLDER_WRITING_RULES = (
    "【企业档案与证照原件占位符规范（导出时由本地安全精准填充）】\n"
    "1. 凡涉及投标人基础信息与敏感身份信息，一律使用确定性双大括号占位符，严禁编造或猜测号码：\n"
    "   - 基础信息：`{{company.name}}`（企业全称）、`{{company.short_name}}`（简称）、`{{company.credit_code}}`（统一社会信用代码）、"
    "`{{company.registered_capital}}`（注册资本）、`{{company.established_date}}`（成立日期）、`{{company.company_type}}`（企业类型）、"
    "`{{company.address}}`（注册地址）、`{{company.phone}}`（电话）、`{{company.email}}`（邮箱）、`{{company.bank_name}}`（开户银行）、"
    "`{{company.bank_account}}`（银行账号）；\n"
    "   - 人员与本地敏感字段：`{{legal_rep.name}}`（法定代表人姓名）、`{{legal_rep.title}}`（职务）、`{{legal_rep.id_no}}`（法人身份证号，本地填充）、"
    "`{{authorized_rep.name}}`（授权代表姓名）、`{{authorized_rep.title}}`（职务）、`{{authorized_rep.id_no}}`（授权代表身份证号，本地填充）；\n"
    "   - 股东出资结构表：需要列示股东名单与持股比例时，独占一行写 `{{shareholders.table}}`，导出时自动渲染标准 Word 表格；\n"
    "2. 凡需附营业执照、身份证正反面、体系认证或行业资质原件扫描件处，独占一行使用 `[[证照:<slot_key>]]`（如 "
    "`[[证照:business_license]]`、`[[证照:bank_permit]]`、`[[证照:legal_rep_id_front]]`、`[[证照:legal_rep_id_back]]`、"
    "`[[证照:authorized_rep_id_front]]`、`[[证照:authorized_rep_id_back]]`、`[[证照:shareholder_id]]`、"
    "`[[证照:iso_9001]]`、`[[证照:qualification_cert]]`、`[[证照:credit_report]]`、`[[证照:audit_report]]`、`[[证照:tax_social_proof]]`），"
    "导出 Word 时将自动高清居中贴图并生成规范图题注。"
)

# 暗标（技术标暗标）盲评防废标硬约束
DARK_BID_WRITING_RULES = (
    "【技术标暗标盲评防废标硬约束（最高优先级）】\n"
    "本项目当前为技术标暗标模式！正文中严禁出现任何可识别投标人身份的信息：\n"
    "1. 严禁出现投标人企业全称、简称、品牌/商标名称、统一社会信用代码、注册地址、官网、电话、邮箱、开户行或任何真实人员姓名与证件号；\n"
    "2. 严禁输出任何 `{{company.*}}`、`{{legal_rep.*}}`、`{{authorized_rep.*}}`、`{{shareholders.table}}` 或 `[[证照:*]]` 占位符；\n"
    "3. 涉及主体或团队角色时一律统一表述为「投标人」「项目经理」「技术负责人」「实施团队」等中性称谓。"
)

# 五类专业标书骨架（含 form 复用商务/格式约束）
SECTION_SKELETONS: dict[str, dict[str, Any]] = {
    "business": {
        "label": "商务资信类",
        "base_words": 2000,
        "per_child_words": 450,
        "prompt": (
            "【章节类型骨架：商务资信类】\n"
            "必须包含以下结构化表格（依据素材如实填写；凡缺乏真实素材的字段一律写「【待补：具体材料名】」，严禁编造证书编号、合同金额、甲方名称或业绩日期）：\n"
            "1. 资格条件逐条响应表：列为 `| 条款号 | 资格要求 | 我方响应情况 | 证明材料及页码 |`；\n"
            "2. 同类项目业绩一览表：列为 `| 序号 | 项目名称 | 甲方名称 | 合同金额(万元) | 实施年份 | 验收状态 |`；\n"
            "3. 企业资质与认证证书清单表：列为 `| 序号 | 证书名称 | 证书编号 | 有效期 | 发证机构 |`。"
        ),
    },
    "tech": {
        "label": "技术方案类",
        "base_words": 3500,
        "per_child_words": 700,
        "prompt": (
            "【章节类型骨架：技术方案类】\n"
            "按「需求理解与痛点分析 → 总体架构与技术路线 → 分模块逐项设计（逐一回应本章★/▲条款）→ 关键技术与性能优化 → 国家/行业标准符合性」展开；\n"
            "必须附《核心技术参数响应表》，列为 `| 条款号 | 指标要求 | 我方响应指标 | 偏离情况 | 佐证材料 |`；\n"
            "所有性能数值须给出可验证指标或对应国标/行标（如 GB/T、ISO、YD/T），未知实测值填「【待补：实测参数/报告编号】」。"
        ),
    },
    "impl": {
        "label": "实施方案类",
        "base_words": 3000,
        "per_child_words": 600,
        "prompt": (
            "【章节类型骨架：实施方案类】\n"
            "按「项目组织机构 → 阶段进度与里程碑 → 交付与测试验收 → 质量/安全/风险管控」展开，必须包含三张标准表格：\n"
            "1. 项目团队人员配置表：列为 `| 岗位角色 | 资质/证书 | 主要职责 | 投入阶段/人月 |`；\n"
            "2. 实施进度与里程碑计划表：列为 `| 阶段 | 起止时间(T+天数) | 关键里程碑 | 交付物清单 | 责任人 |`；\n"
            "3. 项目风险识别与应对表：列为 `| 风险类别 | 风险描述 | 发生概率/影响 | 预防与应对措施 | 责任岗位 |`。"
        ),
    },
    "service": {
        "label": "售后运维与培训类",
        "base_words": 2400,
        "per_child_words": 500,
        "prompt": (
            "【章节类型骨架：售后运维与培训类】\n"
            "按「质保与维保承诺 → 故障分级与SLA响应体系 → 备品备件与应急预案 → 运维培训计划」展开，必须包含两张标准表格：\n"
            "1. 售后服务SLA等级响应表：列为 `| 故障级别 | 故障定义 | 响应时限 | 到场时限 | 解决时限 | 备机/升级机制 |`；\n"
            "2. 客户培训计划表：列为 `| 培训模块 | 培训对象 | 课时(小时) | 培训内容与方式 | 考核方式 |`。"
        ),
    },
    "deviation": {
        "label": "点对点偏离表类",
        "base_words": 2000,
        "per_child_words": 400,
        "prompt": (
            "【章节类型骨架：点对点偏离表类】\n"
            "本章以点对点应答偏离表为主体，必须完整列出招标文件全部 ★/▲ 实质性与重要条款（不设数量上限，严禁省略或合并），"
            "标准列为 `| 序号 | 条款号 | 招标要求 | 投标响应 | 偏离情况(正/无/负偏离) | 偏离说明及佐证 | 对应页码 |`；"
            "对每一条 ★ 条款明确给出「无偏离」或「正偏离」响应及对应佐证材料，禁止出现未应答项。"
        ),
    },
    "form": {
        "label": "格式表单与函件类",
        "base_words": 1500,
        "per_child_words": 300,
        "prompt": (
            "【章节类型骨架：格式表单与函件类】\n"
            "严格遵循招标文件规定的投标函/报价表/授权书等法定格式与承诺语句，"
            "涉及金额、工期、投标有效期、法定代表人、委托代理人、开户行等须填写准确或标注「【待补：X】」，严禁编造盖章签字信息。"
        ),
    },
}

_NUMBER_OR_STANDARD_RE = re.compile(
    r"(?:GB/T\s*\d+|GB\s*\d+|ISO\s*\d+|YD/T\s*\d+|JR/T\s*\d+|GA/T\s*\d+|CMMI\s*\d|CS\d|"
    r"\d+(?:\.\d+)?\s*(?:%|ms|s|秒|分钟|小时|天|日历天|工作日|年|个月|万元|元|Gbps|Mbps|Tbps|TPS|QPS|IOPS|GB|TB|PB|核|台|套|人|项|次|课时))"
)
_PLACEHOLDER_RE = re.compile(r"【待补(?:[：:][^】]{0,60})?】")
_SUBSECTION_HEADING_RE = re.compile(
    r"^(?:[一二三四五六七八九十]+[、.．]\s*\S|（[一二三四五六七八九十]+）\s*\S|\d+\.\d+\s*\S|#{2,3}\s+\S)"
)


def classify_chapter_type(title: str, node: dict | None = None) -> str:
    """根据章节标题与大纲节点特征，归类为 business/tech/impl/service/deviation/form。"""
    if isinstance(node, dict):
        explicit = str(node.get("chapter_type") or "").strip().lower()
        if explicit in SECTION_SKELETONS:
            return explicit

    t = (title or "").strip()
    child_titles = ""
    if isinstance(node, dict) and isinstance(node.get("children"), list):
        child_titles = " ".join(
            str(c.get("title") or "") for c in node["children"] if isinstance(c, dict)
        )
    probe = f"{t} {child_titles}"

    if any(k in t for k in ("偏离表", "点对点", "参数响应表", "技术偏离", "商务偏离", "规格偏离")):
        return "deviation"
    if any(k in t for k in ("投标函", "开标一览表", "报价表", "分项报价", "法定代表人", "授权委托书", "承诺书", "保证金", "资格声明")):
        return "form"
    if any(k in t for k in ("售后", "运维", "维保", "质保", "培训", "备品备件", "应急预案", "服务保障")):
        return "service"
    if any(k in t for k in ("实施", "进度", "工期", "团队", "人员配置", "项目经理", "质量保障", "安全管理", "风险管控", "验收方案", "项目管理")):
        return "impl"
    if any(k in t for k in ("商务", "资信", "资质", "资格", "业绩", "财务", "信誉", "企业概况", "公司简介")):
        return "business"
    if any(k in probe for k in ("偏离表", "点对点")):
        return "deviation"
    if any(k in probe for k in ("售后", "质保", "培训", "SLA")):
        return "service"
    if any(k in probe for k in ("实施计划", "里程碑", "进度计划", "项目团队")):
        return "impl"
    if any(k in probe for k in ("资格审查", "营业执照", "同类业绩", "企业资质")):
        return "business"
    return "tech"


def estimate_chapter_target_words(
    title: str,
    node: dict | None = None,
    chapter_type: str | None = None,
) -> int:
    """按章节类型 × 二级子节点数动态计算目标字数。"""
    ctype = chapter_type or classify_chapter_type(title, node)
    spec = SECTION_SKELETONS.get(ctype, SECTION_SKELETONS["tech"])
    children_cnt = 0
    if isinstance(node, dict) and isinstance(node.get("children"), list):
        children_cnt = len([c for c in node["children"] if isinstance(c, dict)])
    estimated = int(spec["base_words"]) + children_cnt * int(spec["per_child_words"])
    return max(1200, min(12000, estimated))


def lint_bid_text(content: str) -> dict[str, Any]:
    """对生成的标书正文做确定性质量体检：禁用空话命中、量化/国标密度、【待补】与企业/证照占位符统计。"""
    from services.company_vault import (
        extract_cert_placeholders,
        extract_company_placeholders,
    )

    text = str(content or "")
    if not text.strip():
        return {
            "banned_hits": [],
            "banned_count": 0,
            "number_matches": 0,
            "number_density": 0.0,
            "placeholders": [],
            "placeholder_count": 0,
            "company_placeholders": [],
            "cert_placeholders": [],
            "has_table": False,
            "warnings": [],
        }

    banned_hits: list[dict[str, Any]] = []
    total_banned = 0
    for phrase in BANNED_PHRASES:
        cnt = text.count(phrase)
        if cnt > 0:
            banned_hits.append({"phrase": phrase, "count": cnt})
            total_banned += cnt

    num_matches = _NUMBER_OR_STANDARD_RE.findall(text)
    placeholders = _PLACEHOLDER_RE.findall(text)
    company_placeholders = extract_company_placeholders(text)
    cert_placeholders = extract_cert_placeholders(text)

    # 统计二级小节数（至少按 1 计）并计算每千字量化/国标密度
    lines = text.splitlines()
    sub_cnt = sum(1 for ln in lines if _SUBSECTION_HEADING_RE.match(ln.strip()))
    char_len = max(1, len(re.sub(r"\s+", "", text)))
    density_per_1k = round(len(num_matches) * 1000.0 / char_len, 2)
    has_table = any(ln.strip().count("|") >= 2 for ln in lines)

    warnings: list[str] = []
    if total_banned > 0:
        phrases_str = "、".join(h["phrase"] for h in banned_hits[:5])
        warnings.append(f"检测到 {total_banned} 处空洞套话（{phrases_str}），建议替换为量化指标或可验证方案")
    if char_len >= 400 and len(num_matches) == 0:
        warnings.append("正文缺少具体量化数字、时限指标或国家/行业标准号（如 GB/T、ISO）")
    if placeholders:
        warnings.append(f"正文中包含 {len(placeholders)} 处【待补】占位项，请在导出提交前据实补全")

    return {
        "banned_hits": banned_hits,
        "banned_count": total_banned,
        "number_matches": len(num_matches),
        "number_density": density_per_1k,
        "subsection_count": sub_cnt,
        "placeholders": placeholders,
        "placeholder_count": len(placeholders),
        "company_placeholders": company_placeholders,
        "cert_placeholders": cert_placeholders,
        "has_table": has_table,
        "warnings": warnings,
    }


_SELFCHECK_JSON_HINT_RE = re.compile(
    r'"(?:covered_score_items|missing_score_items|star_responses|placeholders)"'
)


def _scan_balanced_json_end(s: str, start: int) -> int | None:
    """扫描从 start ('{') 开始的花括号平衡闭合位置；若被 max_tokens 截断未闭合则返回 None。"""
    depth = 0
    in_str = False
    escape = False
    for idx in range(start, len(s)):
        ch = s[idx]
        if in_str:
            if escape:
                escape = False
            elif ch == "\\":
                escape = True
            elif ch == '"':
                in_str = False
            continue
        if ch == '"':
            in_str = True
        elif ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return idx + 1
    return None


def extract_selfcheck_block(raw_content: str) -> tuple[str, dict[str, Any] | None]:
    """从正文安全剥离 `<<<SELFCHECK>>>{...}`（兼容 `<<SELFCHECK>>` 及超长截断 JSON 块）。

    防护规则：
    - 合法 JSON 块（含 ```json 包裹）直接解析剥离；若 JSON 闭合后仍跟有实质正文（>= 30 字），保留后续正文；
    - 尾部因 max_tokens 截断或引号未转义导致 JSON 解析失败时，只要以 `{` 开头、命中自检字段键名、
      或尾部较短（<= 400 字）且前面已有实质正文（>= 20 字），均安全剥离，不再受 400 字长度硬门槛限制；
    - 若正文中残留多处 `<<<SELFCHECK>>>` 标记，循环清理干净；
    - 若标记误出现在文首且后面跟的是正常中文正文，绝不清空正文。
    """
    text = str(raw_content or "")
    matches = list(SELFCHECK_MARKER_RE.finditer(text))
    if not matches:
        return text, None

    m = matches[-1]
    clean_body = text[: m.start()].rstrip()
    raw_tail = text[m.end() :].strip()
    # 兼容模型把 JSON 裹在 ```json ... ``` 中的情况
    tail = re.sub(r"^```(?:json)?\s*", "", raw_tail, flags=re.IGNORECASE)
    tail_no_close_fence = re.sub(r"\s*```$", "", tail).strip()

    parsed: dict[str, Any] | None = None
    trailing_prose = ""
    if tail_no_close_fence:
        try:
            obj = json.loads(tail_no_close_fence)
            if isinstance(obj, dict):
                parsed = obj
        except Exception:
            try:
                decoder = json.JSONDecoder()
                brace_pos = tail.find("{")
                if brace_pos >= 0:
                    obj, end_pos = decoder.raw_decode(tail, brace_pos)
                    if isinstance(obj, dict):
                        parsed = obj
                        after = re.sub(r"^\s*```", "", tail[end_pos:]).strip()
                        trailing_prose = after
            except Exception:
                parsed = None

    if parsed is not None:
        result_body = (
            "\n\n".join(p for p in (clean_body, trailing_prose) if p).strip()
            if len(trailing_prose) >= 30
            else clean_body
        )
        if SELFCHECK_MARKER_RE.search(result_body):
            result_body, _ = extract_selfcheck_block(result_body)
        return result_body, parsed

    looks_like_selfcheck_json = bool(
        tail.lstrip().startswith("{") or _SELFCHECK_JSON_HINT_RE.search(tail)
    )
    if looks_like_selfcheck_json and (len(clean_body) >= 20 or _SELFCHECK_JSON_HINT_RE.search(tail)):
        brace_pos = tail.find("{")
        if brace_pos >= 0:
            end_pos = _scan_balanced_json_end(tail, brace_pos)
            if end_pos is not None:
                after = re.sub(r"^\s*```", "", tail[end_pos:]).strip()
                if len(after) >= 30:
                    trailing_prose = after
        result_body = (
            "\n\n".join(p for p in (clean_body, trailing_prose) if p).strip()
            if len(trailing_prose) >= 30
            else clean_body
        )
        if SELFCHECK_MARKER_RE.search(result_body):
            result_body, _ = extract_selfcheck_block(result_body)
        return result_body, None

    # 尾部无法解析成 JSON 且不含 JSON 特征：仅当标记确实处于末尾短残片且前面已有正文时剥离
    if len(clean_body) >= 20 and len(raw_tail) <= 400:
        if SELFCHECK_MARKER_RE.search(clean_body):
            clean_body, _ = extract_selfcheck_block(clean_body)
        return clean_body, None

    # 误现开头且无合法 JSON：绝不吞正文，返回原文
    return text, None


def strip_leaked_selfcheck(raw_content: str) -> str:
    """剥离历史落库或流式残片中可能泄漏的 `<<<SELFCHECK>>>` 自检块，仅返回干净正文。"""
    if not raw_content or "SELFCHECK" not in raw_content.upper():
        return str(raw_content or "")
    cleaned, _ = extract_selfcheck_block(raw_content)
    return cleaned


def verify_chapter_selfcheck(
    content: str,
    *,
    score_items: list[dict] | None = None,
    star_items: list[dict] | None = None,
    model_selfcheck: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """服务端复核章节正文的评分项覆盖与 ★/▲ 条款响应（不盲信模型自报）。"""
    from services.check.skills._passage_matcher import extract_query_keywords

    text = str(content or "")
    text_low = text.lower()
    placeholders = _PLACEHOLDER_RE.findall(text)

    verified_covered: list[dict[str, Any]] = []
    verified_missing: list[str] = []
    for sp in score_items or []:
        if not isinstance(sp, dict):
            continue
        sp_id = str(sp.get("id") or sp.get("sp_id") or "").strip()
        item_name = str(sp.get("item") or sp.get("name") or "").strip()
        if not sp_id and not item_name:
            continue
        kws = extract_query_keywords(
            [item_name, str(sp.get("full_score_criteria") or "")[:100]],
            max_keywords=8,
        )
        hit_cnt = sum(1 for kw in kws if kw.lower() in text_low)
        name_hit = bool(item_name and item_name.lower() in text_low)
        id_hit = bool(sp_id and sp_id.lower() in text_low)
        if name_hit or id_hit or hit_cnt >= max(1, min(2, len(kws))):
            verified_covered.append({"id": sp_id or item_name, "item": item_name, "verified": True})
        else:
            verified_missing.append(sp_id or item_name)

    verified_stars: list[dict[str, Any]] = []
    for mt in star_items or []:
        if not isinstance(mt, dict):
            continue
        req_id = str(mt.get("id") or mt.get("req_id") or "").strip()
        req = str(mt.get("requirement") or "").strip()
        clause = str(mt.get("clause_no") or "").strip()
        kws = extract_query_keywords([mt.get("module", ""), req[:120]], max_keywords=8)
        hit_cnt = sum(1 for kw in kws if kw.lower() in text_low)
        responded = (
            (bool(req_id) and req_id.lower() in text_low)
            or (bool(clause) and len(clause) >= 3 and clause.lower() in text_low)
            or hit_cnt >= max(1, min(2, len(kws)))
        )
        verified_stars.append({
            "id": req_id or clause or req[:20],
            "marker": str(mt.get("marker") or ""),
            "responded": responded,
        })

    result: dict[str, Any] = {
        "covered_score_items": verified_covered,
        "missing_items": verified_missing,
        "star_responses": verified_stars,
        "placeholders": placeholders,
        "server_verified": True,
    }
    if isinstance(model_selfcheck, dict):
        result["model_reported"] = model_selfcheck
    return result


def build_deviation_table_markdown(
    star_items: list[dict[str, Any]],
    *,
    include_all_scopes: bool = False,
) -> str:
    """根据全量 ★/▲ 条款列表确定性生成点对点偏离表草稿（无 12 条上限，避免替投标人盲目做实质性承诺）。"""
    if not star_items:
        return ""
    filtered = [
        mt for mt in star_items
        if isinstance(mt, dict)
        and (include_all_scopes or str(mt.get("scope") or "technical").lower() in ("", "technical"))
    ]
    rows_to_render = filtered if filtered else [mt for mt in star_items if isinstance(mt, dict)]
    if not rows_to_render:
        return ""

    lines = [
        "表1-1 实质性与重要条款点对点偏离响应表",
        "",
        "| 序号 | 条款号 | 招标要求 | 投标响应 | 偏离情况 | 偏离说明及佐证 | 对应页码 |",
        "| --- | --- | --- | --- | --- | --- | --- |",
    ]
    for idx, mt in enumerate(rows_to_render, start=1):
        clause = str(mt.get("clause_no") or mt.get("id") or f"条款{idx}").replace("|", "｜").strip()
        marker = str(mt.get("marker") or "").strip()
        req = str(mt.get("requirement") or "").replace("|", "｜").replace("\n", " ").strip()
        if marker and marker not in req:
            req = f"{marker}{req}"
        ev = str(mt.get("evidence_required") or "").replace("|", "｜").strip()
        resp_text = "【待补：填写我方实测指标或响应说明】"
        ev_note = f"需附佐证：【待补：{ev}】" if ev else "【待补：偏离说明及佐证材料】"
        lines.append(
            f"| {idx} | {clause} | {req} | {resp_text} | 【待确认：无偏离/正偏离】 | {ev_note} | 【待补：页码】 |"
        )
    return "\n".join(lines)


def _format_score_and_star_brief(
    score_items: list[dict] | None,
    star_items: list[dict] | None,
) -> str:
    parts: list[str] = []
    if score_items:
        lines = []
        for sp in score_items:
            if not isinstance(sp, dict):
                continue
            sp_id = str(sp.get("id") or sp.get("sp_id") or "").strip()
            item = str(sp.get("item") or sp.get("name") or "").strip()
            sc = sp.get("score", 0)
            crit = str(sp.get("full_score_criteria") or sp.get("criteria") or "").strip()
            if item:
                tag = f"[{sp_id}] " if sp_id else ""
                lines.append(f"- {tag}{item}（{sc}分）" + (f"：{crit[:120]}" if crit else ""))
        if lines:
            parts.append("【本章关联评分点（必须逐项回应）】\n" + "\n".join(lines))
    if star_items:
        lines = []
        for mt in star_items:
            if not isinstance(mt, dict):
                continue
            req_id = str(mt.get("id") or mt.get("req_id") or "").strip()
            mk = str(mt.get("marker") or "").strip()
            clause = str(mt.get("clause_no") or "").strip()
            req = str(mt.get("requirement") or "").strip()
            ev = str(mt.get("evidence_required") or "").strip()
            if req:
                tag = f"[{req_id}] " if req_id else ""
                lines.append(
                    f"- {tag}{mk}{clause} {req}" + (f"（佐证：{ev}）" if ev else "")
                )
        if lines:
            parts.append("【本章关联 ★/▲ 实质性条款（必须点对点应答）】\n" + "\n".join(lines))
    return "\n\n".join(parts)


def resolve_content_llm_params(
    llm: Any,
    mode: str,
    target_words: int = 3000,
    explicit_temperature: float | None = None,
) -> tuple[float | None, int]:
    """统一解析正文生成（流式/非流式共用）的 temperature 与 max_tokens（严格遵守 C1 温度裁定）。

    - 调用方显式传入 explicit_temperature 时优先使用；
    - 当 llm 为 AgentScopedLLM（hasattr(llm, "agent_key")）且未显式指定温度时，
      返回 temperature=None，100% 尊重用户在平台设置中配置的 Agent 温度（含 0.7）；
    - 当 llm 为裸 LLMGateway 或测试桩时，回退 MODE_TEMPERATURES[mode]。
    """
    mode_key = (mode or "A").strip().upper() or "A"
    mode_temp = MODE_TEMPERATURES.get(mode_key, 0.5)
    est_tokens = max(4096, min(16384, int(target_words * 1.8)))

    if hasattr(llm, "agent_key"):
        cfg = getattr(llm, "config", None)
        agent_max = int(getattr(cfg, "max_tokens", 8192) or 8192)
        effective_max = min(max(est_tokens, 4096), max(agent_max, 4096))
        effective_temp = float(explicit_temperature) if explicit_temperature is not None else None
        return effective_temp, effective_max

    effective_temp = float(explicit_temperature) if explicit_temperature is not None else mode_temp
    return effective_temp, min(est_tokens, 8192)


class ContentGenSkill(Skill):
    name = "content_gen"
    description = "正文生成(四模式：A知识库+大纲/B纯知识库/C纯大纲/D自由生成)，支持五类专业骨架、反空话质检、自检复核与超长章节分段生成"
    category = "generate"
    version = "3.0.0"
    triggers = ["生成", "撰写", "写内容"]

    @classmethod
    def build_messages(
        cls,
        mode: str,
        title: str,
        chapter_outline: str = "",
        tender_context: str = "",
        kb_context: str = "",
        word_count: int = 3000,
        json_output: bool = False,
        user_supplement: str = "",
        revision_instruction: str = "",
        existing_content: str = "",
        revision_history: list[str] | None = None,
        chapter_type: str | None = None,
        score_items: list[dict] | None = None,
        star_items: list[dict] | None = None,
        include_selfcheck: bool = False,
        company_context: str = "",
        is_dark_bid: bool = False,
    ) -> list[dict]:
        """按 UI 四模式语义构建对话消息（流式/非流式共用）。

        A=知识库+大纲（知识库作可选增强，缺失不报错）
        B=纯知识库（依赖 kb_context，缺失由调用方拦截）
        C=纯大纲（依据大纲展开，同时注入本章关联评分点与★条款）
        D=自由生成（凭专业经验撰写，同时注入本章关联评分点与★条款）
        json_output=True 时要求模型返回 JSON（非流式 collect_json 路径）。
        """
        word = int(word_count or 3000)
        illustration_rule = "在适当位置标注[插图位置]以便后续插入配图。"

        if tender_context and "[[P:" in tender_context:
            from core.doc_engine.parsers.pdf_parser import strip_page_anchors

            tender_context = strip_page_anchors(tender_context)

        # 解析章节类型骨架
        outline_node: dict | None = None
        if isinstance(chapter_outline, str) and chapter_outline.strip().startswith("{"):
            try:
                parsed_node = json.loads(chapter_outline)
                if isinstance(parsed_node, dict):
                    outline_node = parsed_node
            except Exception:
                outline_node = None
        resolved_type = chapter_type if chapter_type in SECTION_SKELETONS else classify_chapter_type(title, outline_node)
        skeleton_prompt = SECTION_SKELETONS[resolved_type]["prompt"]

        anti_fluff_rule = (
            "【反空话与量化硬约束】严禁使用空洞套话（如："
            + "、".join(BANNED_PHRASES[:8])
            + "）；每个二级小节必须至少包含 1 处具体量化数字、时限指标、国家/行业标准号（如 GB/T、ISO）或明确责任岗位；"
            "缺乏真实企业素材的数值、证书号、业绩信息一律填写「【待补：具体项】」，严禁编造。"
        )

        brief_items_block = _format_score_and_star_brief(score_items, star_items)

        if mode == "A":
            system = (
                f'你是标书撰写专家。请撰写"{title}"章节。'
                f"内容必须针对本项目，逐点回应招标要求上下文中的具体参数指标、★/▲ 强制性与重要条款及本章对应的评分细则得分点，"
                f"必要时主动使用标准 Markdown 表格列出技术参数响应表或评分要点对照表，确保不遗漏任何实质性条款与得分抓手；"
                f"不得使用空洞的通用模板套话，字数约{word}字。"
                + ("有知识库参考资料时，优先引用其中的具体数据、案例与经验。" if kb_context else "")
                + "\n"
                + skeleton_prompt
                + "\n"
                + anti_fluff_rule
                + "\n"
                + illustration_rule
                + FORMAT_RULES
            )
            user_parts = []
            if chapter_outline:
                user_parts.append(f"本章节大纲：\n{chapter_outline}")
            if tender_context:
                user_parts.append(f"招标要求与评分细则上下文：\n{tender_context[:10000]}")
            if brief_items_block and (not tender_context or "SP-" not in tender_context):
                user_parts.append(brief_items_block)
            if kb_context:
                user_parts.append(f"知识库参考资料（优先使用）：\n{kb_context[:6000]}")
            user = "\n\n".join(user_parts)
        elif mode == "B":
            system = (
                f'你是标书撰写专家。基于提供的知识库参考资料撰写"{title}"章节，'
                f"整合改写为适合本项目的表述，不得直接复制原文，字数约{word}字。"
                + "\n"
                + skeleton_prompt
                + "\n"
                + anti_fluff_rule
                + "\n"
                + illustration_rule
                + FORMAT_RULES
            )
            user_parts = []
            if chapter_outline:
                user_parts.append(f"章节大纲（仅作结构参考）：\n{chapter_outline}")
            if brief_items_block:
                user_parts.append(brief_items_block)
            user_parts.append(f"参考材料：\n{kb_context[:6000]}")
            user = "\n\n".join(user_parts)
        elif mode == "C":
            system = (
                f'你是标书撰写专家。请严格依据给定大纲撰写"{title}"章节，'
                f"只对大纲条目做专业展开，不引入大纲之外的承诺或案例，同时确保完整回应本章关联的评分点与★条款，字数约{word}字。"
                + "\n"
                + skeleton_prompt
                + "\n"
                + anti_fluff_rule
                + "\n"
                + illustration_rule
                + FORMAT_RULES
            )
            user_parts = [f"章节大纲：\n{chapter_outline}"]
            if brief_items_block:
                user_parts.append(brief_items_block)
            elif tender_context:
                user_parts.append(f"本章关联招标要点：\n{tender_context[:4000]}")
            user = "\n\n".join(user_parts)
        elif mode == "D":
            system = (
                f'你是资深标书撰写专家。请凭专业经验自由撰写"{title}"章节，'
                f"突出专业性与说服力，并确保覆盖本章关联评分点与★条款，字数约{word}字。"
                + "\n"
                + skeleton_prompt
                + "\n"
                + anti_fluff_rule
                + "\n"
                + illustration_rule
                + FORMAT_RULES
            )
            user_parts = [f"章节标题：{title}"]
            if brief_items_block:
                user_parts.append(brief_items_block)
            elif tender_context:
                user_parts.append(f"本章关联招标要点：\n{tender_context[:3000]}")
            user = "\n\n".join(user_parts)
        else:
            raise ValueError(f"未知模式: {mode}（可选 A/B/C/D）")

        sup = (user_supplement or "").strip()
        rev = (revision_instruction or "").strip()
        existing = (existing_content or "").strip()
        history_list: list[str] = []
        seen_history: set[str] = set()
        for item in revision_history or []:
            if item is None:
                continue
            cleaned = str(item).strip()
            if not cleaned or (rev and cleaned == rev) or cleaned in seen_history:
                continue
            seen_history.add(cleaned)
            history_list.append(cleaned)
        extra_user_parts: list[str] = []

        if sup:
            system += (
                "用户已提供本章补充素材与特定要求，必须优先将其中的具体事实、技术参数、设备与团队配置、"
                "企业优势及量化履约承诺自然融入章节正文中，确保内容真实贴合、不遗漏重点。"
            )
            extra_user_parts.append(f"本章用户补充素材与特定要求（优先融入正文）：\n{sup[:6000]}")

        if history_list:
            history_block = "\n".join(
                f"{i + 1}. {item}" for i, item in enumerate(history_list[-12:])
            )
            if rev:
                system += (
                    "本章此前已历经多轮修改，请在严格落实「本轮最新修改建议」的同时，持续遵守「历次已确认的修改要求与风格约束」"
                    "（若本轮最新建议与某条历史约束直接冲突，以本轮最新建议为准；其余历史约束必须继续保持，严禁改了新要求却回退冲掉旧约束）。"
                )
                extra_user_parts.append(
                    "本章历次已生效的修改要求与约束（请持续保持遵守，与本轮冲突处以本轮为准）：\n"
                    + history_block
                )
            else:
                system += "本章存在用户此前设定的修改要求与约束，撰写时请一并严格遵守。"
                extra_user_parts.append(
                    "本章已生效的写作与修改约束（请严格遵守）：\n" + history_block
                )

        if rev:
            if existing:
                system += (
                    "本次为基于当前章节已有正文的定向改写与精修任务：请严格按照用户的修改/重写建议逐条落实每一项改动，"
                    "同时保留原稿中真实有效的项目特定事实、关键参数与标准表格，输出完整、连贯、可直接入标的章节正文。"
                )
                extra_user_parts.append(
                    f"当前章节已有正文（请在此基础上按修改意见重写完整章节）：\n{existing[:12000]}"
                )
                extra_user_parts.append(f"用户修改/重写建议（必须严格落实）：\n{rev[:4000]}")
            else:
                system += "用户给出了明确的写作要求与建议，必须严格逐条落实并在正文中充分体现。"
                extra_user_parts.append(f"用户写作要求与建议（必须严格落实）：\n{rev[:4000]}")

        if extra_user_parts:
            user = "\n\n".join(([user] if user else []) + extra_user_parts)

        # 企业档案占位符规则与技术标暗标隔离（严格确保暗标绝不注入任何企业公开档案）
        if is_dark_bid:
            system += "\n" + DARK_BID_WRITING_RULES
        else:
            clean_company_ctx = (company_context or "").strip()
            if resolved_type in ("business", "form") or clean_company_ctx:
                system += "\n" + PLACEHOLDER_WRITING_RULES
            if clean_company_ctx:
                user = "\n\n".join(
                    p for p in (user, clean_company_ctx[:3500]) if p
                )

        if json_output:
            system += (
                ' 返回JSON: {"content": "章节正文内容", "word_count": 实际字数, '
                '"illustration_suggestions": ["建议配图1描述", "建议配图2描述"], '
                '"selfcheck": {"covered_score_items": [{"id": "SP-001", "section": "对应小节"}], '
                '"missing_items": [], "star_responses": [{"id": "TP-001", "deviation": "无偏离"}], '
                '"placeholders": []}}'
            )
        elif include_selfcheck and (score_items or star_items):
            system += (
                f"\n正文全部撰写完成后，在最后另起一行追加自检标记 `{SELFCHECK_DELIMITER}` 并紧跟单行 JSON："
                '{"covered_score_items":[{"id":"SP-001","section":"小节名"}],'
                '"missing_items":[],"star_responses":[{"id":"TP-001","deviation":"无偏离"}],"placeholders":[]}。'
            )

        return [
            {"role": "system", "content": system},
            {"role": "user", "content": user},
        ]

    @staticmethod
    def _select_subsection_items(
        sub_title: str,
        sub_outline: str,
        items: list[dict] | None,
        *,
        max_items: int = 4,
    ) -> list[dict]:
        """按子节标题与大纲关键词筛选该子节最相关的评分点或 ★ 条款，避免每节全量重复注入。"""
        if not items:
            return []
        if len(items) <= 2:
            return list(items)
        from services.check.skills._passage_matcher import extract_query_keywords

        kws = extract_query_keywords([sub_title, sub_outline[:300]], max_keywords=16)
        scored: list[tuple[int, dict]] = []
        for it in items:
            if not isinstance(it, dict):
                continue
            hay = " ".join(
                str(it.get(k) or "")
                for k in ("item", "name", "module", "requirement", "full_score_criteria", "suggested_section")
            ).lower()
            hits = sum(1 for kw in kws if kw.lower() in hay)
            if sub_title and sub_title.lower() in hay:
                hits += 5
            scored.append((hits, it))
        matched = [x for x in scored if x[0] > 0]
        matched.sort(key=lambda x: -x[0])
        if matched:
            return [x[1] for x in matched[:max_items]]
        return list(items[: min(2, max_items)])

    async def generate_by_sections(
        self,
        ctx: SkillContext,
        *,
        mode: str,
        chapter_title: str,
        children: list[dict],
        chapter_type: str,
        tender_context: str = "",
        kb_context: str = "",
        score_items: list[dict] | None = None,
        star_items: list[dict] | None = None,
        user_supplement: str = "",
        revision_instruction: str = "",
        revision_history: list[str] | None = None,
        per_section_words: int = 1600,
        company_context: str = "",
        is_dark_bid: bool = False,
    ) -> dict[str, Any]:
        """超长章节按二级子节点逐节分段生成，按子节相关性分配评分项并传入已写摘要。"""
        cn_nums = ("一", "二", "三", "四", "五", "六", "七", "八", "九", "十", "十一", "十二")
        section_texts: list[str] = []
        written_summaries: list[str] = []
        temperature, max_tokens = resolve_content_llm_params(
            ctx.llm, mode, per_section_words, ctx.parameters.get("temperature")
        )
        section_tender_ctx = (tender_context or "")[:4000]

        for idx, child in enumerate(children):
            if not isinstance(child, dict):
                continue
            sub_title = str(child.get("title") or f"小节{idx + 1}").strip()
            sub_outline = json.dumps(child, ensure_ascii=False)
            sub_scores = self._select_subsection_items(sub_title, sub_outline, score_items, max_items=4)
            sub_stars = self._select_subsection_items(sub_title, sub_outline, star_items, max_items=6)
            prev_summary = (
                "已撰写前序小节摘要（请保持衔接且不要重复）：\n" + "\n".join(written_summaries[-4:])
                if written_summaries
                else ""
            )
            combined_sup = "\n\n".join(p for p in (user_supplement, prev_summary) if p)
            msgs = self.build_messages(
                mode=mode,
                title=f"{chapter_title} - {sub_title}",
                chapter_outline=sub_outline,
                tender_context=section_tender_ctx,
                kb_context=kb_context,
                word_count=per_section_words,
                json_output=True,
                user_supplement=combined_sup,
                revision_instruction=revision_instruction,
                revision_history=revision_history,
                chapter_type=chapter_type,
                score_items=sub_scores,
                star_items=sub_stars,
                company_context=company_context,
                is_dark_bid=is_dark_bid,
            )
            call_kwargs: dict[str, Any] = {"messages": msgs, "max_tokens": max_tokens}
            if temperature is not None:
                call_kwargs["temperature"] = temperature
            res = await ctx.llm.collect_json(**call_kwargs)
            body = ""
            if isinstance(res, dict):
                body = str(res.get("content") or "").strip()
            elif isinstance(res, str):
                body = res.strip()
            body, _ = extract_selfcheck_block(body)
            if not body:
                continue
            prefix = cn_nums[idx] if idx < len(cn_nums) else str(idx + 1)
            if not body.startswith(f"{prefix}、") and not body.startswith(sub_title):
                section_texts.append(f"{prefix}、{sub_title}\n{body}")
            else:
                section_texts.append(body)
            compact_summary = re.sub(r"\s+", " ", body)[:140]
            written_summaries.append(f"- {sub_title}: {compact_summary}")

        full_content = "\n\n".join(section_texts)
        return {
            "content": full_content,
            "word_count": len(full_content.strip()),
            "sectioned": True,
            "section_count": len(section_texts),
            "illustration_suggestions": [],
        }

    async def execute(self, ctx: SkillContext) -> SkillResult:
        mode = str(ctx.parameters.get("mode", "A")).strip().upper() or "A"
        chapter_title = ctx.parameters.get("chapter_title", "")
        chapter_outline = ctx.parameters.get("chapter_outline", "")
        tender_context = ctx.parameters.get("tender_context", "")
        chapter_type_param = ctx.parameters.get("chapter_type")
        score_items = ctx.parameters.get("score_items")
        star_items = ctx.parameters.get("star_items") or ctx.parameters.get("mandatory_requirements")
        if not isinstance(score_items, list):
            score_items = []
        if not isinstance(star_items, list):
            star_items = []

        # 解析章节节点与目标字数
        outline_node: dict | None = None
        if isinstance(chapter_outline, dict):
            outline_node = chapter_outline
            chapter_outline = json.dumps(chapter_outline, ensure_ascii=False)
        elif isinstance(chapter_outline, str) and chapter_outline.strip().startswith("{"):
            try:
                parsed_n = json.loads(chapter_outline)
                if isinstance(parsed_n, dict):
                    outline_node = parsed_n
            except Exception:
                outline_node = None

        resolved_type = (
            str(chapter_type_param).strip().lower()
            if chapter_type_param and str(chapter_type_param).strip().lower() in SECTION_SKELETONS
            else classify_chapter_type(chapter_title, outline_node)
        )
        raw_wc = ctx.parameters.get("word_count")
        word_count_target = (
            int(raw_wc)
            if raw_wc is not None and int(raw_wc) > 0
            else estimate_chapter_target_words(chapter_title, outline_node, resolved_type)
        )

        user_supplement = str(
            ctx.parameters.get("user_supplement")
            if ctx.parameters.get("user_supplement") is not None
            else (ctx.parameters.get("supplement") or "")
        )
        revision_instruction = str(ctx.parameters.get("revision_instruction") or "")
        existing_content = str(ctx.parameters.get("existing_content") or "")
        raw_revision_history = ctx.parameters.get("revision_history")
        revision_history = (
            list(raw_revision_history)
            if isinstance(raw_revision_history, (list, tuple))
            else None
        )
        enable_illustration = ctx.parameters.get("enable_illustration", False)
        raw_provider = str(ctx.parameters.get("illustration_provider", "") or "").strip()
        illustration_provider = "" if raw_provider.lower() == "default" else raw_provider
        illustration_model = str(ctx.parameters.get("illustration_model", "") or "").strip()
        illustration_size = ctx.parameters.get("illustration_size", "landscape_16_9")
        remove_watermark = bool(ctx.parameters.get("remove_watermark", True))
        company_context = str(ctx.parameters.get("company_context") or "")
        is_dark_bid = bool(ctx.parameters.get("is_dark_bid", False))

        # 偏离表章节：若有全量 star_items 且未传修改重写指令，可确定性生成完整点对点偏离表（无 12 条上限）
        if (
            resolved_type == "deviation"
            and star_items
            and not revision_instruction.strip()
            and ctx.parameters.get("deterministic_deviation", False)
        ):
            table_md = build_deviation_table_markdown(star_items)
            lint_res = lint_bid_text(table_md)
            selfcheck_res = verify_chapter_selfcheck(
                table_md, score_items=score_items, star_items=star_items
            )
            return SkillResult(
                success=True,
                data={
                    "content": table_md,
                    "word_count": len(table_md.strip()),
                    "chapter_type": resolved_type,
                    "lint": lint_res,
                    "selfcheck": selfcheck_res,
                    "illustration_suggestions": [],
                },
            )

        # A/B 模式接通知识库：调用方未显式注入 kb_context 时全局检索兜底
        kb_context = ctx.parameters.get("kb_context", "") or ""
        if mode in ("A", "B") and not kb_context:
            from services.generate.skills.knowledge_assist_skill import (
                format_kb_context,
                search_all_knowledge,
            )

            query = f"{chapter_title} {str(chapter_outline)[:500]}".strip()
            kb_context = format_kb_context(await search_all_knowledge(query, top_k=5))

        if mode == "B" and not kb_context:
            return SkillResult(success=False, error=NO_KB_ERROR)

        # 超长章节（目标字数 > 5500 且存在 >=3 个二级子节点且非重写模式）自动分段生成
        children = (
            [c for c in (outline_node.get("children") or []) if isinstance(c, dict)]
            if isinstance(outline_node, dict)
            else []
        )
        if (
            word_count_target > 5500
            and len(children) >= 3
            and not revision_instruction.strip()
            and ctx.parameters.get("allow_sectioned", True)
        ):
            per_sec = max(1200, word_count_target // len(children))
            result = await self.generate_by_sections(
                ctx,
                mode=mode,
                chapter_title=chapter_title,
                children=children,
                chapter_type=resolved_type,
                tender_context=tender_context,
                kb_context=kb_context,
                score_items=score_items,
                star_items=star_items,
                user_supplement=user_supplement,
                revision_instruction=revision_instruction,
                revision_history=revision_history,
                per_section_words=per_sec,
                company_context=company_context,
                is_dark_bid=is_dark_bid,
            )
        else:
            try:
                messages = self.build_messages(
                    mode,
                    chapter_title,
                    chapter_outline,
                    tender_context,
                    kb_context,
                    word_count_target,
                    json_output=True,
                    user_supplement=user_supplement,
                    revision_instruction=revision_instruction,
                    existing_content=existing_content,
                    revision_history=revision_history,
                    chapter_type=resolved_type,
                    score_items=score_items,
                    star_items=star_items,
                    company_context=company_context,
                    is_dark_bid=is_dark_bid,
                )
            except ValueError as e:
                return SkillResult(success=False, error=str(e))

            temperature, max_tokens = resolve_content_llm_params(
                ctx.llm, mode, word_count_target, ctx.parameters.get("temperature")
            )
            call_kwargs: dict[str, Any] = {"messages": messages, "max_tokens": max_tokens}
            if temperature is not None:
                call_kwargs["temperature"] = temperature
            result = await ctx.llm.collect_json(**call_kwargs)

        if not isinstance(result, dict):
            return SkillResult(success=False, error=f"模型返回格式异常: {result!r:.200}")

        raw_body = str(result.get("content") or "")
        clean_body, inline_sc = extract_selfcheck_block(raw_body)
        model_sc = result.get("selfcheck") if isinstance(result.get("selfcheck"), dict) else inline_sc

        result = dict(result)
        result["content"] = clean_body
        result["word_count"] = len(clean_body.strip())
        result["chapter_type"] = resolved_type
        result["lint"] = lint_bid_text(clean_body)
        if score_items or star_items or model_sc:
            result["selfcheck"] = verify_chapter_selfcheck(
                clean_body,
                score_items=score_items,
                star_items=star_items,
                model_selfcheck=model_sc,
            )

        if enable_illustration and chapter_title:
            return await self._add_illustration(
                SkillResult(success=True, data=result), ctx, chapter_title,
                illustration_provider, illustration_size,
                model=illustration_model,
                remove_watermark=remove_watermark,
            )
        return SkillResult(success=True, data=result)

    async def _add_illustration(
        self,
        content_result: SkillResult,
        ctx: SkillContext,
        chapter_title: str,
        provider: str,
        image_size: str,
        model: str = "",
        remove_watermark: bool = True,
    ) -> SkillResult:
        try:
            from services.generate.skills.ai_image_skill import AiImageSkill

            normalized_provider = (
                "" if (provider or "").strip().lower() in ("", "default") else provider.strip()
            )
            image_params: dict[str, object] = {
                "prompt": f"Professional illustration for bidding document section: {chapter_title}",
                "provider_id": normalized_provider,
                "provider": normalized_provider,
                "image_size": image_size,
                "remove_watermark": remove_watermark,
                "chapter_title": chapter_title,
                "style_hint": "professional,business,technical,clean,diagram",
            }
            if (model or "").strip():
                image_params["model"] = model.strip()

            image_skill = AiImageSkill()
            image_ctx = SkillContext(
                project_id=ctx.project_id,
                db=ctx.db,
                llm=ctx.llm,
                parameters=image_params,
            )
            image_result = await image_skill.safe_execute(image_ctx)

            if image_result.success and image_result.data:
                if not content_result.data:
                    content_result.data = {}
                content_result.data["illustration"] = {
                    "image_url": image_result.data.get("image_url", ""),
                    "base64": image_result.data.get("base64", ""),
                    "provider": image_result.data.get("provider", ""),
                    "provider_id": image_result.data.get("provider_id", ""),
                    "provider_name": image_result.data.get("provider_name", ""),
                    "model": image_result.data.get("model", ""),
                    "image_protocol": image_result.data.get("image_protocol", ""),
                    "watermark_removed": image_result.data.get("watermark_removed", False),
                    "prompt": image_result.data.get("prompt", ""),
                }
            else:
                logger.info(f"Illustration generation skipped for '{chapter_title}': {image_result.error}")
                if not content_result.data:
                    content_result.data = {}
                content_result.data["illustration"] = None

        except Exception as e:
            logger.warning(f"Illustration generation failed for '{chapter_title}': {e}")
            if not content_result.data:
                content_result.data = {}
            content_result.data["illustration"] = None

        return content_result
