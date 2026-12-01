"""招投标公告多级正则结构化提取引擎。

融合 tender-master 的规则提取设计并适配 BidMaster-Pro：
1. 6 级预算/控制价漏斗提取 + 万元数值折算
2. 50 字符邻近窗口多联系人防错配组合提取
3. 投标/响应/开标/报名截止时间多句式覆盖（兼容中文年月日与 YYYY-MM-DD）
4. 采购人、代理机构、采购方式、项目编号、中标人与中标金额提取
5. 公告类型自动归类、34 省级行政区及重点城市地区识别、相对日期归一化与时间窗口判定
"""
from __future__ import annotations

import datetime
import re
from typing import Any

from services.news.html_cleaner import clean_inline_text, clean_masked_field, strip_page_noise
from services.news.identity import content_id as compute_content_id

# 6 级预算金额优先级漏斗
_BUDGET_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    (
        "预算金额",
        re.compile(r"(预算金额|预算总金额|项目预算|采购预算|本期预算)[^\d\n]{0,25}?([\d,]+(?:\.\d+)?)\s*(亿元|万元|亿|万|元)"),
    ),
    (
        "最高限价",
        re.compile(
            r"(最高限价|最高限制单价|最高单价限价|招标控制价|投标限价|最高投标限价|限价)[^\d\n]{0,25}?([\d,]+(?:\.\d+)?)\s*(亿元|万元|亿|万|元)"
        ),
    ),
    (
        "采购控制价",
        re.compile(r"(采购控制价|控制价)[^\d\n]{0,25}?([\d,]+(?:\.\d+)?)\s*(亿元|万元|亿|万|元)"),
    ),
    (
        "估算/概算价",
        re.compile(r"(合同估算价|估算价|项目概算|概算金额|项目总投资|项目投资)[^\d\n]{0,25}?([\d,]+(?:\.\d+)?)\s*(亿元|万元|亿|万|元)"),
    ),
    (
        "资金来源",
        re.compile(r"(资金来源|出资比例)[^\d\n]{0,25}?([\d,]+(?:\.\d+)?)\s*(亿元|万元|亿|万|元)"),
    ),
    (
        "通用金额",
        re.compile(r"(采购金额|标的金额|单价|金额|价格)[^\d\n]{0,15}?([\d,]+(?:\.\d+)?)\s*(亿元|万元|亿|万|元)"),
    ),
)

_DATE_TOKEN = (
    r"(\d{4}(?:年|[-/.])\d{1,2}(?:月|[-/.])\d{1,2}日?"
    r"(?:\s*\d{1,2}(?:[:：]\d{1,2}(?:[:：]\d{1,2})?|时(?:\d{1,2}分?)?))?)"
)

_END_TIME_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(rf"(?:递交|提交)[^\n]{{0,20}}?(?:截止时间|结束时间|截止)[^\d\n]{{0,12}}?{_DATE_TOKEN}"),
    re.compile(rf"(?:投标|响应|报价|比选|申请文件|应答)[^\n]{{0,20}}?(?:截止时间|结束时间|截止)[^\d\n]{{0,12}}?{_DATE_TOKEN}"),
    re.compile(rf"(?:开标时间|开启时间|开标|唱价时间)[^\d\n]{{0,12}}?{_DATE_TOKEN}"),
    re.compile(rf"(?:报名|获取[^\n]{{0,8}}文件)[^\n]{{0,16}}?(?:截止时间|结束时间|截止)[^\d\n]{{0,12}}?{_DATE_TOKEN}"),
    re.compile(rf"{_DATE_TOKEN}[^\n]{{0,10}}?(?:前递交|截止)"),
)

