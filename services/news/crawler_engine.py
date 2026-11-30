"""「六张网」招投标多源异步采集与结构化解析引擎。

设计特点：
1. 原生异步 httpx + BeautifulSoup 站点专属解析器覆盖政采、公资、南网、国能、中化、国铁、邮政、国航、烟草、金采等平台；
2. 针对国家电网 ecpwcmcore 公开接口实现 5 类公告附件地址自动推导，针对中国邮政实现内嵌 PDF 提取；
3. 支持站内关键词透传检索、多页翻页、时间窗口自动早停、跨平台标题 MD5 指纹去重；
4. 内置熔断器、低频随机节奏与安全门禁感知（遇到验证码/登录墙立即合规中止并报告）；
5. 未知自定义 URL 自动回退通用 HTML 解析器，保持向后兼容。
"""
from __future__ import annotations

import asyncio
from collections.abc import Callable
import datetime
import inspect
import json
import logging
import re
import threading
from typing import Any
from urllib.parse import parse_qs, quote, urljoin, urlparse

import httpx
from bs4 import BeautifulSoup

from services.news.catalog import (
    ChannelSpec,
    TenderSourceSpec,
    build_channel_list_url,
    compute_ggzy_deal_time,
    get_source,
    list_sources,
    resolve_source_by_url_or_id,
    select_default_source_ids,
)
from services.news.extractor import (
    build_structured_notice,
    judge_date,
    normalize_pub_date,
    window_bounds,
)
from services.news.guard import (
    GLOBAL_BREAKER,
    CrawlPacer,
    detect_compliance_gate,
    guarded_browser_session,
    is_browser_available,
)
from services.news.html_cleaner import html_to_text
from services.news.identity import content_id

logger = logging.getLogger(__name__)

