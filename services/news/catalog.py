"""国内公开招投标平台源头注册表（按地区与行业覆盖全国及重点省市招采官网）。"""
from __future__ import annotations

import datetime
import re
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
    region: str = "全国"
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
            "region": self.region,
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
        name="政务采购 / 公共资源",
        summary="全国及各省市政府采购网、公共资源交易平台与政府部门采购公告",
        source_ids=("ccgp_gov", "ggzy_gov", "ccgp_chongqing"),
    ),
    NetSpec(
        id="power_grid",
        name="能源电力",
        summary="国家电网、南方电网、国家能源、中国华能及中国电力招标网等能源电力采购平台",
        source_ids=("csg_supply", "chnenergy_bid", "sgcc_ecp", "huaneng_ec", "dlzb_com"),
    ),
    NetSpec(
        id="compute",
        name="金融 / 机电 / 军工",
        summary="金采网、机电设备采购平台、军队采购网、航天科工及航天电子采购平台",
        source_ids=("cfcpn_fin", "chinamae_com", "plap_mil", "e_casic", "ispacechina_bd"),
    ),
    NetSpec(
        id="comm",
        name="通信 / 数字化",
        summary="中国电信阳光采购网等通信工程与信息化采购平台",
        source_ids=("chinatelecom_sun",),
    ),
    NetSpec(
        id="urban_pipe",
        name="石化 / 管网",
        summary="中国石油、中化电子招投标平台及中化采购供应链平台",
        source_ids=("sinochem_ebid", "sinochem_scm", "cnpc_bid"),
    ),
    NetSpec(
        id="logistics",
        name="交通 / 民航 / 邮政",
        summary="国铁采购平台(95306)、中国邮政、国航、南航、北京地铁、中交招采及中国烟草",
        source_ids=("guotie_95306", "chinapost_11185", "airchina_pur", "csair_bid", "bjsubway_zc", "iccec_zjzcw", "tobacco_cgjy"),
    ),
    NetSpec(
        id="national",
        name="综合招采汇总",
        summary="中国招标投标公共服务平台、采招网、招标与采购网、千里马、乙方宝、中招国际及中钢招标等综合平台",
        source_ids=("cebpubservice",),
    ),
)