# 50 字符邻近窗口防错配组合提取（跨行兼容且避免跨越到下一个联系人标签）
_CONTACT_LABEL_PREFIX = (
    r"(?:项目联系人|采购人联系人|代理机构联系人|联[ \t]*系[ \t]*人|负责人|联系方式|技术咨询|商务咨询|异议联系人)"
)
_CONTACT_COMBO_RE = re.compile(
    r"(项目联系人|采购人联系人|代理机构联系人|联[ \t]*系[ \t]*人|负责人|联系方式|技术咨询|商务咨询|异议联系人)"
    r"[ \t]*[：:][ \t]*([\u4e00-\u9fa5]{2,5}(?:先生|女士|老师|工)?)"
    r"(?:(?!" + _CONTACT_LABEL_PREFIX + r"[ \t]*[：:]).){0,50}?"
    r"(联[ \t]*系[ \t]*电[ \t]*话|电[ \t]*话|手[ \t]*机|办公电话|座机)[ \t]*[：:][ \t]*([0-9(（][0-9\-()（） \t]{5,20}\d)",
    re.DOTALL,
)
_CONTACT_NAME_RE = re.compile(
    r"(项目联系人|采购人联系人|代理机构联系人|联[ \t]*系[ \t]*人|负责人|技术咨询|商务咨询|异议联系人)"
    r"[ \t]*[：:][ \t]*([\u4e00-\u9fa5]{2,5}(?:先生|女士|老师|工)?)"
)
_CONTACT_PHONE_RE = re.compile(
    r"(联[ \t]*系[ \t]*电[ \t]*话|电[ \t]*话|手[ \t]*机|办公电话|座机|联[ \t]*系[ \t]*方[ \t]*式)"
    r"[ \t]*[：:][ \t]*([0-9(（][0-9\-()（） \t]{5,20}\d)"
)

_AREA_KEYWORDS: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("北京", ("北京", "海淀", "朝阳", "西城", "东城", "顺义", "丰台", "通州", "昌平", "大兴", "房山", "石景山", "亦庄", "经开区")),
    ("天津", ("天津",)),
    ("上海", ("上海",)),
    ("重庆", ("重庆",)),
    ("广东", ("广东", "广州", "深圳", "佛山", "东莞", "珠海", "惠州", "中山", "江门", "湛江", "汕头")),
    ("江苏", ("江苏", "南京", "苏州", "无锡", "常州", "南通", "徐州", "扬州", "盐城", "泰州")),
    ("浙江", ("浙江", "杭州", "宁波", "温州", "嘉兴", "湖州", "绍兴", "金华", "台州")),
    ("山东", ("山东", "济南", "青岛", "烟台", "潍坊", "临沂", "淄博", "济宁", "威海")),
    ("四川", ("四川", "成都", "绵阳", "德阳", "宜宾", "泸州", "南充")),
    ("湖北", ("湖北", "武汉", "宜昌", "襄阳", "荆州", "黄石")),
    ("湖南", ("湖南", "长沙", "株洲", "湘潭", "衡阳", "岳阳")),
    ("河南", ("河南", "郑州", "洛阳", "南阳", "新乡", "许昌")),
    ("河北", ("河北", "石家庄", "雄安", "唐山", "保定", "邯郸", "沧州")),
    ("福建", ("福建", "福州", "厦门", "泉州", "漳州", "莆田")),
    ("安徽", ("安徽", "合肥", "淮南", "芜湖", "蚌埠", "马鞍山", "安庆")),
    ("江西", ("江西", "南昌", "赣州", "九江", "上饶")),
    ("陕西", ("陕西", "西安", "榆林", "宝鸡", "咸阳", "延安")),
    ("山西", ("山西", "太原", "大同", "长治", "晋城")),
    ("辽宁", ("辽宁", "沈阳", "大连", "鞍山", "锦州")),
    ("吉林", ("吉林", "长春", "延边")),
    ("黑龙江", ("黑龙江", "哈尔滨", "大庆", "齐齐哈尔")),
    ("广西", ("广西", "南宁", "柳州", "桂林", "北海")),
    ("云南", ("云南", "昆明", "曲靖", "大理", "红河")),
    ("贵州", ("贵州", "贵阳", "遵义", "六盘水")),
    ("海南", ("海南", "海口", "三亚", "儋州")),
    ("内蒙古", ("内蒙古", "呼和浩特", "包头", "鄂尔多斯", "赤峰")),
    ("甘肃", ("甘肃", "兰州", "酒泉", "庆阳", "天水")),
    ("青海", ("青海", "西宁", "海西")),
    ("宁夏", ("宁夏", "银川", "石嘴山", "吴忠")),
    ("新疆", ("新疆", "乌鲁木齐", "喀什", "伊犁", "克拉玛依", "兵团")),
    ("西藏", ("西藏", "拉萨", "林芝", "日喀则")),
    ("香港", ("香港",)),
    ("澳门", ("澳门",)),
    ("台湾", ("台湾",)),
)