DEFAULT_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
    ),
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.8,*/*;q=0.7",
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
}

SGCC_CORE = "https://ecp.sgcc.com.cn/ecp2.0/ecpwcmcore/"
SGCC_MENU_IDS: dict[str, str] = {
    "tender": "2018032700291334",
    "prequal": "2018032700290425",
    "purchase": "2018032900295987",
    "candidate": "2018060501171107",
    "award": "2018060501171111",
}
CCGP_CQ_CHANNEL_TYPES: dict[str, str] = {
    "procument-notice": "100,200,201,202,203,204,205,206,207,309,400,401,402,3091,4001",
    "result-notice": "300,301,302,303,304,305,306,307,308",
    "correction-notice": "400,401,402",
}
CNPC_MODULE_URLS: dict[str, str] = {
    "zbgg": "https://www.cnpcbidding.com/#/tenders",
    "zgys": "https://www.cnpcbidding.com/#/tenders",
    "gk_hxr": "https://www.cnpcbidding.com/#/candidate",
    "yq_hxr": "https://www.cnpcbidding.com/#/candidate",
    "gk_jg": "https://www.cnpcbidding.com/#/candidate",
    "yq_jg": "https://www.cnpcbidding.com/#/candidate",
}

_KEYWORD_SPLIT_RE = re.compile(r"[,，;；、\s]+")
_BLOCKED_HTTP_CODES = {401, 403, 412}
_GONE_HTTP_CODES = {404, 410}
_BROWSER_THREAD_LOCK = threading.Lock()

FREECMS_API_CONFIGS: dict[str, dict[str, str]] = {
    "gdgpo_gov": {
        "api_url": "https://gdgpo.czt.gd.gov.cn/freecms/rest/v1/notice/selectInfoMoreChannel.do",
        "site_id": "cd64e06a-21a7-4620-aebc-0576bab7e07a",
        "channel_id": "fca71be5-fc0c-45db-96af-f513e9abda9d",
        "referer": "https://gdgpo.czt.gd.gov.cn/cms-gd/site/guangdong/xinxigongkai/index.html",
    },
    "ccgp_sichuan": {
        "api_url": "https://www.ccgp-sichuan.gov.cn/freecms/rest/v1/notice/selectInfoMoreChannel.do",
        "site_id": "94c965cc-c55d-4f92-8469-d5875c68bd04",
        "channel_id": "c5bff13f-21ca-4dac-b158-cb40accd3035",
        "referer": "https://www.ccgp-sichuan.gov.cn/maincms-web/list?type=notice",
    },
    "zfcg_fujian": {
        "api_url": "https://zfcg.czt.fujian.gov.cn/freecms/rest/v1/notice/selectInfoMoreChannel.do",
        "site_id": "fujian",
        "channel_id": "",
        "referer": "https://zfcg.czt.fujian.gov.cn/",
    },
}

_BOILERPLATE_LINK_PATTERNS = (
    "关于我们", "联系我们", "网站地图", "隐私政策", "版权声明", "免责声明",
    "公网安备", "icp备", "网站标识码", "无障碍浏览", "政务服务网", "主办单位",
    "技术支持", "帮助中心", "使用帮助", "意见反馈", "友情链接", "客户端下载",
    "用户协议", "服务条款", "忘记密码", "立即注册", "供应商登录", "采购人登录",
    "上一页", "下一页", "首页", "尾页", "查看更多", "更多>>", "点击查看",
)

_NOTICE_TITLE_HINTS = (
    "招标", "采购", "公告", "公示", "磋商", "询价", "谈判", "比选", "竞价",
    "竞谈", "成交", "中标", "候选人", "更正", "变更", "流标", "废标", "终止",
    "单一来源", "资格预审", "寻源", "征集", "项目", "服务", "工程", "设备",
    "预算", "采购意向", "竞争性", "委托", "遴选", "入围", "框架协议",
)


def _dedupe_search_terms(keywords: str, must_contain_keywords: str = "") -> list[str]:
    """提取去重后的站内检索主词列表（跳过已被更短主词包含的复合词，最多取 2 词）。"""
    raw = [k.strip() for k in _KEYWORD_SPLIT_RE.split(keywords or "") if k.strip()]
    if not raw:
        raw = [k.strip() for k in _KEYWORD_SPLIT_RE.split(must_contain_keywords or "") if k.strip()]
    deduped: list[str] = []
    for kw in raw:
        low = kw.lower()
        if any(prev.lower() in low for prev in deduped):
            continue
        deduped.append(kw)
        if len(deduped) >= 2:
            break
    return deduped


def _is_spa_shell(html: str) -> bool:
    """判断静态响应是否为需要前端 JS 渲染的空壳 SPA 页面。"""
    if not html:
        return False
    low = html.lower()
    has_spa_root = any(
        marker in low
        for marker in (
            'id="app"', "id='app'", 'id="root"', "id='root'",
            "enable javascript", "请开启javascript", "浏览器不支持javascript",
            "window.__nuxt__", "window.__initial_state__", "chunk-vendors",
        )
    )
    if not has_spa_root:
        return False
    # 剥离 script/style 后正文中文极少则判定为纯 SPA 空壳
    stripped = re.sub(r"<(script|style)[^>]*>.*?</\1>", " ", html, flags=re.I | re.S)
    stripped = re.sub(r"<[^>]+>", " ", stripped)
    zh_chars = re.findall(r"[\u4e00-\u9fff]", stripped)
    return len(zh_chars) < 120


def format_crawl_error(exc: BaseException) -> str:
    """将底层网络/HTTP 异常转译为可读中文，避免空串或冗长英文链接。"""
    if isinstance(exc, httpx.ReadTimeout):
        return "目标站点响应超时，请稍后重试或点击「网页端打开」查看"
    if isinstance(exc, httpx.ConnectTimeout):
        return "连接目标站点超时，请检查网络或点击「网页端打开」查看"
    if isinstance(exc, httpx.TimeoutException):
        return "请求目标站点超时，请稍后重试"
    if isinstance(exc, httpx.HTTPStatusError):
        code = exc.response.status_code if exc.response is not None else 0
        if code in _BLOCKED_HTTP_CODES:
            return f"站点启用动态安全防护（HTTP {code}），请点击「网页端打开」在浏览器查看"
        if code in _GONE_HTTP_CODES:
            return f"该平台栏目地址已改版迁移（HTTP {code}），请点击「网页端打开」直接查看"
        if 500 <= code < 600:
            return f"目标站点服务器繁忙（HTTP {code}），请稍后重试"
        return f"目标站点返回异常状态（HTTP {code}）"
    if isinstance(exc, httpx.ConnectError):
        raw_low = str(exc).lower()
        if any(k in raw_low for k in ("getaddrinfo", "11001", "name or service not known", "nodename nor servname")):
            return "站点域名暂时无法解析，请点击「网页端打开」或检查网络"
        if any(k in raw_low for k in ("ssl", "certificate", "tls")):
            return "站点证书校验异常，请点击「网页端打开」查看"
        return "无法连接到目标站点，请检查网络或稍后重试"
    if isinstance(exc, (httpx.RemoteProtocolError, httpx.NetworkError)):
        return "目标站点网络连接中断，请稍后重试"

    raw = " ".join(str(exc).split())
    if raw:
        raw = re.sub(r"\s*For more information check:\s*https?://\S+", "", raw, flags=re.IGNORECASE).strip()
    if raw:
        return raw[:180]
    return f"{type(exc).__name__}（网络请求异常）"


def split_sgcc_route(url: str) -> tuple[str, str]:
    """从国家电网详情页 hash 路由中拆出公告类型与纯数字公告 ID（忽略下划线后的菜单 ID）。"""
    fragment = urlparse(url or "").fragment
    parts = [p for p in fragment.split("/") if p]
    if len(parts) >= 3 and parts[0] == "doc" and "_" in parts[2]:
        notice_id = parts[2].split("_", 1)[0]
        if notice_id.isdigit():
            return parts[1], notice_id
    return "", ""


async def resolve_sgcc_attachments(
    detail_url: str,
    client: httpx.AsyncClient | None = None,
) -> dict[str, Any]:
    """根据国家电网详情地址查询公开附件下载地址列表。"""
    kind, notice_id = split_sgcc_route(detail_url)
    if not notice_id:
        return {"urls": [], "has_file": False, "note": "地址无公告编号"}

    endpoint_map = {
        "doc-spec": f"{SGCC_CORE}/index/getFile",
        "doc-com": f"{SGCC_CORE}/index/getFile",
        "doci-bid": f"{SGCC_CORE}/index/getNoticeBid",
        "doci-change": f"{SGCC_CORE}/index/getChangeBid",
        "doci-delay": f"{SGCC_CORE}/index/getDelayNoticeBid",
        "doci-win": f"{SGCC_CORE}/index/getNoticeWin",
    }
    api_url = endpoint_map.get(kind)
    if not api_url:
        return {"urls": [], "has_file": False, "note": "该栏目无独立附件接口"}

    async def _post_json(target_url: str, nid: str) -> dict[str, Any]:
        headers = {
            **DEFAULT_HEADERS,
            "Content-Type": "application/json",
            "Accept": "application/json",
            "Referer": "https://ecp.sgcc.com.cn/ecp2.0/portal/",
        }
        if client is not None:
            resp = await client.post(target_url, content=json.dumps(str(nid)), headers=headers)
            resp.raise_for_status()
            return resp.json()
        async with httpx.AsyncClient(timeout=20, follow_redirects=True) as temp_client:
            resp = await temp_client.post(target_url, content=json.dumps(str(nid)), headers=headers)
            resp.raise_for_status()
            return resp.json()

    try:
        body = await _post_json(api_url, notice_id)
        val = (body or {}).get("resultValue") or {}
        urls: list[str] = []

        def _is_true(flag: Any) -> bool:
            return str(flag).strip().lower() in ("1", "true")

        def _bid_url(notice_obj: dict[str, Any]) -> str | None:
            bid_id = (notice_obj or {}).get("ONLINE_BID_NOTICE_ID") or ""
            if not bid_id:
                return None
            det_id = (notice_obj or {}).get("PURPRJ_NOTICE_DET_ID") or ""
            return f"{SGCC_CORE}/index/downLoadBid?noticeId={bid_id}&noticeDetId={det_id}"

        if kind in ("doc-spec", "doc-com"):
            for item in val.get("files") or []:
                fid = (item or {}).get("firstPageFileId")
                if fid:
                    urls.append(f"{SGCC_CORE}/index/downLoad?fileId={fid}&a=b")
        elif kind == "doci-bid":
            notice = val.get("notice") or {}
            if notice.get("NOTICE_TYPE_NAME") == "招标邀请书":
                return {"urls": [], "has_file": False, "note": "招标邀请书需供应商登录后下载"}
            if _is_true(val.get("fileFlag")):
                u = _bid_url(notice)
                if u:
                    urls.append(u)
        elif kind == "doci-change":
            if _is_true(val.get("oriFileFlag")):
                u = _bid_url(val.get("origNotice") or {})
                if u:
                    urls.append(u)
        elif kind == "doci-delay":
            if _is_true(val.get("delayFileFlag")):
                u = _bid_url(val.get("delaynotice") or {})
                if u:
                    urls.append(u)
            if _is_true(val.get("fileFlag")):
                u = _bid_url(val.get("notice") or {})
                if u:
                    urls.append(u)
        elif kind == "doci-win":
            notice = val.get("notice") or {}
            if str(notice.get("HIDE_FLAG") or "") != "100038002" and _is_true(val.get("fileFlag")):
                win_id = notice.get("PURPRJ_NOTICE_ID") or ""
                if win_id:
                    urls.append(f"{SGCC_CORE}/index/downLoadWin?notice={win_id}")
                win_files = await _post_json(f"{SGCC_CORE}/index/getWinFile", notice_id)
                for f_item in ((win_files or {}).get("resultValue") or {}).get("files") or []:
                    fpath = (f_item or {}).get("FILE_PATH") or ""
                    fname = (f_item or {}).get("FILE_NAME") or ""
                    if fpath and fname:
                        urls.append(
                            f"{SGCC_CORE}/index/downLoadWinFile?filePath={quote(fpath, safe='')}&fileName={quote(fname, safe='')}"
                        )

        deduped: list[str] = []
        for u in urls:
            if u and u not in deduped:
                deduped.append(u)
        return {
            "urls": deduped,
            "has_file": bool(deduped),
            "note": f"附件 {len(deduped)} 个" if deduped else "无附件",
        }
    except Exception as exc:
        return {"urls": [], "has_file": False, "note": f"附件接口查询失败: {exc}"[:80]}


def parse_list_rows_by_source(source_id: str, html: str, base_url: str) -> list[dict[str, Any]]:
    """按具体平台 DOM 结构解析列表页，返回统一行字典列表。"""
    soup = BeautifulSoup(html or "", "html.parser")
    rows: list[dict[str, Any]] = []

    if source_id == "ccgp_gov":
        for li in soup.select("ul.vT-srch-result-list-bid li"):
            a = li.find("a", href=True)
            if not a:
                continue
            title = " ".join(a.get_text(" ", strip=True).split())
            href = urljoin(base_url, a["href"].strip())
            span = li.find("span")
            span_txt = span.get_text(" ", strip=True) if span else ""
            date_str = normalize_pub_date(span_txt)
            parts = [p.strip() for p in span_txt.split("|")]
            area = parts[-2] if len(parts) >= 4 else ""
            buyer = ""
            for p in parts:
                if "采购人：" in p or "采购人:" in p:
                    buyer = re.sub(r"^采购人[：:]\s*", "", p).strip()
            if title and href:
                rows.append({"title": title, "url": href, "pub_date": date_str, "area": area, "purchaser": buyer})
        return rows

    if source_id == "csg_supply":
        detail_codes = ("zbgg", "fzbgg", "zbhxrgs", "fbgg", "yjzjgg", "xygg")
        for li in soup.select("div.List2 li"):
            org = ""
            blue_a = li.select_one("a.Blue")
            if blue_a:
                org_txt = " ".join(blue_a.get_text(" ", strip=True).split())
                if org_txt.lower() not in ("[null]", "null"):
                    org = org_txt
            target_link = None
            for a in li.find_all("a", href=True):
                classes = a.get("class") or []
                if "Blue" in classes and not org:
                    org_txt = " ".join(a.get_text(" ", strip=True).split())
                    if org_txt.lower() not in ("[null]", "null"):
                        org = org_txt
                href = a["href"].strip()
                if "index.jhtml" in href:
                    continue
                if any(f"/{code}/" in href for code in detail_codes):
                    target_link = a
            if not target_link:
                continue
            title = " ".join(target_link.get_text(" ", strip=True).split())
            title_attr = (target_link.get("title") or "").strip()
            if (title.endswith("...") or title.endswith("…")) and title_attr and not title_attr.endswith("..."):
                title = title_attr
            date_span = li.select_one("span.Gray")
            date_str = normalize_pub_date(date_span.get_text(strip=True) if date_span else "")
            full_url = urljoin("https://www.bidding.csg.cn", target_link["href"].strip())
            if title and full_url:
                rows.append({"title": title, "url": full_url, "pub_date": date_str, "purchaser": org})
        return rows

    if source_id == "chnenergy_bid":
        for li in soup.select("ul.right-items li.right-item"):
            a = li.select_one("a.infolink") or li.find("a", href=True)
            if not a:
                continue
            title = " ".join(((a.get("title") or a.get_text(" ", strip=True)) or "").split())
            href = urljoin("https://www.chnenergybidding.com.cn", (a.get("href") or "").strip())
            r_span = li.select_one("span.r")
            date_str = normalize_pub_date(r_span.get_text(strip=True) if r_span else li.get_text(" ", strip=True))
            if title and href:
                rows.append({"title": title, "url": href, "pub_date": date_str})
        return rows

    if source_id == "sinochem_ebid":
        # 1) 中化商务数字化平台（化云数智 d.sinochemitc.com / hyszpt.com）
        for item in soup.select("div.notice-item"):
            title_el = item.select_one("p.title") or item.select_one(".title")
            if not title_el:
                continue
            title = " ".join(title_el.get_text(" ", strip=True).split())
            if not title:
                continue
            dt_el = item.select_one("div.date") or item.select_one(".date")
            date_str = normalize_pub_date(dt_el.get_text(" ", strip=True) if dt_el else item.get_text(" ", strip=True))
            if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", date_str):
                date_str = ""
            a = item.find("a", href=True)
            raw_href = (a.get("href") or "").strip() if a else ""
            if raw_href and raw_href not in ("#", "#/") and not raw_href.lower().startswith("javascript:"):
                href = urljoin(base_url or "https://hyszpt.com/", raw_href)
            else:
                href = base_url or "https://d.sinochemitc.com/"
            status_el = item.select_one("p.status")
            row_dict: dict[str, Any] = {"title": title, "url": href, "pub_date": date_str}
            if status_el:
                row_dict["project_status"] = " ".join(status_el.get_text(" ", strip=True).split())
            rows.append(row_dict)
        if rows:
            return rows

        # 2) 兼容旧版 CMS 列表结构（ul.search-list li）
        for li in soup.select("ul.search-list > li, ul.search-list li"):
            a = li.find("a", href=True)
            if not a:
                continue
            title = " ".join(((a.get("title") or a.get_text(" ", strip=True)) or "").split())
            href = urljoin(base_url or "https://d.sinochemitc.com/", a["href"].strip())
            p_time = li.select_one("p.time")
            date_str = normalize_pub_date(p_time.get_text(strip=True) if p_time else li.get_text(" ", strip=True))
            if title and href:
                rows.append({"title": title, "url": href, "pub_date": date_str})
        return rows

    if source_id == "tobacco_cgjy":
        for li in soup.select("ul.searchList li"):
            a = li.find("a", href=True)
            if not a:
                continue
            span_hover = li.select_one(".span_hover")
            raw_title = (
                (span_hover.get("title") or span_hover.get_text(" ", strip=True))
                if span_hover
                else (a.get("title") or a.get_text(" ", strip=True))
            )
            title = " ".join((raw_title or "").split())
            href = urljoin("https://cgjy.tobacco.com.cn", a["href"].strip())
            rel_dt = li.select_one(".release_date")
            date_str = normalize_pub_date(rel_dt.get_text(strip=True) if rel_dt else "")
            em = li.find("em")
            method = em.get_text(strip=True) if em else ""
            if title and href:
                rows.append({"title": title, "url": href, "pub_date": date_str, "purchase_method": method})
        return rows

    if source_id == "airchina_pur":
        for tr in soup.select("tbody#infoContent tr, table tr"):
            tds = tr.find_all("td")
            if len(tds) < 3:
                continue
            a = tds[1].find("a", href=True) or tr.find("a", href=True)
            if not a:
                continue
            title = " ".join(((a.get("title") or a.get_text(" ", strip=True)) or "").split())
            href = urljoin("https://pur.airchina.com.cn", a["href"].strip())
            date_str = normalize_pub_date(tds[-1].get_text(strip=True))
            if title and href:
                rows.append({"title": title, "url": href, "pub_date": date_str})
        return rows

    if source_id == "chinapost_11185":
        for li in soup.select("ul.newslist li"):
            a = li.find("a", href=True)
            if not a:
                continue
            h1 = a.find("h1")
            raw_title = a.get("title") or (h1.get_text(" ", strip=True) if h1 else a.get_text(" ", strip=True))
            title = " ".join((raw_title or "").split())
            href = urljoin("https://cg.11185.cn", a["href"].strip())
            dt_box = li.select_one("div.newsDate")
            date_raw = " ".join((dt_box.get_text(" ", strip=True) if dt_box else "").split())
            parts = date_raw.split()
            date_str = normalize_pub_date(f"{parts[0]}-{parts[1]}" if len(parts) >= 2 else date_raw)
            project_code, method, deadline = "", "", ""
            for info_li in li.select("ul.newsinfo li"):
                txt = info_li.get_text(" ", strip=True)
                if "项目编号" in txt:
                    project_code = re.split(r"[：:]", txt, maxsplit=1)[-1].strip()
                elif "采购方式" in txt:
                    method = re.split(r"[：:]", txt, maxsplit=1)[-1].strip()
                elif "截止时间" in txt:
                    deadline = re.split(r"[：:]", txt, maxsplit=1)[-1].strip()
            if title and href:
                rows.append({
                    "title": title,
                    "url": href,
                    "pub_date": date_str,
                    "project_code": project_code,
                    "purchase_method": method,
                    "tender_end_time": deadline,
                    "purchaser": "中国邮政",
                })
        return rows

    if source_id == "guotie_95306":
        for row_div in soup.select("div.text_con div.text_row"):
            a = row_div.select_one("div.htit a") or row_div.find("a")
            if not a:
                continue
            title = " ".join(((a.get("title") or a.get_text(" ", strip=True)) or "").split())
            onclick = a.get("onclick") or ""
            m = re.search(r"noticeDetailNotice\(['\"]([^'\"]+)['\"]\)", onclick)
            href = a.get("href") or ""
            if m:
                full_url = f"https://cg.95306.cn/baseinfor/notice/informationShow?id={m.group(1)}"
            elif href and not href.startswith("javascript:"):
                full_url = urljoin("https://cg.95306.cn", href)
            else:
                continue
            dt_spans = row_div.select("div.declare_time span")
            date_raw = dt_spans[1].get_text(strip=True) if len(dt_spans) >= 2 else row_div.get_text(" ", strip=True)
            date_str = normalize_pub_date(date_raw)
            if title and full_url:
                rows.append({"title": title, "url": full_url, "pub_date": date_str})
        return rows

    if source_id == "ggzy_gov":
        for item in soup.select(".publicont"):
            h4 = item.find("h4")
            a = h4.find("a", href=True) if h4 else item.find("a", href=True)
            if not a:
                continue
            title = " ".join(((a.get("title") or a.get_text(" ", strip=True)) or "").split())
            href = urljoin("https://www.ggzy.gov.cn", a["href"].strip())
            span_o = item.select_one(".span_o")
            date_str = normalize_pub_date(span_o.get_text(strip=True) if span_o else "")
            meta_p = item.select_one(".p_tw")
            meta_txt = meta_p.get_text(" ", strip=True) if meta_p else ""
            area = ""
            if "省份：" in meta_txt:
                area = meta_txt.split("省份：", 1)[1].split("来源平台")[0].strip()
            if title and href:
                rows.append({"title": title, "url": href, "pub_date": date_str, "area": area})
        return rows

    if source_id == "ccgp_chongqing":
        # 1) 重庆市公共资源交易网（www.cqggzy.com/trade/014005 等 SSR 列表）
        seen_cq: set[str] = set()
        for li in soup.find_all("li"):
            a = li.find("a", href=True)
            if not a:
                continue
            raw_href = (a.get("href") or "").strip()
            if "/trade/" not in raw_href or raw_href.rstrip("/").endswith(("/trade/014", "/trade/014001", "/trade/014002", "/trade/014004", "/trade/014005")):
                continue
            li_text = " ".join(li.get_text(" ", strip=True).split())
            dt_match = re.search(r"20\d{2}-\d{2}-\d{2}", li_text)
            if not dt_match:
                continue
            title = " ".join(((a.get("title") or a.get_text(" ", strip=True)) or "").split())
            if len(title) < 6:
                continue
            full_url = urljoin("https://www.cqggzy.com", raw_href)
            if full_url in seen_cq:
                continue
            seen_cq.add(full_url)
            type_el = li.select_one(".list-item-type")
            method_hint = type_el.get_text(strip=True) if type_el else ""
            rows.append({
                "title": title,
                "url": full_url,
                "pub_date": dt_match.group(0),
                "area": "重庆",
                "purchase_method": method_hint,
            })
        if rows:
            return rows

        # 2) 兼容旧版重庆政采列表结构（.notice-list-item）
        for item in soup.select(".notice-list-item"):
            heading = item.select_one(".list-group-item-heading")
            if not heading:
                continue
            title = " ".join(heading.get_text(" ", strip=True).split())
            a = item.find("a", href=True)
            href = urljoin("https://www.ccgp-chongqing.gov.cn", a["href"].strip()) if a else base_url
            dt_el = item.select_one(".display-date")
            date_str = normalize_pub_date(dt_el.get_text(strip=True) if dt_el else "")
            area_el = item.select_one(".tag-area")
            method_el = item.select_one(".tag-purchase")
            buyer_el = item.select_one(".buyer")
            agency_el = item.select_one(".agency")
            rows.append({
                "title": title,
                "url": href,
                "pub_date": date_str,
                "area": (area_el.get_text(strip=True) if area_el else "") or "重庆",
                "purchase_method": method_el.get_text(strip=True) if method_el else "",
                "purchaser": re.sub(r"^采购人[：:]\s*", "", buyer_el.get_text(strip=True)) if buyer_el else "",
                "agency": re.sub(r"^代理机构[：:]\s*", "", agency_el.get_text(strip=True)) if agency_el else "",
            })
        return rows

    if source_id == "cfcpn_fin":
        for item in soup.select("div.cfcpn-list-main"):
            a = item.select_one("a.cfcpn-notice-title") or item.find("a", href=True)
            if not a:
                continue
            title = " ".join(((a.get("title") or a.get_text(" ", strip=True)) or "").split())
            href = urljoin("http://www.cfcpn.com", (a.get("href") or "").strip())
            dt_el = item.select_one("h6.cfcpn-list-date")
            date_str = normalize_pub_date(dt_el.get_text(strip=True) if dt_el else "")
            if title and href and not href.startswith("javascript:"):
                rows.append({"title": title, "url": href, "pub_date": date_str})
        return rows

    if source_id == "sgcc_ecp":
        sgcc_base = base_url or "https://ecp.sgcc.com.cn/ecp2.0/portal/#/"
        for tr in soup.select("tbody tr"):
            tds = tr.find_all("td")
            if len(tds) < 4:
                continue
            title = " ".join(tds[0].get_text(" ", strip=True).split())
            if not title:
                span_t = tds[0].find("span", attrs={"title": True})
                title = " ".join((span_t.get("title") or "").split()) if span_t else ""
            if not title:
                continue
            project_code = " ".join(tds[1].get_text(" ", strip=True).split())
            project_status = " ".join(tds[2].get_text(" ", strip=True).split())
            date_str = normalize_pub_date(tds[-1].get_text(" ", strip=True))
            if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", date_str):
                date_str = normalize_pub_date(tr.get_text(" ", strip=True))
                if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", date_str):
                    date_str = ""

            a = tds[0].find("a", href=True) or tr.find("a", href=True)
            raw_href = (a.get("href") or "").strip() if a else ""
            data_url = (
                tr.get("data-url")
                or tr.get("data-href")
                or tds[0].get("data-url")
                or tds[0].get("data-href")
                or ""
            ).strip()
            data_id = (
                tr.get("data-notice-id")
                or tr.get("data-id")
                or tds[0].get("data-notice-id")
                or tds[0].get("data-id")
                or ""
            ).strip()
            if raw_href and raw_href not in ("#", "#/") and not raw_href.lower().startswith("javascript:"):
                full_url = urljoin(sgcc_base, raw_href)
            elif data_url:
                full_url = urljoin(sgcc_base, data_url)
            elif data_id:
                kind = (
                    tr.get("data-kind")
                    or tr.get("data-doc-type")
                    or tds[0].get("data-kind")
                    or "doci-bid"
                ).strip()
                menu_id = (tr.get("data-menu-id") or tds[0].get("data-menu-id") or "0").strip()
                route_id = data_id if "_" in data_id else f"{data_id}_{menu_id}"
                full_url = f"https://ecp.sgcc.com.cn/ecp2.0/portal/#/doc/{kind}/{route_id}"
            else:
                full_url = sgcc_base

            rows.append({
                "title": title,
                "url": full_url,
                "pub_date": date_str,
                "project_code": project_code,
                "project_status": project_status,
            })
        return rows

    if source_id == "huaneng_ec":
        for tr in soup.select("tr.ant-table-row"):
            tds = tr.find_all("td")
            if not tds:
                continue
            title = " ".join(tds[0].get_text(" ", strip=True).split())
            if not title:
                continue
            date_str = normalize_pub_date(tds[-1].get_text(" ", strip=True))
            if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", date_str):
                date_str = normalize_pub_date(tr.get_text(" ", strip=True))
                if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", date_str):
                    date_str = ""
            row_id = (tr.get("data-row-key") or "").strip()
            a = tds[0].find("a", href=True) or tr.find("a", href=True)
            raw_href = (a.get("href") or "").strip() if a else ""
            if row_id:
                full_url = f"https://ec.chng.com.cn/channel/home/#/detail?id={row_id}"
            elif raw_href and raw_href not in ("#", "#/") and not raw_href.lower().startswith("javascript:"):
                full_url = urljoin(base_url or "https://ec.chng.com.cn", raw_href)
            else:
                full_url = base_url or "https://ec.chng.com.cn/channel/home/#/purchase"
            rows.append({"title": title, "url": full_url, "pub_date": date_str})
        return rows

    if source_id == "chinatelecom_sun":
        for tr in soup.select("tr.el-table__row"):
            tds = tr.find_all("td")
            if len(tds) < 2:
                continue
            title_el = tr.select_one("div.noticeTitle") or tds[0]
            text_title = " ".join(title_el.get_text(" ", strip=True).split())
            attr_title = " ".join((title_el.get("title") or "").split())
            title = attr_title if len(attr_title) > len(text_title) else text_title
            if not title:
                continue
            date_str = normalize_pub_date(tds[-1].get_text(" ", strip=True))
            if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", date_str):
                date_str = normalize_pub_date(tr.get_text(" ", strip=True))
                if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", date_str):
                    date_str = ""
            a = title_el.find("a", href=True) or tr.find("a", href=True)
            raw_href = (a.get("href") or "").strip() if a else ""
            data_url = (tr.get("data-url") or title_el.get("data-url") or "").strip()
            data_id = (tr.get("data-id") or title_el.get("data-id") or "").strip()
            if raw_href and raw_href not in ("#", "#/") and not raw_href.lower().startswith("javascript:"):
                full_url = urljoin(base_url or "https://caigou.chinatelecom.com.cn", raw_href)
            elif data_url:
                full_url = urljoin(base_url or "https://caigou.chinatelecom.com.cn", data_url)
            elif data_id:
                full_url = f"https://caigou.chinatelecom.com.cn/DeclareDetails?id={data_id}"
            else:
                full_url = base_url or "https://caigou.chinatelecom.com.cn/search"
            rows.append({"title": title, "url": full_url, "pub_date": date_str})
        return rows

    if source_id == "cnpc_bid":
        for box in soup.select("div.box_data"):
            title_el = box.select_one("div.contant")
            if not title_el:
                continue
            title = " ".join(title_el.get_text(" ", strip=True).split())
            if not title:
                continue
            direct_divs = box.find_all("div", recursive=False)
            last_div = direct_divs[-1] if direct_divs else None
            date_raw = last_div.get_text(" ", strip=True) if last_div else box.get_text(" ", strip=True)
            date_str = normalize_pub_date(date_raw)
            if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", date_str):
                date_str = normalize_pub_date(box.get_text(" ", strip=True))
                if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", date_str):
                    date_str = ""
            a = title_el.find("a", href=True) or box.find("a", href=True)
            raw_href = (a.get("href") or "").strip() if a else ""
            data_url = (box.get("data-url") or title_el.get("data-url") or "").strip()
            data_id = (box.get("data-id") or title_el.get("data-id") or "").strip()
            if raw_href and raw_href not in ("#", "#/") and not raw_href.lower().startswith("javascript:"):
                full_url = urljoin(base_url or "https://www.cnpcbidding.com", raw_href)
            elif data_url:
                full_url = urljoin(base_url or "https://www.cnpcbidding.com", data_url)
            elif data_id:
                full_url = f"https://www.cnpcbidding.com/#/detail?id={data_id}"
            else:
                full_url = base_url or "https://www.cnpcbidding.com/#/tenders"
            rows.append({"title": title, "url": full_url, "pub_date": date_str})
        return rows

    return parse_generic_list_rows(html, base_url)


def parse_generic_list_rows(html: str, base_url: str) -> list[dict[str, Any]]:
    """通用列表解析兜底：提取带有效中文标题与日期/招采特征的公开公告链接，自动剔除页眉页脚导航噪音。"""
    soup = BeautifulSoup(html or "", "html.parser")
    rows_priority: list[dict[str, Any]] = []
    rows_secondary: list[dict[str, Any]] = []
    seen: set[str] = set()

    for a in soup.find_all("a", href=True):
        href_raw = (a.get("href") or "").strip()
        if not href_raw or href_raw.startswith(("javascript:", "#", "mailto:", "tel:")):
            continue
        if a.find_parent(["footer", "nav"]):
            continue
        title = " ".join(((a.get("title") or a.get_text(" ", strip=True)) or "").split())
        if len(title) < 8 or len(title) > 220:
            continue
        if not re.search(r"[\u4e00-\u9fff]{4,}", title):
            continue
        title_low = title.lower()
        if any(bp in title_low for bp in _BOILERPLATE_LINK_PATTERNS):
            continue
        full_url = urljoin(base_url, href_raw)
        if full_url in seen:
            continue
        seen.add(full_url)

        row_container = a.find_parent(["li", "tr", "dd", "article"]) or a.parent
        parent_txt = ""
        if row_container is not None:
            raw_ptxt = " ".join(row_container.get_text(" ", strip=True).split())
            if len(raw_ptxt) <= 450:
                parent_txt = raw_ptxt
        if not parent_txt and a.parent is not None:
            raw_ptxt = " ".join(a.parent.get_text(" ", strip=True).split())
            if len(raw_ptxt) <= 450:
                parent_txt = raw_ptxt

        date_str = normalize_pub_date(parent_txt or title)
        valid_date = date_str if re.fullmatch(r"\d{4}-\d{2}-\d{2}", date_str) else ""
        has_notice_hint = any(hint in title for hint in _NOTICE_TITLE_HINTS)

        entry = {"title": title, "url": full_url, "pub_date": valid_date}
        if valid_date or has_notice_hint:
            rows_priority.append(entry)
        else:
            rows_secondary.append(entry)

    combined = rows_priority if len(rows_priority) >= 3 else (rows_priority + rows_secondary)
    return combined[:30]


def extract_detail_and_files(
    html: str,
    page_url: str,
    spec: TenderSourceSpec | None = None,
) -> tuple[str, list[str], str]:
    """从详情页 HTML 中提取清洗后正文（含 Markdown 表格）、附件链接列表与详情标题。"""
    soup = BeautifulSoup(html or "", "html.parser")
    detail_title = ""
    for t_sel in ("h1.s-title", "#title", "div.article-title", "h1", "h2.title"):
        t_node = soup.select_one(t_sel)
        if t_node and t_node.get_text(strip=True):
            candidate = " ".join(t_node.get_text(" ", strip=True).split())
            if 6 <= len(candidate) <= 220:
                detail_title = candidate
                break

    selectors = list(spec.detail_selectors) if spec and spec.detail_selectors else []
    selectors.extend([
        "article",
        "#noticeArea",
        ".vF_detail_content",
        "div.Content",
        "div.article-info",
        "div.a-content",
        "div.article_detail",
        "div.ewb-notice",
        "div.wrap-post",
        "div#mycontent",
        "div.detail-content",
        "div.content",
        "main",
    ])

    chosen_node = None
    for css in selectors:
        node = soup.select_one(css)
        if node and len(node.get_text(strip=True)) > 40:
            chosen_node = node
            break
    if chosen_node is None:
        chosen_node = soup.body or soup

    cleaned_text = html_to_text(str(chosen_node))

    file_urls: list[str] = []
    seen_urls: set[str] = set()
    hints = spec.file_hints if spec else (".pdf", ".doc", ".docx", ".xls", ".xlsx", ".zip", ".rar", ".7z", "download")
    base_for_files = "https://download.ccgp.gov.cn" if (spec and spec.id == "ccgp_gov") else page_url

    # 中国邮政内嵌 PDF iframe 特殊解析
    pdf_iframe = soup.find("iframe", id="pdfContainer")
    if pdf_iframe and pdf_iframe.get("src"):
        qs = parse_qs(urlparse(pdf_iframe["src"]).query)
        if qs.get("file"):
            pdf_url = urljoin(page_url, qs["file"][0])
            seen_urls.add(pdf_url)
            file_urls.append(pdf_url)

    # 国家电网 app-downfile 附件区（真实链接写入 file_urls，纯文件名回填正文供 annex_names 提取）
    for a in soup.select("app-downfile a"):
        href = (a.get("href") or "").strip()
        name = " ".join(a.get_text(" ", strip=True).split())
        if href and href not in ("#", "#/") and not href.lower().startswith("javascript:"):
            full_u = urljoin(base_for_files, href)
            if full_u not in seen_urls:
                seen_urls.add(full_u)
                file_urls.append(full_u)
        elif name:
            if name not in cleaned_text:
                cleaned_text = f"{cleaned_text}\n附件：{name}".strip()

    search_scope = soup if (spec and spec.id in ("ccgp_gov", "airchina_pur", "ggzy_gov", "cfcpn_fin")) else chosen_node
    for a in search_scope.find_all("a", href=True):
        href = (a.get("href") or "").strip()
        if not href or href.startswith(("javascript:", "#")):
            continue
        lower_href = href.lower()
        classes_str = " ".join(a.get("class") or []).lower()
        if "bizdownload" in classes_str or any(h in lower_href for h in hints):
            full_u = urljoin(base_for_files, href)
            if full_u not in seen_urls:
                seen_urls.add(full_u)
                file_urls.append(full_u)

    if not cleaned_text and file_urls:
        cleaned_text = "该公告正文以内嵌文档/PDF形式发布，请直接下载附件或一键立项解析。"

    return cleaned_text, file_urls, detail_title


class TenderCrawlerEngine:
    """统一多源招投标采集引擎。"""

    def __init__(self, pace: str = "fast", timeout: float = 25.0) -> None:
        self.pacer = CrawlPacer(pace=pace)
        self.timeout = timeout

    def _new_site_pacer(self) -> CrawlPacer:
        """为并发单站创建独立节奏器，同时兼容测试对实例 self.pacer.wait 的 patch。"""
        site_pacer = CrawlPacer(pace=self.pacer.pace)
        if "wait" in self.pacer.__dict__:
            site_pacer.wait = self.pacer.wait  # type: ignore[method-assign]
        return site_pacer

    @staticmethod
    async def _emit_progress(
        progress_callback: Callable[[dict[str, Any]], Any] | None,
        payload: dict[str, Any],
    ) -> None:
        if progress_callback is None:
            return
        try:
            res = progress_callback(payload)
            if inspect.isawaitable(res):
                await res
        except Exception as cb_exc:
            logger.debug("采集进度回调忽略异常: %s", cb_exc)

    async def crawl(
        self,
        *,
        source_ids: list[str] | None = None,
        biz_nets: list[str] | None = None,
        regions: list[str] | None = None,
        custom_urls: list[str] | None = None,
        channel_codes: list[str] | None = None,
        keywords: str = "",
        exclude_keywords: str = "",
        must_contain_keywords: str = "",
        lookback_hours: int = 72,
        max_pages: int = 2,
        max_items_per_source: int = 25,
        existing_fingerprints: set[str] | None = None,
        strict_filter: bool = True,
        concurrency: int = 4,
        progress_callback: Callable[[dict[str, Any]], Any] | None = None,
    ) -> dict[str, Any]:
        target_specs: list[TenderSourceSpec] = []
        extra_urls: list[str] = []
        seen_spec_ids: set[str] = set()

        for region in regions or []:
            cleaned_r = (region or "").strip()
            if not cleaned_r or cleaned_r == "all":
                continue
            for s in list_sources(region=cleaned_r):
                if s.id not in seen_spec_ids:
                    seen_spec_ids.add(s.id)
                    target_specs.append(s)

        for net_id in biz_nets or []:
            for s in list_sources(net_id):
                if s.id not in seen_spec_ids:
                    seen_spec_ids.add(s.id)
                    target_specs.append(s)

        for token in (source_ids or []) + (custom_urls or []):
            resolved = resolve_source_by_url_or_id(token)
            if resolved:
                if resolved.id not in seen_spec_ids:
                    seen_spec_ids.add(resolved.id)
                    target_specs.append(resolved)
            elif token and token.strip().startswith(("http://", "https://")):
                extra_urls.append(token.strip())

        # 未指定任何来源时：填了关键词优先调度站内搜索与综合政采源，未填则调度精选高可用核心源
        if not target_specs and not extra_urls:
            for default_id in select_default_source_ids(
                keywords=keywords,
                must_contain_keywords=must_contain_keywords,
            ):
                spec = get_source(default_id)
                if spec and spec.id not in seen_spec_ids:
                    seen_spec_ids.add(spec.id)
                    target_specs.append(spec)

        search_terms = _dedupe_search_terms(keywords, must_contain_keywords)
        primary_kw = search_terms[0] if search_terms else ""
        precheck_keywords = [
            k.strip()
            for k in _KEYWORD_SPLIT_RE.split(f"{keywords or ''} {must_contain_keywords or ''}")
            if k.strip()
        ]

        # 填写关键词时，优先调度支持站内搜索的源站，加速有效结果产出
        if precheck_keywords and len(target_specs) > 1:
            target_specs.sort(
                key=lambda s: (
                    0 if s.supports_keyword_search else 1,
                    0 if s.engine_mode == "http" else 1,
                )
            )

        custom_targets = extra_urls[:5]
        total_sources = len(target_specs) + len(custom_targets)
        base_fps = set(existing_fingerprints or set())
        all_items: list[dict[str, Any]] = []
        errors: list[dict[str, str]] = []
        blocked: list[dict[str, str]] = []
        manual_portal_sites: list[dict[str, str]] = []
        duplicates_skipped = 0

        http_sem = asyncio.Semaphore(max(1, int(concurrency)))
        browser_sem = asyncio.Semaphore(1)
        completed_count = 0
        crawl_start_dt, crawl_end_dt = window_bounds(lookback_hours)

        async with httpx.AsyncClient(
            timeout=httpx.Timeout(self.timeout, connect=8.0),
            follow_redirects=True,
            headers=DEFAULT_HEADERS,
        ) as client:

            async def _run_spec(spec: TenderSourceSpec) -> dict[str, Any]:
                nonlocal completed_count
                spec_home = spec.home_url or spec.origin
                spec_search_url = ""
                if primary_kw and spec.supports_keyword_search:
                    first_ch_code = (
                        (channel_codes[0] if channel_codes else "")
                        or (spec.channels[0].code if spec.channels else "")
                    )
                    cand_search_url = build_channel_list_url(
                        spec,
                        first_ch_code,
                        page=1,
                        keyword=primary_kw,
                        start_dt=crawl_start_dt,
                        end_dt=crawl_end_dt,
                    )
                    if (
                        cand_search_url
                        and cand_search_url.startswith(("http://", "https://"))
                        and cand_search_url != spec_home
                    ):
                        spec_search_url = cand_search_url

                def _site_notice(payload: dict[str, str]) -> dict[str, str]:
                    if spec_search_url:
                        payload["search_url"] = spec_search_url
                    return payload

                if not GLOBAL_BREAKER.allow(spec.id):
                    st = GLOBAL_BREAKER.status_of(spec.id)
                    err_msg = f"源头处于连续失败冷却保护中（至 {st['open_until']}）"
                    await self._emit_progress(
                        progress_callback,
                        {
                            "type": "source_start",
                            "source_id": spec.id,
                            "site": spec.name,
                            "completed": completed_count,
                            "total_sources": total_sources,
                        },
                    )
                    completed_count += 1
                    await self._emit_progress(
                        progress_callback,
                        {
                            "type": "source_done",
                            "source_id": spec.id,
                            "site": spec.name,
                            "completed": completed_count,
                            "total_sources": total_sources,
                            "crawled_count": 0,
                            "duplicates": 0,
                            "status": "error",
                            "message": err_msg,
                        },
                    )
                    return {
                        "items": [],
                        "duplicates": 0,
                        "blocked": None,
                        "manual": None,
                        "error": _site_notice(
                            {
                                "site": spec.name,
                                "source_id": spec.id,
                                "home_url": spec_home,
                                "error": err_msg,
                            }
                        ),
                    }

                async with http_sem:
                    await self._emit_progress(
                        progress_callback,
                        {
                            "type": "source_start",
                            "source_id": spec.id,
                            "site": spec.name,
                            "completed": completed_count,
                            "total_sources": total_sources,
                        },
                    )
                    site_pacer = self._new_site_pacer()
                    local_fps = set(base_fps)
                    blocked_entry: dict[str, str] | None = None
                    manual_entry: dict[str, str] | None = None
                    error_entry: dict[str, str] | None = None
                    items: list[dict[str, Any]] = []
                    dups = 0
                    status = "ok"
                    message = ""

                    try:
                        src_res = await self._crawl_spec(
                            client=client,
                            spec=spec,
                            channel_codes=channel_codes,
                            keyword=primary_kw,
                            search_terms=search_terms,
                            precheck_keywords=precheck_keywords,
                            strict_filter=strict_filter,
                            lookback_hours=lookback_hours,
                            max_pages=max_pages,
                            max_items=max_items_per_source,
                            known_fps=local_fps,
                            pacer=site_pacer,
                            browser_sem=browser_sem,
                        )
                        items = list(src_res.get("items") or [])
                        dups = int(src_res.get("duplicates") or 0)
                        if src_res.get("blocked_reason"):
                            blocked_entry = _site_notice(
                                {
                                    "source_id": spec.id,
                                    "site": spec.name,
                                    "home_url": spec_home,
                                    "reason": src_res["blocked_reason"],
                                }
                            )
                        if src_res.get("manual_portal_reason"):
                            manual_entry = _site_notice(
                                {
                                    "source_id": spec.id,
                                    "site": spec.name,
                                    "home_url": spec_home,
                                    "reason": src_res["manual_portal_reason"],
                                }
                            )
                        if src_res.get("error"):
                            error_entry = _site_notice(
                                {
                                    "source_id": spec.id,
                                    "site": spec.name,
                                    "home_url": spec_home,
                                    "error": src_res["error"],
                                }
                            )
                            if not items:
                                GLOBAL_BREAKER.record_failure(spec.id, src_res["error"])
                        elif not src_res.get("blocked_reason") and not src_res.get("manual_portal_reason"):
                            GLOBAL_BREAKER.record_success(spec.id)

                        if src_res.get("blocked_reason"):
                            status = "blocked"
                            message = src_res["blocked_reason"]
                        elif src_res.get("manual_portal_reason"):
                            status = "manual"
                            message = src_res["manual_portal_reason"]
                        elif src_res.get("error") and not items:
                            status = "error"
                            message = src_res["error"]
                        else:
                            status = "ok"
                            if src_res.get("error"):
                                message = src_res["error"]
                            elif items:
                                message = f"采集 {len(items)} 条"
                            elif dups:
                                message = f"命中去重 {dups} 条"
                            else:
                                message = "暂无新公告"
                    except Exception as exc:
                        err_msg = format_crawl_error(exc)
                        GLOBAL_BREAKER.record_failure(spec.id, err_msg)
                        error_entry = _site_notice(
                            {
                                "source_id": spec.id,
                                "site": spec.name,
                                "home_url": spec_home,
                                "error": err_msg,
                            }
                        )
                        status = "error"
                        message = err_msg
                        logger.warning("采集源头 %s 异常: %s", spec.id, err_msg)
                    finally:
                        completed_count += 1
                        await self._emit_progress(
                            progress_callback,
                            {
                                "type": "source_done",
                                "source_id": spec.id,
                                "site": spec.name,
                                "completed": completed_count,
                                "total_sources": total_sources,
                                "crawled_count": len(items),
                                "duplicates": dups,
                                "status": status,
                                "message": message,
                            },
                        )

                    return {
                        "items": items,
                        "duplicates": dups,
                        "blocked": blocked_entry,
                        "manual": manual_entry,
                        "error": error_entry,
                    }

            async def _run_custom(raw_url: str) -> dict[str, Any]:
                nonlocal completed_count
                async with http_sem:
                    await self._emit_progress(
                        progress_callback,
                        {
                            "type": "source_start",
                            "source_id": "custom",
                            "site": raw_url,
                            "completed": completed_count,
                            "total_sources": total_sources,
                        },
                    )
                    site_pacer = self._new_site_pacer()
                    local_fps = set(base_fps)
                    custom_items: list[dict[str, Any]] = []
                    custom_dups = 0
                    error_entry: dict[str, str] | None = None
                    status = "ok"
                    message = ""
                    try:
                        custom_items, custom_dups = await self._crawl_custom_url(
                            client=client,
                            url=raw_url,
                            max_items=max_items_per_source,
                            known_fps=local_fps,
                            pacer=site_pacer,
                        )
                        if custom_items:
                            message = f"采集 {len(custom_items)} 条"
                        elif custom_dups:
                            message = f"命中去重 {custom_dups} 条"
                        else:
                            message = "暂无新公告"
                    except Exception as exc:
                        err_msg = format_crawl_error(exc)
                        error_entry = {
                            "source_id": "custom",
                            "site": raw_url,
                            "home_url": raw_url,
                            "error": err_msg,
                        }
                        status = "error"
                        message = err_msg
                    finally:
                        completed_count += 1
                        await self._emit_progress(
                            progress_callback,
                            {
                                "type": "source_done",
                                "source_id": "custom",
                                "site": raw_url,
                                "completed": completed_count,
                                "total_sources": total_sources,
                                "crawled_count": len(custom_items),
                                "duplicates": custom_dups,
                                "status": status,
                                "message": message,
                            },
                        )

                    return {
                        "items": custom_items,
                        "duplicates": custom_dups,
                        "blocked": None,
                        "manual": None,
                        "error": error_entry,
                    }

            tasks = [_run_spec(spec) for spec in target_specs] + [_run_custom(u) for u in custom_targets]
            outcomes = await asyncio.gather(*tasks) if tasks else []

        # 按源头确定性顺序合并且执行跨站指纹最终去重，避免并发竞态
        merged_fps = set(base_fps)
        for outcome in outcomes:
            duplicates_skipped += int(outcome.get("duplicates") or 0)
            for item in outcome.get("items") or []:
                fp = str(item.get("content_id") or "") or content_id(str(item.get("title") or ""))
                if fp and fp in merged_fps:
                    duplicates_skipped += 1
                    continue
                if fp:
                    merged_fps.add(fp)
                all_items.append(item)
            if outcome.get("blocked"):
                blocked.append(outcome["blocked"])
            if outcome.get("manual"):
                manual_portal_sites.append(outcome["manual"])
            if outcome.get("error"):
                errors.append(outcome["error"])

        filtered = filter_notices(
            all_items,
            keywords=keywords,
            exclude_keywords=exclude_keywords,
            must_contain_keywords=must_contain_keywords,
            strict_filter=strict_filter,
        )
        has_kw_query = bool(
            [k for k in _KEYWORD_SPLIT_RE.split(keywords or "") if k.strip()]
            or [k for k in _KEYWORD_SPLIT_RE.split(must_contain_keywords or "") if k.strip()]
        )
        if has_kw_query:
            keyword_matched_count = sum(
                1 for item in filtered if bool((item.get("extra_meta") or {}).get("keyword_hit", False))
            )
        else:
            keyword_matched_count = len(filtered)

        return {
            "total_crawled": len(all_items),
            "after_filter": len(filtered),
            "keyword_matched_count": keyword_matched_count,
            "duplicates_skipped": duplicates_skipped,
            "sources_used": [s.id for s in target_specs] + custom_targets,
            "results": filtered,
            "blocked_sites": blocked,
            "manual_portal_sites": manual_portal_sites,
            "errors": errors,
            "crawled_at": datetime.datetime.now().isoformat(),
        }

    async def _crawl_spec(
        self,
        *,
        client: httpx.AsyncClient,
        spec: TenderSourceSpec,
        channel_codes: list[str] | None,
        keyword: str,
        lookback_hours: int,
        max_pages: int,
        max_items: int,
        known_fps: set[str],
        pacer: CrawlPacer | None = None,
        browser_sem: asyncio.Semaphore | None = None,
        search_terms: list[str] | None = None,
        precheck_keywords: list[str] | None = None,
        strict_filter: bool = True,
    ) -> dict[str, Any]:
        active_pacer = pacer or self.pacer
        selected_channels: list[ChannelSpec] = [
            ch for ch in spec.channels if (not channel_codes or ch.code in channel_codes)
        ]
        if not selected_channels:
            selected_channels = list(spec.channels[:2])
        elif not channel_codes:
            # 政采网在按关键词搜索时直接查 bidType=0（全部公告），避免与公开招标栏目重复请求
            if spec.id == "ccgp_gov" and selected_channels[0].code == "0":
                selected_channels = [selected_channels[0]]
            else:
                # 默认单次任务每个源头取前 2 个核心采购栏目，兼顾覆盖面与响应延迟
                selected_channels = selected_channels[:2]

        effective_terms = [t for t in (search_terms or ([keyword] if keyword else [])) if t]
        active_kw_list = effective_terms if (spec.supports_keyword_search and effective_terms) else [keyword or ""]
        precheck_low = [k.lower() for k in (precheck_keywords or []) if k]

        # ==================== 第一层：官方公开 JSON 接口直连优先 ====================
        if spec.id == "ggzy_gov":
            merged_items: list[dict[str, Any]] = []
            merged_dups = 0
            api_ok = False
            last_api_err = ""
            for term in active_kw_list:
                if len(merged_items) >= max_items:
                    break
                ggzy_res = await self._crawl_ggzy_api(
                    client=client,
                    spec=spec,
                    channel_codes=channel_codes,
                    keyword=term,
                    lookback_hours=lookback_hours,
                    max_pages=max_pages,
                    max_items=max_items - len(merged_items),
                    known_fps=known_fps,
                    pacer=active_pacer,
                )
                if ggzy_res.get("api_ok"):
                    api_ok = True
                if ggzy_res.get("items"):
                    merged_items.extend(ggzy_res["items"])
                merged_dups += int(ggzy_res.get("duplicates") or 0)
                if ggzy_res.get("error"):
                    last_api_err = ggzy_res["error"]
            if merged_items or (merged_dups > 0 and not last_api_err) or (api_ok and bool(keyword)):
                return {
                    "items": merged_items,
                    "duplicates": merged_dups,
                    "blocked_reason": "",
                    "manual_portal_reason": "",
                    "error": "",
                }
        elif spec.id == "sgcc_ecp":
            sgcc_res = await self._crawl_sgcc_api(
                client=client,
                spec=spec,
                selected_channels=selected_channels,
                keyword=keyword,
                lookback_hours=lookback_hours,
                max_pages=max_pages,
                max_items=max_items,
                known_fps=known_fps,
                pacer=active_pacer,
            )
            if sgcc_res["items"] or (sgcc_res["duplicates"] > 0 and not sgcc_res["error"]):
                return sgcc_res
        elif spec.id in FREECMS_API_CONFIGS:
            fc_items: list[dict[str, Any]] = []
            fc_dups = 0
            fc_ok = False
            for term in active_kw_list:
                if len(fc_items) >= max_items:
                    break
                fc_res = await self._crawl_freecms_api(
                    client=client,
                    spec=spec,
                    selected_channels=selected_channels,
                    keyword=term,
                    lookback_hours=lookback_hours,
                    max_pages=max_pages,
                    max_items=max_items - len(fc_items),
                    known_fps=known_fps,
                    pacer=active_pacer,
                )
                if fc_res.get("api_ok"):
                    fc_ok = True
                if fc_res.get("items"):
                    fc_items.extend(fc_res["items"])
                fc_dups += int(fc_res.get("duplicates") or 0)
            if fc_items or (fc_dups > 0) or (fc_ok and bool(keyword) and spec.engine_mode != "hybrid"):
                return {
                    "items": fc_items,
                    "duplicates": fc_dups,
                    "blocked_reason": "",
                    "manual_portal_reason": "",
                    "error": "",
                }
        elif spec.id == "ccgp_hunan":
            hn_items: list[dict[str, Any]] = []
            hn_dups = 0
            hn_ok = False
            for term in active_kw_list:
                if len(hn_items) >= max_items:
                    break
                hn_res = await self._crawl_ccgp_hunan_api(
                    client=client,
                    spec=spec,
                    selected_channels=selected_channels,
                    keyword=term,
                    lookback_hours=lookback_hours,
                    max_pages=max_pages,
                    max_items=max_items - len(hn_items),
                    known_fps=known_fps,
                    pacer=active_pacer,
                )
                if hn_res.get("api_ok"):
                    hn_ok = True
                if hn_res.get("items"):
                    hn_items.extend(hn_res["items"])
                hn_dups += int(hn_res.get("duplicates") or 0)
            if hn_items or (hn_dups > 0) or (hn_ok and bool(keyword) and spec.engine_mode != "hybrid"):
                return {
                    "items": hn_items,
                    "duplicates": hn_dups,
                    "blocked_reason": "",
                    "manual_portal_reason": "",
                    "error": "",
                }

        # ==================== 第一层（续）：静态 HTTP 页面直采 ====================
        start_dt, end_dt = window_bounds(lookback_hours)
        collected: list[dict[str, Any]] = []
        duplicates = 0
        blocked_reason = ""
        last_err = ""
        attempted_channels = 0
        gone_channels = 0
        spa_empty = False
        is_hybrid = spec.engine_mode == "hybrid"
        tried_urls: set[str] = set()
        # 对不支持站内搜索的源站，严格关键词过滤模式下限制未命中标题的详情探测预算，避免大批量无效详情请求
        non_hit_detail_budget = 6 if (strict_filter and precheck_low and not spec.supports_keyword_search) else max_items

        async def _ingest_http_rows(
            rows_batch: list[dict[str, Any]],
            ch: ChannelSpec,
            referer_url: str,
        ) -> tuple[bool, dict[str, Any] | None]:
            nonlocal duplicates, non_hit_detail_budget
            stop_paging_local = False
            for row in rows_batch:
                if len(collected) >= max_items:
                    break
                row_date = row.get("pub_date", "")
                if row_date:
                    decision = judge_date(row_date, start_dt, end_dt)
                    if decision == "stop":
                        stop_paging_local = True
                        break
                    if decision != "take":
                        continue

                fp = content_id(row["title"])
                if not fp:
                    continue
                if fp in known_fps:
                    duplicates += 1
                    continue

                row_title_low = f"{row['title']} {row.get('purchaser', '')}".lower()
                title_prehit = (not precheck_low) or any(k in row_title_low for k in precheck_low)
                should_fetch_detail = True
                if not title_prehit and strict_filter and precheck_low and not spec.supports_keyword_search:
                    if non_hit_detail_budget <= 0:
                        should_fetch_detail = False
                    else:
                        non_hit_detail_budget -= 1

                detail_text = ""
                file_urls: list[str] = []
                full_title = row["title"]
                detail_url = row["url"]
                detail_req_url = detail_url.split("#", 1)[0] or detail_url

                if should_fetch_detail:
                    await active_pacer.wait("detail")
                    try:
                        d_resp = await client.get(detail_req_url, headers={**DEFAULT_HEADERS, "Referer": referer_url})
                        d_status = int(getattr(d_resp, "status_code", 200) or 200)
                        if d_status in _BLOCKED_HTTP_CODES:
                            return stop_paging_local, {
                                "items": collected,
                                "duplicates": duplicates,
                                "blocked_reason": f"站点启用动态安全防护（HTTP {d_status}），请点击「网页端打开」在浏览器查看",
                                "manual_portal_reason": "",
                                "error": "",
                            }
                        if d_status == 200:
                            # 先提取正文与附件，仅当正文为空或极短（< 120 字）时才判定门禁，避免页头隐藏登录框误杀
                            detail_text, file_urls, d_title = extract_detail_and_files(d_resp.text, str(d_resp.url), spec)
                            if len(detail_text.strip()) < 120:
                                d_gate = detect_compliance_gate(d_resp.text, str(d_resp.url))
                                if d_gate:
                                    return stop_paging_local, {
                                        "items": collected,
                                        "duplicates": duplicates,
                                        "blocked_reason": d_gate,
                                        "manual_portal_reason": "",
                                        "error": "",
                                    }
                            if d_title and (full_title.endswith("...") or len(d_title) > len(full_title)):
                                full_title = d_title
                                fp = content_id(full_title)
                                if fp in known_fps:
                                    duplicates += 1
                                    continue
                    except Exception as d_exc:
                        logger.debug("详情请求失败 %s: %s", detail_url, format_crawl_error(d_exc))

                if spec.id == "sgcc_ecp":
                    sgcc_files = await resolve_sgcc_attachments(detail_url, client=client)
                    for u in sgcc_files.get("urls") or []:
                        if u not in file_urls:
                            file_urls.append(u)

                known_fps.add(fp)
                row_extra = {"project_status": row["project_status"]} if row.get("project_status") else None
                notice = build_structured_notice(
                    title=full_title,
                    url=detail_url,
                    source=spec.name,
                    source_id=spec.id,
                    biz_net=spec.net_name,
                    industry=spec.industry,
                    channel_code=ch.code,
                    channel_label=ch.name,
                    pub_date=row_date,
                    detail_text=detail_text,
                    file_urls=file_urls,
                    project_code_hint=row.get("project_code", ""),
                    purchaser_hint=row.get("purchaser", ""),
                    agency_hint=row.get("agency", ""),
                    area_hint=row.get("area", ""),
                    source_region=spec.region,
                    purchase_method_hint=row.get("purchase_method", ""),
                    tender_end_time_hint=row.get("tender_end_time", ""),
                    extra_meta=row_extra,
                )
                collected.append(notice)
            return stop_paging_local, None

        for term in active_kw_list:
            if len(collected) >= max_items:
                break
            for ch in selected_channels:
                if len(collected) >= max_items:
                    break
                attempted_channels += 1
                for page_no in range(1, max(1, max_pages) + 1):
                    if len(collected) >= max_items:
                        break
                    list_url = build_channel_list_url(
                        spec, ch.code, page=page_no, keyword=term, start_dt=start_dt, end_dt=end_dt
                    )
                    req_url = list_url.split("#", 1)[0] or list_url
                    tried_urls.add(req_url.rstrip("/"))
                    resp = None
                    for attempt in range(2):
                        try:
                            resp = await client.get(
                                req_url,
                                headers={**DEFAULT_HEADERS, "Referer": spec.origin + "/"},
                            )
                            break
                        except httpx.TimeoutException as exc:
                            if attempt == 0:
                                await asyncio.sleep(0.5)
                                continue
                            last_err = f"{ch.name}列表请求失败：{format_crawl_error(exc)}"
                        except Exception as exc:
                            last_err = f"{ch.name}列表请求失败：{format_crawl_error(exc)}"
                            break
                    if resp is None:
                        break

                    status_code = int(getattr(resp, "status_code", 200) or 200)
                    if status_code in _BLOCKED_HTTP_CODES:
                        blocked_reason = f"站点启用动态安全防护（HTTP {status_code}），请点击「网页端打开」在浏览器查看"
                        if not is_hybrid:
                            return {
                                "items": collected,
                                "duplicates": duplicates,
                                "blocked_reason": blocked_reason,
                                "manual_portal_reason": "",
                                "error": "",
                            }
                        # 混合源裸 httpx 收到 401/403/412（如华能瑞数 412）不短路，交给第二层浏览器验证
                        break
                    if status_code in _GONE_HTTP_CODES:
                        if page_no == 1:
                            gone_channels += 1
                        break
                    if status_code >= 400:
                        last_err = f"{ch.name}列表请求失败：{format_crawl_error(httpx.HTTPStatusError('', request=getattr(resp, 'request', None), response=resp))}"
                        break
                    try:
                        resp.raise_for_status()
                        html = resp.text
                    except Exception as exc:
                        last_err = f"{ch.name}列表请求失败：{format_crawl_error(exc)}"
                        break

                    # 先解析公开公告列表行；仅当列表为空时再判断是否触发真实验证码/登录门禁
                    rows = parse_list_rows_by_source(spec.id, html, list_url)
                    if not rows:
                        gate = detect_compliance_gate(html, str(resp.url))
                        if gate:
                            blocked_reason = gate
                            if not is_hybrid:
                                return {
                                    "items": collected,
                                    "duplicates": duplicates,
                                    "blocked_reason": blocked_reason,
                                    "manual_portal_reason": "",
                                    "error": "",
                                }
                            break
                        if page_no == 1 and (is_hybrid or _is_spa_shell(html)):
                            spa_empty = True
                        break

                    stop_paging, early_return = await _ingest_http_rows(rows, ch, req_url)
                    if early_return is not None:
                        return early_return

                    if stop_paging:
                        break
                    await active_pacer.wait("page")

                # 混合源一旦命中 412/空壳 SPA 且无收获，不必空跑其余栏目，直接进入第二层浏览器兜底
                if is_hybrid and not collected and (blocked_reason or spa_empty):
                    break
            if is_hybrid and not collected and (blocked_reason or spa_empty):
                break

        # 通用 404/410 韧性回退：当所有栏目列表 URL 均返回 404/410 且尚未请求过站点根首页时，自动回退抓取根首页
        root_url = spec.origin.rstrip("/") + "/"
        if (
            not collected
            and attempted_channels > 0
            and gone_channels == attempted_channels
            and root_url.rstrip("/") not in tried_urls
        ):
            tried_urls.add(root_url.rstrip("/"))
            fallback_ch = selected_channels[0] if selected_channels else ChannelSpec("home", "最新公告")
            fb_resp = None
            try:
                fb_resp = await client.get(
                    root_url,
                    headers={**DEFAULT_HEADERS, "Referer": root_url},
                )
            except Exception as fb_exc:
                logger.debug("根首页回退请求失败 %s: %s", root_url, format_crawl_error(fb_exc))
            if fb_resp is not None:
                fb_status = int(getattr(fb_resp, "status_code", 200) or 200)
                if fb_status in _BLOCKED_HTTP_CODES:
                    blocked_reason = f"站点启用动态安全防护（HTTP {fb_status}），请点击「网页端打开」在浏览器查看"
                    gone_channels = 0
                    if not is_hybrid:
                        return {
                            "items": collected,
                            "duplicates": duplicates,
                            "blocked_reason": blocked_reason,
                            "manual_portal_reason": "",
                            "error": "",
                        }
                elif fb_status == 200:
                    fb_html = fb_resp.text
                    fb_rows = parse_list_rows_by_source(spec.id, fb_html, root_url)
                    if not fb_rows:
                        fb_rows = parse_generic_list_rows(fb_html, root_url)
                    if fb_rows:
                        gone_channels = 0
                        _stop_fb, early_fb = await _ingest_http_rows(fb_rows, fallback_ch, root_url)
                        if early_fb is not None:
                            return early_fb
                    else:
                        fb_gate = detect_compliance_gate(fb_html, str(fb_resp.url))
                        if fb_gate:
                            blocked_reason = fb_gate
                            gone_channels = 0
                            if not is_hybrid:
                                return {
                                    "items": collected,
                                    "duplicates": duplicates,
                                    "blocked_reason": blocked_reason,
                                    "manual_portal_reason": "",
                                    "error": "",
                                }
                        elif is_hybrid or _is_spa_shell(fb_html):
                            spa_empty = True
                            gone_channels = 0

        # ==================== 第二层：站点感知的本机无头浏览器兜底 ====================
        if is_hybrid and not collected and duplicates == 0:
            browser_info = is_browser_available()
            if browser_info["available"]:
                async def _run_browser() -> dict[str, Any]:
                    return await asyncio.to_thread(
                        self._crawl_spec_via_browser_sync,
                        spec,
                        selected_channels,
                        keyword,
                        lookback_hours,
                        max_pages,
                        min(max_items, 10),
                        set(known_fps),
                    )

                if browser_sem is not None:
                    async with browser_sem:
                        browser_res = await _run_browser()
                else:
                    browser_res = await _run_browser()
                new_fps = browser_res.pop("new_fps", set())
                known_fps.update(new_fps)

                if spec.id == "sgcc_ecp" and browser_res.get("items"):
                    for item in browser_res["items"]:
                        sgcc_files = await resolve_sgcc_attachments(item.get("url", ""), client=client)
                        extra_urls = sgcc_files.get("urls") or []
                        if extra_urls:
                            merged = list(item.get("file_urls") or [])
                            for u in extra_urls:
                                if u not in merged:
                                    merged.append(u)
                            item["file_urls"] = merged
                            item["has_annex"] = True
                return browser_res

            # 本机无可用浏览器时的友好降级归类
            if blocked_reason:
                return {
                    "items": [],
                    "duplicates": duplicates,
                    "blocked_reason": blocked_reason,
                    "manual_portal_reason": "",
                    "error": "",
                }
            if attempted_channels > 0 and gone_channels == attempted_channels:
                return {
                    "items": [],
                    "duplicates": duplicates,
                    "blocked_reason": "",
                    "manual_portal_reason": "",
                    "error": "该平台栏目地址已改版迁移，请点击「网页端打开」直接查看",
                }
            if last_err:
                return {
                    "items": [],
                    "duplicates": duplicates,
                    "blocked_reason": "",
                    "manual_portal_reason": "",
                    "error": last_err,
                }
            if spa_empty:
                return {
                    "items": [],
                    "duplicates": duplicates,
                    "blocked_reason": "",
                    "manual_portal_reason": "该平台采用前端动态渲染，请点击右侧「网页端打开」直达查看",
                    "error": "",
                }

        if not collected and spa_empty and not last_err and not blocked_reason:
            return {
                "items": [],
                "duplicates": duplicates,
                "blocked_reason": "",
                "manual_portal_reason": "该平台采用前端动态渲染，请点击右侧「网页端打开」直达查看",
                "error": "",
            }

        if not collected and attempted_channels > 0 and gone_channels == attempted_channels:
            last_err = "该平台栏目地址已改版迁移，请点击「网页端打开」直接查看"

        return {
            "items": collected,
            "duplicates": duplicates,
            "blocked_reason": blocked_reason,
            "manual_portal_reason": "",
            "error": last_err if not collected else "",
        }

    async def _crawl_ggzy_api(
        self,
        *,
        client: httpx.AsyncClient,
        spec: TenderSourceSpec,
        channel_codes: list[str] | None,
        keyword: str,
        lookback_hours: int,
        max_pages: int,
        max_items: int,
        known_fps: set[str],
        pacer: CrawlPacer | None = None,
    ) -> dict[str, Any]:
        """全国公共资源交易平台公开检索 JSON 接口（无需浏览器即可高速翻页与 FINDTXT 关键词搜索）。"""
        active_pacer = pacer or self.pacer
        api_urls = (
            "https://www.ggzy.gov.cn/ds/deal/dealList_find.jsp",
            "http://deal.ggzy.gov.cn/ds/deal/dealList_find.jsp",
        )
        active_api_idx = 0
        start_dt, end_dt = window_bounds(max(lookback_hours, 24))
        deal_time = compute_ggzy_deal_time(start_dt, end_dt)
        deals = channel_codes or ["02", "01"]
        collected: list[dict[str, Any]] = []
        duplicates = 0
        last_err = ""
        api_ok = False

        for deal_code in deals[:2]:
            ch_label = "政府采购" if deal_code == "02" else "工程建设"
            deal_stage = f"{deal_code}00"
            for page_no in range(1, max(1, max_pages) + 1):
                if len(collected) >= max_items:
                    break
                form_data = {
                    "TIMEBEGIN_SHOW": start_dt.strftime("%Y-%m-%d"),
                    "TIMEEND_SHOW": end_dt.strftime("%Y-%m-%d"),
                    "TIMEBEGIN": start_dt.strftime("%Y-%m-%d"),
                    "TIMEEND": end_dt.strftime("%Y-%m-%d"),
                    "SOURCE_TYPE": "1",
                    "DEAL_TIME": deal_time,
                    "DEAL_CLASSIFY": deal_code,
                    "DEAL_STAGE": deal_stage,
                    "DEAL_PROVINCE": "0",
                    "DEAL_CITY": "0",
                    "DEAL_PLATFORM": "0",
                    "BID_SORT": "0",
                    "DEAL_TRADE": "0",
                    "isShowAll": "1",
                    "PAGENUMBER": str(page_no),
                    "FINDTXT": keyword or "",
                }
                payload = None
                for offset in range(len(api_urls)):
                    cand_idx = (active_api_idx + offset) % len(api_urls)
                    cand_url = api_urls[cand_idx]
                    try:
                        resp = await client.post(
                            cand_url,
                            data=form_data,
                            headers={
                                **DEFAULT_HEADERS,
                                "Referer": "https://www.ggzy.gov.cn/deal/dealList.html",
                                "X-Requested-With": "XMLHttpRequest",
                            },
                        )
                        resp.raise_for_status()
                        cand_payload = resp.json()
                        if isinstance(cand_payload, dict) and isinstance(cand_payload.get("data"), list):
                            payload = cand_payload
                            active_api_idx = cand_idx
                            api_ok = True
                            break
                        last_err = "全国公共资源交易平台接口未返回有效列表数据"
                    except Exception as exc:
                        last_err = format_crawl_error(exc)
                if payload is None:
                    break

                data_rows = (payload or {}).get("data") or []
                if not data_rows:
                    break

                for r in data_rows:
                    if len(collected) >= max_items:
                        break
                    title = " ".join(str(r.get("title") or "").split())
                    raw_url = str(r.get("url") or "").strip()
                    if not title or not raw_url:
                        continue
                    # 全国公资平台详情页 a 替换 b 为内嵌正文页
                    detail_url = urljoin("https://www.ggzy.gov.cn", raw_url)
                    inner_url = detail_url.replace("/a/", "/b/")
                    inner_req_url = inner_url.split("#", 1)[0] or inner_url
                    pub_date = normalize_pub_date(str(r.get("timeShow") or ""))
                    area = str(r.get("districtShow") or "")
                    stage_show = str(r.get("stageShow") or ch_label)

                    fp = content_id(title)
                    if not fp or fp in known_fps:
                        duplicates += 1
                        continue

                    detail_text = ""
                    file_urls: list[str] = []
                    await active_pacer.wait("detail")
                    try:
                        d_resp = await client.get(inner_req_url, headers={**DEFAULT_HEADERS, "Referer": detail_url})
                        if d_resp.status_code == 200:
                            detail_text, file_urls, _ = extract_detail_and_files(d_resp.text, inner_url, spec)
                    except Exception:
                        pass

                    known_fps.add(fp)
                    collected.append(
                        build_structured_notice(
                            title=title,
                            url=detail_url,
                            source=spec.name,
                            source_id=spec.id,
                            biz_net=spec.net_name,
                            industry=spec.industry,
                            channel_code=deal_code,
                            channel_label=stage_show,
                            pub_date=pub_date,
                            detail_text=detail_text,
                            file_urls=file_urls,
                            area_hint=area,
                            source_region=spec.region,
                        )
                    )
                await active_pacer.wait("page")

        return {
            "items": collected,
            "duplicates": duplicates,
            "api_ok": api_ok,
            "blocked_reason": "",
            "manual_portal_reason": "",
            "error": last_err if not collected and not api_ok else "",
        }

    async def _crawl_freecms_api(
        self,
        *,
        client: httpx.AsyncClient,
        spec: TenderSourceSpec,
        selected_channels: list[ChannelSpec],
        keyword: str,
        lookback_hours: int,
        max_pages: int,
        max_items: int,
        known_fps: set[str],
        pacer: CrawlPacer | None = None,
    ) -> dict[str, Any]:
        """广东/四川/福建等省级政府采购网 FreeCMS 公开检索 JSON 接口（支持按标题关键词直搜）。"""
        active_pacer = pacer or self.pacer
        cfg = FREECMS_API_CONFIGS.get(spec.id)
        if not cfg:
            return {"items": [], "duplicates": 0, "api_ok": False, "error": ""}

        start_dt, end_dt = window_bounds(max(lookback_hours, 24))
        collected: list[dict[str, Any]] = []
        duplicates = 0
        api_ok = False
        last_err = ""

        target_channels = selected_channels[:1] if keyword else selected_channels[:2]
        for ch in target_channels:
            if len(collected) >= max_items:
                break
            for page_no in range(1, max(1, max_pages) + 1):
                if len(collected) >= max_items:
                    break
                params: dict[str, Any] = {
                    "siteId": cfg["site_id"],
                    "channel": cfg["channel_id"],
                    "currPage": page_no,
                    "pageSize": 15,
                    "noticeType": ch.code if not keyword else "",
                    "operationStartTime": start_dt.strftime("%Y-%m-%d 00:00:00"),
                    "operationEndTime": end_dt.strftime("%Y-%m-%d 23:59:59"),
                    "selectTimeName": "noticeTime",
                    "title": keyword or "",
                }
                if not params["channel"]:
                    params.pop("channel")
                if not params["noticeType"]:
                    params.pop("noticeType")
                try:
                    resp = await client.get(
                        cfg["api_url"],
                        params=params,
                        headers={
                            **DEFAULT_HEADERS,
                            "Accept": "application/json, text/plain, */*",
                            "Referer": cfg["referer"],
                            "X-Requested-With": "XMLHttpRequest",
                        },
                    )
                    if int(getattr(resp, "status_code", 200) or 200) >= 400:
                        last_err = format_crawl_error(
                            httpx.HTTPStatusError("", request=getattr(resp, "request", None), response=resp)
                        )
                        break
                    body = resp.json()
                    if not isinstance(body, dict) or not isinstance(body.get("data"), list):
                        break
                    resp_code = str(body.get("code") or "").strip().lower()
                    if body.get("success") is False or (
                        resp_code and resp_code not in ("0", "200", "0000", "20000", "success")
                    ):
                        break
                    api_ok = True
                    data_rows = body.get("data") or []
                    if not data_rows:
                        break
                except Exception as exc:
                    last_err = format_crawl_error(exc)
                    break

                for r in data_rows:
                    if len(collected) >= max_items:
                        break
                    if not isinstance(r, dict):
                        continue
                    title = " ".join(str(r.get("title") or r.get("noticeTitle") or "").split())
                    raw_url = str(r.get("pageurl") or r.get("url") or "").strip()
                    if not title:
                        continue
                    detail_url = urljoin(spec.origin, raw_url) if raw_url else spec.home_url
                    pub_date = normalize_pub_date(
                        str(r.get("noticeTime") or r.get("addtimeStr") or r.get("addtime") or "")
                    )
                    area = str(r.get("regionName") or "").strip()
                    purchaser = str(r.get("purchaser") or r.get("buyerName") or "").strip()
                    agency = str(r.get("agency") or "").strip()
                    project_code = str(r.get("openTenderCode") or r.get("planCodes") or "").strip()
                    budget_val = r.get("budget")
                    notice_type_name = str(r.get("noticeTypeName") or ch.name).strip()

                    fp = content_id(title)
                    if not fp or fp in known_fps:
                        duplicates += 1
                        continue

                    detail_text = ""
                    file_urls: list[str] = []
                    raw_content = str(r.get("content") or "").strip()
                    if raw_content:
                        detail_text, file_urls, _ = extract_detail_and_files(raw_content, detail_url, spec)
                    elif raw_url:
                        await active_pacer.wait("detail")
                        try:
                            d_resp = await client.get(detail_url, headers={**DEFAULT_HEADERS, "Referer": cfg["referer"]})
                            if d_resp.status_code == 200:
                                detail_text, file_urls, _ = extract_detail_and_files(d_resp.text, str(d_resp.url), spec)
                        except Exception:
                            pass
                    if budget_val and "预算" not in detail_text:
                        detail_text = f"预算金额：{budget_val}元\n{detail_text}".strip()

                    known_fps.add(fp)
                    collected.append(
                        build_structured_notice(
                            title=title,
                            url=detail_url,
                            source=spec.name,
                            source_id=spec.id,
                            biz_net=spec.net_name,
                            industry=spec.industry,
                            channel_code=ch.code,
                            channel_label=notice_type_name,
                            pub_date=pub_date,
                            detail_text=detail_text,
                            file_urls=file_urls,
                            project_code_hint=project_code,
                            purchaser_hint=purchaser,
                            agency_hint=agency,
                            area_hint=area,
                            source_region=spec.region,
                        )
                    )
                await active_pacer.wait("page")

        return {
            "items": collected,
            "duplicates": duplicates,
            "api_ok": api_ok,
            "blocked_reason": "",
            "manual_portal_reason": "",
            "error": last_err if not collected and not api_ok else "",
        }

    async def _crawl_ccgp_hunan_api(
        self,
        *,
        client: httpx.AsyncClient,
        spec: TenderSourceSpec,
        selected_channels: list[ChannelSpec],
        keyword: str,
        lookback_hours: int,
        max_pages: int,
        max_items: int,
        known_fps: set[str],
        pacer: CrawlPacer | None = None,
    ) -> dict[str, Any]:
        """湖南省政府采购网公开检索接口（支持按项目名称关键词检索）。"""
        active_pacer = pacer or self.pacer
        api_url = "http://www.ccgp-hunan.gov.cn/mvc/getNoticeList4Web.do"
        start_dt, end_dt = window_bounds(max(lookback_hours, 24))
        collected: list[dict[str, Any]] = []
        duplicates = 0
        api_ok = False
        last_err = ""

        for ch in selected_channels[:1]:
            if len(collected) >= max_items:
                break
            for page_no in range(1, max(1, max_pages) + 1):
                if len(collected) >= max_items:
                    break
                form_data = {
                    "nType": ch.code or "prcmNotices",
                    "pType": "",
                    "prcmPrjName": keyword or "",
                    "prcmItemCode": "",
                    "prcmOrgName": "",
                    "startDate": start_dt.strftime("%Y-%m-%d"),
                    "endDate": end_dt.strftime("%Y-%m-%d"),
                    "page": str(page_no),
                    "pageSize": "18",
                }
                try:
                    resp = await client.post(
                        api_url,
                        data=form_data,
                        headers={
                            **DEFAULT_HEADERS,
                            "Referer": "http://www.ccgp-hunan.gov.cn/page/notice/more.jsp",
                            "X-Requested-With": "XMLHttpRequest",
                        },
                    )
                    resp.raise_for_status()
                    body = resp.json()
                    if not isinstance(body, dict) or "rows" not in body:
                        break
                    api_ok = True
                    rows = body.get("rows") or []
                    if not isinstance(rows, list) or not rows:
                        break
                except Exception as exc:
                    last_err = format_crawl_error(exc)
                    break

                for r in rows:
                    if len(collected) >= max_items:
                        break
                    if not isinstance(r, dict):
                        continue
                    title = " ".join(str(r.get("NOTICE_TITLE") or "").split())
                    nid = str(r.get("NOTICE_ID") or "").strip()
                    if not title:
                        continue
                    detail_url = (
                        f"http://www.ccgp-hunan.gov.cn/page/notice/notice.jsp?noticeId={nid}"
                        if nid
                        else spec.home_url
                    )
                    pub_date = normalize_pub_date(str(r.get("NEWWORK_DATE") or ""))
                    purchaser = str(r.get("ORG_NAME") or "").strip()
                    area = str(r.get("AREA_NAME") or "").strip()

                    fp = content_id(title)
                    if not fp or fp in known_fps:
                        duplicates += 1
                        continue

                    detail_text = ""
                    file_urls: list[str] = []
                    if nid:
                        await active_pacer.wait("detail")
                        try:
                            d_resp = await client.get(
                                f"http://www.ccgp-hunan.gov.cn/mvc/viewNoticeContent.do?noticeId={nid}",
                                headers={**DEFAULT_HEADERS, "Referer": detail_url},
                            )
                            if d_resp.status_code == 200:
                                detail_text, file_urls, _ = extract_detail_and_files(d_resp.text, detail_url, spec)
                        except Exception:
                            pass

                    known_fps.add(fp)
                    collected.append(
                        build_structured_notice(
                            title=title,
                            url=detail_url,
                            source=spec.name,
                            source_id=spec.id,
                            biz_net=spec.net_name,
                            industry=spec.industry,
                            channel_code=ch.code,
                            channel_label=ch.name,
                            pub_date=pub_date,
                            detail_text=detail_text,
                            file_urls=file_urls,
                            purchaser_hint=purchaser,
                            area_hint=area,
                            source_region=spec.region,
                        )
                    )
                await active_pacer.wait("page")

        return {
            "items": collected,
            "duplicates": duplicates,
            "api_ok": api_ok,
            "blocked_reason": "",
            "manual_portal_reason": "",
            "error": last_err if not collected and not api_ok else "",
        }

    async def _crawl_sgcc_api(
        self,
        *,
        client: httpx.AsyncClient,
        spec: TenderSourceSpec,
        selected_channels: list[ChannelSpec],
        keyword: str,
        lookback_hours: int,
        max_pages: int,
        max_items: int,
        known_fps: set[str],
        pacer: CrawlPacer | None = None,
    ) -> dict[str, Any]:
        """第一层直连：国家电网新一代电子商务平台公开 JSON 列表/详情接口 + 官方附件推导。"""
        active_pacer = pacer or self.pacer
        api_url = f"{SGCC_CORE}/index/noteList"
        sgcc_headers = {
            **DEFAULT_HEADERS,
            "Content-Type": "application/json",
            "Accept": "application/json, text/plain, */*",
            "Referer": "https://ecp.sgcc.com.cn/ecp2.0/portal/",
            "Origin": "https://ecp.sgcc.com.cn",
        }
        start_dt, end_dt = window_bounds(lookback_hours)
        collected: list[dict[str, Any]] = []
        duplicates = 0
        last_err = ""

        for ch in selected_channels:
            if len(collected) >= max_items:
                break
            menu_id = SGCC_MENU_IDS.get(ch.code)
            if not menu_id:
                continue
            for page_no in range(1, max(1, max_pages) + 1):
                if len(collected) >= max_items:
                    break
                payload = {
                    "index": page_no,
                    "size": 20,
                    "firstPageMenuId": menu_id,
                    "title": keyword or "",
                    "purOrgStatus": "",
                    "purOrgCode": "",
                    "purType": "",
                    "noticeType": "",
                    "orgId": "",
                    "key": "",
                    "orgName": "",
                }
                try:
                    resp = await client.post(api_url, json=payload, headers=sgcc_headers)
                    if int(getattr(resp, "status_code", 200) or 200) >= 400:
                        last_err = format_crawl_error(
                            httpx.HTTPStatusError("", request=getattr(resp, "request", None), response=resp)
                        )
                        break
                    body = resp.json()
                    if not isinstance(body, dict):
                        last_err = "国网公开接口返回非 JSON 数据"
                        break
                    note_list = ((body.get("resultValue") or {}).get("noteList")) or []
                except Exception as exc:
                    last_err = format_crawl_error(exc)
                    break

                if not note_list:
                    break

                stop_paging = False
                for row in note_list:
                    if len(collected) >= max_items:
                        break
                    if not isinstance(row, dict):
                        continue
                    title = " ".join(str(row.get("title") or "").split())
                    if not title:
                        continue
                    row_date = normalize_pub_date(str(row.get("noticePublishTime") or ""))
                    if row_date:
                        decision = judge_date(row_date, start_dt, end_dt)
                        if decision == "stop":
                            stop_paging = True
                            break
                        if decision != "take":
                            continue

                    fp = content_id(title)
                    if not fp:
                        continue
                    if fp in known_fps:
                        duplicates += 1
                        continue

                    doctype = str(row.get("doctype") or "doci-bid").strip()
                    notice_id = str(row.get("noticeId") or "").strip()
                    doc_id = str(row.get("firstPageDocId") or "").strip()
                    row_menu = str(row.get("firstPageMenuId") or menu_id).strip()
                    route_id = (
                        doc_id if doctype in ("doc-spec", "doc-com") and doc_id else (notice_id or doc_id)
                    )
                    detail_url = (
                        f"https://ecp.sgcc.com.cn/ecp2.0/portal/#/doc/{doctype}/{route_id}_{row_menu}"
                        if route_id
                        else spec.home_url
                    )

                    project_code = str(row.get("code") or "").strip()
                    purchaser = str(row.get("publishOrgName") or "").strip()
                    agency = ""
                    method = ""
                    end_time = ""
                    detail_lines: list[str] = [f"项目名称：{title}"]
                    if project_code:
                        detail_lines.append(f"项目编号：{project_code}")
                    if purchaser:
                        detail_lines.append(f"采购人：{purchaser}")

                    # 读取官方结构化详情接口，补齐代理机构、联系人、开标时间与正文
                    await active_pacer.wait("detail")
                    detail_ep_map = {
                        "doci-bid": ("getNoticeBid", notice_id),
                        "doci-change": ("getChangeBid", notice_id),
                        "doci-delay": ("getDelayNoticeBid", notice_id),
                        "doci-win": ("getNoticeWin", notice_id),
                        "doc-spec": ("getDoc", doc_id or notice_id),
                        "doc-com": ("getDoc", doc_id or notice_id),
                    }
                    ep_name, target_nid = detail_ep_map.get(doctype, ("getDoc", doc_id or notice_id))
                    if target_nid:
                        try:
                            d_resp = await client.post(
                                f"{SGCC_CORE}/index/{ep_name}",
                                content=json.dumps(str(target_nid)),
                                headers=sgcc_headers,
                            )
                            if int(getattr(d_resp, "status_code", 200) or 200) == 200:
                                d_val = (d_resp.json() or {}).get("resultValue") or {}
                                if isinstance(d_val, dict):
                                    n_obj = (
                                        d_val.get("chgNotice")
                                        or d_val.get("delaynotice")
                                        or d_val.get("notice")
                                        or d_val.get("origNotice")
                                        or d_val.get("doc")
                                        or {}
                                    )
                                    if isinstance(n_obj, dict):
                                        purchaser = str(
                                            n_obj.get("PUBLISH_ORG_NAME")
                                            or n_obj.get("publishOrgName")
                                            or purchaser
                                        ).strip()
                                        agency = str(n_obj.get("BID_AGT") or "").strip()
                                        method = str(
                                            n_obj.get("PUR_TYPE_NAME")
                                            or n_obj.get("NOTICE_TYPE_NAME")
                                            or ""
                                        ).strip()
                                        end_time = str(
                                            n_obj.get("BID_END_TIME")
                                            or n_obj.get("OPENBID_TIME")
                                            or n_obj.get("FILE_END_TIME")
                                            or ""
                                        ).strip()
                                        if agency:
                                            detail_lines.append(f"代理机构：{agency}")
                                        if method:
                                            detail_lines.append(f"采购方式：{method}")
                                        if end_time:
                                            detail_lines.append(f"投标截止时间：{end_time}")
                                        open_addr = str(n_obj.get("OPENBID_ADDR") or "").strip()
                                        if open_addr:
                                            detail_lines.append(f"开标地点：{open_addr}")
                                        contact = str(n_obj.get("CONTACT") or "").strip()
                                        tel = str(n_obj.get("TEL") or n_obj.get("TAX") or "").strip()
                                        if contact and contact != "详见招标公告":
                                            c_line = f"联系人：{contact}"
                                            if tel:
                                                c_line += f"，联系电话：{tel}"
                                            detail_lines.append(c_line)
                                        elif tel:
                                            detail_lines.append(f"联系电话：{tel}")
                                        for body_key in (
                                            "CHG_NOTICE_CONT",
                                            "PRJ_INTRODUCE",
                                            "NOTICE_CONT",
                                            "cont",
                                        ):
                                            raw_body = str(n_obj.get(body_key) or "").strip()
                                            if raw_body:
                                                cleaned = html_to_text(raw_body)
                                                if cleaned:
                                                    detail_lines.append(cleaned)
                        except Exception as d_exc:
                            logger.debug("国网详情接口跳过 %s: %s", target_nid, d_exc)

                    sgcc_files = await resolve_sgcc_attachments(detail_url, client=client)
                    file_urls = list(sgcc_files.get("urls") or [])
                    if not file_urls and len(detail_lines) <= 3:
                        detail_lines.append("详见国家电网电子商务平台公告原文及附件。")

                    known_fps.add(fp)
                    collected.append(
                        build_structured_notice(
                            title=title,
                            url=detail_url,
                            source=spec.name,
                            source_id=spec.id,
                            biz_net=spec.net_name,
                            industry=spec.industry,
                            channel_code=ch.code,
                            channel_label=ch.name,
                            pub_date=row_date,
                            detail_text="\n".join(detail_lines),
                            file_urls=file_urls,
                            project_code_hint=project_code,
                            purchaser_hint=purchaser,
                            agency_hint=agency,
                            source_region=spec.region,
                            purchase_method_hint=method,
                            tender_end_time_hint=end_time,
                            extra_meta={"doctype": doctype, "sgcc_menu_id": row_menu},
                        )
                    )
                if stop_paging:
                    break
                await active_pacer.wait("page")

        return {
            "items": collected,
            "duplicates": duplicates,
            "blocked_reason": "",
            "manual_portal_reason": "",
            "error": last_err if not collected else "",
        }

    async def _crawl_ccgp_chongqing_api(
        self,
        *,
        client: httpx.AsyncClient,
        spec: TenderSourceSpec,
        selected_channels: list[ChannelSpec],
        keyword: str,
        lookback_hours: int,
        max_pages: int,
        max_items: int,
        known_fps: set[str],
    ) -> dict[str, Any]:
        """第一层直连：重庆市政府采购网官方公开接口（若接口返回加密密文或报错，自动回退第二层浏览器）。"""
        api_base = "https://www.ccgp-chongqing.gov.cn/gwebsite/api/v1/notices/stable"
        cq_headers = {
            **DEFAULT_HEADERS,
            "Accept": "application/json, text/plain, */*",
            "Referer": "https://www.ccgp-chongqing.gov.cn/info-notice/procument-notice",
        }
        start_dt, end_dt = window_bounds(lookback_hours)
        collected: list[dict[str, Any]] = []
        duplicates = 0
        last_err = ""

        for ch in selected_channels:
            if len(collected) >= max_items:
                break
            type_str = CCGP_CQ_CHANNEL_TYPES.get(ch.code, CCGP_CQ_CHANNEL_TYPES["procument-notice"])
            for page_no in range(1, max(1, max_pages) + 1):
                if len(collected) >= max_items:
                    break
                params: dict[str, Any] = {"pi": page_no, "ps": 20, "type": type_str}
                if keyword:
                    params["title"] = keyword
                try:
                    resp = await client.get(f"{api_base}/new", params=params, headers=cq_headers)
                    if int(getattr(resp, "status_code", 200) or 200) >= 400:
                        last_err = format_crawl_error(
                            httpx.HTTPStatusError("", request=getattr(resp, "request", None), response=resp)
                        )
                        break
                    raw_text = (resp.text or "").strip()
                    if not raw_text.startswith("{"):
                        # 站点启用接口密文载荷，不尝试破解，交给第二层浏览器渲染官方页面
                        last_err = "重庆政采公开接口需前端环境渲染"
                        break
                    payload = resp.json()
                    notices = payload.get("notices")
                    if notices is None and isinstance(payload.get("data"), dict):
                        notices = payload["data"].get("notices") or payload["data"].get("list")
                    elif notices is None and isinstance(payload.get("data"), list):
                        notices = payload["data"]
                    if not isinstance(notices, list):
                        last_err = "重庆政采接口返回结构变化"
                        break
                except Exception as exc:
                    last_err = format_crawl_error(exc)
                    break

                if not notices:
                    break

                stop_paging = False
                for item in notices:
                    if len(collected) >= max_items:
                        break
                    if not isinstance(item, dict):
                        continue
                    title = " ".join(str(item.get("title") or "").split())
                    nid = str(item.get("id") or "").strip()
                    if not title or not nid:
                        continue
                    row_date = normalize_pub_date(str(item.get("issueTime") or item.get("publishTime") or ""))
                    if row_date:
                        decision = judge_date(row_date, start_dt, end_dt)
                        if decision == "stop":
                            stop_paging = True
                            break
                        if decision != "take":
                            continue

                    fp = content_id(title)
                    if not fp:
                        continue
                    if fp in known_fps:
                        duplicates += 1
                        continue

                    purchaser = str(item.get("buyerName") or "").strip()
                    agency = str(item.get("agentName") or "").strip()
                    area = str(item.get("districtName") or "重庆").strip() or "重庆"
                    method = str(item.get("projectPurchaseWayName") or item.get("projectPurchaseWay") or "").strip()
                    project_code = str(item.get("projectDirectoryCode") or item.get("projectCode") or "").strip()
                    detail_url = f"https://www.ccgp-chongqing.gov.cn/notices/detail/{nid}"
                    detail_text = ""
                    file_urls: list[str] = []

                    await self.pacer.wait("detail")
                    try:
                        d_resp = await client.get(f"{api_base}/{nid}", headers=cq_headers)
                        if int(getattr(d_resp, "status_code", 200) or 200) == 200 and (d_resp.text or "").strip().startswith("{"):
                            dj = d_resp.json()
                            n_obj = dj.get("notice") if isinstance(dj, dict) and isinstance(dj.get("notice"), dict) else dj
                            if isinstance(n_obj, dict):
                                raw_html = str(n_obj.get("html") or n_obj.get("content") or "")
                                if raw_html:
                                    detail_text, file_urls, _ = extract_detail_and_files(raw_html, detail_url, spec)
                                purchaser = str(n_obj.get("buyerName") or purchaser).strip()
                                agency = str(n_obj.get("agentName") or agency).strip()
                                area = str(n_obj.get("districtName") or area).strip() or "重庆"
                                budget_val = n_obj.get("projectBudget")
                                if budget_val and "预算" not in detail_text:
                                    detail_text = f"预算金额：{budget_val}元\n{detail_text}".strip()
                    except Exception as d_exc:
                        logger.debug("重庆政采详情接口失败 %s: %s", nid, d_exc)

                    known_fps.add(fp)
                    collected.append(
                        build_structured_notice(
                            title=title,
                            url=detail_url,
                            source=spec.name,
                            source_id=spec.id,
                            biz_net=spec.net_name,
                            industry=spec.industry,
                            channel_code=ch.code,
                            channel_label=ch.name,
                            pub_date=row_date,
                            detail_text=detail_text,
                            file_urls=file_urls,
                            project_code_hint=project_code,
                            purchaser_hint=purchaser,
                            agency_hint=agency,
                            area_hint=area,
                            source_region=spec.region,
                            purchase_method_hint=method,
                        )
                    )
                if stop_paging:
                    break
                await self.pacer.wait("page")

        return {
            "items": collected,
            "duplicates": duplicates,
            "blocked_reason": "",
            "manual_portal_reason": "",
            "error": last_err if not collected else "",
        }

    @staticmethod
    def _detect_browser_compliance_gate(driver: Any) -> str | None:
        """在真实浏览器中第一时间检测验证码、滑块或登录门禁，命中立即合规中止。"""
        from selenium.webdriver.common.by import By

        html = ""
        cur_url = ""
        try:
            html = driver.page_source or ""
            cur_url = driver.current_url or ""
            gate = detect_compliance_gate(html, cur_url)
            if gate:
                return gate
        except Exception:
            pass

        try:
            for inp in driver.find_elements(By.CSS_SELECTOR, "input[placeholder*='验证码']"):
                if inp.is_displayed():
                    return "站点要求输入验证码，请点击「网页端打开」在浏览器查看"
        except Exception:
            pass

        # 常见前端弹窗内嵌验证码（如中石油 Element UI .el-dialog 文本“输入验证码”）
        try:
            for dlg in driver.find_elements(By.CSS_SELECTOR, ".el-dialog, .ant-modal, [role='dialog']"):
                if not dlg.is_displayed():
                    continue
                dlg_txt = " ".join((dlg.text or "").split())
                if any(k in dlg_txt for k in ("输入验证码", "图形验证码", "安全验证", "请完成验证", "滑动验证")):
                    return "站点要求输入验证码，请点击「网页端打开」在浏览器查看"
        except Exception:
            pass

        slider_css = (
            "div[id*='slider'], div[class*='slider-verify'], div[class*='geetest'], "
            "div[id*='nc_1'], iframe[src*='captcha'], iframe[src*='verify'], "
            "div[class*='captcha-box'], div[id*='captcha']"
        )
        try:
            for el in driver.find_elements(By.CSS_SELECTOR, slider_css):
                if el.is_displayed():
                    return "触发站点安全验证/滑块门禁，请点击「网页端打开」在浏览器查看"
        except Exception:
            pass

        # 瑞数等前端动态 WAF 空响应拦截（返回极短空 HTML 且带随机校验 query 参数）
        if len(html) < 250 and re.search(r"[?&][A-Za-z0-9]{8,}=\d{10,}", cur_url):
            return "站点启用动态安全防护（WAF 门禁），请点击「网页端打开」在浏览器查看"

        return None

    @staticmethod
    def _detect_browser_unavailable(driver: Any) -> str | None:
        """识别 404 / nginx 维护错误页，避免静默返回空列表。"""
        from selenium.webdriver.common.by import By

        try:
            title_low = (driver.title or "").strip().lower()
            body_low = " ".join((driver.find_element(By.TAG_NAME, "body").text or "").split()).lower()
        except Exception:
            return None

        if title_low in ("404 not found", "error", "502 bad gateway", "503 service temporarily unavailable"):
            return "目标站点当前页面不可用或维护中，请点击「网页端打开」直接查看"
        if len(body_low) < 400 and any(
            k in body_low
            for k in ("404 not found", "an error occurred", "currently unavailable", "502 bad gateway", "503 service")
        ):
            return "目标站点当前页面不可用或维护中，请点击「网页端打开」直接查看"
        return None

    def _crawl_spec_via_browser_sync(
        self,
        spec: TenderSourceSpec,
        selected_channels: list[ChannelSpec],
        keyword: str,
        lookback_hours: int,
        max_pages: int,
        max_items: int,
        known_fps: set[str],
    ) -> dict[str, Any]:
        """第二层：站点感知的本机无头浏览器兜底（单源复用同一 guarded_browser_session，严守合规红线）。"""
        import time
        from selenium.webdriver.common.action_chains import ActionChains
        from selenium.webdriver.common.by import By
        from selenium.webdriver.support.ui import WebDriverWait

        start_dt, end_dt = window_bounds(lookback_hours)
        collected: list[dict[str, Any]] = []
        new_fps: set[str] = set()
        duplicates = 0
        blocked_reason = ""
        last_err = ""

        def _wait_css(drv: Any, css: str, timeout: float = 12.0) -> bool:
            try:
                WebDriverWait(drv, timeout).until(lambda d: len(d.find_elements(By.CSS_SELECTOR, css)) > 0)
                return True
            except Exception:
                return False

        def _close_extra_tabs(drv: Any, main_handle: str) -> None:
            try:
                for h in list(drv.window_handles):
                    if h != main_handle:
                        drv.switch_to.window(h)
                        drv.close()
                drv.switch_to.window(main_handle)
            except Exception:
                try:
                    drv.switch_to.window(drv.window_handles[0])
                except Exception:
                    pass

        def _open_tab_and_switch(drv: Any, target_url: str) -> bool:
            before = set(drv.window_handles)
            drv.execute_script("window.open(arguments[0], '_blank');", target_url)
            time.sleep(0.8)
            for h in drv.window_handles:
                if h not in before:
                    drv.switch_to.window(h)
                    return True
            return False

        def _record_notice(
            *,
            title: str,
            url: str,
            ch: ChannelSpec,
            pub_date: str,
            detail_text: str,
            file_urls: list[str],
            project_code_hint: str = "",
            purchaser_hint: str = "",
            agency_hint: str = "",
            area_hint: str = "",
            purchase_method_hint: str = "",
            extra_meta: dict[str, Any] | None = None,
        ) -> bool:
            nonlocal duplicates
            fp = content_id(title)
            if not fp:
                return False
            if fp in known_fps or fp in new_fps:
                duplicates += 1
                return False
            new_fps.add(fp)
            collected.append(
                build_structured_notice(
                    title=title,
                    url=url,
                    source=spec.name,
                    source_id=spec.id,
                    biz_net=spec.net_name,
                    industry=spec.industry,
                    channel_code=ch.code,
                    channel_label=ch.name,
                    pub_date=pub_date,
                    detail_text=detail_text,
                    file_urls=file_urls,
                    project_code_hint=project_code_hint,
                    purchaser_hint=purchaser_hint,
                    agency_hint=agency_hint,
                    area_hint=area_hint,
                    source_region=spec.region,
                    purchase_method_hint=purchase_method_hint,
                    extra_meta=extra_meta,
                )
            )
            return True

        try:
            with _BROWSER_THREAD_LOCK, guarded_browser_session(headless=True) as driver:
                main_handle = driver.current_window_handle

                # ---------- 1. 国家电网 sgcc_ecp ----------
                if spec.id == "sgcc_ecp":
                    driver.get("https://ecp.sgcc.com.cn/ecp2.0/portal/#/")
                    time.sleep(2.5)
                    gate = self._detect_browser_compliance_gate(driver)
                    if gate:
                        return {"items": [], "duplicates": 0, "new_fps": set(), "blocked_reason": gate, "manual_portal_reason": "", "error": ""}
                    if _wait_css(driver, "span.yewuspan", 12):
                        try:
                            driver.execute_script("arguments[0].click();", driver.find_element(By.CSS_SELECTOR, "span.yewuspan"))
                            time.sleep(2.0)
                        except Exception:
                            pass
                    for ch in selected_channels:
                        if len(collected) >= max_items:
                            break
                        menu_css = f"a[title='{ch.name}']"
                        if _wait_css(driver, menu_css, 8):
                            try:
                                before_first = ""
                                t_els = driver.find_elements(By.CSS_SELECTOR, "td.title")
                                if t_els:
                                    before_first = (t_els[0].text or "").strip()
                                menu_el = driver.find_element(By.CSS_SELECTOR, menu_css)
                                driver.execute_script("arguments[0].click();", menu_el)
                                time.sleep(1.5)
                                t_els2 = driver.find_elements(By.CSS_SELECTOR, "td.title")
                                if before_first and t_els2 and (t_els2[0].text or "").strip() == before_first:
                                    ActionChains(driver).double_click(menu_el).perform()
                                    time.sleep(1.5)
                            except Exception:
                                pass
                        if not _wait_css(driver, "tbody tr", 10):
                            continue
                        gate = self._detect_browser_compliance_gate(driver)
                        if gate:
                            blocked_reason = gate
                            break
                        row_count = len(driver.find_elements(By.CSS_SELECTOR, "tbody tr"))
                        for idx in range(row_count):
                            if len(collected) >= max_items:
                                break
                            trs = driver.find_elements(By.CSS_SELECTOR, "tbody tr")
                            if idx >= len(trs):
                                break
                            tds = trs[idx].find_elements(By.TAG_NAME, "td")
                            if len(tds) < 4:
                                continue
                            date_str = normalize_pub_date(tds[-1].text or "")
                            if date_str:
                                dec = judge_date(date_str, start_dt, end_dt)
                                if dec == "stop":
                                    break
                                if dec != "take":
                                    continue
                            title = " ".join((tds[0].text or "").split())
                            code = " ".join((tds[1].text or "").split())
                            status_txt = " ".join((tds[2].text or "").split())
                            fp = content_id(title)
                            if not fp or fp in known_fps or fp in new_fps:
                                if fp:
                                    duplicates += 1
                                continue
                            before_handles = set(driver.window_handles)
                            detail_url = driver.current_url or spec.home_url
                            detail_text = ""
                            file_urls: list[str] = []
                            try:
                                tds[0].click()
                                time.sleep(2.0)
                                for h in driver.window_handles:
                                    if h not in before_handles:
                                        driver.switch_to.window(h)
                                        break
                                _wait_css(driver, "#md, div.doc", 8)
                                d_gate = self._detect_browser_compliance_gate(driver)
                                if d_gate:
                                    blocked_reason = d_gate
                                    break
                                detail_url = driver.current_url or detail_url
                                detail_text, file_urls, _ = extract_detail_and_files(
                                    driver.page_source or "", detail_url, spec
                                )
                            except Exception as exc:
                                logger.debug("国网浏览器详情跳过: %s", exc)
                            finally:
                                _close_extra_tabs(driver, main_handle)
                            _record_notice(
                                title=title,
                                url=detail_url,
                                ch=ch,
                                pub_date=date_str,
                                detail_text=detail_text,
                                file_urls=file_urls,
                                project_code_hint=code,
                                extra_meta={"project_status": status_txt} if status_txt else None,
                            )

                # ---------- 2. 中国华能 huaneng_ec ----------
                elif spec.id == "huaneng_ec":
                    driver.get("https://ec.chng.com.cn/channel/home/#/purchase")
                    time.sleep(3.0)
                    gate = self._detect_browser_compliance_gate(driver)
                    if gate:
                        return {"items": [], "duplicates": 0, "new_fps": set(), "blocked_reason": gate, "manual_portal_reason": "", "error": ""}
                    _wait_css(driver, "div.menu, tr.ant-table-row", 12)
                    gate = self._detect_browser_compliance_gate(driver)
                    if gate:
                        return {"items": [], "duplicates": 0, "new_fps": set(), "blocked_reason": gate, "manual_portal_reason": "", "error": ""}
                    for ch in selected_channels:
                        if len(collected) >= max_items:
                            break
                        sec_idx = 1 if ch.code.startswith("fzb_") else 0
                        menu_title = ch.name.split("-", 1)[-1]
                        try:
                            menus = driver.find_elements(By.CSS_SELECTOR, "div.menu")
                            if len(menus) > sec_idx:
                                driver.execute_script("arguments[0].scrollIntoView({block:'center'});", menus[sec_idx])
                                for item in menus[sec_idx].find_elements(By.CSS_SELECTOR, "div.menu-item, div.menu-checked"):
                                    if menu_title in (item.text or ""):
                                        if "menu-checked" not in (item.get_attribute("class") or ""):
                                            driver.execute_script("arguments[0].click();", item)
                                            time.sleep(1.8)
                                        break
                        except Exception:
                            pass
                        _wait_css(driver, "tr.ant-table-row", 10)
                        tables = driver.find_elements(By.CSS_SELECTOR, "div.table")
                        scope_html = (
                            tables[sec_idx].get_attribute("outerHTML")
                            if len(tables) > sec_idx
                            else (driver.page_source or "")
                        )
                        rows = parse_list_rows_by_source("huaneng_ec", scope_html or "", driver.current_url or spec.home_url)
                        for row in rows:
                            if len(collected) >= max_items:
                                break
                            date_str = row.get("pub_date", "")
                            if date_str:
                                dec = judge_date(date_str, start_dt, end_dt)
                                if dec == "stop":
                                    break
                                if dec != "take":
                                    continue
                            fp = content_id(row["title"])
                            if not fp or fp in known_fps or fp in new_fps:
                                if fp:
                                    duplicates += 1
                                continue
                            detail_text = ""
                            file_urls = []
                            detail_url = row["url"]
                            try:
                                if _open_tab_and_switch(driver, detail_url):
                                    _wait_css(driver, "div.content, div.detail-content", 10)
                                    time.sleep(1.0)
                                    d_gate = self._detect_browser_compliance_gate(driver)
                                    if d_gate:
                                        blocked_reason = d_gate
                                        break
                                    detail_text, file_urls, _ = extract_detail_and_files(
                                        driver.page_source or "", driver.current_url or detail_url, spec
                                    )
                            except Exception as exc:
                                logger.debug("华能浏览器详情跳过: %s", exc)
                            finally:
                                _close_extra_tabs(driver, main_handle)
                            _record_notice(
                                title=row["title"],
                                url=detail_url,
                                ch=ch,
                                pub_date=date_str,
                                detail_text=detail_text,
                                file_urls=file_urls,
                            )

                # ---------- 3. 中国电信 chinatelecom_sun ----------
                elif spec.id == "chinatelecom_sun":
                    list_page_url = "https://caigou.chinatelecom.com.cn/search"
                    driver.get(list_page_url)
                    _wait_css(driver, ".noticeNavbox, tr.el-table__row", 15)
                    time.sleep(1.5)
                    gate = self._detect_browser_compliance_gate(driver)
                    if gate:
                        return {"items": [], "duplicates": 0, "new_fps": set(), "blocked_reason": gate, "manual_portal_reason": "", "error": ""}
                    for ch in selected_channels:
                        if len(collected) >= max_items or blocked_reason:
                            break

                        def _select_ct_nav(drv: Any, label: str) -> None:
                            try:
                                for nav in drv.find_elements(By.CSS_SELECTOR, "div.noticeNavItem"):
                                    if label in (nav.text or ""):
                                        if "isActive" not in (nav.get_attribute("class") or ""):
                                            drv.execute_script("arguments[0].click();", nav)
                                            time.sleep(1.8)
                                        break
                            except Exception:
                                pass

                        _select_ct_nav(driver, ch.name)
                        if not _wait_css(driver, "tr.el-table__row", 10):
                            continue
                        row_count = len(driver.find_elements(By.CSS_SELECTOR, "tr.el-table__row"))
                        for idx in range(row_count):
                            if len(collected) >= max_items or blocked_reason:
                                break
                            trs = driver.find_elements(By.CSS_SELECTOR, "tr.el-table__row")
                            if idx >= len(trs):
                                break
                            tds = trs[idx].find_elements(By.TAG_NAME, "td")
                            if len(tds) < 2:
                                continue
                            date_str = normalize_pub_date(tds[-1].text or "")
                            if date_str:
                                dec = judge_date(date_str, start_dt, end_dt)
                                if dec == "stop":
                                    break
                                if dec != "take":
                                    continue
                            try:
                                title_el = trs[idx].find_element(By.CSS_SELECTOR, "div.noticeTitle")
                                title = " ".join((title_el.text or "").split())
                            except Exception:
                                continue
                            fp = content_id(title)
                            if not fp or fp in known_fps or fp in new_fps:
                                if fp:
                                    duplicates += 1
                                continue
                            before_handles = set(driver.window_handles)
                            before_url = driver.current_url or list_page_url
                            detail_url = before_url
                            detail_text = ""
                            file_urls = []
                            annex_names: list[str] = []
                            opened_new = False
                            navigated_same = False
                            try:
                                driver.execute_script("arguments[0].click();", title_el)
                                # 等待打开新标签或同页 SPA 路由跳转到 DeclareDetails
                                try:
                                    WebDriverWait(driver, 8).until(
                                        lambda d: len(d.window_handles) > len(before_handles)
                                        or (d.current_url and d.current_url != before_url)
                                    )
                                except Exception:
                                    pass
                                for h in driver.window_handles:
                                    if h not in before_handles:
                                        driver.switch_to.window(h)
                                        opened_new = True
                                        break
                                if not opened_new and (driver.current_url or "") != before_url:
                                    navigated_same = True
                                time.sleep(1.5)
                                _wait_css(driver, "div.a-main, div.main-content, div.detail-box, div.content", 8)
                                d_gate = self._detect_browser_compliance_gate(driver)
                                if d_gate:
                                    blocked_reason = d_gate
                                    break
                                detail_url = driver.current_url or detail_url
                                detail_text, file_urls, _ = extract_detail_and_files(
                                    driver.page_source or "", detail_url, spec
                                )
                                for f_el in driver.find_elements(By.CSS_SELECTOR, "div.fileItem div.title div.el-tooltip"):
                                    fname = " ".join((f_el.text or "").split())
                                    if fname and fname not in annex_names:
                                        annex_names.append(fname)
                            except Exception as exc:
                                logger.debug("中国电信浏览器详情跳过: %s", exc)
                            finally:
                                if opened_new:
                                    _close_extra_tabs(driver, main_handle)
                                elif navigated_same:
                                    try:
                                        driver.back()
                                        _wait_css(driver, "tr.el-table__row", 10)
                                        time.sleep(0.8)
                                        _select_ct_nav(driver, ch.name)
                                    except Exception:
                                        driver.get(list_page_url)
                                        _wait_css(driver, "tr.el-table__row", 10)
                                        _select_ct_nav(driver, ch.name)
                            _record_notice(
                                title=title,
                                url=detail_url,
                                ch=ch,
                                pub_date=date_str,
                                detail_text=detail_text,
                                file_urls=file_urls,
                                extra_meta={"annex_names": annex_names} if annex_names else None,
                            )

                # ---------- 4. 重庆政采 ccgp_chongqing ----------
                elif spec.id == "ccgp_chongqing":
                    for ch in selected_channels:
                        if len(collected) >= max_items or blocked_reason:
                            break
                        list_page_url = build_channel_list_url(spec, ch.code)
                        driver.get(list_page_url)
                        time.sleep(2.0)
                        unavail = self._detect_browser_unavailable(driver)
                        if unavail:
                            last_err = unavail
                            break
                        _wait_css(driver, ".notice-list-item", 12)
                        gate = self._detect_browser_compliance_gate(driver)
                        if gate:
                            blocked_reason = gate
                            break
                        item_count = len(driver.find_elements(By.CSS_SELECTOR, ".notice-list-item"))
                        for idx in range(item_count):
                            if len(collected) >= max_items:
                                break
                            items = driver.find_elements(By.CSS_SELECTOR, ".notice-list-item")
                            if idx >= len(items):
                                break
                            item_html = items[idx].get_attribute("outerHTML") or ""
                            parsed_rows = parse_list_rows_by_source("ccgp_chongqing", item_html, driver.current_url or spec.home_url)
                            if not parsed_rows:
                                continue
                            row = parsed_rows[0]
                            date_str = row.get("pub_date", "")
                            if date_str:
                                dec = judge_date(date_str, start_dt, end_dt)
                                if dec == "stop":
                                    break
                                if dec != "take":
                                    continue
                            fp = content_id(row["title"])
                            if not fp or fp in known_fps or fp in new_fps:
                                if fp:
                                    duplicates += 1
                                continue
                            before_handles = set(driver.window_handles)
                            before_url = driver.current_url or list_page_url
                            detail_url = row["url"]
                            detail_text = ""
                            file_urls = []
                            opened_new = False
                            navigated_same = False
                            try:
                                heading = items[idx].find_element(By.CSS_SELECTOR, ".list-group-item-heading")
                                driver.execute_script("arguments[0].click();", heading)
                                time.sleep(2.0)
                                for h in driver.window_handles:
                                    if h not in before_handles:
                                        driver.switch_to.window(h)
                                        opened_new = True
                                        break
                                if not opened_new and (driver.current_url or "") != before_url:
                                    navigated_same = True
                                _wait_css(driver, "div.wrap-post, div.notice-detail, div.notice-content", 10)
                                d_gate = self._detect_browser_compliance_gate(driver)
                                if d_gate:
                                    blocked_reason = d_gate
                                    break
                                detail_url = driver.current_url or detail_url
                                detail_text, file_urls, _ = extract_detail_and_files(
                                    driver.page_source or "", detail_url, spec
                                )
                            except Exception as exc:
                                logger.debug("重庆政采浏览器详情跳过: %s", exc)
                            finally:
                                if opened_new:
                                    _close_extra_tabs(driver, main_handle)
                                elif navigated_same:
                                    try:
                                        driver.back()
                                        _wait_css(driver, ".notice-list-item", 8)
                                    except Exception:
                                        pass
                            _record_notice(
                                title=row["title"],
                                url=detail_url,
                                ch=ch,
                                pub_date=date_str,
                                detail_text=detail_text,
                                file_urls=file_urls,
                                purchaser_hint=row.get("purchaser", ""),
                                agency_hint=row.get("agency", ""),
                                area_hint=row.get("area", "重庆"),
                                purchase_method_hint=row.get("purchase_method", ""),
                            )

                # ---------- 5. 中国石油 cnpc_bid ----------
                elif spec.id == "cnpc_bid":
                    for ch in selected_channels:
                        if len(collected) >= max_items:
                            break
                        driver.get(CNPC_MODULE_URLS.get(ch.code, "https://www.cnpcbidding.com/#/tenders"))
                        time.sleep(2.5)
                        gate = self._detect_browser_compliance_gate(driver)
                        if gate:
                            blocked_reason = gate
                            break
                        try:
                            for li in driver.find_elements(By.CSS_SELECTOR, "ul.el-menu li"):
                                if ch.name in (li.text or ""):
                                    if "is-active" not in (li.get_attribute("class") or ""):
                                        driver.execute_script("arguments[0].click();", li)
                                        time.sleep(1.8)
                                    break
                        except Exception:
                            pass
                        gate = self._detect_browser_compliance_gate(driver)
                        if gate:
                            blocked_reason = gate
                            break
                        if not _wait_css(driver, "div.box_data", 10):
                            continue
                        rows = parse_list_rows_by_source("cnpc_bid", driver.page_source or "", driver.current_url or spec.home_url)
                        for row in rows:
                            if len(collected) >= max_items:
                                break
                            date_str = row.get("pub_date", "")
                            if date_str:
                                dec = judge_date(date_str, start_dt, end_dt)
                                if dec == "stop":
                                    break
                                if dec != "take":
                                    continue
                            fp = content_id(row["title"])
                            if not fp or fp in known_fps or fp in new_fps:
                                if fp:
                                    duplicates += 1
                                continue
                            before_handles = set(driver.window_handles)
                            detail_url = driver.current_url or row["url"]
                            detail_text = ""
                            file_urls = []
                            annex_names = []
                            opened_new = False
                            try:
                                target_el = None
                                for cand in driver.find_elements(By.CSS_SELECTOR, "div.box_data div.contant"):
                                    if row["title"] in " ".join((cand.text or "").split()):
                                        target_el = cand
                                        break
                                if target_el is None:
                                    continue
                                driver.execute_script("arguments[0].click();", target_el)
                                time.sleep(2.0)
                                for h in driver.window_handles:
                                    if h not in before_handles:
                                        driver.switch_to.window(h)
                                        opened_new = True
                                        break
                                _wait_css(driver, "div.details", 10)
                                d_gate = self._detect_browser_compliance_gate(driver)
                                if d_gate:
                                    blocked_reason = d_gate
                                    break
                                detail_url = driver.current_url or detail_url
                                detail_text, file_urls, _ = extract_detail_and_files(
                                    driver.page_source or "", detail_url, spec
                                )
                                for div in driver.find_elements(By.CSS_SELECTOR, "div.cursor_style"):
                                    fname = (div.text or "").replace("附件：", "").replace("附件:", "").strip()
                                    if fname and fname not in annex_names:
                                        annex_names.append(fname)
                            except Exception as exc:
                                logger.debug("中石油浏览器详情跳过: %s", exc)
                            finally:
                                if opened_new:
                                    _close_extra_tabs(driver, main_handle)
                                else:
                                    try:
                                        driver.back()
                                        _wait_css(driver, "div.box_data", 8)
                                    except Exception:
                                        pass
                            _record_notice(
                                title=row["title"],
                                url=detail_url,
                                ch=ch,
                                pub_date=date_str,
                                detail_text=detail_text,
                                file_urls=file_urls,
                                extra_meta={"annex_names": annex_names} if annex_names else None,
                            )

                # ---------- 6. 中国招标投标公共服务平台 cebpubservice ----------
                elif spec.id == "cebpubservice":
                    driver.get("https://bulletin.cebpubservice.com/")
                    time.sleep(2.5)
                    gate = self._detect_browser_compliance_gate(driver)
                    if gate:
                        return {"items": [], "duplicates": 0, "new_fps": set(), "blocked_reason": gate, "manual_portal_reason": "", "error": ""}
                    ch = selected_channels[0]
                    frames = driver.find_elements(By.TAG_NAME, "iframe")
                    parsed_rows: list[dict[str, Any]] = []
                    for frame in frames:
                        try:
                            driver.switch_to.frame(frame)
                            f_gate = self._detect_browser_compliance_gate(driver)
                            if f_gate:
                                blocked_reason = f_gate
                                driver.switch_to.default_content()
                                break
                            f_html = driver.page_source or ""
                            cand_rows = parse_generic_list_rows(f_html, driver.current_url or spec.home_url)
                            driver.switch_to.default_content()
                            if cand_rows:
                                parsed_rows = cand_rows
                                break
                        except Exception:
                            try:
                                driver.switch_to.default_content()
                            except Exception:
                                pass
                    if not blocked_reason and not parsed_rows:
                        parsed_rows = parse_generic_list_rows(driver.page_source or "", driver.current_url or spec.home_url)
                    for row in parsed_rows:
                        if len(collected) >= max_items or blocked_reason:
                            break
                        date_str = row.get("pub_date", "")
                        if date_str and judge_date(date_str, start_dt, end_dt) == "stop":
                            break
                        detail_text = ""
                        file_urls = []
                        try:
                            if _open_tab_and_switch(driver, row["url"]):
                                time.sleep(1.5)
                                d_gate = self._detect_browser_compliance_gate(driver)
                                if d_gate:
                                    blocked_reason = d_gate
                                    break
                                detail_text, file_urls, _ = extract_detail_and_files(
                                    driver.page_source or "", driver.current_url or row["url"], spec
                                )
                        except Exception:
                            pass
                        finally:
                            _close_extra_tabs(driver, main_handle)
                        _record_notice(
                            title=row["title"],
                            url=row["url"],
                            ch=ch,
                            pub_date=date_str,
                            detail_text=detail_text,
                            file_urls=file_urls,
                        )

                # ---------- 7. 全国公资 ggzy_gov ----------
                elif spec.id == "ggzy_gov":
                    for ch in selected_channels:
                        if len(collected) >= max_items or blocked_reason:
                            break
                        deal_url = build_channel_list_url(
                            spec, ch.code, page=1, keyword=keyword, start_dt=start_dt, end_dt=end_dt
                        )
                        driver.get(deal_url)
                        _wait_css(driver, ".publicont", 12)
                        time.sleep(1.5)
                        rows = parse_list_rows_by_source("ggzy_gov", driver.page_source or "", driver.current_url or deal_url)
                        if not rows:
                            gate = self._detect_browser_compliance_gate(driver)
                            if gate:
                                blocked_reason = gate
                                break
                        for row in rows:
                            if len(collected) >= max_items or blocked_reason:
                                break
                            date_str = row.get("pub_date", "")
                            if date_str:
                                dec = judge_date(date_str, start_dt, end_dt)
                                if dec == "stop":
                                    break
                                if dec != "take":
                                    continue
                            fp = content_id(row["title"])
                            if not fp or fp in known_fps or fp in new_fps:
                                if fp:
                                    duplicates += 1
                                continue
                            detail_text = ""
                            file_urls = []
                            try:
                                if _open_tab_and_switch(driver, row["url"]):
                                    _wait_css(driver, "div.detailShow, div#mycontent, div.detail_content, iframe", 10)
                                    time.sleep(1.5)
                                    # 优先切入正文 iframe 提取内嵌公告内容
                                    iframe_els = driver.find_elements(By.CSS_SELECTOR, "div.detailShow iframe, iframe")
                                    for ifr in iframe_els:
                                        try:
                                            driver.switch_to.frame(ifr)
                                            cand_txt, cand_files, _ = extract_detail_and_files(
                                                driver.page_source or "", driver.current_url or row["url"], spec
                                            )
                                            driver.switch_to.default_content()
                                            if len(cand_txt) > len(detail_text):
                                                detail_text = cand_txt
                                                file_urls = cand_files
                                        except Exception:
                                            try:
                                                driver.switch_to.default_content()
                                            except Exception:
                                                pass
                                    if not detail_text:
                                        detail_text, file_urls, _ = extract_detail_and_files(
                                            driver.page_source or "", driver.current_url or row["url"], spec
                                        )
                                    if len(detail_text.strip()) < 120:
                                        d_gate = self._detect_browser_compliance_gate(driver)
                                        if d_gate:
                                            blocked_reason = d_gate
                                            break
                                    for a in driver.find_elements(By.CSS_SELECTOR, ".fjxx a"):
                                        href = (a.get_attribute("href") or "").strip()
                                        if href and not href.startswith("javascript:") and href not in file_urls:
                                            file_urls.append(urljoin(spec.origin, href))
                            except Exception as exc:
                                logger.debug("全国公资浏览器详情跳过: %s", exc)
                            finally:
                                _close_extra_tabs(driver, main_handle)
                            _record_notice(
                                title=row["title"],
                                url=row["url"],
                                ch=ch,
                                pub_date=date_str,
                                detail_text=detail_text,
                                file_urls=file_urls,
                                area_hint=row.get("area", ""),
                            )

                # ---------- 8. 中化商务数字化平台（化云数智 sinochem_ebid） ----------
                elif spec.id == "sinochem_ebid":
                    home_entry = spec.home_url or "https://d.sinochemitc.com/"
                    driver.get(home_entry)
                    _wait_css(driver, "div.notice-item", 15)
                    time.sleep(1.5)
                    gate = self._detect_browser_compliance_gate(driver)
                    if gate:
                        return {"items": [], "duplicates": 0, "new_fps": set(), "blocked_reason": gate, "manual_portal_reason": "", "error": ""}
                    unavail = self._detect_browser_unavailable(driver)
                    if unavail:
                        last_err = unavail
                    else:
                        def _select_sinochem_tab(drv: Any, label: str) -> None:
                            try:
                                for tab in drv.find_elements(By.CSS_SELECTOR, "div.content-left-title"):
                                    if label in (tab.text or ""):
                                        if "active" not in (tab.get_attribute("class") or ""):
                                            drv.execute_script("arguments[0].click();", tab)
                                            time.sleep(1.5)
                                        break
                            except Exception:
                                pass

                        for ch in selected_channels:
                            if len(collected) >= max_items or blocked_reason:
                                break
                            _select_sinochem_tab(driver, ch.name)
                            if not _wait_css(driver, "div.notice-item", 10):
                                continue
                            item_count = len(driver.find_elements(By.CSS_SELECTOR, "div.notice-item"))
                            for idx in range(item_count):
                                if len(collected) >= max_items or blocked_reason:
                                    break
                                els = driver.find_elements(By.CSS_SELECTOR, "div.notice-item")
                                if idx >= len(els):
                                    break
                                parsed = parse_list_rows_by_source(
                                    "sinochem_ebid",
                                    els[idx].get_attribute("outerHTML") or "",
                                    driver.current_url or home_entry,
                                )
                                if not parsed:
                                    continue
                                row = parsed[0]
                                date_str = row.get("pub_date", "")
                                if date_str:
                                    dec = judge_date(date_str, start_dt, end_dt)
                                    if dec == "stop":
                                        break
                                    if dec != "take":
                                        continue
                                fp = content_id(row["title"])
                                if not fp or fp in known_fps or fp in new_fps:
                                    if fp:
                                        duplicates += 1
                                    continue

                                before_handles = set(driver.window_handles)
                                before_url = driver.current_url or home_entry
                                detail_url = before_url
                                detail_text = ""
                                file_urls = []
                                opened_new = False
                                navigated_same = False
                                try:
                                    driver.execute_script("arguments[0].click();", els[idx])
                                    try:
                                        WebDriverWait(driver, 8).until(
                                            lambda d: len(d.window_handles) > len(before_handles)
                                            or (d.current_url and d.current_url != before_url)
                                        )
                                    except Exception:
                                        pass
                                    for h in driver.window_handles:
                                        if h not in before_handles:
                                            driver.switch_to.window(h)
                                            opened_new = True
                                            break
                                    if not opened_new and (driver.current_url or "") != before_url:
                                        navigated_same = True
                                    time.sleep(1.8)
                                    d_gate = self._detect_browser_compliance_gate(driver)
                                    if d_gate:
                                        blocked_reason = d_gate
                                        break
                                    detail_url = driver.current_url or detail_url
                                    # 化云数智详情页包含顶部采购方式/编号区 + content-container 标段与截止时间区，提取整页去噪文本最完整
                                    page_html = driver.page_source or ""
                                    detail_text, file_urls, _ = extract_detail_and_files(page_html, detail_url, None)
                                    if len(detail_text) < 80:
                                        detail_text, file_urls, _ = extract_detail_and_files(page_html, detail_url, spec)
                                except Exception as exc:
                                    logger.debug("中化化云数智浏览器详情跳过: %s", exc)
                                finally:
                                    if opened_new:
                                        _close_extra_tabs(driver, main_handle)
                                    elif navigated_same:
                                        try:
                                            driver.back()
                                            _wait_css(driver, "div.notice-item", 10)
                                            time.sleep(0.8)
                                            _select_sinochem_tab(driver, ch.name)
                                        except Exception:
                                            driver.get(home_entry)
                                            _wait_css(driver, "div.notice-item", 10)
                                            _select_sinochem_tab(driver, ch.name)
                                _record_notice(
                                    title=row["title"],
                                    url=detail_url,
                                    ch=ch,
                                    pub_date=date_str,
                                    detail_text=detail_text,
                                    file_urls=file_urls,
                                    extra_meta={"project_status": row["project_status"]} if row.get("project_status") else None,
                                )

                # ---------- 9. 其他混合源通用兜底 ----------
                else:
                    raw_candidates = [
                        build_channel_list_url(
                            spec, ch.code, page=1, keyword=keyword, start_dt=start_dt, end_dt=end_dt
                        )
                        for ch in selected_channels
                    ]
                    raw_candidates.append(spec.home_url)
                    root_fallback_url = spec.origin.rstrip("/") + "/"
                    raw_candidates.append(root_fallback_url)
                    candidate_urls: list[str] = []
                    for u in raw_candidates:
                        if u and u not in candidate_urls:
                            candidate_urls.append(u)
                    for idx_u, target_url in enumerate(candidate_urls):
                        if len(collected) >= max_items or blocked_reason:
                            break
                        ch = selected_channels[min(idx_u, len(selected_channels) - 1)]
                        driver.get(target_url)
                        time.sleep(2.0)
                        unavail = self._detect_browser_unavailable(driver)
                        if unavail:
                            last_err = unavail
                            continue
                        if spec.list_row_selector:
                            _wait_css(driver, spec.list_row_selector, 8)
                        cur_url = driver.current_url or target_url
                        html = driver.page_source or ""
                        # 先解析公开公告列表行；仅当无公开列表行时再检查是否触发真实验证码/滑块/登录门禁
                        rows = parse_list_rows_by_source(spec.id, html, cur_url)
                        if not rows:
                            rows = parse_generic_list_rows(html, cur_url)
                        if not rows:
                            gate = self._detect_browser_compliance_gate(driver)
                            if gate:
                                blocked_reason = gate
                                break
                            continue
                        for row in rows:
                            if len(collected) >= max_items or blocked_reason:
                                break
                            date_str = row.get("pub_date", "")
                            if date_str:
                                dec = judge_date(date_str, start_dt, end_dt)
                                if dec == "stop":
                                    break
                                if dec != "take":
                                    continue
                            fp = content_id(row["title"])
                            if not fp or fp in known_fps or fp in new_fps:
                                if fp:
                                    duplicates += 1
                                continue
                            detail_text = ""
                            file_urls = []
                            try:
                                if _open_tab_and_switch(driver, row["url"]):
                                    time.sleep(1.5)
                                    detail_text, file_urls, _ = extract_detail_and_files(
                                        driver.page_source or "", driver.current_url or row["url"], spec
                                    )
                                    if len(detail_text.strip()) < 120:
                                        d_gate = self._detect_browser_compliance_gate(driver)
                                        if d_gate:
                                            blocked_reason = d_gate
                                            break
                            except Exception:
                                pass
                            finally:
                                _close_extra_tabs(driver, main_handle)
                            _record_notice(
                                title=row["title"],
                                url=row["url"],
                                ch=ch,
                                pub_date=date_str,
                                detail_text=detail_text,
                                file_urls=file_urls,
                            )
                        if collected:
                            break
        except Exception as exc:
            last_err = f"浏览器采集异常：{format_crawl_error(exc)}"

        return {
            "items": collected,
            "duplicates": duplicates,
            "new_fps": new_fps,
            "blocked_reason": blocked_reason,
            "manual_portal_reason": "",
            "error": last_err if not collected and not blocked_reason else "",
        }

    def _fetch_hybrid_rows_sync(
        self,
        spec: TenderSourceSpec,
        url: str,
    ) -> tuple[list[dict[str, Any]], str, str]:
        """在受 Windows Job Object 守卫保护的无头浏览器中加载动态 SPA 列表（仅当本机安装 selenium 时触发）。"""
        import time

        try:
            with _BROWSER_THREAD_LOCK, guarded_browser_session(headless=True) as driver:
                driver.get(url)
                time.sleep(2.5)
                html = driver.page_source or ""
                cur_url = driver.current_url or url
                rows = parse_list_rows_by_source(spec.id, html, cur_url)
                if not rows:
                    gate = detect_compliance_gate(html, cur_url)
                    if gate:
                        return [], gate, ""
                return rows, "", ""
        except Exception as exc:
            return [], "", f"浏览器渲染失败: {exc}"[:160]

    async def _crawl_custom_url(
        self,
        *,
        client: httpx.AsyncClient,
        url: str,
        max_items: int,
        known_fps: set[str],
        pacer: CrawlPacer | None = None,
    ) -> tuple[list[dict[str, Any]], int]:
        active_pacer = pacer or self.pacer
        req_url = url.split("#", 1)[0] or url
        resp = await client.get(req_url)
        resp.raise_for_status()
        rows = parse_generic_list_rows(resp.text, url)
        if not rows and detect_compliance_gate(resp.text, str(resp.url)):
            return [], 0
        items: list[dict[str, Any]] = []
        dups = 0
        parsed_host = urlparse(url).netloc or url

        for row in rows[:max_items]:
            fp = content_id(row["title"])
            if not fp or fp in known_fps:
                dups += 1
                continue
            detail_text = ""
            file_urls: list[str] = []
            await active_pacer.wait("detail")
            try:
                d_req_url = row["url"].split("#", 1)[0] or row["url"]
                d_resp = await client.get(d_req_url, headers={**DEFAULT_HEADERS, "Referer": req_url})
                if d_resp.status_code == 200:
                    detail_text, file_urls, _ = extract_detail_and_files(d_resp.text, str(d_resp.url), None)
            except Exception:
                pass

            known_fps.add(fp)
            items.append(
                build_structured_notice(
                    title=row["title"],
                    url=row["url"],
                    source=parsed_host,
                    source_id="custom",
                    biz_net="自定义源",
                    industry="综合行业",
                    pub_date=row.get("pub_date", ""),
                    detail_text=detail_text,
                    file_urls=file_urls,
                )
            )
        return items, dups