SOURCES: tuple[TenderSourceSpec, ...] = (
    # ==================== 全国：国家级政采与公共资源 ====================
    TenderSourceSpec(
        id="ccgp_gov",
        name="中国政府采购网",
        region="全国",
        net_id="water",
        net_name="政务采购 / 公共资源",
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
            ChannelSpec("0", "全部公告"),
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
        region="全国",
        net_id="water",
        net_name="政务采购 / 公共资源",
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
            ChannelSpec("00", "全部交易"),
        ),
    ),
    TenderSourceSpec(
        id="cebpubservice",
        name="中国招标投标公共服务平台",
        region="全国",
        net_id="national",
        net_name="综合招采汇总",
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
    TenderSourceSpec(
        id="zcygov_cn",
        name="政采云平台",
        region="全国",
        net_id="water",
        net_name="政务采购 / 公共资源",
        industry="综合政务",
        origin="https://www.zcygov.cn",
        home_url="https://www.zcygov.cn/",
        engine_mode="hybrid",
        supports_keyword_search=True,
        domain_aliases=("zcygov.cn", "middle.zcygov.cn"),
        channels=(
            ChannelSpec("notice", "采购公告"),
            ChannelSpec("result", "中标结果"),
        ),
    ),
    TenderSourceSpec(
        id="plap_mil",
        name="军队采购网",
        region="全国",
        net_id="compute",
        net_name="金融 / 机电 / 军工",
        industry="军队采购",
        origin="https://www.plap.mil.cn",
        home_url="https://www.plap.mil.cn/freecms/site/juncai/index.html",
        engine_mode="hybrid",
        supports_keyword_search=True,
        domain_aliases=("plap.mil.cn", "www.plap.mil.cn"),
        channels=(
            ChannelSpec("cggg", "采购公告"),
            ChannelSpec("xqgs", "需求公示"),
            ChannelSpec("jggs", "结果公示"),
        ),
    ),
    TenderSourceSpec(
        id="tzxm_gov",
        name="全国投资项目在线审批监管平台",
        region="全国",
        net_id="water",
        net_name="政务采购 / 公共资源",
        industry="工程投资",
        origin="https://new.tzxm.gov.cn",
        home_url="https://new.tzxm.gov.cn/",
        engine_mode="hybrid",
        supports_keyword_search=False,
        domain_aliases=("tzxm.gov.cn", "new.tzxm.gov.cn"),
        channels=(
            ChannelSpec("public", "审批公示"),
        ),
    ),
    # ==================== 全国：综合招采聚合与代理平台 ====================
    TenderSourceSpec(
        id="zbytb_com",
        name="招标与采购网",
        region="全国",
        net_id="national",
        net_name="综合招采汇总",
        industry="综合招采",
        origin="https://www.zbytb.com",
        home_url="https://www.zbytb.com/zb/",
        engine_mode="http",
        supports_keyword_search=True,
        domain_aliases=("zbytb.com", "www.zbytb.com"),
        channels=(
            ChannelSpec("zb", "招标采购信息"),
        ),
    ),
    TenderSourceSpec(
        id="bidcenter_cn",
        name="采招网",
        region="全国",
        net_id="national",
        net_name="综合招采汇总",
        industry="综合招采",
        origin="https://www.bidcenter.com.cn",
        home_url="https://www.bidcenter.com.cn/",
        engine_mode="http",
        supports_keyword_search=True,
        domain_aliases=("bidcenter.com.cn", "search.bidcenter.com.cn"),
        channels=(
            ChannelSpec("zbgg", "招标公告"),
        ),
    ),
    TenderSourceSpec(
        id="qianlima_com",
        name="千里马招标网",
        region="全国",
        net_id="national",
        net_name="综合招采汇总",
        industry="综合招采",
        origin="https://www.qianlima.com",
        home_url="https://search.vip.qianlima.com/",
        engine_mode="hybrid",
        supports_keyword_search=True,
        domain_aliases=("qianlima.com", "search.vip.qianlima.com"),
        channels=(
            ChannelSpec("zb", "招标检索"),
        ),
    ),
    TenderSourceSpec(
        id="yfbzb_com",
        name="中国招标网（乙方宝）",
        region="全国",
        net_id="national",
        net_name="综合招采汇总",
        industry="综合招采",
        origin="https://www.yfbzb.com",
        home_url="https://www.yfbzb.com/",
        engine_mode="hybrid",
        supports_keyword_search=True,
        domain_aliases=("yfbzb.com", "www.yfbzb.com"),
        channels=(
            ChannelSpec("zb", "招标信息"),
        ),
    ),
    TenderSourceSpec(
        id="dlzb_com",
        name="中国电力招标网",
        region="全国",
        net_id="power_grid",
        net_name="能源电力",
        industry="能源电力",
        origin="https://www.dlzb.com",
        home_url="https://www.dlzb.com/zb/",
        engine_mode="http",
        supports_keyword_search=True,
        domain_aliases=("dlzb.com", "www.dlzb.com"),
        channels=(
            ChannelSpec("zb", "电力招标信息"),
        ),
    ),
    TenderSourceSpec(
        id="chinamae_com",
        name="机电设备采购平台",
        region="全国",
        net_id="compute",
        net_name="金融 / 机电 / 军工",
        industry="机电制造",
        origin="https://www.chinamae.com",
        home_url="https://www.chinamae.com/purchases-search/",
        engine_mode="http",
        supports_keyword_search=True,
        domain_aliases=("chinamae.com", "www.chinamae.com"),
        channels=(
            ChannelSpec("search", "设备采购检索"),
        ),
    ),
    TenderSourceSpec(
        id="chengezhao_com",
        name="诚E招电子采购交易平台",
        region="全国",
        net_id="national",
        net_name="综合招采汇总",
        industry="综合招采",
        origin="https://www.chengezhao.com",
        home_url="https://www.chengezhao.com/",
        engine_mode="hybrid",
        supports_keyword_search=False,
        domain_aliases=("chengezhao.com", "www.chengezhao.com"),
        channels=(
            ChannelSpec("zbgg", "招标采购公告"),
        ),
    ),
    TenderSourceSpec(
        id="jincaikj_com",
        name="金财网",
        region="全国",
        net_id="national",
        net_name="综合招采汇总",
        industry="综合招采",
        origin="https://www.jincaikj.com",
        home_url="https://www.jincaikj.com/",
        engine_mode="hybrid",
        supports_keyword_search=False,
        domain_aliases=("jincaikj.com", "www.jincaikj.com"),
        channels=(
            ChannelSpec("zbgg", "招标采购公告"),
        ),
    ),
    TenderSourceSpec(
        id="cntcitc_cn",
        name="中招国际招标有限公司",
        region="全国",
        net_id="national",
        net_name="综合招采汇总",
        industry="招标代理",
        origin="https://www.cntcitc.com.cn",
        home_url="https://www.cntcitc.com.cn/more.html?chanType=3&chanId=12",
        engine_mode="http",
        supports_keyword_search=False,
        domain_aliases=("cntcitc.com.cn", "www.cntcitc.com.cn"),
        channels=(
            ChannelSpec("12", "招标公告"),
        ),
    ),
    TenderSourceSpec(
        id="trade365_cn",
        name="中钢招标有限责任公司",
        region="全国",
        net_id="national",
        net_name="综合招采汇总",
        industry="招标代理",
        origin="https://jy.365trade.com.cn",
        home_url="https://jy.365trade.com.cn/",
        engine_mode="hybrid",
        supports_keyword_search=False,
        domain_aliases=("jy.365trade.com.cn", "365trade.com.cn"),
        channels=(
            ChannelSpec("zbgg", "招标公告"),
        ),
    ),
    # ==================== 全国：央企与行业电子采购平台 ====================
    TenderSourceSpec(
        id="csg_supply",
        name="中国南方电网供应链统一服务平台",
        region="全国",
        net_id="power_grid",
        net_name="能源电力",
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
        region="全国",
        net_id="power_grid",
        net_name="能源电力",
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
        region="全国",
        net_id="power_grid",
        net_name="能源电力",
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
        region="全国",
        net_id="power_grid",
        net_name="能源电力",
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
    TenderSourceSpec(
        id="cfcpn_fin",
        name="金采网（中国金融集中采购网）",
        region="全国",
        net_id="compute",
        net_name="金融 / 机电 / 军工",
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
    TenderSourceSpec(
        id="chinatelecom_sun",
        name="中国电信阳光采购网",
        region="全国",
        net_id="comm",
        net_name="通信 / 数字化",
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
    TenderSourceSpec(
        id="sinochem_ebid",
        name="中国中化电子招投标平台（中化商务）",
        region="全国",
        net_id="urban_pipe",
        net_name="石化 / 管网",
        industry="石油化工",
        origin="https://d.sinochemitc.com",
        home_url="https://d.sinochemitc.com/",
        engine_mode="hybrid",
        supports_keyword_search=False,
        list_row_selector="div.notice-item",
        detail_selectors=("div.content-container", "div.detail-container", "div.a-content", "div.articleMain"),
        domain_aliases=("d.sinochemitc.com", "ebid.sinochemitc.com", "hyszpt.com", "e.sinochemitc.com"),
        channels=(
            ChannelSpec("purchase", "采购公告"),
            ChannelSpec("change", "变更公告"),
            ChannelSpec("candidate", "候选人公告"),
            ChannelSpec("result", "中标结果公告"),
        ),
    ),
    TenderSourceSpec(
        id="sinochem_scm",
        name="中化采购供应链平台",
        region="全国",
        net_id="urban_pipe",
        net_name="石化 / 管网",
        industry="石油化工",
        origin="https://scm.esinochem.com",
        home_url="https://scm.esinochem.com/hpc/index.html#/noticeSearch",
        engine_mode="hybrid",
        supports_keyword_search=True,
        domain_aliases=("scm.esinochem.com", "esinochem.com"),
        channels=(
            ChannelSpec("noticeSearch", "采购公告检索"),
        ),
    ),
    TenderSourceSpec(
        id="cnpc_bid",
        name="中国石油招标投标网",
        region="全国",
        net_id="urban_pipe",
        net_name="石化 / 管网",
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
    TenderSourceSpec(
        id="guotie_95306",
        name="国铁采购平台（95306）",
        region="全国",
        net_id="logistics",
        net_name="交通 / 民航 / 邮政",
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
        region="全国",
        net_id="logistics",
        net_name="交通 / 民航 / 邮政",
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
        region="全国",
        net_id="logistics",
        net_name="交通 / 民航 / 邮政",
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
        region="全国",
        net_id="logistics",
        net_name="交通 / 民航 / 邮政",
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
    TenderSourceSpec(
        id="e_casic",
        name="航天科工集中采购平台",
        region="全国",
        net_id="compute",
        net_name="金融 / 机电 / 军工",
        industry="航天军工",
        origin="https://www.e-casic.com",
        home_url="https://www.e-casic.com/",
        engine_mode="hybrid",
        supports_keyword_search=False,
        domain_aliases=("e-casic.com", "www.e-casic.com"),
        channels=(
            ChannelSpec("zbgg", "采购公告"),
        ),
    ),
    TenderSourceSpec(
        id="ispacechina_bd",
        name="航天电子采购平台",
        region="全国",
        net_id="compute",
        net_name="金融 / 机电 / 军工",
        industry="航天军工",
        origin="https://bd.ispacechina.com",
        home_url="https://bd.ispacechina.com/searchIndex.do",
        engine_mode="hybrid",
        supports_keyword_search=True,
        domain_aliases=("bd.ispacechina.com", "ispacechina.com"),
        channels=(
            ChannelSpec("search", "采购公告检索"),
        ),
    ),
    TenderSourceSpec(
        id="iccec_zjzcw",
        name="中交招采网",
        region="全国",
        net_id="logistics",
        net_name="交通 / 民航 / 邮政",
        industry="交通基建",
        origin="https://zjzcw.iccec.cn",
        home_url="https://zjzcw.iccec.cn/",
        engine_mode="hybrid",
        supports_keyword_search=False,
        domain_aliases=("zjzcw.iccec.cn", "iccec.cn"),
        channels=(
            ChannelSpec("zbgg", "招标采购公告"),
        ),
    ),
    # ==================== 全国：国家部委与总工会采购/通知源 ====================
    TenderSourceSpec(
        id="acftu_org",
        name="中华全国总工会",
        region="全国",
        net_id="water",
        net_name="政务采购 / 公共资源",
        industry="政务群团",
        origin="https://www.acftu.org",
        home_url="https://www.acftu.org/",
        engine_mode="http",
        supports_keyword_search=False,
        domain_aliases=("acftu.org", "www.acftu.org"),
        channels=(
            ChannelSpec("notice", "通知公告"),
        ),
    ),
    TenderSourceSpec(
        id="nhc_gov",
        name="国家卫生健康委员会",
        region="全国",
        net_id="water",
        net_name="政务采购 / 公共资源",
        industry="医疗卫生",
        origin="https://www.nhc.gov.cn",
        home_url="https://www.nhc.gov.cn/",
        engine_mode="http",
        supports_keyword_search=False,
        domain_aliases=("nhc.gov.cn", "www.nhc.gov.cn"),
        channels=(
            ChannelSpec("notice", "政务通知与采购"),
        ),
    ),
    TenderSourceSpec(
        id="moe_gov",
        name="中华人民共和国教育部",
        region="全国",
        net_id="water",
        net_name="政务采购 / 公共资源",
        industry="教育科研",
        origin="https://www.moe.gov.cn",
        home_url="https://www.moe.gov.cn/",
        engine_mode="http",
        supports_keyword_search=False,
        domain_aliases=("moe.gov.cn", "www.moe.gov.cn"),
        channels=(
            ChannelSpec("notice", "政务通知与采购"),
        ),
    ),
    TenderSourceSpec(
        id="mof_gov",
        name="中华人民共和国财政部",
        region="全国",
        net_id="water",
        net_name="政务采购 / 公共资源",
        industry="财政政务",
        origin="https://www.mof.gov.cn",
        home_url="https://www.mof.gov.cn/",
        engine_mode="http",
        supports_keyword_search=False,
        domain_aliases=("mof.gov.cn", "www.mof.gov.cn"),
        channels=(
            ChannelSpec("notice", "政务通知与采购"),
        ),
    ),
    # ==================== 北京 ====================
    TenderSourceSpec(
        id="ccgp_beijing",
        name="北京市政府采购网",
        region="北京",
        net_id="water",
        net_name="政务采购 / 公共资源",
        industry="综合政务",
        origin="http://www.ccgp-beijing.gov.cn",
        home_url="http://www.ccgp-beijing.gov.cn/",
        engine_mode="hybrid",
        supports_keyword_search=False,
        domain_aliases=("ccgp-beijing.gov.cn", "www.ccgp-beijing.gov.cn"),
        channels=(
            ChannelSpec("sjzfcggg", "市级政府采购公告"),
            ChannelSpec("qjzfcggg", "区级政府采购公告"),
        ),
    ),
    TenderSourceSpec(
        id="ggzyfw_beijing",
        name="北京市公共资源交易服务平台",
        region="北京",
        net_id="water",
        net_name="政务采购 / 公共资源",
        industry="公共资源",
        origin="https://ggzyfw.beijing.gov.cn",
        home_url="https://ggzyfw.beijing.gov.cn/jyxxggjtbyqs/index.html",
        engine_mode="http",
        supports_keyword_search=False,
        domain_aliases=("ggzyfw.beijing.gov.cn",),
        channels=(
            ChannelSpec("jyxxggjtbyqs", "交易公告与招标信息"),
            ChannelSpec("jyxxzfcg", "政府采购交易信息"),
        ),
    ),
    TenderSourceSpec(
        id="bjsubway_zc",
        name="北京地铁电子商务采购平台",
        region="北京",
        net_id="logistics",
        net_name="交通 / 民航 / 邮政",
        industry="轨道交通",
        origin="https://zhaocai.bjsubway.com",
        home_url="https://zhaocai.bjsubway.com/zhaocai-portal/purchaseCategory",
        engine_mode="hybrid",
        supports_keyword_search=False,
        domain_aliases=("zhaocai.bjsubway.com", "bjsubway.com"),
        channels=(
            ChannelSpec("purchaseCategory", "采购公告"),
        ),
    ),
    TenderSourceSpec(
        id="ruc_cgzx",
        name="中国人民大学采购与招标管理中心",
        region="北京",
        net_id="water",
        net_name="政务采购 / 公共资源",
        industry="高校采购",
        origin="https://cgzx.ruc.edu.cn",
        home_url="https://cgzx.ruc.edu.cn/cggg/hwlcggg/index2.htm",
        engine_mode="http",
        supports_keyword_search=False,
        domain_aliases=("cgzx.ruc.edu.cn",),
        channels=(
            ChannelSpec("hwlcggg", "货物类采购公告"),
            ChannelSpec("fwlcggg", "服务类采购公告"),
        ),
    ),
    TenderSourceSpec(
        id="hospital301_zbcg",
        name="解放军总医院(301医院)招标采购系统",
        region="北京",
        net_id="water",
        net_name="政务采购 / 公共资源",
        industry="医疗卫生",
        origin="https://zbcg.301hospital.com.cn",
        home_url="https://zbcg.301hospital.com.cn/Admin-Portal-Index.html",
        engine_mode="hybrid",
        supports_keyword_search=False,
        domain_aliases=("zbcg.301hospital.com.cn", "301hospital.com.cn"),
        channels=(
            ChannelSpec("zbgg", "招标采购公告"),
        ),
    ),
    TenderSourceSpec(
        id="bj_zhengce",
        name="北京市政策兑现专区",
        region="北京",
        net_id="water",
        net_name="政务采购 / 公共资源",
        industry="政务通知",
        origin="https://zhengce.beijing.gov.cn",
        home_url="https://zhengce.beijing.gov.cn/#/announcement/notice",
        engine_mode="hybrid",
        supports_keyword_search=False,
        domain_aliases=("zhengce.beijing.gov.cn",),
        channels=(
            ChannelSpec("notice", "通知公告"),
        ),
    ),
    TenderSourceSpec(
        id="bj_kfqgw",
        name="北京经济技术开发区",
        region="北京",
        net_id="water",
        net_name="政务采购 / 公共资源",
        industry="区级政务",
        origin="https://kfqgw.beijing.gov.cn",
        home_url="https://kfqgw.beijing.gov.cn/",
        engine_mode="http",
        supports_keyword_search=False,
        domain_aliases=("kfqgw.beijing.gov.cn",),
        channels=(
            ChannelSpec("notice", "政务公告"),
        ),
    ),
    TenderSourceSpec(
        id="bj_jw",
        name="北京市教育委员会",
        region="北京",
        net_id="water",
        net_name="政务采购 / 公共资源",
        industry="教育科研",
        origin="https://jw.beijing.gov.cn",
        home_url="https://jw.beijing.gov.cn/",
        engine_mode="http",
        supports_keyword_search=False,
        domain_aliases=("jw.beijing.gov.cn",),
        channels=(
            ChannelSpec("notice", "教委通知公告"),
        ),
    ),
    TenderSourceSpec(
        id="bj_wjw",
        name="北京市卫生健康委员会",
        region="北京",
        net_id="water",
        net_name="政务采购 / 公共资源",
        industry="医疗卫生",
        origin="https://wjw.beijing.gov.cn",
        home_url="https://wjw.beijing.gov.cn/",
        engine_mode="http",
        supports_keyword_search=False,
        domain_aliases=("wjw.beijing.gov.cn",),
        channels=(
            ChannelSpec("notice", "卫健委通知公告"),
        ),
    ),
    TenderSourceSpec(
        id="bj_gaj",
        name="北京市公安局",
        region="北京",
        net_id="water",
        net_name="政务采购 / 公共资源",
        industry="政法政务",
        origin="https://gaj.beijing.gov.cn",
        home_url="https://gaj.beijing.gov.cn/",
        engine_mode="http",
        supports_keyword_search=False,
        domain_aliases=("gaj.beijing.gov.cn",),
        channels=(
            ChannelSpec("notice", "通知公告"),
        ),
    ),
    TenderSourceSpec(
        id="bjzgh_org",
        name="北京市总工会",
        region="北京",
        net_id="water",
        net_name="政务采购 / 公共资源",
        industry="政务群团",
        origin="https://www.bjzgh.org",
        home_url="https://www.bjzgh.org/",
        engine_mode="http",
        supports_keyword_search=False,
        domain_aliases=("bjzgh.org", "www.bjzgh.org"),
        channels=(
            ChannelSpec("notice", "通知公告"),
        ),
    ),
    TenderSourceSpec(
        id="bjhd_gov",
        name="北京市海淀区人民政府",
        region="北京",
        net_id="water",
        net_name="政务采购 / 公共资源",
        industry="区级政务",
        origin="https://www.bjhd.gov.cn",
        home_url="https://www.bjhd.gov.cn/",
        engine_mode="http",
        supports_keyword_search=False,
        domain_aliases=("bjhd.gov.cn", "www.bjhd.gov.cn"),
        channels=(
            ChannelSpec("notice", "政务公告"),
        ),
    ),
    TenderSourceSpec(
        id="bjhdedu_cn",
        name="海淀教育",
        region="北京",
        net_id="water",
        net_name="政务采购 / 公共资源",
        industry="教育科研",
        origin="https://www.bjhdedu.cn",
        home_url="https://www.bjhdedu.cn/xw/",
        engine_mode="http",
        supports_keyword_search=False,
        domain_aliases=("bjhdedu.cn", "www.bjhdedu.cn"),
        channels=(
            ChannelSpec("xw", "教育新闻与公告"),
        ),
    ),
    TenderSourceSpec(
        id="bjchy_gov",
        name="北京市朝阳区人民政府",
        region="北京",
        net_id="water",
        net_name="政务采购 / 公共资源",
        industry="区级政务",
        origin="https://www.bjchy.gov.cn",
        home_url="https://www.bjchy.gov.cn/",
        engine_mode="http",
        supports_keyword_search=False,
        domain_aliases=("bjchy.gov.cn", "www.bjchy.gov.cn"),
        channels=(
            ChannelSpec("notice", "政务公告"),
        ),
    ),
    TenderSourceSpec(
        id="bjxch_gov",
        name="北京市西城区人民政府",
        region="北京",
        net_id="water",
        net_name="政务采购 / 公共资源",
        industry="区级政务",
        origin="https://www.bjxch.gov.cn",
        home_url="https://www.bjxch.gov.cn/",
        engine_mode="http",
        supports_keyword_search=False,
        domain_aliases=("bjxch.gov.cn", "www.bjxch.gov.cn"),
        channels=(
            ChannelSpec("notice", "政务公告"),
        ),
    ),
    TenderSourceSpec(
        id="bjdch_gov",
        name="北京市东城区人民政府",
        region="北京",
        net_id="water",
        net_name="政务采购 / 公共资源",
        industry="区级政务",
        origin="https://www.bjdch.gov.cn",
        home_url="https://www.bjdch.gov.cn/",
        engine_mode="http",
        supports_keyword_search=False,
        domain_aliases=("bjdch.gov.cn", "www.bjdch.gov.cn"),
        channels=(
            ChannelSpec("notice", "政务公告"),
        ),
    ),
    TenderSourceSpec(
        id="bjshy_gov",
        name="北京市顺义区人民政府",
        region="北京",
        net_id="water",
        net_name="政务采购 / 公共资源",
        industry="区级政务",
        origin="https://www.bjshy.gov.cn",
        home_url="https://www.bjshy.gov.cn/",
        engine_mode="http",
        supports_keyword_search=False,
        domain_aliases=("bjshy.gov.cn", "www.bjshy.gov.cn"),
        channels=(
            ChannelSpec("notice", "政务公告"),
        ),
    ),
    TenderSourceSpec(
        id="bj1993_net",
        name="北京市青少年法律与心理咨询服务中心",
        region="北京",
        net_id="water",
        net_name="政务采购 / 公共资源",
        industry="心理咨询",
        origin="http://www.bj1993.net",
        home_url="http://www.bj1993.net/news1/news.php?class2=8",
        engine_mode="http",
        supports_keyword_search=False,
        domain_aliases=("bj1993.net", "www.bj1993.net"),
        channels=(
            ChannelSpec("8", "招标与通知公告"),
        ),
    ),
    # ==================== 广东 ====================
    TenderSourceSpec(
        id="gdgpo_gov",
        name="广东省政府采购网",
        region="广东",
        net_id="water",
        net_name="政务采购 / 公共资源",
        industry="综合政务",
        origin="https://gdgpo.czt.gd.gov.cn",
        home_url="https://gdgpo.czt.gd.gov.cn/maincms-web/noticeGd",
        engine_mode="hybrid",
        supports_keyword_search=True,
        domain_aliases=("gdgpo.czt.gd.gov.cn",),
        channels=(
            ChannelSpec("00101", "采购公告"),
            ChannelSpec("00102", "结果公告"),
        ),
    ),
    TenderSourceSpec(
        id="gd_nr_gov",
        name="广东省自然资源厅",
        region="广东",
        net_id="water",
        net_name="政务采购 / 公共资源",
        industry="自然资源",
        origin="https://nr.gd.gov.cn",
        home_url="https://nr.gd.gov.cn/",
        engine_mode="http",
        supports_keyword_search=False,
        domain_aliases=("nr.gd.gov.cn",),
        channels=(
            ChannelSpec("notice", "政务公告"),
        ),
    ),
    TenderSourceSpec(
        id="csair_bid",
        name="南航采购招标平台",
        region="广东",
        net_id="logistics",
        net_name="交通 / 民航 / 邮政",
        industry="民航交通",
        origin="https://csbidding.csair.cn",
        home_url="https://csbidding.csair.cn/",
        engine_mode="hybrid",
        supports_keyword_search=False,
        domain_aliases=("csbidding.csair.cn", "supplier.csair.cn"),
        channels=(
            ChannelSpec("zbgg", "招标采购公告"),
        ),
    ),
    # ==================== 山东 ====================
    TenderSourceSpec(
        id="zfcg_qingdao",
        name="青岛市政府采购网",
        region="山东",
        net_id="water",
        net_name="政务采购 / 公共资源",
        industry="综合政务",
        origin="http://zfcg.qingdao.gov.cn",
        home_url="http://zfcg.qingdao.gov.cn/",
        engine_mode="hybrid",
        supports_keyword_search=False,
        domain_aliases=("zfcg.qingdao.gov.cn",),
        channels=(
            ChannelSpec("cggg", "采购公告"),
        ),
    ),
    TenderSourceSpec(
        id="ggzy_qingdao",
        name="青岛市公共资源交易电子服务系统",
        region="山东",
        net_id="water",
        net_name="政务采购 / 公共资源",
        industry="公共资源",
        origin="https://ggzy.qingdao.gov.cn",
        home_url="https://ggzy.qingdao.gov.cn/PortalQDManage/",
        engine_mode="hybrid",
        supports_keyword_search=False,
        domain_aliases=("ggzy.qingdao.gov.cn",),
        channels=(
            ChannelSpec("jyxx", "交易公告"),
        ),
    ),
    TenderSourceSpec(
        id="qdcg_zbytb",
        name="青岛招标采购网",
        region="山东",
        net_id="national",
        net_name="综合招采汇总",
        industry="综合招采",
        origin="https://qdcg.zbytb.com",
        home_url="https://qdcg.zbytb.com/",
        engine_mode="http",
        supports_keyword_search=True,
        domain_aliases=("qdcg.zbytb.com",),
        channels=(
            ChannelSpec("zb", "招标采购信息"),
        ),
    ),
    TenderSourceSpec(
        id="sdsitc_cn",
        name="山东中钢招标有限公司",
        region="山东",
        net_id="national",
        net_name="综合招采汇总",
        industry="招标代理",
        origin="http://www.sdsitc.cn",
        home_url="http://www.sdsitc.cn/",
        engine_mode="http",
        supports_keyword_search=False,
        domain_aliases=("sdsitc.cn", "www.sdsitc.cn"),
        channels=(
            ChannelSpec("zbgg", "招标公告"),
        ),
    ),
    # ==================== 四川 ====================
    TenderSourceSpec(
        id="ccgp_sichuan",
        name="四川政府采购网",
        region="四川",
        net_id="water",
        net_name="政务采购 / 公共资源",
        industry="综合政务",
        origin="https://www.ccgp-sichuan.gov.cn",
        home_url="https://www.ccgp-sichuan.gov.cn/",
        engine_mode="hybrid",
        supports_keyword_search=True,
        domain_aliases=("ccgp-sichuan.gov.cn", "www.ccgp-sichuan.gov.cn"),
        channels=(
            ChannelSpec("00101", "采购公告"),
            ChannelSpec("00102", "结果公告"),
        ),
    ),
    TenderSourceSpec(
        id="ggzyjy_sichuan",
        name="四川省公共资源交易信息网",
        region="四川",
        net_id="water",
        net_name="政务采购 / 公共资源",
        industry="公共资源",
        origin="https://ggzyjy.sc.gov.cn",
        home_url="https://ggzyjy.sc.gov.cn/ycpb/moreinfomenu.html",
        engine_mode="hybrid",
        supports_keyword_search=False,
        domain_aliases=("ggzyjy.sc.gov.cn",),
        channels=(
            ChannelSpec("jyxx", "交易信息"),
        ),
    ),
    # ==================== 湖南 ====================
    TenderSourceSpec(
        id="ccgp_hunan",
        name="湖南省政府采购网",
        region="湖南",
        net_id="water",
        net_name="政务采购 / 公共资源",
        industry="综合政务",
        origin="http://www.ccgp-hunan.gov.cn",
        home_url="http://www.ccgp-hunan.gov.cn/",
        engine_mode="hybrid",
        supports_keyword_search=True,
        domain_aliases=("ccgp-hunan.gov.cn", "www.ccgp-hunan.gov.cn"),
        channels=(
            ChannelSpec("prcmNotices", "采购公告"),
            ChannelSpec("dealNotices", "中标成交公告"),
        ),
    ),
    TenderSourceSpec(
        id="hnsggzy_com",
        name="湖南省公共资源交易服务平台",
        region="湖南",
        net_id="water",
        net_name="政务采购 / 公共资源",
        industry="公共资源",
        origin="https://www.hnsggzy.com",
        home_url="https://www.hnsggzy.com/",
        engine_mode="hybrid",
        supports_keyword_search=False,
        domain_aliases=("hnsggzy.com", "www.hnsggzy.com"),
        channels=(
            ChannelSpec("jyxx", "交易信息"),
        ),
    ),
    # ==================== 湖北 ====================
    TenderSourceSpec(
        id="ccgp_hubei",
        name="中国湖北政府采购网",
        region="湖北",
        net_id="water",
        net_name="政务采购 / 公共资源",
        industry="综合政务",
        origin="http://www.ccgp-hubei.gov.cn",
        home_url="http://www.ccgp-hubei.gov.cn/notice/cggg/pzbgg/index_1.html",
        engine_mode="http",
        supports_keyword_search=False,
        domain_aliases=("ccgp-hubei.gov.cn", "www.ccgp-hubei.gov.cn"),
        channels=(
            ChannelSpec("pzbgg", "省级招标公告"),
            ChannelSpec("fpzbgg", "市县招标公告"),
        ),
    ),
    # ==================== 河北 ====================
    TenderSourceSpec(
        id="ccgp_hebei",
        name="河北省政府采购网",
        region="河北",
        net_id="water",
        net_name="政务采购 / 公共资源",
        industry="综合政务",
        origin="http://www.ccgp-hebei.gov.cn",
        home_url="http://www.ccgp-hebei.gov.cn/province/cggg/zbgg/",
        engine_mode="http",
        supports_keyword_search=True,
        domain_aliases=("ccgp-hebei.gov.cn", "www.ccgp-hebei.gov.cn"),
        channels=(
            ChannelSpec("zbgg", "招标公告"),
            ChannelSpec("gzgg", "更正公告"),
        ),
    ),
    # ==================== 福建 ====================
    TenderSourceSpec(
        id="zfcg_fujian",
        name="福建省政府采购网",
        region="福建",
        net_id="water",
        net_name="政务采购 / 公共资源",
        industry="综合政务",
        origin="https://zfcg.czt.fujian.gov.cn",
        home_url="https://zfcg.czt.fujian.gov.cn/",
        engine_mode="hybrid",
        supports_keyword_search=True,
        domain_aliases=("zfcg.czt.fujian.gov.cn",),
        channels=(
            ChannelSpec("00101", "采购公告"),
            ChannelSpec("00102", "结果公告"),
        ),
    ),
    # ==================== 安徽 ====================
    TenderSourceSpec(
        id="ggzy_hefei",
        name="合肥市公共资源交易平台",
        region="安徽",
        net_id="water",
        net_name="政务采购 / 公共资源",
        industry="公共资源",
        origin="https://ggzy.hefei.gov.cn",
        home_url="https://ggzy.hefei.gov.cn/",
        engine_mode="http",
        supports_keyword_search=False,
        domain_aliases=("ggzy.hefei.gov.cn",),
        channels=(
            ChannelSpec("jyxx", "交易公告"),
        ),
    ),
    TenderSourceSpec(
        id="ggzy_huainan",
        name="淮南市公共资源交易中心",
        region="安徽",
        net_id="water",
        net_name="政务采购 / 公共资源",
        industry="公共资源",
        origin="https://jy.ggj.huainan.gov.cn",
        home_url="https://jy.ggj.huainan.gov.cn/",
        engine_mode="http",
        supports_keyword_search=False,
        domain_aliases=("jy.ggj.huainan.gov.cn", "ggj.huainan.gov.cn"),
        channels=(
            ChannelSpec("jyxx", "交易公告"),
        ),
    ),
    # ==================== 江西 ====================
    TenderSourceSpec(
        id="ggzy_jiangxi",
        name="江西省公共资源交易平台",
        region="江西",
        net_id="water",
        net_name="政务采购 / 公共资源",
        industry="公共资源",
        origin="https://ggzy.jiangxi.gov.cn",
        home_url="https://ggzy.jiangxi.gov.cn/",
        engine_mode="http",
        supports_keyword_search=False,
        domain_aliases=("ggzy.jiangxi.gov.cn", "jxsggzy.cn"),
        channels=(
            ChannelSpec("jyxx", "交易公告"),
        ),
    ),
    # ==================== 贵州 ====================
    TenderSourceSpec(
        id="ggzy_guizhou",
        name="贵州省公共资源交易云",
        region="贵州",
        net_id="water",
        net_name="政务采购 / 公共资源",
        industry="公共资源",
        origin="https://ggzy.guizhou.gov.cn",
        home_url="https://ggzy.guizhou.gov.cn/",
        engine_mode="hybrid",
        supports_keyword_search=False,
        domain_aliases=("ggzy.guizhou.gov.cn",),
        channels=(
            ChannelSpec("jyxx", "交易公告"),
        ),
    ),
    # ==================== 甘肃 ====================
    TenderSourceSpec(
        id="ggzy_gansu",
        name="甘肃省公共资源交易网",
        region="甘肃",
        net_id="water",
        net_name="政务采购 / 公共资源",
        industry="公共资源",
        origin="https://ggzyjy.gansu.gov.cn",
        home_url="https://ggzyjy.gansu.gov.cn/",
        engine_mode="http",
        supports_keyword_search=False,
        domain_aliases=("ggzyjy.gansu.gov.cn",),
        channels=(
            ChannelSpec("jyxx", "交易公告"),
        ),
    ),
    # ==================== 新疆 ====================
    TenderSourceSpec(
        id="ggzy_xinjiang",
        name="新疆公共资源交易网",
        region="新疆",
        net_id="water",
        net_name="政务采购 / 公共资源",
        industry="公共资源",
        origin="https://ggzy.xinjiang.gov.cn",
        home_url="https://ggzy.xinjiang.gov.cn/",
        engine_mode="http",
        supports_keyword_search=False,
        domain_aliases=("ggzy.xinjiang.gov.cn",),
        channels=(
            ChannelSpec("jyxx", "交易公告"),
        ),
    ),
    # ==================== 重庆 ====================
    TenderSourceSpec(
        id="ccgp_chongqing",
        name="重庆市公共资源交易网（政府采购/工程）",
        region="重庆",
        net_id="water",
        net_name="政务采购 / 公共资源",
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
)

_SOURCE_BY_ID: dict[str, TenderSourceSpec] = {s.id: s for s in SOURCES}
_NET_BY_ID: dict[str, NetSpec] = {n.id: n for n in NETS}

_REGION_ORDER: tuple[str, ...] = (
    "全国", "北京", "广东", "山东", "四川", "湖南", "湖北", "河北",
    "福建", "安徽", "江西", "贵州", "甘肃", "新疆", "重庆",
)

# 默认全网无关键词采集时的核心精选高可用源（优先官方公开政采/公资与央企直采源）
DEFAULT_CRAWL_SOURCE_IDS: tuple[str, ...] = (
    "ccgp_gov",
    "ggzy_gov",
    "sgcc_ecp",
    "chinapost_11185",
    "guotie_95306",
    "ccgp_beijing",
    "ggzyfw_beijing",
    "gdgpo_gov",
    "ccgp_sichuan",
    "ccgp_hunan",
    "ccgp_hebei",
    "csg_supply",
    "chnenergy_bid",
)

# 填写关键词但未指定特定站点/地区时，优先调度的官方公开政采/公资与央企核心检索源
# （纯商业会员/验证码聚合站保留在目录中供按需点选或“带词直达官网”，不参与默认自动群采）
DEFAULT_KEYWORD_SEARCH_SOURCE_IDS: tuple[str, ...] = (
    "ccgp_gov",
    "ggzy_gov",
    "sgcc_ecp",
    "chinapost_11185",
    "guotie_95306",
    "ccgp_beijing",
    "ggzyfw_beijing",
    "gdgpo_gov",
    "ccgp_sichuan",
    "ccgp_hunan",
    "zfcg_fujian",
    "ccgp_hebei",
    "csg_supply",
    "chnenergy_bid",
    "ispacechina_bd",
)

_KW_SPLIT_RE = re.compile(r"[,，;；、\s]+")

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
    by_net: dict[str, list[str]] = {}
    for s in SOURCES:
        by_net.setdefault(s.net_id, []).append(s.id)
    return [
        {
            "id": net.id,
            "name": net.name,
            "summary": net.summary,
            "source_ids": by_net.get(net.id, list(net.source_ids)),
            "source_count": len(by_net.get(net.id, list(net.source_ids))),
        }
        for net in NETS
    ]


def list_regions() -> list[dict[str, Any]]:
    """汇总已接入招采站点的地区分布及各地区站点数量。"""
    grouped: dict[str, list[TenderSourceSpec]] = {}
    for s in SOURCES:
        grouped.setdefault(s.region, []).append(s)

    ordered_keys = [r for r in _REGION_ORDER if r in grouped]
    for r in grouped:
        if r not in ordered_keys:
            ordered_keys.append(r)

    return [
        {
            "region": r,
            "source_ids": [s.id for s in grouped[r]],
            "source_count": len(grouped[r]),
            "searchable_count": sum(1 for s in grouped[r] if s.supports_keyword_search),
        }
        for r in ordered_keys
    ]


def list_sources(net_id: str | None = None, region: str | None = None) -> list[TenderSourceSpec]:
    items = list(SOURCES)
    if net_id and net_id != "all":
        if net_id.startswith("region:"):
            target_region = net_id[len("region:"):].strip()
            if target_region and target_region != "all":
                items = [s for s in items if s.region == target_region]
        else:
            items = [s for s in items if s.net_id == net_id]
    if region and region != "all":
        items = [s for s in items if s.region == region]
    return items


def select_default_source_ids(keywords: str = "", must_contain_keywords: str = "") -> list[str]:
    """未显式指定站点/地区时选择默认调度源：有关键词时优先站内检索源与主题相关源。"""
    kw_tokens = [
        k.strip()
        for k in _KW_SPLIT_RE.split(f"{keywords or ''} {must_contain_keywords or ''}")
        if k.strip()
    ]
    if not kw_tokens:
        return [sid for sid in DEFAULT_CRAWL_SOURCE_IDS if sid in _SOURCE_BY_ID]

    selected: list[str] = [sid for sid in DEFAULT_KEYWORD_SEARCH_SOURCE_IDS if sid in _SOURCE_BY_ID]
    seen = set(selected)

    # 若关键词与某些垂类站点名称、行业或地区直接相关（例如搜「心理」自动纳入北京青少年法律与心理咨询服务中心），一并调度
    extra_added = 0
    for s in SOURCES:
        if s.id in seen:
            continue
        blob = f"{s.name} {s.industry} {s.region}".lower()
        if any(len(tok) >= 2 and tok.lower() in blob for tok in kw_tokens):
            selected.append(s.id)
            seen.add(s.id)
            extra_added += 1
            if extra_added >= 4:
                break
    return selected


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


def compute_ggzy_deal_time(
    start_dt: datetime.datetime | None = None,
    end_dt: datetime.datetime | None = None,
) -> str:
    """将时间回溯区间映射为全国公共资源交易平台 DEAL_TIME 参数。"""
    if start_dt is None or end_dt is None:
        return "03"
    hours = max(1.0, (end_dt - start_dt).total_seconds() / 3600.0)
    if hours <= 72:
        return "02"  # 近三天
    if hours <= 240:
        return "03"  # 近十天
    if hours <= 720:
        return "04"  # 近一月
    return "05"      # 近三月


def build_channel_list_url(
    spec: TenderSourceSpec,
    channel_code: str,
    page: int = 1,
    keyword: str = "",
    start_dt: datetime.datetime | None = None,
    end_dt: datetime.datetime | None = None,
) -> str:
    """按各平台协议拼接指定栏目与页码的公开列表/站内检索地址。"""
    p = max(1, int(page or 1))
    kw_clean = (keyword or "").strip()
    kw_encoded = quote(kw_clean)

    if spec.id == "ccgp_gov":
        now = end_dt or datetime.datetime.now()
        start = start_dt or (now - datetime.timedelta(days=7))
        s_str = quote(start.strftime("%Y:%m:%d"), safe="")
        e_str = quote(now.strftime("%Y:%m:%d"), safe="")
        bid_type = channel_code if channel_code else "0"
        return (
            f"https://search.ccgp.gov.cn/bxsearch?searchtype=1&page_index={p}"
            f"&bidSort=0&buyerName=&projectId=&pinMu=0&bidType={bid_type}"
            f"&dbselect=bidx&kw={kw_encoded}&start_time={s_str}&end_time={e_str}"
            "&timeType=6&displayZone=&zoneId=&pppStatus=0&agentName="
        )
    if spec.id == "ggzy_gov":
        deal_time = compute_ggzy_deal_time(start_dt, end_dt)
        deal_type = channel_code if channel_code in ("01", "02") else "02"
        if kw_clean:
            return (
                f"https://www.ggzy.gov.cn/deal/dealList.html"
                f"?DEAL_TIME={deal_time}&HEADER_DEAL_TYPE={deal_type}&FINDTXT={kw_encoded}"
            )
        return (
            f"https://www.ggzy.gov.cn/deal/dealList.html"
            f"?DEAL_TIME={deal_time}&HEADER_DEAL_TYPE={deal_type}"
        )
    if spec.id in ("zbytb_com", "qdcg_zbytb", "dlzb_com"):
        if kw_clean:
            return f"{spec.origin}/zb/search.php?kw={kw_encoded}&page={p}"
        if p <= 1:
            return f"{spec.origin}/zb/"
        return f"{spec.origin}/zb/list.php?page={p}"
    if spec.id == "chinamae_com":
        if kw_clean:
            return f"{spec.origin}/purchases-search/?scout={kw_encoded}&page={p}"
        return f"{spec.origin}/purchases-search/?page={p}"
    if spec.id == "bidcenter_cn":
        if kw_clean:
            return f"https://search.bidcenter.com.cn/search?keywords={kw_encoded}&page={p}"
        return spec.home_url
    if spec.id == "ispacechina_bd":
        if kw_clean:
            return f"{spec.origin}/searchIndex.do?keyword={kw_encoded}&pageNo={p}"
        return f"{spec.origin}/searchIndex.do?pageNo={p}"
    if spec.id == "sinochem_scm":
        if kw_clean:
            return f"{spec.origin}/hpc/index.html#/noticeSearch?title={kw_encoded}"
        return spec.home_url
    if spec.id == "qianlima_com":
        if kw_clean:
            return f"https://www.qianlima.com/zb/search/?kw={kw_encoded}&page={p}"
        return spec.home_url
    if spec.id == "yfbzb_com":
        if kw_clean:
            return f"{spec.origin}/search?keywords={kw_encoded}"
        return spec.home_url
    if spec.id == "ccgp_hebei":
        if kw_clean:
            return f"{spec.origin}/was5/web/search?channelid=240117&searchword={kw_encoded}&page={p}"
        code = channel_code or "zbgg"
        if p <= 1:
            return f"{spec.origin}/province/cggg/{code}/index.html"
        return f"{spec.origin}/province/cggg/{code}/index_{p - 1}.html"
    if spec.id == "gdgpo_gov":
        if kw_clean:
            return f"{spec.origin}/maincms-web/fullSearchingGd?searchKey={kw_encoded}"
        return f"{spec.origin}/maincms-web/noticeGd"
    if spec.id == "ccgp_beijing":
        if p <= 1 and (not channel_code or channel_code == "sjzfcggg"):
            return spec.home_url or f"{spec.origin}/"
        code = channel_code or "sjzfcggg"
        if p <= 1:
            return f"{spec.origin}/xxgg/{code}/index.html"
        return f"{spec.origin}/xxgg/{code}/index_{p - 1}.html"
    if spec.id == "ggzyfw_beijing":
        code = channel_code or "jyxxggjtbyqs"
        if p <= 1:
            return f"{spec.origin}/{code}/index.html"
        return f"{spec.origin}/{code}/index_{p}.html"
    if spec.id == "ruc_cgzx":
        code = channel_code or "hwlcggg"
        if p <= 1:
            return f"{spec.origin}/cggg/{code}/index.htm"
        return f"{spec.origin}/cggg/{code}/index{p}.htm"
    if spec.id == "bj1993_net":
        return f"{spec.origin}/news1/news.php?class2={channel_code or '8'}&page={p}"
    if spec.id == "cntcitc_cn":
        return f"{spec.origin}/more.html?chanType=3&chanId={channel_code or '12'}&page={p}"
    if spec.id == "ccgp_hubei":
        code = channel_code or "pzbgg"
        return f"{spec.origin}/notice/cggg/{code}/index_{p}.html"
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