SPAN_CHOICES: tuple[tuple[str, str, int], ...] = (
    ("1h", "最近 1 小时", 1),
    ("3h", "最近 3 小时", 3),
    ("1d", "最近 1 天", 24),
    ("3d", "最近 3 天", 72),
    ("7d", "最近 7 天", 24 * 7),
    ("14d", "最近 14 天", 24 * 14),
    ("30d", "最近 30 天", 24 * 30),
)
_SPAN_MAP = {code: (label, hours) for code, label, hours in SPAN_CHOICES}
_CLOCK_RE = re.compile(r"\d{1,2}:\d{2}")


def _to_wan(amount_str: str, unit: str) -> float | None:
    """将金额字符串与单位统一换算为『万元』数值。"""
    try:
        val = float(amount_str.replace(",", "").strip())
    except (TypeError, ValueError):
        return None
    if val <= 0:
        return None
    if unit in ("亿元", "亿"):
        return round(val * 10000.0, 4)
    if unit in ("万元", "万"):
        return round(val, 4)
    if unit == "元":
        return round(val / 10000.0, 4)
    return None


def extract_budget(content: str | None) -> tuple[str | None, str | None]:
    """按 6 级优先级提取预算/控制价原文及命中的预算标签。"""
    text = content or ""
    for _level_name, pattern in _BUDGET_PATTERNS:
        match = pattern.search(text)
        if match:
            raw_phrase = " ".join(match.group(0).split())
            matched_label = match.group(1)
            return raw_phrase, matched_label
    return None, None


def extract_budget_detail(content: str | None) -> dict[str, Any]:
    """返回预算原文、命中词、标准化展示文案及折合万元浮点数。"""
    text = content or ""
    for level_name, pattern in _BUDGET_PATTERNS:
        match = pattern.search(text)
        if match:
            raw_phrase = " ".join(match.group(0).split())
            matched_label = match.group(1)
            num_str = match.group(2)
            unit = match.group(3)
            display_unit = unit if unit.endswith("元") else f"{unit}元"
            return {
                "budget": f"{num_str}{display_unit}",
                "budget_raw": raw_phrase,
                "budget_label": matched_label,
                "budget_level": level_name,
                "budget_wan": _to_wan(num_str, unit),
            }
    return {
        "budget": None,
        "budget_raw": None,
        "budget_label": None,
        "budget_level": None,
        "budget_wan": None,
    }


def extract_end_time(content: str | None) -> str | None:
    """提取投标/响应/报名截止或开标时间。"""
    text = content or ""
    for pattern in _END_TIME_PATTERNS:
        match = pattern.search(text)
        if match:
            val = match.group(1).strip()
            if val:
                return " ".join(val.split())
    return None


def extract_contacts(content: str | None) -> list[dict[str, str]]:
    """50 字符邻近窗口组合提取联系人与电话，避免采购人与代理机构号码错配。"""
    text = content or ""
    contacts: list[dict[str, str]] = []
    seen: set[tuple[str, str]] = set()

    for match in _CONTACT_COMBO_RE.finditer(text):
        role = re.sub(r"\s+", "", match.group(1))
        name = match.group(2).strip()
        phone = re.sub(r"\s+", "", match.group(4).strip())
        key = (name, phone)
        if key not in seen:
            seen.add(key)
            contacts.append({"name": name, "phone": phone, "role": role})

    if contacts:
        return contacts

    name_match = _CONTACT_NAME_RE.search(text)
    phone_match = _CONTACT_PHONE_RE.search(text)
    fallback: dict[str, str] = {}
    if name_match:
        fallback["role"] = re.sub(r"\s+", "", name_match.group(1))
        fallback["name"] = name_match.group(2).strip()
    if phone_match:
        fallback["phone"] = re.sub(r"\s+", "", phone_match.group(2).strip())
    if fallback:
        contacts.append(fallback)
    return contacts


