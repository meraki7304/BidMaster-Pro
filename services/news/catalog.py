"""「六张网」领域划分与国内 16 大核心公开招投标平台源头注册表。"""
from __future__ import annotations

import datetime
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import quote


@dataclass(frozen=True)
class ChannelSpec:
    code: str
    name: str


@dataclass(frozen=True)
class NetSpec:
    id: str
    name: str
    summary: str
    source_ids: tuple[str, ...]


@dataclass(frozen=True)
class TenderSourceSpec:
    id: str
    name: str
    net_id: str
    net_name: str
    industry: str
    origin: str
    home_url: str
    channels: tuple[ChannelSpec, ...]
    # "http": 原生异步 HTTP 直采；"hybrid": HTTP 优先，复杂 SPA 列表可自动增强使用本地无头浏览器
    engine_mode: str = "http"
    supports_keyword_search: bool = False
    list_row_selector: str = ""
    detail_selectors: tuple[str, ...] = ()
    file_hints: tuple[str, ...] = (".pdf", ".doc", ".docx", ".xls", ".xlsx", ".wps", ".zip", ".rar", ".7z", "download")
    domain_aliases: tuple[str, ...] = field(default_factory=tuple)
    interval_minutes: int = 60

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "net_id": self.net_id,
            "net_name": self.net_name,
            "industry": self.industry,
            "origin": self.origin,
            "home_url": self.home_url,
            "engine_mode": self.engine_mode,
            "supports_keyword_search": self.supports_keyword_search,
            "interval_minutes": self.interval_minutes,
            "channels": [{"code": c.code, "name": c.name} for c in self.channels],
        }


NETS: tuple[NetSpec, ...] = (
    NetSpec(
        id="water",
        name="水网 / 政务采购",
        summary="中国政府采购网、全国公共资源交易平台、重庆市公共资源交易网（涵盖水利水务、生态环保及各级政务采购）",
        source_ids=("ccgp_gov", "ggzy_gov", "ccgp_chongqing"),
    ),
    NetSpec(
        id="power_grid",
        name="新型电网",
        summary="国家电网、南方电网、国家能源（国能e招）、中国华能四大电力能源核心采购平台",
        source_ids=("csg_supply", "chnenergy_bid", "sgcc_ecp", "huaneng_ec"),
    ),
    NetSpec(
        id="compute",
        name="算力网 / 金融科技",
        summary="金采网（中国金融集中采购网）算力底座、金融科技与数据中心集中采购",
        source_ids=("cfcpn_fin",),
    ),
    NetSpec(
        id="comm",
        name="新一代通信网",
        summary="中国电信阳光采购网通信工程、软件集成与网络设备公开采购",
        source_ids=("chinatelecom_sun",),
    ),
    NetSpec(
        id="urban_pipe",
        name="城市地下管网 / 石化",
        summary="中国石油、中化商务油气管网、石油化工及市政工程招标采购",
        source_ids=("sinochem_ebid", "cnpc_bid"),
    ),
    NetSpec(
        id="logistics",
        name="物流网 / 交通邮政",
        summary="国铁采购平台(95306)、中国邮政、中国国航、中国烟草货运物流与供应链采购",
        source_ids=("guotie_95306", "chinapost_11185", "airchina_pur", "tobacco_cgjy"),
    ),
    NetSpec(
        id="national",
        name="国家级综合汇总",
        summary="中国招标投标公共服务平台跨行业公开招投标汇总公告",
        source_ids=("cebpubservice",),
    ),
)