def filter_notices(
    items: list[dict[str, Any]],
    *,
    keywords: str = "",
    exclude_keywords: str = "",
    must_contain_keywords: str = "",
    strict_filter: bool = True,
) -> list[dict[str, Any]]:
    """对采集到的结构化标讯执行多关键词评分、必含词与排除词过滤。

    strict_filter=True（默认）：填写了采集关键词或附加必含词时，严格剔除未命中的无关公告
    （keywords 多词为 OR 任一命中，must_contain_keywords 多词为 AND 全部包含，exclude_keywords 为剔除）；
    strict_filter=False（用户显式开启“保留未命中公告”）：保留排除词之外的全部最新公告，
    命中项打高分并置顶，未命中项标记 keyword_hit=False、keyword_score=0.2。
    """
    kw_list = [k.strip() for k in _KEYWORD_SPLIT_RE.split(keywords or "") if k.strip()]
    ex_list = [k.strip() for k in _KEYWORD_SPLIT_RE.split(exclude_keywords or "") if k.strip()]
    must_list = [k.strip() for k in _KEYWORD_SPLIT_RE.split(must_contain_keywords or "") if k.strip()]

    filtered: list[dict[str, Any]] = []
    for item in items:
        searchable = " ".join(
            str(item.get(k) or "")
            for k in ("title", "purchaser", "agency", "project_code", "area", "notice_type", "brief_text", "content")
        ).lower()

        if ex_list and any(ex.lower() in searchable for ex in ex_list):
            continue

        must_ok = (not must_list) or all(m.lower() in searchable for m in must_list)
        matched = [kw for kw in kw_list if kw.lower() in searchable] if kw_list else []
        has_kw_criteria = bool(kw_list or must_list)
        keyword_hit = bool(must_ok and (not kw_list or matched)) if has_kw_criteria else True

        if strict_filter and has_kw_criteria and not keyword_hit:
            continue

        meta = dict(item.get("extra_meta") or {})
        meta["keyword_hit"] = keyword_hit
        if matched:
            meta["matched_keywords"] = matched
        elif has_kw_criteria:
            meta["matched_keywords"] = []
        item["extra_meta"] = meta

        if keyword_hit:
            if matched:
                # 标题命中权重更高，归一化到合理区间同时兼容原有评分展示
                title_low = str(item.get("title") or "").lower()
                title_hits = sum(1 for kw in matched if kw.lower() in title_low)
                item["keyword_score"] = round(min(1.0, len(matched) * 0.35 + title_hits * 0.25), 2)
            elif must_list:
                item["keyword_score"] = max(float(item.get("keyword_score") or 0.0), 0.6)
            else:
                item.setdefault("keyword_score", 0.5)
        else:
            item["keyword_score"] = 0.2

        filtered.append(item)

    filtered.sort(
        key=lambda x: (
            bool((x.get("extra_meta") or {}).get("keyword_hit", False)),
            x.get("keyword_score", 0),
            x.get("pub_date", ""),
        ),
        reverse=True,
    )
    return filtered