def _value_after(patterns: list[str], content: str | None, max_len: int = 80) -> str | None:
    text = content or ""
    for pat in patterns:
        match = re.search(pat, text)
        if not match:
            continue
        raw_val = match.group(2).strip()
        # 截断换行、表格竖线或句末分号
        value = re.split(r"[\r\n|｜；;]", raw_val)[0].strip()
        value = re.sub(r"\s+(?:地址|联系|电话|邮编).*$", "", value).strip()
        if len(value) > max_len:
            value = value[:max_len]
        if value and value not in ("-", "—", "无", "详见公告"):
            return value
    return None


def purchaser_from_title(title: str | None) -> str | None:
    match = re.search(r"[【\[]([^】\]]{2,40})[】\]]", title or "")
    if match:
        candidate = match.group(1).strip()
        if not any(tag in candidate for tag in ("招标", "采购", "公告", "公示", "更正", "变更", "流标")):
            return candidate
    return None


def extract_purchaser(content: str | None, title: str | None = None) -> str | None:
    found = _value_after(
        [
            r"(采购人名称|招标人名称|采购单位名称|招标单位名称)\s*[：:]\s*(.+)",
            r"(采购人|采购单位|招标人|招标单位|需求单位|业主单位|建设单位|发包人|项目业主|招商人)\s*[：:]\s*(.+)",
        ],
        content,
    )
    return found or purchaser_from_title(title)


def extract_agent(content: str | None) -> str | None:
    return _value_after(
        [
            r"(采购代理机构名称|招标代理机构名称|代理机构名称)\s*[：:]\s*(.+)",
            r"(代理机构|招标代理机构|采购代理机构|招标代理|采购代理|代理单位|招标服务单位|比选代理机构)\s*[：:]\s*(.+)",
        ],
        content,
    )


def extract_purchase_method(content: str | None) -> str | None:
    return _value_after(
        [
            r"(采购方式|招标方式|交易方式|选取方式|运作方式)\s*[：:]\s*(.+)",
            r"(项目类型)\s*[：:]\s*(.+)",
        ],
        content,
        max_len=40,
    )


def extract_project_code(content: str | None) -> str | None:
    found = _value_after(
        [
            r"(项目编号|招标编号|采购编号|采购项目编号|标段编号|寻源编号)\s*[：:]\s*([A-Za-z0-9\-_/（）()\[\]【】]{4,60})",
        ],
        content,
        max_len=60,
    )
    if not found:
        return None
    bracket_pairs = (("】", "【"), ("]", "["), ("）", "（"), (")", "("))
    changed = True
    while changed and found:
        changed = False
        for close_ch, open_ch in bracket_pairs:
            if found.endswith(close_ch) and found.count(close_ch) > found.count(open_ch):
                found = found[:-1].strip()
                changed = True
    return found or None


def extract_winning(content: str | None) -> tuple[str | None, str | None]:
    bidder = _value_after(
        [
            r"(中标人名称|成交供应商名称|中标供应商名称|中标单位名称)\s*[：:]\s*(.+)",
            r"(中标人|中标单位|成交人|成交供应商|成交单位|中标供应商|第一中标候选人|预中标单位)\s*[：:]\s*(.+)",
        ],
        content,
    )
    amount = None
    match = re.search(
        r"(中标金额|中标价格|成交金额|成交价格|投标报价|中标价)[^\d\n]{0,20}?([\d,]+(?:\.\d+)?)\s*(亿元|万元|亿|万|元)",
        content or "",
    )
    if match:
        unit = match.group(3)
        display_unit = unit if unit.endswith("元") else f"{unit}元"
        amount = f"{match.group(2)}{display_unit}"
    return bidder, amount


def classify_notice(title: str | None, channel_label: str = "") -> str:
    """根据标题与栏目名称归类标讯类型。"""
    t = title or ""
    ch = channel_label or ""
    if "意见征集" in t or ch == "意见征集":
        return "意见征集"
    if "寻源" in t or ch == "寻源公告":
        return "寻源公告"
    if "流标" in t or ch == "流标公告":
        return "流标公告"
    if "废标" in t:
        return "废标公告"
    if "中止" in t or "终止" in t or "终止" in ch:
        return "中止公告"
    if any(k in t for k in ("变更", "修改", "更正", "澄清", "延期")) or any(k in ch for k in ("变更", "更正", "澄清")):
        return "更正公告"
    if "候选人" in t or "候选人" in ch:
        return "中标候选人公示"
    if "中标" in t or "成交" in t or "结果" in t:
        return "中标公示" if "公示" in t else "中标公告"
    if "资格预审" in t or "资格预审" in ch:
        return "资格预审公告"
    if "询比" in t:
        return "招标公告"
    if "结果" in ch or "中标" in ch or "成交" in ch:
        return "中标公告"
    if ch == "采购公告":
        return "采购公告"
    if "非招标" in ch:
        return "非招标公告"
    return "招标公告"