SOURCES: tuple[TenderSourceSpec, ...] = (
    # ==================== 1. 水网 / 政务采购 ====================
    TenderSourceSpec(
        id="ccgp_gov",
        name="中国政府采购网",
        net_id="water",
        net_name="水网 / 政务采购",
        industry="综合政务",
        origin="https://www.ccgp.gov.cn",
        home_url="https://search.ccgp.gov.cn/bxsearch",
        engine_mode="http",
        supports_keyword_search=True,
        list_row_selector="ul.vT-srch-result-list-bid li",
        detail_selectors=("#noticeArea", ".vF_detail_content", "div.vF_detail_main"),
        file_hints=(".pdf", ".doc", ".docx", ".xls", ".xlsx", ".zip", ".rar", ".7z", "bizdownload"),
        domain_aliases=("ccgp.gov.cn", "search.ccgp.gov.cn"),
        channels=(
            ChannelSpec("1", "公开招标"),
            ChannelSpec("10", "竞争性磋商"),
            ChannelSpec("2", "询价公告"),
            ChannelSpec("3", "竞争性谈判"),
            ChannelSpec("4", "单一来源"),
            ChannelSpec("5", "资格预审"),
            ChannelSpec("6", "邀请公告"),
            ChannelSpec("7", "中标公告"),
            ChannelSpec("11", "成交公告"),
            ChannelSpec("8", "更正公告"),
            ChannelSpec("12", "终止公告"),
            ChannelSpec("9", "其他公告"),
        ),
    ),
    TenderSourceSpec(
        id="ggzy_gov",
        name="全国公共资源交易平台",
        net_id="water",
        net_name="水网 / 政务采购",
        industry="综合政务",
        origin="https://www.ggzy.gov.cn",
        home_url="https://www.ggzy.gov.cn/deal/dealList.html",
        engine_mode="hybrid",
        supports_keyword_search=True,
        list_row_selector=".publicont",
        detail_selectors=("div#mycontent", "div.detail_content", "div.detailShow"),
        domain_aliases=("ggzy.gov.cn", "deal.ggzy.gov.cn"),
        channels=(
            ChannelSpec("02", "政府采购"),
            ChannelSpec("01", "工程建设"),
        ),
    ),
    TenderSourceSpec(
        id="ccgp_chongqing",
        name="重庆市公共资源交易网（政府采购/工程）",
        net_id="water",
        net_name="水网 / 政务采购",
        industry="综合政务",
        origin="https://www.cqggzy.com",
        home_url="https://www.cqggzy.com/trade/014005",
        engine_mode="http",
        supports_keyword_search=False,
        list_row_selector="li",
        detail_selectors=("div.detail-wrapper", "div.app-detail", "div.wrap-post", "div.notice-detail"),
        domain_aliases=("cqggzy.com", "www.cqggzy.com", "ccgp-chongqing.gov.cn"),
        interval_minutes=45,
        channels=(
            ChannelSpec("014005", "政府采购"),
            ChannelSpec("014001", "工程招投标"),
            ChannelSpec("014", "交易信息汇总"),
        ),
    ),
    # ==================== 2. 新型电网 ====================
    TenderSourceSpec(
        id="csg_supply",
        name="中国南方电网供应链统一服务平台",
        net_id="power_grid",
        net_name="新型电网",
        industry="能源电力",
        origin="https://www.bidding.csg.cn",
        home_url="https://www.bidding.csg.cn/zbgg/index.jhtml",
        engine_mode="http",
        supports_keyword_search=False,
        list_row_selector="div.List2 li",
        detail_selectors=("div.Content", "div.article-content"),
        file_hints=(".pdf", ".doc", ".docx", ".xls", ".xlsx", ".zip", ".rar", ".7z", "download", "/filesrv/"),
        domain_aliases=("bidding.csg.cn",),
        channels=(
            ChannelSpec("zbgg", "招标公告"),
            ChannelSpec("fzbgg", "非招标公告"),
            ChannelSpec("zbhxrgs", "公示公告"),
            ChannelSpec("fbgg", "流标公告"),
            ChannelSpec("yjzjgg", "意见征集"),
            ChannelSpec("xygg", "寻源公告"),
        ),
    ),
    TenderSourceSpec(
        id="chnenergy_bid",
        name="国家能源招标网（国能e招）",
        net_id="power_grid",
        net_name="新型电网",
        industry="能源电力",
        origin="https://www.chnenergybidding.com.cn",
        home_url="https://www.chnenergybidding.com.cn/bidweb/001/001002/moreinfo.html",
        engine_mode="http",
        supports_keyword_search=False,
        list_row_selector="ul.right-items li.right-item",
        detail_selectors=("div.article-info div.con", "div.article-info"),
        domain_aliases=("chnenergybidding.com.cn",),
        channels=(
            ChannelSpec("001002", "招标公告"),
            ChannelSpec("001001", "资格预审公告"),
            ChannelSpec("001003", "非招标公告"),
            ChannelSpec("001006", "中标公告"),
            ChannelSpec("001004", "变更公告"),
            ChannelSpec("001005", "候选人公示"),
            ChannelSpec("001007", "终止公告"),
        ),
    ),
    TenderSourceSpec(
        id="sgcc_ecp",
        name="国家电网新一代电子商务平台",
        net_id="power_grid",
        net_name="新型电网",
        industry="能源电力",
        origin="https://ecp.sgcc.com.cn",
        home_url="https://ecp.sgcc.com.cn/ecp2.0/portal/#/",
        engine_mode="hybrid",
        supports_keyword_search=True,
        list_row_selector="tbody tr",
        detail_selectors=("#md", "div.doc", "app-doc-spec", "app-doc-com"),
        domain_aliases=("ecp.sgcc.com.cn",),
        channels=(
            ChannelSpec("tender", "招标公告及投标邀请书"),
            ChannelSpec("purchase", "采购公告"),
            ChannelSpec("prequal", "资格预审公告"),
            ChannelSpec("candidate", "推荐中标候选人公示"),
            ChannelSpec("award", "中标（成交）结果公告"),
        ),
    ),
    TenderSourceSpec(
        id="huaneng_ec",
        name="中国华能集团电子商务平台",
        net_id="power_grid",
        net_name="新型电网",
        industry="能源电力",
        origin="https://ec.chng.com.cn",
        home_url="https://ec.chng.com.cn/channel/home/#/purchase",
        engine_mode="hybrid",
        supports_keyword_search=False,
        list_row_selector="tr.ant-table-row",
        detail_selectors=("div.content", "div.detail-content"),
        domain_aliases=("ec.chng.com.cn",),
        channels=(
            ChannelSpec("zb_zbgg", "招标专栏-招标公告"),
            ChannelSpec("zb_zgys", "招标专栏-资格预审公告"),
            ChannelSpec("zb_hxrgs", "招标专栏-候选人公示"),
            ChannelSpec("zb_zbjg", "招标专栏-中标结果公告"),
            ChannelSpec("fzb_cggg", "非招标专栏-采购公告"),
            ChannelSpec("fzb_hxrgs", "非招标专栏-候选人公示"),
            ChannelSpec("fzb_cgjg", "非招标专栏-采购结果公告"),
        ),
    ),
    # ==================== 3. 算力网 / 金融科技 ====================
    TenderSourceSpec(
        id="cfcpn_fin",
        name="金采网（中国金融集中采购网）",
        net_id="compute",
        net_name="算力网 / 金融科技",
        industry="金融采购",
        origin="http://www.cfcpn.com",
        home_url="http://www.cfcpn.com/jcw/sys/index/goUrl?url=modules/sys/login/list&column=cggg",
        engine_mode="http",
        supports_keyword_search=False,
        list_row_selector="div.cfcpn-list-main",
        detail_selectors=("#detail-new", "div.cfcpn-detail"),
        domain_aliases=("cfcpn.com",),
        channels=(
            ChannelSpec("cggg", "采购公告"),
            ChannelSpec("zjgg", "征集公告"),
            ChannelSpec("jggg", "结果公告"),
            ChannelSpec("gzgg", "更正公告"),
        ),
    ),
    # ==================== 4. 新一代通信网 ====================
    TenderSourceSpec(
        id="chinatelecom_sun",
        name="中国电信阳光采购网",
        net_id="comm",
        net_name="新一代通信网",
        industry="通信IT",
        origin="https://caigou.chinatelecom.com.cn",
        home_url="https://caigou.chinatelecom.com.cn/search",
        engine_mode="hybrid",
        supports_keyword_search=True,
        list_row_selector="tr.el-table__row",
        detail_selectors=("div.a-main", "div.main-content", "div.detail-box", "div.content"),
        domain_aliases=("caigou.chinatelecom.com.cn",),
        channels=(
            ChannelSpec("tender", "招标公告"),
            ChannelSpec("inquiry", "询比公告"),
            ChannelSpec("prequal", "资格预审公告"),
            ChannelSpec("negotiate", "谈判采购公告"),
            ChannelSpec("gov_coop", "政企合作招募公告"),
            ChannelSpec("result", "采购结果公示"),
            ChannelSpec("direct", "直接采购公示"),
            ChannelSpec("clarify", "澄清公示"),
            ChannelSpec("eval", "评价检测公告"),
            ChannelSpec("iptv", "IPTV内容合作招募公告"),
        ),
    ),
    # ==================== 5. 城市地下管网 / 石化 ====================
    TenderSourceSpec(
        id="sinochem_ebid",
        name="中化商务数字化平台（化云数智）",
        net_id="urban_pipe",
        net_name="城市地下管网 / 石化",
        industry="石油化工",
        origin="https://d.sinochemitc.com",
        home_url="https://d.sinochemitc.com/",
        engine_mode="hybrid",
        supports_keyword_search=False,
        list_row_selector="div.notice-item",
        detail_selectors=("div.content-container", "div.detail-container", "div.a-content", "div.articleMain"),
        domain_aliases=("d.sinochemitc.com", "hyszpt.com", "e.sinochemitc.com"),
        channels=(
            ChannelSpec("purchase", "采购公告"),
            ChannelSpec("change", "变更公告"),
            ChannelSpec("candidate", "候选人公告"),
            ChannelSpec("result", "中标结果公告"),
        ),
    ),
    TenderSourceSpec(
        id="cnpc_bid",
        name="中国石油电子招标投标交易平台",
        net_id="urban_pipe",
        net_name="城市地下管网 / 石化",
        industry="石油化工",
        origin="https://www.cnpcbidding.com",
        home_url="https://www.cnpcbidding.com/#/tenders",
        engine_mode="hybrid",
        supports_keyword_search=False,
        list_row_selector="div.box_data",
        detail_selectors=("div.details",),
        domain_aliases=("cnpcbidding.com",),
        channels=(
            ChannelSpec("zbgg", "招标公告"),
            ChannelSpec("zgys", "资格预审公告"),
            ChannelSpec("gk_hxr", "公开招标中标候选人公示"),
            ChannelSpec("yq_hxr", "邀请招标中标候选人通知"),
            ChannelSpec("gk_jg", "公开招标中标结果公告"),
            ChannelSpec("yq_jg", "邀请招标中标结果通知"),
        ),
    ),
    # ==================== 6. 物流网 / 交通邮政 ====================
    TenderSourceSpec(
        id="guotie_95306",
        name="国铁采购平台（95306）",
        net_id="logistics",
        net_name="物流网 / 交通邮政",
        industry="交通运输",
        origin="https://cg.95306.cn",
        home_url="https://cg.95306.cn/baseinfor/notice/procurementNotice?bidType=&noticeType=000&transactionType=01&wzType=&title=&bidding=&navigation=",
        engine_mode="http",
        supports_keyword_search=True,
        list_row_selector="div.text_con div.text_row",
        detail_selectors=("div.article_detail",),
        domain_aliases=("cg.95306.cn", "95306.cn"),
        channels=(
            ChannelSpec("01", "采购公告"),
            ChannelSpec("02", "变更公告"),
            ChannelSpec("03", "结果公告"),
        ),
    ),
    TenderSourceSpec(
        id="chinapost_11185",
        name="中国邮政电子采购与供应平台",
        net_id="logistics",
        net_name="物流网 / 交通邮政",
        industry="交通运输",
        origin="https://cg.11185.cn",
        home_url="https://cg.11185.cn/zgyzcms/category/bulletinList.html?searchDate=2001-03-14&dates=300&goSearch=&categoryId=88&tabName=%E9%87%87%E8%B4%AD%E4%BF%A1%E6%81%AF&industryName=&status=&page=1",
        engine_mode="http",
        supports_keyword_search=True,
        list_row_selector="ul.newslist li",
        detail_selectors=("#main", "div.block", "div.topTitle"),
        domain_aliases=("cg.11185.cn",),
        channels=(
            ChannelSpec("88", "采购信息"),
        ),
    ),
    TenderSourceSpec(
        id="airchina_pur",
        name="中国航空集团采购管理平台",
        net_id="logistics",
        net_name="物流网 / 交通邮政",
        industry="民航交通",
        origin="https://pur.airchina.com.cn",
        home_url="https://pur.airchina.com.cn/001/001001/moreinfo.html",
        engine_mode="http",
        supports_keyword_search=False,
        list_row_selector="tbody#infoContent tr",
        detail_selectors=("div.ewb-notice-copy", "div.ewb-notice-bd", "div.ewb-notice"),
        domain_aliases=("pur.airchina.com.cn",),
        channels=(
            ChannelSpec("001001", "采购公告"),
            ChannelSpec("001002", "澄清公告"),
            ChannelSpec("001003", "中标公示"),
            ChannelSpec("001004", "结果公告"),
            ChannelSpec("001005", "其他公告"),
        ),
    ),
    TenderSourceSpec(
        id="tobacco_cgjy",
        name="中国烟草电子采购平台",
        net_id="logistics",
        net_name="物流网 / 交通邮政",
        industry="烟草行业",
        origin="https://cgjy.tobacco.com.cn",
        home_url="https://cgjy.tobacco.com.cn/zbNotice/index.jhtml",
        engine_mode="http",
        supports_keyword_search=False,
        list_row_selector="ul.searchList li",
        detail_selectors=("div.wrap", "div.content"),
        domain_aliases=("cgjy.tobacco.com.cn",),
        channels=(
            ChannelSpec("zbNotice", "招标公告"),
            ChannelSpec("zgysgg", "资格预审公告"),
            ChannelSpec("bgNotice", "变更公告"),
            ChannelSpec("zbhxrgs", "中标候选人公示"),
            ChannelSpec("resultNotice", "结果公告"),
        ),
    ),
    # ==================== 7. 国家级综合汇总 ====================
    TenderSourceSpec(
        id="cebpubservice",
        name="中国招标投标公共服务平台",
        net_id="national",
        net_name="国家级综合汇总",
        industry="全行业",
        origin="https://bulletin.cebpubservice.com",
        home_url="https://bulletin.cebpubservice.com/",
        engine_mode="hybrid",
        supports_keyword_search=False,
        list_row_selector="table tr",
        detail_selectors=("div.detail_content", "div.content", "body"),
        domain_aliases=("cebpubservice.com", "bulletin.cebpubservice.com"),
        channels=(
            ChannelSpec("zbgg", "招标公告"),
            ChannelSpec("zbhxr", "中标候选人公示"),
            ChannelSpec("zbjg", "中标结果公告"),
        ),
    ),
)