def guess_area(
    source: str | None,
    title: str | None,
    purchaser: str | None = "",
    content: str | None = "",
) -> str:
    """从标题、采购人、来源平台与正文前段推断所属省份地区。"""
    primary_blob = f"{title or ''} {purchaser or ''}"
    for province, words in _AREA_KEYWORDS:
        if any(word in primary_blob for word in words):
            return province
    if content:
        head_blob = content[:600]
        for province, words in _AREA_KEYWORDS:
            if any(word in head_blob for word in words):
                return province
    src = source or ""
    for province, words in _AREA_KEYWORDS:
        if any(word in src for word in words):
            return province
    if "南方电网" in src:
        return "南方电网覆盖区域"
    return "全国"


def extract_annex_names(content: str | None) -> list[str]:
    found = re.findall(
        r"附件\d*\s*[：:]?\s*([^\s，,；;<>\"']+\.(?:pdf|docx?|xlsx?|wps|zip|rar|7z))",
        content or "",
        flags=re.IGNORECASE,
    )
    unique: list[str] = []
    for name in found:
        if name not in unique:
            unique.append(name)
    return unique


def normalize_pub_date(raw_text: str | None, today: datetime.date | None = None) -> str:
    """将相对时间（3小时前/昨天/2天前）或各格式日期统一归一化为 YYYY-MM-DD。"""
    ref_day = today or datetime.date.today()
    text = (raw_text or "").strip()
    if not text:
        return ""
    if any(w in text for w in ("刚刚", "秒前", "分钟前", "小时前", "今日", "今天")):
        return ref_day.isoformat()
    if "昨天" in text:
        return (ref_day - datetime.timedelta(days=1)).isoformat()
    if "前天" in text:
        return (ref_day - datetime.timedelta(days=2)).isoformat()
    days_ago = re.search(r"(\d+)\s*天前", text)
    if days_ago:
        return (ref_day - datetime.timedelta(days=int(days_ago.group(1)))).isoformat()

    dt_match = re.search(r"(\d{4})[年\-/.](\d{1,2})[月\-/.](\d{1,2})", text)
    if dt_match:
        try:
            d = datetime.date(int(dt_match.group(1)), int(dt_match.group(2)), int(dt_match.group(3)))
            return d.isoformat()
        except ValueError:
            return ""
    return text[:10]


def span_hours(code: str | None, default_hours: int = 72) -> int:
    if not code:
        return default_hours
    item = _SPAN_MAP.get(code.strip().lower())
    return item[1] if item else default_hours


def window_bounds(
    hours: int = 72,
    now: datetime.datetime | None = None,
) -> tuple[datetime.datetime, datetime.datetime]:
    moment = (now or datetime.datetime.now()).replace(microsecond=0)
    start = moment - datetime.timedelta(hours=max(1, int(hours)))
    return start, moment


def _parse_moment(text: str | None) -> datetime.datetime | None:
    raw = (text or "").strip()
    if not raw:
        return None
    normalized = (
        raw[:19]
        .replace("T", " ")
        .replace("年", "-")
        .replace("月", "-")
        .replace("日", "")
        .replace("/", "-")
        .replace(".", "-")
    )
    match = re.match(r"^(\d{4})-(\d{1,2})-(\d{1,2})(?:\s+(\d{1,2}):(\d{1,2}))?", normalized)
    if not match:
        return None
    try:
        y, m, d = int(match.group(1)), int(match.group(2)), int(match.group(3))
        if match.group(4) is not None and match.group(5) is not None:
            return datetime.datetime(y, m, d, int(match.group(4)), int(match.group(5)))
        return datetime.datetime(y, m, d)
    except ValueError:
        return None