_SOURCE_BY_ID: dict[str, TenderSourceSpec] = {s.id: s for s in SOURCES}
_NET_BY_ID: dict[str, NetSpec] = {n.id: n for n in NETS}

NOTICE_TYPE_OPTIONS: tuple[str, ...] = (
    "招标公告",
    "采购公告",
    "资格预审公告",
    "非招标公告",
    "更正公告",
    "中标候选人公示",
    "中标公示",
    "中标公告",
    "流标公告",
    "废标公告",
    "中止公告",
    "意见征集",
    "寻源公告",
)

PROVINCE_OPTIONS: tuple[str, ...] = (
    "全国", "北京", "天津", "上海", "重庆", "广东", "江苏", "浙江", "山东", "四川",
    "湖北", "湖南", "河南", "河北", "福建", "安徽", "江西", "陕西", "山西", "辽宁",
    "吉林", "黑龙江", "广西", "云南", "贵州", "海南", "内蒙古", "甘肃", "青海", "宁夏", "新疆", "西藏",
)


def list_nets() -> list[dict[str, Any]]:
    return [
        {
            "id": net.id,
            "name": net.name,
            "summary": net.summary,
            "source_ids": list(net.source_ids),
            "source_count": len(net.source_ids),
        }
        for net in NETS
    ]