def judge_date(
    date_text: str | None,
    start: datetime.datetime,
    end: datetime.datetime,
) -> str:
    """判断列表项日期是否在采集窗口内：返回 'take' | 'skip' | 'stop'。"""
    text = (date_text or "").strip()
    moment = _parse_moment(text)
    if moment is None:
        norm = normalize_pub_date(text, end.date())
        moment = _parse_moment(norm)
    if moment is None:
        return "skip"

    if _CLOCK_RE.search(text):
        if moment < start:
            return "stop"
        if moment > end:
            return "skip"
        return "take"

    day = moment.date()
    if day < start.date():
        return "stop"
    if day > end.date():
        return "skip"
    return "take"


def build_structured_notice(
    *,
    title: str,
    url: str,
    source: str,
    source_id: str = "custom",
    biz_net: str = "综合招采",
    industry: str = "综合行业",
    channel_code: str = "",
    channel_label: str = "",
    pub_date: str = "",
    detail_text: str = "",
    file_urls: list[str] | None = None,
    project_code_hint: str = "",
    purchaser_hint: str = "",
    agency_hint: str = "",
    area_hint: str = "",
    source_region: str = "",
    purchase_method_hint: str = "",
    tender_end_time_hint: str = "",
    extra_meta: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """将原始标题/正文及列表元数据统一组装为标准结构化标讯字典。"""
    # 入库前统一清洗：标题去掉源站高亮标签与实体，正文去掉源站页面杂项与脱敏占位
    clean_t = clean_inline_text(title)
    text = strip_page_noise(detail_text)
    fingerprint = compute_content_id(clean_t)
    budget_info = extract_budget_detail(text)
    purchaser = clean_masked_field(extract_purchaser(text, clean_t) or purchaser_hint) or None
    agency = clean_masked_field(extract_agent(text) or agency_hint) or None
    method = extract_purchase_method(text) or purchase_method_hint or None
    project_code = extract_project_code(text) or project_code_hint or None
    end_time = extract_end_time(text) or tender_end_time_hint or None
    bidder, win_amount = extract_winning(text)
    contacts = extract_contacts(text)
    notice_type = classify_notice(clean_t, channel_label)
    cleaned_hint = (area_hint or "").strip()
    cleaned_region = (source_region or "").strip()
    if cleaned_hint and cleaned_hint != "全国":
        area = cleaned_hint
    else:
        guessed = guess_area(source, clean_t, purchaser, text)
        if guessed and guessed != "全国":
            area = guessed
        elif cleaned_region and cleaned_region != "全国":
            area = cleaned_region
        else:
            area = cleaned_hint or guessed or "全国"
    normalized_date = normalize_pub_date(pub_date) or datetime.date.today().isoformat()

    urls = [u for u in (file_urls or []) if u]
    annex_names = extract_annex_names(text)
    meta = dict(extra_meta or {})
    if channel_code:
        meta["channel_code"] = channel_code
    if channel_label:
        meta["channel_label"] = channel_label
    if budget_info["budget_raw"]:
        meta["budget_raw"] = budget_info["budget_raw"]
    if budget_info["budget_wan"] is not None:
        meta["budget_wan"] = budget_info["budget_wan"]
    if annex_names:
        existing_names = list(meta.get("annex_names") or [])
        for n in annex_names:
            if n not in existing_names:
                existing_names.append(n)
        meta["annex_names"] = existing_names

    return {
        "content_id": fingerprint,
        "title": clean_t[:500],
        "url": url,
        "source": source,
        "source_id": source_id,
        "biz_net": biz_net,
        "industry": industry,
        "notice_type": notice_type,
        "area": area,
        "pub_date": normalized_date,
        "project_code": project_code,
        "budget": budget_info["budget"] or budget_info["budget_raw"],
        "budget_label": budget_info["budget_label"],
        "budget_wan": budget_info["budget_wan"],
        "tender_end_time": end_time,
        "purchaser": purchaser,
        "agency": agency,
        "purchase_method": method,
        "winning_bidder": bidder,
        "winning_amount": win_amount,
        "contacts": contacts,
        "file_urls": urls,
        "has_annex": bool(urls or meta.get("annex_names")),
        "content": text,
        "extra_meta": meta,
    }