def list_sources(net_id: str | None = None) -> list[TenderSourceSpec]:
    if not net_id or net_id == "all":
        return list(SOURCES)
    return [s for s in SOURCES if s.net_id == net_id]


def get_source(source_id: str) -> TenderSourceSpec | None:
    return _SOURCE_BY_ID.get((source_id or "").strip())


def get_net(net_id: str) -> NetSpec | None:
    return _NET_BY_ID.get((net_id or "").strip())


def resolve_source_by_url_or_id(token: str) -> TenderSourceSpec | None:
    """将用户输入的源头 ID（如 csg_supply）或域名/URL（如 ccgp.gov.cn）映射为内置源头配置。"""
    cleaned = (token or "").strip()
    if not cleaned:
        return None
    if cleaned in _SOURCE_BY_ID:
        return _SOURCE_BY_ID[cleaned]
    lower = cleaned.lower()
    for src in SOURCES:
        if src.origin.lower() in lower:
            return src
        for alias in src.domain_aliases:
            if alias.lower() in lower:
                return src
    return None


def build_channel_list_url(
    spec: TenderSourceSpec,
    channel_code: str,
    page: int = 1,
    keyword: str = "",
    start_dt: datetime.datetime | None = None,
    end_dt: datetime.datetime | None = None,
) -> str:
    """按各平台协议拼接指定栏目与页码的公开列表地址。"""
    p = max(1, int(page or 1))
    kw_encoded = quote((keyword or "").strip())

    if spec.id == "ccgp_gov":
        now = end_dt or datetime.datetime.now()
        start = start_dt or (now - datetime.timedelta(days=7))
        s_str = start.strftime("%Y:%m:%d")
        e_str = now.strftime("%Y:%m:%d")
        return (
            f"https://search.ccgp.gov.cn/bxsearch?searchtype=1&page_index={p}"
            f"&bidSort=0&buyerName=&projectId=&pinMu=0&bidType={channel_code}"
            f"&dbselect=bidx&kw={kw_encoded}&start_time={s_str}&end_time={e_str}"
            "&timeType=0&displayZone=&zoneId=&pppStatus=0&agentName="
        )
    if spec.id == "csg_supply":
        if p <= 1:
            return f"{spec.origin}/{channel_code}/index.jhtml"
        return f"{spec.origin}/{channel_code}/index_{p}.jhtml"
    if spec.id == "chnenergy_bid":
        if p <= 1:
            return f"{spec.origin}/bidweb/001/{channel_code}/moreinfo.html"
        return f"{spec.origin}/bidweb/001/{channel_code}/{p}.html"
    if spec.id == "sinochem_ebid":
        return spec.home_url
    if spec.id == "tobacco_cgjy":
        if p <= 1:
            return f"{spec.origin}/{channel_code}/index.jhtml"
        return f"{spec.origin}/{channel_code}/index_{p}.jhtml"
    if spec.id == "airchina_pur":
        if p <= 1:
            return f"{spec.origin}/001/{channel_code}/moreinfo.html"
        return f"{spec.origin}/001/{channel_code}/{p}.html"
    if spec.id == "chinapost_11185":
        return (
            f"{spec.origin}/zgyzcms/category/bulletinList.html"
            f"?searchDate=2001-03-14&dates=300&goSearch={kw_encoded}&categoryId={channel_code}"
            f"&tabName=%E9%87%87%E8%B4%AD%E4%BF%A1%E6%81%AF&industryName=&status=&page={p}"
        )
    if spec.id == "guotie_95306":
        return (
            f"{spec.origin}/baseinfor/notice/procurementNotice"
            f"?bidType=&noticeType=000&transactionType={channel_code}"
            f"&wzType=&title={kw_encoded}&bidding=&navigation=&pageNum={p}"
        )
    if spec.id == "ccgp_chongqing":
        ch_map = {
            "procument-notice": "014005",
            "result-notice": "014005",
            "correction-notice": "014005",
        }
        code = ch_map.get(channel_code, channel_code or "014005")
        if p <= 1:
            return f"{spec.origin}/trade/{code}"
        return f"{spec.origin}/trade/{code}?pageNum={p}"
    if spec.id == "cfcpn_fin":
        return f"{spec.origin}/jcw/sys/index/goUrl?url=modules/sys/login/list&column={channel_code}"
    return spec.home_url
